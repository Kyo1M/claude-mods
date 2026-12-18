import { describe, expect, test } from 'claude-code/testing'

import { applyMark, applySet, createFlow, touchSession } from './flow'
import type { Context, Flow, MarkInput } from './flow'
import {
  BRANCH_INDENT,
  boxWidthFor,
  clampPan,
  crop,
  focusAt,
  GAP,
  graphModel as modelFor,
  graphRows,
  hitAt,
  isDrag,
  layoutGraph,
  outside,
  panToCurrent,
  panToStep,
  pickItems,
  wrapHanging,
} from './layout'
import type { GraphModel, Layout } from './layout'
import { COLOR } from './palette'
import { displayWidth } from './shimmer'
import { PLACE_TTL_MS } from './summary'

const ctx: Context = { now: '2026-12-11T09:48:00+09:00', session: '3f9a1c2e' }
const other: Context = { now: '2026-12-11T10:00:00+09:00', session: 'aaaa1111' }
const NOW = Date.parse(other.now)

const graphModel = (flow: Flow, session = ctx.session, now = NOW) => modelFor(flow, session, now)

function flowWith(marks: MarkInput[], items = 3): Flow {
  const made = createFlow(
    {
      title: '離職率の基礎分析',
      goal: '離職率の要因のレポートを部会で使える',
      steps: [
        { id: 'plan', title: '計画' },
        { id: 'design', title: '分析設計', done_when: '設計書の合意' },
        {
          id: 'notebook',
          title: 'notebook',
          items: Array.from({ length: items }, (_, i) => ({ id: `q${i + 1}`, title: `問い${i + 1}の離職率の推移` })),
        },
        { id: 'report', title: 'レポート', done_when: 'レポートの PR がマージされている' },
      ],
    },
    ctx,
  )
  if (!made.ok) throw new Error(made.reason)
  let flow = made.flow
  for (const mark of marks) {
    const out = applyMark(flow, mark, ctx)
    if (!out.ok) throw new Error(out.reason)
    flow = out.flow
  }
  return flow
}

/** 図の座標の 1 行を文字列にする(全角の右半分は飛ばす) */
function rowText(layout: Layout, y: number): string {
  const row = layout.rows.get(y)
  let out = ''
  for (let x = 0; x < layout.width; x += 1) {
    const cell = row?.get(x)
    if (!cell) out += ' '
    else if (!cell.cont) out += cell.ch
  }
  return out.replace(/ +$/, '')
}

/** 切り出した行を文字列にする */
const cropped = (layout: Layout, x: number, y: number, columns: number, rows: number) => crop(layout, x, y, columns, rows).map(runs => runs.map(r => r.text).join(''))

const DOING: MarkInput[] = [
  { event: 'done', target: 'plan', note: 'plan.md' },
  { event: 'done', target: 'design', note: 'design.md を合意' },
  { event: 'start', target: 'q2' },
  { event: 'done', target: 'q1', note: 'ok' },
  { event: 'start', target: 'missing', branch: { title: '3月の欠損の調査', from: 'q2', done_when: '原因が分かる' } },
]

/** 終わった枝 3 本(合流・結論だけ・見送り)、進行中の枝、未着手の枝を持つフロー */
function branched(): Flow {
  const flow = flowWith([
    { event: 'done', target: 'merged', note: '図を使う', to: 'report', branch: { title: '合流した枝', from: 'q1' } },
    { event: 'done', target: 'ended', note: '差は無い', branch: { title: '結論の枝', from: 'q2' } },
    { event: 'skip', target: 'dropped', note: '別の機会に', branch: { title: '見送った枝', from: 'notebook' } },
  ])
  const out = applySet(flow, { steps: [{ id: 'store', title: '店舗別', from: 'q2', items: [{ id: 'agg', title: '集計' }, { id: 'fig', title: '図' }] }, { id: 'later', title: '後の枝', from: 'q2' }] }, ctx)
  if (!out.ok) throw new Error(out.reason)
  const started = applyMark(out.flow, { event: 'start', target: 'agg' }, ctx)
  if (!started.ok) throw new Error(started.reason)
  return started.flow
}

describe('図の中身', () => {
  test('項目は 4 件までならすべて、5 件以上なら現在の項目と前後の 1 件ずつと「…他N件」', () => {
    const items = Array.from({ length: 7 }, (_, i) => ({ id: `q${i + 1}` }) as never)
    expect(pickItems(items.slice(0, 4), 'q1').shown).toHaveLength(4)
    expect(pickItems(items, 'q4')).toMatchObject({ shown: [{ id: 'q3' }, { id: 'q4' }, { id: 'q5' }] })
    expect(pickItems(items, 'q4').hidden).toHaveLength(4)
    expect(pickItems(items, 'q1').shown.map(i => i.id)).toEqual(['q1', 'q2', 'q3'])
    expect(pickItems(items, 'q7').shown.map(i => i.id)).toEqual(['q5', 'q6', 'q7'])
    expect(pickItems(items, '').shown.map(i => i.id)).toEqual(['q1', 'q2', 'q3'])

    const model = graphModel(flowWith([{ event: 'start', target: 'q4' }], 7))
    const nb = model.steps.find(s => s.id === 'notebook')
    expect(nb?.lines.map(l => l.text)).toEqual(['○ 問い3の離職率の推移', '◐ 問い4の離職率の推移', '○ 問い5の離職率の推移', '…他4件'])
  })

  test('項目を持たない工程は、進行中・未着手なら完了条件、完了ならメモを出す', () => {
    const model = graphModel(flowWith(DOING))
    expect(model.steps.map(s => s.lines[0]?.text)).toEqual(['plan.md', 'design.md を合意', '✓ 問い1の離職率の推移', '条件: レポートの PR がマージされている'])
  })

  test('項目がすべて見送りの工程には数を出さない', () => {
    const flow = flowWith([
      { event: 'skip', target: 'q1', note: 'x' },
      { event: 'skip', target: 'q2', note: 'x' },
      { event: 'skip', target: 'q3', note: 'x' },
    ])
    expect(graphModel(flow).steps.find(s => s.id === 'notebook')?.count).toBeUndefined()
    expect(graphModel(flowWith([])).steps.find(s => s.id === 'notebook')?.count).toBe('0/3')
  })

  test('現在地と光は、現在の行がある箱の題と、現在の項目の行。枝にいるときの工程は、分かれた元の工程', () => {
    const open = graphModel(flowWith(DOING))
    expect(open.current).toEqual({ step: 'notebook', box: 'missing' })
    expect(open.glow).toEqual(['missing'])
    const inItem = graphModel(branched())
    expect(inItem.current).toEqual({ step: 'notebook', box: 'store' })
    expect(inItem.glow).toEqual(['store', 'agg'])
    const plain = graphModel(flowWith([{ event: 'start', target: 'q2' }]))
    expect(plain.current).toEqual({ step: 'notebook', box: 'notebook' })
    expect(plain.glow).toEqual(['notebook', 'q2'])
    expect(graphModel(flowWith([])).current).toBeNull()
  })

  test('本流の工程だけが並び、枝は終わっていないものが先、終わったものが後。終わり方の印を持つ', () => {
    const model = graphModel(branched())
    expect(model.steps.map(s => s.id)).toEqual(['plan', 'design', 'notebook', 'report'])
    const nb = model.steps.find(s => s.id === 'notebook')
    expect(nb?.branches.map(b => [b.id, b.mark, b.ended, b.count])).toEqual([
      ['store', '◐', false, '0/2'],
      ['later', '○', false, undefined],
      ['merged', '↱', true, undefined],
      ['ended', '✓', true, undefined],
      ['dropped', '–', true, undefined],
    ])
    // 終わっていない枝が分かれている項目にだけ ↳ が付く
    expect(nb?.lines.map(l => l.arrow === true)).toEqual([false, true, false])
  })

  test('ほかのセッションの現在地に印が付く。隠れた項目は …他N件 の行、項目の無い工程は見出しに出す', () => {
    const by = (flow: Flow, target: string, who = other) => {
      const out = applyMark(touchSession(flow, who), { event: 'start', target }, who)
      if (!out.ok) throw new Error(out.reason)
      return out.flow
    }
    const marksOf = (flow: Flow, now = NOW) => graphModel(flow, ctx.session, now).steps.flatMap(s => [s, ...s.branches]).flatMap(b => [...(b.marks ? [`${b.id}: ${b.marks}`] : []), ...b.lines.filter(l => l.marks).map(l => `${l.text}: ${l.marks}`)])
    const base = flowWith([{ event: 'start', target: 'q2' }], 7)
    expect(marksOf(base)).toEqual([])
    expect(marksOf(by(base, 'q3'))).toEqual(['◐ 問い3の離職率の推移: S2'])
    expect(marksOf(by(by(base, 'q7'), 'q6', { ...other, session: 'bbbb2222' }))).toEqual(['…他4件: S2 S3'])
    expect(marksOf(by(base, 'design'))).toEqual(['design: S2'])
    expect(marksOf(by(branched(), 'later'))).toEqual(['later: S2'])
    expect(marksOf(by(base, 'q3'), NOW + PLACE_TTL_MS)).toEqual([])
    // 同じ行にいるセッションが多いときは、箱に入る分と残りの数を出し、状態の印と罫線を残す
    let crowd = base
    for (let i = 2; i <= 8; i += 1) crowd = by(crowd, 'design', { ...other, session: `cccc000${i}` })
    const crowded = layoutGraph(graphModel(crowd), 60)
    const lines = [...crowded.rows.keys()].map(y => rowText(crowded, y)).join('\n')
    expect(lines).toMatch(/│ ◐ 分析設計 S2 \+6 │/)
    // 印は ↳ の左に並ぶ
    const layout = layoutGraph(graphModel(by(flowWith(DOING), 'q2')), 60)
    expect([...layout.rows.keys()].map(y => rowText(layout, y)).join('\n')).toMatch(/◐ 問い2の離 S2 ↳ │/)
  })
})

describe('配置', () => {
  test('箱の幅は 80 桁を境に 20 桁と 24 桁で、本流の工程は同じ間隔で左から並ぶ', () => {
    expect(boxWidthFor(79)).toBe(20)
    expect(boxWidthFor(80)).toBe(24)
    const layout = layoutGraph(graphModel(flowWith(DOING)), 60)
    expect(layout.stepX).toEqual([0, 20 + GAP, 2 * (20 + GAP), 3 * (20 + GAP)])
    expect(rowText(layout, 1)).toBe('│ ✓ 計画           │━━━━│ ✓ 分析設計       │━━━━│ ◐ notebook   1/3 │╌╌╌╌│ ○ レポート       │╌╌╌╌ ◎ 離職率の要因のレポートを部会で使える')
  })

  test('全角を含む題を折り返しても、右の線の位置がどの行でもそろう', () => {
    const layout = layoutGraph(graphModel(flowWith(DOING)), 60)
    const x = layout.stepX[2] ?? 0
    for (let y = 0; y < 7; y += 1) {
      const cell = layout.rows.get(y)?.get(x + 19)
      expect(['╮', '│', '┤', '╯']).toContain(cell?.ch)
    }
    expect(rowText(layout, 3)).toContain('│ ✓ 問い1の離職率  │')
    expect(rowText(layout, 4)).toContain('│   の推移         │')
    expect(rowText(layout, 5)).toContain('│ ◐ 問い2の離職  ↳ │')
    expect(rowText(layout, 6)).toContain('│   率の推移       │')
  })

  test('結合する文字と絵文字を含む題でも、右の線の位置がそろう', () => {
    const made = createFlow({ title: 't', goal: 'g', steps: [{ id: 'a', title: 'ガラス🚀の確認' }, { id: 'b', title: '✅ 確認 🟢 ⭐' }] }, ctx)
    if (!made.ok) throw new Error(made.reason)
    const layout = layoutGraph(graphModel(made.flow), 60)
    expect(layout.rows.get(1)?.get(19)?.ch).toBe('│')
    expect(layout.rows.get(1)?.get((layout.stepX[1] ?? 0) + 19)?.ch).toBe('│')
    expect(displayWidth('ガ🚀')).toBe(4)
  })

  test('枝の箱は 3 桁右にずれて同じ幅で並び、隣の工程の列に重ならない。終わった枝は 1 行で下に並ぶ', () => {
    const layout = layoutGraph(graphModel(branched()), 60)
    const x = layout.stepX[2] ?? 0
    const of = (id: string) => {
      const hit = layout.hits.find(h => h.id === id)
      if (!hit) throw new Error(`no ${id}`)
      return hit
    }
    const line = (y: number) => rowText(layout, y).slice(rowText(layout, y).search(/[│├╰╭┬]/))
    expect([of('store').x, of('store').w, of('later').x]).toEqual([x + BRANCH_INDENT, 20, x + BRANCH_INDENT])
    for (const h of layout.hits.filter(h => h.kind === 'branch')) expect(h.x + h.w).toBeLessThanOrEqual(layout.stepX[3] ?? 0)
    expect(['store', 'later', 'merged', 'ended', 'dropped'].map(id => of(id).y)).toEqual([...['store', 'later', 'merged', 'ended', 'dropped'].map(id => of(id).y)].sort((a, b) => a - b))
    const start = of('notebook').h - 1
    expect(Array.from({ length: layout.height - start }, (_, i) => line(start + i))).toEqual([
      '╰┬─────────────────╯',
      '│ ╭──────────────────╮',
      '├─│ ◐ 店舗別     0/2 │',
      '│ ├──────────────────┤',
      '│ │ ◐ 集計           │',
      '│ │ ○ 図             │',
      '│ ╰──────────────────╯',
      '│ ╭──────────────────╮',
      '├─│ ○ 後の枝         │',
      '│ ╰──────────────────╯',
      '├╌ ↱ 合流した枝',
      '├╌ ✓ 結論の枝',
      '╰╌ – 見送った枝',
    ])
  })

  test('縦の線は、その下に進行中の枝があれば琥珀色、無ければ薄い灰。枝の箱と項目も進行中だけ琥珀色', () => {
    const layout = layoutGraph(graphModel(branched()), 60)
    const x = layout.stepX[2] ?? 0
    const top = (layout.hits.find(h => h.id === 'store')?.y ?? 0) - 1
    const rail = Array.from({ length: layout.height - top }, (_, i) => layout.rows.get(top + i)?.get(x + 1)?.fg)
    expect(rail.slice(0, 3)).toEqual([COLOR.amber, COLOR.amber, COLOR.amber])
    expect(new Set(rail.slice(3))).toEqual(new Set([COLOR.gray]))
    expect(layout.rows.get(top + 1)?.get(x + 3)?.fg).toBe(COLOR.amber)
    expect(layout.rows.get(top + 4)?.get(x + 5)?.fg).toBe(COLOR.amber)
    expect(layout.rows.get(top + 5)?.get(x + 5)?.fg).toBe(COLOR.gray)
    expect(layout.texts.filter(t => ['store', 'agg'].includes(t.id)).map(t => t.highlight)).toEqual([COLOR.amberGlow, COLOR.amberGlow])
  })

  test('長い題の終わった枝は、枝の箱の右端にそろえて折り返し、その下の枝まで縦の線が続く', () => {
    const flow = flowWith([
      { event: 'done', target: 'a', note: 'x', branch: { title: '指標の定義の見直しと比較', from: 'plan' } },
      { event: 'done', target: 'b', note: 'x', branch: { title: '短い枝', from: 'plan' } },
    ])
    const layout = layoutGraph(graphModel(flow), 60)
    const y = layout.hits.find(h => h.id === 'a')?.y ?? 0
    expect([0, 1, 2].map(i => cropped(layout, 0, y + i, 24, 1)[0])).toEqual([' ├╌ ✓ 指標の定義の見直', ' │    しと比較', ' ╰╌ ✓ 短い枝'])
    expect(layout.hits.find(h => h.id === 'a')).toMatchObject({ kind: 'branch', step: 'plan', h: 2 })
    expect(hitAt(layout, 6, y + 1)?.id).toBe('a')
  })

  test('目標は右端に 1 行で出て、本流がすべて終わると ✓ になる。図の右端は目標の右端', () => {
    const open = layoutGraph(graphModel(flowWith(DOING)), 60)
    expect(open.width).toBe(displayWidth(rowText(open, 1)))
    expect(open.rows.get(1)?.get(4 * (20 + GAP) + 1)).toMatchObject({ ch: '◎', fg: COLOR.accent })
    const all = flowWith(['plan', 'design', 'q1', 'q2', 'q3', 'report'].map(target => ({ event: 'done', target, note: 'x' })))
    const done = layoutGraph(graphModel(all), 60)
    expect(rowText(done, 1)).toMatch(/━━━━ ✓ 離職率の要因のレポートを部会で使える$/)
    expect(done.rows.get(1)?.get(4 * (20 + GAP) + 1)?.fg).toBe(COLOR.done)
    // 目標の無いファイルでは題を出す
    expect(graphModel({ ...all, goal: '' }).goal).toEqual({ text: '離職率の基礎分析', achieved: true })
  })

  test('現在の行は太字になる', () => {
    const layout = layoutGraph(graphModel(flowWith(DOING.slice(0, 4))), 60)
    const x = layout.stepX[2] ?? 0
    expect(rowText(layout, 5).slice(x)).toContain('◐ 問い2')
    expect(layout.rows.get(5)?.get(x + 2)?.bold).toBe(true)
    expect(layout.rows.get(6)?.get(x + 4)?.bold).toBe(true)
    expect(layout.rows.get(3)?.get(x + 2)?.bold).toBe(false)
  })

  test('選んでいる箱の枠は太字になる', () => {
    const layout = layoutGraph(graphModel(flowWith(DOING)), 60, 'design')
    const x = layout.stepX[1] ?? 0
    expect(layout.rows.get(0)?.get(x)?.bold).toBe(true)
    expect(layout.rows.get(0)?.get(0)?.bold).toBe(false)
  })
})

describe('切り出し', () => {
  test('切り出した行は表示の幅を超えず、左右の端が全角の途中に当たると空白になる', () => {
    const layout = layoutGraph(graphModel(flowWith(DOING)), 60)
    for (let x = 0; x < layout.width; x += 1) {
      for (const line of cropped(layout, x, 0, 37, layout.height)) expect(displayWidth(line)).toBeLessThanOrEqual(37)
    }
    // 「計画」の「計」は 4・5 桁目。5 桁目から切り出すと、左端は空白になる
    expect(cropped(layout, 5, 1, 10, 1)[0]?.startsWith(' ')).toBe(true)
    // 右端が「計」の左半分(4 桁目)に当たるときも空白になる
    expect(cropped(layout, 0, 1, 5, 1)[0]).toBe('│ ✓')
  })
})

describe('図を動かす', () => {
  const setup = (columns = 60): { model: GraphModel; layout: Layout } => {
    const model = graphModel(flowWith(DOING))
    return { model, layout: layoutGraph(model, columns) }
  }

  test('図の端より先には動かない', () => {
    const { layout } = setup()
    expect(clampPan(layout, { x: -5, y: -3 }, 60, 10)).toEqual({ x: 0, y: 0 })
    expect(clampPan(layout, { x: 999, y: 999 }, 60, 10)).toEqual({ x: layout.width - 60, y: layout.height - 10 })
  })

  test('現在地に寄せると、工程の箱が横の中央に来て、現在地の枝の箱の全体が図に入る', () => {
    const { model, layout } = setup()
    const pan = panToCurrent(model, layout, 60, 8)
    const x = layout.stepX[2] ?? 0
    expect(pan.x).toBe(x + 10 - 30)
    const hit = layout.hits.find(h => h.id === 'missing')
    if (!hit) throw new Error('no missing')
    expect(hit.y).toBeGreaterThanOrEqual(pan.y)
    expect(hit.y + hit.h).toBeLessThanOrEqual(pan.y + 8)
  })

  test('いちばん左・いちばん右の工程は端に寄り、現在地が空なら完了・見送りでない最初の工程に寄せる', () => {
    const { model, layout } = setup()
    expect(panToStep(model, layout, 'plan', 60, 8).x).toBe(0)
    // 右端は目標の右端なので、目標が短いときだけ端に寄る
    expect(panToStep(model, layout, 'report', 60, 8).x).toBe((layout.stepX[3] ?? 0) + 10 - 30)
    const short = layoutGraph({ ...model, goal: { text: '完了', achieved: false } }, 60)
    expect(panToStep(model, short, 'report', 60, 8).x).toBe(short.width - 60)
    const empty = graphModel(flowWith([{ event: 'done', target: 'plan', note: 'x' }]))
    const emptyLayout = layoutGraph(empty, 60)
    expect(panToCurrent(empty, emptyLayout, 40, 8).x).toBe(panToStep(empty, emptyLayout, 'design', 40, 8).x)
  })

  test('箱の全体が外にある本流の工程の数を数え、一部が見えている工程と目標は数えない', () => {
    const { layout } = setup()
    expect(outside(layout, 0, 60)).toEqual({ left: 0, right: 1 })
    expect(outside(layout, 25, 60)).toEqual({ left: 1, right: 0 })
    expect(outside(layout, 30, 40)).toEqual({ left: 1, right: 1 })
  })

  test('注目の工程は、箱の中央が図の中央にいちばん近い工程', () => {
    const { model, layout } = setup()
    expect(focusAt(model, layout, 0, 20)).toBe('plan')
    expect(focusAt(model, layout, layout.stepX[2] ?? 0, 20)).toBe('notebook')
  })

  test('セルの位置から箱を引き、何も無いところは undefined', () => {
    const { layout } = setup()
    expect(hitAt(layout, 1, 1)?.id).toBe('plan')
    expect(hitAt(layout, 21, 1)).toBeUndefined()
    const d1 = layout.hits.find(h => h.id === 'missing')
    if (!d1) throw new Error('no missing')
    expect(hitAt(layout, d1.x + 3, d1.y + 1)).toMatchObject({ id: 'missing', kind: 'branch', step: 'notebook' })
  })

  test('1 セル以内の動きは押す、2 セル以上はドラッグ', () => {
    expect(isDrag(1, 1)).toBe(false)
    expect(isDrag(-1, 0)).toBe(false)
    expect(isDrag(2, 0)).toBe(true)
    expect(isDrag(0, -2)).toBe(true)
  })

  test('図の行数はペインの行数の 6 割で、6 行を残し、4 行を下回らない', () => {
    expect(graphRows(38)).toBe(22)
    expect(graphRows(16)).toBe(9)
    expect(graphRows(13)).toBe(7)
    expect(graphRows(8)).toBe(4)
  })
})

describe('折り返し', () => {
  test('題と項目は箱の幅で折り返し、2 行目からは 2 桁下げる。英数字の語は空白で折り返す', () => {
    expect(wrapHanging('✓ 一覧への追加と PR', 16, 16)).toEqual(['✓ 一覧への追加と', '  PR'])
    expect(wrapHanging('○ Claude と Codex のレビュー', 16, 16)).toEqual(['○ Claude と', '  Codex のレビュ', '  ー'])
    expect(wrapHanging('短い題', 16, 16)).toEqual(['短い題'])
    for (const line of wrapHanging('とても長い題を持つ工程の名前でも、どの行も幅に収まる', 14, 16)) expect(displayWidth(line)).toBeLessThanOrEqual(16)
  })

  test('折り返した題の分だけ箱が縦に伸びる', () => {
    const made = createFlow({ title: 't', goal: 'g', steps: [{ id: 'a', title: 'とても長い題を持つ工程の名前' }, { id: 'b', title: 'b' }] }, ctx)
    if (!made.ok) throw new Error(made.reason)
    const layout = layoutGraph(graphModel(made.flow), 60)
    expect(rowText(layout, 1)).toContain('│ ○ とても長い題を │')
    expect(rowText(layout, 2)).toContain('│   持つ工程の名前 │')
    expect(layout.hits.find(h => h.id === 'a')?.h).toBe(4)
  })
})

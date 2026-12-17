import { describe, expect, test } from 'claude-code/testing'

import {
  addAutoArtifacts,
  applyMark,
  applySet,
  createFlow,
  currentOf,
  findRow,
  isoLocal,
  isValidName,
  LEFTOVER_NOTE,
  logSkill,
  newIdsIn,
  readFlow,
  settle,
  splitBranch,
  stepStatusFromItems,
  touchSession,
  writeFlow,
} from './flow'
import type { Accepted, Context, Flow, Item, MarkInput, Outcome, Step } from './flow'

const ctx: Context = { now: '2026-12-11T09:48:00+09:00', session: '3f9a1c2e' }
const other: Context = { now: '2026-12-11T10:00:00+09:00', session: 'aaaa1111' }
const GOAL = '離職率の要因のレポートを部会で使える'

function made(): Flow {
  const out = createFlow(
    {
      name: 'turnover',
      title: '離職率の基礎分析',
      goal: GOAL,
      source: 'docs/plan.md',
      steps: [
        { id: 'design', title: '分析設計', done_when: '分析設計 md の合意' },
        {
          id: 'notebook',
          title: 'notebook',
          items: [
            { id: 'q1', title: '対象の基本情報', done_when: 'まとめ表に回答がある' },
            { id: 'q4', title: '離職率の推移' },
          ],
        },
        { id: 'report', title: 'レポート' },
      ],
    },
    ctx,
  )
  if (!out.ok) throw new Error(out.reason)
  return out.flow
}

function ok(out: Outcome): Flow {
  if (!out.ok) throw new Error(out.reason)
  return out.flow
}

function no(out: Outcome): string {
  if (out.ok) throw new Error('受け付けてしまった')
  return out.reason
}

function accepted(out: Outcome): Accepted {
  if (!out.ok) throw new Error(out.reason)
  return out
}

const mark = (flow: Flow, input: MarkInput) => applyMark(flow, input, ctx)
/** 別のセッションの申告 */
const markBy = (who: Context, flow: Flow, input: MarkInput) => applyMark(touchSession(flow, who), input, who)
const set = (flow: Flow, input: Parameters<typeof applySet>[1]) => applySet(flow, input, ctx)
const stepOf = (flow: Flow, id: string): Step => {
  const step = flow.steps.find(s => s.id === id)
  if (!step) throw new Error(`no step ${id}`)
  return step
}

/** q4 を始め、そこから項目 2 つの枝 by-store を分けたフロー */
function branched(): Flow {
  const flow = ok(mark(made(), { event: 'start', target: 'q4' }))
  return ok(
    set(flow, {
      steps: [{ id: 'by-store', title: '店舗別の深掘り', from: 'q4', items: [{ id: 'extra-agg', title: '追加の集計' }, { id: 'extra-fig', title: '図の作成' }] }],
    }),
  )
}
const row = (flow: Flow, id: string): Item => {
  const ref = findRow(flow, id)
  if (!ref) throw new Error(`no ${id}`)
  return ref.item ?? ref.step
}

describe('作る', () => {
  test('工程と項目を todo で作り、経路に作成とセッションを残す', () => {
    const flow = made()
    expect(flow.status).toBe('active')
    expect(flow.current).toBe('')
    expect(flow.steps.map(s => [s.id, s.status])).toEqual([
      ['design', 'todo'],
      ['notebook', 'todo'],
      ['report', 'todo'],
    ])
    expect(flow.log.map(e => e.event)).toEqual(['init', 'session'])
    expect(flow.sessions).toEqual([{ id: '3f9a1c2e', started: ctx.now, current: '' }])
    expect([flow.version, flow.goal]).toEqual([2, GOAL])
  })

  test('題・工程の無い作成と、使えない id は受け付けない', () => {
    expect(no(createFlow({ title: 'a', goal: 'g', steps: [] }, ctx))).toMatch(/steps/)
    expect(no(createFlow({ goal: 'g', steps: [{ id: 'a', title: 'A' }] }, ctx))).toMatch(/title/)
    expect(no(createFlow({ title: 'a', goal: 'g', steps: [{ id: 'A b', title: 'x' }] }, ctx))).toMatch(/英小文字/)
    expect(no(createFlow({ title: 'a', goal: 'g', steps: [{ id: 'a', title: 'x' }, { id: 'a', title: 'y' }] }, ctx))).toMatch(/重複/)
  })

  test('goal が無いと受け付けない。from は省くと本流、id を書くと枝になる', () => {
    expect(no(createFlow({ title: 'a', steps: [{ id: 'a', title: 'A' }] }, ctx))).toMatch(/goal/)
    expect(no(createFlow({ title: 'a', goal: ' ', steps: [{ id: 'a', title: 'A' }] }, ctx))).toMatch(/goal/)
    const flow = ok(createFlow({ title: 'a', goal: 'g', steps: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B', from: '' }, { id: 'c', title: 'C', from: 'a' }] }, ctx))
    expect(flow.steps.map(s => s.from)).toEqual([undefined, undefined, 'a'])
    expect(no(createFlow({ title: 'a', goal: 'g', steps: [{ id: 'a', title: 'A', from: 'b' }, { id: 'b', title: 'B', from: 'a' }] }, ctx))).toMatch(/本流の工程が 1 つも/)
  })

  test('名前に使えるのは英小文字・数字・- で、init・off・web は使えない', () => {
    expect(isValidName('turnover-2')).toBe(true)
    for (const name of ['init', 'off', 'web', 'Turnover', 'a/b', '../x', '', 'a.b']) expect(isValidName(name), name).toBe(false)
  })
})

describe('状態の移り方', () => {
  test('start は todo か doing の行を doing にし、現在地を移す。doing の行への start で戻る', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'q1' }))
    expect(row(flow, 'q1').status).toBe('doing')
    expect(flow.current).toBe('q1')
    flow = ok(mark(flow, { event: 'start', target: 'q4' }))
    expect(row(flow, 'q1').status).toBe('doing')
    expect(flow.current).toBe('q4')
    flow = ok(mark(flow, { event: 'start', target: 'q1' }))
    expect(flow.current).toBe('q1')
  })

  test('start は done・skipped の行と、項目を持つ工程を受け付けない', () => {
    let flow = ok(mark(made(), { event: 'done', target: 'q1', note: '済' }))
    expect(no(mark(flow, { event: 'start', target: 'q1' }))).toMatch(/reopen/)
    expect(no(mark(flow, { event: 'start', target: 'notebook' }))).toMatch(/項目を持つ工程/)
    expect(no(mark(flow, { event: 'start', target: 'nope' }))).toMatch(/ありません/)
    flow = ok(mark(flow, { event: 'skip', target: 'q4', note: '不要' }))
    expect(no(mark(flow, { event: 'start', target: 'q4' }))).toMatch(/skipped/)
  })

  test('done は成果物か note が要り、現在地なら空にする', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'design' }))
    expect(no(mark(flow, { event: 'done', target: 'design' }))).toMatch(/artifacts/)
    flow = ok(mark(flow, { event: 'done', target: 'design', artifacts: [{ path: 'docs/design.md' }] }))
    expect(row(flow, 'design').status).toBe('done')
    expect(row(flow, 'design').artifacts).toEqual([{ path: 'docs/design.md' }])
    expect(flow.current).toBe('')
  })

  test('枝が分かれている行もそのまま done にでき、結果に終わっていない枝が返る', () => {
    let flow = ok(mark(branched(), { event: 'start', target: 'extra-agg' }))
    flow = ok(mark(flow, { event: 'done', target: 'missing', note: '入力漏れ', branch: { title: '3月の欠損の調査', from: 'q4' } }))
    const out = accepted(mark(flow, { event: 'done', target: 'q4', note: 'x' }))
    expect(row(out.flow, 'q4').status).toBe('done')
    expect(out.openBranches?.map(b => b.id)).toEqual(['by-store'])
    expect(out.achieved).toBeUndefined()
    // 枝の無い行では付かない
    expect(accepted(mark(flow, { event: 'done', target: 'q1', note: 'x' })).openBranches).toBeUndefined()
  })

  test('done は todo の行も受け付け、現在地でなければ現在地を変えない', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'q4' }))
    flow = ok(mark(flow, { event: 'done', target: 'q1', note: '先に済んでいた' }))
    expect(row(flow, 'q1').status).toBe('done')
    expect(row(flow, 'q1').done_note).toBe('先に済んでいた')
    expect(flow.current).toBe('q4')
  })

  test('auto の成果物だけでは done にできない', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'q4' }))
    flow = ok(addAutoArtifacts(flow, [{ path: 'docs/a.md' }], ctx))
    expect(no(mark(flow, { event: 'done', target: 'q4' }))).toMatch(/artifacts/)
  })

  test('skip は理由が要り、done・skipped の行は受け付けない', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'q4' }))
    expect(no(mark(flow, { event: 'skip', target: 'q4' }))).toMatch(/note/)
    flow = ok(mark(flow, { event: 'skip', target: 'q4', note: '別の分析で扱う' }))
    expect(row(flow, 'q4').status).toBe('skipped')
    expect(flow.current).toBe('')
    expect(no(mark(flow, { event: 'skip', target: 'q4', note: 'x' }))).toMatch(/skip できるのは/)
    expect(no(mark(flow, { event: 'done', target: 'q4', note: 'x' }))).toMatch(/done にできるのは/)
    expect(row(ok(mark(flow, { event: 'reopen', target: 'q4' })), 'q4').status).toBe('doing')
    flow = ok(mark(flow, { event: 'done', target: 'q1', note: 'x' }))
    expect(no(mark(flow, { event: 'done', target: 'q1', note: 'x' }))).toMatch(/done にできるのは/)
    expect(no(mark(flow, { event: 'skip', target: 'q1', note: 'x' }))).toMatch(/skip できるのは/)
  })

  test('reopen は done・skipped の行を doing に戻し、メモと成果物を残す', () => {
    let flow = ok(mark(made(), { event: 'done', target: 'design', note: '合意', artifacts: [{ path: 'd.md' }] }))
    expect(no(mark(flow, { event: 'reopen', target: 'q1' }))).toMatch(/reopen できるのは/)
    flow = ok(mark(flow, { event: 'reopen', target: 'design' }))
    expect(row(flow, 'design').status).toBe('doing')
    expect(row(flow, 'design').done_note).toBe('合意')
    expect(row(flow, 'design').artifacts).toEqual([{ path: 'd.md' }])
    expect(flow.current).toBe('design')
  })

  test('artifact_add と artifact_remove は、行か枝があれば状態を変えずに成果物を変える', () => {
    let flow = ok(mark(made(), { event: 'artifact_add', target: 'q1', artifacts: [{ url: 'https://example.com/pull/3', label: 'PR #3' }] }))
    expect(row(flow, 'q1').status).toBe('todo')
    expect(row(flow, 'q1').artifacts).toEqual([{ url: 'https://example.com/pull/3', label: 'PR #3' }])
    expect(no(mark(flow, { event: 'artifact_add', target: 'q1' }))).toMatch(/1 つ以上/)
    expect(no(mark(flow, { event: 'artifact_add', target: 'zz', artifacts: [{ path: 'a.md' }] }))).toMatch(/ありません/)
    expect(no(mark(flow, { event: 'artifact_remove', target: 'q1', artifacts: [{ path: 'a.md' }] }))).toMatch(/ありません/)
    flow = ok(mark(flow, { event: 'artifact_remove', target: 'q1', artifacts: [{ url: 'https://example.com/pull/3' }] }))
    expect(row(flow, 'q1').artifacts).toEqual([])
    // 項目を持つ工程と、終わった枝・その項目にも付けられる
    flow = ok(mark(flow, { event: 'artifact_add', target: 'notebook', artifacts: [{ path: 'nb.py' }] }))
    expect(stepOf(flow, 'notebook').artifacts).toEqual([{ path: 'nb.py' }])
    flow = ok(mark(branched(), { event: 'done', target: 'by-store', note: '済' }))
    flow = ok(mark(flow, { event: 'artifact_add', target: 'by-store', artifacts: [{ path: 'a.md' }] }))
    flow = ok(mark(flow, { event: 'artifact_add', target: 'extra-fig', artifacts: [{ path: 'b.md' }] }))
    expect([stepOf(flow, 'by-store').artifacts, row(flow, 'extra-fig').artifacts]).toEqual([[{ path: 'a.md' }], [{ path: 'b.md' }]])
  })

  test('成果物の path はリポジトリの中の相対パス、url は http(s) だけ', () => {
    const flow = made()
    expect(no(mark(flow, { event: 'artifact_add', target: 'q1', artifacts: [{ path: '/etc/passwd' }] }))).toMatch(/相対パス/)
    expect(no(mark(flow, { event: 'artifact_add', target: 'q1', artifacts: [{ path: '../x.md' }] }))).toMatch(/\.\./)
    expect(no(mark(flow, { event: 'artifact_add', target: 'q1', artifacts: [{ url: 'javascript:alert(1)' }] }))).toMatch(/http/)
    expect(no(mark(flow, { event: 'artifact_add', target: 'q1', artifacts: [{ path: 'a.md', url: 'https://x' }] }))).toMatch(/どちらか/)
  })

  test('知らない出来事と、終了したフローへの申告は受け付けない', () => {
    for (const event of ['finish', 'detour_open', 'merge']) expect(no(mark(made(), { event, target: 'q1' })), event).toMatch(/event/)
    const closed = ok(applySet(made(), { status: 'closed', note: '中止' }, ctx))
    expect(no(mark(closed, { event: 'start', target: 'q1' }))).toMatch(/closed/)
  })
})

describe('工程とフローの状態', () => {
  test('項目の状態から工程の状態が決まる', () => {
    const item = (status: Item['status']) => ({ id: 'x', title: 'x', status, done_when: '', done_note: '', artifacts: [] })
    expect(stepStatusFromItems([item('skipped'), item('skipped')])).toBe('skipped')
    expect(stepStatusFromItems([item('done'), item('skipped')])).toBe('done')
    expect(stepStatusFromItems([item('todo'), item('todo')])).toBe('todo')
    expect(stepStatusFromItems([item('done'), item('todo')])).toBe('doing')
    expect(stepStatusFromItems([item('todo'), item('skipped')])).toBe('doing')
  })

  test('本流がすべて終わると目標を達成し、終わっていない枝が残ると done にならない。reopen と項目の追加で active に戻る', () => {
    let flow = ok(mark(branched(), { event: 'done', target: 'design', note: 'a' }))
    flow = ok(mark(flow, { event: 'done', target: 'q1', note: 'a' }))
    flow = ok(mark(flow, { event: 'done', target: 'q4', note: 'a' }))
    const last = accepted(mark(flow, { event: 'skip', target: 'report', note: '不要' }))
    expect([last.achieved, last.openBranches?.map(b => b.id)]).toEqual([true, ['by-store']])
    flow = last.flow
    expect(flow.steps.filter(s => !s.from).map(s => s.status)).toEqual(['done', 'done', 'skipped'])
    expect(flow.status).toBe('active')
    flow = ok(mark(flow, { event: 'skip', target: 'by-store', note: '別の機会に' }))
    expect(flow.status).toBe('done')
    expect(ok(mark(flow, { event: 'reopen', target: 'q1' })).status).toBe('active')
    expect(ok(mark(flow, { event: 'reopen', target: 'by-store' })).status).toBe('active')
    expect(ok(set(flow, { steps: [{ id: 'notebook', items: [{ id: 'q5', title: '残業との関係' }] }] })).status).toBe('active')
    expect(ok(set(flow, { steps: [{ id: 'next', title: '次の版', from: '' }] })).status).toBe('active')
    expect(ok(set(flow, { steps: [{ id: 'side', title: '別案', from: 'report' }] })).status).toBe('active')
  })

  test('closed は flow_set で指定し、active で戻す', () => {
    const closed = ok(applySet(made(), { status: 'closed', note: '中止' }, ctx))
    expect(closed.status).toBe('closed')
    expect(closed.log.at(-1)).toMatchObject({ event: 'status', title: 'closed', note: '中止' })
    expect(ok(applySet(closed, { status: 'active' }, ctx)).status).toBe('active')
    expect(no(applySet(made(), { status: 'done' }, ctx))).toMatch(/closed/)
  })
})

describe('flow_set の更新', () => {
  test('同じ id の題と完了条件を直し、状態・成果物を残す。入力に無いものは変えない', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'q4', artifacts: [{ path: 'nb.py' }] }))
    const before = row(flow, 'q1')
    flow = ok(applySet(flow, { steps: [{ id: 'notebook', items: [{ id: 'q4', title: '離職率の月次推移', done_when: '図がある' }] }], note: '題を具体化' }, ctx))
    const q4 = row(flow, 'q4')
    expect([q4.title, q4.done_when, q4.status, q4.artifacts]).toEqual(['離職率の月次推移', '図がある', 'doing', [{ path: 'nb.py' }]])
    expect(row(flow, 'q1')).toEqual(before)
    expect(flow.log.at(-1)).toMatchObject({ event: 'edit', target: 'q4', title: '離職率の月次推移', note: '題を具体化' })
  })

  test('新しい工程・項目は親の末尾に、after があればその直後に入れ、経路に add を残す', () => {
    let flow = ok(applySet(made(), { steps: [{ id: 'review', title: 'レビュー', after: 'notebook', from: '' }, { id: 'share', title: '共有', from: '' }] }, ctx))
    expect(flow.steps.map(s => s.id)).toEqual(['design', 'notebook', 'review', 'report', 'share'])
    flow = ok(applySet(flow, { steps: [{ id: 'notebook', items: [{ id: 'q2', title: '部署別', after: 'q1' }, { id: 'q9', title: '最後' }] }] }, ctx))
    expect(flow.steps[1]?.items.map(i => i.id)).toEqual(['q1', 'q2', 'q4', 'q9'])
    expect(flow.log.filter(e => e.event === 'add').map(e => e.target)).toEqual(['review', 'share', 'q2', 'q9'])
    expect(no(applySet(flow, { steps: [{ id: 'x', title: 'x', after: 'nope', from: '' }] }, ctx))).toMatch(/after/)
  })

  test('すでにあるフローへの工程の追加は from が無いと受け付けず、理由に目標が入る。項目の追加には求めない', () => {
    const reason = no(set(made(), { steps: [{ id: 'v2', title: '次の版の設計' }] }))
    expect(reason).toContain('工程「次の版の設計」が本流か枝かを from で示す')
    expect(reason).toContain(`目標は「${GOAL}」`)
    expect(stepOf(ok(set(made(), { steps: [{ id: 'v2', title: '次の版の設計', from: '' }] })), 'v2').from).toBeUndefined()
    expect(stepOf(ok(set(made(), { steps: [{ id: 'v2', title: '別案', from: 'q1' }] })), 'v2').from).toBe('q1')
    expect(ok(set(made(), { steps: [{ id: 'notebook', items: [{ id: 'q9', title: '最後' }] }] })).steps[1]?.items).toHaveLength(3)
  })

  test('目標の変更は、前後の目標と理由を経路に残す。最初の登録では新しい目標だけを残す', () => {
    const flow = ok(set(made(), { goal: '要因の\nレポートがある', note: '範囲を絞った' }))
    expect(flow.goal).toBe('要因の レポートがある')
    expect(flow.log.at(-1)).toMatchObject({ event: 'edit', target: '', title: '離職率の基礎分析', note: `目標: ${GOAL} → 要因の レポートがある。範囲を絞った` })
    const first = ok(set({ ...made(), goal: '' }, { goal: GOAL }))
    expect(first.log.at(-1)?.note).toBe(`目標: ${GOAL}`)
    expect(no(set(made(), { goal: GOAL }))).toMatch(/変更がありません/)
  })

  test('別のセッションが先に追加した id は、題の変更や移動として当てずに断る', () => {
    const input = { steps: [{ id: 'extra', title: '別案', from: 'q1' }, { id: 'notebook', items: [{ id: 'q9', title: '追加' }] }] }
    const added = newIdsIn(made(), input)
    expect([...added]).toEqual(['extra', 'q9'])
    const raced = ok(applySet(made(), { steps: [{ id: 'extra', title: '先に追加', from: '' }] }, other))
    expect(no(applySet(raced, input, ctx, added))).toMatch(/extra は、別のセッションが先に追加/)
    expect(ok(applySet(made(), input, ctx, added)).steps.map(s => s.id)).toContain('extra')
  })

  test('ほかの行で使っている id と、題の無い新しい行は受け付けない', () => {
    expect(no(applySet(made(), { steps: [{ id: 'q1', title: '工程にする' }] }, ctx))).toMatch(/の項目。枝にするときは from/)
    expect(no(applySet(made(), { steps: [{ id: 'report', items: [{ id: 'q1', title: '移す' }] }] }, ctx))).toMatch(/ほかの工程/)
    expect(no(applySet(made(), { steps: [{ id: 'new', from: '' }] }, ctx))).toMatch(/title/)
    expect(no(applySet(made(), {}, ctx))).toMatch(/変更がありません/)
  })

  test('項目の無い工程に項目を足すと、工程の状態は項目から決まり、現在地が工程なら空にする', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'report' }))
    flow = ok(applySet(flow, { steps: [{ id: 'report', items: [{ id: 'r1', title: '下書き' }] }] }, ctx))
    expect(row(flow, 'report').status).toBe('todo')
    expect(flow.current).toBe('')
  })
})

describe('読み書きと検査', () => {
  test('書いたものを読むと同じフローになる', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'q4', artifacts: [{ url: 'https://example.com/pull/12', label: 'PR #12' }] }))
    flow = ok(mark(flow, { event: 'start', target: 'missing', branch: { title: '3月の "欠損" の調査', from: 'q4', done_when: '原因が分かる' } }))
    flow = ok(mark(flow, { event: 'done', target: 'missing', note: '入力漏れ', to: 'report' }))
    const read = readFlow(writeFlow(flow))
    if (!read.ok) throw new Error(read.reason)
    expect(read.flow).toEqual(flow)
    expect(read.warnings).toEqual([])
  })

  test('キーの順は書くたびに同じ', () => {
    const flow = made()
    const text = writeFlow(flow)
    expect(text.split('\n').slice(0, 8)).toEqual([
      'version: 2',
      'title: "離職率の基礎分析"',
      `goal: "${GOAL}"`,
      'source: "docs/plan.md"',
      'status: "active"',
      'current: ""',
      `updated: "${ctx.now}"`,
      'steps:',
    ])
    expect(writeFlow(made())).toBe(text)
  })

  test('重複した id、指す先の無い current、知らない version は検査で止める', () => {
    const base = writeFlow(made())
    const dup = base.replace('id: "q4"', 'id: "q1"')
    const dupRead = readFlow(dup)
    expect(dupRead.ok).toBe(false)
    if (!dupRead.ok) {
      expect(dupRead.reason).toMatch(/q1 が重複/)
      const second = dup.split('\n').map((l, i) => [l, i + 1] as const).filter(([l]) => l.includes('id: "q1"'))[1]
      expect(dupRead.line).toBe(second?.[1])
    }
    const current = readFlow(base.replace('current: ""', 'current: "nope"'))
    expect(!current.ok && current.reason).toMatch(/current/)
    const version = readFlow(base.replace('version: 2', 'version: 3'))
    expect(!version.ok && version.reason).toMatch(/version/)
    const status = readFlow(base.replace('status: "todo"', 'status: "wip"'))
    expect(!status.ok && status.reason).toMatch(/status/)
  })

  test('枝や枝の項目を指す from、本流の工程を指さない to、完了していない枝の to は検査で止める', () => {
    const merged = ok(mark(branched(), { event: 'done', target: 'by-store', note: '済', to: 'report' }))
    const flow = ok(set(merged, { steps: [{ id: 'alt', title: '別案', from: 'design' }] }))
    const change = (id: string, next: Partial<Step>) => {
      const read = readFlow(writeFlow({ ...flow, steps: flow.steps.map(s => (s.id === id ? { ...s, ...next } : s)) }))
      return read.ok ? '読めた' : read.reason
    }
    expect(change('alt', { title: '別案 2' })).toBe('読めた')
    expect(change('alt', { from: 'by-store' })).toMatch(/alt の from が、枝か枝の項目/)
    expect(change('alt', { from: 'extra-agg' })).toMatch(/alt の from が、枝か枝の項目/)
    expect(change('alt', { from: 'nope' })).toMatch(/nope がありません/)
    expect(change('by-store', { to: 'q1' })).toMatch(/to が、本流の工程ではない/)
    expect(change('by-store', { to: 'alt' })).toMatch(/to が、本流の工程ではない/)
    expect(change('alt', { to: 'report' })).toMatch(/完了した枝だけ/)
    expect(change('design', { to: 'report' })).toMatch(/完了した枝だけ/)
  })

  test('経路の対象が無いときは、警告にとどめる', () => {
    const text = writeFlow(made()).replace('event: "init"\n    target: ""', 'event: "init"\n    target: "gone"')
    const read = readFlow(text)
    expect(read.ok && read.warnings.length).toBe(1)
  })

  test('崩れた yaml は行番号つきで止める', () => {
    const read = readFlow('version: 2\ntitle: "a\n')
    expect(read.ok).toBe(false)
    if (!read.ok) expect(read.line).toBe(2)
  })
})

describe('経路とセッション', () => {
  test('経路には、そのときの題が残る', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'q4' }))
    flow = ok(applySet(flow, { steps: [{ id: 'notebook', items: [{ id: 'q4', title: '新しい題' }] }] }, ctx))
    expect(flow.log.find(e => e.event === 'start')?.title).toBe('離職率の推移')
  })

  test('セッションは最初の更新で 1 回だけ記録する', () => {
    let flow = touchSession(made(), other)
    flow = touchSession(flow, other)
    expect(flow.sessions.map(s => s.id)).toEqual(['3f9a1c2e', 'aaaa1111'])
    expect(flow.log.filter(e => e.event === 'session').map(e => e.session)).toEqual(['3f9a1c2e', 'aaaa1111'])
  })

  test('自動の成果物は、このセッションの現在地の行か枝に auto で付け、現在地が空なら受け付けない', () => {
    expect(no(addAutoArtifacts(made(), [{ path: 'a.md' }], ctx))).toMatch(/現在地が空/)
    let flow = ok(mark(made(), { event: 'start', target: 'q4' }))
    flow = ok(addAutoArtifacts(flow, [{ path: 'a.md' }], ctx))
    expect(row(flow, 'q4').artifacts).toEqual([{ path: 'a.md', auto: true }])
    expect(no(addAutoArtifacts(flow, [{ path: 'a.md' }], ctx))).toMatch(/すでに/)
    // 別のセッションが枝を始めても、自分の成果物は自分の現在地に付く
    flow = ok(markBy(other, flow, { event: 'start', target: 'alt', branch: { title: '別案', from: 'q4' } }))
    expect(row(ok(addAutoArtifacts(flow, [{ path: 'b.md' }], ctx)), 'q4').artifacts).toHaveLength(2)
    flow = ok(addAutoArtifacts(flow, [{ url: 'https://example.com/pull/9' }], other))
    expect(row(flow, 'alt').artifacts).toEqual([{ url: 'https://example.com/pull/9', auto: true }])
    expect(flow.log.at(-1)).toMatchObject({ event: 'artifact', target: 'alt', note: 'https://example.com/pull/9' })
  })

  test('申告に挙げた成果物は auto を外す', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'q4' }))
    flow = ok(addAutoArtifacts(flow, [{ path: 'a.md' }], ctx))
    flow = ok(mark(flow, { event: 'done', target: 'q4', artifacts: [{ path: 'a.md' }] }))
    expect(row(flow, 'q4').artifacts).toEqual([{ path: 'a.md' }])
  })

  test('skill の起動を経路に残す', () => {
    const flow = ok(logSkill(ok(mark(made(), { event: 'start', target: 'q1' })), 'analysis-notebook', ctx))
    expect(flow.log.at(-1)).toMatchObject({ event: 'skill', target: 'q1', title: 'analysis-notebook' })
  })

  test('settle は渡したフローを変えない', () => {
    const flow = made()
    const copy = JSON.parse(JSON.stringify(flow))
    settle(flow)
    expect(flow).toEqual(copy)
  })
})

test('時刻を時間帯つきで書く', () => {
  expect(isoLocal(Date.UTC(2026, 11, 11, 0, 48, 5), 540)).toBe('2026-12-11T09:48:05+09:00')
  expect(isoLocal(Date.UTC(2026, 0, 1, 3, 0, 0), -300)).toBe('2025-12-31T22:00:00-05:00')
})

test('リストのはずのキーがマップなら、崩れたファイルとして断る', () => {
  const text = writeFlow(made()).replace(/sessions:\n  - id: ("[^"]*")\n    started: ("[^"]*")\n    current: ""/, 'sessions:\n  id: $1\n  started: $2')
  expect(text).toContain('sessions:\n  id:')
  const read = readFlow(text)
  expect(read.ok).toBe(false)
  if (!read.ok) expect(read.reason).toContain('sessions')
})

test('セッションの完全な ID を読み書きでき、無い行も読める。記録済みのセッションに無ければ補う', () => {
  const full = { ...ctx, full: '3f9a1c2e-1111-2222' }
  let flow = touchSession(made(), full)
  expect(flow.sessions.at(-1)).toMatchObject({ id: '3f9a1c2e', full: '3f9a1c2e-1111-2222' })
  const read = readFlow(writeFlow(flow))
  expect(read.ok && read.flow.sessions.at(-1)).toMatchObject({ full: '3f9a1c2e-1111-2222' })

  const bare = { ...made(), sessions: [{ id: '3f9a1c2e', started: ctx.now }] }
  const text = writeFlow(bare)
  expect(text).not.toContain('full')
  const again = readFlow(text)
  expect(again.ok && again.flow.sessions).toEqual([{ id: '3f9a1c2e', started: ctx.now }])
  flow = touchSession(bare, full)
  expect(flow.sessions).toEqual([{ id: '3f9a1c2e', full: '3f9a1c2e-1111-2222', started: ctx.now, current: '' }])
})

describe('枝の状態', () => {
  test('項目を持つ枝は、項目がすべて終わっても doing のまま。枝に done・skip を申告して終える', () => {
    let flow = branched()
    expect(stepOf(flow, 'by-store').status).toBe('todo')
    expect(no(mark(flow, { event: 'start', target: 'by-store' }))).toMatch(/項目を持つ枝/)
    flow = ok(mark(flow, { event: 'done', target: 'extra-agg', note: '12 店舗' }))
    flow = ok(mark(flow, { event: 'skip', target: 'extra-fig', note: '不要' }))
    expect(stepOf(flow, 'by-store').status).toBe('doing')
    expect(no(mark(flow, { event: 'done', target: 'by-store' }))).toMatch(/note\(結論\)/)
    expect(no(mark(flow, { event: 'done', target: 'by-store', artifacts: [{ path: 'a.md' }] }))).toMatch(/note\(結論\)/)
    expect(no(mark(flow, { event: 'skip', target: 'by-store' }))).toMatch(/note\(見送る理由\)/)
    expect(stepOf(ok(mark(flow, { event: 'skip', target: 'by-store', note: '別の機会に' })), 'by-store')).toMatchObject({ status: 'skipped', done_note: '別の機会に' })
  })

  test('to のある done は合流、無い done は結論だけ。残った項目は見送りになり、項目ごとに経路に残る', () => {
    const merged = ok(mark(branched(), { event: 'done', target: 'by-store', note: '上位 3 店舗の図を使う', to: 'report' }))
    expect(stepOf(merged, 'by-store')).toMatchObject({ status: 'done', to: 'report', done_note: '上位 3 店舗の図を使う' })
    expect(stepOf(merged, 'by-store').items.map(i => [i.status, i.done_note])).toEqual([
      ['skipped', LEFTOVER_NOTE],
      ['skipped', LEFTOVER_NOTE],
    ])
    expect(merged.log.slice(-3).map(e => [e.event, e.target, e.note])).toEqual([
      ['skip', 'extra-agg', '枝を終えたため'],
      ['skip', 'extra-fig', '枝を終えたため'],
      ['merge', 'by-store', '「レポート」に合流。上位 3 店舗の図を使う'],
    ])
    expect(stepOf(merged, 'report').status).toBe('todo')
    const ended = ok(mark(branched(), { event: 'done', target: 'by-store', note: '差は無い' }))
    expect(stepOf(ended, 'by-store').to).toBeUndefined()
    expect(ended.log.at(-1)).toMatchObject({ event: 'done', target: 'by-store', note: '差は無い' })
  })

  test('to は、本流の工程でないとき・枝でない行・done 以外の申告では受け付けない', () => {
    const flow = branched()
    for (const to of ['q1', 'by-store', 'nope']) expect(no(mark(flow, { event: 'done', target: 'by-store', note: 'x', to })), to).toMatch(/合流先の本流の工程/)
    expect(no(mark(flow, { event: 'done', target: 'q4', note: 'x', to: 'report' }))).toMatch(/枝を done にするときだけ/)
    expect(no(mark(flow, { event: 'done', target: 'extra-agg', note: 'x', to: 'report' }))).toMatch(/枝を done にするときだけ/)
    expect(no(mark(flow, { event: 'skip', target: 'by-store', note: 'x', to: 'report' }))).toMatch(/枝を done にするときだけ/)
  })

  test('reopen で to が消え、項目の無い枝は現在地になり、項目を持つ枝では現在地が変わらない', () => {
    let flow = ok(mark(branched(), { event: 'done', target: 'by-store', note: 'x', to: 'report' }))
    expect(flow.current).toBe('q4')
    expect(no(mark(flow, { event: 'done', target: 'by-store', note: 'y' }))).toMatch(/todo か doing の枝だけ/)
    flow = ok(mark(flow, { event: 'reopen', target: 'by-store' }))
    expect([stepOf(flow, 'by-store').status, stepOf(flow, 'by-store').to, flow.current]).toEqual(['doing', undefined, 'q4'])
    // 見送りにした項目は戻さない
    expect(stepOf(flow, 'by-store').items.map(i => i.status)).toEqual(['skipped', 'skipped'])
    expect(no(mark(flow, { event: 'reopen', target: 'by-store' }))).toMatch(/reopen できるのは/)
    flow = ok(mark(flow, { event: 'done', target: 'alt', note: '採らない', branch: { title: '別案', from: 'q4' } }))
    expect(ok(mark(flow, { event: 'reopen', target: 'alt' })).current).toBe('alt')
  })

  test('終わった枝の項目への申告と、項目の追加は受け付けない', () => {
    const flow = ok(mark(branched(), { event: 'done', target: 'by-store', note: 'x' }))
    for (const event of ['start', 'done', 'skip', 'reopen']) expect(no(mark(flow, { event, target: 'extra-agg', note: 'x' })), event).toMatch(/終わった枝/)
    expect(no(set(flow, { steps: [{ id: 'by-store', items: [{ id: 'more', title: '追加' }] }] }))).toMatch(/終わっているので/)
    const again = ok(mark(flow, { event: 'reopen', target: 'by-store' }))
    expect(stepOf(ok(set(again, { steps: [{ id: 'by-store', items: [{ id: 'more', title: '追加' }] }] })), 'by-store').items).toHaveLength(3)
  })
})

describe('flow_mark の branch', () => {
  const alt = { title: '別案の比較', from: 'q4', done_when: '採否が決まる' }

  test('枝の作成と申告が 1 回ででき、経路に add と申告の 2 行が残る', () => {
    const base = ok(mark(made(), { event: 'start', target: 'q4' }))
    const started = ok(mark(base, { event: 'start', target: 'alt', branch: alt }))
    expect(stepOf(started, 'alt')).toMatchObject({ title: '別案の比較', from: 'q4', status: 'doing', done_when: '採否が決まる' })
    expect(started.current).toBe('alt')
    expect(started.log.slice(-2).map(e => [e.event, e.target])).toEqual([
      ['add', 'alt'],
      ['start', 'alt'],
    ])
    const done = ok(mark(base, { event: 'done', target: 'alt', note: '採らない', branch: alt, artifacts: [{ path: 'alt.md' }] }))
    expect(stepOf(done, 'alt')).toMatchObject({ status: 'done', done_note: '採らない', artifacts: [{ path: 'alt.md' }] })
    const merged = ok(mark(base, { event: 'done', target: 'alt', note: '図を使う', to: 'report', branch: alt }))
    expect(merged.log.slice(-2).map(e => e.event)).toEqual(['add', 'merge'])
    expect(stepOf(ok(mark(base, { event: 'skip', target: 'alt', note: 'やらない', branch: alt })), 'alt').status).toBe('skipped')
  })

  test('id がすでにある・題か from が無い・ほかの出来事・申告が通らないときは断り、枝も経路も増えない', () => {
    const base = branched()
    const copy = JSON.parse(JSON.stringify(base))
    expect(no(mark(base, { event: 'start', target: 'by-store', branch: alt }))).toMatch(/すでにあります/)
    expect(no(mark(base, { event: 'start', target: 'q1', branch: alt }))).toMatch(/すでにあります/)
    expect(no(mark(base, { event: 'start', target: 'alt', branch: { from: 'q4' } }))).toMatch(/title/)
    for (const from of [undefined, '']) expect(no(mark(base, { event: 'start', target: 'alt', branch: { title: 'x', from } }))).toMatch(/branch\.from/)
    for (const from of ['by-store', 'extra-agg', 'nope', 'alt']) expect(no(mark(base, { event: 'start', target: 'alt', branch: { title: 'x', from } })), from).toMatch(/from/)
    for (const event of ['reopen', 'artifact_add']) expect(no(mark(base, { event, target: 'alt', branch: alt, artifacts: [{ path: 'a.md' }] }))).toMatch(/start・done・skip だけ/)
    expect(no(mark(base, { event: 'done', target: 'alt', branch: alt }))).toMatch(/結論/)
    expect(no(mark(base, { event: 'start', target: 'Alt 1', branch: alt }))).toMatch(/英小文字/)
    expect(base).toEqual(copy)
  })
})

describe('セッションごとの現在地', () => {
  test('別のセッションの start で自分の現在地は変わらず、フローの current は最後に申告したセッションのものになる', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'q4' }))
    flow = ok(markBy(other, flow, { event: 'start', target: 'q1' }))
    expect([currentOf(flow, ctx.session), currentOf(flow, other.session), flow.current]).toEqual(['q4', 'q1', 'q1'])
    // まだ行の無いセッションは、フローの current を使う
    expect(currentOf(flow, 'new00000')).toBe('q1')
    expect(currentOf(touchSession(flow, { ...other, session: 'new00000' }), 'new00000')).toBe('q1')
    // 自分の行の空の current は「現在地が無い」で、フローの current には戻らない
    flow = ok(mark(flow, { event: 'done', target: 'q4', note: 'x' }))
    flow = ok(markBy(other, flow, { event: 'start', target: 'q1' }))
    expect([currentOf(flow, ctx.session), flow.current]).toEqual(['', 'q1'])
  })

  test('current の無いセッションはフローの current を使い、次の更新で自分の current を書く', () => {
    const base = ok(mark(made(), { event: 'start', target: 'q4' }))
    const flow = { ...base, sessions: [...base.sessions, { id: other.session, started: 'x' }] }
    expect(currentOf(flow, other.session)).toBe('q4')
    expect(touchSession(flow, other).sessions.at(-1)).toEqual({ id: other.session, started: 'x', current: 'q4' })
  })

  test('別のセッションが終えた行を指す current は空になる。枝を終えたときも同じ', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'q4' }))
    flow = ok(markBy(other, flow, { event: 'done', target: 'q4', note: 'x' }))
    expect(flow.sessions.map(s => s.current)).toEqual(['', ''])
    flow = ok(mark(branched(), { event: 'start', target: 'extra-agg' }))
    flow = ok(markBy(other, flow, { event: 'done', target: 'by-store', note: 'x' }))
    expect(currentOf(flow, ctx.session)).toBe('')
  })

  test('枝を終えると、本流で最後に始めた行に戻る。その行が進行中でなければ空にする', () => {
    let flow = ok(mark(branched(), { event: 'start', target: 'extra-agg' }))
    expect(ok(mark(flow, { event: 'done', target: 'by-store', note: 'x' })).current).toBe('q4')
    // 枝の最後の項目を終えて現在地が空のときも戻る
    flow = ok(mark(flow, { event: 'done', target: 'extra-agg', note: 'x' }))
    expect(flow.current).toBe('')
    expect(ok(mark(flow, { event: 'skip', target: 'by-store', note: 'x' })).current).toBe('q4')
    const ended = ok(mark(flow, { event: 'done', target: 'q4', note: 'x' }))
    expect(ok(mark(ended, { event: 'done', target: 'by-store', note: 'x' })).current).toBe('')
    // 別のセッションの start では戻らない
    expect(ok(markBy(other, ok(mark(branched(), { event: 'start', target: 'extra-agg' })), { event: 'done', target: 'by-store', note: 'x' })).current).toBe('')
  })

  test('記録し忘れた別の枝を後から done で記録しても、現在地は変わらない', () => {
    const flow = ok(mark(branched(), { event: 'start', target: 'extra-agg' }))
    expect(ok(mark(flow, { event: 'done', target: 'alt', note: 'x', branch: { title: '別案', from: 'q4' } })).current).toBe('extra-agg')
  })
})

describe('本流と枝の間の移動', () => {
  test('本流から枝へ:id・状態・成果物・位置を残し、経路に move が残る', () => {
    const base = ok(mark(made(), { event: 'done', target: 'design', note: '合意', artifacts: [{ path: 'd.md' }] }))
    const flow = ok(set(base, { steps: [{ id: 'design', from: 'report' }], note: '目標に要らない' }))
    expect(stepOf(flow, 'design')).toMatchObject({ from: 'report', status: 'done', done_note: '合意', artifacts: [{ path: 'd.md' }] })
    expect(flow.steps.map(s => s.id)).toEqual(['design', 'notebook', 'report'])
    expect(flow.log.at(-1)).toMatchObject({ event: 'move', target: 'design', title: '分析設計', note: '本流 → 枝(「レポート」から)。目標に要らない' })
    expect(flow.log.slice(0, base.log.length)).toEqual(base.log)
  })

  test('枝から本流へ:to を消し、項目を持つ工程の状態は項目から決め直す。after を付けるとその直後に移る', () => {
    const merged = ok(mark(ok(mark(branched(), { event: 'done', target: 'extra-agg', note: 'x' })), { event: 'done', target: 'by-store', note: 'y', to: 'report' }))
    const back = ok(set(merged, { steps: [{ id: 'by-store', from: '', after: 'notebook' }] }))
    expect(stepOf(back, 'by-store')).toMatchObject({ status: 'done' })
    expect([stepOf(back, 'by-store').from, stepOf(back, 'by-store').to]).toEqual([undefined, undefined])
    expect(back.steps.map(s => s.id)).toEqual(['design', 'notebook', 'by-store', 'report'])
    expect(back.log.at(-1)?.note).toBe('枝(「離職率の推移」から) → 本流')
    // 項目がすべて見送りなら、見送りになる
    const skipped = ok(mark(branched(), { event: 'done', target: 'by-store', note: 'y' }))
    // 枝への終わりの申告(結論)は経路だけに残る
    expect(stepOf(ok(set(skipped, { steps: [{ id: 'by-store', from: '' }] })), 'by-store')).toMatchObject({ status: 'skipped', done_note: '' })
    // 項目を持たない枝は、状態がそのまま残る
    const alt = ok(mark(made(), { event: 'done', target: 'alt', note: 'z', artifacts: [{ path: 'alt.md' }], branch: { title: '別案', from: 'q1' } }))
    expect(stepOf(ok(set(alt, { steps: [{ id: 'alt', from: '' }] })), 'alt')).toMatchObject({ status: 'done', done_note: 'z', artifacts: [{ path: 'alt.md' }] })
    expect(stepOf(ok(set(alt, { steps: [{ id: 'alt', from: 'design' }] })), 'alt')).toMatchObject({ from: 'design', status: 'done', artifacts: [{ path: 'alt.md' }] })
  })

  test('項目から枝へ:親の工程の直後に、項目を持たない枝として出る。現在地は変わらない', () => {
    const base = ok(mark(made(), { event: 'start', target: 'q4', artifacts: [{ path: 'nb.py' }] }))
    const flow = ok(set(base, { steps: [{ id: 'q4', from: 'q1' }] }))
    expect(flow.steps.map(s => [s.id, s.items.map(i => i.id)])).toEqual([
      ['design', []],
      ['notebook', ['q1']],
      ['q4', []],
      ['report', []],
    ])
    expect(stepOf(flow, 'q4')).toMatchObject({ from: 'q1', status: 'doing', artifacts: [{ path: 'nb.py' }] })
    expect(flow.current).toBe('q4')
    expect(stepOf(flow, 'notebook').status).toBe('todo')
    expect(flow.log.at(-1)).toMatchObject({ event: 'move', target: 'q4', note: '「notebook」の項目 → 枝(「対象の基本情報」から)' })
    expect(no(set(base, { steps: [{ id: 'q4', from: '' }] }))).toMatch(/本流の工程には移せない/)
    expect(no(set(base, { steps: [{ id: 'q4', from: 'q1', items: [{ id: 'i', title: '追加' }] }] }))).toMatch(/items は付けられない/)
    expect(no(set(base, { steps: [{ id: 'notebook', items: [{ id: 'q4', from: 'q1' }] }] }))).toMatch(/items の中に書けない/)
  })

  test('分かれた元を付け替える。今と同じ from や、from を省いたときの after は無視する', () => {
    const flow = ok(set(branched(), { steps: [{ id: 'by-store', from: 'design' }] }))
    expect(stepOf(flow, 'by-store').from).toBe('design')
    expect(flow.log.at(-1)?.note).toBe('枝(「離職率の推移」から) → 枝(「分析設計」から)')
    const order = flow.steps.map(s => s.id)
    const same = ok(set(flow, { steps: [{ id: 'by-store', from: 'design', after: 'design', title: '店舗別' }, { id: 'report', after: 'design', title: '報告' }] }))
    expect(same.steps.map(s => s.id)).toEqual(order)
    expect(same.log.filter(e => e.event === 'move')).toHaveLength(1)
  })

  test('枝から枝が分かれる形・合流先が本流でなくなる形・自分を指す形・本流が無くなる形・親のただ 1 つの項目は受け付けない', () => {
    const merged = ok(mark(branched(), { event: 'done', target: 'by-store', note: 'x', to: 'report' }))
    expect(no(set(merged, { steps: [{ id: 'notebook', from: 'design' }] }))).toMatch(/by-store.*枝か枝の項目/)
    expect(no(set(merged, { steps: [{ id: 'report', from: 'design' }] }))).toMatch(/by-store.*本流の工程ではない/)
    expect(no(set(merged, { steps: [{ id: 'design', from: 'design' }] }))).toMatch(/その枝自身/)
    expect(no(set(merged, { steps: [{ id: 'notebook', from: 'q1' }] }))).toMatch(/その枝自身かその枝の項目|枝か枝の項目/)
    expect(no(set(made(), { steps: [{ id: 'design', from: 'report' }, { id: 'notebook', from: 'report' }, { id: 'report', from: 'design' }] }))).toMatch(/本流の工程が 1 つも/)
    expect(no(set(made(), { steps: [{ id: 'q1', from: 'design' }, { id: 'q4', from: 'design' }] }))).toMatch(/項目が無くなる/)
    // 1 回の申告をすべて反映した後の形で検査する
    expect(ok(set(made(), { steps: [{ id: 'q1', from: 'design' }, { id: 'q4', from: 'design' }, { id: 'notebook', items: [{ id: 'q9', title: '残す' }] }] })).steps).toHaveLength(5)
  })
})

describe('別のフローに分ける', () => {
  test('元の枝を見送りにし、終わっていない枝だけを受け付ける', () => {
    const flow = ok(splitBranch(branched(), 'by-store', 'store', ctx))
    expect(stepOf(flow, 'by-store')).toMatchObject({ status: 'skipped', done_note: '別のフロー store に分けた' })
    expect(flow.current).toBe('q4')
    expect(no(splitBranch(flow, 'by-store', 'store', ctx))).toMatch(/終わっていない枝だけ/)
    for (const id of ['report', 'q1', 'nope']) expect(no(splitBranch(branched(), id, 'store', ctx)), id).toMatch(/枝ではない/)
  })
})

describe('version: 1 のファイル', () => {
  const V1 = `version: 1
title: "離職率の基礎分析"
status: "active"
current: "q4"
updated: "2026-12-11T09:48:00+09:00"
steps:
  - id: "design"
    title: "分析設計"
    status: "done"
    done_note: "合意"
  - id: "notebook"
    title: "notebook"
    status: "doing"
    detours:
      - id: "d3"
        title: "用語の確認"
        kind: "review"
        status: "open"
        result: ""
    items:
      - id: "q4"
        title: "離職率の推移"
        status: "doing"
        detours:
          - id: "d1"
            title: "3月の欠損の調査"
            kind: "data"
            status: "closed"
            result: "入力漏れ"
            artifacts:
              - path: "docs/march.md"
                auto: true
          - id: "d2"
            title: "店舗別の確認"
            kind: "question"
            status: "open"
            result: ""
  - id: "report"
    title: "レポート"
    status: "todo"
sessions:
  - id: "3f9a1c2e"
    started: "2026-12-11T09:00:00+09:00"
log:
  - at: "2026-12-11T09:40:00+09:00"
    session: "3f9a1c2e"
    event: "detour_open"
    target: "d1"
    title: "3月の欠損の調査"
    note: "data"
`
  const v1 = (): Flow => {
    const read = readFlow(V1)
    if (!read.ok) throw new Error(read.reason)
    expect(read.warnings).toEqual([])
    return read.flow
  }

  test('横道を、付いていた工程の直後の項目を持たない枝として番号の順に読む。目標は空', () => {
    const flow = v1()
    expect(flow.steps.map(s => s.id)).toEqual(['design', 'notebook', 'd1', 'd2', 'd3', 'report'])
    expect(stepOf(flow, 'd1')).toEqual({
      id: 'd1',
      title: '3月の欠損の調査',
      status: 'done',
      done_when: '',
      done_note: '入力漏れ',
      artifacts: [{ path: 'docs/march.md', auto: true }],
      items: [],
      from: 'q4',
      kind: 'data',
    })
    expect([stepOf(flow, 'd2').status, stepOf(flow, 'd3').from]).toEqual(['doing', 'notebook'])
    expect([flow.version, flow.goal]).toEqual([2, ''])
  })

  test('current の行に開いている横道があるとき、最後に開いた横道から読んだ枝が現在地になる', () => {
    expect(v1().current).toBe('d2')
    expect(currentOf(v1(), ctx.session)).toBe('d2')
  })

  test('書くと version: 2 になり、種類と、横道の経路の行が残る', () => {
    const text = writeFlow(ok(mark(touchSession(v1(), ctx), { event: 'done', target: 'd2', note: '差は無い' })))
    expect(text.startsWith('version: 2\n')).toBe(true)
    expect(text).not.toContain('detours')
    const again = readFlow(text)
    if (!again.ok) throw new Error(again.reason)
    expect(stepOf(again.flow, 'd1')).toMatchObject({ kind: 'data', from: 'q4' })
    expect(again.flow.log[0]?.event).toBe('detour_open')
    // current の無いセッションには、更新のときに自分の現在地が入る
    expect(again.flow.sessions[0]?.current).toBe('')
  })

  test('横道の種類・状態・id の重複を検査で止める', () => {
    for (const [a, b, why] of [
      ['kind: "data"', 'kind: "nope"', /kind/],
      ['status: "closed"', 'status: "done"', /open・closed/],
      ['id: "d2"', 'id: "d1"', /重複/],
    ] as const) {
      const read = readFlow(V1.replace(a, b))
      expect(!read.ok && read.reason).toMatch(why)
    }
  })
})

test('項目の from・to と、文字列でない from を検査で止める(読み捨てて次の更新で消さない)', () => {
  const text = writeFlow(branched())
  for (const key of ['from: "q1"', 'to: "report"', 'kind: "data"']) {
    const read = readFlow(text.replace('      - id: "q4"\n', `      - id: "q4"\n        ${key}\n`))
    expect(read.ok).toBe(false)
  }
  expect(readFlow(text.replace('    from: "q4"\n', '    from: []\n')).ok).toBe(false)
  expect(readFlow(text).ok).toBe(true)
})

test('題と完了条件の改行は空白にする', () => {
  const flow = ok(set(ok(mark(made(), { event: 'start', target: 'alt', branch: { title: '別案\nの続き', from: 'q1', done_when: '表が\nある' } })), { title: '離職率\nの分析', steps: [{ id: 'x', title: '追加\nの調査', from: '' }] }))
  expect([flow.title, stepOf(flow, 'alt').title, stepOf(flow, 'alt').done_when, stepOf(flow, 'x').title]).toEqual(['離職率 の分析', '別案 の続き', '表が ある', '追加 の調査'])
})

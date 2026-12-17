import { describe, expect, test } from 'claude-code/testing'

import { applyMark, applySet, createFlow, touchSession } from './flow'
import type { Context, Flow, Outcome } from './flow'
import { branchLanes, dataText, fileUrl, FRAME_VERSION, frameHtml, pageBody, pageDir, parseData, progressedBy, sameData, visiblePlaces, withWorking, WORKING_TTL_MS } from './page'
import type { PageData } from './page'
import { PLACE_TTL_MS } from './summary'

const S1: Context = { now: '2026-12-10T10:00:00+09:00', session: 'aaaa1111', full: 'aaaa1111-0000-4000-8000-000000000001' }
const S2: Context = { now: '2026-12-11T10:00:00+09:00', session: 'bbbb2222' }

function ok(outcome: Outcome): Flow {
  if (!outcome.ok) throw new Error(outcome.reason)
  return outcome.flow
}

function sample(): Flow {
  let flow = ok(
    createFlow(
      {
        name: 'x',
        title: '離職率 <分析> & "比較"',
        goal: '<要因> の "レポート"',
        steps: [
          { id: 'design', title: '分析設計', done_when: '設計書の合意' },
          {
            id: 'nb',
            title: 'notebook',
            items: [
              { id: 'q1', title: '対象の基本情報' },
              { id: 'q2', title: '離職率の推移' },
              { id: 'q3', title: '部署別' },
              { id: 'q4', title: '残業時間' },
              { id: 'q5', title: '年齢層' },
            ],
          },
          { id: 'report', title: 'レポート' },
        ],
      },
      S1,
    ),
  )
  flow = ok(applyMark(flow, { event: 'start', target: 'design' }, S1))
  // S2 は完全な ID を持たない版で記録されたセッション
  flow = touchSession(flow, S2)
  flow = ok(applyMark(flow, { event: 'done', target: 'design', note: '合意', artifacts: [{ path: 'docs/a b#1?.md' }] }, S2))
  flow = ok(applyMark(flow, { event: 'start', target: 'q1' }, S2))
  flow = ok(applyMark(flow, { event: 'artifact_add', target: 'nb', artifacts: [{ url: 'https://example.com/pull/1', label: 'PR #1' }] }, S2))
  flow = ok(applyMark(flow, { event: 'start', target: 'missing', branch: { title: '欠損の調査', from: 'q1' } }, S2))
  return flow
}

/** 本流 a〜d と、合流した枝・終わった枝・進行中の枝・未着手の枝を持つフロー */
function branched(): Flow {
  let flow = ok(createFlow({ title: 't', goal: 'g', steps: ['a', 'b', 'c', 'd'].map(id => ({ id, title: id.toUpperCase(), ...(id === 'b' ? { items: [{ id: 'b1', title: '項目 1' }, { id: 'b2', title: '項目 2' }] } : {}) })) }, S1))
  for (const [target, from, to] of [['far', 'a', 'd'], ['near', 'b1', 'c'], ['same', 'b', 'b'], ['left', 'd', 'a']] as const) {
    flow = ok(applyMark(flow, { event: 'done', target, note: `${target} の結論`, to, branch: { title: target, from } }, S1))
  }
  flow = ok(applyMark(flow, { event: 'start', target: 'open', branch: { title: 'open', from: 'b1' } }, S1))
  return ok(applySet(flow, { steps: [{ id: 'later', title: 'later', from: 'c' }] }, S1))
}

/** data-id の箱の HTML(次の箱の手前まで) */
function boxOf(graph: string, id: string): string {
  const start = graph.lastIndexOf('<div', graph.indexOf(`data-id="${id}"`))
  const next = graph.indexOf('class="box', graph.indexOf(`data-id="${id}"`))
  return graph.slice(start, next < 0 ? undefined : next)
}

const body = (flow: Flow) => pageBody(flow, '/repo', 'docs/flows/x.flow.yaml')

describe('全体図の中身', () => {
  test('項目が 5 件以上でも、すべての項目が出る。項目を持つ工程自身の成果物が出る', () => {
    const { graph } = body(sample())
    for (const title of ['対象の基本情報', '離職率の推移', '部署別', '残業時間', '年齢層']) expect(graph).toContain(title)
    expect(graph).not.toContain('…他')
    expect(graph).toContain('href="https://example.com/pull/1"')
  })

  test('行を進めたセッションの印が、経路の順に重複なく付き、申告の無い行には付かない', () => {
    const flow = sample()
    expect(progressedBy(flow, 'design')).toEqual(['aaaa1111', 'bbbb2222'])
    expect(progressedBy(flow, 'q1')).toEqual(['bbbb2222'])
    expect(progressedBy(flow, 'q2')).toEqual([])
    // artifact_add は進めたことに数えない
    expect(progressedBy(flow, 'nb')).toEqual([])
    const { graph } = body(flow)
    const q2 = graph.slice(graph.indexOf('data-row="q2"'), graph.indexOf('data-row="q3"'))
    expect(q2).not.toContain('class="sb"')
  })

  test('枝を進めたセッションの印も、経路の順に重複なく付く', () => {
    let flow = ok(applyMark(sample(), { event: 'start', target: 'missing' }, S1))
    flow = ok(applyMark(flow, { event: 'done', target: 'missing', note: '入力漏れ' }, S2))
    expect(progressedBy(flow, 'missing')).toEqual(['bbbb2222', 'aaaa1111'])
    const box = boxOf(body(flow).graph, 'missing')
    expect(box.indexOf('>S2<')).toBeGreaterThan(-1)
    expect(box.indexOf('>S1<')).toBeGreaterThan(box.indexOf('>S2<'))
    expect(box.match(/class="sb"/g)).toHaveLength(2)
  })

  test('印に完全な ID が入り、無ければ先頭 8 桁が入る', () => {
    const { graph, sessions } = body(sample())
    expect(graph).toContain(`data-copy="${S1.full}"`)
    expect(graph).toContain('data-copy="bbbb2222"')
    expect(sessions.aaaa1111?.label).toBe('S1')
    expect(sessions.bbbb2222?.full).toBe('bbbb2222')
  })

  test('図の HTML には現在地を書き込まず、セッションごとの現在地を別に持つ', () => {
    const { graph, places, current, sessions } = body(sample())
    for (const text of ['いま', 'shine', 'current', 'badge']) expect(graph).not.toContain(text)
    // S1 は現在地(design)を S2 が終えたので、現在地が無い
    expect(places).toEqual([{ session: 'bbbb2222', row: 'missing', at: Date.parse(S2.now), html: '<span class="away">↳ 欠損の調査</span>' }])
    expect(current?.row).toBe('missing')
    expect(Object.values(sessions).some(m => m.follows)).toBe(false)
    for (const p of places) expect(graph).toContain(`data-row="${p.row}"`)
  })

  test('枝の箱は分かれた元の工程の列に置き、横の範囲が重ならない最初の段に入れる', () => {
    const lanes = branchLanes(branched()).map(l => [l.branch.id, l.column, l.last, l.lane, l.merges])
    expect(lanes).toEqual([
      // a から d への合流は、c の列までを使う
      ['far', 0, 2, 0, true],
      ['near', 1, 1, 1, true],
      // 合流先が同じ工程か左にある枝は、分かれた元の列だけで、線が無い
      ['same', 1, 1, 2, false],
      ['left', 3, 3, 0, false],
      ['open', 1, 1, 3, false],
      ['later', 2, 2, 1, false],
    ])
    const { graph } = body(branched())
    expect(boxOf(graph, 'near')).toContain('grid-column:3;grid-row:3')
    expect(boxOf(graph, 'left')).toContain('grid-column:7;grid-row:2')
  })

  test('合流の線は、合流先の工程の左の、箱をつなぐ線に下からつながる', () => {
    const { graph } = body(branched())
    const at = (cls: string) => [...graph.matchAll(new RegExp(`grid-column:(\\d+);grid-row:(\\d+)" class="${cls}"`, 'g'))].map(m => `${m[1]},${m[2]}`)
    // far(1 段目)は c と d の間(6 列目)、near(2 段目)は b と c の間(4 列目)で上がる
    expect(at('turn').sort()).toEqual(['4,3', '6,2'])
    expect(at('run').sort()).toEqual(['2,2', '3,2', '4,2', '5,2'])
    expect(at('thru')).toEqual(['4,2'])
    const ups = [...graph.matchAll(/grid-column:(\d+);grid-row:1" class="gap"><div class="main[^"]*"><\/div>(<div class="up">)?/g)].filter(m => m[2]).map(m => m[1])
    expect(ups).toEqual(['4', '6'])
  })

  test('分かれる線は、その下に進行中の枝があれば琥珀色、未着手だけなら灰の実線、終わった枝だけなら点線', () => {
    const { graph } = body(branched())
    const drops = [...graph.matchAll(/class="drop([^"]*)"/g)].map(m => m[1])
    expect(drops).toEqual([' ended', ' doing', '', ' ended'])
    const rails = [...graph.matchAll(/grid-column:(\d+);grid-row:(\d+)" class="rail([^"]*)"/g)].map(m => `${m[1]},${m[2]}${m[3]}`)
    expect(rails).toEqual(['3,2 doing', '3,3 doing', '3,4 doing', '5,2'])
  })

  test('終わった枝に終わり方の行と結論が出て、項目から分かれた枝に元の項目が出る', () => {
    const flow = ok(applyMark(branched(), { event: 'skip', target: 'open', note: '別の機会に' }, S1))
    const { graph } = body(flow)
    expect(boxOf(graph, 'near')).toContain('<b>↱ 「C」に合流</b><br>near の結論<br>「項目 1」から')
    expect(boxOf(graph, 'open')).toContain('– 見送り<br>別の機会に')
    const ended = ok(applyMark(branched(), { event: 'done', target: 'open', note: '差は無い' }, S1))
    expect(boxOf(body(ended).graph, 'open')).toContain('✓ 結論だけ残して終わり<br>差は無い')
    // 終わっていない枝が分かれている項目にだけ ↳ が付く
    expect(boxOf(body(branched()).graph, 'b').split(' ↳')).toHaveLength(2)
    expect(boxOf(body(ended).graph, 'b')).not.toContain(' ↳')
  })

  test('横道から読んだ枝には種類を添える', () => {
    const flow = branched()
    const open = flow.steps.find(s => s.id === 'open')
    if (!open) throw new Error('no branch')
    open.kind = 'data'
    expect(boxOf(body(flow).graph, 'open')).toContain('「項目 1」から · 種類: データの異常')
  })

  test('目標の箱に、目標と、本流の完了した工程の数が出て、達成すると印が変わる', () => {
    expect(body(sample()).graph).toContain('<small>◎ 目標</small><b>&lt;要因&gt; の &quot;レポート&quot;</b><small>本流 1/3</small>')
    let flow = branched()
    for (const target of ['a', 'b1', 'b2', 'c']) flow = ok(applyMark(flow, { event: 'done', target, note: 'x' }, S1))
    flow = ok(applyMark(flow, { event: 'skip', target: 'd', note: 'x' }, S1))
    expect(body(flow).graph).toContain('class="goal achieved"><small>✓ 目標</small><b>g</b><small>本流 3/3</small>')
    expect(body({ ...flow, goal: '' }).graph).toContain('<b>t</b>')
  })

  test('フローの文字の HTML の特別な文字が置き換わる', () => {
    let flow = sample()
    flow = ok(applySet(flow, { steps: [{ id: 'report', title: '<script>alert(1)</script>', done_when: 'a & b' }] }, S2))
    flow = ok(applyMark(flow, { event: 'artifact_add', target: 'report', artifacts: [{ path: 'r.md', label: '"><img>' }] }, S2))
    flow = ok(applyMark(flow, { event: 'start', target: 'q3' }, S2))
    flow = ok(applyMark(flow, { event: 'done', target: 'q3', note: '<b>メモ</b>' }, S2))
    flow = ok(applyMark(flow, { event: 'done', target: 'missing', note: '<i>結果</i>' }, S2))
    flow.sessions.push({ id: '<sess>', full: '<full"id>', started: '' })
    flow.log.push({ at: '', session: '<sess>', event: 'start', target: 'q4', title: '<t>', note: '<n>' })
    const all = JSON.stringify(body(flow))
    expect(all).not.toContain('<script>alert')
    expect(all).not.toContain('"><img>')
    // HTML の欄(sessions は中身のデータで、ページのスクリプトが置き換えてから出す)
    const b = body(flow)
    const html = [b.header, b.graph, b.log, ...b.places.map(p => p.html)].join('')
    for (const raw of ['<b>メモ', '<i>結果', '<sess>', '<full"id>', '<t>', '<n>']) expect(html).not.toContain(raw)
    expect(all).toContain('&lt;script&gt;')
    expect(body(flow).header).toContain('離職率 &lt;分析&gt; &amp; &quot;比較&quot;')
  })

  test('#・?・%・空白を含むパスのリンクがそのファイルを指し、検査に通らない成果物はリンクにならない', () => {
    expect(fileUrl('/repo/docs/a b#1?%.md')).toBe('file:///repo/docs/a%20b%231%3F%25.md')
    const { graph } = body(sample())
    expect(graph).toContain('href="file:///repo/docs/a%20b%231%3F.md"')
    const flow = sample()
    const design = flow.steps[0]
    if (!design) throw new Error('no step')
    design.artifacts.push({ url: 'javascript:alert(1)' }, { path: '../secret' })
    const bad = body(flow).graph
    expect(bad).not.toContain('javascript:')
    expect(bad).not.toContain('secret')
  })

  test('枠の HTML は外部の URL を読み込まない', () => {
    const html = frameHtml()
    expect(html).not.toMatch(/(src|href)="(https?:)?\/\//)
    expect(html).not.toContain('@import')
    expect(html).toContain(`var FRAME = ${FRAME_VERSION}`)
    // 埋め込んだ関数に、型の注記が残っていない
    expect(html).toMatch(/var pick = function visiblePlaces\(data, now, placeTtl, workingTtl\) ?\{/)
  })
})

describe('ページに出す現在地', () => {
  const visible = (data: Parameters<typeof visiblePlaces>[0], now: number) => visiblePlaces(data, now, PLACE_TTL_MS, WORKING_TTL_MS)
  const NOW = Date.parse(S2.now)
  const both = () => {
    const flow = ok(applyMark(sample(), { event: 'start', target: 'q2' }, { ...S1, now: S2.now }))
    return body(flow)
  }

  test('最後の申告から 12 時間以内のセッションを出し、作業中のセッションを先に並べる', () => {
    const data = { ...both(), working: [{ session: 'bbbb2222', since: NOW }] }
    expect(visible(data, NOW).map(p => [p.label, p.row, p.working])).toEqual([
      ['S2', 'missing', true],
      ['S1', 'q2', false],
    ])
    expect(visible({ ...data, working: [] }, NOW + PLACE_TTL_MS)).toEqual([])
    // 12 時間を過ぎた作業中の記録は使わない
    expect(visible(data, NOW + WORKING_TTL_MS)).toEqual([])
  })

  test('前の申告から 12 時間を過ぎていても、作業中のセッションの現在地は出す', () => {
    const later = NOW + PLACE_TTL_MS + 1000
    expect(visible({ ...both(), working: [{ session: 'aaaa1111', since: later }] }, later).map(p => p.label)).toEqual(['S1'])
  })

  test('状態の申告がまだ無いセッションの現在地は、作業中の間だけ出す', () => {
    const S3: Context = { now: S2.now, session: 'cccc3333' }
    const data = body(ok(applySet(touchSession(sample(), S3), { goal: '新しい目標' }, S3)))
    expect(visible({ ...data, working: [] }, NOW).map(p => p.label)).toEqual(['S2'])
    expect(visible({ ...data, working: [{ session: 'cccc3333', since: NOW }] }, NOW).map(p => [p.label, p.row, p.working])).toEqual([
      ['S3', 'missing', true],
      ['S2', 'missing', false],
    ])
    // 現在地が進行中でない行を指すときは、作業中でも出さない
    const stale = sample()
    const pointed = body({ ...stale, sessions: stale.sessions.map(s => (s.id === 'aaaa1111' ? { ...s, current: 'design' } : s)) })
    expect(visible({ ...pointed, working: [{ session: 'aaaa1111', since: NOW }] }, NOW).map(p => p.label)).toEqual(['S2'])
  })

  test('行がまだ無い作業中のセッションは、フローの current を使い、先頭 8 桁で出す。現在地が空のセッションは出さない', () => {
    const data = { ...body(sample()), working: [{ session: 'cccc3333', since: NOW }, { session: 'aaaa1111', since: NOW }] }
    expect(visible(data, NOW).map(p => [p.label, p.row, p.working])).toEqual([
      ['cccc3333', 'missing', true],
      ['S2', 'missing', false],
    ])
    expect(visible({ ...data, current: null, places: [] }, NOW)).toEqual([])
  })
})

describe('中身のファイル', () => {
  const data = (): PageData => ({ frame: FRAME_VERSION, written: 'w', ...body(sample()), working: [{ session: 'aaaa1111', since: 1 }] })

  test('文を読み戻せ、欠けた文は読めないものとして返す', () => {
    const text = dataText(data())
    expect(text).not.toContain('</')
    expect(parseData(text)).toEqual(data())
    expect(parseData(text.slice(0, text.length / 2))).toBeUndefined()
    expect(parseData('')).toBeUndefined()
  })

  test('書いた日時だけが異なる中身は同じとみなす', () => {
    expect(sameData(data(), { ...data(), written: 'other' })).toBe(true)
    expect(sameData(data(), { ...data(), working: [] })).toBe(false)
  })

  test('作業中の記録の入れ替えで、ほかのセッションの記録が残り、12 時間を過ぎた記録が消える', () => {
    const now = 100 * WORKING_TTL_MS
    const list = [
      { session: 'aaaa1111', since: now - 1000 },
      { session: 'bbbb2222', since: now - 2000 },
      { session: 'cccc3333', since: now - WORKING_TTL_MS - 1 },
    ]
    expect(withWorking(list, 'aaaa1111', null, now)).toEqual([{ session: 'bbbb2222', since: now - 2000 }])
    expect(withWorking(list, 'dddd4444', now, now).map(w => w.session)).toEqual(['aaaa1111', 'bbbb2222', 'dddd4444'])
    expect(withWorking(list, 'aaaa1111', now, now).filter(w => w.session === 'aaaa1111')).toEqual([{ session: 'aaaa1111', since: now }])
  })
})

describe('置き場', () => {
  test('日本語のフォルダ名は残し、パスの区切りや空白は _ にする', () => {
    expect(pageDir('/b', '/work/分析 リポジトリ', 'docs/flows/x.flow.yaml')).toMatch(/^\/b\/分析_リポジトリ-x-[0-9a-f]{8}$/)
  })

  test('ルートの異なる同じ名前のフォルダと、置き場の異なる同じ名前のフローで分かれる', () => {
    const a = pageDir('/h/.claude/flow-map/pages', '/work/a/repo', 'docs/flows/x.flow.yaml')
    const b = pageDir('/h/.claude/flow-map/pages', '/work/b/repo', 'docs/flows/x.flow.yaml')
    const c = pageDir('/h/.claude/flow-map/pages', '/work/a/repo', 'analysis/flows/x.flow.yaml')
    expect(a).toMatch(/^\/h\/\.claude\/flow-map\/pages\/repo-x-[0-9a-f]{8}$/)
    expect(new Set([a, b, c]).size).toBe(3)
    expect(pageDir('/h', '/work/a/repo', 'docs/flows/x.flow.yaml')).toBe(a.replace('/h/.claude/flow-map/pages', '/h'))
  })
})

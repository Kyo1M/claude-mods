import { describe, expect, test } from 'claude-code/testing'

import { applyMark, applySet, createFlow, touchSession } from './flow'
import type { Context, Flow, Outcome } from './flow'
import { dataText, fileUrl, FRAME_VERSION, frameHtml, pageBody, pageDir, parseData, progressedBy, sameData, withWorking, WORKING_TTL_MS } from './page'
import type { PageData } from './page'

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
  flow = ok(applyMark(flow, { event: 'detour_open', target: 'q1', detour: { title: '欠損の調査', kind: 'data' } }, S2))
  return flow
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

  test('印に完全な ID が入り、無ければ先頭 8 桁が入る', () => {
    const { graph, sessions } = body(sample())
    expect(graph).toContain(`data-copy="${S1.full}"`)
    expect(graph).toContain('data-copy="bbbb2222"')
    expect(sessions.aaaa1111?.label).toBe('S1')
    expect(sessions.bbbb2222?.full).toBe('bbbb2222')
  })

  test('いまの印は、開いている横道があるときはその横道だけ、無いときは現在の行だけに付く', () => {
    const flow = sample()
    const count = (html: string) => html.split('class="badge">いま').length - 1
    const away = body(flow).graph
    expect(count(away)).toBe(1)
    expect(away.slice(away.indexOf('class="box detour'))).toContain('いま')
    const back = ok(applyMark(flow, { event: 'detour_close', target: 'd1', result: '問題なし' }, S2))
    const graph = body(back).graph
    expect(count(graph)).toBe(1)
    const q1 = graph.slice(graph.indexOf('data-row="q1"'), graph.indexOf('data-row="q2"'))
    expect(q1).toContain('いま')
  })

  test('項目を持たない工程が現在の行なら、工程の題にいまの印が付く', () => {
    const flow = ok(applyMark(sample(), { event: 'start', target: 'report' }, S2))
    const graph = body(flow).graph
    const report = graph.slice(graph.indexOf('data-id="report"'))
    expect(report).toContain('いま')
  })

  test('フローの文字の HTML の特別な文字が置き換わる', () => {
    let flow = sample()
    flow = ok(applySet(flow, { steps: [{ id: 'report', title: '<script>alert(1)</script>', done_when: 'a & b' }] }, S2))
    flow = ok(applyMark(flow, { event: 'artifact_add', target: 'report', artifacts: [{ path: 'r.md', label: '"><img>' }] }, S2))
    flow = ok(applyMark(flow, { event: 'start', target: 'q3' }, S2))
    flow = ok(applyMark(flow, { event: 'done', target: 'q3', note: '<b>メモ</b>' }, S2))
    flow = ok(applyMark(flow, { event: 'detour_close', target: 'd1', result: '<i>結果</i>' }, S2))
    flow.sessions.push({ id: '<sess>', full: '<full"id>', started: '' })
    flow.log.push({ at: '', session: '<sess>', event: 'start', target: 'q4', title: '<t>', note: '<n>' })
    const all = JSON.stringify(body(flow))
    expect(all).not.toContain('<script>alert')
    expect(all).not.toContain('"><img>')
    // HTML の欄(sessions は中身のデータで、ページのスクリプトが置き換えてから出す)
    const b = body(flow)
    const html = [b.header, b.now, b.graph, b.log].join('')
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

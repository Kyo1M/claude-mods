import { expect, test } from 'claude-code/testing'

import { applyMark, applySet, createFlow, readFlow, touchSession, writeFlow } from './flow'
import type { Context, Flow, MarkInput } from './flow'
import { displayWidth } from './shimmer'
import {
  artifactAskText,
  autoCreateText,
  bandModel as bandFor,
  bandText,
  BRANCH_RULES,
  branchEnding,
  branchMark,
  branchNotice,
  contextText,
  initPromptText,
  otherPlaces,
  PLACE_TTL_MS,
  reminderText,
  sessionLabel,
  shortTime,
  startText,
  statusText,
} from './summary'

const ctx: Context = { now: '2026-12-11T09:48:00+09:00', session: '3f9a1c2e' }
const other: Context = { now: '2026-12-11T10:00:00+09:00', session: 'aaaa1111' }
const NOW = Date.parse(other.now)
const GOAL = '離職率の要因のレポートを部会で使える'
const FILE = 'docs/flows/turnover.flow.yaml'

const bandModel = (flow: Flow, width: number, turns: number) => bandFor(flow, ctx.session, width, turns)

function flowWith(...marks: MarkInput[]): Flow {
  const made = createFlow(
    {
      title: '離職率の基礎分析',
      goal: GOAL,
      steps: [
        { id: 'plan', title: '計画' },
        { id: 'design', title: '分析設計' },
        {
          id: 'notebook',
          title: 'notebook',
          items: [
            { id: 'q1', title: '対象の基本情報' },
            { id: 'q4', title: '離職率の推移', done_when: 'まとめ表に回答がある' },
            { id: 'q5', title: '残業時間との関係' },
            { id: 'q6', title: '見送る問い' },
          ],
        },
        { id: 'report', title: 'レポート' },
      ],
    },
    ctx,
  )
  if (!made.ok) throw new Error(made.reason)
  let flow = made.flow
  for (const m of marks) {
    const out = applyMark(flow, m, ctx)
    if (!out.ok) throw new Error(out.reason)
    flow = out.flow
  }
  return flow
}

const progressed = () =>
  flowWith(
    { event: 'done', target: 'plan', note: 'a' },
    { event: 'done', target: 'design', note: 'a' },
    { event: 'done', target: 'q1', note: 'a' },
    { event: 'skip', target: 'q6', note: '不要' },
    { event: 'start', target: 'q4' },
    { event: 'start', target: 'missing', branch: { title: '3月の欠損の調査', from: 'q4' } },
  )

test('1 行表示は、本流の工程の並びと状態、進行中の工程の項目の数、終わっていない枝の数、現在地を出す', () => {
  const band = bandModel(progressed(), 200, 0)
  expect(bandText(band)).toBe('計画 ✓ › 分析設計 ✓ › notebook ◐ 1/3 › レポート ○ · 枝 1 │ いま: ↳ 3月の欠損の調査')
  const inItem = applySet(progressed(), { steps: [{ id: 'store', title: '店舗別の深掘り', from: 'q4', items: [{ id: 'fig', title: '図の作成' }] }] }, ctx)
  if (!inItem.ok) throw new Error(inItem.reason)
  const started = applyMark(inItem.flow, { event: 'start', target: 'fig' }, ctx)
  if (!started.ok) throw new Error(started.reason)
  expect(bandText(bandModel(started.flow, 200, 0))).toMatch(/· 枝 2 │ いま: ↳ 店舗別の深掘り › 図の作成$/)
  // 本流の行では、その題だけを出す
  expect(bandText(bandModel(flowWith({ event: 'start', target: 'q4' }), 200, 0))).toMatch(/いま: 離職率の推移$/)
})

test('現在の項目が無いときは (未選択) と出す', () => {
  expect(bandText(bandModel(flowWith(), 200, 0))).toBe('計画 ○ › 分析設計 ○ › notebook ○ › レポート ○ │ いま: (未選択)')
})

test('申告から 5 ターン以上空いたときだけ、ターン数を出す', () => {
  expect(bandText(bandModel(progressed(), 200, 4))).not.toMatch(/ターン前/)
  expect(bandText(bandModel(progressed(), 200, 12))).toMatch(/· 申告 12ターン前$/)
})

test('幅が足りないときは、工程の並びを 工程 2/4 に畳み、枝の数と現在地を残す', () => {
  const full = bandText(bandModel(progressed(), 200, 0))
  const band = bandModel(progressed(), displayWidth(full) - 1, 0)
  expect(bandText(band)).toBe('工程 2/4 · 枝 1 │ いま: ↳ 3月の欠損の調査')
})

test('時刻は書かれた時間帯のまま短くする', () => {
  expect(shortTime('2026-12-11T09:48:00+09:00')).toBe('12/11 09:48')
})

test('セッションは記録された順番で S1、S2 と呼ぶ', () => {
  const flow = progressed()
  expect(sessionLabel(flow, '3f9a1c2e')).toBe('S1')
  expect(sessionLabel(flow, 'zzzz')).toBe('S?')
})

/** ほかのセッションが q5 を始めたフロー */
function shared(): Flow {
  const out = applyMark(touchSession(progressed(), other), { event: 'start', target: 'q5' }, other)
  if (!out.ok) throw new Error(out.reason)
  return out.flow
}

test('Claude 向けの要約は、目標・現在の行・終わっていない枝・本流と枝に分けた行の id・ツールの名前を含む', () => {
  const text = contextText(progressed(), FILE, ctx.session)
  expect(text).toContain(FILE)
  expect(text).toContain(`目標:「${GOAL}」\n`)
  expect(text).toMatch(/現在の行: ↳ 3月の欠損の調査 missing\(3月の欠損の調査、doing\)/)
  expect(text).toMatch(/終わっていない枝: missing\(3月の欠損の調査、doing、q4\(離職率の推移\)から\)/)
  expect(text).toMatch(/本流の行: .*q5\(残業時間との関係、todo\).*\n枝の行: missing/)
  expect(text).toMatch(/mcp__flow-map__flow_mark/)
  expect(text).toMatch(/mcp__flow-map__flow_set/)
  expect(text).not.toContain(BRANCH_RULES)
  expect(statusText(flowWith({ event: 'start', target: 'q4' }), ctx.session)).toMatch(/現在の行: q4\(離職率の推移、doing\) 完了条件: まとめ表に回答がある/)
  expect(statusText(flowWith(), ctx.session)).toMatch(/現在の行: \(未選択\)/)
})

test('会話の始めの文には、目標と、本流と枝の決まりが 1 回ずつ入る', () => {
  const text = startText(progressed(), FILE, ctx.session)
  expect(text.split(GOAL)).toHaveLength(2)
  expect(text).toContain(`目標:「${GOAL}」\nこのフローの作業と関係の無い依頼では、何も申告しない`)
  for (const t of [initPromptText('docs/plan.md', 'docs/flows'), autoCreateText('docs/plan.md', 'docs/flows')]) {
    expect(t).toContain(BRANCH_RULES)
    expect(t).toContain('目標(何のための作業かを 1 行)を決めて')
  }
})

test('目標の無いフローでは、目標の案を登録する依頼が入り、促しには題を使う', () => {
  const read = readFlow(writeFlow({ ...progressed(), goal: '' }))
  if (!read.ok) throw new Error(read.reason)
  for (const text of [contextText(read.flow, FILE, ctx.session), startText(read.flow, FILE, ctx.session)]) {
    expect(text.split('目標がまだ無い').length).toBe(2)
    expect(text).toContain('goal で登録し')
  }
  expect(reminderText(read.flow, ctx.session)).toContain('目標「離職率の基礎分析」')
})

test('ほかのセッションの現在地は、進行中の行で、最後の申告から 12 時間以内のときだけ出す', () => {
  const flow = shared()
  const places = otherPlaces(flow, ctx.session, NOW)
  expect(places.map(p => [p.label, p.place.row.id])).toEqual([['S2', 'q5']])
  expect(contextText(flow, FILE, ctx.session, places)).toContain('ほかのセッションの現在地: S2 残業時間との関係')
  expect(otherPlaces(flow, ctx.session, NOW + PLACE_TTL_MS)).toEqual([])
  // 自分の現在地は、ほかのセッションの申告で変わらない
  expect(bandText(bandModel(flow, 200, 0))).toMatch(/いま: ↳ 3月の欠損の調査$/)
})

test('枝の印と終わり方は、合流・結論だけ・見送りで異なる', () => {
  const end = (mark: Partial<MarkInput>) => {
    const out = applyMark(progressed(), { event: 'done', target: 'missing', note: 'x', ...mark }, ctx)
    if (!out.ok) throw new Error(out.reason)
    const branch = out.flow.steps.find(s => s.id === 'missing')
    if (!branch) throw new Error('no branch')
    return `${branchMark(branch)} / ${branchEnding(out.flow, branch)}`
  }
  expect(end({ to: 'report' })).toBe('↱ / ↱ 「レポート」に合流')
  expect(end({})).toBe('✓ / ✓ 結論だけ残して終わり')
  expect(end({ event: 'skip' })).toBe('– / – 見送り')
})

test('目標を達成した申告の知らせは、終わっていない枝の一覧と終わり方を決める依頼を含む', () => {
  const flow = progressed()
  const open = flow.steps.filter(s => s.id === 'missing')
  expect(branchNotice(flow, false, [])).toBe('')
  expect(branchNotice(flow, false, open)).toContain('missing(3月の欠損の調査')
  expect(branchNotice(flow, true, [])).toBe(`目標「${GOAL}」を達成しました。`)
  expect(branchNotice(flow, true, open)).toMatch(/missing.*終わり方.*申告する/)
})

test('促しの文は、現在の行と目標を示す', () => {
  expect(reminderText(progressed(), ctx.session)).toMatch(/現在の行は ↳ 3月の欠損の調査。.*目標「離職率の要因のレポートを部会で使える」に必要でなければ、枝として申告する/)
  expect(artifactAskText(['docs/a.md', 'out/b.pptx'])).toMatch(/docs\/a\.md、out\/b\.pptx が作られた/)
})

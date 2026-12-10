import { expect, test } from 'claude-code/testing'

import { applyMark, createFlow } from './flow'
import type { Flow, MarkInput } from './flow'
import { displayWidth } from './shimmer'
import { artifactAskText, bandModel, bandText, contextText, reminderText, sessionLabel, shortTime, statusText } from './summary'

const ctx = { now: '2026-12-11T09:48:00+09:00', session: '3f9a1c2e' }

function flowWith(...marks: MarkInput[]): Flow {
  const made = createFlow(
    {
      title: '離職率の基礎分析',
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
    { event: 'detour_open', detour: { title: '3月の欠損の調査', kind: 'data' } },
  )

test('1 行表示は、工程の並びと状態、進行中の工程の項目の数、現在の項目と横道を出す', () => {
  const band = bandModel(progressed(), 200, 0)
  expect(bandText(band)).toBe('計画 ✓ › 分析設計 ✓ › notebook ◐ 1/3 › レポート ○ │ いま: 離職率の推移 ↳ 3月の欠損の調査')
})

test('現在の項目が無いときは (未選択) と出す', () => {
  expect(bandText(bandModel(flowWith(), 200, 0))).toBe('計画 ○ › 分析設計 ○ › notebook ○ › レポート ○ │ いま: (未選択)')
})

test('申告から 5 ターン以上空いたときだけ、ターン数を出す', () => {
  expect(bandText(bandModel(progressed(), 200, 4))).not.toMatch(/ターン前/)
  expect(bandText(bandModel(progressed(), 200, 12))).toMatch(/· 申告 12ターン前$/)
})

test('幅が足りないときは、工程の並びを 工程 2/4 に畳み、現在の項目と横道を残す', () => {
  const full = bandText(bandModel(progressed(), 200, 0))
  const band = bandModel(progressed(), displayWidth(full) - 1, 0)
  expect(bandText(band)).toBe('工程 2/4 │ いま: 離職率の推移 ↳ 3月の欠損の調査')
})

test('時刻は書かれた時間帯のまま短くする', () => {
  expect(shortTime('2026-12-11T09:48:00+09:00')).toBe('12/11 09:48')
})

test('セッションは記録された順番で S1、S2 と呼ぶ', () => {
  const flow = progressed()
  expect(sessionLabel(flow, '3f9a1c2e')).toBe('S1')
  expect(sessionLabel(flow, 'zzzz')).toBe('S?')
})

test('Claude 向けの要約は、現在の行・完了条件・横道・行の id とツールの名前を含む', () => {
  const text = contextText(progressed(), 'docs/flows/turnover.flow.yaml')
  expect(text).toMatch(/docs\/flows\/turnover\.flow\.yaml/)
  expect(text).toMatch(/現在の行: q4\(離職率の推移、doing\) 完了条件: まとめ表に回答がある/)
  expect(text).toMatch(/開いている横道: d1\(3月の欠損の調査、data、q4 の横道\)/)
  expect(text).toMatch(/q5\(残業時間との関係、todo\)/)
  expect(text).toMatch(/mcp__flow-map__flow_mark/)
  expect(text).toMatch(/mcp__flow-map__flow_set/)
  expect(statusText(flowWith())).toMatch(/現在の行: \(未選択\)/)
})

test('促しの文は、現在の行と横道を示す', () => {
  expect(reminderText(progressed())).toMatch(/現在の行は 離職率の推移、開いている横道は 3月の欠損の調査/)
  expect(artifactAskText(['docs/a.md', 'out/b.pptx'])).toMatch(/docs\/a\.md、out\/b\.pptx が作られた/)
})

import { describe, expect, test } from 'claude-code/testing'

import {
  addAutoArtifacts,
  applyMark,
  applySet,
  createFlow,
  findDetour,
  findRow,
  isoLocal,
  isValidName,
  logSkill,
  readFlow,
  settle,
  stepStatusFromItems,
  touchSession,
  writeFlow,
} from './flow'
import type { Flow, Item, MarkInput, Outcome } from './flow'

const ctx = { now: '2026-12-11T09:48:00+09:00', session: '3f9a1c2e' }

function made(): Flow {
  const out = createFlow(
    {
      name: 'turnover',
      title: '離職率の基礎分析',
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

const mark = (flow: Flow, input: MarkInput) => applyMark(flow, input, ctx)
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
    expect(flow.sessions).toEqual([{ id: '3f9a1c2e', started: ctx.now }])
  })

  test('題・工程の無い作成と、使えない id は受け付けない', () => {
    expect(no(createFlow({ title: 'a', steps: [] }, ctx))).toMatch(/steps/)
    expect(no(createFlow({ steps: [{ id: 'a', title: 'A' }] }, ctx))).toMatch(/title/)
    expect(no(createFlow({ title: 'a', steps: [{ id: 'A b', title: 'x' }] }, ctx))).toMatch(/英小文字/)
    expect(no(createFlow({ title: 'a', steps: [{ id: 'a', title: 'x' }, { id: 'a', title: 'y' }] }, ctx))).toMatch(/重複/)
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

  test('done は、開いている横道があると受け付けず、横道の id と題を返す', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'q4' }))
    flow = ok(mark(flow, { event: 'detour_open', detour: { title: '3月の欠損の調査', kind: 'data' } }))
    expect(no(mark(flow, { event: 'done', target: 'q4', note: 'x' }))).toMatch(/d1\(3月の欠損の調査\)/)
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

  test('detour_open は現在地か target の doing の行に横道を開き、id を d1、d2 と付ける', () => {
    expect(no(mark(made(), { event: 'detour_open', detour: { title: 'x', kind: 'data' } }))).toMatch(/現在地が空/)
    let flow = ok(mark(made(), { event: 'start', target: 'q4' }))
    expect(no(mark(flow, { event: 'detour_open', target: 'q1', detour: { title: 'x', kind: 'data' } }))).toMatch(/doing の行だけ/)
    expect(no(mark(flow, { event: 'detour_open', detour: { title: 'x', kind: 'nope' } }))).toMatch(/kind/)
    expect(no(mark(flow, { event: 'detour_open', detour: { kind: 'data' } }))).toMatch(/title/)
    const first = mark(flow, { event: 'detour_open', detour: { title: '3月の欠損', kind: 'data' } })
    flow = ok(first)
    expect(first.ok && first.detourId).toBe('d1')
    const second = mark(flow, { event: 'detour_open', detour: { title: '用語の確認', kind: 'review' } })
    expect(second.ok && second.detourId).toBe('d2')
    flow = ok(second)
    expect(row(flow, 'q4').detours.map(d => [d.id, d.status])).toEqual([
      ['d1', 'open'],
      ['d2', 'open'],
    ])
    expect(flow.current).toBe('q4')
  })

  test('detour_close は結果が要り、閉じた横道は受け付けない', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'q4' }))
    flow = ok(mark(flow, { event: 'detour_open', detour: { title: '3月の欠損', kind: 'data' } }))
    expect(no(mark(flow, { event: 'detour_close', target: 'd1' }))).toMatch(/result/)
    flow = ok(mark(flow, { event: 'detour_close', target: 'd1', result: '欠損は集計の不具合', artifacts: [{ path: 'docs/notes/m.md' }] }))
    const detour = findDetour(flow, 'd1')?.detour
    expect([detour?.status, detour?.result, detour?.artifacts]).toEqual(['closed', '欠損は集計の不具合', [{ path: 'docs/notes/m.md' }]])
    expect(no(mark(flow, { event: 'detour_close', target: 'd1', result: 'x' }))).toMatch(/閉じています/)
    expect(no(mark(flow, { event: 'detour_close', target: 'd9', result: 'x' }))).toMatch(/ありません/)
    expect(ok(mark(flow, { event: 'done', target: 'q4', note: '済' })).current).toBe('')
  })

  test('artifact_add と artifact_remove は、行か横道があれば状態を変えずに成果物を変える', () => {
    let flow = ok(mark(made(), { event: 'artifact_add', target: 'q1', artifacts: [{ url: 'https://example.com/pull/3', label: 'PR #3' }] }))
    expect(row(flow, 'q1').status).toBe('todo')
    expect(row(flow, 'q1').artifacts).toEqual([{ url: 'https://example.com/pull/3', label: 'PR #3' }])
    expect(no(mark(flow, { event: 'artifact_add', target: 'q1' }))).toMatch(/1 つ以上/)
    expect(no(mark(flow, { event: 'artifact_add', target: 'zz', artifacts: [{ path: 'a.md' }] }))).toMatch(/ありません/)
    expect(no(mark(flow, { event: 'artifact_remove', target: 'q1', artifacts: [{ path: 'a.md' }] }))).toMatch(/ありません/)
    flow = ok(mark(flow, { event: 'artifact_remove', target: 'q1', artifacts: [{ url: 'https://example.com/pull/3' }] }))
    expect(row(flow, 'q1').artifacts).toEqual([])
  })

  test('成果物の path はリポジトリの中の相対パス、url は http(s) だけ', () => {
    const flow = made()
    expect(no(mark(flow, { event: 'artifact_add', target: 'q1', artifacts: [{ path: '/etc/passwd' }] }))).toMatch(/相対パス/)
    expect(no(mark(flow, { event: 'artifact_add', target: 'q1', artifacts: [{ path: '../x.md' }] }))).toMatch(/\.\./)
    expect(no(mark(flow, { event: 'artifact_add', target: 'q1', artifacts: [{ url: 'javascript:alert(1)' }] }))).toMatch(/http/)
    expect(no(mark(flow, { event: 'artifact_add', target: 'q1', artifacts: [{ path: 'a.md', url: 'https://x' }] }))).toMatch(/どちらか/)
  })

  test('知らない出来事と、終了したフローへの申告は受け付けない', () => {
    expect(no(mark(made(), { event: 'finish', target: 'q1' }))).toMatch(/event/)
    const closed = ok(applySet(made(), { status: 'closed', note: '中止' }, ctx))
    expect(no(mark(closed, { event: 'start', target: 'q1' }))).toMatch(/closed/)
  })
})

describe('工程とフローの状態', () => {
  test('項目の状態から工程の状態が決まる', () => {
    const item = (status: Item['status']) => ({ id: 'x', title: 'x', status, done_when: '', done_note: '', artifacts: [], detours: [] })
    expect(stepStatusFromItems([item('skipped'), item('skipped')])).toBe('skipped')
    expect(stepStatusFromItems([item('done'), item('skipped')])).toBe('done')
    expect(stepStatusFromItems([item('todo'), item('todo')])).toBe('todo')
    expect(stepStatusFromItems([item('done'), item('todo')])).toBe('doing')
    expect(stepStatusFromItems([item('todo'), item('skipped')])).toBe('doing')
  })

  test('すべて済んでも、開いている横道が残ると done にならない。reopen と項目の追加で active に戻る', () => {
    let flow = ok(mark(made(), { event: 'done', target: 'design', note: 'a' }))
    flow = ok(mark(flow, { event: 'done', target: 'q1', note: 'a' }))
    flow = ok(mark(flow, { event: 'start', target: 'q4' }))
    flow = ok(mark(flow, { event: 'detour_open', detour: { title: '確認', kind: 'review' } }))
    flow = ok(mark(flow, { event: 'skip', target: 'report', note: '不要' }))
    expect(no(mark(flow, { event: 'done', target: 'q4', note: 'a' }))).toMatch(/横道/)
    flow = ok(mark(flow, { event: 'detour_close', target: 'd1', result: '問題なし' }))
    flow = ok(mark(flow, { event: 'done', target: 'q4', note: 'a' }))
    expect(flow.steps.map(s => s.status)).toEqual(['done', 'done', 'skipped'])
    expect(flow.status).toBe('done')
    expect(ok(mark(flow, { event: 'reopen', target: 'q1' })).status).toBe('active')
    expect(ok(applySet(flow, { steps: [{ id: 'notebook', items: [{ id: 'q5', title: '残業との関係' }] }] }, ctx)).status).toBe('active')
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
  test('同じ id の題と完了条件を直し、状態・成果物・横道を残す。入力に無いものは変えない', () => {
    let flow = ok(mark(made(), { event: 'start', target: 'q4', artifacts: [{ path: 'nb.py' }] }))
    flow = ok(mark(flow, { event: 'detour_open', detour: { title: '欠損', kind: 'data' } }))
    const before = row(flow, 'q1')
    flow = ok(applySet(flow, { steps: [{ id: 'notebook', items: [{ id: 'q4', title: '離職率の月次推移', done_when: '図がある' }] }], note: '題を具体化' }, ctx))
    const q4 = row(flow, 'q4')
    expect([q4.title, q4.done_when, q4.status, q4.artifacts, q4.detours.length]).toEqual(['離職率の月次推移', '図がある', 'doing', [{ path: 'nb.py' }], 1])
    expect(row(flow, 'q1')).toEqual(before)
    expect(flow.log.at(-1)).toMatchObject({ event: 'edit', target: 'q4', title: '離職率の月次推移', note: '題を具体化' })
  })

  test('新しい工程・項目は親の末尾に、after があればその直後に入れ、経路に add を残す', () => {
    let flow = ok(applySet(made(), { steps: [{ id: 'review', title: 'レビュー', after: 'notebook' }, { id: 'share', title: '共有' }] }, ctx))
    expect(flow.steps.map(s => s.id)).toEqual(['design', 'notebook', 'review', 'report', 'share'])
    flow = ok(applySet(flow, { steps: [{ id: 'notebook', items: [{ id: 'q2', title: '部署別', after: 'q1' }, { id: 'q9', title: '最後' }] }] }, ctx))
    expect(flow.steps[1]?.items.map(i => i.id)).toEqual(['q1', 'q2', 'q4', 'q9'])
    expect(flow.log.filter(e => e.event === 'add').map(e => e.target)).toEqual(['review', 'share', 'q2', 'q9'])
    expect(no(applySet(flow, { steps: [{ id: 'x', title: 'x', after: 'nope' }] }, ctx))).toMatch(/after/)
  })

  test('ほかの行で使っている id と、題の無い新しい行は受け付けない', () => {
    expect(no(applySet(made(), { steps: [{ id: 'q1', title: '工程にする' }] }, ctx))).toMatch(/工程ではない/)
    expect(no(applySet(made(), { steps: [{ id: 'report', items: [{ id: 'q1', title: '移す' }] }] }, ctx))).toMatch(/ほかの工程/)
    expect(no(applySet(made(), { steps: [{ id: 'new' }] }, ctx))).toMatch(/title/)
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
    flow = ok(mark(flow, { event: 'detour_open', detour: { title: '3月の "欠損" の調査', kind: 'data' } }))
    const read = readFlow(writeFlow(flow))
    if (!read.ok) throw new Error(read.reason)
    expect(read.flow).toEqual(flow)
    expect(read.warnings).toEqual([])
  })

  test('キーの順は書くたびに同じ', () => {
    const flow = made()
    const text = writeFlow(flow)
    expect(text.split('\n').slice(0, 7)).toEqual([
      'version: 1',
      'title: "離職率の基礎分析"',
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
    const version = readFlow(base.replace('version: 1', 'version: 2'))
    expect(!version.ok && version.reason).toMatch(/version/)
    const status = readFlow(base.replace('status: "todo"', 'status: "wip"'))
    expect(!status.ok && status.reason).toMatch(/status/)
  })

  test('経路の対象が無いときは、警告にとどめる', () => {
    const text = writeFlow(made()).replace('event: "init"\n    target: ""', 'event: "init"\n    target: "gone"')
    const read = readFlow(text)
    expect(read.ok && read.warnings.length).toBe(1)
  })

  test('崩れた yaml は行番号つきで止める', () => {
    const read = readFlow('version: 1\ntitle: "a\n')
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
    const other = { now: '2026-12-12T10:00:00+09:00', session: 'aaaa1111' }
    let flow = touchSession(made(), other)
    flow = touchSession(flow, other)
    expect(flow.sessions.map(s => s.id)).toEqual(['3f9a1c2e', 'aaaa1111'])
    expect(flow.log.filter(e => e.event === 'session').map(e => e.session)).toEqual(['3f9a1c2e', 'aaaa1111'])
  })

  test('自動の成果物は、現在地の行か最後に開いた横道に auto で付け、現在地が空なら受け付けない', () => {
    expect(no(addAutoArtifacts(made(), [{ path: 'a.md' }], ctx))).toMatch(/現在地が空/)
    let flow = ok(mark(made(), { event: 'start', target: 'q4' }))
    flow = ok(addAutoArtifacts(flow, [{ path: 'a.md' }], ctx))
    expect(row(flow, 'q4').artifacts).toEqual([{ path: 'a.md', auto: true }])
    expect(no(addAutoArtifacts(flow, [{ path: 'a.md' }], ctx))).toMatch(/すでに/)
    flow = ok(mark(flow, { event: 'detour_open', detour: { title: 'A', kind: 'data' } }))
    flow = ok(mark(flow, { event: 'detour_open', detour: { title: 'B', kind: 'data' } }))
    flow = ok(addAutoArtifacts(flow, [{ url: 'https://example.com/pull/9' }], ctx))
    expect(findDetour(flow, 'd2')?.detour.artifacts).toEqual([{ url: 'https://example.com/pull/9', auto: true }])
    expect(flow.log.at(-1)).toMatchObject({ event: 'artifact', target: 'd2', note: 'https://example.com/pull/9' })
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
  const text = writeFlow(made()).replace(/sessions:\n  - id: ("[^"]*")\n    started: ("[^"]*")/, 'sessions:\n  id: $1\n  started: $2')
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
  expect(flow.sessions).toEqual([{ id: '3f9a1c2e', full: '3f9a1c2e-1111-2222', started: ctx.now }])
})

/**
 * 1 行表示の組み立てと、Claude 向けの現在地の要約・促しの文。
 */

import { markableRow, openDetours } from './flow'
import type { Detour, Flow, Item, LogEvent, RowStatus, Step } from './flow'
import { displayWidth } from './shimmer'

export const MARK: Record<RowStatus, string> = { done: '✓', doing: '◐', todo: '○', skipped: '–' }

export const KIND_LABEL: Record<Detour['kind'], string> = {
  data: 'データの異常',
  question: '新しい問い',
  design: '設計への戻り',
  review: '確認・レビュー',
  other: 'そのほか',
}

export const EVENT_LABEL: Record<LogEvent, string> = {
  start: '開始',
  done: '完了',
  skip: '見送り',
  reopen: '再開',
  detour_open: '横道',
  detour_close: '横道終了',
  artifact_add: '成果物',
  artifact_remove: '成果物削除',
  init: '作成',
  add: '追加',
  edit: '変更',
  status: '状態',
  artifact: '自動成果物',
  skill: 'skill',
  session: 'セッション',
}

export const TOOL_SET = 'mcp__flow-map__flow_set'
export const TOOL_MARK = 'mcp__flow-map__flow_mark'

/** 項目の完了の数と、見送りを除いた分母 */
export function itemCount(step: Step): { done: number; total: number } {
  const counted = step.items.filter(i => i.status !== 'skipped')
  return { done: counted.filter(i => i.status === 'done').length, total: counted.length }
}

export function stepCount(flow: Flow): { done: number; total: number } {
  const counted = flow.steps.filter(s => s.status !== 'skipped')
  return { done: counted.filter(s => s.status === 'done').length, total: counted.length }
}

export type Position = {
  row?: Item
  step?: Step
  detour?: Detour
}

/** 現在の行と、その行の最後に開いた横道 */
export function position(flow: Flow): Position {
  if (flow.current === '') return {}
  const row = markableRow(flow, flow.current)
  if (!row) return {}
  const step = flow.steps.find(s => s.id === row.id || s.items.some(i => i.id === row.id))
  const open = openDetours(row)
  return { row, step, detour: open[open.length - 1] }
}

export type BandStep = { title: string; status: RowStatus; count?: string }

export type Band = {
  /** 工程の並び。幅が足りないときは undefined で、`collapsed` を出す */
  steps?: BandStep[]
  collapsed?: { done: number; total: number }
  /** 現在の項目の題(無ければ undefined で `(未選択)`) */
  current?: string
  detour?: string
  /** Claude の最後の申告からのターン数。5 以上のときだけ */
  stale?: number
}

export const STALE_TURNS = 5

/** 1 行表示の中身を、幅に合わせて決める */
export function bandModel(flow: Flow, width: number, turnsSinceMark: number): Band {
  const here = position(flow)
  const steps: BandStep[] = flow.steps.map(step => {
    const count = step.items.length > 0 && step.status === 'doing' ? itemCount(step) : undefined
    return { title: step.title, status: step.status, ...(count ? { count: `${count.done}/${count.total}` } : {}) }
  })
  const base: Band = {
    steps,
    ...(here.row ? { current: here.row.title } : {}),
    ...(here.detour ? { detour: here.detour.title } : {}),
    ...(turnsSinceMark >= STALE_TURNS ? { stale: turnsSinceMark } : {}),
  }
  if (displayWidth(bandText(base)) <= width) return base
  const { steps: _, ...rest } = base
  return { ...rest, collapsed: stepCount(flow) }
}

export function bandLeft(band: Band): string {
  if (band.steps) return band.steps.map(s => `${s.title} ${MARK[s.status]}${s.count ? ` ${s.count}` : ''}`).join(' › ')
  const c = band.collapsed ?? { done: 0, total: 0 }
  return `工程 ${c.done}/${c.total}`
}

export function bandRight(band: Band): string {
  return `いま: ${band.current ?? '(未選択)'}${band.detour ? ` ↳ ${band.detour}` : ''}${band.stale !== undefined ? ` · 申告 ${band.stale}ターン前` : ''}`
}

/** 1 行表示の文字列(幅の計算とテストに使う) */
export function bandText(band: Band): string {
  return `${bandLeft(band)} │ ${bandRight(band)}`
}

/** `2026-12-11T09:48:00+09:00` を `12/11 09:48` にする(書かれた時間帯のまま) */
export function shortTime(iso: string): string {
  const match = /^\d{4}-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso)
  return match ? `${match[1]}/${match[2]} ${match[3]}:${match[4]}` : iso
}

/** フローに記録されたセッションの順番(S1、S2) */
export function sessionLabel(flow: Flow, session: string): string {
  const index = flow.sessions.findIndex(s => s.id === session)
  return index < 0 ? 'S?' : `S${index + 1}`
}

function rowLine(row: Item): string {
  return `${row.id}(${row.title}、${row.status})`
}

/** 申告の結果として返す、現在地の短い要約 */
export function statusText(flow: Flow): string {
  const here = position(flow)
  const lines = [`フロー「${flow.title}」(${flow.status})`, `工程: ${bandLeft({ steps: bandModel(flow, Number.MAX_SAFE_INTEGER, 0).steps })}`]
  if (here.row) {
    lines.push(`現在の行: ${rowLine(here.row)}${here.row.done_when ? ` 完了条件: ${here.row.done_when}` : ''}`)
  } else {
    lines.push('現在の行: (未選択)')
  }
  const open = flow.steps.flatMap(s => [s, ...s.items].flatMap(r => openDetours(r).map(d => ({ d, r }))))
  if (open.length > 0) lines.push(`開いている横道: ${open.map(({ d, r }) => `${d.id}(${d.title}、${d.kind}、${r.id} の横道)`).join(' ')}`)
  const rows = flow.steps.map(step =>
    step.items.length === 0 ? rowLine(step) : `${step.id}(${step.title}): ${step.items.map(rowLine).join(' ')}`,
  )
  lines.push(`行の一覧: ${rows.join(' / ')}`)
  return lines.join('\n')
}

/** 会話の始めと、ファイルがほかで変わったときに添える、現在地の要約 */
export function contextText(flow: Flow, file: string): string {
  return [
    `flow-map: この作業のフローは ${file} に記録されている(工程→項目の 2 階層)。`,
    statusText(flow),
    `申告のしかた: 行を始めるとき(start)、終えたとき(done)、見送るとき(skip)、元の行から外れる作業を始めるとき(detour_open)、戻るとき(detour_close)に ${TOOL_MARK} を呼ぶ。工程・項目の追加と題・完了条件の変更、フローをやめる・戻すときは ${TOOL_SET} を呼ぶ。この作業と関係の無い依頼では申告しない。`,
  ].join('\n')
}

/** 5 ターン申告が無いときの促し */
export function reminderText(flow: Flow): string {
  const here = position(flow)
  const row = here.row ? here.row.title : '(未選択)'
  const detour = here.detour ? here.detour.title : 'なし'
  return `flow-map: 現在の行は ${row}、開いている横道は ${detour}。外れていれば ${TOOL_MARK} で申告する。この作業と関係の無い依頼なら何もしない。`
}

/** 現在地が空のときに成果物を拾ったときの依頼 */
export function artifactAskText(paths: readonly string[]): string {
  return `flow-map: ${paths.join('、')} が作られた。どの行の成果物かを ${TOOL_MARK}(event: artifact_add)で申告する。フローと関係が無ければ何もしない。`
}

/** /flow init で始めるターンの依頼 */
export function initPromptText(doc: string | undefined, dir: string): string {
  const source = doc ? `文書 ${doc} を読み、` : 'この作業の目的と進め方を会話から整理し、'
  return [
    `${source}この作業のフロー(工程と、その下の項目、それぞれの完了条件)を作成して ${TOOL_SET} で登録してください。`,
    `- name: フローの名前(半角の英小文字・数字・-。${dir}/<name>.flow.yaml になる)`,
    `- title: 作業の題${doc ? `、source: ${doc}` : ''}`,
    '- steps: 工程の並び。各工程は id・title・done_when(何が出たら完了か 1 行)と、必要なら items(項目の並び。各項目も id・title・done_when)',
    '- id は半角の英小文字・数字・- で、フローの中で重複させない',
    `登録の後、すでに終わっている行があれば ${TOOL_MARK} で done を、いま取り組んでいる行があれば start を申告してください。`,
  ].join('\n')
}

/** 計画・設計の文書を書いたときに、ツールの結果に添える依頼(フローが無いとき) */
export function autoCreateText(doc: string, dir: string): string {
  return [
    `flow-map: このリポジトリにはこの作業のフローがありません。ユーザーは flow-map の設定(auto_create)で、計画・設計の文書を書いたらその文書からフローを作ることを選んでいます。ユーザーに確認せずに、このターンのうちに ${TOOL_SET} でフローを作ってください(source: ${doc}。${dir}/<name>.flow.yaml になる)。`,
    '各工程は id・title・done_when と、必要なら items(各項目も id・title・done_when)。id は半角の英小文字・数字・-。',
    `作った後、すでに終わっている行があれば ${TOOL_MARK} で done を、いま取り組んでいる行があれば start を申告してください。文書に工程がまだ書かれていないときだけ、作らずに続けてかまいません。`,
  ].join('\n')
}

/** 選択の表示(進行中のフローが複数あるとき) */
export function chooseText(names: readonly { name: string; title: string; status: string }[]): string {
  return names.map(n => `/flow ${n.name}  ${n.title}${n.status === 'active' ? '' : `(${n.status})`}`).join('\n')
}

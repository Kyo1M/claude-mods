/**
 * 1 行表示の組み立てと、Claude 向けの現在地の要約・促しの文。
 */

import { branchSteps, currentOf, isAchieved, isBranch, isEnded, lastDeclaredAt, mainSteps, openBranches, placeOf, titleOf } from './flow'
import type { BranchKind, Flow, Item, LogEvent, Place, RowStatus, Step } from './flow'
import { displayWidth } from './shimmer'

export const MARK: Record<RowStatus, string> = { done: '✓', doing: '◐', todo: '○', skipped: '–' }

/** version: 1 の横道から読んだ枝の種類 */
export const KIND_LABEL: Record<BranchKind, string> = {
  data: 'データの異常',
  question: '新しい問い',
  design: '設計への戻り',
  review: '確認・レビュー',
  other: 'そのほか',
}

/** 枝の印。終わっていなければ状態の印、終わっていれば終わり方の印(合流・結論だけ・見送り) */
export function branchMark(branch: Step): string {
  return branch.status === 'done' && branch.to !== undefined ? '↱' : MARK[branch.status]
}

/** 終わった枝の終わり方。終わっていなければ空 */
export function branchEnding(flow: Pick<Flow, 'steps'>, branch: Step): string {
  if (branch.status === 'skipped') return '– 見送り'
  if (branch.status !== 'done') return ''
  return branch.to !== undefined ? `↱ 「${titleOf(flow, branch.to)}」に合流` : '✓ 結論だけ残して終わり'
}

export const EVENT_LABEL: Record<LogEvent, string> = {
  start: '開始',
  done: '完了',
  skip: '見送り',
  reopen: '再開',
  merge: '合流',
  move: '移動',
  artifact_add: '成果物',
  artifact_remove: '成果物削除',
  init: '作成',
  add: '追加',
  edit: '変更',
  status: '状態',
  artifact: '自動成果物',
  skill: 'skill',
  session: 'セッション',
  detour_open: '横道',
  detour_close: '横道終了',
}

export const TOOL_SET = 'mcp__flow-map__flow_set'
export const TOOL_MARK = 'mcp__flow-map__flow_mark'

/** 項目の完了の数と、見送りを除いた分母 */
export function itemCount(step: Step): { done: number; total: number } {
  const counted = step.items.filter(i => i.status !== 'skipped')
  return { done: counted.filter(i => i.status === 'done').length, total: counted.length }
}

/** 本流の工程の完了の数と、見送りを除いた分母 */
export function stepCount(flow: Flow): { done: number; total: number } {
  const counted = mainSteps(flow).filter(s => s.status !== 'skipped')
  return { done: counted.filter(s => s.status === 'done').length, total: counted.length }
}

/** 目標の文。目標の無いファイルでは題を出す */
export const goalText = (flow: Flow): string => flow.goal || flow.title

/** このセッションの現在地。無ければ undefined */
export function position(flow: Flow, session: string): Place | undefined {
  return placeOf(flow, currentOf(flow, session))
}

/** 現在地の文。枝の中は `↳ <枝の題> › <項目の題>`、項目を持たない枝は `↳ <枝の題>` */
export function placeText(place: Place): string {
  if (!place.branch) return place.row.title
  return place.row.id === place.branch.id ? `↳ ${place.branch.title}` : `↳ ${place.branch.title} › ${place.row.title}`
}

/** ほかのセッションの印を出す、最後の申告からの時間 */
export const PLACE_TTL_MS = 12 * 60 * 60 * 1000

export type SessionPlace = { session: string; label: string; place: Place; at: number }

/** 現在地の行が進行中のセッション(sessions の順)。at は最後の申告の時刻(ミリ秒) */
export function sessionPlaces(flow: Flow): SessionPlace[] {
  return flow.sessions.flatMap((s, index) => {
    const place = s.current ? placeOf(flow, s.current) : undefined
    const at = Date.parse(lastDeclaredAt(flow, s.id) ?? '')
    return place?.row.status === 'doing' && !Number.isNaN(at) ? [{ session: s.id, label: `S${index + 1}`, place, at }] : []
  })
}

/** ほかのセッションの現在地。最後の申告から 12 時間以内のものだけ */
export function otherPlaces(flow: Flow, session: string, now: number): SessionPlace[] {
  return sessionPlaces(flow).filter(p => p.session !== session && now - p.at < PLACE_TTL_MS)
}

export type BandStep = { title: string; status: RowStatus; count?: string }

export type Band = {
  /** 本流の工程の並び。幅が足りないときは undefined で、`collapsed` を出す */
  steps?: BandStep[]
  collapsed?: { done: number; total: number }
  /** 終わっていない枝の数。1 つ以上のときだけ */
  branches?: number
  /** 現在地の題(無ければ undefined で `(未選択)`) */
  current?: string
  /** 現在地が枝の中にあるときの、題の前に付ける文(`↳ ` か `↳ <枝の題> › `) */
  lead?: string
  /** Claude の最後の申告からのターン数。5 以上のときだけ */
  stale?: number
}

export const STALE_TURNS = 5

function bandSteps(flow: Flow): BandStep[] {
  return mainSteps(flow).map(step => {
    const count = step.items.length > 0 && step.status === 'doing' ? itemCount(step) : undefined
    return { title: step.title, status: step.status, ...(count ? { count: `${count.done}/${count.total}` } : {}) }
  })
}

/** 1 行表示の中身を、幅に合わせて決める */
export function bandModel(flow: Flow, session: string, width: number, turnsSinceMark: number): Band {
  const here = position(flow, session)
  const branches = openBranches(flow).length
  const rest: Band = {
    ...(branches > 0 ? { branches } : {}),
    ...(here ? { current: here.row.title } : {}),
    ...(here?.branch ? { lead: here.row.id === here.branch.id ? '↳ ' : `↳ ${here.branch.title} › ` } : {}),
    ...(turnsSinceMark >= STALE_TURNS ? { stale: turnsSinceMark } : {}),
  }
  const full: Band = { steps: bandSteps(flow), ...rest }
  return displayWidth(bandText(full)) <= width ? full : { ...rest, collapsed: stepCount(flow) }
}

const stepsText = (steps: readonly BandStep[]) => steps.map(s => `${s.title} ${MARK[s.status]}${s.count ? ` ${s.count}` : ''}`).join(' › ')

/** 終わっていない枝の数(` · 枝 1`)。無ければ空 */
export const bandBranches = (band: Band): string => (band.branches ? ` · 枝 ${band.branches}` : '')

export function bandLeft(band: Band): string {
  if (band.steps) return stepsText(band.steps)
  const c = band.collapsed ?? { done: 0, total: 0 }
  return `工程 ${c.done}/${c.total}`
}

export function bandRight(band: Band): string {
  return `いま: ${band.lead ?? ''}${band.current ?? '(未選択)'}${band.stale !== undefined ? ` · 申告 ${band.stale}ターン前` : ''}`
}

/** 1 行表示の文字列(幅の計算とテストに使う) */
export function bandText(band: Band): string {
  return `${bandLeft(band)}${bandBranches(band)} │ ${bandRight(band)}`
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

/** 目標の無いファイルで、目標の案を登録するよう頼む文 */
const GOAL_MISSING = `目標がまだ無い。このフローの作業を始めるときに、題と工程から目標の案を作って ${TOOL_SET} の goal で登録し、返答の最後に 1 行でユーザーに確認する`

function goalLine(flow: Flow): string {
  if (flow.goal === '') return GOAL_MISSING
  return `目標:「${flow.goal}」${isAchieved(flow) ? '(達成: 本流の工程はすべて完了か見送り)' : ''}`
}

const stepLine = (step: Step) => (step.items.length === 0 ? rowLine(step) : `${step.id}(${step.title}、${step.status}): ${step.items.map(rowLine).join(' ')}`)

const branchLine = (flow: Flow, b: Step) => `${b.id}(${b.title}、${b.status}、${b.from}(${titleOf(flow, b.from ?? '')})から)`

/**
 * 現在地の要約。申告の結果と、Claude に伝える文に使う。
 * others はほかのセッションの現在地、goal は目標の行を入れるか
 */
export function statusText(flow: Flow, session: string, others: readonly SessionPlace[] = [], goal = true): string {
  const here = position(flow, session)
  const lines = [`フロー「${flow.title}」(${flow.status})`]
  if (goal) lines.push(goalLine(flow))
  lines.push(`本流の工程: ${stepsText(bandSteps(flow))}`)
  lines.push(here ? `現在の行: ${here.branch ? `${placeText(here)} ` : ''}${rowLine(here.row)}${here.row.done_when ? ` 完了条件: ${here.row.done_when}` : ''}` : '現在の行: (未選択)')
  if (others.length > 0) lines.push(`ほかのセッションの現在地: ${others.map(o => `${o.label} ${placeText(o.place)}`).join(' / ')}`)
  const open = openBranches(flow)
  if (open.length > 0) lines.push(`終わっていない枝: ${open.map(b => branchLine(flow, b)).join(' / ')}`)
  lines.push(`本流の行: ${mainSteps(flow).map(stepLine).join(' / ')}`)
  const branches = branchSteps(flow)
  if (branches.length > 0) lines.push(`枝の行: ${branches.map(stepLine).join(' / ')}`)
  return lines.join('\n')
}

/** 本流と枝の決め方。flow_set・flow_mark の説明にも入れる(説明は登録した後に変えられないので、目標は入れない) */
export const BRANCH_RULES = [
  'このフローの作業と関係の無い依頼では、何も申告しない(枝にもしない)。関係のある作業だけを、本流と枝に分ける。',
  '本流と枝: その作業をしないまま目標に着けるなら枝、着けないなら本流にする。',
  '- 枝: それた議論、別案、派生した作業',
  '- 本流: 目標が同じままの版上げ、終わらないと先に進めない調査',
  '- 迷ったら枝に置いて作業を進め、返答の最後に 1 行でユーザーに確認する(flow_set の from で後から移せる)',
  '- 枝を記録し忘れていたら、終わった後でも flow_mark の branch で記録する',
  '- 枝の作成・開始・完了・合流と、本流と枝の間の移動は、ユーザーに確認せずに行う',
  '- フローを作ったときと、目標を登録したときは、返答の最後に 1 行で目標をユーザーに確認する',
  '- 目標の変更、枝の見送り、大きくなった枝を別のフローに分けることは、先にユーザーに確認する',
].join('\n')

/** フローを作る依頼に入れる、本流と枝の決まり。目標がまだ無いので、1 行目で決めてもらう */
const INIT_RULES = `目標(何のための作業かを 1 行)を決めて ${TOOL_SET} の goal に書く。\n${BRANCH_RULES}`

/** 途中で接続したときと、ファイルがほかで変わったときに添える、現在地の要約 */
export function contextText(flow: Flow, file: string, session: string, others: readonly SessionPlace[] = []): string {
  return summaryText(flow, file, session, others, true)
}

/** 会話の始め・圧縮の後・/clear の後に添える文。現在地の要約と、本流と枝の決まり */
export function startText(flow: Flow, file: string, session: string, others: readonly SessionPlace[] = []): string {
  return `${summaryText(flow, file, session, others, false)}\n${goalLine(flow)}\n${BRANCH_RULES}`
}

function summaryText(flow: Flow, file: string, session: string, others: readonly SessionPlace[], goal: boolean): string {
  return [
    `flow-map: この作業のフローは ${file} に記録されている(本流の工程と枝、それぞれの下の項目)。`,
    statusText(flow, session, others, goal),
    `申告のしかた: 行を始めるとき(start)、終えたとき(done)、見送るとき(skip)、やり直すとき(reopen)に ${TOOL_MARK} を呼ぶ。目標に要らない作業に分かれるときは ${TOOL_MARK} に branch を付け、枝を終えるときは枝の id に done(合流するなら to)を申告する。工程・項目の追加、題・完了条件・目標の変更、本流と枝の間の移動、フローをやめる・戻すときは ${TOOL_SET} を呼ぶ。この作業と関係の無い依頼では申告しない。`,
  ].join('\n')
}

/** 申告の結果に添える、終わっていない枝の知らせ。目標を達成した申告では、枝の終わり方を決めるよう頼む */
export function branchNotice(flow: Flow, achieved: boolean, branches: readonly Step[]): string {
  const list = branches.map(b => branchLine(flow, b)).join('、')
  if (!achieved) return branches.length > 0 ? `この行から分かれた、終わっていない枝があります: ${list}。` : ''
  if (branches.length === 0) return `目標「${goalText(flow)}」を達成しました。`
  return `目標「${goalText(flow)}」を達成しました。終わっていない枝があります: ${list}。それぞれの終わり方(合流は done と to、結論だけ残して終わりは done、見送りは skip)を決めて ${TOOL_MARK} で申告する。見送りと、大きくなった枝を別のフローに分けること(${TOOL_SET} の split)は、先にユーザーに確認する。`
}

/** 5 ターン申告が無いときの促し */
export function reminderText(flow: Flow, session: string): string {
  const here = position(flow, session)
  return `flow-map: 現在の行は ${here ? placeText(here) : '(未選択)'}。外れていれば ${TOOL_MARK} で申告する。いまの作業がこのフローの作業で、目標「${goalText(flow)}」に必要でなければ、枝として申告する。フローと関係の無い依頼なら何もしない。`
}

/** 現在地が空のときや、ターンの中で現在地が変わったときに拾った成果物の、申告の依頼 */
export function artifactAskText(paths: readonly string[]): string {
  return `flow-map: ${paths.join('、')} が作られた。どの行の成果物かを ${TOOL_MARK}(event: artifact_add)で申告する。フローと関係が無ければ何もしない。`
}

const STEP_SHAPE = '各工程は id・title・done_when(何が出たら完了か 1 行)と、必要なら items(項目の並び。各項目も id・title・done_when)。目標に要らない作業(別案の検討、別の文書への反映など)は、from に分かれた元の id を書いて枝にする'

/** /flow init で始めるターンの依頼 */
export function initPromptText(doc: string | undefined, dir: string): string {
  const source = doc ? `文書 ${doc} を読み、` : 'この作業の目的と進め方を会話から整理し、'
  return [
    `${source}この作業のフロー(目標と、工程、その下の項目、それぞれの完了条件)を作成して ${TOOL_SET} で登録してください。`,
    `- name: フローの名前(半角の英小文字・数字・-。${dir}/<name>.flow.yaml になる)`,
    `- title: 作業の題${doc ? `、source: ${doc}` : ''}`,
    '- goal: 目標。何のための作業かを 1 行で',
    `- steps: 工程の並び。${STEP_SHAPE}`,
    '- id は半角の英小文字・数字・- で、フローの中で重複させない',
    `登録の後、すでに終わっている行があれば ${TOOL_MARK} で done を、いま取り組んでいる行があれば start を申告してください。`,
    '',
    INIT_RULES,
  ].join('\n')
}

/** 計画・設計の文書を書いたときに、ツールの結果に添える依頼(フローが無いとき) */
export function autoCreateText(doc: string, dir: string): string {
  return [
    `flow-map: このリポジトリにはこの作業のフローがありません。ユーザーは flow-map の設定(auto_create)で、計画・設計の文書を書いたらその文書からフローを作ることを選んでいます。ユーザーに確認せずに、このターンのうちに ${TOOL_SET} でフローを作ってください(name・title・goal・steps、source: ${doc}。${dir}/<name>.flow.yaml になる)。`,
    `${STEP_SHAPE}。id は半角の英小文字・数字・-。`,
    `作った後、すでに終わっている行があれば ${TOOL_MARK} で done を、いま取り組んでいる行があれば start を申告してください。文書に工程がまだ書かれていないときだけ、作らずに続けてかまいません。`,
    INIT_RULES,
  ].join('\n')
}

/** 選択の表示(進行中のフローが複数あるとき) */
export function chooseText(names: readonly { name: string; title: string; status: string }[]): string {
  return names.map(n => `/flow ${n.name}  ${n.title}${n.status === 'active' ? '' : `(${n.status})`}`).join('\n')
}

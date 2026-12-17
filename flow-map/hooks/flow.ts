/**
 * フローの型・検査・更新。
 *
 * どの関数も、前の状態と入力から、次の状態か受け付けない理由を返す。
 * 渡されたフローは変えず、新しいフローを作って返す。
 */

import { parseYaml, stringifyYaml } from './yaml'
import type { YamlMap, YamlValue } from './yaml'

import type {
  FlowMapArtifact,
  FlowMapBranchKind,
  FlowMapFlow,
  FlowMapFlowStatus,
  FlowMapItem,
  FlowMapLogEntry,
  FlowMapLogEvent,
  FlowMapMarkEvent,
  FlowMapRowStatus,
  FlowMapSessionEntry,
  FlowMapStep,
} from '../types'

export type RowStatus = FlowMapRowStatus
export type FlowStatus = FlowMapFlowStatus
export type BranchKind = FlowMapBranchKind
export type MarkEvent = FlowMapMarkEvent
export type LogEvent = FlowMapLogEvent
export type Artifact = FlowMapArtifact
export type Item = FlowMapItem
export type Step = FlowMapStep
export type SessionEntry = FlowMapSessionEntry
export type LogEntry = FlowMapLogEntry
export type Flow = FlowMapFlow

export const ROW_STATUSES: readonly RowStatus[] = ['todo', 'doing', 'done', 'skipped']
export const FLOW_STATUSES: readonly FlowStatus[] = ['active', 'done', 'closed']
export const BRANCH_KINDS: readonly BranchKind[] = ['data', 'question', 'design', 'review', 'other']
export const MARK_EVENTS: readonly MarkEvent[] = ['start', 'done', 'skip', 'reopen', 'artifact_add', 'artifact_remove']
/** detour_open・detour_close は version: 1 のファイルの経路にある出来事で、読むだけにする */
export const LOG_EVENTS: readonly LogEvent[] = [
  ...MARK_EVENTS,
  'merge',
  'move',
  'init',
  'add',
  'edit',
  'status',
  'artifact',
  'skill',
  'session',
  'detour_open',
  'detour_close',
]

/** 枝を終えたときに残っていた項目のメモ */
export const LEFTOVER_NOTE = '枝を終えたため'

/** 更新に使う、いまの日時(時間帯つき)と、セッションの ID の先頭 8 桁。full は完全な ID */
export type Context = { now: string; session: string; full?: string }

/**
 * openBranches は、申告した行から分かれた終わっていない枝。
 * 目標を達成した申告では achieved が付き、openBranches はフローの終わっていない枝のすべてになる
 */
export type Accepted = { ok: true; flow: Flow; openBranches?: Step[]; achieved?: boolean }
export type Rejected = { ok: false; reason: string }
export type Outcome = Accepted | Rejected

export const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** ファイル名の `<名前>` に使えるか */
export function isValidName(name: string): boolean {
  return ID_PATTERN.test(name) && name.length <= 64 && name !== 'init' && name !== 'off' && name !== 'web'
}

// ---------------------------------------------------------------- 読み書き

export type ReadResult = { ok: true; flow: Flow; warnings: string[] } | { ok: false; line: number; reason: string }

/** フローのファイルの文字列を読み、書式と中身を検査する */
export function readFlow(text: string): ReadResult {
  const parsed = parseYaml(text)
  if (!parsed.ok) return parsed
  const lineOf = (value: unknown, fallback = 1) => (value && typeof value === 'object' ? (parsed.lines.get(value) ?? fallback) : fallback)
  const root = parsed.value
  if (!isMap(root)) return { ok: false, line: 1, reason: 'ファイルの先頭がマップではありません' }
  const fail = (at: unknown, reason: string) => ({ ok: false as const, line: lineOf(at), reason })

  const version = root.version
  if (version !== 1 && version !== 2) return fail(root, `version が 1 か 2 ではありません(${String(version)})`)
  if (typeof root.title !== 'string' || root.title === '') return fail(root, 'title がありません')
  if (!isOneOf(root.status, FLOW_STATUSES)) return fail(root, `status が active・done・closed のどれでもありません(${String(root.status)})`)
  if (!Array.isArray(root.steps)) return fail(root, 'steps がありません')

  const ids = new Set<string>()
  const steps: Step[] = []
  const rawOf = new Map<string, YamlValue>()
  /** version: 1 の行ごとの、最後に開いた横道(現在地にする) */
  const lastOpen = new Map<string, string>()
  for (const rawStep of root.steps) {
    const step = readRow(rawStep, ids)
    if (!step.ok) return fail(step.at ?? rawStep, step.reason)
    const items: Item[] = []
    const rawItems = isMap(rawStep) ? rawStep.items : undefined
    if (rawItems !== undefined && rawItems !== null && !Array.isArray(rawItems)) return fail(rawStep, `工程 ${step.row.id} の items がリストではありません`)
    const detours: Step[] = []
    const rows: [string, YamlValue][] = [[step.row.id, rawStep]]
    for (const rawItem of rawItems ?? []) {
      const item = readRow(rawItem, ids)
      if (!item.ok) return fail(item.at ?? rawItem, item.reason)
      if (version === 2 && isMap(rawItem) && ['from', 'to', 'kind'].some(key => rawItem[key] !== undefined)) return fail(rawItem, `項目 ${item.row.id} に from・to・kind は付けられません`)
      items.push(item.row)
      rows.push([item.row.id, rawItem])
    }
    rawOf.set(step.row.id, rawStep)
    if (version === 1) {
      for (const [id, raw] of rows) {
        const read = readDetours(raw, id, ids)
        if (!read.ok) return fail(read.at ?? raw, read.reason)
        detours.push(...read.list)
        const open = read.list.filter(d => d.status === 'doing').at(-1)
        if (open) lastOpen.set(id, open.id)
      }
      steps.push({ ...step.row, items }, ...sortDetours(detours))
      continue
    }
    const branch = readBranchKeys(rawStep)
    if (!branch.ok) return fail(rawStep, `${step.row.id} の ${branch.reason}`)
    steps.push({ ...step.row, items, ...branch.keys })
  }
  const wrong = branchProblem(steps)
  if (wrong) return fail(rawOf.get(wrong.id) ?? root, `${wrong.id} の ${wrong.reason}`)

  let current = optionalString(root.current)
  if (current !== '') {
    const row = findRow({ steps }, current)
    if (!row) return fail(root, `current が指す ${current} がありません`)
    if (row.step.items.length > 0 && !row.item) return fail(root, `current が項目を持つ工程 ${current} を指しています`)
    // version: 1 では、表示と成果物の付け先が最後に開いた横道だったので、その横道から読んだ枝を現在地にする
    current = lastOpen.get(current) ?? current
  }

  const sessions: SessionEntry[] = []
  const rawSessions = asList(root.sessions)
  if (!rawSessions) return fail(root, 'sessions がリストではありません')
  for (const raw of rawSessions) {
    if (!isMap(raw) || typeof raw.id !== 'string') return fail(raw, 'sessions の行に id がありません')
    const full = optionalString(raw.full)
    const entry: SessionEntry = { id: raw.id, ...(full !== '' ? { full } : {}), started: optionalString(raw.started) }
    // current の無い行(まだ書いていない)と、空の current(現在地が無い)は別に扱う。指す先が無ければ空として読む
    if (raw.current !== undefined && raw.current !== null) {
      const at = optionalString(raw.current)
      entry.current = at !== '' && markableRow({ steps }, at) ? at : ''
    }
    sessions.push(entry)
  }

  const warnings: string[] = []
  const log: LogEntry[] = []
  const rawLog = asList(root.log)
  if (!rawLog) return fail(root, 'log がリストではありません')
  for (const raw of rawLog) {
    if (!isMap(raw)) return fail(root, 'log の行がマップではありません')
    if (!isOneOf(raw.event, LOG_EVENTS)) return fail(raw, `log の event が決めた値のどれでもありません(${String(raw.event)})`)
    const entry: LogEntry = {
      at: optionalString(raw.at),
      session: optionalString(raw.session),
      event: raw.event,
      target: optionalString(raw.target),
      title: optionalString(raw.title),
      note: optionalString(raw.note),
    }
    if (entry.target !== '' && !ids.has(entry.target)) warnings.push(`${lineOf(raw)}行目: log の対象 ${entry.target} がありません`)
    log.push(entry)
  }

  const flow: Flow = {
    version: 2,
    title: root.title,
    goal: optionalString(root.goal),
    source: optionalString(root.source),
    status: root.status,
    current,
    updated: optionalString(root.updated),
    steps,
    sessions,
    log,
  }
  return { ok: true, flow, warnings }
}

type RowRead = { ok: true; row: Item } | { ok: false; at?: unknown; reason: string }

function readRow(raw: YamlValue, ids: Set<string>): RowRead {
  if (!isMap(raw)) return { ok: false, reason: '工程か項目の行がマップではありません' }
  if (typeof raw.id !== 'string' || raw.id === '') return { ok: false, at: raw, reason: '工程か項目に id がありません' }
  const id = raw.id
  if (ids.has(id)) return { ok: false, at: raw, reason: `id ${id} が重複しています` }
  ids.add(id)
  if (typeof raw.title !== 'string' || raw.title === '') return { ok: false, at: raw, reason: `${id} に title がありません` }
  if (!isOneOf(raw.status, ROW_STATUSES)) return { ok: false, at: raw, reason: `${id} の status が todo・doing・done・skipped のどれでもありません(${String(raw.status)})` }
  const artifacts = readArtifacts(raw.artifacts)
  if (!artifacts.ok) return { ok: false, at: raw, reason: `${id} の ${artifacts.reason}` }
  return {
    ok: true,
    row: {
      id,
      title: raw.title,
      status: raw.status,
      done_when: optionalString(raw.done_when),
      done_note: optionalString(raw.done_note),
      artifacts: artifacts.list,
    },
  }
}

type BranchKeys = Pick<Step, 'from' | 'to' | 'kind'>

/** 枝のキー(from・to・kind)を読む。from の無い行では、to も kind も付けられない */
function readBranchKeys(raw: YamlValue): { ok: true; keys: BranchKeys } | { ok: false; reason: string } {
  if (!isMap(raw)) return { ok: true, keys: {} }
  const broken = ['from', 'to', 'kind'].find(key => raw[key] !== undefined && raw[key] !== null && typeof raw[key] === 'object')
  if (broken) return { ok: false, reason: `${broken} が文字列ではありません` }
  const from = optionalString(raw.from)
  const to = optionalString(raw.to)
  const kind = optionalString(raw.kind)
  if (kind !== '' && !isOneOf(kind, BRANCH_KINDS)) return { ok: false, reason: `kind が決めた値のどれでもありません(${kind})` }
  return { ok: true, keys: { ...(from !== '' ? { from } : {}), ...(to !== '' ? { to } : {}), ...(isOneOf(kind, BRANCH_KINDS) ? { kind } : {}) } }
}

/** version: 1 の行の下の横道を、項目を持たない枝として読む */
function readDetours(raw: YamlValue, from: string, ids: Set<string>): { ok: true; list: Step[] } | { ok: false; at?: unknown; reason: string } {
  const rawDetours = asList(isMap(raw) ? raw.detours : undefined)
  if (!rawDetours) return { ok: false, reason: `${from} の detours がリストではありません` }
  const list: Step[] = []
  for (const rawDetour of rawDetours) {
    if (!isMap(rawDetour)) return { ok: false, reason: `${from} の detours の行がマップではありません` }
    if (rawDetour.status !== 'open' && rawDetour.status !== 'closed') return { ok: false, at: rawDetour, reason: `${String(rawDetour.id)} の status が open・closed のどちらでもありません(${String(rawDetour.status)})` }
    const row = readRow({ ...rawDetour, status: rawDetour.status === 'open' ? 'doing' : 'done' }, ids)
    if (!row.ok) return { ok: false, at: rawDetour, reason: row.reason }
    if (!isOneOf(rawDetour.kind, BRANCH_KINDS)) return { ok: false, at: rawDetour, reason: `${row.row.id} の kind が決めた値のどれでもありません(${String(rawDetour.kind)})` }
    list.push({ ...row.row, done_note: optionalString(rawDetour.result), items: [], from, kind: rawDetour.kind })
  }
  return { ok: true, list }
}

/** 同じ工程の横道を、id の番号(d1、d2)の順に並べる */
function sortDetours(list: Step[]): Step[] {
  const no = (id: string) => Number(/^d(\d+)$/.exec(id)?.[1] ?? 0)
  return list.map((step, order) => ({ step, order })).sort((a, b) => no(a.step.id) - no(b.step.id) || a.order - b.order).map(x => x.step)
}

function readArtifacts(raw: YamlValue | undefined): { ok: true; list: Artifact[] } | { ok: false; reason: string } {
  const list: Artifact[] = []
  const entries = asList(raw)
  if (!entries) return { ok: false, reason: 'artifacts がリストではありません' }
  for (const entry of entries) {
    if (!isMap(entry)) return { ok: false, reason: 'artifacts の行がマップではありません' }
    const path = typeof entry.path === 'string' ? entry.path : undefined
    const url = typeof entry.url === 'string' ? entry.url : undefined
    if ((path === undefined) === (url === undefined)) return { ok: false, reason: 'artifacts の行に path か url のどちらか 1 つがありません' }
    // 手で直したファイルでも、申告と同じ検査をかける(開くときに外のパスや URL を渡さない)
    const checked = checkArtifacts([{ path, url }])
    if (!checked.ok) return { ok: false, reason: checked.reason }
    const artifact: Artifact = path !== undefined ? { path } : { url }
    if (typeof entry.label === 'string' && entry.label !== '') artifact.label = entry.label
    if (entry.auto === true) artifact.auto = true
    list.push(artifact)
  }
  return { ok: true, list }
}

/** フローを、キーの順を決めた yaml にする */
export function writeFlow(flow: Flow): string {
  const artifacts = (list: Artifact[]) =>
    list.length === 0 ? undefined : list.map(a => ({ path: a.path, url: a.url, label: a.label, auto: a.auto ? true : undefined }))
  const row = (r: Item, branch: BranchKeys = {}) => ({
    id: r.id,
    title: r.title,
    status: r.status,
    ...branch,
    done_when: r.done_when === '' ? undefined : r.done_when,
    done_note: r.done_note === '' ? undefined : r.done_note,
    artifacts: artifacts(r.artifacts),
  })
  const value = {
    version: 2,
    title: flow.title,
    goal: flow.goal === '' ? undefined : flow.goal,
    source: flow.source === '' ? undefined : flow.source,
    status: flow.status,
    current: flow.current,
    updated: flow.updated,
    steps: flow.steps.map(step => ({
      ...row(step, { from: step.from, to: step.to, kind: step.kind }),
      items: step.items.length === 0 ? undefined : step.items.map(item => row(item)),
    })),
    sessions: flow.sessions.map(s => ({ id: s.id, full: s.full, started: s.started, current: s.current })),
    log: flow.log.map(entry => ({ ...entry })),
  }
  return stringifyYaml(value as unknown as YamlMap)
}

// ---------------------------------------------------------------- 探す

export type RowRef = { step: Step; item?: Item }

type Steps = Pick<Flow, 'steps'>

/** 枝か(本流の工程は from を持たない) */
export const isBranch = (step: Step): boolean => step.from !== undefined && step.from !== ''

/** 終わっているか(完了か見送り) */
export const isEnded = (row: Pick<Item, 'status'>): boolean => row.status === 'done' || row.status === 'skipped'

/** 本流の工程(steps の順) */
export const mainSteps = (flow: Steps): Step[] => flow.steps.filter(s => !isBranch(s))

/** 枝(steps の順) */
export const branchSteps = (flow: Steps): Step[] => flow.steps.filter(isBranch)

/** 終わっていない枝(steps の順) */
export const openBranches = (flow: Steps): Step[] => flow.steps.filter(s => isBranch(s) && !isEnded(s))

/** その工程か、その項目から分かれた枝(steps の順) */
export function branchesOf(flow: Steps, step: Step): Step[] {
  const ids = new Set([step.id, ...step.items.map(i => i.id)])
  return flow.steps.filter(s => isBranch(s) && ids.has(s.from ?? ''))
}

/** 目標を達成したか(本流の工程がすべて完了か見送り) */
export function isAchieved(flow: Steps): boolean {
  const main = mainSteps(flow)
  return main.length > 0 && main.every(isEnded)
}

/** 工程(枝を含む)か項目を id で探す */
export function findRow(flow: Steps, id: string): RowRef | undefined {
  for (const step of flow.steps) {
    if (step.id === id) return { step }
    const item = step.items.find(i => i.id === id)
    if (item) return { step, item }
  }
  return undefined
}

/** 工程・枝・項目の題。無ければ id */
export function titleOf(flow: Steps, id: string): string {
  const ref = findRow(flow, id)
  return ref ? (ref.item ?? ref.step).title : id
}

/** 現在地にできる行(項目と、項目を持たない工程・枝) */
export function markableRow(flow: Steps, id: string): Item | undefined {
  const ref = findRow(flow, id)
  if (!ref) return undefined
  if (ref.item) return ref.item
  return ref.step.items.length === 0 ? ref.step : undefined
}

/**
 * 行の場所。step は行がある工程か枝、main はその本流の工程(枝なら分かれた元の工程)。
 * branch は、枝の中にいるときの、その枝
 */
export type Place = { row: Item; step: Step; main: Step; branch?: Step }

export function placeOf(flow: Steps, id: string): Place | undefined {
  const row = id === '' ? undefined : markableRow(flow, id)
  const step = row && findRow(flow, id)?.step
  if (!row || !step) return undefined
  if (!isBranch(step)) return { row, step, main: step }
  return { row, step, main: findRow(flow, step.from ?? '')?.step ?? step, branch: step }
}

/** セッションの現在地の id。自分の行に current があればそれ(空を含む)、無ければフローの current */
export function currentOf(flow: Pick<Flow, 'steps' | 'sessions' | 'current'>, session: string): string {
  const id = flow.sessions.find(s => s.id === session)?.current ?? flow.current
  return id !== '' && markableRow(flow, id) ? id : ''
}

/** 行の状態の申告にあたる経路の出来事 */
const DECLARED: ReadonlySet<LogEvent> = new Set<LogEvent>(['start', 'done', 'skip', 'reopen', 'merge'])

/** セッションの最後の申告の日時(自動で拾った成果物は含めない)。無ければ undefined */
export function lastDeclaredAt(flow: Pick<Flow, 'log'>, session: string): string | undefined {
  return flow.log.findLast(e => e.session === session && DECLARED.has(e.event))?.at
}

export function allIds(flow: Steps): Set<string> {
  return new Set(flow.steps.flatMap(step => [step.id, ...step.items.map(i => i.id)]))
}

/** 枝の from・to が、決まりに合わないところ。from は本流の工程か項目、to は完了した枝だけが本流の工程を指す */
export function branchProblem(steps: readonly Step[]): { id: string; reason: string } | undefined {
  const mains = new Set<string>()
  const rows = new Set<string>()
  const all = new Set<string>()
  for (const step of steps) {
    for (const id of [step.id, ...step.items.map(i => i.id)]) {
      all.add(id)
      if (!isBranch(step)) rows.add(id)
    }
    if (!isBranch(step)) mains.add(step.id)
  }
  for (const step of steps) {
    if (!isBranch(step)) {
      if (step.to !== undefined) return { id: step.id, reason: 'to を持てるのは、完了した枝だけです' }
      continue
    }
    const from = step.from ?? ''
    if (from === step.id || step.items.some(i => i.id === from)) return { id: step.id, reason: `from が、その枝自身かその枝の項目(${from})を指しています` }
    if (!all.has(from)) return { id: step.id, reason: `from が指す ${from} がありません` }
    if (!rows.has(from)) return { id: step.id, reason: `from が、枝か枝の項目(${from})を指しています。本流の工程か、その項目の id にします` }
    if (step.to === undefined) continue
    if (step.status !== 'done') return { id: step.id, reason: 'to を持てるのは、完了した枝だけです' }
    if (!mains.has(step.to)) return { id: step.id, reason: `to が、本流の工程ではないもの(${step.to})を指しています` }
  }
  return undefined
}

/** 項目の状態から、項目を持つ本流の工程の状態を決める */
export function stepStatusFromItems(items: readonly Item[]): RowStatus {
  if (items.every(i => i.status === 'skipped')) return 'skipped'
  if (items.every(isEnded)) return 'done'
  if (items.every(i => i.status === 'todo')) return 'todo'
  return 'doing'
}

function settleStep(step: Step): Step {
  if (step.items.length === 0) return step
  if (!isBranch(step)) return { ...step, status: stepStatusFromItems(step.items) }
  // 枝の終わりは枝そのものへの申告で決める。項目がすべて終わっても doing のまま
  if (isEnded(step)) return step
  return { ...step, status: step.items.every(i => i.status === 'todo') ? 'todo' : 'doing' }
}

/** 項目を持つ工程・枝の状態、フローの状態、進行中でなくなった行を指す現在地を決め直す */
export function settle(flow: Flow): Flow {
  const steps = flow.steps.map(settleStep)
  let status: FlowStatus = flow.status
  if (status !== 'closed') status = isAchieved({ steps }) && openBranches({ steps }).length === 0 ? 'done' : 'active'
  const alive = (id: string) => (id !== '' && markableRow({ steps }, id)?.status === 'doing' ? id : '')
  const sessions = flow.sessions.map(s => (s.current === undefined || s.current === alive(s.current) ? s : { ...s, current: '' }))
  return { ...flow, steps, status, current: alive(flow.current), sessions }
}

// ---------------------------------------------------------------- 更新

/**
 * そのセッションの最初の更新のときに、セッションを sessions に加え、経路に残す。
 * 同じセッションの ID がすでにあれば加えない(完全な ID と現在地が無ければ補う)。
 * 現在地は、そのときのフローの current から始める(前のセッションの続きから始められる)。
 */
export function touchSession(flow: Flow, ctx: Context): Flow {
  const known = flow.sessions.find(s => s.id === ctx.session)
  if (known) {
    const full = known.full ?? ctx.full
    if (known.current !== undefined && full === known.full) return flow
    const next: SessionEntry = { id: known.id, ...(full !== undefined ? { full } : {}), started: known.started, current: known.current ?? flow.current }
    return { ...flow, sessions: flow.sessions.map(s => (s === known ? next : s)) }
  }
  return {
    ...flow,
    sessions: [...flow.sessions, { id: ctx.session, ...(ctx.full !== undefined ? { full: ctx.full } : {}), started: ctx.now, current: flow.current }],
    log: [...flow.log, entry(ctx, 'session', '', '', '')],
  }
}

/** 状態を申告したセッションの現在地を決める。フローの current も同じ値にする */
function moveTo(flow: Flow, session: string, current: string): Flow {
  return { ...flow, current, sessions: flow.sessions.map(s => (s.id === session ? { ...s, current } : s)) }
}

/** 枝を終えた後に戻る行。そのセッションが本流の行に最後に start・reopen を申告していて、まだ進行中ならその行 */
function lastMainRow(flow: Flow, session: string): string {
  const last = flow.log.findLast(e => {
    if (e.session !== session || (e.event !== 'start' && e.event !== 'reopen')) return false
    const place = placeOf(flow, e.target)
    return place !== undefined && place.branch === undefined
  })
  return last && markableRow(flow, last.target)?.status === 'doing' ? last.target : ''
}

function entry(ctx: Context, event: LogEvent, target: string, title: string, note: string): LogEntry {
  return { at: ctx.now, session: ctx.session, event, target, title, note }
}

function finish(flow: Flow, ctx: Context, logs: LogEntry[]): Accepted {
  return { ok: true, flow: settle({ ...flow, updated: ctx.now, log: [...flow.log, ...logs] }) }
}

/** フローの中の行を、id で置き換えた新しい工程の並びを返す */
function replaceRow(steps: Step[], id: string, change: (row: Item) => Item): Step[] {
  return steps.map(step => {
    if (step.id === id) return { ...step, ...change(step), items: step.items }
    if (!step.items.some(i => i.id === id)) return step
    return { ...step, items: step.items.map(i => (i.id === id ? change(i) : i)) }
  })
}

export type ArtifactInput = { path?: string; url?: string; label?: string }

export type BranchInput = { title?: string; from?: string; done_when?: string }

export type MarkInput = {
  event: string
  target?: string
  note?: string
  artifacts?: readonly ArtifactInput[]
  /** 枝を done にするときの合流先 */
  to?: string
  /** target の id でまだ無い枝を作ってから、申告を当てる */
  branch?: BranchInput
}

/** 成果物の入力を検査し、フローに書く形にする */
export function checkArtifacts(list: readonly ArtifactInput[] | undefined): { ok: true; list: Artifact[] } | Rejected {
  const out: Artifact[] = []
  for (const raw of list ?? []) {
    const path = raw.path?.trim() || undefined
    const url = raw.url?.trim() || undefined
    if ((path === undefined) === (url === undefined)) return { ok: false, reason: '成果物には path か url のどちらか 1 つを書く' }
    if (path !== undefined) {
      if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return { ok: false, reason: `成果物の path はリポジトリのルートからの相対パスで書く(${path})` }
      if (path.split('/').includes('..')) return { ok: false, reason: `成果物の path に .. は使えない(${path})` }
    }
    if (url !== undefined && !/^https?:\/\//.test(url)) return { ok: false, reason: `成果物の url は http か https で書く(${url})` }
    const artifact: Artifact = path !== undefined ? { path } : { url }
    if (raw.label?.trim()) artifact.label = raw.label.trim()
    out.push(artifact)
  }
  return { ok: true, list: out }
}

function sameArtifact(a: Artifact, b: Artifact): boolean {
  return (a.path !== undefined && a.path === b.path) || (a.url !== undefined && a.url === b.url)
}

/** 成果物を足す。同じ path・url があれば、ラベルを足し、申告のものは auto を外す */
export function mergeArtifacts(base: Artifact[], added: Artifact[]): Artifact[] {
  const out = [...base]
  for (const artifact of added) {
    const index = out.findIndex(a => sameArtifact(a, artifact))
    if (index < 0) {
      out.push(artifact)
      continue
    }
    const prev = out[index]
    const merged: Artifact = { ...prev, ...(artifact.label ? { label: artifact.label } : {}) }
    if (!artifact.auto) delete merged.auto
    out[index] = merged
  }
  return out
}

function describe(flow: Flow, id: string): string {
  const ref = findRow(flow, id)
  const row = ref?.item ?? ref?.step
  return row ? `${id}(${row.title}、${row.status})` : id
}

/** Claude の申告(flow_mark)を当てる */
export function applyMark(flow: Flow, input: MarkInput, ctx: Context): Outcome {
  if (!isOneOf(input.event, MARK_EVENTS)) return { ok: false, reason: `event は ${MARK_EVENTS.join('・')} のどれか` }
  if (flow.status === 'closed') return { ok: false, reason: 'このフローは終了しています(closed)。flow_set で status を active に戻してから申告する' }
  const event = input.event
  const note = input.note?.trim() ?? ''
  const to = input.to?.trim() || undefined
  const artifacts = checkArtifacts(input.artifacts)
  if (!artifacts.ok) return artifacts
  const target = input.target?.trim() ?? ''
  if (target === '') return { ok: false, reason: 'target(行か枝の id)を書く' }

  let base = flow
  if (input.branch) {
    if (event !== 'start' && event !== 'done' && event !== 'skip') return { ok: false, reason: 'branch を使えるのは start・done・skip だけ' }
    const made = addBranch(flow, target, input.branch, ctx)
    if (!made.ok) return made
    base = made.flow
  }

  const ref = findRow(base, target)
  if (!ref) return { ok: false, reason: `行か枝 ${target} がありません。新しい枝なら branch(title・from)を付ける` }
  const branch = !ref.item && isBranch(ref.step) ? ref.step : undefined
  if (to !== undefined && (!branch || event !== 'done')) return { ok: false, reason: 'to(合流先)を付けられるのは、枝を done にするときだけ' }

  if (event === 'artifact_add' || event === 'artifact_remove') return markArtifacts(base, ref, event, note, artifacts.list, ctx)

  const out = branch ? markBranch(base, branch, event, note, artifacts.list, to, ctx) : markRow(base, ref, event, note, artifacts.list, ctx)
  if (!out.ok || (event !== 'done' && event !== 'skip')) return out
  if (isAchieved(out.flow) && !isAchieved(flow)) return { ...out, achieved: true, openBranches: openBranches(out.flow) }
  if (event === 'skip' || branch) return out
  // 終えた行から分かれた枝。工程の最後の項目を終えたときは、その工程のほかの項目から分かれた枝も返す
  const step = findRow(out.flow, target)?.step
  const left = step ? branchesOf(out.flow, step).filter(b => !isEnded(b) && (b.from === target || isEnded(step))) : []
  return left.length > 0 ? { ...out, openBranches: left } : out
}

/** flow_mark の branch:申告の前に、その id の枝を作る */
function addBranch(flow: Flow, id: string, input: BranchInput, ctx: Context): Outcome {
  if (!ID_PATTERN.test(id)) return { ok: false, reason: `id は半角の英小文字・数字・- で書く(${id})` }
  if (findRow(flow, id)) return { ok: false, reason: `${describe(flow, id)} はすでにあります。branch を付けずに申告するか、別の id にする` }
  const title = input.title?.trim() ?? ''
  if (title === '') return { ok: false, reason: 'branch.title(枝の題)を書く' }
  const from = input.from?.trim() ?? ''
  if (from === '') return { ok: false, reason: 'branch.from(分かれた元の、本流の工程か項目の id)を書く。本流の工程は flow_set で追加する' }
  const steps: Step[] = [...flow.steps, { ...newRow(id, title, input.done_when), items: [], from }]
  const wrong = branchProblem(steps)
  if (wrong) return { ok: false, reason: `枝 ${wrong.id} の ${wrong.reason}` }
  return { ok: true, flow: { ...flow, steps, log: [...flow.log, entry(ctx, 'add', id, title, '')] } }
}

function markArtifacts(flow: Flow, ref: RowRef, event: 'artifact_add' | 'artifact_remove', note: string, list: Artifact[], ctx: Context): Outcome {
  if (list.length === 0) return { ok: false, reason: 'artifacts に成果物を 1 つ以上書く' }
  const row = ref.item ?? ref.step
  let next: Artifact[]
  if (event === 'artifact_add') {
    next = mergeArtifacts(row.artifacts, list)
  } else {
    const missing = list.find(a => !row.artifacts.some(c => sameArtifact(c, a)))
    if (missing) return { ok: false, reason: `${row.id} に成果物 ${missing.path ?? missing.url} がありません` }
    next = row.artifacts.filter(c => !list.some(a => sameArtifact(c, a)))
  }
  const steps = replaceRow(flow.steps, row.id, r => ({ ...r, artifacts: next }))
  const what = list.map(a => a.path ?? a.url).join(', ')
  return finish({ ...flow, steps }, ctx, [entry(ctx, event, row.id, row.title, note || what)])
}

type StateEvent = 'start' | 'done' | 'skip' | 'reopen'

/** 行(項目と、項目を持たない本流の工程)の状態の申告 */
function markRow(flow: Flow, ref: RowRef, event: StateEvent, note: string, artifacts: Artifact[], ctx: Context): Outcome {
  const { step } = ref
  if (!ref.item && step.items.length > 0) return { ok: false, reason: `${step.id}(${step.title})は項目を持つ工程なので、状態は項目から決まる。項目の id を示す` }
  const row = ref.item ?? step
  const target = row.id
  if (ref.item && isBranch(step) && isEnded(step)) return { ok: false, reason: `${target} は終わった枝 ${describe(flow, step.id)} の項目。枝を reopen してから申告する` }
  const own = currentOf(flow, ctx.session)
  const isActive = !isEnded(row)

  if (event === 'start') {
    if (!isActive) return { ok: false, reason: `start できるのは todo か doing の行だけ。いまは ${describe(flow, target)}。やり直すときは reopen` }
    const steps = replaceRow(flow.steps, target, r => ({ ...r, status: 'doing', artifacts: mergeArtifacts(r.artifacts, artifacts) }))
    return finish(moveTo({ ...flow, steps }, ctx.session, target), ctx, [entry(ctx, 'start', target, row.title, note)])
  }
  if (event === 'done') {
    if (!isActive) return { ok: false, reason: `done にできるのは todo か doing の行だけ。いまは ${describe(flow, target)}` }
    if (artifacts.length === 0 && note === '') return { ok: false, reason: 'done には、artifacts(成果物)か note(何をしたか)を書く' }
    const steps = replaceRow(flow.steps, target, r => ({ ...r, status: 'done', done_note: note, artifacts: mergeArtifacts(r.artifacts, artifacts) }))
    return finish(moveTo({ ...flow, steps }, ctx.session, own === target ? '' : own), ctx, [entry(ctx, 'done', target, row.title, note)])
  }
  if (event === 'skip') {
    if (!isActive) return { ok: false, reason: `skip できるのは todo か doing の行だけ。いまは ${describe(flow, target)}` }
    if (note === '') return { ok: false, reason: 'skip には note(見送る理由)を書く' }
    const steps = replaceRow(flow.steps, target, r => ({ ...r, status: 'skipped', done_note: note }))
    return finish(moveTo({ ...flow, steps }, ctx.session, own === target ? '' : own), ctx, [entry(ctx, 'skip', target, row.title, note)])
  }
  if (isActive) return { ok: false, reason: `reopen できるのは done か skipped の行だけ。いまは ${describe(flow, target)}` }
  const steps = replaceRow(flow.steps, target, r => ({ ...r, status: 'doing' }))
  return finish(moveTo({ ...flow, steps }, ctx.session, target), ctx, [entry(ctx, 'reopen', target, row.title, note)])
}

/** 枝そのものへの申告。合流(to のある done)・結論だけ残して終わり(done)・見送り(skip)で終える */
function markBranch(flow: Flow, branch: Step, event: StateEvent, note: string, artifacts: Artifact[], to: string | undefined, ctx: Context): Outcome {
  const { id, title } = branch
  const own = currentOf(flow, ctx.session)
  const change = (next: (b: Step) => Step) => flow.steps.map(s => (s.id === id ? next(s) : s))

  if (event === 'start') {
    if (branch.items.length > 0) return { ok: false, reason: `${id}(${title})は項目を持つ枝なので、作業する項目の id に start を申告する` }
    if (isEnded(branch)) return { ok: false, reason: `start できるのは todo か doing の枝だけ。いまは ${describe(flow, id)}。やり直すときは reopen` }
    const steps = change(b => ({ ...b, status: 'doing', artifacts: mergeArtifacts(b.artifacts, artifacts) }))
    return finish(moveTo({ ...flow, steps }, ctx.session, id), ctx, [entry(ctx, 'start', id, title, note)])
  }

  if (event === 'reopen') {
    if (!isEnded(branch)) return { ok: false, reason: `reopen できるのは done か skipped の枝だけ。いまは ${describe(flow, id)}` }
    const steps = change(({ to: _, ...b }) => ({ ...b, status: 'doing' }))
    // 項目を持つ枝では現在地を変えない(作業する項目に start か reopen を申告する)
    return finish(moveTo({ ...flow, steps }, ctx.session, branch.items.length === 0 ? id : own), ctx, [entry(ctx, 'reopen', id, title, note)])
  }

  if (isEnded(branch)) return { ok: false, reason: `${event} にできるのは todo か doing の枝だけ。いまは ${describe(flow, id)}` }
  if (note === '') return { ok: false, reason: event === 'done' ? '枝の done には note(結論)を書く' : 'skip には note(見送る理由)を書く' }
  const into = to === undefined ? undefined : mainSteps(flow).find(s => s.id === to)
  if (to !== undefined && !into) return { ok: false, reason: `to は合流先の本流の工程の id にする(${to} は本流の工程ではない)` }

  const left = branch.items.filter(i => !isEnded(i))
  const steps = change(b => ({
    ...b,
    status: event === 'done' ? 'done' : 'skipped',
    done_note: note,
    ...(into ? { to: into.id } : {}),
    artifacts: event === 'done' ? mergeArtifacts(b.artifacts, artifacts) : b.artifacts,
    items: b.items.map(i => (isEnded(i) ? i : { ...i, status: 'skipped' as const, done_note: LEFTOVER_NOTE })),
  }))
  const logs = left.map(i => entry(ctx, 'skip', i.id, i.title, LEFTOVER_NOTE))
  logs.push(into ? entry(ctx, 'merge', id, title, `「${into.title}」に合流。${note}`) : entry(ctx, event, id, title, note))
  // 終えた枝にいたときと、現在地が空のときだけ、本流で最後に始めた行に戻す
  const isInside = own === '' || own === id || branch.items.some(i => i.id === own)
  const next = { ...flow, steps }
  return finish(moveTo(next, ctx.session, isInside ? lastMainRow(next, ctx.session) : own), ctx, logs)
}

/** from は、空文字が本流、id がその行から分かれる枝。省いたとき(undefined)と空文字は別に扱う */
export type RowInput = { id?: string; title?: string; done_when?: string; after?: string; from?: string }
export type StepInput = RowInput & { items?: readonly RowInput[] }

export type SetInput = {
  name?: string
  title?: string
  goal?: string
  source?: string
  status?: string
  steps?: readonly StepInput[]
  /** 別のフローに分ける元の枝の id */
  split?: string
  note?: string
}

/** 目標は 1 行で持つ */
const oneLine = (text: string | undefined) => (text ?? '').replace(/\s*\n\s*/g, ' ').trim()

/** 新しいフローを作る(flow_set の作るとき) */
export function createFlow(input: SetInput, ctx: Context): Outcome {
  const title = input.title?.trim() ?? ''
  if (title === '') return { ok: false, reason: 'フローを作るときは title を書く' }
  const goal = oneLine(input.goal)
  if (goal === '') return { ok: false, reason: 'フローを作るときは goal(目標。何のための作業かを 1 行)を書く' }
  if (!input.steps || input.steps.length === 0) return { ok: false, reason: 'フローを作るときは steps を 1 つ以上書く' }
  const empty: Flow = {
    version: 2,
    title,
    goal,
    source: input.source?.trim() ?? '',
    status: 'active',
    current: '',
    updated: ctx.now,
    steps: [],
    sessions: [],
    log: [entry(ctx, 'init', '', title, input.note?.trim() ?? '')],
  }
  const applied = applySteps(touchSession(empty, ctx), input.steps, ctx, input.note?.trim() ?? '', false)
  if (!applied.ok) return applied
  return finish(applied.flow, ctx, [])
}

/** 入力の工程・項目のうち、フローにまだ無い id */
export function newIdsIn(flow: Steps, input: SetInput): Set<string> {
  const known = allIds(flow)
  const ids = (input.steps ?? []).flatMap(step => [step.id, ...(step.items ?? []).map(i => i.id)])
  return new Set(ids.filter((id): id is string => id !== undefined && !known.has(id)))
}

/**
 * 工程・項目の追加、題・完了条件・目標の変更、本流と枝の間の移動、フローの状態の変更(flow_set の更新のとき)。
 * added は、申告の時点でフローに無かった id。読み直した内容にあれば、別のセッションが先に追加したものなので受け付けない
 */
export function applySet(flow: Flow, input: SetInput, ctx: Context, added: ReadonlySet<string> = new Set()): Outcome {
  const taken = [...added].filter(id => findRow(flow, id))
  if (taken.length > 0) return { ok: false, reason: `id ${taken.join('、')} は、別のセッションが先に追加しています。内容を確認し、別の作業なら別の id にする` }
  const note = input.note?.trim() ?? ''
  const logs: LogEntry[] = []
  let next = flow
  if (input.title !== undefined && input.title.trim() !== '' && input.title.trim() !== flow.title) {
    next = { ...next, title: input.title.trim() }
    logs.push(entry(ctx, 'edit', '', input.title.trim(), note))
  }
  const goal = oneLine(input.goal)
  if (goal !== '' && goal !== flow.goal) {
    const change = flow.goal === '' ? `目標: ${goal}` : `目標: ${flow.goal} → ${goal}`
    next = { ...next, goal }
    logs.push(entry(ctx, 'edit', '', next.title, withReason(change, note)))
  }
  if (input.source !== undefined && input.source.trim() !== flow.source) next = { ...next, source: input.source.trim() }
  if (input.status !== undefined) {
    if (input.status !== 'closed' && input.status !== 'active') return { ok: false, reason: 'status は closed(やめる)か active(戻す)' }
    if (input.status !== flow.status && !(input.status === 'active' && flow.status === 'done')) {
      next = { ...next, status: input.status }
      logs.push(entry(ctx, 'status', '', input.status, note))
    }
  }
  const withLogs = { ...next, log: [...next.log, ...logs] }
  if (input.steps && input.steps.length > 0) {
    const applied = applySteps(withLogs, input.steps, ctx, note, true)
    if (!applied.ok) return applied
    return finish(applied.flow, ctx, [])
  }
  if (logs.length === 0 && next === flow) return { ok: false, reason: '変更がありません。steps・title・goal・status のどれかを書く' }
  return finish(withLogs, ctx, [])
}

const withReason = (change: string, note: string) => (note === '' ? change : `${change}。${note}`)

/** 工程を追加するときに from が無いときの理由。目標と判断のしかたを添える */
function askFrom(flow: Flow, title: string): string {
  return `工程「${title}」が本流か枝かを from で示す。目標は「${flow.goal || flow.title}」。これをしないまま目標に着けるなら枝(分かれた元の id)、着けないなら本流("")`
}

/** 本流と枝の間の移動。経路のメモは、すべて反映した後の題で書く */
type Move = { id: string; title: string; before: string; from: string }

function applySteps(flow: Flow, inputs: readonly StepInput[], ctx: Context, note: string, isUpdate: boolean): Outcome {
  const ids = allIds(flow)
  const seen = new Set<string>()
  let steps = flow.steps
  const logs: (LogEntry | Move)[] = []
  /** 項目を枝に出した工程 */
  const lost = new Set<string>()

  const checkId = (id: string | undefined): Rejected | undefined => {
    if (!id || !ID_PATTERN.test(id)) return { ok: false, reason: `id は半角の英小文字・数字・- で書く(${id ?? '空'})` }
    if (seen.has(id)) return { ok: false, reason: `入力の中で id ${id} が重複しています` }
    seen.add(id)
    return undefined
  }
  const branchLabel = (from: string) => `枝(「${titleOf({ steps }, from)}」から)`

  for (const input of inputs) {
    const bad = checkId(input.id)
    if (bad) return bad
    const id = input.id as string
    const from = input.from?.trim()
    const existing = steps.find(s => s.id === id)
    const owner = existing ? undefined : steps.find(s => s.items.some(i => i.id === id))
    let step: Step
    /** 並びに入れる位置。undefined なら今の位置のまま */
    let after: string | undefined
    if (existing) {
      const edited = editRow(existing, input)
      if (edited.isChanged) logs.push(entry(ctx, 'edit', id, edited.row.title, note))
      step = edited.row
      // after を使うのは、本流と枝の間を移すときだけ。今と同じ from は移動として扱わない
      if (from !== undefined && from !== (existing.from ?? '')) {
        logs.push({ id, title: step.title, before: isBranch(existing) ? branchLabel(existing.from ?? '') : '本流', from })
        step = from === '' ? toMain(step) : { ...step, from }
        after = input.after?.trim() || undefined
      }
    } else if (owner) {
      const item = owner.items.find(i => i.id === id) as Item
      if (from === undefined) return { ok: false, reason: `${id} は「${owner.title}」の項目。枝にするときは from(分かれた元の id)を付ける。題や完了条件を直すときは、工程 ${owner.id} の items に書く` }
      if (from === '') return { ok: false, reason: `${id} は「${owner.title}」の項目なので、本流の工程には移せない。枝にするときは from に分かれた元の id を書く` }
      if ((input.items ?? []).length > 0) return { ok: false, reason: `${id} は項目なので、枝に移す申告に items は付けられない。移した後に、別の申告で枝の項目を追加する` }
      const edited = editRow(item, input)
      if (edited.isChanged) logs.push(entry(ctx, 'edit', id, edited.row.title, note))
      logs.push({ id, title: edited.row.title, before: `「${owner.title}」の項目`, from })
      step = { ...edited.row, items: [], from }
      steps = steps.map(s => (s === owner ? { ...s, items: s.items.filter(i => i.id !== id) } : s))
      lost.add(owner.id)
      after = input.after?.trim() || owner.id
    } else {
      const title = input.title?.trim() ?? ''
      if (title === '') return { ok: false, reason: `新しい工程 ${id} に title を書く` }
      if (from === undefined && isUpdate) return { ok: false, reason: askFrom(flow, title) }
      step = { ...newRow(id, title, input.done_when), items: [], ...(from ? { from } : {}) }
      ids.add(id)
      if (isUpdate) logs.push(entry(ctx, 'add', id, title, note))
    }

    for (const itemInput of input.items ?? []) {
      const badItem = checkId(itemInput.id)
      if (badItem) return badItem
      const itemId = itemInput.id as string
      if (itemInput.from !== undefined) return { ok: false, reason: `項目 ${itemId} の from は items の中に書けない。項目を枝にするときは、項目の id と from を steps の並びに書く` }
      const existingItem = step.items.find(i => i.id === itemId)
      if (!existingItem && ids.has(itemId)) return { ok: false, reason: `id ${itemId} はほかの工程か項目で使われています` }
      if (existingItem) {
        const edited = editRow(existingItem, itemInput)
        if (edited.isChanged) logs.push(entry(ctx, 'edit', itemId, edited.row.title, note))
        step = { ...step, items: step.items.map(i => (i.id === itemId ? edited.row : i)) }
        continue
      }
      if (isBranch(step) && isEnded(step)) return { ok: false, reason: `枝 ${id}(${step.title})は終わっているので、項目 ${itemId} を追加できない。flow_mark で枝を reopen してから追加する` }
      const title = itemInput.title?.trim() ?? ''
      if (title === '') return { ok: false, reason: `新しい項目 ${itemId} に title を書く` }
      const item = newRow(itemId, title, itemInput.done_when)
      const placed = insertAfter(step.items, item, itemInput.after)
      if (!placed.ok) return { ok: false, reason: `項目 ${itemId} の after: ${placed.reason}(工程 ${step.id} の項目から選ぶ)` }
      step = { ...step, items: placed.list }
      ids.add(itemId)
      if (isUpdate) logs.push(entry(ctx, 'add', itemId, title, note))
    }

    if (existing && after === undefined) {
      steps = steps.map(s => (s.id === id ? step : s))
    } else {
      const placed = insertAfter(
        steps.filter(s => s.id !== id),
        step,
        existing || owner ? after : input.after,
      )
      if (!placed.ok) return { ok: false, reason: `工程 ${id} の after: ${placed.reason}` }
      steps = placed.list
    }
  }

  // 1 回の申告をすべて反映した後の形で検査する
  const emptied = steps.find(s => lost.has(s.id) && s.items.length === 0)
  if (emptied) return { ok: false, reason: `工程 ${emptied.id}(${emptied.title})の項目が無くなるので移せない。工程ごと枝にする` }
  if (!steps.some(s => !isBranch(s))) return { ok: false, reason: `本流の工程が 1 つも無くなる(${inputs.map(i => i.id).join('、')})。目標に必要な工程を本流に残す` }
  const wrong = branchProblem(steps)
  if (wrong) return { ok: false, reason: `工程 ${wrong.id}(${titleOf({ steps }, wrong.id)})の ${wrong.reason}` }

  const written = logs.map(l => ('event' in l ? l : entry(ctx, 'move', l.id, l.title, withReason(`${l.before} → ${l.from === '' ? '本流' : branchLabel(l.from)}`, note))))
  return { ok: true, flow: { ...flow, steps, log: [...flow.log, ...written], updated: ctx.now } }
}

/** 枝を本流の工程にする。項目を持つ工程の状態は、この後で項目から決め直す(枝の終わりの結論は経路だけに残す) */
function toMain({ from: _from, to: _to, kind: _kind, ...step }: Step): Step {
  return step.items.length > 0 ? { ...step, done_note: '' } : step
}

function newRow(id: string, title: string, doneWhen: string | undefined): Item {
  return { id, title, status: 'todo', done_when: doneWhen?.trim() ?? '', done_note: '', artifacts: [] }
}

function editRow<T extends Item>(row: T, input: RowInput): { row: T; isChanged: boolean } {
  let next = row
  const title = input.title?.trim()
  if (title && title !== row.title) next = { ...next, title }
  const doneWhen = input.done_when?.trim()
  if (doneWhen !== undefined && doneWhen !== row.done_when) next = { ...next, done_when: doneWhen }
  return { row: next, isChanged: next !== row }
}

function insertAfter<T extends { id: string }>(list: T[], value: T, after: string | undefined): { ok: true; list: T[] } | Rejected {
  if (after === undefined || after.trim() === '') return { ok: true, list: [...list, value] }
  const index = list.findIndex(x => x.id === after.trim())
  if (index < 0) return { ok: false, reason: `${after} がありません` }
  return { ok: true, list: [...list.slice(0, index + 1), value, ...list.slice(index + 1)] }
}

/** 枝を別のフローに分けた後、元の枝を見送りにする。終わっていない枝だけを受け付ける */
export function splitBranch(flow: Flow, id: string, name: string, ctx: Context): Outcome {
  const step = flow.steps.find(s => s.id === id)
  if (!step || !isBranch(step)) return { ok: false, reason: `split は、別のフローに分ける枝の id にする(${id} は枝ではない)` }
  if (isEnded(step)) return { ok: false, reason: `split にできるのは終わっていない枝だけ。いまは ${describe(flow, id)}` }
  return applyMark(flow, { event: 'skip', target: id, note: `別のフロー ${name} に分けた` }, ctx)
}

// ---------------------------------------------------------------- 自動検出

/** 自動で拾った成果物を付ける行。このセッションの現在地で、進行中の行に限る */
export function autoTarget(flow: Flow, session: string): Item | undefined {
  const row = markableRow(flow, currentOf(flow, session))
  return row?.status === 'doing' ? row : undefined
}

/** 自動で拾った成果物を付ける。現在地が空なら受け付けない */
export function addAutoArtifacts(flow: Flow, found: readonly ArtifactInput[], ctx: Context): Outcome {
  if (flow.status === 'closed') return { ok: false, reason: 'フローは終了しています' }
  const row = autoTarget(flow, ctx.session)
  if (!row) return { ok: false, reason: '現在地が空です' }
  const checked = checkArtifacts(found)
  if (!checked.ok) return checked
  const added = checked.list.map(a => ({ ...a, auto: true })).filter(a => !row.artifacts.some(e => sameArtifact(e, a)))
  if (added.length === 0) return { ok: false, reason: 'すでに付いています' }
  const steps = replaceRow(flow.steps, row.id, r => ({ ...r, artifacts: mergeArtifacts(r.artifacts, added) }))
  const logs = added.map(a => entry(ctx, 'artifact', row.id, row.title, a.path ?? a.url ?? ''))
  return finish({ ...flow, steps }, ctx, logs)
}

/** フローのどこかの行に付いている成果物のパスと URL */
export function artifactTargets(flow: Steps): Set<string> {
  return new Set(flow.steps.flatMap(s => [s, ...s.items]).flatMap(r => r.artifacts.map(a => a.path ?? a.url ?? '')))
}

/** skill の起動を経路に残す */
export function logSkill(flow: Flow, skill: string, ctx: Context): Outcome {
  if (flow.status === 'closed') return { ok: false, reason: 'フローは終了しています' }
  return finish(flow, ctx, [entry(ctx, 'skill', currentOf(flow, ctx.session), skill, '')])
}

// ---------------------------------------------------------------- 小さな道具

function isMap(value: unknown): value is YamlMap {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isOneOf<T extends string>(value: unknown, list: readonly T[]): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value)
}

function optionalString(value: YamlValue | undefined): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/** 省いたキーは空のリストにする。リスト以外の値は undefined(崩れたファイルとして断る) */
function asList(value: YamlValue | undefined): YamlValue[] | undefined {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : undefined
}

/** ミリ秒の時刻を、時間帯つきの ISO 8601 にする(`2026-12-11T09:48:00+09:00`) */
export function isoLocal(ms: number, offsetMinutes = -new Date(ms).getTimezoneOffset()): string {
  const shifted = new Date(ms + offsetMinutes * 60_000)
  const pad = (n: number) => String(n).padStart(2, '0')
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` +
    `T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  )
}

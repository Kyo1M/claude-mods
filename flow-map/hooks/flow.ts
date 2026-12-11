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
  FlowMapDetour,
  FlowMapDetourKind,
  FlowMapDetourStatus,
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
export type DetourKind = FlowMapDetourKind
export type DetourStatus = FlowMapDetourStatus
export type MarkEvent = FlowMapMarkEvent
export type LogEvent = FlowMapLogEvent
export type Artifact = FlowMapArtifact
export type Detour = FlowMapDetour
export type Item = FlowMapItem
export type Step = FlowMapStep
export type SessionEntry = FlowMapSessionEntry
export type LogEntry = FlowMapLogEntry
export type Flow = FlowMapFlow

export const ROW_STATUSES: readonly RowStatus[] = ['todo', 'doing', 'done', 'skipped']
export const FLOW_STATUSES: readonly FlowStatus[] = ['active', 'done', 'closed']
export const DETOUR_KINDS: readonly DetourKind[] = ['data', 'question', 'design', 'review', 'other']
export const DETOUR_STATUSES: readonly DetourStatus[] = ['open', 'closed']
export const MARK_EVENTS: readonly MarkEvent[] = ['start', 'done', 'skip', 'reopen', 'detour_open', 'detour_close', 'artifact_add', 'artifact_remove']
export const LOG_EVENTS: readonly LogEvent[] = [...MARK_EVENTS, 'init', 'add', 'edit', 'status', 'artifact', 'skill', 'session']

/** 更新に使う、いまの日時(時間帯つき)と、セッションの ID の先頭 8 桁。full は完全な ID */
export type Context = { now: string; session: string; full?: string }

export type Accepted = { ok: true; flow: Flow; detourId?: string }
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

  if (root.version !== 1) return fail(root, `version が 1 ではありません(${String(root.version)})`)
  if (typeof root.title !== 'string' || root.title === '') return fail(root, 'title がありません')
  if (!isOneOf(root.status, FLOW_STATUSES)) return fail(root, `status が active・done・closed のどれでもありません(${String(root.status)})`)
  if (!Array.isArray(root.steps)) return fail(root, 'steps がありません')

  const ids = new Set<string>()
  const steps: Step[] = []
  for (const rawStep of root.steps) {
    const step = readRow(rawStep, ids)
    if (!step.ok) return fail(step.at ?? rawStep, step.reason)
    const items: Item[] = []
    const rawItems = isMap(rawStep) ? rawStep.items : undefined
    if (rawItems !== undefined && rawItems !== null && !Array.isArray(rawItems)) return fail(rawStep, `工程 ${step.row.id} の items がリストではありません`)
    for (const rawItem of rawItems ?? []) {
      const item = readRow(rawItem, ids)
      if (!item.ok) return fail(item.at ?? rawItem, item.reason)
      items.push(item.row)
    }
    steps.push({ ...step.row, items })
  }

  const current = optionalString(root.current)
  if (current !== '') {
    const row = findRow({ steps } as Flow, current)
    if (!row) return fail(root, `current が指す ${current} がありません`)
    if (row.step.items.length > 0 && !row.item) return fail(root, `current が項目を持つ工程 ${current} を指しています`)
  }

  const sessions: SessionEntry[] = []
  const rawSessions = asList(root.sessions)
  if (!rawSessions) return fail(root, 'sessions がリストではありません')
  for (const raw of rawSessions) {
    if (!isMap(raw) || typeof raw.id !== 'string') return fail(raw, 'sessions の行に id がありません')
    const full = optionalString(raw.full)
    sessions.push({ id: raw.id, ...(full !== '' ? { full } : {}), started: optionalString(raw.started) })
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
    version: 1,
    title: root.title,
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
  const detours: Detour[] = []
  const rawDetours = asList(raw.detours)
  if (!rawDetours) return { ok: false, at: raw, reason: `${id} の detours がリストではありません` }
  for (const rawDetour of rawDetours) {
    if (!isMap(rawDetour)) return { ok: false, at: raw, reason: `${id} の detours の行がマップではありません` }
    if (typeof rawDetour.id !== 'string' || rawDetour.id === '') return { ok: false, at: rawDetour, reason: '横道に id がありません' }
    if (ids.has(rawDetour.id)) return { ok: false, at: rawDetour, reason: `id ${rawDetour.id} が重複しています` }
    ids.add(rawDetour.id)
    if (typeof rawDetour.title !== 'string' || rawDetour.title === '') return { ok: false, at: rawDetour, reason: `${rawDetour.id} に title がありません` }
    if (!isOneOf(rawDetour.kind, DETOUR_KINDS)) return { ok: false, at: rawDetour, reason: `${rawDetour.id} の kind が決めた値のどれでもありません(${String(rawDetour.kind)})` }
    if (!isOneOf(rawDetour.status, DETOUR_STATUSES)) return { ok: false, at: rawDetour, reason: `${rawDetour.id} の status が open・closed のどちらでもありません(${String(rawDetour.status)})` }
    const detourArtifacts = readArtifacts(rawDetour.artifacts)
    if (!detourArtifacts.ok) return { ok: false, at: rawDetour, reason: `${rawDetour.id} の ${detourArtifacts.reason}` }
    detours.push({
      id: rawDetour.id,
      title: rawDetour.title,
      kind: rawDetour.kind,
      status: rawDetour.status,
      result: optionalString(rawDetour.result),
      artifacts: detourArtifacts.list,
    })
  }
  return {
    ok: true,
    row: {
      id,
      title: raw.title,
      status: raw.status,
      done_when: optionalString(raw.done_when),
      done_note: optionalString(raw.done_note),
      artifacts: artifacts.list,
      detours,
    },
  }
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
  const detours = (list: Detour[]) =>
    list.length === 0
      ? undefined
      : list.map(d => ({ id: d.id, title: d.title, kind: d.kind, status: d.status, result: d.result, artifacts: artifacts(d.artifacts) }))
  const row = (r: Item) => ({
    id: r.id,
    title: r.title,
    status: r.status,
    done_when: r.done_when === '' ? undefined : r.done_when,
    done_note: r.done_note === '' ? undefined : r.done_note,
    artifacts: artifacts(r.artifacts),
    detours: detours(r.detours),
  })
  const value = {
    version: 1,
    title: flow.title,
    source: flow.source === '' ? undefined : flow.source,
    status: flow.status,
    current: flow.current,
    updated: flow.updated,
    steps: flow.steps.map(step => ({ ...row(step), items: step.items.length === 0 ? undefined : step.items.map(row) })),
    sessions: flow.sessions.map(s => ({ id: s.id, full: s.full, started: s.started })),
    log: flow.log.map(entry => ({ ...entry })),
  }
  return stringifyYaml(value as unknown as YamlMap)
}

// ---------------------------------------------------------------- 探す

export type RowRef = { step: Step; item?: Item }
export type DetourRef = { detour: Detour; row: Item; step: Step }

/** 工程か項目を id で探す */
export function findRow(flow: Pick<Flow, 'steps'>, id: string): RowRef | undefined {
  for (const step of flow.steps) {
    if (step.id === id) return { step }
    const item = step.items.find(i => i.id === id)
    if (item) return { step, item }
  }
  return undefined
}

/** 横道を id で探す */
export function findDetour(flow: Pick<Flow, 'steps'>, id: string): DetourRef | undefined {
  for (const step of flow.steps) {
    for (const row of [step, ...step.items]) {
      const detour = row.detours.find(d => d.id === id)
      if (detour) return { detour, row, step }
    }
  }
  return undefined
}

/** 申告の対象にできる行(項目と、項目を持たない工程)。名前は現在地の行に使う */
export function markableRow(flow: Pick<Flow, 'steps'>, id: string): Item | undefined {
  const ref = findRow(flow, id)
  if (!ref) return undefined
  if (ref.item) return ref.item
  return ref.step.items.length === 0 ? ref.step : undefined
}

export function allIds(flow: Pick<Flow, 'steps'>): Set<string> {
  const ids = new Set<string>()
  for (const step of flow.steps) {
    for (const row of [step, ...step.items]) {
      ids.add(row.id)
      for (const detour of row.detours) ids.add(detour.id)
    }
  }
  return ids
}

export function openDetours(row: Item): Detour[] {
  return row.detours.filter(d => d.status === 'open')
}

/** 項目の状態から工程の状態を決める */
export function stepStatusFromItems(items: readonly Item[]): RowStatus {
  if (items.every(i => i.status === 'skipped')) return 'skipped'
  if (items.every(i => i.status === 'done' || i.status === 'skipped')) return 'done'
  if (items.every(i => i.status === 'todo')) return 'todo'
  return 'doing'
}

/** 項目を持つ工程の状態と、フローの状態を決め直す */
export function settle(flow: Flow): Flow {
  const steps = flow.steps.map(step => (step.items.length === 0 ? step : { ...step, status: stepStatusFromItems(step.items) }))
  let status: FlowStatus = flow.status
  if (status !== 'closed') {
    const isAllDone = steps.length > 0 && steps.every(s => s.status === 'done' || s.status === 'skipped')
    const hasOpen = steps.some(s => [s, ...s.items].some(r => openDetours(r).length > 0))
    status = isAllDone && !hasOpen ? 'done' : 'active'
  }
  let current = flow.current
  if (current !== '' && !markableRow({ steps }, current)) current = ''
  return { ...flow, steps, status, current }
}

// ---------------------------------------------------------------- 更新

/**
 * そのセッションの最初の更新のときに、セッションを sessions に加え、経路に残す。
 * 同じセッションの ID がすでにあれば加えない(完全な ID が無ければ補う)。
 */
export function touchSession(flow: Flow, ctx: Context): Flow {
  const known = flow.sessions.find(s => s.id === ctx.session)
  if (known) {
    if (known.full !== undefined || ctx.full === undefined) return flow
    return { ...flow, sessions: flow.sessions.map(s => (s === known ? { id: s.id, full: ctx.full, started: s.started } : s)) }
  }
  return {
    ...flow,
    sessions: [...flow.sessions, { id: ctx.session, ...(ctx.full !== undefined ? { full: ctx.full } : {}), started: ctx.now }],
    log: [...flow.log, entry(ctx, 'session', '', '', '')],
  }
}

function entry(ctx: Context, event: LogEvent, target: string, title: string, note: string): LogEntry {
  return { at: ctx.now, session: ctx.session, event, target, title, note }
}

function finish(flow: Flow, ctx: Context, logs: LogEntry[], detourId?: string): Accepted {
  return { ok: true, flow: settle({ ...flow, updated: ctx.now, log: [...flow.log, ...logs] }), ...(detourId ? { detourId } : {}) }
}

/** フローの中の行を、id で置き換えた新しい工程の並びを返す */
function replaceRow(steps: Step[], id: string, change: (row: Item) => Item): Step[] {
  return steps.map(step => {
    if (step.id === id) return { ...step, ...change(step), items: step.items }
    if (!step.items.some(i => i.id === id)) return step
    return { ...step, items: step.items.map(i => (i.id === id ? change(i) : i)) }
  })
}

function replaceDetour(steps: Step[], id: string, change: (detour: Detour) => Detour): Step[] {
  const inRow = (row: Item): Item => (row.detours.some(d => d.id === id) ? { ...row, detours: row.detours.map(d => (d.id === id ? change(d) : d)) } : row)
  return steps.map(step => ({ ...step, ...inRow(step), items: step.items.map(inRow) }))
}

export type ArtifactInput = { path?: string; url?: string; label?: string }

export type MarkInput = {
  event: string
  target?: string
  note?: string
  artifacts?: readonly ArtifactInput[]
  detour?: { title?: string; kind?: string }
  result?: string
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
  const row = findRow(flow, id)
  const title = row?.item?.title ?? row?.step.title
  return title === undefined ? id : `${id}(${title}、${(row?.item ?? row?.step)?.status})`
}

/** Claude の申告(flow_mark)を当てる */
export function applyMark(flow: Flow, input: MarkInput, ctx: Context): Outcome {
  if (!isOneOf(input.event, MARK_EVENTS)) return { ok: false, reason: `event は ${MARK_EVENTS.join('・')} のどれか` }
  if (flow.status === 'closed') return { ok: false, reason: 'このフローは終了しています(closed)。flow_set で status を active に戻してから申告する' }
  const event = input.event
  const note = input.note?.trim() ?? ''
  const artifacts = checkArtifacts(input.artifacts)
  if (!artifacts.ok) return artifacts

  if (event === 'detour_open') {
    const targetId = input.target?.trim() || flow.current
    if (targetId === '') return { ok: false, reason: '現在地が空なので、横道を開く行を target で示す' }
    const row = markableRow(flow, targetId)
    if (!row) return rowMissing(flow, targetId)
    if (row.status !== 'doing') return { ok: false, reason: `横道を開けるのは doing の行だけ。いまは ${describe(flow, targetId)}` }
    const title = input.detour?.title?.trim() ?? ''
    if (title === '') return { ok: false, reason: 'detour.title(横道の題)を書く' }
    const kind = input.detour?.kind ?? ''
    if (!isOneOf(kind, DETOUR_KINDS)) return { ok: false, reason: `detour.kind は ${DETOUR_KINDS.join('・')} のどれか` }
    const id = nextDetourId(flow)
    const detour: Detour = { id, title, kind, status: 'open', result: '', artifacts: artifacts.list }
    const steps = replaceRow(flow.steps, targetId, r => ({ ...r, detours: [...r.detours, detour] }))
    return finish({ ...flow, steps }, ctx, [entry(ctx, 'detour_open', id, title, note || kind)], id)
  }

  const target = input.target?.trim() ?? ''
  if (target === '') return { ok: false, reason: 'target(行か横道の id)を書く' }

  if (event === 'detour_close') {
    const ref = findDetour(flow, target)
    if (!ref) return { ok: false, reason: `横道 ${target} がありません` }
    if (ref.detour.status !== 'open') return { ok: false, reason: `横道 ${target}(${ref.detour.title})はすでに閉じています` }
    const result = input.result?.trim() ?? ''
    if (result === '') return { ok: false, reason: 'result(横道の結果)を書く' }
    const steps = replaceDetour(flow.steps, target, d => ({ ...d, status: 'closed', result, artifacts: mergeArtifacts(d.artifacts, artifacts.list) }))
    return finish({ ...flow, steps }, ctx, [entry(ctx, 'detour_close', target, ref.detour.title, result)])
  }

  if (event === 'artifact_add' || event === 'artifact_remove') {
    if (artifacts.list.length === 0) return { ok: false, reason: 'artifacts に成果物を 1 つ以上書く' }
    const detourRef = findDetour(flow, target)
    const rowRef = findRow(flow, target)
    if (!detourRef && !rowRef) return { ok: false, reason: `行か横道 ${target} がありません` }
    const title = detourRef?.detour.title ?? rowRef?.item?.title ?? rowRef?.step.title ?? ''
    const current = detourRef?.detour.artifacts ?? rowRef?.item?.artifacts ?? rowRef?.step.artifacts ?? []
    let next: Artifact[]
    if (event === 'artifact_add') {
      next = mergeArtifacts(current, artifacts.list)
    } else {
      const missing = artifacts.list.find(a => !current.some(c => sameArtifact(c, a)))
      if (missing) return { ok: false, reason: `${target} に成果物 ${missing.path ?? missing.url} がありません` }
      next = current.filter(c => !artifacts.list.some(a => sameArtifact(c, a)))
    }
    const steps = detourRef
      ? replaceDetour(flow.steps, target, d => ({ ...d, artifacts: next }))
      : replaceRow(flow.steps, target, r => ({ ...r, artifacts: next }))
    const what = artifacts.list.map(a => a.path ?? a.url).join(', ')
    return finish({ ...flow, steps }, ctx, [entry(ctx, event, target, title, note || what)])
  }

  const row = markableRow(flow, target)
  if (!row) return rowMissing(flow, target)

  if (event === 'start') {
    if (row.status !== 'todo' && row.status !== 'doing') return { ok: false, reason: `start できるのは todo か doing の行だけ。いまは ${describe(flow, target)}。やり直すときは reopen` }
    const steps = replaceRow(flow.steps, target, r => ({ ...r, status: 'doing', artifacts: mergeArtifacts(r.artifacts, artifacts.list) }))
    return finish({ ...flow, steps, current: target }, ctx, [entry(ctx, 'start', target, row.title, note)])
  }

  if (event === 'done') {
    if (row.status !== 'todo' && row.status !== 'doing') return { ok: false, reason: `done にできるのは todo か doing の行だけ。いまは ${describe(flow, target)}` }
    const open = openDetours(row)
    if (open.length > 0) {
      const list = open.map(d => `${d.id}(${d.title})`).join('、')
      return { ok: false, reason: `開いている横道があります: ${list}。detour_close で閉じてから done にする` }
    }
    if (artifacts.list.length === 0 && note === '') return { ok: false, reason: 'done には、artifacts(成果物)か note(何をしたか)を書く' }
    const steps = replaceRow(flow.steps, target, r => ({ ...r, status: 'done', done_note: note, artifacts: mergeArtifacts(r.artifacts, artifacts.list) }))
    const current = flow.current === target ? '' : flow.current
    return finish({ ...flow, steps, current }, ctx, [entry(ctx, 'done', target, row.title, note)])
  }

  if (event === 'skip') {
    if (row.status !== 'todo' && row.status !== 'doing') return { ok: false, reason: `skip できるのは todo か doing の行だけ。いまは ${describe(flow, target)}` }
    if (note === '') return { ok: false, reason: 'skip には note(見送る理由)を書く' }
    const steps = replaceRow(flow.steps, target, r => ({ ...r, status: 'skipped', done_note: note }))
    const current = flow.current === target ? '' : flow.current
    return finish({ ...flow, steps, current }, ctx, [entry(ctx, 'skip', target, row.title, note)])
  }

  // reopen
  if (row.status !== 'done' && row.status !== 'skipped') return { ok: false, reason: `reopen できるのは done か skipped の行だけ。いまは ${describe(flow, target)}` }
  const steps = replaceRow(flow.steps, target, r => ({ ...r, status: 'doing' }))
  return finish({ ...flow, steps, current: target }, ctx, [entry(ctx, 'reopen', target, row.title, note)])
}

function rowMissing(flow: Flow, id: string): Rejected {
  const ref = findRow(flow, id)
  if (ref && !ref.item && ref.step.items.length > 0) {
    return { ok: false, reason: `${id}(${ref.step.title})は項目を持つ工程なので、状態は項目から決まる。項目の id を示す` }
  }
  return { ok: false, reason: `行 ${id} がありません` }
}

function nextDetourId(flow: Flow): string {
  let max = 0
  for (const id of allIds(flow)) {
    const match = /^d([0-9]+)$/.exec(id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `d${max + 1}`
}

export type RowInput = { id?: string; title?: string; done_when?: string; after?: string }
export type StepInput = RowInput & { items?: readonly RowInput[] }

export type SetInput = {
  name?: string
  title?: string
  source?: string
  status?: string
  steps?: readonly StepInput[]
  note?: string
}

/** 新しいフローを作る(flow_set の作るとき) */
export function createFlow(input: SetInput, ctx: Context): Outcome {
  const title = input.title?.trim() ?? ''
  if (title === '') return { ok: false, reason: 'フローを作るときは title を書く' }
  if (!input.steps || input.steps.length === 0) return { ok: false, reason: 'フローを作るときは steps を 1 つ以上書く' }
  const empty: Flow = {
    version: 1,
    title,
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

/** 工程・項目の追加と、題・完了条件の変更、フローの状態の変更(flow_set の更新のとき) */
export function applySet(flow: Flow, input: SetInput, ctx: Context): Outcome {
  const note = input.note?.trim() ?? ''
  const logs: LogEntry[] = []
  let next = flow
  if (input.title !== undefined && input.title.trim() !== '' && input.title.trim() !== flow.title) {
    next = { ...next, title: input.title.trim() }
    logs.push(entry(ctx, 'edit', '', input.title.trim(), note))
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
  if (logs.length === 0 && next === flow) return { ok: false, reason: '変更がありません。steps・title・status のどれかを書く' }
  return finish(withLogs, ctx, [])
}

function applySteps(flow: Flow, inputs: readonly StepInput[], ctx: Context, note: string, isUpdate: boolean): Outcome {
  const ids = allIds(flow)
  const seen = new Set<string>()
  let steps = flow.steps
  const logs: LogEntry[] = []

  const checkId = (id: string | undefined): Rejected | undefined => {
    if (!id || !ID_PATTERN.test(id)) return { ok: false, reason: `id は半角の英小文字・数字・- で書く(${id ?? '空'})` }
    if (seen.has(id)) return { ok: false, reason: `入力の中で id ${id} が重複しています` }
    seen.add(id)
    return undefined
  }

  for (const input of inputs) {
    const bad = checkId(input.id)
    if (bad) return bad
    const id = input.id as string
    const existing = steps.find(s => s.id === id)
    if (!existing && ids.has(id)) return { ok: false, reason: `id ${id} は工程ではない行か横道で使われています` }
    let step: Step
    if (existing) {
      const edited = editRow(existing, input)
      if (edited.isChanged) logs.push(entry(ctx, 'edit', id, edited.row.title, note))
      step = { ...existing, ...edited.row, items: existing.items }
    } else {
      const title = input.title?.trim() ?? ''
      if (title === '') return { ok: false, reason: `新しい工程 ${id} に title を書く` }
      step = { ...newRow(id, title, input.done_when), items: [] }
      ids.add(id)
      if (isUpdate) logs.push(entry(ctx, 'add', id, title, note))
    }

    for (const itemInput of input.items ?? []) {
      const badItem = checkId(itemInput.id)
      if (badItem) return badItem
      const itemId = itemInput.id as string
      const existingItem = step.items.find(i => i.id === itemId)
      if (!existingItem && ids.has(itemId)) return { ok: false, reason: `id ${itemId} はほかの工程か横道で使われています` }
      if (existingItem) {
        const edited = editRow(existingItem, itemInput)
        if (edited.isChanged) logs.push(entry(ctx, 'edit', itemId, edited.row.title, note))
        step = { ...step, items: step.items.map(i => (i.id === itemId ? edited.row : i)) }
        continue
      }
      const title = itemInput.title?.trim() ?? ''
      if (title === '') return { ok: false, reason: `新しい項目 ${itemId} に title を書く` }
      const item = newRow(itemId, title, itemInput.done_when)
      const placed = insertAfter(step.items, item, itemInput.after)
      if (!placed.ok) return { ok: false, reason: `項目 ${itemId} の after: ${placed.reason}(工程 ${step.id} の項目から選ぶ)` }
      step = { ...step, items: placed.list }
      ids.add(itemId)
      if (isUpdate) logs.push(entry(ctx, 'add', itemId, title, note))
    }

    if (existing) {
      steps = steps.map(s => (s.id === id ? step : s))
    } else {
      const placed = insertAfter(steps, step, input.after)
      if (!placed.ok) return { ok: false, reason: `工程 ${id} の after: ${placed.reason}` }
      steps = placed.list
    }
  }
  return { ok: true, flow: { ...flow, steps, log: [...flow.log, ...logs], updated: ctx.now } }
}

function newRow(id: string, title: string, doneWhen: string | undefined): Item {
  return { id, title, status: 'todo', done_when: doneWhen?.trim() ?? '', done_note: '', artifacts: [], detours: [] }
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

// ---------------------------------------------------------------- 自動検出

export type AutoTarget = { rowId: string; detourId?: string }

/** 自動で拾った成果物を付ける先。現在地の行、開いている横道があれば最後に開いた横道 */
export function autoTarget(flow: Flow): AutoTarget | undefined {
  if (flow.current === '') return undefined
  const row = markableRow(flow, flow.current)
  if (!row) return undefined
  const open = openDetours(row)
  const last = open[open.length - 1]
  return last ? { rowId: row.id, detourId: last.id } : { rowId: row.id }
}

/** 自動で拾った成果物を付ける。現在地が空なら受け付けない */
export function addAutoArtifacts(flow: Flow, found: readonly ArtifactInput[], ctx: Context): Outcome {
  if (flow.status === 'closed') return { ok: false, reason: 'フローは終了しています' }
  const target = autoTarget(flow)
  if (!target) return { ok: false, reason: '現在地が空です' }
  const checked = checkArtifacts(found)
  if (!checked.ok) return checked
  const list = checked.list.map(a => ({ ...a, auto: true }))
  const where = target.detourId ?? target.rowId
  const existing = target.detourId ? findDetour(flow, target.detourId)?.detour.artifacts : markableRow(flow, target.rowId)?.artifacts
  const added = list.filter(a => !(existing ?? []).some(e => sameArtifact(e, a)))
  if (added.length === 0) return { ok: false, reason: 'すでに付いています' }
  const steps = target.detourId
    ? replaceDetour(flow.steps, target.detourId, d => ({ ...d, artifacts: mergeArtifacts(d.artifacts, added) }))
    : replaceRow(flow.steps, target.rowId, r => ({ ...r, artifacts: mergeArtifacts(r.artifacts, added) }))
  const title = target.detourId ? (findDetour(flow, target.detourId)?.detour.title ?? '') : (markableRow(flow, target.rowId)?.title ?? '')
  const logs = added.map(a => entry(ctx, 'artifact', where, title, a.path ?? a.url ?? ''))
  return finish({ ...flow, steps }, ctx, logs)
}

/** skill の起動を経路に残す */
export function logSkill(flow: Flow, skill: string, ctx: Context): Outcome {
  if (flow.status === 'closed') return { ok: false, reason: 'フローは終了しています' }
  return finish(flow, ctx, [entry(ctx, 'skill', flow.current, skill, '')])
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

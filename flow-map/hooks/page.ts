/**
 * ブラウザの全体図。枠の HTML(flow.html)と、中身のファイル(flow.data.js)の文を組み立てる。
 *
 * mod が中身のファイルを書き直し、ページが 2 秒おきに読み直す。見出し・図・経路の HTML は mod の側で組み立て、
 * ページの側のスクリプトは、読み直し・差し替え・絞り込み・コピー・倍率・セッションごとの現在地の表示だけを受け持つ。
 *
 * `$` を使わない関数だけにし、単体でテストする。
 */

import { branchSteps, checkArtifacts, findRow, isAchieved, isBranch, isEnded, mainSteps, placeOf } from './flow'
import type { Artifact, Flow, Item, LogEvent, Place, RowStatus, Step } from './flow'
import { COLOR } from './palette'
import { branchEnding, branchMark, EVENT_LABEL, goalText, itemCount, KIND_LABEL, MARK, PLACE_TTL_MS, placeText, sessionPlaces, shortTime, stepCount } from './summary'

/** 枠の版。枠の HTML(スタイル・スクリプト・中身の形)を変えるたびに 1 つ上げる */
export const FRAME_VERSION = 2

/** 作業中の記録を捨てるまでの時間 */
export const WORKING_TTL_MS = 12 * 60 * 60 * 1000

/** 「進めた」とみなす経路の出来事。セッションの印と、見出しのセッションでの絞り込みに使う */
export const PROGRESS_EVENTS: ReadonlySet<LogEvent> = new Set<LogEvent>(['start', 'done', 'skip', 'reopen', 'merge', 'detour_open', 'detour_close'])

const FLOW_STATUS_LABEL: Record<Flow['status'], string> = { active: '進行中', done: '完了', closed: '終了' }

// ---------------------------------------------------------------- 置き場

/** FNV-1a(32 ビット)の 16 進 8 桁。文字列は UTF-8 のバイトで数える */
export function fnv1a(text: string): string {
  let hash = 0x811c9dc5
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** フォルダ名に使えない文字(パスの区切り、制御文字、空白など)を `_` にする。日本語は残す */
const safeName = (text: string) => text.replace(/[\/\\:*?"<>|\s\u0000-\u001f]/g, '_').replace(/^\.+/, '_') || '_'

/**
 * ページのフォルダ。`<base>/<作業ツリーのフォルダ名>-<フローの名前>-<8 桁>`。
 * 8 桁は、ルートの絶対パスとルートから見たフローのファイルのパスをつないだ文字列から作る
 * (同じ名前のフォルダ、worktree、置き場の異なる同じ名前のフローを分ける)
 */
export function pageDir(base: string, root: string, file: string): string {
  const folder = root.replace(/\/+$/, '').split('/').pop() ?? ''
  const name = (file.split('/').pop() ?? file).replace(/\.flow\.yaml$/, '')
  return `${base}/${safeName(folder)}-${safeName(name)}-${fnv1a(`${root}\n${file}`)}`
}

/** 置き場の基準。ホームの下 */
export const homeBase = (home: string) => `${home.replace(/\/+$/, '')}/.claude/flow-map/pages`

// ---------------------------------------------------------------- 中身のファイル

/** 作業中の記録。session はセッションの先頭 8 桁、since はターンを始めた時刻(ミリ秒) */
export type Working = { session: string; since: number }

/** セッションの印の対応。キーはセッションの先頭 8 桁 */
export type SessionMark = {
  label: string
  full: string
  started: string
  /** 自分の現在地がまだ記録されていない(フローの current を使う) */
  follows?: boolean
}

/** セッションの現在地。row は行の id、at は最後の申告の時刻(ミリ秒)、html は現在地の行に並べる文 */
export type PagePlace = { session: string; row: string; at: number; html: string }

/** フローの current。自分の現在地がまだ無いセッションが作業しているときに使う */
export type PageCurrent = { row: string; html: string }

export type PageData = {
  frame: number
  written: string
  title: string
  header: string
  graph: string
  log: string
  sessions: Record<string, SessionMark>
  places: PagePlace[]
  current: PageCurrent | null
  working: Working[]
}

/** フローから組み立てる部分 */
export type PageBody = Omit<PageData, 'frame' | 'written' | 'working'>

const PREFIX = 'window.__FLOW_PAGE__ = '

/** 中身のファイルの文。右辺は JSON にし、mod が読み戻せるようにする */
export function dataText(data: PageData): string {
  // </script> などで、ページの外の文脈に出ないよう `<` を符号にする
  return `${PREFIX}${JSON.stringify(data).replace(/</g, '\\u003c')};\n`
}

/** 中身のファイルの枠の版だけを読む(この mod が読めない形の中身でも、版の値は読む) */
export function peekFrame(text: string): number | undefined {
  const match = /^window\.__FLOW_PAGE__ = \{"frame":(\d+)/.exec(text.trim())
  return match ? Number(match[1]) : undefined
}

/** 中身のファイルを読み戻す。欠けた文や形の異なるものは undefined */
export function parseData(text: string): PageData | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith(PREFIX) || !trimmed.endsWith(';')) return undefined
  try {
    const data = JSON.parse(trimmed.slice(PREFIX.length, -1)) as Partial<PageData>
    if (typeof data.frame !== 'number' || !Array.isArray(data.working)) return undefined
    const working = data.working.filter((w): w is Working => !!w && typeof w.session === 'string' && typeof w.since === 'number')
    return {
      frame: data.frame,
      written: String(data.written ?? ''),
      title: String(data.title ?? ''),
      header: String(data.header ?? ''),
      graph: String(data.graph ?? ''),
      log: String(data.log ?? ''),
      sessions: data.sessions && typeof data.sessions === 'object' ? (data.sessions as Record<string, SessionMark>) : {},
      places: Array.isArray(data.places) ? data.places : [],
      current: data.current ?? null,
      working,
    }
  } catch {
    return undefined
  }
}

/**
 * 作業中の記録を入れ替える。ほかのセッションの記録は残し、このセッションの分だけを入れ替える。
 * 12 時間を過ぎた記録は捨てる
 */
export function withWorking(list: readonly Working[], session: string, since: number | null, now: number): Working[] {
  const kept = list.filter(w => w.session !== session && now - w.since < WORKING_TTL_MS)
  return since === null ? kept : [...kept, { session, since }]
}

/** 書いた日時を除いて、中身が同じか */
export function sameData(a: PageData, b: PageData): boolean {
  return JSON.stringify({ ...a, written: '' }) === JSON.stringify({ ...b, written: '' })
}

// ---------------------------------------------------------------- HTML の組み立て

/** HTML の特別な文字を置き換える */
export function esc(text: string): string {
  return text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c)
}

/** パスを `file://` の URL にする。`/` で区切った部分ごとに置き換える(`#`・`?`・`%`・空白が別の場所を指さないように) */
export function fileUrl(path: string): string {
  return `file://${path.split('/').map(encodeURIComponent).join('/')}`
}

/** セッションの印の対応。番号は sessions の順番 */
export function pageSessionMarks(flow: Flow): Record<string, SessionMark> {
  const out: Record<string, SessionMark> = {}
  flow.sessions.forEach((s, i) => {
    out[s.id] = { label: `S${i + 1}`, full: s.full ?? s.id, started: s.started, ...(s.current === undefined ? { follows: true } : {}) }
  })
  return out
}

/** その行を進めたセッション(経路の順に重複なく) */
export function progressedBy(flow: Flow, id: string): string[] {
  const out: string[] = []
  for (const entry of flow.log) if (entry.target === id && PROGRESS_EVENTS.has(entry.event) && !out.includes(entry.session)) out.push(entry.session)
  return out
}

function badge(marks: Record<string, SessionMark>, session: string): string {
  const mark = marks[session]
  const label = mark ? mark.label : session
  const full = mark ? mark.full : session
  const hint = mark ? `セッション${mark.label.slice(1)}(${shortTime(mark.started)}〜) 押すと ID ${full} をコピー` : `押すと ID ${full} をコピー`
  return `<span class="sb" data-copy="${esc(full)}" title="${esc(hint)}">${esc(label)}</span>`
}

function badges(flow: Flow, marks: Record<string, SessionMark>, id: string): string {
  return progressedBy(flow, id)
    .map(s => badge(marks, s))
    .join('')
}

function artifactLinks(root: string, list: readonly Artifact[]): string {
  // 読んだフローは検査を通っているが、この関数だけで使われても http・https 以外をリンクにしない
  const links = list.flatMap(artifact => {
    const checked = checkArtifacts([{ path: artifact.path, url: artifact.url }])
    if (!checked.ok) return []
    const href = artifact.url ?? fileUrl(`${root.replace(/\/+$/, '')}/${artifact.path ?? ''}`)
    const label = artifact.label ?? (artifact.path ? artifact.path.slice(artifact.path.lastIndexOf('/') + 1) : (artifact.url ?? ''))
    return [`<a class="${artifact.auto ? 'auto' : ''}" href="${esc(href)}" target="_blank" title="${esc(artifact.path ?? artifact.url ?? '')}">${esc(label)}</a>`]
  })
  return links.length > 0 ? `<div class="arts">${links.join('')}</div>` : ''
}

function rowNote(row: Item): string {
  if (row.status === 'done' || row.status === 'skipped') return row.done_note ? esc(row.done_note) : ''
  return row.done_when ? `条件: ${esc(row.done_when)}` : ''
}

/** 題の文字。現在地の光は、ページのスクリプトがここに付ける */
const titleHtml = (text: string) => `<span class="gl">${esc(text)}</span>`

type Ctx = { flow: Flow; root: string; marks: Record<string, SessionMark>; away: ReadonlySet<string> }

const div = (cls: string, content: string) => (content === '' ? '' : `<div class="${cls}">${content}</div>`)

function itemRow(ctx: Ctx, item: Item): string {
  const by = progressedBy(ctx.flow, item.id).join(' ')
  return [
    `<li class="s-${item.status}" data-row="${esc(item.id)}" data-by="${esc(by)}"><span class="mark">${MARK[item.status]}</span><div class="grow">`,
    `<div class="t"><span class="tt">${titleHtml(item.title)}${ctx.away.has(item.id) ? ' ↳' : ''}</span>${badges(ctx.flow, ctx.marks, item.id)}</div>`,
    div('sub', rowNote(item)),
    artifactLinks(ctx.root, item.artifacts),
    '</div></li>',
  ].join('')
}

/**
 * 工程か枝の箱。項目を持たない箱は行なので data-row・data-by を、項目を持つ箱は自分への申告を data-stepby に持つ。
 * 現在地の印・光・枠の外側は、時刻と作業中の記録で変わるので書き込まない
 */
function boxHtml(ctx: Ctx, step: Step, cls: string, style: string, mark: string, parts: string[]): string {
  const isRow = step.items.length === 0
  const count = itemCount(step)
  const by = esc(progressedBy(ctx.flow, step.id).join(' '))
  const ids = esc([step.id, ...step.items.map(i => i.id)].join(' '))
  return [
    `<div class="box ${cls} s-${step.status}"${style ? ` style="${style}"` : ''} data-id="${esc(step.id)}" data-ids="${ids}" ${isRow ? `data-row="${esc(step.id)}" data-by="${by}"` : `data-stepby="${by}"`}>`,
    `<div class="head"><span class="mark">${mark}</span><span class="title">${titleHtml(step.title)}</span><span class="count">${count.total > 0 ? `${count.done}/${count.total}` : ''}</span>${isRow || isBranch(step) ? badges(ctx.flow, ctx.marks, step.id) : ''}</div>`,
    ...parts,
    '</div>',
  ].join('')
}

const itemList = (ctx: Ctx, step: Step) => (step.items.length === 0 ? '' : `<ul class="items">${step.items.map(item => itemRow(ctx, item)).join('')}</ul>`)

function stepBox(ctx: Ctx, step: Step): string {
  const body = step.items.length > 0 ? itemList(ctx, step) : div('sub', rowNote(step))
  return boxHtml(ctx, step, 'step', '', MARK[step.status], [div('body', body + artifactLinks(ctx.root, step.artifacts))])
}

function branchBox(ctx: Ctx, branch: Step, style: string): string {
  const ended = isEnded(branch)
  const from = findRow(ctx.flow, branch.from ?? '')?.item
  const origin = [...(from ? [`「${esc(from.title)}」から`] : []), ...(branch.kind ? [`種類: ${esc(KIND_LABEL[branch.kind])}`] : [])].join(' · ')
  const ending = esc(branchEnding(ctx.flow, branch))
  const lines = [
    ...(ended ? [branch.to !== undefined ? `<b>${ending}</b>` : ending, ...(branch.done_note ? [esc(branch.done_note)] : [])] : branch.items.length === 0 && branch.done_when ? [rowNote(branch)] : []),
    ...(origin ? [origin] : []),
  ]
  return boxHtml(ctx, branch, `branch${ended ? ' ended' : ''}`, style, branchMark(branch), [div('body', itemList(ctx, branch)), div('end', lines.join('<br>') + artifactLinks(ctx.root, branch.artifacts))])
}

// ---------------------------------------------------------------- 枝の段と線

/** 枝の置き場。column・last は横の範囲(本流の工程の番号。last は合流先の左の列)、lane は上からの段 */
export type Lane = { branch: Step; column: number; last: number; lane: number; merges: boolean }

/** 枝を段に割り当てる。steps の順に、横の範囲がほかの枝と重ならない最初の段に置く */
export function branchLanes(flow: Flow): Lane[] {
  const main = mainSteps(flow)
  const out: Lane[] = []
  for (const branch of branchSteps(flow)) {
    const column = main.findIndex(s => s.id === branch.from || s.items.some(i => i.id === branch.from))
    const target = branch.to === undefined ? -1 : main.findIndex(s => s.id === branch.to)
    const merges = target > column
    const last = merges ? target - 1 : column
    let lane = 0
    while (out.some(o => o.lane === lane && o.column <= last && column <= o.last)) lane += 1
    out.push({ branch, column, last, lane, merges })
  }
  return out
}

/** 分かれる線の種類。進行中の枝があれば琥珀色、未着手の枝があれば薄い灰の実線、終わった枝だけなら点線 */
function lineClass(branches: readonly Step[]): string {
  if (branches.some(b => b.status === 'doing')) return ' doing'
  return branches.some(b => !isEnded(b)) ? '' : ' ended'
}

/**
 * 図。工程の列(奇数)と、箱と箱の間(偶数)の格子に置く。1 行目が本流、2 行目からが枝の段。
 * 分かれる線は工程の箱の下から各段へ、合流の線は枝の右から合流先の手前の間を通って本流の線へつなぐ
 */
function graphHtml(ctx: Ctx): string {
  const { flow } = ctx
  const main = mainSteps(flow)
  const lanes = branchLanes(flow)
  const at = (column: number, row: number) => `grid-column:${column};grid-row:${row}`
  const cell = (column: number, row: number, cls: string, content = '') => `<div style="${at(column, row)}" class="${cls}">${content}</div>`
  const col = (index: number) => index * 2 + 1
  const row = (lane: number) => lane + 2
  const out: string[] = []

  main.forEach((step, index) => {
    const own = lanes.filter(l => l.column === index)
    const passed = isEnded(step) ? ' passed' : ''
    const up = lanes.some(l => l.merges && l.last === index) ? '<div class="up"></div>' : ''
    out.push(cell(col(index), 1, 'cell', stepBox(ctx, step) + (own.length > 0 ? `<div class="drop${lineClass(own.map(l => l.branch))}"></div>` : '')))
    out.push(cell(col(index) + 1, 1, 'gap', `<div class="main${passed}"></div>${up}`))
    // 下の段に枝が残っている間、縦の線を続ける
    const bottom = Math.max(-1, ...own.map(l => l.lane))
    for (let lane = 0; lane < bottom; lane += 1) out.push(cell(col(index), row(lane), `rail${lineClass(own.filter(l => l.lane > lane).map(l => l.branch))}`))
  })

  const { done, total } = stepCount(flow)
  const achieved = isAchieved(flow)
  out.push(cell(col(main.length), 1, 'cell', `<div class="goal${achieved ? ' achieved' : ''}"><small>${achieved ? '✓' : '◎'} 目標</small><b>${esc(goalText(flow))}</b><small>本流 ${done}/${total}</small></div>`))

  for (const { branch, column, last, lane, merges } of lanes) {
    out.push(cell(col(column), row(lane), `elbow${lineClass([branch])}`))
    out.push(branchBox(ctx, branch, at(col(column), row(lane))))
    if (!merges) continue
    for (let c = col(column) + 1; c < col(last) + 1; c += 1) out.push(cell(c, row(lane), 'run'))
    out.push(cell(col(last) + 1, row(lane), 'turn'))
    for (let above = 0; above < lane; above += 1) out.push(cell(col(last) + 1, row(above), 'thru'))
  }
  const columns = [...main.flatMap(() => ['250px', '44px']), '250px'].join(' ')
  return `<div id="track" style="grid-template-columns:${columns}">${out.join('')}</div>`
}

function headerHtml(flow: Flow, file: string, marks: Record<string, SessionMark>): string {
  const sessions = flow.sessions
    .map(s => {
      const mark = marks[s.id]
      if (!mark) return ''
      return `<span class="sess" data-sess="${esc(s.id)}" title="${esc(`${mark.full} 押すと、このセッションが進めた行に絞る`)}"><b>セッション${mark.label.slice(1)}(${mark.label})</b> ${esc(shortTime(s.started))}〜</span>`
    })
    .join('')
  return [
    `<h1>${esc(flow.title)}</h1>`,
    `<span class="chip ${esc(flow.status)}">${esc(FLOW_STATUS_LABEL[flow.status])}</span>`,
    `<span class="meta">${sessions}</span>`,
    `<span class="meta">最後の更新 ${esc(shortTime(flow.updated))}</span>`,
    `<span class="meta">${esc(file)}</span>`,
  ].join('')
}

const placeHtml = (place: Place): string => (place.branch ? `<span class="away">${esc(placeText(place))}</span>` : `<b>${esc(placeText(place))}</b>`)

function logHtml(flow: Flow, marks: Record<string, SessionMark>): string {
  const rows = [...flow.log].reverse().map(entry =>
    [
      `<tr class="ev-${esc(entry.event)}" data-target="${esc(entry.target)}" data-session="${esc(entry.session)}">`,
      `<td class="at">${esc(shortTime(entry.at))}</td>`,
      `<td class="ss">${entry.session ? badge(marks, entry.session) : ''}</td>`,
      `<td class="ev">${esc(EVENT_LABEL[entry.event] ?? entry.event)}</td>`,
      `<td>${esc(entry.title)}</td>`,
      `<td class="note">${esc(entry.note)}</td>`,
      '</tr>',
    ].join(''),
  )
  return `<table>${rows.join('')}</table>`
}

/** 見出し・図・経路の HTML と、セッションの印の対応・セッションごとの現在地 */
export function pageBody(flow: Flow, root: string, file: string): PageBody {
  const marks = pageSessionMarks(flow)
  const away = new Set(branchSteps(flow).filter(b => !isEnded(b)).map(b => b.from ?? ''))
  const here = placeOf(flow, flow.current)
  return {
    title: flow.title,
    header: headerHtml(flow, file, marks),
    graph: graphHtml({ flow, root, marks, away }),
    log: logHtml(flow, marks),
    sessions: marks,
    places: sessionPlaces(flow).map(p => ({ session: p.session, row: p.place.row.id, at: p.at, html: placeHtml(p.place) })),
    current: here ? { row: here.row.id, html: placeHtml(here) } : null,
  }
}

export type VisiblePlace = { session: string; label: string; row: string; html: string; working: boolean }

/**
 * ページに出す現在地を選ぶ。時刻で変わるので、ブラウザの時計で判定する。
 * - 最後の申告から placeTtl 以内のセッションと、作業中のセッション(作業中を先に並べる)
 * - 自分の現在地がまだ無い作業中のセッションは、フローの current を使う
 *
 * 枠のスクリプトに関数の文として埋め込むので、この関数の外のものを参照しない
 */
export function visiblePlaces(data: Pick<PageData, 'places' | 'current' | 'sessions' | 'working'>, now: number, placeTtl: number, workingTtl: number): VisiblePlace[] {
  const busy = data.working.filter(w => now - w.since < workingTtl).map(w => w.session)
  const label = (id: string) => data.sessions[id]?.label ?? id
  const out: VisiblePlace[] = []
  for (const p of data.places) {
    const working = busy.includes(p.session)
    if (working || now - p.at < placeTtl) out.push({ session: p.session, label: label(p.session), row: p.row, html: p.html, working })
  }
  for (const id of busy) {
    const mark = data.sessions[id]
    if (data.current && (!mark || mark.follows)) out.push({ session: id, label: label(id), row: data.current.row, html: data.current.html, working: true })
  }
  return [...out.filter(p => p.working), ...out.filter(p => !p.working)]
}

// ---------------------------------------------------------------- 枠

/** 枠の HTML。スタイルとスクリプトを中に持ち、外部のファイルやネットワークを読み込まない */
export function frameHtml(): string {
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>flow-map</title>
<style>
:root { --bg: #16181d; --panel: #1e2128; --line: #343842; --text: #d7dae0; --dim: #8b909b;
  --done: ${COLOR.done}; --accent: ${COLOR.accent}; --glow: ${COLOR.glow}; --gray: ${COLOR.gray}; --amber: ${COLOR.amber}; --amber-glow: ${COLOR.amberGlow}; }
@media (prefers-color-scheme: light) {
  :root { --bg: #f6f7f9; --panel: #ffffff; --line: #d5d9e0; --text: #23262d; --dim: #6b717c;
    --done: #3f8a3a; --accent: #1f6fd0; --glow: #7fb8ff; --gray: #8a909b; --amber: #b87400; --amber-glow: #e8a93a; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.55 -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif; }
header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 16px; padding: 14px 20px 6px; }
h1 { font-size: 18px; margin: 0; }
.chip { font-size: 12px; padding: 1px 8px; border: 1px solid var(--line); border-radius: 10px; color: var(--dim); }
.chip.active { color: var(--accent); border-color: var(--accent); }
.chip.done { color: var(--done); border-color: var(--done); }
.meta { color: var(--dim); font-size: 12px; }
.sess { display: inline-block; margin-right: 6px; padding: 1px 8px; border: 1px solid var(--line); border-radius: 4px; cursor: pointer; }
.sess b { color: var(--text); font-weight: 600; }
.sess:hover, .sess.on { color: var(--accent); border-color: var(--accent); }
.tools { margin-left: auto; display: flex; gap: 8px; }
button { font: inherit; font-size: 12px; color: var(--text); background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 3px 10px; cursor: pointer; }
button:hover { border-color: var(--accent); }
#now { padding: 0 20px 10px; color: var(--dim); }
#now b { color: var(--accent); }
#now .away { color: var(--amber); }
#now .one { margin-right: 24px; }
.legend { padding: 0 20px 8px; color: var(--dim); font-size: 12px; display: flex; gap: 14px; flex-wrap: wrap; }
#scroll { overflow: auto; padding: 6px 20px 18px; }
#graph { width: max-content; }
#track { display: grid; align-items: stretch; width: max-content; }
.cell { width: 250px; display: flex; flex-direction: column; }
.drop { flex: 1; min-height: 22px; }
.drop, .rail, .elbow { margin-left: 12px; border: 0 solid var(--gray); border-left-width: 2px; }
.drop.doing, .rail.doing, .elbow.doing { border-color: var(--amber); }
.drop.ended, .rail.ended, .elbow.ended { border-style: dashed; }
.elbow { height: 34px; width: 16px; border-bottom-width: 2px; border-bottom-left-radius: 8px; }
.gap { position: relative; width: 44px; }
.gap .main { position: absolute; left: 0; right: 0; top: 20px; border-top: 2px dashed var(--line); }
.gap .main.passed { border-top: 3px solid var(--done); top: 19px; }
.gap .up { position: absolute; left: 21px; top: 22px; bottom: 0; border-left: 2px solid var(--done); }
.gap .up::before { content: ""; position: absolute; left: -6px; top: -2px; border: 5px solid transparent; border-top: 0; border-bottom: 8px solid var(--done); }
.run { border-bottom: 2px solid var(--done); height: 34px; }
.turn { width: 23px; height: 34px; border-bottom: 2px solid var(--done); border-right: 2px solid var(--done); border-bottom-right-radius: 8px; }
.thru { margin-left: 21px; border-left: 2px solid var(--done); }
.goal { overflow-wrap: anywhere; border: 2px solid var(--accent); border-radius: 10px; background: var(--panel); padding: 10px 12px; width: 230px; }
.goal small { color: var(--dim); display: block; }
.goal b { font-size: 15px; }
.goal.achieved { border-color: var(--done); }
.goal.achieved small:first-child, .goal.achieved b { color: var(--done); }
.box { overflow-wrap: anywhere; background: var(--panel); border: 1.5px solid var(--gray); border-radius: 10px; cursor: pointer; }
.box.selected { outline: 2px solid var(--text); outline-offset: 2px; }
.step.s-done { border-color: var(--done); }
.step.s-doing { border-color: var(--accent); }
.box.current { box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 30%, transparent); }
.head { display: flex; gap: 6px; align-items: baseline; padding: 8px 10px; font-weight: 600; }
.head .title { flex: 1; min-width: 0; }
.head .count { white-space: nowrap; color: var(--dim); font-weight: 400; font-size: 12px; }
.body { border-top: 1px solid var(--line); padding: 6px 10px 8px; }
ul.items { list-style: none; margin: 0; padding: 0; }
ul.items li { display: flex; gap: 6px; padding: 3px 0; }
ul.items li + li { border-top: 1px dotted var(--line); }
.grow { flex: 1; }
.mark { flex: none; width: 1.1em; text-align: center; }
.s-done > .mark, .s-done > .head .mark { color: var(--done); }
.s-doing > .mark, .s-doing > .head .mark { color: var(--accent); }
.s-todo > .mark, .s-skipped > .mark, .s-todo > .head .mark, .s-skipped > .head .mark { color: var(--gray); }
li.s-todo .tt, li.s-skipped .tt { color: var(--dim); }
li.s-skipped .tt { text-decoration: line-through; }
.t { display: flex; gap: 6px; align-items: baseline; }
.t .tt { flex: 1; }
.sub { color: var(--dim); font-size: 12px; }
.arts { font-size: 12px; display: flex; flex-wrap: wrap; gap: 2px 10px; }
.arts a { color: var(--accent); text-decoration: none; }
.arts a:hover { text-decoration: underline; }
.arts a.auto { color: var(--dim); }
li.here .tt { color: var(--accent); font-weight: 700; }
.badge { font-size: 11px; color: var(--bg); background: var(--accent); border-radius: 8px; padding: 0 6px; margin-left: 6px; font-weight: 600; white-space: nowrap; }
.badge.other { background: none; color: var(--accent); border: 1px solid var(--accent); }
.sb { flex: none; font-size: 11px; font-weight: 400; color: var(--dim); border: 1px solid var(--line); border-radius: 4px; padding: 0 4px; margin-left: 3px; cursor: copy; white-space: nowrap; }
.sb:hover { color: var(--accent); border-color: var(--accent); }
.branch { margin: 14px 0 10px 28px; width: 222px; align-self: start; }
.branch.s-doing { border-color: var(--amber); }
.branch.s-doing > .head .mark, .branch.s-doing > .head .title, .branch li.s-doing > .mark, .branch li.here .tt { color: var(--amber); }
.branch.ended { border-style: dashed; border-color: var(--gray); }
.branch.ended > .head .title { color: var(--dim); font-weight: 500; }
.branch.current { box-shadow: 0 0 0 3px color-mix(in srgb, var(--amber) 30%, transparent); }
.branch .badge { background: var(--amber); }
.branch .badge.other { background: none; color: var(--amber); border-color: var(--amber); }
.end { padding: 0 10px 8px; font-size: 12px; color: var(--dim); }
.end b { color: var(--done); font-weight: 600; }
.faded { opacity: .28; }
.shine { background: linear-gradient(90deg, var(--c) 0%, var(--c) 40%, var(--g) 50%, var(--c) 60%, var(--c) 100%); background-size: 250% 100%; -webkit-background-clip: text; background-clip: text; color: transparent !important; animation: shine 2s linear infinite; }
.gl { --c: var(--accent); --g: var(--glow); }
.branch .gl { --c: var(--amber); --g: var(--amber-glow); }
@keyframes shine { from { background-position: 100% 0; } to { background-position: -25% 0; } }
@media (prefers-reduced-motion: reduce) { .shine { animation: none; background: none; color: var(--c) !important; } }
#logs { padding: 4px 20px 30px; }
#logs h2 { font-size: 14px; margin: 0 0 6px; display: flex; gap: 10px; align-items: center; border-top: 1px solid var(--line); padding-top: 12px; }
#logs h2 span { color: var(--dim); font-weight: 400; font-size: 12px; }
table { border-collapse: collapse; font-size: 13px; }
td { padding: 2px 14px 2px 0; vertical-align: top; }
td.at, td.ss { color: var(--dim); white-space: nowrap; }
td.ev { white-space: nowrap; }
td.note { color: var(--dim); }
tr.ev-detour_open td.ev, tr.ev-detour_close td.ev { color: var(--amber); }
tr.ev-done td.ev, tr.ev-merge td.ev { color: var(--done); }
tr.ev-start td.ev, tr.ev-reopen td.ev { color: var(--accent); }
tr.hidden { display: none; }
#toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); background: var(--text); color: var(--bg); padding: 6px 14px; border-radius: 8px; font-size: 13px; opacity: 0; transition: opacity .2s; pointer-events: none; }
#toast.show { opacity: .95; }
</style>
</head>
<body>
<header><span id="header" style="display:contents"></span><span class="tools"><button id="fit">全体を収める</button></span></header>
<div id="now"></div>
<div class="legend"><span>✓ 完了</span><span>◐ 進行中</span><span>○ 未着手</span><span>– 見送り</span><span>上の列 = 本流(目標に必要な工程)</span><span>下に分かれた箱 = 枝(琥珀色: 進行中、灰色の実線: 未着手、点線: 終わった)</span><span>↳ = 終わっていない枝が分かれている</span><span>↱ と緑の線 = 本流に合流</span><span>S1 = セッション1(その行を進めたセッション。押すと ID をコピー)</span><span>箱を押すと、経路をその箱に絞る</span></div>
<div id="scroll"><div id="graph"></div></div>
<section id="logs"><h2>経路 <span id="cond">新しい順</span><span id="logtools"></span></h2><div id="log"></div></section>
<div id="toast"></div>
<script>
(function () {
  var FRAME = ${FRAME_VERSION}
  var data = null, key = '', box = null, sess = null, fit = false, shown = ''
  function $(id) { return document.getElementById(id) }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] }) }
  function label(id) { var m = data.sessions[id]; return m ? m.label : id }
  function full(id) { var m = data.sessions[id]; return m ? m.full : id }
  function copy(text) {
    function done() { var t = $('toast'); t.textContent = 'コピーしました: ' + text; t.classList.add('show'); clearTimeout(copy.timer); copy.timer = setTimeout(function () { t.classList.remove('show') }, 1800) }
    function fallback() { var a = document.createElement('textarea'); a.value = text; document.body.appendChild(a); a.select(); try { document.execCommand('copy') } catch (e) {} a.remove(); done() }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback)
    else fallback()
  }
  var pick = ${visiblePlaces.toString()}
  function places() { return pick(data, Date.now(), ${PLACE_TTL_MS}, ${WORKING_TTL_MS}) }
  /* 現在地の行・いまの印・光・箱の枠の外側。#graph の HTML を入れ替えた直後に付ける */
  function paintPlaces() {
    var list = places()
    shown = JSON.stringify(list)
    $('now').innerHTML = list.length ? list.map(function (p) { return '<span class="one">' + esc(p.label) + ': ' + p.html + (p.working ? ' · 作業中' : '') + '</span>' }).join('') : 'いま: (未選択)'
    list.forEach(function (p) {
      var row = $('graph').querySelector('[data-row="' + CSS.escape(p.row) + '"]')
      if (!row) return
      var box = row.closest('.box')
      box.classList.add('current')
      if (row !== box) row.classList.add('here')
      var mark = document.createElement('span')
      mark.className = 'badge' + (p.working ? '' : ' other')
      mark.textContent = p.label + ' いま'
      row.querySelector('.tt, .title').appendChild(mark)
      if (p.working) [row, box].forEach(function (el) { el.querySelector('.gl').classList.add('shine') })
    })
  }
  function render() {
    var sc = $('scroll'), x = sc.scrollLeft, y = window.scrollY
    document.title = data.title + ' · flow-map'
    $('header').innerHTML = data.header
    $('graph').innerHTML = data.graph
    paintPlaces()
    $('log').innerHTML = data.log
    apply()
    sc.scrollLeft = x; window.scrollTo(0, y)
  }
  function apply() {
    var g = $('graph')
    var picked = box ? g.querySelector('[data-id="' + CSS.escape(box) + '"]') : null
    if (box && !picked) box = null
    var ids = picked ? picked.getAttribute('data-ids').split(' ') : null
    g.querySelectorAll('.box').forEach(function (b) { b.classList.toggle('selected', b === picked) })
    document.querySelectorAll('.sess').forEach(function (s) { s.classList.toggle('on', s.getAttribute('data-sess') === sess) })
    function by(el) { return (el.getAttribute('data-by') || '').split(' ').indexOf(sess) >= 0 }
    g.querySelectorAll('[data-row]').forEach(function (el) { el.classList.toggle('faded', !!sess && !by(el)) })
    g.querySelectorAll('.box:not([data-row])').forEach(function (b) {
      var any = b.getAttribute('data-stepby').split(' ').indexOf(sess) >= 0
      b.querySelectorAll('[data-row]').forEach(function (r) { if (by(r)) any = true })
      b.classList.toggle('faded', !!sess && !any)
    })
    $('log').querySelectorAll('tr').forEach(function (tr) {
      var ok = (!ids || ids.indexOf(tr.getAttribute('data-target')) >= 0) && (!sess || tr.getAttribute('data-session') === sess)
      tr.classList.toggle('hidden', !ok)
    })
    var cond = []
    if (picked) cond.push('「' + esc(picked.querySelector('.gl').textContent) + '」')
    if (sess) cond.push(esc(label(sess)) + '(' + esc(full(sess)) + ')')
    $('cond').innerHTML = cond.length ? cond.join(' と ') + ' に絞っている' : '新しい順'
    $('logtools').innerHTML = (sess ? '<button id="copysess">' + esc(label(sess)) + ' の ID をコピー</button> ' : '') + (cond.length ? '<button id="clear">すべての経路</button>' : '')
    g.style.zoom = 1
    $('fit').textContent = fit ? '等倍で見る' : '全体を収める'
    if (fit) g.style.zoom = Math.min(1, ($('scroll').clientWidth - 40) / g.scrollWidth)
  }
  document.addEventListener('click', function (ev) {
    var t = ev.target
    var sb = t.closest('.sb'); if (sb) { copy(sb.getAttribute('data-copy')); return }
    if (t.closest('a')) return
    if (t.closest('#fit')) { fit = !fit; apply(); return }
    if (t.closest('#clear')) { box = null; sess = null; apply(); return }
    if (t.closest('#copysess')) { copy(full(sess)); return }
    var s = t.closest('.sess'); if (s) { var id = s.getAttribute('data-sess'); sess = sess === id ? null : id; apply(); return }
    var b = t.closest('#graph .box'); if (b) { var bid = b.getAttribute('data-id'); box = box === bid ? null : bid; apply() }
  })
  window.addEventListener('resize', function () { if (data) apply() })
  function load() {
    var s = document.createElement('script')
    s.src = 'flow.data.js?t=' + Date.now()
    s.onload = function () {
      s.remove()
      var next = window.__FLOW_PAGE__
      if (!next) return
      if (next.frame !== FRAME) {
        // 枠の版が異なる中身は、同じ版の値につき 1 回だけ読み込み直す。読み込み直した後も合わなければ、そう出す
        var mark = 'flow-map-reloaded-' + next.frame
        var again = false
        try { again = !sessionStorage.getItem(mark); if (again) sessionStorage.setItem(mark, '1') } catch (e) {}
        if (again) { location.reload(); return }
        $('now').textContent = 'ページの版が異なります。/flow web で開き直してください'
        return
      }
      var k = JSON.stringify(next)
      // 中身が同じでも、作業中の記録か最後の申告が 12 時間を過ぎたら表示を変える(判定はブラウザの時計)
      if (k === key && data) { if (shown !== JSON.stringify(places())) render(); return }
      key = k; data = next; render()
    }
    // 書いている途中で読めなかったときは、前の表示を残す
    s.onerror = function () { s.remove() }
    document.head.appendChild(s)
  }
  load(); setInterval(load, 2000)
})()
</script>
</body>
</html>
`
}

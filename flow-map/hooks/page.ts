/**
 * ブラウザの全体図。枠の HTML(flow.html)と、中身のファイル(flow.data.js)の文を組み立てる。
 *
 * mod が中身のファイルを書き直し、ページが 2 秒おきに読み直す。見出し・図・経路の HTML は mod の側で組み立て、
 * ページの側のスクリプトは、読み直し・差し替え・絞り込み・コピー・倍率・作業中の表示だけを受け持つ。
 *
 * `$` を使わない関数だけにし、単体でテストする。
 */

import { checkArtifacts, openDetours } from './flow'
import type { Artifact, Detour, Flow, Item, LogEvent, Step } from './flow'
import { COLOR } from './palette'
import { EVENT_LABEL, itemCount, KIND_LABEL, MARK, position, shortTime } from './summary'

/** 枠の版。枠の HTML(スタイル・スクリプト・中身の形)を変えるたびに 1 つ上げる */
export const FRAME_VERSION = 1

/** 作業中の記録を捨てるまでの時間 */
export const WORKING_TTL_MS = 12 * 60 * 60 * 1000

/** 「進めた」とみなす経路の出来事。セッションの印と、見出しのセッションでの絞り込みに使う */
export const PROGRESS_EVENTS: ReadonlySet<LogEvent> = new Set<LogEvent>(['start', 'done', 'skip', 'reopen', 'detour_open', 'detour_close'])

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
export type SessionMark = { label: string; full: string; started: string }

export type PageData = {
  frame: number
  written: string
  title: string
  header: string
  now: string
  graph: string
  log: string
  sessions: Record<string, SessionMark>
  working: Working[]
}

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
      now: String(data.now ?? ''),
      graph: String(data.graph ?? ''),
      log: String(data.log ?? ''),
      sessions: data.sessions && typeof data.sessions === 'object' ? (data.sessions as Record<string, SessionMark>) : {},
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
    out[s.id] = { label: `S${i + 1}`, full: s.full ?? s.id, started: s.started }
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

const IMA = '<span class="badge">いま</span>'

/** 光の対象の文字。shine を付けたものだけ、作業中に光が動く */
const glowText = (text: string, on: boolean) => `<span class="${on ? 'shine' : ''}">${esc(text)}</span>`

type Ctx = { flow: Flow; root: string; marks: Record<string, SessionMark>; here: ReturnType<typeof position> }

function detourBox(ctx: Ctx, detour: Detour, from: Item | undefined): string {
  const open = detour.status === 'open'
  const isHere = ctx.here.detour?.id === detour.id
  const sub = open ? esc(KIND_LABEL[detour.kind]) : detour.result ? `→ ${esc(detour.result)}` : ''
  const fromLine = from ? `${sub ? '<br>' : ''}「${esc(from.title)}」から` : ''
  const by = progressedBy(ctx.flow, detour.id).join(' ')
  return [
    `<div class="box detour${open ? ' open' : ''}" data-id="${esc(detour.id)}" data-ids="${esc(detour.id)}" data-by="${esc(by)}">`,
    `<div class="t"><span class="tt">${glowText(`↳ ${detour.title}`, isHere)}${isHere ? IMA : ''}</span>${badges(ctx.flow, ctx.marks, detour.id)}</div>`,
    `<div class="sub">${sub}${fromLine}</div>`,
    artifactLinks(ctx.root, detour.artifacts),
    '</div>',
  ].join('')
}

function itemRow(ctx: Ctx, item: Item): string {
  const isRow = ctx.here.row?.id === item.id
  const isHere = isRow && !ctx.here.detour
  const away = openDetours(item).length > 0
  const by = progressedBy(ctx.flow, item.id).join(' ')
  return [
    `<li class="s-${item.status}${isRow ? ' here' : ''}" data-row="${esc(item.id)}" data-by="${esc(by)}"><span class="mark">${MARK[item.status]}</span><div class="grow">`,
    `<div class="t"><span class="tt">${glowText(item.title, isHere)}${away ? ' ↳' : ''}${isHere ? IMA : ''}</span>${badges(ctx.flow, ctx.marks, item.id)}</div>`,
    `<div class="sub">${rowNote(item)}</div>`,
    artifactLinks(ctx.root, item.artifacts),
    '</div></li>',
  ].join('')
}

function stepColumn(ctx: Ctx, step: Step, index: number): string {
  const { flow } = ctx
  const items = step.items
  const count = itemCount(step)
  const countText = items.length > 0 && count.total > 0 ? `${count.done}/${count.total}` : ''
  const isHereStep = ctx.here.step?.id === step.id
  // 光の対象は、現在の行がある工程の題(開いている横道があるときは、その横道の題だけ)
  const glowTitle = isHereStep && !ctx.here.detour
  // いまの印は 1 か所。項目を持たない工程が現在の行なら、工程の題に付ける
  const imaOnStep = glowTitle && items.length === 0
  const detours = [step, ...items]
    .flatMap(row => row.detours.map(d => ({ d, from: row === step ? undefined : (row as Item) })))
    .sort((a, b) => detourNumber(a.d.id) - detourNumber(b.d.id))
  const ids = [step.id, ...items.map(i => i.id), ...detours.map(x => x.d.id)]
  // 項目を持つ工程では、工程そのものへの申告(項目の外の開始・完了など)を data-stepby に持つ
  const by = progressedBy(flow, step.id)
  const body =
    items.length > 0
      ? `<ul class="items">${items.map(item => itemRow(ctx, item)).join('')}</ul>`
      : `<div class="sub">${rowNote(step)}</div>`
  const prev = flow.steps[index - 1]
  const link = prev ? `<div class="link${prev.status === 'done' || prev.status === 'skipped' ? ' passed' : ''}"></div>` : ''
  return [
    link,
    '<div class="col">',
    `<div class="box step s-${step.status}${isHereStep ? ' current' : ''}" data-id="${esc(step.id)}" data-ids="${esc(ids.join(' '))}"${items.length === 0 ? ` data-row="${esc(step.id)}" data-by="${esc(by.join(' '))}"` : ` data-stepby="${esc(by.join(' '))}"`}>`,
    `<div class="head"><span class="mark">${MARK[step.status]}</span><span class="title">${glowText(step.title, glowTitle)}${imaOnStep ? IMA : ''}</span><span class="count">${countText}</span>${items.length === 0 ? badges(flow, ctx.marks, step.id) : ''}</div>`,
    `<div class="body">${body}${artifactLinks(ctx.root, step.artifacts)}</div>`,
    '</div>',
    detours.map(x => detourBox(ctx, x.d, x.from)).join(''),
    '</div>',
  ].join('')
}

function detourNumber(id: string): number {
  const n = /^d(\d+)$/.exec(id)
  return n ? Number(n[1]) : 0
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

function nowHtml(flow: Flow): string {
  const here = position(flow)
  if (!here.row) return 'いま: (未選択)'
  return `いま: <b>${esc(here.row.title)}</b>${here.detour ? ` <span class="away">↳ ${esc(here.detour.title)}</span>` : ''}`
}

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

/** 見出し・現在地の行・図・経路の HTML と、セッションの印の対応 */
export function pageBody(flow: Flow, root: string, file: string): Pick<PageData, 'title' | 'header' | 'now' | 'graph' | 'log' | 'sessions'> {
  const marks = pageSessionMarks(flow)
  const ctx: Ctx = { flow, root, marks, here: position(flow) }
  return {
    title: flow.title,
    header: headerHtml(flow, file, marks),
    now: nowHtml(flow),
    graph: flow.steps.map((step, i) => stepColumn(ctx, step, i)).join(''),
    log: logHtml(flow, marks),
    sessions: marks,
  }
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
.legend { padding: 0 20px 8px; color: var(--dim); font-size: 12px; display: flex; gap: 14px; flex-wrap: wrap; }
#scroll { overflow: auto; padding: 6px 20px 18px; }
#graph { display: flex; align-items: flex-start; width: max-content; }
.col { width: 250px; flex: none; }
.link { flex: none; width: 34px; margin-top: 20px; border-top: 2px dashed var(--line); }
.link.passed { border-top: 3px solid var(--done); margin-top: 19px; }
.box { background: var(--panel); border: 1.5px solid var(--gray); border-radius: 10px; cursor: pointer; }
.box.selected { outline: 2px solid var(--text); outline-offset: 2px; }
.step.s-done { border-color: var(--done); }
.step.s-doing { border-color: var(--accent); }
.step.current { box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 30%, transparent); }
.head { display: flex; gap: 6px; align-items: baseline; padding: 8px 10px; font-weight: 600; }
.head .title { flex: 1; }
.head .count { color: var(--dim); font-weight: 400; font-size: 12px; }
.body { border-top: 1px solid var(--line); padding: 6px 10px 8px; }
ul.items { list-style: none; margin: 0; padding: 0; }
ul.items li { display: flex; gap: 6px; padding: 3px 0; }
ul.items li + li { border-top: 1px dotted var(--line); }
.grow { flex: 1; }
.mark { flex: none; width: 1.1em; text-align: center; }
.s-done > .mark, .s-done > .head .mark { color: var(--done); }
.s-doing > .mark, .s-doing > .head .mark { color: var(--accent); }
.s-todo > .mark, .s-skipped > .mark, .s-todo > .head .mark, .s-skipped > .head .mark { color: var(--gray); }
.s-todo .tt, .s-skipped .tt { color: var(--dim); }
.s-skipped .tt { text-decoration: line-through; }
.t { display: flex; gap: 6px; align-items: baseline; }
.t .tt { flex: 1; }
.sub { color: var(--dim); font-size: 12px; }
.arts { font-size: 12px; display: flex; flex-wrap: wrap; gap: 2px 10px; }
.arts a { color: var(--accent); text-decoration: none; }
.arts a:hover { text-decoration: underline; }
.arts a.auto { color: var(--dim); }
.here .tt { color: var(--accent); font-weight: 700; }
.badge { font-size: 11px; color: var(--bg); background: var(--accent); border-radius: 8px; padding: 0 6px; margin-left: 6px; font-weight: 600; white-space: nowrap; }
.sb { flex: none; font-size: 11px; font-weight: 400; color: var(--dim); border: 1px solid var(--line); border-radius: 4px; padding: 0 4px; margin-left: 3px; cursor: copy; white-space: nowrap; }
.sb:hover { color: var(--accent); border-color: var(--accent); }
.detour { position: relative; margin-top: 14px; padding: 6px 10px 8px; border-style: dashed; border-color: var(--gray); }
.detour::before { content: ""; position: absolute; left: 22px; top: -15px; height: 14px; border-left: 1.5px dashed var(--gray); }
.detour.open { border-style: solid; border-color: var(--amber); }
.detour.open::before { border-left: 1.5px solid var(--amber); }
.detour .tt { font-weight: 600; }
.detour.open .tt { color: var(--amber); }
.detour:not(.open) .tt { color: var(--dim); font-weight: 400; }
.faded { opacity: .28; }
.working .shine { background: linear-gradient(90deg, var(--c) 0%, var(--c) 40%, var(--g) 50%, var(--c) 60%, var(--c) 100%); background-size: 250% 100%; -webkit-background-clip: text; background-clip: text; color: transparent !important; animation: shine 2s linear infinite; }
.shine { --c: var(--accent); --g: var(--glow); }
.detour .shine { --c: var(--amber); --g: var(--amber-glow); }
@keyframes shine { from { background-position: 100% 0; } to { background-position: -25% 0; } }
@media (prefers-reduced-motion: reduce) { .working .shine { animation: none; background: none; color: var(--c) !important; } }
#logs { padding: 4px 20px 30px; }
#logs h2 { font-size: 14px; margin: 0 0 6px; display: flex; gap: 10px; align-items: center; border-top: 1px solid var(--line); padding-top: 12px; }
#logs h2 span { color: var(--dim); font-weight: 400; font-size: 12px; }
table { border-collapse: collapse; font-size: 13px; }
td { padding: 2px 14px 2px 0; vertical-align: top; }
td.at, td.ss { color: var(--dim); white-space: nowrap; }
td.ev { white-space: nowrap; }
td.note { color: var(--dim); }
tr.ev-detour_open td.ev, tr.ev-detour_close td.ev { color: var(--amber); }
tr.ev-done td.ev { color: var(--done); }
tr.ev-start td.ev, tr.ev-reopen td.ev { color: var(--accent); }
tr.hidden { display: none; }
#toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); background: var(--text); color: var(--bg); padding: 6px 14px; border-radius: 8px; font-size: 13px; opacity: 0; transition: opacity .2s; pointer-events: none; }
#toast.show { opacity: .95; }
</style>
</head>
<body>
<header><span id="header" style="display:contents"></span><span class="tools"><button id="fit">全体を収める</button></span></header>
<div id="now"></div>
<div class="legend"><span>✓ 完了</span><span>◐ 進行中</span><span>○ 未着手</span><span>– 見送り</span><span>↳ 横道(実線: 開いている、点線: 閉じた)</span><span>S1 = セッション1(その行を進めたセッション。押すと ID をコピー)</span><span>箱を押すと、経路をその箱に絞る</span></div>
<div id="scroll"><div id="graph"></div></div>
<section id="logs"><h2>経路 <span id="cond">新しい順</span><span id="logtools"></span></h2><div id="log"></div></section>
<div id="toast"></div>
<script>
(function () {
  var FRAME = ${FRAME_VERSION}
  var TTL = ${WORKING_TTL_MS}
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
  function active() { var now = Date.now(); return data.working.filter(function (w) { return now - w.since < TTL }) }
  function activeKey() { return active().map(function (w) { return w.session }).join(' ') }
  function render() {
    var sc = $('scroll'), x = sc.scrollLeft, y = window.scrollY
    document.title = data.title + ' · flow-map'
    $('header').innerHTML = data.header
    var on = active()
    shown = activeKey()
    document.body.classList.toggle('working', on.length > 0)
    $('now').innerHTML = data.now + (on.length ? ' · ' + on.map(function (w) { return esc(label(w.session)) }).join(' ') + ' が作業中' : '')
    $('graph').innerHTML = data.graph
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
    g.querySelectorAll('[data-row], .detour').forEach(function (el) { el.classList.toggle('faded', !!sess && !by(el)) })
    g.querySelectorAll('.step').forEach(function (s) {
      var col = s.parentNode
      var rows = col.querySelectorAll('[data-row], .detour')
      var any = false
      rows.forEach(function (r) { if (!sess || by(r)) any = true })
      if (sess && (s.getAttribute('data-stepby') || '').split(' ').indexOf(sess) >= 0) any = true
      s.classList.toggle('faded', !!sess && !any)
      if (s.hasAttribute('data-row')) s.classList.toggle('faded', !!sess && !by(s))
    })
    $('log').querySelectorAll('tr').forEach(function (tr) {
      var ok = (!ids || ids.indexOf(tr.getAttribute('data-target')) >= 0) && (!sess || tr.getAttribute('data-session') === sess)
      tr.classList.toggle('hidden', !ok)
    })
    var cond = []
    if (picked) { var t = picked.querySelector('.title, .tt'); cond.push('「' + esc((t ? t.textContent : '').replace(/いま$/, '').replace(/^↳ /, '')) + '」') }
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
      // 中身が同じでも、作業中の記録が 12 時間を過ぎたら表示を変える(判定はブラウザの時計)
      if (k === key && data) { if (shown !== activeKey()) render(); return }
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

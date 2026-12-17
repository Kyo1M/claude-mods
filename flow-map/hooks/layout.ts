/**
 * ペインの図の配置。本流の工程の箱を左から右へ並べ、右端に目標を置き、枝を分かれた元の工程の下に付けて、
 * セルの格子に置く。表示する範囲の切り出し、セルから箱を引く判定、図を動かす位置の計算もここで行う。
 *
 * `$` を使わない関数だけにし、図の部品(graph.tsx)とフックの両方から使う。
 */

import { branchesOf, currentOf, isAchieved, isEnded, mainSteps, openBranches } from './flow'
import type { Flow, Item, RowStatus, Step } from './flow'
import { COLOR, STATUS_COLOR } from './palette'
import { charWidth, shimmerRuns, truncateToWidth, displayWidth, wrapToWidth } from './shimmer'
import { branchMark, goalText, itemCount, MARK, otherPlaces, position } from './summary'

// ---------------------------------------------------------------- 図の中身(フックが組み立てて部品に渡す)

/**
 * 箱の中の 1 行。status が無い行は、完了条件やメモの行(薄い灰)。
 * arrow は終わっていない枝が分かれていること、marks はほかのセッションの印(`S2 S3`)
 */
export type GraphLine = { id?: string; status?: RowStatus; text: string; arrow?: boolean; marks?: string }

export type GraphBox = { id: string; status: RowStatus; title: string; count?: string; marks?: string; lines: GraphLine[] }

/** 枝。終わっていない枝は箱、終わった枝は終わり方の印と題の 1 行で描く */
export type GraphBranch = GraphBox & { mark: string; ended: boolean }

/** 本流の工程と、そこから分かれた枝(終わっていない枝が先、終わった枝が後) */
export type GraphStep = GraphBox & { branches: GraphBranch[] }

export type GraphModel = {
  steps: GraphStep[]
  /** 目標の文と、達成したか */
  goal: { text: string; achieved: boolean }
  /** このセッションの現在地。step は本流の工程(枝にいるときは分かれた元の工程)、box は現在の行がある箱(工程か枝) */
  current: { step: string; box: string } | null
  /** 現在の行(項目)の id。太字にする */
  row?: string
  /** 光の対象(現在の行がある箱の題と、現在の項目の行の id) */
  glow: string[]
}

/** 箱に出す項目の数の上限。超えたら 3 件と「…他N件」 */
export const MAX_ITEM_LINES = 4

/** 項目の行を選ぶ。4 件までは全部、5 件以上は現在の項目と前後の 1 件ずつと「…他N件」 */
export function pickItems(items: readonly Item[], current: string): { shown: Item[]; hidden: Item[] } {
  if (items.length <= MAX_ITEM_LINES) return { shown: [...items], hidden: [] }
  const at = items.findIndex(i => i.id === current)
  const start = at < 0 ? 0 : Math.min(Math.max(0, at - 1), items.length - 3)
  return { shown: items.slice(start, start + 3), hidden: [...items.slice(0, start), ...items.slice(start + 3)] }
}

function stepNote(step: Step): string | undefined {
  if (!isEnded(step)) return step.done_when ? `条件: ${step.done_when}` : undefined
  if (step.done_note) return step.done_note
  const first = step.artifacts[0]
  if (!first) return undefined
  if (first.label) return first.label
  if (first.path) return first.path.slice(first.path.lastIndexOf('/') + 1)
  return first.url
}

/** フローから図の中身を組み立てる。session はこのセッション、now は今の時刻(ほかのセッションの印の 12 時間の判定に使う) */
export function graphModel(flow: Flow, session: string, now: number): GraphModel {
  const here = position(flow, session)
  const current = currentOf(flow, session)
  const others = otherPlaces(flow, session, now)
  /** ほかのセッションの印。sessions の順に並べる */
  const marksAt = (rows: readonly Item[]) => {
    const ids = new Set(rows.map(r => r.id))
    const marks = others.filter(o => ids.has(o.place.row.id)).map(o => o.label)
    return marks.length > 0 ? { marks: marks.join(' ') } : {}
  }
  const away = new Set(openBranches(flow).map(b => b.from))

  const box = (step: Step): GraphBox => {
    const lines: GraphLine[] = []
    if (step.items.length > 0) {
      const { shown, hidden } = pickItems(step.items, current)
      for (const item of shown) lines.push({ id: item.id, status: item.status, text: `${MARK[item.status]} ${item.title}`, ...(away.has(item.id) ? { arrow: true } : {}), ...marksAt([item]) })
      if (hidden.length > 0) lines.push({ text: `…他${hidden.length}件`, ...marksAt(hidden) })
    } else {
      const note = stepNote(step)
      if (note) lines.push({ text: note })
    }
    const count = itemCount(step)
    return {
      id: step.id,
      status: step.status,
      title: step.title,
      ...(count.total > 0 ? { count: `${count.done}/${count.total}` } : {}),
      ...(step.items.length === 0 ? marksAt([step]) : {}),
      lines,
    }
  }
  const branch = (step: Step): GraphBranch => ({ ...box(step), mark: branchMark(step), ended: isEnded(step) })

  const steps = mainSteps(flow).map((step): GraphStep => {
    const all = branchesOf(flow, step).map(branch)
    return { ...box(step), branches: [...all.filter(b => !b.ended), ...all.filter(b => b.ended)] }
  })
  const row = here && here.row.id !== here.step.id ? here.row.id : undefined
  return {
    steps,
    goal: { text: goalText(flow), achieved: isAchieved(flow) },
    current: here ? { step: here.main.id, box: here.step.id } : null,
    glow: here ? [here.step.id, ...(row ? [row] : [])] : [],
    ...(row ? { row } : {}),
  }
}

// ---------------------------------------------------------------- 配置

export type Cell = { ch: string; fg: string; bold: boolean; wide?: boolean; cont?: boolean }

/** 箱の位置(図の座標)。押した位置から箱を引くのに使う */
export type Hit = { id: string; kind: 'step' | 'branch'; step: string; x: number; y: number; w: number; h: number }

/** 光を当てる文字の位置 */
export type GlowText = { id: string; x: number; y: number; text: string; color: string; highlight: string }

export type Layout = {
  rows: Map<number, Map<number, Cell>>
  width: number
  height: number
  boxWidth: number
  stepX: number[]
  hits: Hit[]
  texts: GlowText[]
}

export const GAP = 4

/** 箱の幅。ペインが 80 桁未満なら 20 桁、80 桁以上なら 24 桁 */
export function boxWidthFor(columns: number): number {
  return columns < 80 ? 20 : 24
}

function put(layout: Layout, x: number, y: number, text: string, fg: string, bold = false): void {
  let row = layout.rows.get(y)
  if (!row) {
    row = new Map()
    layout.rows.set(y, row)
  }
  let col = x
  for (const ch of text) {
    const w = charWidth(ch.codePointAt(0) ?? 0)
    if (w === 0) {
      const prev = row.get(col - 1)
      if (prev?.cont) {
        const head = row.get(col - 2)
        if (head) head.ch += ch
      } else if (prev) prev.ch += ch
      continue
    }
    row.set(col, { ch, fg, bold, ...(w === 2 ? { wide: true } : {}) })
    if (w === 2) row.set(col + 1, { ch: '', fg, bold, cont: true })
    col += w
  }
  layout.width = Math.max(layout.width, col)
  layout.height = Math.max(layout.height, y + 1)
}

/**
 * 箱の幅で折り返し、2 行目からは 2 桁下げる(印の後ろにそろえる)。
 * first は 1 行目の桁数、width は箱の中の桁数
 */
export function wrapHanging(text: string, first: number, width: number): string[] {
  const [head = '', ...rest] = wrapToWidth(text, first, width - 2)
  return [head, ...rest.map(line => `  ${line}`)]
}

/** 並べた印を、width 桁(前の空白を含む)に入る分だけにし、残りの数を +N で出す */
export function fitMarks(labels: readonly string[], width: number): string {
  for (let shown = labels.length; shown > 0; shown -= 1) {
    const left = labels.length - shown
    const text = [...labels.slice(0, shown), ...(left > 0 ? [`+${left}`] : [])].join(' ')
    if (displayWidth(text) + 1 <= width) return text
  }
  return labels.length === 1 ? (labels[0] ?? '') : `+${labels.length}`
}

/** 幅に合わせて切り、足りない分を空白で埋める */
export function fitTo(text: string, width: number): string {
  const cut = truncateToWidth(text, width)
  return cut + ' '.repeat(Math.max(0, width - displayWidth(cut)))
}

/** 枝の箱を、分かれた元の工程の箱より右にずらす桁数 */
export const BRANCH_INDENT = 3

type Border = { fg: string; bold: boolean }

const hLine = (w: number, left: string, right: string) => left + '─'.repeat(w - 2) + right

/** 箱の中の 1 行(左右の線つき) */
function boxRow(layout: Layout, x: number, y: number, w: number, border: Border, body: () => void): void {
  put(layout, x, y, '│ ', border.fg, border.bold)
  body()
  put(layout, x + w - 2, y, ' │', border.fg, border.bold)
}

type BoxStyle = { color: string; highlight: string; mark: string; lineColor: (line: GraphLine) => string }

/** 工程か枝の箱を 1 つ置く。返すのは箱の下の線の行 */
function putBox(layout: Layout, model: GraphModel, box: GraphBox, x: number, top: number, w: number, isSelected: boolean, style: BoxStyle): number {
  const inner = w - 4
  const glow = new Set(model.glow)
  const border: Border = { fg: style.color, bold: isSelected }
  let y = top
  put(layout, x, y, hLine(w, '╭', '╮'), border.fg, border.bold)
  y += 1

  /** 箱の幅で折り返した文と、1 行目の右端に寄せる部分(数・セッションの印・枝の印) */
  const rows = (text: string, right: { text: string; fg: string }[], fg: string, bold: boolean, glowId: string | undefined) => {
    const rightWidth = right.reduce((sum, r) => sum + displayWidth(r.text) + 1, 0)
    wrapHanging(text, inner - rightWidth, inner).forEach((part, i) => {
      boxRow(layout, x, y, w, border, () => {
        put(layout, x + 2, y, fitTo(part, inner), fg, bold)
        if (i > 0) return
        let col = x + 2 + inner - rightWidth
        for (const r of right) {
          put(layout, col + 1, y, r.text, r.fg)
          col += displayWidth(r.text) + 1
        }
      })
      if (glowId !== undefined && glow.has(glowId)) layout.texts.push({ id: glowId, x: x + 2, y, text: part, color: fg, highlight: style.highlight })
      y += 1
    })
  }
  /** セッションの印。使う桁(used)を除いて、文に 8 桁を残して入る分だけ出し、残りは +N にする */
  const marks = (text: string | undefined, used: number) => (text ? [{ text: fitMarks(text.split(' '), inner - 8 - used), fg: COLOR.accent }] : [])

  rows(`${style.mark} ${box.title}`, [...(box.count ? [{ text: box.count, fg: COLOR.gray }] : []), ...marks(box.marks, box.count ? displayWidth(box.count) + 1 : 0)], style.color, box.status === 'doing', box.id)
  if (box.lines.length > 0) {
    put(layout, x, y, hLine(w, '├', '┤'), border.fg, border.bold)
    y += 1
    for (const line of box.lines) {
      const bold = line.id !== undefined && (glow.has(line.id) || line.id === model.row)
      rows(line.text, [...marks(line.marks, line.arrow ? 2 : 0), ...(line.arrow ? [{ text: '↳', fg: COLOR.amber }] : [])], style.lineColor(line), bold, line.id)
    }
  }
  put(layout, x, y, hLine(w, '╰', '╯'), border.fg, border.bold)
  return y
}

const mainLineColor = (line: GraphLine) => (line.status ? STATUS_COLOR[line.status] : COLOR.gray)
/** 枝の中の進行中の項目は琥珀色にする */
const branchLineColor = (line: GraphLine) => (line.status === 'doing' ? COLOR.amber : mainLineColor(line))

/** 枝の色。進行中は琥珀色、未着手と終わった枝は薄い灰 */
const branchColor = (branch: GraphBranch) => (branch.status === 'doing' ? COLOR.amber : COLOR.gray)

/** 工程の箱の下に、枝を縦に並べる。bottom は工程の箱の下の線の行 */
function putBranches(layout: Layout, model: GraphModel, step: GraphStep, x: number, bottom: number, w: number, selected: string | null): void {
  const rail = x + 1
  /** 縦の線の色。その下に進行中の枝があれば琥珀色 */
  const railColor = (from: number) => (step.branches.slice(from).some(b => b.status === 'doing') ? COLOR.amber : COLOR.gray)
  if (step.branches.length === 0) return
  put(layout, rail, bottom, '┬', railColor(0))
  let y = bottom + 1
  step.branches.forEach((branch, index) => {
    const color = branchColor(branch)
    const isLast = index === step.branches.length - 1
    const top = y
    /** 枝につなぐ行(箱は見出しの行、終わった枝は題の行) */
    const joint = branch.ended ? top : top + 1
    if (branch.ended) {
      const isSelected = selected === branch.id
      // 右端を、終わっていない枝の箱の右端にそろえる
      for (const part of wrapHanging(`${branch.mark} ${branch.title}`, w - 1, w - 1)) {
        put(layout, x + BRANCH_INDENT + 1, y, part, color, isSelected)
        y += 1
      }
      layout.hits.push({ id: branch.id, kind: 'branch', step: step.id, x: rail, y: top, w: w + BRANCH_INDENT - 1, h: y - top })
    } else {
      const style: BoxStyle = { color, highlight: COLOR.amberGlow, mark: branch.mark, lineColor: branchLineColor }
      y = putBox(layout, model, branch, x + BRANCH_INDENT, top, w, selected === branch.id, style) + 1
      layout.hits.push({ id: branch.id, kind: 'branch', step: step.id, x: x + BRANCH_INDENT, y: top, w, h: y - top })
    }
    for (let row = top; row < joint; row += 1) put(layout, rail, row, '│', railColor(index))
    put(layout, rail, joint, isLast ? '╰' : '├', railColor(index))
    put(layout, rail + 1, joint, branch.ended ? '╌' : '─', color)
    if (!isLast) for (let row = joint + 1; row < y; row += 1) put(layout, rail, row, '│', railColor(index + 1))
  })
}

/**
 * 図を配置する。columns はペインの幅で、箱の幅を決めるのに使う。
 * selected の箱は枠を(終わった枝は題を)太字にする。
 */
export function layoutGraph(model: GraphModel, columns: number, selected: string | null = null): Layout {
  const w = boxWidthFor(columns)
  const layout: Layout = { rows: new Map(), width: 0, height: 0, boxWidth: w, stepX: [], hits: [], texts: [] }
  model.steps.forEach((step, index) => {
    const x = index * (w + GAP)
    layout.stepX.push(x)
    const style: BoxStyle = { color: STATUS_COLOR[step.status], highlight: COLOR.glow, mark: MARK[step.status], lineColor: mainLineColor }
    const bottom = putBox(layout, model, step, x, 0, w, selected === step.id, style)
    layout.hits.push({ id: step.id, kind: 'step', step: step.id, x, y: 0, w, h: bottom + 1 })
    putBranches(layout, model, step, x, bottom, w, selected)

    // 次の工程(いちばん右の工程では目標)へつなぐ線。見出しの行の高さに引く
    const isPassed = step.status === 'done' || step.status === 'skipped'
    put(layout, x + w, 1, (isPassed ? '━' : '╌').repeat(GAP), isPassed ? COLOR.done : COLOR.gray)
  })
  const { text, achieved } = model.goal
  put(layout, model.steps.length * (w + GAP), 1, ` ${achieved ? '✓' : '◎'} ${text}`, achieved ? COLOR.done : COLOR.accent, true)
  return layout
}

// ---------------------------------------------------------------- 光と切り出し

/** 光の対象の文字の色を、コマに合わせて塗り直す */
export function paintGlow(layout: Layout, frame: number, still: boolean): void {
  for (const t of layout.texts) {
    const runs = shimmerRuns(t.text, frame, { base: t.color, highlight: t.highlight, isStill: still })
    let col = t.x
    const row = layout.rows.get(t.y)
    if (!row) continue
    for (const run of runs) {
      for (const ch of run.text) {
        const w = charWidth(ch.codePointAt(0) ?? 0)
        if (w === 0) continue
        const cell = row.get(col)
        if (cell) cell.fg = run.color
        col += w
      }
    }
  }
}

export type Run = { text: string; fg: string; bold: boolean }

/**
 * 表示する範囲を切り出し、行ごとに同じ色・太さの続きにまとめる。
 * 左端が全角の文字の右半分、右端が左半分に当たるときは空白にする(行の幅を変えない)。
 */
export function crop(layout: Layout, panX: number, panY: number, columns: number, rows: number): Run[][] {
  const out: Run[][] = []
  for (let y = panY; y < panY + rows; y += 1) {
    const row = layout.rows.get(y)
    const runs: Run[] = []
    const push = (ch: string, fg: string, bold: boolean) => {
      const last = runs[runs.length - 1]
      if (last && last.fg === fg && last.bold === bold) last.text += ch
      else runs.push({ text: ch, fg, bold })
    }
    for (let x = panX; x < panX + columns; x += 1) {
      const cell = row?.get(x)
      if (!cell) {
        push(' ', COLOR.gray, false)
        continue
      }
      if (cell.cont) {
        if (x === panX) push(' ', cell.fg, false)
        continue
      }
      if (cell.wide && x === panX + columns - 1) {
        push(' ', cell.fg, false)
        continue
      }
      push(cell.ch, cell.fg, cell.bold)
    }
    // 行末の空白は描かない
    const last = runs[runs.length - 1]
    if (last) {
      last.text = last.text.replace(/ +$/, '')
      if (last.text === '') runs.pop()
    }
    out.push(runs)
  }
  return out
}

// ---------------------------------------------------------------- 図を動かす

export type Pan = { x: number; y: number }

export function clampPan(layout: Layout, pan: Pan, columns: number, rows: number): Pan {
  return {
    x: Math.min(Math.max(0, pan.x), Math.max(0, layout.width - columns)),
    y: Math.min(Math.max(0, pan.y), Math.max(0, layout.height - rows)),
  }
}

/** 工程の箱を横の中央に置く位置(端の工程は端に寄る) */
export function panXForStep(layout: Layout, index: number, columns: number): number {
  const x = layout.stepX[index] ?? 0
  return x + Math.floor(layout.boxWidth / 2) - Math.floor(columns / 2)
}

/** 箱の全体が図に入るいちばん上の位置。箱が図より高いときは、箱の上端を図の上端に合わせる */
export function panYForBox(hit: Hit | undefined, rows: number): number {
  if (!hit) return 0
  if (hit.h > rows) return hit.y
  return Math.max(0, hit.y + hit.h - rows)
}

/** 現在地(空のときは、完了・見送りでない最初の工程。無ければ最後の工程) */
export function currentTarget(model: GraphModel): { step: string; box: string } | null {
  if (model.current) return model.current
  const open = model.steps.find(s => s.status !== 'done' && s.status !== 'skipped') ?? model.steps[model.steps.length - 1]
  return open ? { step: open.id, box: open.id } : null
}

export function stepIndex(model: GraphModel, id: string): number {
  return model.steps.findIndex(s => s.id === id)
}

/** 現在地に寄せる位置 */
export function panToCurrent(model: GraphModel, layout: Layout, columns: number, rows: number): Pan {
  const target = currentTarget(model)
  if (!target) return { x: 0, y: 0 }
  const index = Math.max(0, stepIndex(model, target.step))
  const hit = layout.hits.find(h => h.id === target.box)
  return clampPan(layout, { x: panXForStep(layout, index, columns), y: panYForBox(hit, rows) }, columns, rows)
}

/** 工程を中央にする位置(縦はいちばん上) */
export function panToStep(model: GraphModel, layout: Layout, step: string, columns: number, rows: number): Pan {
  const index = stepIndex(model, step)
  if (index < 0) return clampPan(layout, { x: 0, y: 0 }, columns, rows)
  return clampPan(layout, { x: panXForStep(layout, index, columns), y: 0 }, columns, rows)
}

/** 箱の中央が図の中央にいちばん近い工程 */
export function focusAt(model: GraphModel, layout: Layout, panX: number, columns: number): string | undefined {
  const middle = panX + columns / 2
  let best: { id: string; d: number } | undefined
  model.steps.forEach((step, i) => {
    const d = Math.abs((layout.stepX[i] ?? 0) + layout.boxWidth / 2 - middle)
    if (!best || d < best.d) best = { id: step.id, d }
  })
  return best?.id
}

/** 箱の全体が左右の外にある本流の工程の数(枝と目標は数えない) */
export function outside(layout: Layout, panX: number, columns: number): { left: number; right: number } {
  let left = 0
  let right = 0
  for (const x of layout.stepX) {
    if (x + layout.boxWidth <= panX) left += 1
    else if (x >= panX + columns) right += 1
  }
  return { left, right }
}

/** 図の座標の位置にある箱 */
export function hitAt(layout: Layout, x: number, y: number): Hit | undefined {
  return layout.hits.find(h => x >= h.x && x < h.x + h.w && y >= h.y && y < h.y + h.h)
}

/** 押してからの動きが縦横とも 1 セルを超えたらドラッグ */
export function isDrag(dx: number, dy: number): boolean {
  return Math.abs(dx) > 1 || Math.abs(dy) > 1
}

/** 図の行数。ペインの行数の 6 割で、見出し・区切りの線・下の領域の 6 行を残し、4 行を下回らない */
export function graphRows(bodyRows: number): number {
  return Math.max(4, Math.min(Math.floor(bodyRows * 0.6), bodyRows - 6))
}

/** 図の部品の行数: graphRows を上限に、図の中身(外の工程の行を含む)が収まる行数まで縮める */
export function graphHeight(model: GraphModel, columns: number, bodyRows: number): number {
  return Math.min(graphRows(bodyRows), layoutGraph(model, columns).height + 1)
}

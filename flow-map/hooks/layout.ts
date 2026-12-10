/**
 * ペインの図の配置。工程の箱を左から右へ並べ、横道の箱を工程の下に枝分かれさせ、
 * セルの格子に置く。表示する範囲の切り出し、セルから箱を引く判定、図を動かす位置の計算もここで行う。
 *
 * `$` を使わない関数だけにし、図の部品(graph.tsx)とフックの両方から使う。
 */

import { openDetours } from './flow'
import type { Detour, Flow, Item, RowStatus, Step } from './flow'
import { COLOR, STATUS_COLOR } from './palette'
import { charWidth, shimmerRuns, truncateToWidth, displayWidth, wrapToWidth } from './shimmer'
import { itemCount, KIND_LABEL, MARK, position, sessionLabel } from './summary'

// ---------------------------------------------------------------- 図の中身(フックが組み立てて部品に渡す)

/** 箱の中の 1 行。status が無い行は、完了条件やメモの行(薄い灰) */
export type GraphLine = { id?: string; status?: RowStatus; text: string; arrow?: boolean }

export type GraphDetour = { id: string; open: boolean; title: string; sub: string }

export type GraphStep = { id: string; status: RowStatus; title: string; count?: string; lines: GraphLine[]; detours: GraphDetour[] }

export type GraphModel = {
  steps: GraphStep[]
  /** 現在地。step は現在の行がある工程、box は箱(開いている横道があればその横道、無ければ工程) */
  current: { step: string; box: string } | null
  /** 現在の行(項目)の id。太字にする。横道が開いていても変わらない */
  row?: string
  /** 光の対象(工程の題、項目の行、横道の題の id) */
  glow: string[]
}

/** 工程の箱に出す項目の数の上限。超えたら 3 件と「…他N件」 */
export const MAX_ITEM_LINES = 4

/** 横道の番号(d1 → 1)。番号の無い id は 0 */
function detourNumber(id: string): number {
  const n = /^d(\d+)$/.exec(id)
  return n ? Number(n[1]) : 0
}

/** 項目の行を選ぶ。4 件までは全部、5 件以上は現在の項目と前後の 1 件ずつと「…他N件」 */
export function pickItems(items: readonly Item[], current: string): { shown: Item[]; hidden: number } {
  if (items.length <= MAX_ITEM_LINES) return { shown: [...items], hidden: 0 }
  const at = items.findIndex(i => i.id === current)
  const start = at < 0 ? 0 : Math.min(Math.max(0, at - 1), items.length - 3)
  return { shown: items.slice(start, start + 3), hidden: items.length - 3 }
}

function stepNote(step: Step): string | undefined {
  if (step.status === 'doing' || step.status === 'todo') return step.done_when ? `条件: ${step.done_when}` : undefined
  if (step.done_note) return step.done_note
  const first = step.artifacts[0]
  if (!first) return undefined
  if (first.label) return first.label
  if (first.path) return first.path.slice(first.path.lastIndexOf('/') + 1)
  return first.url
}

function detourStarter(flow: Flow, detour: Detour): string {
  const opened = flow.log.find(entry => entry.event === 'detour_open' && entry.target === detour.id)
  return opened ? sessionLabel(flow, opened.session) : ''
}

/** フローから図の中身を組み立てる */
export function graphModel(flow: Flow): GraphModel {
  const here = position(flow)
  const steps: GraphStep[] = flow.steps.map(step => {
    const lines: GraphLine[] = []
    if (step.items.length > 0) {
      const { shown, hidden } = pickItems(step.items, flow.current)
      for (const item of shown) lines.push({ id: item.id, status: item.status, text: `${MARK[item.status]} ${item.title}`, arrow: openDetours(item).length > 0 })
      if (hidden > 0) lines.push({ text: `…他${hidden}件` })
    } else {
      const note = stepNote(step)
      if (note) lines.push({ text: note })
    }
    const count = itemCount(step)
    const sources = [step, ...step.items]
    const detours = sources
      .flatMap(row => row.detours)
      .map((detour, order) => ({ detour, order }))
      .sort((a, b) => detourNumber(a.detour.id) - detourNumber(b.detour.id) || a.order - b.order)
      .map(({ detour }) => ({
        id: detour.id,
        open: detour.status === 'open',
        title: detour.title,
        sub: detour.status === 'open' ? [KIND_LABEL[detour.kind], detourStarter(flow, detour)].filter(Boolean).join('・') : detour.result ? `→ ${detour.result}` : '',
      }))
    return {
      id: step.id,
      status: step.status,
      title: step.title,
      ...(step.items.length > 0 && count.total > 0 ? { count: `${count.done}/${count.total}` } : {}),
      lines,
      detours,
    }
  })
  let current: GraphModel['current'] = null
  const glow: string[] = []
  if (here.step) {
    current = { step: here.step.id, box: here.detour?.id ?? here.step.id }
    if (here.detour) glow.push(here.detour.id)
    else {
      glow.push(here.step.id)
      if (here.row && here.row.id !== here.step.id) glow.push(here.row.id)
    }
  }
  const row = here.row && here.step && here.row.id !== here.step.id ? here.row.id : undefined
  return { steps, current, glow, ...(row ? { row } : {}) }
}

// ---------------------------------------------------------------- 配置

export type Cell = { ch: string; fg: string; bold: boolean; wide?: boolean; cont?: boolean }

/** 箱の位置(図の座標)。押した位置から箱を引くのに使う */
export type Hit = { id: string; kind: 'step' | 'detour'; step: string; x: number; y: number; w: number; h: number }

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
 * 箱の幅で折り返し、2 行目からは 2 桁下げる(印や ↳ の後ろにそろえる)。
 * first は 1 行目の桁数、width は箱の中の桁数
 */
export function wrapHanging(text: string, first: number, width: number): string[] {
  const [head = '', ...rest] = wrapToWidth(text, first, width - 2)
  return [head, ...rest.map(line => `  ${line}`)]
}

/** 幅に合わせて切り、足りない分を空白で埋める */
export function fitTo(text: string, width: number): string {
  const cut = truncateToWidth(text, width)
  return cut + ' '.repeat(Math.max(0, width - displayWidth(cut)))
}

type Border = { fg: string; bold: boolean; dotted: boolean }

function hLine(w: number, border: Border, left: string, right: string): string {
  return left + (border.dotted ? '╌' : '─').repeat(w - 2) + right
}

/** 箱の中の 1 行(左右の線つき) */
function boxRow(layout: Layout, x: number, y: number, w: number, border: Border, body: () => void): void {
  const v = border.dotted ? '╎' : '│'
  put(layout, x, y, `${v} `, border.fg, border.bold)
  body()
  put(layout, x + w - 2, y, ` ${v}`, border.fg, border.bold)
}

const lineColor = (line: GraphLine) => (line.status ? STATUS_COLOR[line.status] : COLOR.gray)

/**
 * 図を配置する。columns はペインの幅で、箱の幅を決めるのに使う。
 * selected の箱は枠を太字にする。
 */
export function layoutGraph(model: GraphModel, columns: number, selected: string | null = null): Layout {
  const w = boxWidthFor(columns)
  const inner = w - 4
  const layout: Layout = { rows: new Map(), width: 0, height: 0, boxWidth: w, stepX: [], hits: [], texts: [] }
  const glow = new Set(model.glow)

  model.steps.forEach((step, index) => {
    const x = index * (w + GAP)
    layout.stepX.push(x)
    const color = STATUS_COLOR[step.status]
    const border: Border = { fg: color, bold: selected === step.id, dotted: false }
    let y = 0
    put(layout, x, y, hLine(w, border, '╭', '╮'), border.fg, border.bold)
    y += 1
    // 見出しの行:印と題(箱の幅で折り返す)、項目の数(1 行目の右寄せ)
    const count = step.count ? ` ${step.count}` : ''
    const heads = wrapHanging(`${MARK[step.status]} ${step.title}`, inner - displayWidth(count), inner)
    heads.forEach((head, i) => {
      boxRow(layout, x, y, w, border, () => {
        put(layout, x + 2, y, fitTo(head, inner), color, step.status === 'doing')
        if (count && i === 0) put(layout, x + 2 + inner - displayWidth(count), y, count, COLOR.gray)
      })
      if (glow.has(step.id)) layout.texts.push({ id: step.id, x: x + 2, y, text: head, color, highlight: COLOR.glow })
      y += 1
    })
    if (step.lines.length > 0) {
      put(layout, x, y, hLine(w, border, '├', '┤'), border.fg, border.bold)
      y += 1
      for (const line of step.lines) {
        const fg = lineColor(line)
        const bold = line.id !== undefined && (glow.has(line.id) || line.id === model.row)
        // 横道の印 ↳ は 1 行目の右端に置く
        const parts = wrapHanging(line.text, line.arrow ? inner - 2 : inner, inner)
        parts.forEach((part, i) => {
          boxRow(layout, x, y, w, border, () => {
            put(layout, x + 2, y, fitTo(part, inner), fg, bold)
            if (line.arrow && i === 0) put(layout, x + 2 + inner - 1, y, '↳', COLOR.amber)
          })
          if (line.id !== undefined && glow.has(line.id)) layout.texts.push({ id: line.id, x: x + 2, y, text: part, color: fg, highlight: COLOR.glow })
          y += 1
        })
      }
    }
    put(layout, x, y, hLine(w, border, '╰', '╯'), border.fg, border.bold)
    layout.hits.push({ id: step.id, kind: 'step', step: step.id, x, y: 0, w, h: y + 1 })

    // 横道:上の箱の下の線の、左から 3 桁目から下ろす
    for (const detour of step.detours) {
      const dColor = detour.open ? COLOR.amber : COLOR.gray
      const dBorder: Border = { fg: dColor, bold: selected === detour.id, dotted: !detour.open }
      put(layout, x + 2, y, '┬', dColor)
      put(layout, x + 2, y + 1, detour.open ? '│' : '╎', dColor)
      const top = y + 2
      put(layout, x, top, hLine(w, dBorder, '╭', '╮'), dBorder.fg, dBorder.bold)
      put(layout, x + 2, top, '┴', dColor, dBorder.bold)
      let row = top + 1
      for (const part of wrapHanging(`↳ ${detour.title}`, inner, inner)) {
        const at = row
        boxRow(layout, x, at, w, dBorder, () => put(layout, x + 2, at, fitTo(part, inner), dColor, detour.open))
        if (glow.has(detour.id)) layout.texts.push({ id: detour.id, x: x + 2, y: at, text: part, color: dColor, highlight: COLOR.amberGlow })
        row += 1
      }
      if (detour.sub) {
        for (const part of wrapHanging(detour.sub, inner, inner)) {
          const at = row
          boxRow(layout, x, at, w, dBorder, () => put(layout, x + 2, at, fitTo(part, inner), dColor))
          row += 1
        }
      }
      const bottom = row
      put(layout, x, bottom, hLine(w, dBorder, '╰', '╯'), dBorder.fg, dBorder.bold)
      layout.hits.push({ id: detour.id, kind: 'detour', step: step.id, x, y: top, w, h: bottom - top + 1 })
      y = bottom
    }

    // 次の工程へつなぐ線(見出しの行の高さ)
    if (index < model.steps.length - 1) {
      const solid = step.status === 'done' || step.status === 'skipped'
      put(layout, x + w, 1, (solid ? '━' : '╌').repeat(GAP), solid ? COLOR.done : COLOR.gray)
    }
  })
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

/** 箱の全体が左右の外にある工程の数 */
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

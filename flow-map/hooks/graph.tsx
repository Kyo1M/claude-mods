/**
 * ペインの図。表示の側で動く部品(Client)で、ドラッグ・押す操作・光を受け持つ。
 *
 * - 図の位置は部品が持つ。フックからの指示(move)は、通し番号(seq)が変わったときだけ当てる
 * - 現在地が変わったら(前に渡された現在地と比べて)現在地に寄せる
 * - 押した箱の id と、ドラッグを終えたときの注目の工程を post でフックへ送る
 */

import type { ClientModule } from 'claude-code'

import type { FlowMapMove } from '../types'
import { clampPan, crop, currentTarget, focusAt, hitAt, isDrag, layoutGraph, outside, paintGlow, panToCurrent, panToStep } from './layout'
import type { GraphModel, Layout, Pan } from './layout'
import { COLOR } from './palette'

export type GraphProps = {
  model: GraphModel
  /** 図の幅と行数(1 行目の「◀ +N」の行を含む) */
  columns: number
  rows: number
  working: boolean
  selected: string | null
  move: FlowMapMove
}

type Drag = { x: number; y: number; pan: Pan; moved: boolean }

type GraphState = {
  pan: Pan
  seq: number
  /** 最後に動かしたときのホイールの累計(FlowMapMove の panned) */
  panned: number
  currentKey: string
  frame: number
  drag?: Drag
  /** タイマーとポインタから最新の props を読むための箱 */
  live: { props: GraphProps }
}

/** 毎秒 8 コマ。1 周 16 コマで約 2 秒 */
const FRAME_MS = 125
const FRAMES_PER_CYCLE = 16

const keyOf = (model: GraphModel) => {
  // 現在地が空の間は、代わりの基準(終わっていない最初の工程)が変わっても寄せ直さない
  const target = model.current
  // 同じ工程の中で現在の行が変わったときも寄せ直すよう、光を当てる行も含める
  return target ? `${target.step}/${target.box}/${model.glow.join(',')}` : ''
}

const view = (props: GraphProps) => ({ columns: Math.max(1, props.columns), rows: Math.max(1, props.rows - 1) })

function layoutOf(props: GraphProps): Layout {
  return layoutGraph(props.model, props.columns, props.selected)
}

/** 指示を当てた位置 */
function applyMove(props: GraphProps, layout: Layout, pan: Pan, panned: number): Pan {
  const { columns, rows } = view(props)
  const move = props.move
  if (move.kind === 'current') return panToCurrent(props.model, layout, columns, rows)
  if (move.kind === 'step') return panToStep(props.model, layout, move.step, columns, rows)
  // 前に描いたときからの累計の差だけ動かす(間の目盛りを取りこぼさない)
  if (move.kind === 'pan') return clampPan(layout, { x: pan.x + (move.panned !== undefined ? move.panned - panned : move.columns), y: pan.y }, columns, rows)
  return clampPan(layout, { x: pan.x, y: pan.y + move.rows }, columns, rows)
}

const Graph: ClientModule<GraphProps, GraphState> = (props, surface) => {
  const { Box, Text } = surface.elements
  const layout = layoutOf(props)
  const { columns, rows } = view(props)
  const key = keyOf(props.model)
  let state = surface.state

  if (state === undefined) {
    // ペインを開いたとき:現在地に寄せる。タイマーとポインタは 1 回だけ登録する
    const live = { props }
    const pan = panToCurrent(props.model, layout, columns, rows)
    state = { pan, seq: props.move.seq, panned: props.move.panned ?? 0, currentKey: key, frame: 0, live }
    surface.every(FRAME_MS, () => {
      const now = surface.state
      if (!now) return
      const p = now.live.props
      if (!p.working || p.model.glow.length === 0 || !surface.isWindowFocused || surface.isMotionReduced) return
      surface.setState({ ...now, frame: (now.frame + 1) % FRAMES_PER_CYCLE })
    })
    surface.onPointer(event => {
      const now = surface.state
      if (!now) return
      const p = now.live.props
      if (event.type === 'down' && (event.button ?? 'left') === 'left') {
        surface.setState({ ...now, drag: { x: event.x, y: event.y, pan: now.pan, moved: false } })
        return
      }
      if (event.type === 'move' && now.drag) {
        const dx = event.x - now.drag.x
        const dy = event.y - now.drag.y
        const moved = now.drag.moved || isDrag(dx, dy)
        if (!moved) return
        const v = view(p)
        const pan = clampPan(layoutOf(p), { x: now.drag.pan.x - dx, y: now.drag.pan.y - dy }, v.columns, v.rows)
        surface.setState({ ...now, pan, drag: { ...now.drag, moved: true } })
        return
      }
      if (event.type === 'up' && now.drag) {
        const drag = now.drag
        surface.setState({ ...now, drag: undefined })
        const lay = layoutOf(p)
        if (drag.moved) {
          const focus = focusAt(p.model, lay, now.pan.x, view(p).columns)
          // by: 'person' はヒトの操作からの知らせ。フックはこのときだけペインにキーを渡す
          if (focus) surface.post({ type: 'focus', step: focus, by: 'person' })
          return
        }
        // 1 行目(画面の外の工程の数)は、選択を変えずにキーだけを渡す
        if (drag.y === 0) {
          surface.post({ type: 'press', by: 'person' })
          return
        }
        const hit = hitAt(lay, now.pan.x + drag.x, now.pan.y + drag.y - 1)
        surface.post({ type: 'select', id: hit ? hit.id : null, by: 'person' })
      }
    })
    surface.setState(state)
    const focus = currentTarget(props.model)
    if (focus) surface.post({ type: 'focus', step: focus.step })
  } else {
    state.live.props = props
    let next = state
    if (props.move.seq !== state.seq) {
      next = { ...next, pan: applyMove(props, layout, state.pan, state.panned), seq: props.move.seq, panned: props.move.panned ?? state.panned, currentKey: key }
    } else if (key !== state.currentKey) {
      next = { ...next, pan: panToCurrent(props.model, layout, columns, rows), currentKey: key }
      const focus = currentTarget(props.model)
      if (focus) surface.post({ type: 'focus', step: focus.step })
    } else {
      const pan = clampPan(layout, state.pan, columns, rows)
      if (pan.x !== state.pan.x || pan.y !== state.pan.y) next = { ...next, pan }
    }
    if (next !== state) {
      surface.setState(next)
      state = next
    }
  }

  const still = !props.working || surface.isMotionReduced || !surface.isWindowFocused
  paintGlow(layout, state.frame, still)
  const lines = crop(layout, state.pan.x, state.pan.y, columns, rows)
  const out = outside(layout, state.pan.x, columns)
  const leftMark = out.left > 0 ? `◀ +${out.left}` : ''
  const rightMark = out.right > 0 ? `+${out.right} ▶` : ''
  const gap = Math.max(1, columns - leftMark.length - rightMark.length)

  return (
    <Box flexDirection="column" width={columns} height={props.rows}>
      <Text color={COLOR.gray} wrap="truncate-end">
        {leftMark + (rightMark ? ' '.repeat(gap) + rightMark : '') || ' '}
      </Text>
      {lines.map(runs => (
        <Text wrap="truncate-end">
          {runs.length === 0
            ? ' '
            : runs.map(run => (
                <Text color={run.fg} bold={run.bold}>
                  {run.text}
                </Text>
              ))}
        </Text>
      ))}
    </Box>
  )
}

export default Graph

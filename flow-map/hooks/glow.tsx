/**
 * 光が流れる行。表示の側で動く部品(Client)で、表示の側のタイマーでコマを進める。
 * ターンの実行中(`active`)だけ文字の上を明るい帯が左から右へ流れ、待っている間は止める。
 */

import type { ClientModule } from 'claude-code'

import { shimmerRuns } from './shimmer'

export type GlowProps = {
  text: string
  active: boolean
  base: string
  highlight: string
  bold?: boolean
}

type GlowState = { frame: number; live: { active: boolean } }

/** 毎秒 8 コマ。1 周 16 コマで約 2 秒 */
const FRAME_MS = 125
const FRAMES_PER_CYCLE = 16

const Glow: ClientModule<GlowProps, GlowState> = (props, surface) => {
  const { Text } = surface.elements
  const state = surface.state
  if (state === undefined) {
    // タイマーは 1 回だけ始める。最新の active はタイマーから読めるよう、状態の中の箱に入れる
    const live = { active: props.active }
    surface.every(FRAME_MS, () => {
      const now = surface.state
      if (!now || !now.live.active || !surface.isWindowFocused || surface.isMotionReduced) return
      surface.setState({ frame: (now.frame + 1) % FRAMES_PER_CYCLE, live: now.live })
    })
    surface.setState({ frame: 0, live })
  } else {
    state.live.active = props.active
  }
  const isStill = !props.active || surface.isMotionReduced || !surface.isWindowFocused
  const runs = shimmerRuns(props.text, state?.frame ?? 0, {
    base: props.base,
    highlight: props.highlight,
    framesPerCycle: FRAMES_PER_CYCLE,
    isStill,
  })
  return (
    <Text bold={props.bold} wrap="truncate-end">
      {runs.map(run => (
        <Text color={run.color}>{run.text}</Text>
      ))}
    </Text>
  )
}

export default Glow

/**
 * 色の定数。フックの側(1 行表示・ペインの見出しと下の領域)と、図の部品の両方から読む。
 */

export const COLOR = {
  done: '#8fbf7f',
  accent: '#7fb8ff',
  glow: '#f2f8ff',
  gray: '#7c818c',
  amber: '#e8a93a',
  amberGlow: '#fff3d6',
} as const

export type RowStatusColorKey = 'done' | 'doing' | 'todo' | 'skipped'

export const STATUS_COLOR: Record<RowStatusColorKey, string> = { done: COLOR.done, doing: COLOR.accent, todo: COLOR.gray, skipped: COLOR.gray }

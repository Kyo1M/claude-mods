/**
 * 表示幅の計算と、光が流れる行の文字ごとの色。
 */

/** 1 文字(コードポイント)が端末で占める桁数。全角は 2、結合文字は 0 */
export function charWidth(codePoint: number): number {
  if (codePoint === 0) return 0
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0
  if ((codePoint >= 0x300 && codePoint <= 0x36f) || (codePoint >= 0x200b && codePoint <= 0x200f) || codePoint === 0xfe0f || codePoint === 0x3099 || codePoint === 0x309a) return 0
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
    (codePoint >= 0x3041 && codePoint <= 0x33ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xa000 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
    (codePoint >= 0x1f680 && codePoint <= 0x1f6ff) ||
    (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
    (codePoint >= 0x1fa70 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2
  }
  return 1
}

/** 文字列が端末で占める桁数 */
export function displayWidth(text: string): number {
  let width = 0
  for (const ch of text) width += charWidth(ch.codePointAt(0) ?? 0)
  return width
}

/** 桁数に収まるよう末尾を切り、切ったときは … を付ける */
export function truncateToWidth(text: string, width: number): string {
  if (displayWidth(text) <= width) return text
  if (width <= 0) return ''
  let out = ''
  let used = 0
  for (const ch of text) {
    const w = charWidth(ch.codePointAt(0) ?? 0)
    if (used + w > width - 1) break
    out += ch
    used += w
  }
  return `${out}…`
}

export type Run = { text: string; color: string }

export type ShimmerOptions = {
  /** 通常の色(16 進) */
  base: string
  /** 帯のいちばん明るい色(16 進) */
  highlight: string
  /** 1 周のコマ数。毎秒 8 コマなら 16 で約 2 秒 */
  framesPerCycle?: number
  /** 帯の半分の幅(桁) */
  halfWidth?: number
  /** 光を止める(待っている間、動きを減らす設定、ウィンドウが前面に無いとき) */
  isStill?: boolean
}

/**
 * コマの番号から、明るい帯の中心の桁を返す。
 * 帯は左の外から右の外へ動き、1 周で先頭に戻る。
 */
export function bandCenter(frame: number, width: number, halfWidth: number, framesPerCycle: number): number {
  const span = width + halfWidth * 2
  const step = ((frame % framesPerCycle) + framesPerCycle) % framesPerCycle
  return -halfWidth + (step / framesPerCycle) * span
}

/** 文字ごとの色を、同じ色の続きにまとめて返す */
export function shimmerRuns(text: string, frame: number, options: ShimmerOptions): Run[] {
  const framesPerCycle = options.framesPerCycle ?? 16
  const halfWidth = options.halfWidth ?? 3
  const chars = [...text]
  if (options.isStill) return chars.length === 0 ? [] : [{ text, color: options.base }]
  const width = displayWidth(text)
  const center = bandCenter(frame, width, halfWidth, framesPerCycle)
  const runs: Run[] = []
  let column = 0
  for (const ch of chars) {
    const w = charWidth(ch.codePointAt(0) ?? 0)
    const middle = column + w / 2
    const distance = Math.abs(middle - center)
    const strength = distance >= halfWidth ? 0 : 1 - distance / halfWidth
    const color = strength === 0 ? options.base : mix(options.base, options.highlight, strength)
    const last = runs[runs.length - 1]
    if (last && last.color === color) last.text += ch
    else runs.push({ text: ch, color })
    column += w
  }
  return runs
}

/** 2 つの 16 進の色を混ぜる(t = 0 で a、1 で b) */
export function mix(a: string, b: string, t: number): string {
  const pa = parseHex(a)
  const pb = parseHex(b)
  const clamp = Math.min(1, Math.max(0, t))
  const out = pa.map((v, i) => Math.round(v + ((pb[i] ?? v) - v) * clamp))
  return `#${out.map(v => v.toString(16).padStart(2, '0')).join('')}`
}

function parseHex(color: string): [number, number, number] {
  const hex = color.replace('#', '')
  const full = hex.length === 3 ? [...hex].map(c => c + c).join('') : hex
  return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16) || 0) as [number, number, number]
}

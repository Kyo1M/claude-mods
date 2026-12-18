/**
 * 表示幅の計算と、光が流れる行の文字ごとの色。
 */

/** 2 桁で描かれる絵文字のうち、U+1F000 より前にあるもの(Emoji_Presentation の文字) */
const NARROW_PLANE_EMOJI: readonly (readonly [number, number])[] = [
  [0x231a, 0x231b], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3], [0x25fd, 0x25fe], [0x2614, 0x2615],
  [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693], [0x26a1, 0x26a1], [0x26aa, 0x26ab], [0x26bd, 0x26be],
  [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea], [0x26f2, 0x26f3], [0x26f5, 0x26f5],
  [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b], [0x2728, 0x2728], [0x274c, 0x274c],
  [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797], [0x27b0, 0x27b0], [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55],
]

/** 1 文字(コードポイント)が端末で占める桁数。全角と絵文字は 2、結合文字は 0 */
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
    NARROW_PLANE_EMOJI.some(([from, to]) => codePoint >= from && codePoint <= to) ||
    codePoint === 0x1f004 ||
    codePoint === 0x1f0cf ||
    codePoint === 0x1f18e ||
    (codePoint >= 0x1f191 && codePoint <= 0x1f19a) ||
    (codePoint >= 0x1f200 && codePoint <= 0x1f2ff) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
    (codePoint >= 0x1f680 && codePoint <= 0x1f6ff) ||
    (codePoint >= 0x1f7e0 && codePoint <= 0x1f7eb) ||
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

/**
 * 桁数で折り返す。1 行目は first 桁、2 行目からは rest 桁。文の中の改行は空白にする。
 * 英数字の語の途中で折り返すときは、その行に空白があれば空白で折り返す。折り返した行の頭の空白は落とす
 */
export function wrapToWidth(text: string, first: number, rest: number): string[] {
  const lines: string[] = []
  let line = ''
  let used = 0
  const limit = () => Math.max(1, lines.length === 0 ? first : rest)
  for (const ch of text.replace(/\s*\n\s*/g, ' ')) {
    const w = charWidth(ch.codePointAt(0) ?? 0)
    if (w > 0 && used + w > limit() && line !== '') {
      let carry = ''
      const space = line.lastIndexOf(' ')
      const word = line.slice(space + 1)
      // 送った語が次の行に収まらないときは、語の途中で折り返す(送ると行の幅を超えるため)
      if (/[!-~]/.test(ch) && space > 0 && /^[!-~]+$/.test(word) && displayWidth(word) + w <= Math.max(1, rest)) {
        carry = word
        line = line.slice(0, space)
      }
      lines.push(line.replace(/ +$/, ''))
      line = carry
      used = displayWidth(carry)
      if (line === '' && ch === ' ') continue
    }
    line += ch
    used += w
  }
  if (line !== '' || lines.length === 0) lines.push(line.replace(/ +$/, ''))
  return lines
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

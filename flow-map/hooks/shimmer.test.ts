import { expect, test } from 'claude-code/testing'

import { bandCenter, displayWidth, mix, shimmerRuns, truncateToWidth, wrapToWidth } from './shimmer'

const OPTIONS = { base: '#000000', highlight: '#ffffff', framesPerCycle: 16, halfWidth: 3 }

/** いちばん明るい文字の位置(桁) */
function brightest(text: string, frame: number): number {
  let column = 0
  let best = -1
  let bestValue = -1
  for (const run of shimmerRuns(text, frame, OPTIONS)) {
    const value = parseInt(run.color.slice(1, 3), 16)
    for (const ch of run.text) {
      if (value > bestValue) {
        bestValue = value
        best = column
      }
      column += displayWidth(ch)
    }
  }
  return best
}

test('コマが進むと明るい帯の位置が右へ移り、1 周で先頭に戻る', () => {
  const text = 'abcdefghijklmnopqrst'
  const positions = [4, 6, 8, 10].map(frame => brightest(text, frame))
  expect(positions).toEqual([...positions].sort((a, b) => a - b))
  expect(positions[0] ?? 0).toBeLessThan(positions[3] ?? 0)
  expect(brightest(text, 5)).toBe(brightest(text, 5 + 16))
  expect(bandCenter(0, 20, 3, 16)).toBe(-3)
  expect(bandCenter(16, 20, 3, 16)).toBe(-3)
})

test('全角の文字を 2 桁として数える', () => {
  expect(displayWidth('離職率 ab')).toBe(9)
  expect(displayWidth('✓ ◐ ○ – ↳')).toBe(9)
  // 全角 5 文字は 10 桁なので、1 周の中ほどで帯は 5 桁目あたりにある
  const center = bandCenter(8, displayWidth('離職率の推'), 3, 16)
  expect(center).toBe(5)
})

test('動きを止めたときは、どの文字も同じ色になる', () => {
  expect(shimmerRuns('離職率の推移', 7, { ...OPTIONS, isStill: true })).toEqual([{ text: '離職率の推移', color: '#000000' }])
})

test('同じ色の続く文字は 1 つにまとめる', () => {
  const runs = shimmerRuns('abcdefghijklmnopqrstuvwxyz', 0, OPTIONS)
  expect(runs.map(r => r.text).join('')).toBe('abcdefghijklmnopqrstuvwxyz')
  expect(runs.at(-1)?.color).toBe('#000000')
  expect(runs.at(-1)?.text.length).toBeGreaterThan(10)
})

test('色を混ぜる', () => {
  expect(mix('#000000', '#ffffff', 0.5)).toBe('#808080')
  expect(mix('#102030', '#102030', 1)).toBe('#102030')
})

test('桁数に収まるよう末尾を切る', () => {
  expect(truncateToWidth('離職率の推移', 7)).toBe('離職率…')
  expect(truncateToWidth('abc', 3)).toBe('abc')
})

test('U+1F000 より前の絵文字(✅ ⭐ ⚡ ❌ ⏳)と 🟢 🆕 を 2 桁、✓ ○ ◐ と罫線を 1 桁として数える', () => {
  expect(displayWidth('✅⭐⚡❌⏳')).toBe(10)
  expect(displayWidth('🟢🆕')).toBe(4)
  expect(displayWidth('✓○◐╭─│')).toBe(6)
})

test('折り返しても文字が欠けず、どの行も幅を超えない。長い英数字の語は途中で折り返す', () => {
  for (const text of ['◐ abcdefghijklmno', '◐ abcdefghijklmnopqrstuvwxyz0123456789', 'a long-title-with-many-words here', '離職率 trend of 2025']) {
    const lines = wrapToWidth(text, 16, 14)
    lines.forEach((line, i) => expect(displayWidth(line)).toBeLessThanOrEqual(i === 0 ? 16 : 14))
    expect(lines.join('').replaceAll(' ', '')).toBe(text.replaceAll(' ', ''))
  }
  expect(wrapToWidth('1行目\n 2行目', 20, 20)).toEqual(['1行目 2行目'])
  expect(wrapToWidth('trend of store', 10, 10)).toEqual(['trend of', 'store'])
})

import { expect, test } from 'claude-code/testing'

import { parseYaml, stringifyYaml } from './yaml'
import type { YamlMap } from './yaml'

const lines = (...rows: string[]) => `${rows.join('\n')}\n`

function read(text: string) {
  const parsed = parseYaml(text)
  if (!parsed.ok) throw new Error(`${parsed.line}: ${parsed.reason}`)
  return parsed.value
}

test('書いたものを読むと元に戻る(日本語、記号、空のリスト)', () => {
  const value: YamlMap = {
    version: 1,
    title: '離職率の基礎分析: "推移" # と \\ を含む',
    isDone: false,
    ratio: 0.5,
    empty: [],
    steps: [
      {
        id: 'design',
        title: '分析設計',
        artifacts: [{ path: 'docs/a b.md' }, { url: 'https://example.com/pull/12', label: 'PR #12' }],
        items: [],
      },
      { id: 'report', title: 'レポート', note: '改行\nと\tタブ' },
    ],
    log: [],
  }
  expect(read(stringifyYaml(value))).toEqual(value)
})

test('書く形は、文字列を " で囲み、リストの中のマップを - で始める', () => {
  const text = stringifyYaml({ title: 'a', steps: [{ id: 's1', items: [{ id: 'q1' }] }], log: [] })
  expect(text).toBe(lines('title: "a"', 'steps:', '  - id: "s1"', '    items:', '      - id: "q1"', 'log: []'))
})

test('値が undefined のキーは書かない', () => {
  expect(stringifyYaml({ a: 'x', b: undefined as unknown as string })).toBe(lines('a: "x"'))
})

test('囲みの無い 1 行の文字列と、# の行を読める', () => {
  const value = read(
    lines('# 手で書いたコメント', 'title: 離職率の基礎分析', 'status: active  # 末尾のコメント', 'count: 3', 'flag: true', "quoted: 'it''s'", '  # 字下げしたコメント', 'list:', '- a', '- b'),
  )
  expect(value).toEqual({ title: '離職率の基礎分析', status: 'active', count: 3, flag: true, quoted: "it's", list: ['a', 'b'] })
})

test('マップとリストが始まる行を返す', () => {
  const parsed = parseYaml(lines('title: "a"', 'steps:', '  - id: "s1"', '  - id: "s2"'))
  if (!parsed.ok) throw new Error(parsed.reason)
  const steps = (parsed.value as YamlMap).steps as YamlMap[]
  expect(parsed.lines.get(steps[1] ?? {})).toBe(4)
})

test('扱わない書式は、行番号つきの失敗にする', () => {
  const cases: [string, number, RegExp][] = [
    [lines('title: "a"', 'note: |', '  複数行'), 2, /複数行/],
    [lines('title: "a"', 'tags: [a, b]'), 2, /1 行のリスト/],
    [lines('title: "a"', 'meta: {a: 1}'), 2, /1 行のリスト/],
    [lines('base: &x "a"'), 1, /アンカー/],
    [lines('title: "a', 'b: "c"'), 1, /閉じていません/],
    [lines('title: "a"', 'title: "b"'), 2, /重複/],
    [lines('title: "a"', '\tstatus: "x"'), 2, /タブ/],
    [lines('title: "a"', 'これはキーではない'), 2, /キー: 値/],
    [lines('steps:', '  - id: "a"', '      title: "b"'), 3, /字下げ/],
    [lines('title: "a" b'), 1, /後ろに文字/],
  ]
  for (const [text, line, reason] of cases) {
    const parsed = parseYaml(text)
    expect(parsed.ok, text).toBe(false)
    if (parsed.ok) continue
    expect(parsed.line, text).toBe(line)
    expect(parsed.reason, text).toMatch(reason)
  }
})

test('空の文字列は空のマップとして読む', () => {
  expect(read('')).toEqual({})
})

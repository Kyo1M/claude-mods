/**
 * 書式を絞った yaml の読み書き。
 *
 * 扱うのは、マップ・マップのリスト・文字列・数値・真偽値・空のリスト(`[]`)だけ。
 * 複数行の文字列、アンカー、`{}` や `[]` の 1 行の書き方(空のリストを除く)は扱わない。
 */

export type YamlValue = string | number | boolean | null | YamlValue[] | YamlMap
export type YamlMap = { [key: string]: YamlValue }

export type YamlParsed = {
  ok: true
  value: YamlValue
  /** マップとリストが始まる行(1 始まり)。中身の検査で、問題のある行を示すのに使う */
  lines: WeakMap<object, number>
}
export type YamlFailed = { ok: false; line: number; reason: string }

type Line = { no: number; indent: number; text: string }

class YamlError extends Error {
  constructor(
    readonly line: number,
    reason: string,
  ) {
    super(reason)
  }
}

const KEY = /^([A-Za-z0-9_-]+):(?:[ ]+(.*))?$/

/** yaml の文字列を読む。扱わない書式と崩れた行は、行番号つきの失敗にする */
export function parseYaml(source: string): YamlParsed | YamlFailed {
  const lines: Line[] = []
  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    const no = index + 1
    if (raw.trim() === '' || raw.trim() === '---') continue
    const indentText = /^[ \t]*/.exec(raw)?.[0] ?? ''
    if (indentText.includes('\t')) return { ok: false, line: no, reason: '字下げにタブが使われています' }
    const text = raw.slice(indentText.length).trimEnd()
    if (text.startsWith('#')) continue
    lines.push({ no, indent: indentText.length, text })
  }
  const map = new WeakMap<object, number>()
  if (lines.length === 0) return { ok: true, value: {}, lines: map }
  try {
    const reader = new Reader(lines, map)
    const value = reader.block(0, lines[0]?.indent ?? 0)
    if (reader.pos < lines.length) {
      const rest = lines[reader.pos]
      throw new YamlError(rest?.no ?? 0, '字下げがそろっていません')
    }
    return { ok: true, value, lines: map }
  } catch (err) {
    if (err instanceof YamlError) return { ok: false, line: err.line, reason: err.message }
    throw err
  }
}

class Reader {
  pos = 0
  constructor(
    private readonly lines: Line[],
    private readonly map: WeakMap<object, number>,
  ) {}

  private peek(): Line | undefined {
    return this.lines[this.pos]
  }

  block(start: number, indent: number): YamlValue {
    this.pos = start
    const first = this.peek()
    if (!first) return null
    if (isListItem(first.text)) return this.list(indent)
    return this.mapping(indent, undefined)
  }

  /** `- ` で始まる行の並び */
  private list(indent: number): YamlValue[] {
    const out: YamlValue[] = []
    const first = this.peek()
    if (first) this.map.set(out, first.no)
    for (let line = this.peek(); line && line.indent === indent && isListItem(line.text); line = this.peek()) {
      const rest = line.text === '-' ? '' : line.text.slice(2)
      const inner = rest.trimStart()
      if (inner === '') {
        this.pos += 1
        const next = this.peek()
        if (next && next.indent > indent) out.push(this.block(this.pos, next.indent))
        else out.push(null)
        continue
      }
      if (KEY.test(inner)) {
        // `- id: "a"` は、`-` の後ろの位置を字下げとするマップの 1 行目として読む
        const column = indent + (line.text.length - inner.length)
        out.push(this.mapping(column, { no: line.no, indent: column, text: inner }))
        continue
      }
      out.push(scalar(inner, line.no))
      this.pos += 1
    }
    const after = this.peek()
    if (after && after.indent > indent) throw new YamlError(after.no, '字下げがそろっていません')
    return out
  }

  /** `キー: 値` の並び。`head` はリストの行の中から始まったマップの 1 行目 */
  private mapping(indent: number, head: Line | undefined): YamlMap {
    const out: YamlMap = {}
    let line: Line | undefined = head ?? this.peek()
    if (line) this.map.set(out, line.no)
    let isHead = head !== undefined
    while (line && line.indent === indent && (isHead || !isListItem(line.text))) {
      const match = KEY.exec(line.text)
      if (!match) throw new YamlError(line.no, unsupported(line.text) ?? '「キー: 値」の形ではありません')
      const key = match[1] ?? ''
      if (Object.prototype.hasOwnProperty.call(out, key)) throw new YamlError(line.no, `キー ${key} が重複しています`)
      const rest = match[2]?.trim() ?? ''
      this.pos += 1
      isHead = false
      if (rest === '') {
        const next = this.peek()
        if (next && next.indent > indent) out[key] = this.block(this.pos, next.indent)
        else if (next && next.indent === indent && isListItem(next.text) && !head) out[key] = this.list(indent)
        else out[key] = null
      } else {
        out[key] = scalar(rest, line.no)
      }
      line = this.peek()
    }
    if (line && line.indent > indent) throw new YamlError(line.no, '字下げがそろっていません')
    return out
  }
}

function isListItem(text: string): boolean {
  return text === '-' || text.startsWith('- ')
}

function unsupported(text: string): string | undefined {
  if (/:\s*[|>][-+]?\s*$/.test(text)) return '複数行の文字列は扱いません'
  if (/:\s*[&*]/.test(text)) return 'アンカーは扱いません'
  return undefined
}

/** 1 行の値を読む */
function scalar(text: string, no: number): YamlValue {
  if (text.startsWith('"')) return doubleQuoted(text, no)
  if (text.startsWith("'")) return singleQuoted(text, no)
  if (text === '[]') return []
  if (text.startsWith('[') || text.startsWith('{')) throw new YamlError(no, '1 行のリストとマップは扱いません')
  if (text.startsWith('&') || text.startsWith('*')) throw new YamlError(no, 'アンカーは扱いません')
  if (text === '|' || text === '>' || /^[|>][-+]?$/.test(text)) throw new YamlError(no, '複数行の文字列は扱いません')
  const plain = text.replace(/\s+#.*$/, '')
  if (plain === 'true') return true
  if (plain === 'false') return false
  if (plain === 'null' || plain === '~') return null
  if (/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(plain)) return Number(plain)
  return plain
}

const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', n: '\n', t: '\t', r: '\r', '/': '/' }

function doubleQuoted(text: string, no: number): string {
  let out = ''
  for (let i = 1; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\') {
      const next = text[i + 1]
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16))
        i += 5
        continue
      }
      const mapped = next === undefined ? undefined : ESCAPES[next]
      if (mapped === undefined) throw new YamlError(no, `扱えないエスケープ \\${next ?? ''} があります`)
      out += mapped
      i += 1
      continue
    }
    if (ch === '"') {
      const rest = text.slice(i + 1).trim()
      if (rest !== '' && !rest.startsWith('#')) throw new YamlError(no, '閉じた " の後ろに文字があります')
      return out
    }
    out += ch
  }
  throw new YamlError(no, '" が閉じていません')
}

function singleQuoted(text: string, no: number): string {
  let out = ''
  for (let i = 1; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === "'") {
      if (text[i + 1] === "'") {
        out += "'"
        i += 1
        continue
      }
      const rest = text.slice(i + 1).trim()
      if (rest !== '' && !rest.startsWith('#')) throw new YamlError(no, "閉じた ' の後ろに文字があります")
      return out
    }
    out += ch
  }
  throw new YamlError(no, "' が閉じていません")
}

/** 文字列を `"` で囲んで書く。中の `"` と `\` と改行はエスケープする */
export function quote(value: string): string {
  let out = '"'
  for (const ch of value) {
    if (ch === '"') out += '\\"'
    else if (ch === '\\') out += '\\\\'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (ch < ' ') out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
    else out += ch
  }
  return `${out}"`
}

/**
 * マップを yaml にする。キーはオブジェクトに入れた順に書く。
 * `undefined` のキーは書かない。
 */
export function stringifyYaml(value: YamlMap): string {
  const out: string[] = []
  writeMap(value, 0, out)
  return `${out.join('\n')}\n`
}

type Writable = YamlValue | undefined | readonly Writable[] | { readonly [key: string]: Writable }

function writeMap(value: { readonly [key: string]: Writable }, indent: number, out: string[], firstPrefix?: string): void {
  const pad = ' '.repeat(indent)
  let isFirst = true
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue
    const lead = isFirst && firstPrefix !== undefined ? firstPrefix : pad
    isFirst = false
    if (Array.isArray(item)) {
      if (item.length === 0) {
        out.push(`${lead}${key}: []`)
        continue
      }
      out.push(`${lead}${key}:`)
      writeList(item, indent + 2, out)
    } else if (item !== null && typeof item === 'object') {
      out.push(`${lead}${key}:`)
      writeMap(item as { readonly [key: string]: Writable }, indent + 2, out)
    } else {
      out.push(`${lead}${key}: ${scalarText(item as string | number | boolean | null)}`)
    }
  }
  if (isFirst && firstPrefix !== undefined) out.push(`${firstPrefix.trimEnd()} {}`)
}

function writeList(items: readonly Writable[], indent: number, out: string[]): void {
  const pad = ' '.repeat(indent)
  for (const item of items) {
    if (item === undefined) continue
    if (Array.isArray(item)) throw new Error('リストの中のリストは書けません')
    if (item !== null && typeof item === 'object') {
      writeMap(item as { readonly [key: string]: Writable }, indent + 2, out, `${pad}- `)
    } else {
      out.push(`${pad}- ${scalarText(item as string | number | boolean | null)}`)
    }
  }
}

function scalarText(value: string | number | boolean | null): string {
  if (typeof value === 'string') return quote(value)
  if (value === null) return 'null'
  return String(value)
}

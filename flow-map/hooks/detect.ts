/**
 * ツールの結果と作業ツリーの状態から、成果物の候補を拾う。
 */

export type DetectOptions = {
  /** 作業ツリーのルート(絶対パス、末尾の / なし) */
  root: string
  /** フローのファイルの置き場(ルートからの相対パス) */
  flowDirs: readonly string[]
  /** 成果物として拾う拡張子(小文字、. なし) */
  extensions: readonly string[]
}

/** `,` で区切った設定の値を、空を除いた並びにする */
export function splitList(value: string): string[] {
  return value
    .split(',')
    .map(part => part.trim())
    .filter(part => part !== '')
}

/** 設定の flow_dir を、ルートからの安全な相対パスの並びにする。使えないものは除く */
export function parseFlowDirs(value: string): string[] {
  const dirs = splitList(value)
    .map(dir => dir.replace(/\/+$/, '').replace(/^\.\//, ''))
    .filter(dir => dir !== '' && !dir.startsWith('/') && !dir.split('/').includes('..'))
  return dirs.length > 0 ? dirs : ['docs/flows']
}

export function parseExtensions(value: string): string[] {
  return splitList(value).map(ext => ext.replace(/^\./, '').toLowerCase())
}

/** 絶対パスがルートの下にあれば、ルートからの相対パスを返す */
export function relativeInRoot(path: string, root: string): string | undefined {
  const base = root.replace(/\/+$/, '')
  if (!path.startsWith(`${base}/`)) return undefined
  const rel = path.slice(base.length + 1)
  if (rel === '' || rel.split('/').includes('..')) return undefined
  return rel
}

/**
 * 計画・設計の文書か。フローが無いときに、書いたらフローを作る合図にする
 * (docs/superpowers/specs・plans の下の md、または名前に plan・design・計画・設計 を含む md)
 */
export function isPlanDoc(rel: string): boolean {
  if (!rel.toLowerCase().endsWith('.md')) return false
  if (rel.startsWith('docs/superpowers/specs/') || rel.startsWith('docs/superpowers/plans/')) return true
  const name = rel.slice(rel.lastIndexOf('/') + 1).toLowerCase()
  return /plan|design|計画|設計/.test(name)
}

export function isFlowFile(rel: string, flowDirs: readonly string[]): boolean {
  return rel.endsWith('.flow.yaml') && flowDirs.some(dir => rel.startsWith(`${dir}/`))
}

/** 成果物として拾う相対パスか(拡張子が一覧にあり、フローのファイルと .git の中を除く) */
export function isArtifactPath(rel: string, opts: Pick<DetectOptions, 'flowDirs' | 'extensions'>): boolean {
  if (rel.startsWith('.git/') || isFlowFile(rel, opts.flowDirs)) return false
  const name = rel.slice(rel.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return false
  return opts.extensions.includes(name.slice(dot + 1).toLowerCase())
}

export type WriteResult = { type?: unknown; filePath?: unknown; staged?: unknown }

/**
 * Write の結果から、新しく作ったファイルの相対パスを返す。
 * `realPath` はファイルのリンクを解いたパス(わからなければ filePath を使う)。
 */
export function fromWrite(result: WriteResult, realPath: string | undefined, opts: DetectOptions): string | undefined {
  if (result.type !== 'create' || result.staged === true || typeof result.filePath !== 'string') return undefined
  const rel = relativeInRoot(realPath ?? result.filePath, opts.root)
  if (rel === undefined || !isArtifactPath(rel, opts)) return undefined
  return rel
}

const PR_URL = /https?:\/\/[^\s"'<>]+\/pull\/[0-9]+/g

/** Bash の `gh pr create` の結果から、PR の URL を拾う */
export function prUrls(command: string, output: string): string[] {
  if (!/\bgh\s+pr\s+create\b/.test(command)) return []
  return [...new Set(output.match(PR_URL) ?? [])]
}

export type StatusChange = { path: string; state: string }

/** 作業ツリーの状態から、新しく増えたもの(未追跡と追加)のファイルとフォルダを分ける */
export function addedPaths(changes: readonly StatusChange[]): { files: string[]; dirs: string[] } {
  const files: string[] = []
  const dirs: string[] = []
  for (const change of changes) {
    if (change.state !== 'untracked' && change.state !== 'added') continue
    if (change.path.endsWith('/')) dirs.push(change.path.replace(/\/+$/, ''))
    else files.push(change.path)
  }
  return { files, dirs }
}

/**
 * 基準の後に増えたファイルのうち、成果物として拾うものを返す。
 * `exclude` は Write ですでに拾ったファイル。
 */
export function newArtifacts(
  baseline: readonly string[],
  current: readonly string[],
  opts: Pick<DetectOptions, 'flowDirs' | 'extensions'>,
  exclude: ReadonlySet<string> = new Set(),
): string[] {
  const before = new Set(baseline)
  return current.filter(path => !before.has(path) && !exclude.has(path) && isArtifactPath(path, opts))
}

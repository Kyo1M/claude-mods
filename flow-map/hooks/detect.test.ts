import { expect, test } from 'claude-code/testing'

import { addedPaths, fromWrite, isPlanDoc, newArtifacts, parseExtensions, parseFlowDirs, prUrls, relativeInRoot } from './detect'

const opts = { root: '/repo', flowDirs: ['docs/flows'], extensions: parseExtensions('md,pptx,docx,.PDF') }

test('新規の Write だけを、リポジトリの中の相対パスで拾う', () => {
  expect(fromWrite({ type: 'create', filePath: '/repo/docs/notes/m.md' }, undefined, opts)).toBe('docs/notes/m.md')
  expect(fromWrite({ type: 'create', filePath: '/repo/out/A.PDF' }, undefined, opts)).toBe('out/A.PDF')
})

test('既存の更新、リポジトリの外、一覧に無い拡張子、保留の書き込み、フローのファイルは拾わない', () => {
  expect(fromWrite({ type: 'update', filePath: '/repo/a.md' }, undefined, opts)).toBeUndefined()
  expect(fromWrite({ type: 'create', filePath: '/other/a.md' }, undefined, opts)).toBeUndefined()
  expect(fromWrite({ type: 'create', filePath: '/repository/a.md' }, undefined, opts)).toBeUndefined()
  expect(fromWrite({ type: 'create', filePath: '/repo/nb.py' }, undefined, opts)).toBeUndefined()
  expect(fromWrite({ type: 'create', filePath: '/repo/a.md', staged: true }, undefined, opts)).toBeUndefined()
  expect(fromWrite({ type: 'create', filePath: '/repo/docs/flows/x.flow.yaml' }, undefined, opts)).toBeUndefined()
  expect(fromWrite({ type: 'create', filePath: '/repo/.git/a.md' }, undefined, opts)).toBeUndefined()
})

test('リンクを解いたパスがあれば、それでルートの下かを見る', () => {
  expect(fromWrite({ type: 'create', filePath: '/tmp/x/a.md' }, '/repo/a.md', opts)).toBe('a.md')
})

test('作業ツリーの状態から、新しく増えたファイルとフォルダを分ける', () => {
  const split = addedPaths([
    { path: 'a.md', state: 'untracked' },
    { path: 'newdir/', state: 'untracked' },
    { path: 'b.md', state: 'modified' },
    { path: 'c.md', state: 'added' },
    { path: 'd.md', state: 'deleted' },
  ])
  expect(split).toEqual({ files: ['a.md', 'c.md'], dirs: ['newdir'] })
})

test('基準の後に増えたファイルのうち、一覧の拡張子だけを拾う', () => {
  const found = newArtifacts(['old.md'], ['old.md', 'new.pptx', 'new.py', 'docs/flows/x.flow.yaml', 'w.md'], opts, new Set(['w.md']))
  expect(found).toEqual(['new.pptx'])
})

test('gh pr create の結果から URL を拾う', () => {
  const out = 'Creating pull request\nhttps://github.com/Kyo1M/claude-mods/pull/7\n'
  expect(prUrls('gh pr create --title x --body y', out)).toEqual(['https://github.com/Kyo1M/claude-mods/pull/7'])
  expect(prUrls('cd repo && gh  pr create -f', out)).toEqual(['https://github.com/Kyo1M/claude-mods/pull/7'])
  expect(prUrls('gh pr view 7', out)).toEqual([])
})

test('設定の flow_dir は、相対パスの並びにし、使えないものを除く', () => {
  expect(parseFlowDirs('docs/flows, ./notes/flows/ ,/abs, ../up')).toEqual(['docs/flows', 'notes/flows'])
  expect(parseFlowDirs(' , ')).toEqual(['docs/flows'])
})

test('相対パスは、ルートの下だけ', () => {
  expect(relativeInRoot('/repo/', '/repo')).toBeUndefined()
  expect(relativeInRoot('/repo/a/../../x.md', '/repo')).toBeUndefined()
  expect(relativeInRoot('/repo/a/b.md', '/repo/')).toBe('a/b.md')
})

test('計画・設計の文書は、specs・plans の下の md と、名前に plan・design・計画・設計 を含む md', () => {
  expect(isPlanDoc('docs/superpowers/specs/2026-12-10-x.md')).toBe(true)
  expect(isPlanDoc('docs/superpowers/plans/x.md')).toBe(true)
  expect(isPlanDoc('analysis/turnover-design.md')).toBe(true)
  expect(isPlanDoc('docs/Plan.MD')).toBe(true)
  expect(isPlanDoc('docs/分析設計.md')).toBe(true)
  expect(isPlanDoc('docs/計画書.md')).toBe(true)
  expect(isPlanDoc('docs/notes.md')).toBe(false)
  expect(isPlanDoc('docs/design.pptx')).toBe(false)
})

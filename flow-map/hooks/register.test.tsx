import { describe, expect, mock, test } from 'claude-code/testing'
import type { Mounted, MountTarget, TestBody } from 'claude-code/testing'

import { applyMark, createFlow, readFlow, touchSession, writeFlow } from './flow'
import type { Flow } from './flow'
import { dataText, FRAME_VERSION, homeBase, pageBody, pageDir, parseData } from './page'
import { displayWidth } from './shimmer'
import { drawPane } from './view'

type On = Parameters<TestBody>[1]
type $ = Parameters<TestBody>[0]

const ROOT = '/repo'
const DIR = `${ROOT}/docs/flows`
const NOW = Date.UTC(2026, 11, 10, 1, 0)

function sample(title = '離職率の分析'): Flow {
  const made = createFlow(
    {
      name: 'attrition',
      title,
      goal: '離職率の要因を部会で説明できる',
      steps: [
        { id: 'design', title: '分析設計', done_when: '設計書の合意' },
        { id: 'nb', title: 'notebook', items: [{ id: 'q1', title: '離職率の推移' }, { id: 'q2', title: '部署別の比較' }] },
        { id: 'report', title: 'レポート' },
      ],
    },
    { now: '2026-12-10T09:00:00+09:00', session: 'old00000' },
  )
  if (!made.ok) throw new Error(made.reason)
  return made.flow
}

/** 本体の代わりに、ファイル・作業ツリー・会話の一覧を手元の値で答える */
function world(on: On) {
  const files = new Map<string, { text: string; version: number }>()
  let version = 1
  const state = {
    sessionId: 'sess1111-aaaa',
    messages: [] as unknown[],
    changes: [] as { path: string; state: 'untracked' | 'added' }[],
    /** 作業ツリーの状態を読めなくする */
    failStatus: false,
    tools: [] as string[],
    opened: [] as string[],
    focused: 0,
    copies: [] as string[],
    /** fs.stat の回数と、版を返さないか */
    stats: 0,
    /** fs.list の回数(接続の処理で置き場を読み直した回数) */
    listed: 0,
    /** 会話を読んだ回数(接続の処理のたびに読む) */
    messageReads: 0,
    /** ペインを閉じた回数 */
    closed: 0,
    noVersion: false,
    ran: [] as string[][],
    submitted: [] as { text: string; context?: readonly string[] }[],
    /** 読んだ直後に、ほかのセッションの書き込みを差し込む */
    afterRead: undefined as ((path: string) => void) | undefined,
    /** あれば、fs.read はこれが解けるまで返らない */
    readGate: undefined as Promise<void> | undefined,
    /** ifVersion 付きの書き込みの回数(外れた回を含む) */
    writes: 0,
    /** $.env.get("HOME") の答え */
    home: '/home/me' as string | undefined,
    /** この前置きのパスへの書き込みを失敗させる */
    failWriteUnder: undefined as string | undefined,
    failWriteError: 'EACCES',
    /** 開くコマンド(open)の終了コード */
    openExit: 0,
    toasts: [] as string[],
    /** git ls-files が新しいフォルダの中に並べるファイル */
    untrackedIn: {} as Record<string, string[]>,
  }
  const put = (path: string, text: string) => files.set(path, { text, version: version++ })
  const clock = mock.clock(on, { now: NOW })

  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.cwd', () => ({ value: ROOT }))
  on('session.id', () => ({ value: state.sessionId }))
  on('session.messages', () => {
    state.messageReads += 1
    return { value: state.messages as never }
  })
  on('session.machine', () => ({ value: { sysname: 'Darwin' } as never }))
  on('vcs.detect', () => ({ vcs: 'git', root: ROOT, mainRoot: null, revision: null, branch: 'main', defaultBranch: 'main', remote: null }))
  on('vcs.status', () => {
    if (state.failStatus) throw new Error('git status failed')
    return { changes: state.changes, unpublished: 0 }
  })
  on('fs.stat', (_, e) => {
    // 数えるのはリポジトリの中だけ(全体図のページの確認は数えない)
    if (e.path.startsWith(ROOT)) state.stats += 1
    const file = files.get(e.path)
    if (file) return { value: { kind: 'file', size: file.text.length, mtimeMs: 0, isLink: false, ...(state.noVersion ? {} : { version: file.version }), realPath: e.path } }
    if ([...files.keys()].some(p => p.startsWith(`${e.path}/`))) return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } }
    throw new Error(`ENOENT ${e.path}`)
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', async (_, e) => {
    if (state.readGate) await state.readGate
    const file = files.get(e.path)
    if (!file) throw new Error(`ENOENT ${e.path}`)
    const hook = state.afterRead
    state.afterRead = undefined
    hook?.(e.path)
    return { value: file.text }
  })
  on('fs.list', (_, e) => {
    state.listed += 1
    const names = new Map<string, 'file' | 'dir'>()
    for (const p of files.keys()) {
      if (!p.startsWith(`${e.path}/`)) continue
      const rest = p.slice(e.path.length + 1)
      const slash = rest.indexOf('/')
      names.set(slash < 0 ? rest : rest.slice(0, slash), slash < 0 ? 'file' : 'dir')
    }
    return { value: [...names].map(([name, kind]) => ({ name, kind, size: 0, mtimeMs: 0, isLink: false })) }
  })
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? state.home : undefined }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: '/plugin-data' } }))
  on('fs.write', (_, e) => {
    if (state.failWriteUnder && e.path.startsWith(state.failWriteUnder)) throw new Error(`${state.failWriteError} ${e.path}`)
    const file = files.get(e.path)
    if (e.ifVersion !== undefined) {
      state.writes += 1
      const current = file?.version ?? 0
      if (current !== e.ifVersion) return { value: { isSet: false, version: current } }
      put(e.path, e.text)
      return { value: { isSet: true, version: files.get(e.path)?.version ?? 0 } }
    }
    put(e.path, e.text)
    return { value: undefined }
  })
  on('tool.register', (_, e) => {
    state.tools.push(e.name)
    return { value: { tool: `mcp__flow-map__${e.name}` } }
  })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', (_, e) => {
    state.opened.push(e.id)
    if (e.focus === true) state.focused += 1
    return { value: { isPlaced: true } }
  })
  on('ui.close', () => {
    state.closed += 1
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    if (e.text) state.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.scroll', () => ({}))
  on('ui.copy', (_, e) => {
    state.copies.push(e.text)
    return { value: { isCopied: true } }
  })
  on('process.run', (_, e) => {
    state.ran.push([...e.argv])
    const dir = e.argv[0] === 'git' ? e.argv[e.argv.length - 1] : undefined
    const stdout = dir ? (state.untrackedIn[dir] ?? []).map(f => `${f}\0`).join('') : ''
    const exitCode = e.argv[0] === 'open' ? state.openExit : 0
    return { value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } as never }
  })
  on('tool.call', { tool: 'Write' }, (_, e) => {
    const path = String((e as { file_path?: unknown }).file_path)
    const isNew = !files.has(path)
    put(path, String((e as { content?: unknown }).content ?? ''))
    return { result: { type: isNew ? 'create' : 'update', filePath: path } } as never
  })
  on('tool.call', { tool: 'Edit' }, (_, e) => {
    const path = String((e as { file_path?: unknown }).file_path)
    return { result: { filePath: path, oldString: '', newString: '', originalFile: files.get(path)?.text ?? '', structuredPatch: [], userModified: false, replaceAll: false } } as never
  })
  on('prompt.submit', (_, e) => {
    state.submitted.push({ text: e.text, context: e.context })
    return { text: e.text, context: e.context }
  })
  on('prompt.context', (_, e) => ({ blocks: e.blocks }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const flowAt = (name: string): Flow => {
    const file = files.get(`${DIR}/${name}.flow.yaml`)
    if (!file) throw new Error(`no flow ${name}`)
    const read = readFlow(file.text)
    if (!read.ok) throw new Error(read.reason)
    return read.flow
  }
  return { files, put, state, clock, flowAt }
}

type World = ReturnType<typeof world>

/** 会話を始める。読めないファイルの読み直しは時計を進めて待つ */
async function start($: $, w: World) {
  const started = $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await w.clock.advance(300)
  await started
}

const band = (bodyColumns = 120, isWorking = false) =>
  ({
    plugin: 'flow-map',
    surface: 'terminal',
    component: 'AbovePrompt',
    requestId: 'band',
    props: { isWorking, bodyColumns, hasSurvey: false, maxRows: 3 },
  }) as never

const pane = (bodyColumns = 100, bodyRows = 40, isFullscreen = true): MountTarget<'terminal', 'Pane'> =>
  ({
    plugin: 'flow-map',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'flow-map',
    props: { title: 'flow', isFocused: false, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows }, view: {} },
    viewport: { isFullscreen, columns: 160, rows: 50 },
  }) as unknown as MountTarget<'terminal', 'Pane'>

const mark = ($: $, input: Record<string, unknown>) => $.tool.call({ tool: 'mcp__flow-map__flow_mark', ...input } as never)
const set = ($: $, input: Record<string, unknown>) => $.tool.call({ tool: 'mcp__flow-map__flow_set', ...input } as never)
const resultText = (result: unknown) => String((result as { result?: unknown }).result ?? '')
const submit = ($: $, text: string) => $.prompt.submit({ text, wait: false } as never) as Promise<{ text: string; context?: readonly string[] }>
const turn = async ($: $, w: World) => {
  await $.turn.start({ text: 'x', turnId: 't' } as never)
  await w.clock.settle()
}
const endTurn = async ($: $, w: World) => {
  await $.turn.complete({ turnId: 't', reason: 'answer', answer: '', durationMs: 1, isAborted: false } as never)
  await w.clock.settle()
}
const glows = async (ui: { findAll: (q: { type: string }) => Promise<readonly { props: Record<string, unknown> }[]> }) =>
  (await ui.findAll({ type: 'Client' })).map(c => {
    const props = c.props.props as { active?: boolean; working?: boolean }
    return props.active ?? props.working
  })

describe('接続', () => {
  test('フローのファイルが無いリポジトリでは何も出さない', async ($, on) => {
    const w = world(on)
    await start($, w)
    const ui = await $.ui.mount(band())
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join('')).toBe('engine')
    await ui.unmount()
  })

  test('進行中のフローが 1 件なら接続し、ファイルには書かない', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    const before = w.files.get(`${DIR}/attrition.flow.yaml`)?.version
    await start($, w)
    const ui = await $.ui.mount(band())
    const text = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')
    expect(text).toContain('分析設計')
    expect(text).toContain('いま:')
    expect(w.files.get(`${DIR}/attrition.flow.yaml`)?.version).toBe(before)
    expect(w.state.tools).toEqual(['flow_set', 'flow_mark'])
    await ui.unmount()
  })

  test('進行中のフローが複数なら、選ぶように出す', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/a.flow.yaml`, writeFlow(sample('A')))
    w.put(`${DIR}/b.flow.yaml`, writeFlow(sample('B')))
    await start($, w)
    const ui = await $.ui.mount(band())
    expect((await ui.find({ type: 'Text' }))?.text).toBe('フロー 2件 (/flow で選ぶ)')
    await ui.unmount()
  })

  test('/flow off は、進行中のフローがあっても接続しない', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    await $.command.run({ command: 'flow', args: 'off' } as never)
    await start($, w)
    const ui = await $.ui.mount(band())
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join('')).toBe('engine')
    await ui.unmount()
  })

  test('読めないファイルは、行と理由を出し、書かない', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, 'version: 1\ntitle: "x\n')
    await start($, w)
    await w.clock.advance(500)
    const ui = await $.ui.mount(band())
    expect((await ui.find({ type: 'Text' }))?.text).toMatch(/^フローを読めません: docs\/flows\/attrition\.flow\.yaml:2 /)
    const result = await mark($, { event: 'start', target: 'q1' })
    expect(resultText(result)).toContain('受け付けませんでした')
    expect(w.files.get(`${DIR}/attrition.flow.yaml`)?.text).toBe('version: 1\ntitle: "x\n')
    await ui.unmount()
  })

})

describe('申告', () => {
  test('最初の申告でセッションを 1 回だけ記録し、ファイルと 1 行表示を更新する', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    const ui = await $.ui.mount(band())
    expect(resultText(await mark($, { event: 'start', target: 'q1' }))).toContain('受け付けました')
    expect(resultText(await mark($, { event: 'start', target: 'missing', branch: { title: '3月の欠損の調査', from: 'q1' } }))).toContain('現在の行: ↳ 3月の欠損の調査')
    const flow = w.flowAt('attrition')
    expect(flow.current).toBe('missing')
    expect(flow.sessions.map(s => s.id)).toEqual(['old00000', 'sess1111'])
    expect(flow.log.filter(l => l.event === 'session')).toHaveLength(2)
    const text = (await ui.findAll({ type: 'Client' })).map(c => (c.props.props as { text: string }).text)
    expect(text).toEqual(['3月の欠損の調査'])
    const line = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')
    expect(line).toContain(' · 枝 1')
    expect(line).toContain('↳ ')
    expect(line).not.toContain('離職率の推移')
    await ui.unmount()
  })

  test('done は成果物も理由も無いと受け付けない', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    await mark($, { event: 'start', target: 'design' })
    expect(resultText(await mark($, { event: 'done', target: 'design' }))).toContain('受け付けませんでした')
    expect(w.flowAt('attrition').steps[0]?.status).toBe('doing')
  })

  test('ほかのセッションの書き込みと重なったら、読み直して当て直す', async ($, on) => {
    const w = world(on)
    const path = `${DIR}/attrition.flow.yaml`
    w.put(path, writeFlow(sample()))
    await start($, w)
    // 申告で読んだ直後に、ほかのセッションが題を直して書いた(版が進む)
    w.state.afterRead = () => {
      const other = readFlow(w.files.get(path)?.text ?? '')
      if (!other.ok) throw new Error('read')
      w.put(path, writeFlow({ ...other.flow, title: '離職率の分析(改)' }))
    }
    expect(resultText(await mark($, { event: 'start', target: 'q1' }))).toContain('受け付けました')
    const flow = w.flowAt('attrition')
    expect(flow.title).toBe('離職率の分析(改)')
    expect(flow.current).toBe('q1')
    expect(w.state.writes).toBe(2)
  })

  test('flow_set でフローを作ると、ファイルを作って接続する', async ($, on) => {
    const w = world(on)
    await start($, w)
    const result = await set($, { name: 'churn', title: '解約の分析', goal: '判断に使える', steps: [{ id: 'a', title: '設計' }, { id: 'b', title: '集計' }] })
    expect(resultText(result)).toContain('docs/flows/churn.flow.yaml を作り')
    expect(w.flowAt('churn').title).toBe('解約の分析')
    expect(resultText(await set($, { name: 'churn', title: 'x', goal: '判断に使える', steps: [{ id: 'a', title: 'x' }] }))).toContain('受け付けました')
  })
})

test('/flow init の後、Claude が質問を返してターンを終えても、ツールを残して作成中のままにする', async ($, on) => {
  const w = world(on)
  await start($, w)
  await $.command.run({ command: 'flow', args: 'init docs/plan.md' } as never)
  await endTurn($, w)
  const ui = await $.ui.mount(band())
  expect((await ui.find({ type: 'Text' }))?.text).toBe('フローを作成中 (/flow init)')
  await ui.unmount()
  // 次のターンで答えを受けて作れる
  expect(resultText(await set($, { name: 'plan', title: '計画', goal: '判断に使える', steps: [{ id: 'a', title: '設計' }] }))).toContain('docs/flows/plan.flow.yaml を作り')
})

test('既存のフローがあっても、/flow init の間はターンの終わりに接続し直さない', async ($, on) => {
  const w = world(on)
  w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
  await start($, w)
  await $.command.run({ command: 'flow', args: 'init' } as never)
  await endTurn($, w)
  expect(resultText(await set($, { name: 'second', title: '2本目', goal: '判断に使える', steps: [{ id: 'a', title: '設計' }] }))).toContain('docs/flows/second.flow.yaml を作り')
})

test('読めなくなったファイルが直ったら、ターンの終わりに戻る', async ($, on) => {
  const w = world(on)
  const path = `${DIR}/attrition.flow.yaml`
  const good = writeFlow(sample())
  w.put(path, good)
  await start($, w)
  w.put(path, `${good}<<<<<<< HEAD\n`)
  const marked = mark($, { event: 'start', target: 'q1' })
  await w.clock.advance(300)
  expect(resultText(await marked)).toContain('受け付けませんでした')
  const broken = await $.ui.mount(band())
  expect((await broken.find({ type: 'Text' }))?.text).toMatch(/^フローを読めません/)
  await broken.unmount()
  w.put(path, good)
  await endTurn($, w)
  expect(resultText(await mark($, { event: 'start', target: 'q1' }))).toContain('受け付けました')
})

test('保存した接続先は、進行中のフローが複数あっても優先する', async ($, on) => {
  const w = world(on)
  w.put(`${DIR}/a.flow.yaml`, writeFlow(sample('A')))
  w.put(`${DIR}/b.flow.yaml`, writeFlow(sample('B')))
  await start($, w)
  await $.command.run({ command: 'flow', args: 'b' } as never)
  await start($, w)
  const context = await $.prompt.context({ blocks: [] })
  expect(context.blocks[0]?.text).toContain('docs/flows/b.flow.yaml')
})

test('フローが無いリポジトリでは、ツールも Claude 向けの文も出さない', async ($, on) => {
  const w = world(on)
  await start($, w)
  expect(w.state.tools).toEqual([])
  expect((await $.prompt.context({ blocks: [] })).blocks).toEqual([])
  expect((await submit($, 'こんにちは')).context ?? []).toEqual([])
})

test('/clear の後に、新しい会話として探し直して接続する', async ($, on) => {
  const w = world(on)
  await start($, w)
  // 最初の会話の時点ではフローが無く、/clear の前にほかのセッションが作った
  w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
  await $.session.end({ reason: 'clear', sessionId: w.state.sessionId, resume: {} } as never)
  await w.clock.advance(600)
  expect((await $.prompt.context({ blocks: [] })).blocks.map(b => b.name)).toEqual(['flowMap'])
})

describe('自動検出', () => {
  test('最初の申告の前は成果物を拾わず、後はこのセッションの現在地の枝に付ける', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    w.state.changes = [{ path: 'out/before.md', state: 'untracked' }]
    await turn($, w)
    await endTurn($, w)
    expect(w.flowAt('attrition').log.filter(l => l.event === 'artifact')).toHaveLength(0)

    await mark($, { event: 'start', target: 'q1' })
    await mark($, { event: 'start', target: 'missing', branch: { title: '欠損の調査', from: 'q1' } })
    await endTurn($, w)
    w.state.changes = [
      { path: 'out/before.md', state: 'untracked' },
      { path: 'out/missing.md', state: 'untracked' },
      { path: 'docs/flows/attrition.flow.yaml', state: 'untracked' },
    ]
    await turn($, w)
    await endTurn($, w)
    const flow = w.flowAt('attrition')
    expect(flow.steps[1]?.items[0]?.artifacts).toEqual([])
    expect(flow.steps.find(s => s.id === 'missing')?.artifacts).toEqual([{ path: 'out/missing.md', auto: true }])
  })
})

describe('自動検出(続き)', () => {
  test('枝の項目で作業しているときは、その項目にだけ付ける', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    await mark($, { event: 'start', target: 'q1' })
    await set($, { steps: [{ id: 'alt', title: '別案', from: 'q1', items: [{ id: 'alt-a', title: '表' }] }] })
    await mark($, { event: 'start', target: 'alt-a' })
    await endTurn($, w)
    await turn($, w)
    w.state.changes = [{ path: 'out/alt.md', state: 'untracked' }]
    await endTurn($, w)
    const flow = w.flowAt('attrition')
    const alt = flow.steps.find(s => s.id === 'alt')
    expect(alt?.items[0]?.artifacts).toEqual([{ path: 'out/alt.md', auto: true }])
    expect([alt?.artifacts, flow.steps[1]?.items[0]?.artifacts]).toEqual([[], []])
  })

  test('現在地が変わったターンで作業ツリーを読めなかったときは、次のターンでも付けずに申告を頼む', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    await mark($, { event: 'start', target: 'q1' })
    await mark($, { event: 'start', target: 'alt', branch: { title: '別案', from: 'q1' } })
    await endTurn($, w)
    await turn($, w)
    w.state.changes = [{ path: 'out/alt.md', state: 'untracked' }]
    await mark($, { event: 'done', target: 'alt', note: '採らない' })
    w.state.failStatus = true
    await endTurn($, w)
    w.state.failStatus = false
    await turn($, w)
    await endTurn($, w)
    expect(w.flowAt('attrition').log.filter(l => l.event === 'artifact')).toEqual([])
    expect(((await submit($, '続けて')).context ?? []).join('\n')).toContain('out/alt.md')
  })

  test('現在地が空のときに Write で作ったファイルは、次のプロンプトで Claude に申告を頼む。/flow off で取り消す', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    await set($, { title: '離職率の分析(2)' })
    await $.tool.call({ tool: 'Write', file_path: `${ROOT}/out/a.md`, content: 'x' } as never)
    await w.clock.settle()
    const next = await submit($, '続けて')
    expect((next.context ?? []).join('\n')).toContain('out/a.md')

    await $.tool.call({ tool: 'Write', file_path: `${ROOT}/out/b.md`, content: 'x' } as never)
    await w.clock.settle()
    await $.command.run({ command: 'flow', args: 'off' } as never)
    expect((await submit($, '別件')).context ?? []).toEqual([])
  })

  test('gh pr create の出力の PR を、現在の行に付ける', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: 'https://github.com/o/r/pull/12\n', stderr: '', interrupted: false } }) as never)
    await start($, w)
    await mark($, { event: 'start', target: 'q1' })
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' } as never)
    await w.clock.settle()
    expect(w.flowAt('attrition').steps[1]?.items[0]?.artifacts).toEqual([{ url: 'https://github.com/o/r/pull/12', auto: true }])
  })

  test('新しいフォルダの中は、.gitignore の対象を除いて拾う', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    await mark($, { event: 'start', target: 'q1' })
    await endTurn($, w)
    await turn($, w)
    w.state.changes = [{ path: 'out/', state: 'untracked' }]
    w.state.untrackedIn = { out: ['out/report.md'] }
    await endTurn($, w)
    expect(w.flowAt('attrition').steps[1]?.items[0]?.artifacts).toEqual([{ path: 'out/report.md', auto: true }])
  })
})

describe('Claude への伝え方', () => {
  test('会話の始まりでは、現在地を要約で伝える', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    const context = await $.prompt.context({ blocks: [] })
    expect(context.blocks[0]?.text).toContain('docs/flows/attrition.flow.yaml')
    const first = await submit($, 'こんにちは')
    expect(first.context ?? []).toEqual([])
  })

  test('途中で /flow <名前> で接続したら、その応答で現在地を伝える', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/a.flow.yaml`, writeFlow(sample('A')))
    w.put(`${DIR}/b.flow.yaml`, writeFlow(sample('B')))
    await start($, w)
    const answer = await $.command.run({ command: 'flow', args: 'b' } as never)
    expect((answer as { context?: string[] }).context?.[0]).toContain('B')
    expect(w.state.opened).toEqual(['flow-map'])
  })

  test('ほかのセッションがファイルを変えたら、次のプロンプトで伝える', async ($, on) => {
    const w = world(on)
    const path = `${DIR}/attrition.flow.yaml`
    w.put(path, writeFlow(sample()))
    await start($, w)
    await $.prompt.context({ blocks: [] })
    await mark($, { event: 'start', target: 'q1' })
    const other = readFlow(w.files.get(path)?.text ?? '')
    if (!other.ok) throw new Error('read')
    w.put(path, writeFlow({ ...other.flow, current: 'q2', steps: other.flow.steps.map(s => (s.id === 'nb' ? { ...s, items: s.items.map(i => (i.id === 'q2' ? { ...i, status: 'doing' as const } : i)) } : s)) }))
    const next = await submit($, '続けて')
    expect((next.context ?? []).join('\n')).toContain('部署別の比較')
  })

  test('5 ターン申告が無ければ、1 回だけ促す', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    await mark($, { event: 'start', target: 'q1' })
    await endTurn($, w)
    for (let i = 0; i < 5; i += 1) {
      await turn($, w)
      await endTurn($, w)
    }
    const first = await submit($, 'a')
    expect((first.context ?? []).join('\n')).toContain('flow_mark')
    const second = await submit($, 'b')
    expect(second.context ?? []).toEqual([])
  })
})

describe('表示', () => {
  test('光はターンの実行中だけ流れる', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    await mark($, { event: 'start', target: 'q1' })
    const idle = await $.ui.mount(band(120, false))
    expect(await glows(idle)).toEqual([false])
    await idle.unmount()
    const busy = await $.ui.mount(band(120, true))
    expect(await glows(busy)).toEqual([true])
    await busy.unmount()

    const ui = await $.ui.mount(pane())
    expect(await glows(ui)).toEqual([false])
    await turn($, w)
    expect(await glows(ui)).toEqual([true])
    await endTurn($, w)
    expect(await glows(ui)).toEqual([false])
    await ui.unmount()
  })

  test('fullscreen では、接続したフローのペインを 1 回だけ自動で開く', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    const fullscreen = { ...(band() as object), viewport: { isFullscreen: true, columns: 160, rows: 50 } } as never
    const first = await $.ui.mount(fullscreen)
    expect((await first.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('いま:')
    await first.unmount()
    const second = await $.ui.mount(fullscreen)
    await second.unmount()
    await w.clock.settle()
    expect(w.state.opened).toEqual(['flow-map'])
  })

  test('ペインの成果物のボタンでファイルを開く', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    await mark($, { event: 'start', target: 'q1' })
    await mark($, { event: 'artifact_add', target: 'q1', artifacts: [{ path: 'out/trend.md' }] })
    const ui = await $.ui.mount(pane())
    await ui.post({ type: 'select', id: 'nb' }, { in: 'graph' })
    await ui.press({ key: 'art:q1:0' })
    await w.clock.settle()
    expect(w.state.ran).toEqual([['open', `${ROOT}/out/trend.md`]])
    await ui.unmount()
  })

  test('ターミナル以外では 1 行表示を出さない', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    const ui = await $.ui.mount({ ...(band() as object), surface: 'desktop' } as never)
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join('')).toBe('engine')
    await ui.unmount()
  })
})

// ---------------------------------------------------------------- ペインの図

function wide(): Flow {
  const made = createFlow(
    {
      name: 'attrition',
      title: '離職率の分析',
      goal: '離職率の要因を部会で説明できる',
      steps: [
        { id: 'plan', title: '計画' },
        { id: 'design', title: '分析設計' },
        { id: 'nb', title: 'notebook', items: [{ id: 'q1', title: '対象の基本情報' }, { id: 'q2', title: '離職率の推移' }] },
        { id: 'report', title: 'レポート' },
        { id: 'share', title: '共有' },
      ],
    },
    { now: '2026-12-10T09:00:00+09:00', session: 'old00000' },
  )
  if (!made.ok) throw new Error(made.reason)
  return made.flow
}

type Ui = Mounted<'terminal', 'Pane'>

/** 図の部品が描いた行(1 行目は外の工程の数) */
const graphLines = async (ui: Ui) => (await ui.findAll({ type: 'Text', in: 'graph' })).filter(t => t.props.wrap === 'truncate-end').map(t => t.text)
const paneText = async (ui: Ui) => (await ui.findAll({ type: 'Text' })).map(t => t.text).join('\n')
const graphProps = async (ui: Ui) => {
  const client = (await ui.findAll({ type: 'Client' })).find(c => c.key === 'graph')
  return client?.props as { height: number; props: { move: { seq: number; kind: string; step?: string }; selected: string | null; working: boolean } } | undefined
}
const drag = async (ui: Ui, from: [number, number], to: [number, number]) => {
  await ui.pointer({ type: 'down', x: from[0], y: from[1], button: 'left' })
  await ui.pointer({ type: 'move', x: to[0], y: to[1], button: 'left' })
  await ui.pointer({ type: 'up', x: to[0], y: to[1], button: 'left' })
}
const click = async (ui: Ui, at: [number, number]) => {
  await ui.pointer({ type: 'down', x: at[0], y: at[1], button: 'left' })
  await ui.pointer({ type: 'up', x: at[0], y: at[1], button: 'left' })
}

/** 計画・分析設計を終え、q2 を始めたフローに接続する */
async function started($: $, w: World) {
  w.put(`${DIR}/attrition.flow.yaml`, writeFlow(wide()))
  await start($, w)
  await mark($, { event: 'done', target: 'plan', note: 'plan.md' })
  await mark($, { event: 'done', target: 'design', note: '合意' })
  await mark($, { event: 'start', target: 'q2' })
}

describe('ペインの図', () => {
  test('開いたときは現在地の工程を中央にし、外の工程の数を 1 行目に出す', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(40, 20))
    const lines = await graphLines(ui)
    expect(lines[0]).toMatch(/^◀ \+1 +\+1 ▶$/)
    expect(lines.join('\n')).toContain('◐ notebook')
    await ui.unmount()
  })

  test('図の行数は、ペインの行数の 6 割で 6 行を残し、図の中身が少なければ中身の行数まで縮める', async ($, on) => {
    const w = world(on)
    await started($, w)
    // 中身は 外の工程の行 1 + 工程の箱 6 行
    for (const [rows, height] of [
      [38, 7],
      [13, 7],
      [11, 5],
      [8, 4],
    ] as const) {
      const ui = await $.ui.mount(pane(60, rows))
      expect((await graphProps(ui))?.height).toBe(height)
      await ui.unmount()
    }
    // 枝を分けると、その箱の分だけ伸びる(枝の箱は、折り返した題の 2 行と上下の線)
    await mark($, { event: 'start', target: 'missing', branch: { title: '3月の欠損の調査', from: 'q2' } })
    const ui = await $.ui.mount(pane(60, 38))
    expect((await graphProps(ui))?.height).toBe(11)
    await ui.unmount()
  })

  test('ドラッグで図が動き、注目の工程が [次 ▶] の基準になる', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(40, 20))
    await drag(ui, [30, 3], [6, 3])
    expect((await graphLines(ui)).join('\n')).toContain('○ レポート')
    await ui.press({ key: 'move:next' })
    expect((await graphProps(ui))?.props.move).toMatchObject({ kind: 'step', step: 'share' })
    await ui.unmount()
  })

  test('1 セル以内の動きは押す操作になり、箱を押すと下の領域が詳細になり、[経路へ] で戻る', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(40, 20))
    const before = await graphLines(ui)
    await drag(ui, [20, 2], [21, 3])
    expect(await graphLines(ui)).toEqual(before)
    expect(await paneText(ui)).toContain('詳細: notebook')
    expect(await paneText(ui)).toContain('対象の基本情報')
    expect((await graphProps(ui))?.props.selected).toBe('nb')
    await ui.press({ key: 'back' })
    expect(await paneText(ui)).toContain('── 経路')
    // 何も無いところを押しても戻る
    await click(ui, [20, 2])
    await click(ui, [20, 15])
    expect(await paneText(ui)).not.toContain('詳細:')
    await ui.unmount()
  })

  test('通し番号が変わったときだけ図を動かし、同じ現在地の読み直しではドラッグした位置を保つ', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(40, 20))
    await drag(ui, [30, 3], [6, 3])
    const dragged = await graphLines(ui)
    await mark($, { event: 'artifact_add', target: 'q2', artifacts: [{ path: 'out/a.md' }] })
    expect(await graphLines(ui)).toEqual(dragged)
    const seq = (await graphProps(ui))?.props.move.seq ?? 0
    await ui.press({ key: 'move:current' })
    await ui.press({ key: 'move:current' })
    expect((await graphProps(ui))?.props.move).toMatchObject({ seq: seq + 2, kind: 'current' })
    expect((await graphLines(ui))[0]).toMatch(/^◀ \+1 +\+1 ▶$/)
    await ui.press({ key: 'move:down' })
    expect((await graphProps(ui))?.props.move).toMatchObject({ kind: 'scroll' })
    await ui.unmount()
  })

  test('現在地が空の間は、ほかのセッションが工程を終えても、ドラッグした位置を保つ', async ($, on) => {
    const w = world(on)
    await started($, w)
    await mark($, { event: 'done', target: 'q2', note: 'x' })
    const ui = await $.ui.mount(pane(40, 20))
    await drag(ui, [4, 3], [34, 3])
    const head = (await graphLines(ui))[0]
    const other = { now: '2026-12-10T11:00:00+09:00', session: 'other000' }
    const done = applyMark(touchSession(w.flowAt('attrition'), other), { event: 'done', target: 'q1', note: 'y' }, other)
    if (!done.ok) throw new Error(done.reason)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(done.flow))
    await w.clock.advance(3000)
    expect(w.flowAt('attrition').steps.find(s => s.id === 'nb')?.status).toBe('done')
    expect((await graphLines(ui))[0]).toBe(head)
    await ui.unmount()
  })

  test('同じ工程の中で現在の行が変わったときも、現在地に寄せ直す', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(40, 20))
    await drag(ui, [30, 3], [6, 3])
    expect((await graphLines(ui))[0]).not.toMatch(/^◀ \+1 +\+1 ▶$/)
    await mark($, { event: 'start', target: 'q1' })
    expect((await graphLines(ui))[0]).toMatch(/^◀ \+1 +\+1 ▶$/)
    await ui.unmount()
  })

  test('ペインを開いたまま、同じ工程を持つ別のフローに接続し直すと、現在地に寄せる', async ($, on) => {
    const w = world(on)
    await started($, w)
    w.put(`${DIR}/other.flow.yaml`, writeFlow({ ...w.flowAt('attrition'), title: '別の分析' }))
    const ui = await $.ui.mount(pane(40, 20))
    await drag(ui, [30, 3], [6, 3])
    await $.command.run({ command: 'flow', args: 'other' } as never)
    expect(await paneText(ui)).toContain('別の分析')
    expect((await graphLines(ui))[0]).toMatch(/^◀ \+1 +\+1 ▶$/)
    await ui.unmount()
  })

  test('枝に入ると現在地に寄せ、枝の箱の全体が図に入る。枝を終えると、本流の行に戻って寄せる', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(40, 16))
    await drag(ui, [30, 3], [6, 3])
    await mark($, { event: 'start', target: 'missing', branch: { title: '3月の欠損の調査', from: 'q2' } })
    const lines = (await graphLines(ui)).join('\n')
    expect(lines).toContain('◐ 3月の欠損の調')
    expect(lines).toMatch(/╰─+╯\s*$/)
    // 枝を終えたときも現在地(工程の箱)に寄せる
    await drag(ui, [30, 3], [6, 3])
    await mark($, { event: 'done', target: 'missing', note: '除外' })
    expect((await graphLines(ui))[0]).toMatch(/^◀ \+1 +\+1 ▶$/)
    await ui.unmount()
  })

  test('[◀ 前]・[▲] も図を動かす指示を出し、続けて押すと通し番号がその回数だけ進む', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(40, 20))
    const seq = (await graphProps(ui))?.props.move.seq ?? 0
    await ui.press({ key: 'move:prev' })
    expect((await graphProps(ui))?.props.move).toMatchObject({ seq: seq + 1, kind: 'step', step: 'design' })
    await ui.press({ key: 'move:up' })
    await ui.press({ key: 'move:up' })
    expect((await graphProps(ui))?.props.move).toMatchObject({ seq: seq + 3, kind: 'scroll' })
    await ui.unmount()
  })

  test('図の上のホイールは図を横に動かし、下の領域の上のホイールは下の領域を送る', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(40, 20))
    const before = await graphLines(ui)
    const seq = (await graphProps(ui))?.props.move.seq ?? 0
    const wheel = (row: number, by: number) =>
      $.ui.scroll({ component: 'Pane', requestId: 'flow-map', offset: 0, by, bodyRows: 20, contentRows: 40, origin: { kind: 'person' }, pointer: { column: 10, row } } as never)
    // 図は見出しの 2 行の下から
    await wheel(4, 3)
    expect((await graphProps(ui))?.props.move).toMatchObject({ seq: seq + 1, kind: 'pan', columns: 12 })
    expect(await graphLines(ui)).not.toEqual(before)
    await wheel(1, 3)
    await wheel(18, 3)
    expect((await graphProps(ui))?.props.move.seq).toBe(seq + 1)
    await ui.unmount()
  })

  test('[閉じる] でペインだけを閉じ、接続は保つ', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(60, 20))
    expect((await ui.find({ key: 'close' }))?.props.hotkey).toBe('q')
    await ui.press({ key: 'close' })
    await ui.unmount()
    expect(w.state.closed).toBe(1)
    const line = await $.ui.mount(band())
    expect((await line.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('いま:')
    await line.unmount()
  })

  test('図の部品とボタンを押すと、ペインにキーを渡す。[閉じる] では渡さない', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(60, 20))
    const focused = () => w.state.focused
    let before = focused()
    await ui.post({ type: 'select', id: 'nb', by: 'person' }, { in: 'graph' })
    expect(focused()).toBe(before + 1)
    before = focused()
    await ui.press({ key: 'back' })
    expect(focused()).toBe(before + 1)
    before = focused()
    await ui.post({ type: 'select', id: null, by: 'person' }, { in: 'graph' })
    expect(focused()).toBe(before + 1)
    before = focused()
    await ui.post({ type: 'focus', step: 'nb', by: 'person' }, { in: 'graph' })
    expect(focused()).toBe(before + 1)
    before = focused()
    await ui.post({ type: 'press', by: 'person' }, { in: 'graph' })
    expect(focused()).toBe(before + 1)
    // 図の部品が自分で送る知らせ(描き始めたとき・現在地が変わったとき)では渡さない
    before = focused()
    await ui.post({ type: 'focus', step: 'nb' }, { in: 'graph' })
    expect(focused()).toBe(before)
    before = focused()
    await ui.press({ key: 'move:next' })
    expect(focused()).toBe(before + 1)
    before = focused()
    await ui.press({ key: 'close' })
    expect(focused()).toBe(before)
    await ui.unmount()
  })

  test('選んでいた箱が無くなっても [経路へ] で戻れる', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(40, 20))
    await ui.post({ type: 'select', id: 'no-such-box' }, { in: 'graph' })
    await ui.press({ key: 'back' })
    expect(await paneText(ui)).toContain('── 経路')
    await ui.unmount()
  })

  test('一時的に無かったファイルが戻ったときは、選んでいる箱を保つ', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(40, 20))
    await ui.post({ type: 'select', id: 'nb' }, { in: 'graph' })
    const path = `${DIR}/attrition.flow.yaml`
    const text = w.files.get(path)?.text ?? ''
    w.files.delete(path)
    await w.clock.advance(3000)
    w.put(path, text)
    await w.clock.advance(3000)
    expect(await paneText(ui)).toContain('詳細: notebook')
    await ui.unmount()
  })

  test('ターンの実行中だけ光のコマが進み、ウィンドウが前面に無いときと動きを減らす設定では止まる', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(40, 20))
    const colors = async () => (await ui.findAll({ type: 'Text', in: 'graph' })).map(t => t.props.color).join(',')
    const idle = await colors()
    await ui.advance(500)
    expect(await colors()).toBe(idle)
    await turn($, w)
    expect((await graphProps(ui))?.props.working).toBe(true)
    const first = await colors()
    await ui.advance(250)
    expect(await colors()).not.toBe(first)
    for (const still of [() => ui.setWindowFocused(false), () => ui.setMotionReduced(true)]) {
      await still()
      const stopped = await colors()
      await ui.advance(250)
      expect(await colors()).toBe(stopped)
      await ui.setWindowFocused(true)
    }
    await ui.unmount()
  })

  test('選んでいる箱の枠は太字になる', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(40, 20))
    await ui.post({ type: 'select', id: 'nb' }, { in: 'graph' })
    const bold = (await ui.findAll({ type: 'Text', in: 'graph' })).filter(t => t.props.bold === true).map(t => t.text)
    expect(bold.some(t => t.startsWith('╭'))).toBe(true)
    await ui.unmount()
  })

  test('fullscreen でない表示では、[次 ▶] で動かした先の工程を選ぶ', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(40, 16, false))
    await ui.press({ key: 'move:next' })
    expect(await paneText(ui)).toContain('詳細: レポート')
    await ui.press({ key: 'move:current' })
    expect(await paneText(ui)).toContain('詳細: notebook')
    await ui.unmount()
  })

  test('図の部品が外されたときは、図の代わりに 1 行を出し、ボタンと下の領域はそのまま使える', async ($, on) => {
    on('ui.render', { component: 'Pane', requestId: 'fault-test' }, ($$, e, next) => {
      if (e.surface !== 'terminal') return next(e)
      const noop = () => undefined
      return drawPane($$.ui.resolve(e), {
        flow: wide(),
        file: 'docs/flows/attrition.flow.yaml',
        session: 'sess1111',
        now: NOW,
        width: 40,
        rows: 20,
        working: false,
        selected: { kind: 'none' },
        move: { seq: 0, kind: 'current' },
        fault: 'RangeError',
        onOpen: noop,
        onSelect: noop,
        onMove: noop,
        onCopy: noop,
        onClose: noop,
        onWeb: noop,
      })
    })
    const ui = await $.ui.mount({ ...pane(40, 20), requestId: 'fault-test' })
    expect(await paneText(ui)).toContain('図を描けません: RangeError')
    expect(await ui.find({ type: 'Client' })).toBeUndefined()
    expect(await ui.find({ key: 'move:next' })).toBeDefined()
    expect(await paneText(ui)).toContain('── 経路')
    await ui.unmount()
  })

  test('別のフローに接続し直すと、選んでいる箱が解除される', async ($, on) => {
    const w = world(on)
    await started($, w)
    w.put(`${DIR}/other.flow.yaml`, writeFlow(sample('別の作業')))
    const ui = await $.ui.mount(pane(40, 20))
    await ui.post({ type: 'select', id: 'nb' }, { in: 'graph' })
    expect(await paneText(ui)).toContain('詳細: notebook')
    await ui.unmount()
    await $.command.run({ command: 'flow', args: 'other' } as never)
    const again = await $.ui.mount(pane(40, 20))
    expect(await paneText(again)).not.toContain('詳細:')
    await again.unmount()
  })
})

describe('セッションの印', () => {
  test('最初の更新で完全な ID が記録され、印を押すと出て、[コピー] で渡る', async ($, on) => {
    const w = world(on)
    await started($, w)
    expect(w.flowAt('attrition').sessions.at(-1)).toMatchObject({ id: 'sess1111', full: 'sess1111-aaaa' })
    const ui = await $.ui.mount(pane(60, 20))
    await ui.press({ key: 'session:sess1111' })
    expect(await paneText(ui)).toContain('sess1111-aaaa')
    await ui.press({ key: 'copy-session' })
    expect(w.state.copies).toEqual(['sess1111-aaaa'])
    await ui.unmount()
  })

  test('完全な ID の無いファイルを読め、同じセッションの次の更新で補われる。無い間は先頭 8 桁を出す', async ($, on) => {
    const w = world(on)
    const flow = wide()
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow({ ...flow, sessions: [{ id: 'sess1111', started: '2026-12-10T09:00:00+09:00' }] }))
    await start($, w)
    const ui = await $.ui.mount(pane(60, 20))
    await ui.press({ key: 'session:sess1111' })
    expect(await paneText(ui)).toContain('完全な ID は記録されていません')
    await ui.press({ key: 'copy-session' })
    expect(w.state.copies).toEqual(['sess1111'])
    await ui.unmount()
    await mark($, { event: 'start', target: 'plan' })
    expect(w.flowAt('attrition').sessions).toEqual([{ id: 'sess1111', full: 'sess1111-aaaa', started: '2026-12-10T09:00:00+09:00', current: 'plan' }])
  })

  test('セッションが 5 つ以上あるときは、新しい 4 つの印と +N を出す', async ($, on) => {
    const w = world(on)
    const sessions = Array.from({ length: 6 }, (_, i) => ({ id: `s000000${i}`, started: '2026-12-10T09:00:00+09:00' }))
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow({ ...wide(), sessions }))
    await start($, w)
    const ui = await $.ui.mount(pane(80, 20))
    const labels = (await ui.findAll({ type: 'Button' })).map(b => String(b.props.label)).filter(l => /^S\d|^\+\d/.test(l))
    expect(labels).toEqual(['S3', 'S4', 'S5', 'S6', '+2'])
    expect((await ui.find({ key: 'sessions' }))?.props.hotkey).toBe('s')
    await ui.press({ key: 'sessions' })
    expect(await paneText(ui)).toContain('s0000000')
    await ui.unmount()
  })
})

describe('ほかのセッションの更新', () => {
  test('接続している間は、ファイルの版が変わるとターンが動かなくても表示が変わる', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(band())
    const other = applyMark(w.flowAt('attrition'), { event: 'done', target: 'q2', note: 'x' }, { now: '2026-12-10T10:00:00+09:00', session: 'other000' })
    if (!other.ok) throw new Error(other.reason)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(other.flow))
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join('')).not.toContain('(未選択)')
    await w.clock.advance(3000)
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('(未選択)')
    await ui.unmount()
  })

  test('版が返らないときも、内容が変われば表示が変わる', async ($, on) => {
    const w = world(on)
    await started($, w)
    w.state.noVersion = true
    const other = applyMark(w.flowAt('attrition'), { event: 'done', target: 'q2', note: 'x' }, { now: '2026-12-10T10:00:00+09:00', session: 'other000' })
    if (!other.ok) throw new Error(other.reason)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(other.flow))
    await w.clock.advance(3000)
    const ui = await $.ui.mount(band())
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('(未選択)')
    await ui.unmount()
  })

  test('読めない状態のファイルが直ると、ターンが動かなくても表示が戻る', async ($, on) => {
    const w = world(on)
    await started($, w)
    const good = w.files.get(`${DIR}/attrition.flow.yaml`)?.text ?? ''
    w.put(`${DIR}/attrition.flow.yaml`, 'version: 1\ntitle: [broken\n')
    await w.clock.advance(3500)
    const broken = await $.ui.mount(band())
    expect((await broken.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('フローを読めません')
    await broken.unmount()
    w.put(`${DIR}/attrition.flow.yaml`, good)
    await w.clock.advance(3500)
    const fixed = await $.ui.mount(band())
    expect((await fixed.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('いま:')
    await fixed.unmount()
  })

  test('接続の処理を 2 回走らせてもタイマーは 1 つで、/flow off で止まる', async ($, on) => {
    const w = world(on)
    await started($, w)
    await $.session.end({ reason: 'clear', sessionId: 'sess1111-aaaa' } as never)
    await w.clock.advance(600)
    w.state.stats = 0
    await w.clock.advance(3000)
    expect(w.state.stats).toBe(1)
    await $.command.run({ command: 'flow', args: 'off' } as never)
    w.state.stats = 0
    await w.clock.advance(9000)
    expect(w.state.stats).toBe(0)
  })
})

describe('ほかのセッションの更新(続き)', () => {
  test('読み直している間に /flow off しても、読んだ結果で接続に戻らない', async ($, on) => {
    const w = world(on)
    await started($, w)
    const other = applyMark(w.flowAt('attrition'), { event: 'done', target: 'q2', note: 'x' }, { now: '2026-12-10T10:00:00+09:00', session: 'other000' })
    if (!other.ok) throw new Error(other.reason)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(other.flow))
    let open = () => {}
    w.state.readGate = new Promise<void>(resolve => {
      open = resolve
    })
    await w.clock.advance(3000)
    await $.command.run({ command: 'flow', args: 'off' } as never)
    w.state.readGate = undefined
    open()
    await w.clock.advance(100)
    const ui = await $.ui.mount(band())
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join('')).not.toContain('いま:')
    await ui.unmount()
  })

  test('接続先のファイルが一時的に無くなっても、戻ればターンが動かなくても接続に戻る', async ($, on) => {
    const w = world(on)
    await started($, w)
    const path = `${DIR}/attrition.flow.yaml`
    const text = w.files.get(path)?.text ?? ''
    w.files.delete(path)
    await w.clock.advance(3000)
    const gone = await $.ui.mount(band())
    expect((await gone.findAll({ type: 'Text' })).map(t => t.text).join('')).not.toContain('いま:')
    await gone.unmount()
    w.put(path, text)
    await w.clock.advance(3000)
    const back = await $.ui.mount(band())
    expect((await back.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('いま:')
    await back.unmount()
  })

  test('接続先のファイルが無くなった後も、/flow で残りの進行中のフローに接続できる', async ($, on) => {
    const w = world(on)
    await started($, w)
    w.files.delete(`${DIR}/attrition.flow.yaml`)
    w.put(`${DIR}/other.flow.yaml`, writeFlow(sample('別の分析')))
    await w.clock.advance(3000)
    const out = (await $.command.run({ command: 'flow', args: '' } as never)) as { text?: string }
    expect(out.text).toContain('フロー「別の分析」(docs/flows/other.flow.yaml)に接続しました')
  })

  test('接続先のファイルが一時的に無い間は、ほかの進行中のフローに移らない', async ($, on) => {
    const w = world(on)
    await started($, w)
    const path = `${DIR}/attrition.flow.yaml`
    const text = w.files.get(path)?.text ?? ''
    w.files.delete(path)
    w.put(`${DIR}/other.flow.yaml`, writeFlow(sample('別の分析')))
    const other = w.files.get(`${DIR}/other.flow.yaml`)?.text
    await w.clock.advance(3000)
    expect(resultText(await mark($, { event: 'start', target: 'q1' }))).toContain('受け付けませんでした')
    w.put(path, text)
    await w.clock.advance(3000)
    expect(resultText(await mark($, { event: 'start', target: 'q1' }))).toContain('離職率の分析')
    expect(w.files.get(`${DIR}/other.flow.yaml`)?.text).toBe(other)
  })
})

test('読めない状態の間は、接続先のファイルが変わったときだけ接続の処理をやり直す', async ($, on) => {
  const w = world(on)
  await started($, w)
  w.put(`${DIR}/attrition.flow.yaml`, 'version: 1\ntitle: [broken\n')
  await w.clock.advance(6500)
  const before = w.state.messageReads
  await w.clock.advance(9000)
  expect(w.state.messageReads).toBe(before)
})

// ---------------------------------------------------------------- フローの自動の作成

const SPEC = `${ROOT}/docs/superpowers/specs/2026-12-10-report-design.md`
const contextOf = (result: unknown) => ((result as { context?: readonly string[] }).context ?? []).join('\n')
const writeDoc = ($: $, path: string, agentId?: string) => $.tool.call({ tool: 'Write', file_path: path, content: '# 設計', ...(agentId ? { agentId } : {}) } as never)

describe('フローの自動の作成', () => {
  test('置き場のフォルダがあり、フローが無いときに設計の文書を書くと、その文書からフローを作るよう頼む(1 セッションに 1 回)', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/.gitkeep`, '')
    await start($, w)
    const first = contextOf(await writeDoc($, SPEC))
    expect(first).toContain('flow-map: このリポジトリにはこの作業のフローがありません')
    expect(first).toContain('docs/superpowers/specs/2026-12-10-report-design.md')
    expect(contextOf(await writeDoc($, `${ROOT}/docs/plan.md`))).toBe('')
    // 頼んだ後は、フローを作るツールが使える
    expect(resultText(await set($, { name: 'report', title: 'レポート', goal: '判断に使える', source: 'docs/superpowers/specs/2026-12-10-report-design.md', steps: [{ id: 'a', title: '設計' }] }))).toContain('docs/flows/report.flow.yaml を作り')
  })

  test('Edit で計画の文書を直したときも頼む', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/.gitkeep`, '')
    w.put(`${ROOT}/docs/計画.md`, '# 計画')
    await start($, w)
    const result = await $.tool.call({ tool: 'Edit', file_path: `${ROOT}/docs/計画.md`, old_string: '計画', new_string: '計画 v2' } as never)
    expect(contextOf(result)).toContain('flow-map: このリポジトリにはこの作業のフローがありません')
  })

  test('置き場のフォルダが無い・計画の文書でない・サブエージェントが書いた・接続している・/flow off の後では頼まない', async ($, on) => {
    const w = world(on)
    await start($, w)
    expect(contextOf(await writeDoc($, SPEC))).toBe('')
    w.put(`${DIR}/.gitkeep`, '')
    expect(contextOf(await writeDoc($, `${ROOT}/notes/memo.md`))).toBe('')
    expect(contextOf(await writeDoc($, SPEC, 'agent-1'))).toBe('')
    await $.command.run({ command: 'flow', args: 'off' } as never)
    expect(contextOf(await writeDoc($, SPEC))).toBe('')
  })

  test('接続しているときは頼まない', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    expect(contextOf(await writeDoc($, SPEC))).toBe('')
  })

  test('設定 auto_create が false なら頼まない', { options: { auto_create: false } }, async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/.gitkeep`, '')
    await start($, w)
    expect(contextOf(await writeDoc($, SPEC))).toBe('')
  })

  test('/flow でフローが見つからないときは、会話から工程を整理してフローを作るよう頼む', async ($, on) => {
    const w = world(on)
    await start($, w)
    const out = await $.command.run({ command: 'flow', args: '' } as never)
    expect(JSON.stringify(out)).toContain('フローを作るよう Claude に頼みました')
    const ui = await $.ui.mount(band())
    expect((await ui.find({ type: 'Text' }))?.text).toBe('フローを作成中 (/flow init)')
    await ui.unmount()
  })
})

/** 全体図のページの場所 */
const PAGE = pageDir(homeBase('/home/me'), ROOT, 'docs/flows/attrition.flow.yaml')
const pageData = (w: World, dir = PAGE) => {
  const file = w.files.get(`${dir}/flow.data.js`)
  return file ? parseData(file.text) : undefined
}
const web = ($: $) => $.command.run({ command: 'flow', args: 'web' } as never) as Promise<{ text?: string }>

describe('ブラウザの全体図', () => {
  test('[全体図] と /flow web で、枠と中身のファイルが書かれ、開くコマンドにそのパスが渡る', async ($, on) => {
    const w = world(on)
    await started($, w)
    const out = await web($)
    expect(out.text).toBe(`全体図を開きました: ${PAGE}/flow.html`)
    expect(w.files.get(`${PAGE}/flow.html`)?.text).toContain('<!DOCTYPE html>')
    expect(pageData(w)?.graph).toContain('data-id="nb"')
    expect(w.state.ran).toContainEqual(['open', `${PAGE}/flow.html`])
    w.state.ran = []
    const ui = await $.ui.mount(pane(60, 20))
    expect((await ui.find({ key: 'web' }))?.props.hotkey).toBe('o')
    await ui.press({ key: 'web' })
    await w.clock.settle()
    await ui.unmount()
    expect(w.state.ran).toContainEqual(['open', `${PAGE}/flow.html`])
  })

  test('ペインを開いて描いただけでは、ペインにキーを渡さない', async ($, on) => {
    const w = world(on)
    await started($, w)
    const before = w.state.focused
    const ui = await $.ui.mount(pane(60, 20))
    await mark($, { event: 'start', target: 'q1' })
    await w.clock.settle()
    await ui.unmount()
    expect(w.state.focused).toBe(before)
  })

  test('開くコマンドが失敗したときは、理由をトーストに出す', async ($, on) => {
    const w = world(on)
    await started($, w)
    w.state.openExit = 1
    expect((await web($)).text).toContain(`ブラウザで開いてください: ${PAGE}/flow.html`)
    expect(w.state.toasts).toContain('全体図を開けませんでした: 開くコマンドが終了コード 1 で終わりました')
  })

  test('ほかのセッションが作ったページにも書き、ifVersion が外れたら読み直して当て直す', async ($, on) => {
    const w = world(on)
    await started($, w)
    await web($)
    const made = w.files.get(`${PAGE}/flow.data.js`)?.text ?? ''
    // 開く操作をしていないセッションとして、ページのファイルだけがある状態にする
    w.files.clear()
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(wide()))
    w.put(`${PAGE}/flow.html`, 'frame')
    w.put(`${PAGE}/flow.data.js`, made)
    let raced = false
    w.state.afterRead = path => {
      if (raced || !path.endsWith('flow.data.js')) return
      raced = true
      const data = parseData(made)
      if (data) w.put(path, `window.__FLOW_PAGE__ = ${JSON.stringify({ ...data, working: [{ session: 'other000', since: NOW }] })};\n`)
    }
    await turn($, w)
    expect(raced).toBe(true)
    expect(pageData(w)?.working.map(x => x.session).sort()).toEqual(['other000', 'sess1111'])
  })

  test('一度も全体図を開いていないセッションも、接続した後に別のセッションが作ったページを更新する', async ($, on) => {
    const w = world(on)
    await started($, w)
    const path = `${DIR}/attrition.flow.yaml`
    const body = pageBody(w.flowAt('attrition'), ROOT, 'docs/flows/attrition.flow.yaml')
    w.put(`${PAGE}/flow.html`, 'frame')
    w.put(`${PAGE}/flow.data.js`, dataText({ frame: FRAME_VERSION, written: 'w', ...body, working: [] }))
    await turn($, w)
    expect(pageData(w)?.working.map(x => x.session)).toEqual(['sess1111'])
    await mark($, { event: 'done', target: 'q2', note: '推移を確認' })
    await w.clock.settle()
    expect(pageData(w)?.log).toContain('推移を確認')
    expect(w.files.has(path)).toBe(true)
  })

  test('古い枠のページは、フローのファイルが無い間と、読んだ後に変わった間は書き直さない', async ($, on) => {
    const w = world(on)
    await started($, w)
    const path = `${DIR}/attrition.flow.yaml`
    const body = pageBody(w.flowAt('attrition'), ROOT, 'docs/flows/attrition.flow.yaml')
    const old = dataText({ frame: FRAME_VERSION - 1, written: 'w', ...body, working: [] })
    w.put(`${PAGE}/flow.html`, 'old frame')
    w.put(`${PAGE}/flow.data.js`, old)
    const text = w.files.get(path)?.text ?? ''
    w.put(path, text.replace('離職率の分析', '新しい題'))
    await turn($, w)
    expect(w.files.get(`${PAGE}/flow.data.js`)?.text).toBe(old)
    w.files.delete(path)
    await turn($, w)
    expect([w.files.get(`${PAGE}/flow.html`)?.text, w.files.get(`${PAGE}/flow.data.js`)?.text]).toEqual(['old frame', old])
  })

  test('中身を読んだ後に、ほかのセッションが新しい枠を書いていたら戻さない', async ($, on) => {
    const w = world(on)
    await started($, w)
    const body = pageBody(w.flowAt('attrition'), ROOT, 'docs/flows/attrition.flow.yaml')
    const newer = `window.__FLOW_PAGE__ = {"frame":${FRAME_VERSION + 1},"shape":"new"};\n`
    w.put(`${PAGE}/flow.html`, 'old frame')
    w.put(`${PAGE}/flow.data.js`, dataText({ frame: FRAME_VERSION - 1, written: 'w', ...body, working: [] }))
    let raced = false
    w.state.afterRead = path => {
      if (!path.endsWith('flow.data.js')) return
      raced = true
      w.put(`${PAGE}/flow.html`, 'newer frame')
      w.put(path, newer)
    }
    await turn($, w)
    await w.clock.advance(300)
    await w.clock.settle()
    expect(raced).toBe(true)
    expect([w.files.get(`${PAGE}/flow.html`)?.text, w.files.get(`${PAGE}/flow.data.js`)?.text]).toEqual(['newer frame', newer])
  })

  test('mod のデータのフォルダにあるページにも、開く操作をしていないセッションが書く', async ($, on) => {
    const w = world(on)
    await started($, w)
    const alt = pageDir('/plugin-data/pages', ROOT, 'docs/flows/attrition.flow.yaml')
    w.state.failWriteUnder = '/home/me'
    await web($)
    w.state.failWriteUnder = undefined
    await turn($, w)
    expect(pageData(w, alt)?.working).toHaveLength(1)
    expect([...w.files.keys()].some(p => p.startsWith('/home/me'))).toBe(false)
  })

  test('開いた後の書き込みが失敗しても、申告と表示が続き、トーストは出ない', async ($, on) => {
    const w = world(on)
    await started($, w)
    await web($)
    w.state.failWriteUnder = '/home/me'
    w.state.failWriteError = 'EACCES'
    expect(resultText(await mark($, { event: 'done', target: 'q2', note: 'x' }))).toContain('受け付けました')
    await turn($, w)
    await endTurn($, w)
    expect(w.state.toasts).toEqual([])
  })

  test('読めない中身でも枠の版が新しければ書かない', async ($, on) => {
    const w = world(on)
    await started($, w)
    await web($)
    const newer = `window.__FLOW_PAGE__ = {"frame":${FRAME_VERSION + 1},"shape":"new"};\n`
    w.put(`${PAGE}/flow.data.js`, newer)
    await turn($, w)
    await w.clock.advance(300)
    await w.clock.settle()
    expect(w.files.get(`${PAGE}/flow.data.js`)?.text).toBe(newer)
  })

  test('/clear で ID が変わっても前の ID の記録を消し、/flow init でも消える', async ($, on) => {
    const w = world(on)
    await started($, w)
    await web($)
    await turn($, w)
    await $.session.end({ reason: 'clear', sessionId: w.state.sessionId } as never)
    w.state.sessionId = 'sess2222-bbbb'
    await w.clock.advance(600)
    await w.clock.settle()
    expect(pageData(w)?.working).toEqual([])
    await turn($, w)
    expect(pageData(w)?.working.map(x => x.session)).toEqual(['sess2222'])
    await $.command.run({ command: 'flow', args: 'init' } as never)
    await w.clock.settle()
    expect(pageData(w)?.working).toEqual([])
  })

  test('接続していないときの /flow web は、その旨を返す', async ($, on) => {
    const w = world(on)
    await start($, w)
    expect((await web($)).text).toBe('接続しているフローがありません。')
    expect([...w.files.keys()].some(p => p.startsWith('/home/me'))).toBe(false)
  })

  test('ホームを取れず、mod のデータのフォルダにも書けないときは、トーストが出る', async ($, on) => {
    const w = world(on)
    w.state.home = undefined
    w.state.failWriteUnder = '/plugin-data'
    await started($, w)
    expect((await web($)).text).toContain('全体図を開けませんでした')
    expect(w.state.toasts.some(t => t.startsWith('全体図を開けませんでした'))).toBe(true)
  })

  test('ホームの下に書けなければ、mod のデータのフォルダに書く', async ($, on) => {
    const w = world(on)
    w.state.failWriteUnder = '/home/me'
    await started($, w)
    const alt = pageDir('/plugin-data/pages', ROOT, 'docs/flows/attrition.flow.yaml')
    expect((await web($)).text).toBe(`全体図を開きました: ${alt}/flow.html`)
    expect(pageData(w, alt)).toBeDefined()
  })

  test('ページがあれば、開く操作をしていないセッションでも、フローの更新とターンの開始・終了で書き直される', async ($, on) => {
    const w = world(on)
    await started($, w)
    // ほかのセッションが開いたページ(接続した後で作られた)
    await web($)
    const before = w.files.get(`${PAGE}/flow.data.js`)?.version
    await mark($, { event: 'done', target: 'q2', note: '推移を確認' })
    await w.clock.settle()
    expect(w.files.get(`${PAGE}/flow.data.js`)?.version).not.toBe(before)
    expect(pageData(w)?.log).toContain('推移を確認')
    await turn($, w)
    expect(pageData(w)?.working.map(x => x.session)).toEqual(['sess1111'])
    // 作業中の記録だけを変える書き込みでは、図の HTML は変わらない(目印を入れて確かめる)
    const data = pageData(w)
    if (!data) throw new Error('no page')
    w.put(`${PAGE}/flow.data.js`, `window.__FLOW_PAGE__ = ${JSON.stringify({ ...data, graph: 'MARK' })};\n`)
    await endTurn($, w)
    expect(pageData(w)?.working).toEqual([])
    expect(pageData(w)?.graph).toBe('MARK')
  })

  test('ページが無いフローと、ページのフォルダを消した後では書かれない', async ($, on) => {
    const w = world(on)
    await started($, w)
    await turn($, w)
    await endTurn($, w)
    expect([...w.files.keys()].some(p => p.startsWith('/home/me'))).toBe(false)
    await web($)
    for (const key of [...w.files.keys()]) if (key.startsWith(PAGE)) w.files.delete(key)
    await mark($, { event: 'done', target: 'q2', note: 'x' })
    await turn($, w)
    await endTurn($, w)
    expect([...w.files.keys()].some(p => p.startsWith('/home/me'))).toBe(false)
  })

  test('中身が変わらない読み直しでは書かれない', async ($, on) => {
    const w = world(on)
    await started($, w)
    await web($)
    const before = w.files.get(`${PAGE}/flow.data.js`)?.version
    // 版を返さないと、3 秒おきに毎回読み直す
    w.state.noVersion = true
    await w.clock.advance(6100)
    await w.clock.settle()
    w.state.noVersion = false
    expect(w.files.get(`${PAGE}/flow.data.js`)?.version).toBe(before)
  })

  test('ほかのセッションの作業中の記録は残し、読めない中身では 1 回読み直してから、このセッションの記録だけで書く', async ($, on) => {
    const w = world(on)
    await started($, w)
    await web($)
    const data = pageData(w)
    if (!data) throw new Error('no page')
    w.put(`${PAGE}/flow.data.js`, `window.__FLOW_PAGE__ = ${JSON.stringify({ ...data, working: [{ session: 'other000', since: NOW }] })};\n`)
    await turn($, w)
    expect(pageData(w)?.working.map(x => x.session).sort()).toEqual(['other000', 'sess1111'])
    w.put(`${PAGE}/flow.data.js`, 'window.__FLOW_PAGE__ = {"fra')
    await endTurn($, w)
    await w.clock.advance(300)
    await w.clock.settle()
    expect(pageData(w)?.working).toEqual([])
    expect(pageData(w)?.graph).toContain('data-id="nb"')
  })

  test('ファイルの枠の版が古いときは枠も書き直し、新しいときは何も書かない', async ($, on) => {
    const w = world(on)
    await started($, w)
    await web($)
    const data = pageData(w)
    if (!data) throw new Error('no page')
    w.put(`${PAGE}/flow.html`, 'old frame')
    w.put(`${PAGE}/flow.data.js`, `window.__FLOW_PAGE__ = ${JSON.stringify({ ...data, frame: FRAME_VERSION - 1 })};\n`)
    await turn($, w)
    expect(w.files.get(`${PAGE}/flow.html`)?.text).toContain('<!DOCTYPE html>')
    expect(pageData(w)?.frame).toBe(FRAME_VERSION)
    const newer = `window.__FLOW_PAGE__ = ${JSON.stringify({ ...data, frame: FRAME_VERSION + 1 })};\n`
    w.put(`${PAGE}/flow.data.js`, newer)
    w.put(`${PAGE}/flow.html`, 'newer frame')
    await endTurn($, w)
    await web($)
    expect(w.files.get(`${PAGE}/flow.data.js`)?.text).toBe(newer)
    expect(w.files.get(`${PAGE}/flow.html`)?.text).toBe('newer frame')
  })

  test('/flow off・セッションの終了・別のフローへの接続で、このセッションの作業中の記録が消える', async ($, on) => {
    const w = world(on)
    await started($, w)
    await web($)
    await turn($, w)
    expect(pageData(w)?.working).toHaveLength(1)
    await $.command.run({ command: 'flow', args: 'off' } as never)
    await w.clock.settle()
    expect(pageData(w)?.working).toEqual([])
    await $.command.run({ command: 'flow', args: 'attrition' } as never)
    await turn($, w)
    expect(pageData(w)?.working).toHaveLength(1)
    await $.session.end({ reason: 'other', sessionId: w.state.sessionId } as never)
    expect(pageData(w)?.working).toEqual([])
    await turn($, w)
    expect(pageData(w)?.working).toHaveLength(1)
    w.put(`${DIR}/other.flow.yaml`, writeFlow(sample('別の分析')))
    await $.command.run({ command: 'flow', args: 'other' } as never)
    await w.clock.settle()
    expect(pageData(w)?.working).toEqual([])
  })

  test('フローを読めない状態の間も、作業中の記録は消える', async ($, on) => {
    const w = world(on)
    await started($, w)
    await web($)
    await turn($, w)
    w.put(`${DIR}/attrition.flow.yaml`, 'version: 1\nsteps: [')
    const ended = $.turn.complete({ turnId: 't', reason: 'answer', answer: '', durationMs: 1, isAborted: false } as never)
    await w.clock.advance(1000)
    await ended
    await w.clock.advance(1000)
    await w.clock.settle()
    expect(pageData(w)?.working).toEqual([])
  })

  test('フロー名 web は作れない', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/.gitkeep`, '')
    await start($, w)
    expect(resultText(await set($, { name: 'web', title: 'x', goal: '判断に使える', steps: [{ id: 'a', title: 'a' }] }))).toContain('init・off・web 以外')
  })

  test('ターミナル以外の表示先では、全体図を書かない', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    const started = $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true } as never)
    await w.clock.advance(300)
    await started
    await $.command.run({ command: 'flow', args: 'attrition' } as never)
    expect((await web($)).text).toBe('全体図は、ターミナルのセッションで開けます。')
    await turn($, w)
    expect([...w.files.keys()].some(p => p.startsWith('/home/me'))).toBe(false)
  })
})

// ---------------------------------------------------------------- 本流と枝

const OTHER = { now: '2026-12-10T10:00:00+09:00', session: 'other000' }
/** 別のセッションの申告を、ファイルに直接書く */
function markByOther(w: World, input: Parameters<typeof applyMark>[1]) {
  const out = applyMark(touchSession(w.flowAt('attrition'), OTHER), input, OTHER)
  if (!out.ok) throw new Error(out.reason)
  w.put(`${DIR}/attrition.flow.yaml`, writeFlow(out.flow))
}
const bandText = async ($: $) => {
  const ui = await $.ui.mount(band(200))
  const text = [...(await ui.findAll({ type: 'Text' })).map(t => t.text), ...(await ui.findAll({ type: 'Client' })).map(c => (c.props.props as { text: string }).text)].join('|')
  await ui.unmount()
  return text
}
const BRANCH = { title: '別案の比較', from: 'q2' }

describe('本流と枝', () => {
  test('目標を達成した申告の結果に、終わっていない枝と、終わり方を決める依頼が出る', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    await mark($, { event: 'start', target: 'alt', branch: BRANCH })
    expect(resultText(await mark($, { event: 'done', target: 'q2', note: 'x' }))).toContain('終わっていない枝があります: alt(別案の比較')
    for (const target of ['design', 'q1']) await mark($, { event: 'done', target, note: 'x' })
    const last = resultText(await mark($, { event: 'done', target: 'report', note: 'x' }))
    expect(last).toContain('目標「離職率の要因を部会で説明できる」を達成しました')
    expect(last).toContain('終わり方')
    expect(w.flowAt('attrition').status).toBe('active')
    expect(resultText(await mark($, { event: 'done', target: 'alt', note: '採らない', to: 'report' }))).toContain('受け付けました')
    expect(w.flowAt('attrition').status).toBe('done')
  })

  test('from の無い工程の追加は、目標と判断のしかたを返して受け付けない。移動は from で行う', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    const refused = resultText(await set($, { steps: [{ id: 'v2', title: '次の版' }] }))
    expect(refused).toContain('工程「次の版」が本流か枝かを from で示す。目標は「離職率の要因を部会で説明できる」')
    expect(resultText(await set($, { steps: [{ id: 'v2', title: '次の版', from: '' }] }))).toContain('受け付けました')
    expect(resultText(await set($, { steps: [{ id: 'v2', from: 'report' }], note: '目標に要らない' }))).toContain('枝の行: v2')
    expect(w.flowAt('attrition').log.at(-1)).toMatchObject({ event: 'move', note: '本流 → 枝(「レポート」から)。目標に要らない' })
  })

  test('split では、新しいフローを作って元の枝を見送りにし、接続は元のフローのまま。作れなければ元の枝を変えない', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    await mark($, { event: 'start', target: 'alt', branch: BRANCH })
    const input = { name: 'store', title: '店舗別', goal: '店舗別の要因が分かる', steps: [{ id: 'a', title: '集計' }], split: 'alt' }
    const before = w.files.get(`${DIR}/attrition.flow.yaml`)?.text
    // 枝でない id、作れない内容、すでにある名前
    expect(resultText(await set($, { ...input, split: 'q1' }))).toContain('枝ではない')
    expect(resultText(await set($, { ...input, goal: undefined }))).toContain('goal')
    expect(resultText(await set($, { ...input, name: 'attrition' }))).toContain('受け付けませんでした')
    expect(resultText(await set($, { split: 'alt' }))).toContain('受け付けませんでした')
    expect(w.files.get(`${DIR}/attrition.flow.yaml`)?.text).toBe(before)
    expect(w.files.has(`${DIR}/store.flow.yaml`)).toBe(false)

    expect(resultText(await set($, input))).toContain('接続は元のフローのまま')
    expect(w.flowAt('store').goal).toBe('店舗別の要因が分かる')
    expect(w.flowAt('attrition').steps.find(s => s.id === 'alt')).toMatchObject({ status: 'skipped', done_note: '別のフロー store に分けた' })
    expect(await bandText($)).toContain('分析設計')
    expect(resultText(await mark($, { event: 'start', target: 'q1' }))).toContain('フロー「離職率の分析」')
  })

  test('ほかのセッションが同じ id を先に追加していたら、題の変更として当て直さずに断る', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    markByOther(w, { event: 'start', target: 'alt', branch: { title: '先の枝', from: 'q1' } })
    expect(resultText(await set($, { steps: [{ id: 'alt', title: '別の作業', from: 'q2' }] }))).toContain('別のセッションが先に追加')
    expect(w.flowAt('attrition').steps.find(s => s.id === 'alt')?.title).toBe('先の枝')
  })

  test('ほかのセッションが進めても、自分の現在地は変わらず、図を寄せ直さない。図に相手の印が出る', async ($, on) => {
    const w = world(on)
    await started($, w)
    const ui = await $.ui.mount(pane(60, 20))
    const model = async () => ((await graphProps(ui))?.props as unknown as { model: { current: unknown; glow: string[] } }).model
    await drag(ui, [30, 3], [20, 3])
    const before = await model()
    const line = (await graphLines(ui))[2]
    markByOther(w, { event: 'start', target: 'q1' })
    await w.clock.advance(3100)
    await w.clock.settle()
    expect([(await model()).current, (await model()).glow]).toEqual([before.current, before.glow])
    const lines = await graphLines(ui)
    expect(lines[2]).toBe(line)
    expect(lines.join('\n')).toContain('S3')
    await ui.unmount()
    expect(await bandText($)).toContain('離職率の推移')
  })

  test('ほかのセッションの現在地だけが変わった読み直しでは、要約を伝え直さない', async ($, on) => {
    const w = world(on)
    await started($, w)
    markByOther(w, { event: 'start', target: 'q1' })
    expect((await submit($, 'a')).context ?? []).toHaveLength(1)
    // 進行中の q2 に移っただけ(状態は変わらない)
    markByOther(w, { event: 'start', target: 'q2' })
    expect((await submit($, 'b')).context ?? []).toEqual([])
    const status = resultText(await mark($, { event: 'start', target: 'q2' }))
    expect(status).toContain('ほかのセッションの現在地: S3 離職率の推移')
  })

  test('ターンの中で現在地が変わったら、ターンの終わりに拾ったファイルを付けずに申告を頼む。申告済みのファイルは除く', async ($, on) => {
    const w = world(on)
    await started($, w)
    await turn($, w)
    await mark($, { event: 'start', target: 'alt', branch: BRANCH })
    w.state.changes = [{ path: 'out/alt.md', state: 'untracked' }, { path: 'out/other.md', state: 'untracked' }]
    await mark($, { event: 'done', target: 'alt', note: '採らない', artifacts: [{ path: 'out/alt.md' }] })
    await endTurn($, w)
    const flow = w.flowAt('attrition')
    // 枝を終えて、本流の行に戻っている
    expect(flow.current).toBe('q2')
    expect(flow.log.filter(l => l.event === 'artifact')).toEqual([])
    const asked = ((await submit($, 'a')).context ?? []).join('\n')
    expect(asked).toContain('out/other.md が作られた')
    expect(asked).not.toContain('out/alt.md が')
    // 次のターンでは、現在地の行に付ける
    await turn($, w)
    w.state.changes.push({ path: 'out/next.md', state: 'untracked' })
    await endTurn($, w)
    expect(w.flowAt('attrition').log.at(-1)).toMatchObject({ event: 'artifact', target: 'q2', note: 'out/next.md' })
  })

  test('目標の無いフローに接続すると、目標の案を登録する依頼が Claude 向けの文に入る', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow({ ...sample(), goal: '' }))
    await start($, w)
    const text = (await $.prompt.context({ blocks: [] })).blocks[0]?.text ?? ''
    expect(text).toContain('目標がまだ無い')
    expect(text).toContain('本流と枝: その作業をしないまま')
    expect(resultText(await set($, { goal: '要因を説明できる' }))).toContain('目標:「要因を説明できる」')
  })

  test('version: 1 のフローの横道が枝として出て、最初の更新で version: 2 になる', async ($, on) => {
    const w = world(on)
    const path = `${DIR}/attrition.flow.yaml`
    const text = ['version: 1', 'title: "旧"', 'status: "active"', 'current: "a"', 'updated: "x"', 'steps:', '  - id: "a"', '    title: "集計"', '    status: "doing"', '    detours:', '      - id: "d1"', '        title: "欠損"', '        kind: "data"', '        status: "open"', '        result: ""', ''].join('\n')
    w.put(path, text)
    await start($, w)
    expect(await bandText($)).toContain('欠損')
    expect(w.files.get(path)?.text).toBe(text)
    await mark($, { event: 'done', target: 'd1', note: '入力漏れ' })
    expect(w.files.get(path)?.text.startsWith('version: 2')).toBe(true)
  })

  test('下の領域は、先頭に目標を出し、工程では分かれた枝、枝では終わり方と分かれた元を出す', async ($, on) => {
    const w = world(on)
    await started($, w)
    await mark($, { event: 'done', target: 'alt', note: '図を使う', to: 'report', branch: BRANCH })
    const ui = await $.ui.mount(pane())
    expect(await paneText(ui)).toContain('◎ 離職率の要因を部会で説明できる  本流 2/5')
    await ui.post({ type: 'select', id: 'nb' }, { in: 'graph' })
    expect(await paneText(ui)).toMatch(/枝\n {2}↱ 別案の比較 {2}「レポート」に合流\n {6}図を使う/)
    await ui.post({ type: 'select', id: 'alt' }, { in: 'graph' })
    const detail = await paneText(ui)
    expect(detail).toContain('↱ 「レポート」に合流 · 分かれた元: 離職率の推移')
    expect(detail).toContain('結論: 図を使う')
    expect(detail).toContain('「レポート」に合流。図を使う')
    await ui.unmount()
  })

  test('長い目標は、印の後ろから桁数で折り返す', async ($, on) => {
    const w = world(on)
    await started($, w)
    await set($, { goal: '長い作業の流れと現在地を、別のセッションやブラウザからも同じ図で確認できる' })
    const ui = await $.ui.mount(pane(40, 20))
    const goal = (await ui.findAll({ type: 'Text' })).map(t => t.text).find(t => t.startsWith('◎ 長い作業') && t.includes('本流'))
    const lines = (goal ?? '').split('\n')
    expect(lines.length).toBeGreaterThan(1)
    expect(lines[0]).toMatch(/^◎ 長い作業の流れ/)
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(40)
    await ui.unmount()
  })
})

describe('全体図の枠の版', () => {
  const old = (data: object) => `window.__FLOW_PAGE__ = ${JSON.stringify({ ...data, frame: FRAME_VERSION - 1, graph: 'OLD' })};\n`

  test('古い枠のページは、作業中だけの書き込みでも、枠と図を最新のフローから作り直す', async ($, on) => {
    const w = world(on)
    await started($, w)
    await web($)
    w.put(`${PAGE}/flow.html`, 'old frame')
    w.put(`${PAGE}/flow.data.js`, old(pageData(w) ?? {}))
    await turn($, w)
    expect(w.files.get(`${PAGE}/flow.html`)?.text).toContain('<!DOCTYPE html>')
    expect(pageData(w)).toMatchObject({ frame: FRAME_VERSION })
    expect(pageData(w)?.graph).toContain('data-id="nb"')
  })

  test('フローの版が最後に読んだ版と異なる間は、古い枠のページを書かずに次の機会に回す', async ($, on) => {
    const w = world(on)
    await started($, w)
    await web($)
    const text = old(pageData(w) ?? {})
    w.put(`${PAGE}/flow.html`, 'old frame')
    w.put(`${PAGE}/flow.data.js`, text)
    markByOther(w, { event: 'start', target: 'q1' })
    await turn($, w)
    expect([w.files.get(`${PAGE}/flow.html`)?.text, w.files.get(`${PAGE}/flow.data.js`)?.text]).toEqual(['old frame', text])
    // 3 秒おきの読み直しの後に書く
    await w.clock.advance(3100)
    await w.clock.settle()
    expect(pageData(w)?.frame).toBe(FRAME_VERSION)
    expect(w.files.get(`${PAGE}/flow.html`)?.text).toContain('<!DOCTYPE html>')
  })
})

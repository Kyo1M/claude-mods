import { describe, expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { createFlow, readFlow, writeFlow } from './flow'
import type { Flow } from './flow'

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
    tools: [] as string[],
    opened: [] as string[],
    ran: [] as string[][],
    submitted: [] as { text: string; context?: readonly string[] }[],
    /** 読んだ直後に、ほかのセッションの書き込みを差し込む */
    afterRead: undefined as ((path: string) => void) | undefined,
    /** ifVersion 付きの書き込みの回数(外れた回を含む) */
    writes: 0,
    /** git ls-files が新しいフォルダの中に並べるファイル */
    untrackedIn: {} as Record<string, string[]>,
  }
  const put = (path: string, text: string) => files.set(path, { text, version: version++ })
  const clock = mock.clock(on, { now: NOW })

  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.cwd', () => ({ value: ROOT }))
  on('session.id', () => ({ value: state.sessionId }))
  on('session.messages', () => ({ value: state.messages as never }))
  on('session.machine', () => ({ value: { sysname: 'Darwin' } as never }))
  on('vcs.detect', () => ({ vcs: 'git', root: ROOT, mainRoot: null, revision: null, branch: 'main', defaultBranch: 'main', remote: null }))
  on('vcs.status', () => ({ changes: state.changes, unpublished: 0 }))
  on('fs.stat', (_, e) => {
    const file = files.get(e.path)
    if (file) return { value: { kind: 'file', size: file.text.length, mtimeMs: 0, isLink: false, version: file.version, realPath: e.path } }
    if ([...files.keys()].some(p => p.startsWith(`${e.path}/`))) return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } }
    throw new Error(`ENOENT ${e.path}`)
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => {
    const file = files.get(e.path)
    if (!file) throw new Error(`ENOENT ${e.path}`)
    const hook = state.afterRead
    state.afterRead = undefined
    hook?.(e.path)
    return { value: file.text }
  })
  on('fs.list', (_, e) => {
    const names = new Map<string, 'file' | 'dir'>()
    for (const p of files.keys()) {
      if (!p.startsWith(`${e.path}/`)) continue
      const rest = p.slice(e.path.length + 1)
      const slash = rest.indexOf('/')
      names.set(slash < 0 ? rest : rest.slice(0, slash), slash < 0 ? 'file' : 'dir')
    }
    return { value: [...names].map(([name, kind]) => ({ name, kind, size: 0, mtimeMs: 0, isLink: false })) }
  })
  on('fs.write', (_, e) => {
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
    return { value: { isPlaced: true } }
  })
  on('ui.close', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    state.ran.push([...e.argv])
    const dir = e.argv[0] === 'git' ? e.argv[e.argv.length - 1] : undefined
    const stdout = dir ? (state.untrackedIn[dir] ?? []).map(f => `${f}\0`).join('') : ''
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } as never }
  })
  on('tool.call', { tool: 'Write' }, (_, e) => {
    const path = String((e as { file_path?: unknown }).file_path)
    const isNew = !files.has(path)
    put(path, String((e as { content?: unknown }).content ?? ''))
    return { result: { type: isNew ? 'create' : 'update', filePath: path } } as never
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

const pane = () =>
  ({
    plugin: 'flow-map',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'flow-map',
    props: { title: 'flow', isFocused: false, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  }) as never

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
  (await ui.findAll({ type: 'Client' })).map(c => (c.props.props as { active: boolean }).active)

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
    expect(resultText(await mark($, { event: 'detour_open', detour: { title: '3月の欠損の調査', kind: 'data' } }))).toContain('横道の id は d1')
    const flow = w.flowAt('attrition')
    expect(flow.current).toBe('q1')
    expect(flow.sessions.map(s => s.id)).toEqual(['old00000', 'sess1111'])
    expect(flow.log.filter(l => l.event === 'session')).toHaveLength(2)
    const text = (await ui.findAll({ type: 'Client' })).map(c => (c.props.props as { text: string }).text)
    // 横道が開いているあいだは、光るのは横道だけ
    expect(text).toEqual(['3月の欠損の調査'])
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('離職率の推移')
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
    const result = await set($, { name: 'churn', title: '解約の分析', steps: [{ id: 'a', title: '設計' }, { id: 'b', title: '集計' }] })
    expect(resultText(result)).toContain('docs/flows/churn.flow.yaml を作り')
    expect(w.flowAt('churn').title).toBe('解約の分析')
    expect(resultText(await set($, { name: 'churn', title: 'x', steps: [{ id: 'a', title: 'x' }] }))).toContain('受け付けました')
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
  expect(resultText(await set($, { name: 'plan', title: '計画', steps: [{ id: 'a', title: '設計' }] }))).toContain('docs/flows/plan.flow.yaml を作り')
})

test('既存のフローがあっても、/flow init の間はターンの終わりに接続し直さない', async ($, on) => {
  const w = world(on)
  w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
  await start($, w)
  await $.command.run({ command: 'flow', args: 'init' } as never)
  await endTurn($, w)
  expect(resultText(await set($, { name: 'second', title: '2本目', steps: [{ id: 'a', title: '設計' }] }))).toContain('docs/flows/second.flow.yaml を作り')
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
  test('最初の申告の前は成果物を拾わず、後は開いている横道に付ける', async ($, on) => {
    const w = world(on)
    w.put(`${DIR}/attrition.flow.yaml`, writeFlow(sample()))
    await start($, w)
    w.state.changes = [{ path: 'out/before.md', state: 'untracked' }]
    await turn($, w)
    await endTurn($, w)
    expect(w.flowAt('attrition').log.filter(l => l.event === 'artifact')).toHaveLength(0)

    await mark($, { event: 'start', target: 'q1' })
    await mark($, { event: 'detour_open', detour: { title: '欠損の調査', kind: 'data' } })
    w.state.changes = [
      { path: 'out/before.md', state: 'untracked' },
      { path: 'out/missing.md', state: 'untracked' },
      { path: 'docs/flows/attrition.flow.yaml', state: 'untracked' },
    ]
    await turn($, w)
    await endTurn($, w)
    const flow = w.flowAt('attrition')
    const q1 = flow.steps[1]?.items[0]
    expect(q1?.artifacts).toEqual([])
    expect(q1?.detours[0]?.artifacts).toEqual([{ path: 'out/missing.md', auto: true }])
  })
})

describe('自動検出(続き)', () => {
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

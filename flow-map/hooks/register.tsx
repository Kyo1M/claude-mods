/**
 * flow-map のイベントの受け口:会話の開始、コマンド、ツール、プロンプト、描画。
 *
 * フローの正本はファイルで、`$.state` は表示と比較のための写し。
 */

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { FlowMapFault, FlowMapLink, FlowMapMove, FlowMapSelection, FlowMapView } from '../types'
import { addedPaths, fromWrite, isPlanDoc, newArtifacts, parseExtensions, parseFlowDirs, prUrls, relativeInRoot } from './detect'
import type { DetectOptions } from './detect'
import { addAutoArtifacts, applyMark, checkArtifacts, applySet, artifactTargets, createFlow, currentOf, isoLocal, isValidName, logSkill, MARK_EVENTS, newIdsIn, readFlow, splitBranch, touchSession, writeFlow } from './flow'
import type { Accepted, Artifact, ArtifactInput, Context, Flow, MarkInput, Outcome, SetInput, StepInput } from './flow'
import { artifactAskText, autoCreateText, branchNotice, BRANCH_RULES, chooseText, contextText, initPromptText, otherPlaces, reminderText, STALE_TURNS, startText, statusText } from './summary'
import { currentTarget, graphHeight, graphModel, stepIndex } from './layout'
import { dataText, FRAME_VERSION, frameHtml, homeBase, pageBody, pageDir, parseData, peekFrame, sameData, withWorking } from './page'
import type { PageBody, PageData } from './page'
import { drawBand, drawLine, drawPane, COLOR } from './view'
import type { MoveButton } from './view'

const PANE = 'flow-map'

const stLink = atom({ plugin: 'flow-map', key: 'link' } as const, null, { shape: 'link-1' })
const stRoot = atom({ plugin: 'flow-map', key: 'root' } as const, '')
const stView = atom({ plugin: 'flow-map', key: 'view' } as const, { kind: 'none' }, { shape: 'view-2' })
const stTold = atom({ plugin: 'flow-map', key: 'told' } as const, '')
const stPending = atom({ plugin: 'flow-map', key: 'pending' } as const, [])
const stTurns = atom({ plugin: 'flow-map', key: 'turns' } as const, 0)
const stMarkedTurn = atom({ plugin: 'flow-map', key: 'markedTurn' } as const, false)
const stNudged = atom({ plugin: 'flow-map', key: 'nudged' } as const, false)
const stDetecting = atom({ plugin: 'flow-map', key: 'detecting' } as const, false)
const stAutoAsked = atom({ plugin: 'flow-map', key: 'autoAsked' } as const, false)
const stBaseline = atom({ plugin: 'flow-map', key: 'baseline' } as const, [])
const stPicked = atom({ plugin: 'flow-map', key: 'picked' } as const, [])
const stMoved = atom({ plugin: 'flow-map', key: 'moved' } as const, false)
const stWorking = atom({ plugin: 'flow-map', key: 'working' } as const, false)
const stBaselineReady = atom({ plugin: 'flow-map', key: 'baselineReady' } as const, false)
const stSelected = atom({ plugin: 'flow-map', key: 'selected' } as const, { kind: 'none' }, { shape: 'selected-1' })
const stFocus = atom({ plugin: 'flow-map', key: 'focus' } as const, '')
const stMove = atom({ plugin: 'flow-map', key: 'move' } as const, { seq: 0, kind: 'current' }, { shape: 'move-1' })
const stFault = atom({ plugin: 'flow-map', key: 'fault' } as const, null, { shape: 'fault-1' })

/** ほかのセッションの更新を拾う間隔 */
const POLL_MS = 3000

const MARK_SCHEMA = {
  type: 'object',
  properties: {
    event: {
      type: 'string',
      enum: [...MARK_EVENTS],
      description: '出来事。start(行か枝を始める・前の行に戻る)、done(終えた)、skip(見送る)、reopen(やり直す)、artifact_add・artifact_remove(成果物を足す・外す)',
    },
    target: { type: 'string', description: '行(項目か、項目を持たない工程)か枝の id。項目を持つ枝は、作業する項目に start し、終えるときは枝の id に done・skip を申告する。成果物の申告では、項目を持つ工程の id も書ける' },
    note: { type: 'string', description: '何をしたか・結論・理由。skip と、枝の done では必須。行の done は成果物が無いとき必須' },
    artifacts: {
      type: 'array',
      description: '成果物。リポジトリのルートからの相対パス(path)か URL(url)',
      items: { type: 'object', properties: { path: { type: 'string' }, url: { type: 'string' }, label: { type: 'string' } } },
    },
    to: { type: 'string', description: '枝を done にするときの合流先(結果を使う本流の工程の id)。省くと、結論だけ残して終わり' },
    branch: {
      type: 'object',
      description: 'target の id がまだ無いときに、その id で枝を作ってから申告を当てる。start・done・skip で使える。終わった後の記録にも使える',
      properties: {
        title: { type: 'string', description: '枝の題' },
        from: { type: 'string', description: '分かれた元の、本流の工程か項目の id' },
        done_when: { type: 'string', description: '何が出たら完了か 1 行で' },
      },
      required: ['title', 'from'],
    },
  },
  required: ['event', 'target'],
}

const ITEM_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '半角の英小文字・数字・-。フローの中で重複させない' },
    title: { type: 'string' },
    done_when: { type: 'string', description: '何が出たら完了か 1 行で' },
    after: { type: 'string', description: '新しい行をこの id の直後に入れる。省くと親の末尾' },
  },
  required: ['id'],
}

const SET_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'フローを作るときだけ。ファイル名の <名前>(半角の英小文字・数字・-)' },
    title: { type: 'string', description: 'フローの題。作るときは必須' },
    goal: { type: 'string', description: '目標。成果物の版ではなく、何のための作業かを 1 行で。作るときは必須。変更は先にユーザーに確認する' },
    source: { type: 'string', description: '元の文書のパス' },
    status: { type: 'string', enum: ['active', 'closed'], description: 'closed でフローをやめる、active で戻す' },
    steps: {
      type: 'array',
      description: '追加・変更・移動する工程だけを渡す。同じ id は題と完了条件を直し、状態・成果物は残す',
      items: {
        ...ITEM_SCHEMA,
        properties: {
          ...ITEM_SCHEMA.properties,
          from: {
            type: 'string',
            description:
              '空文字は本流、id はその行(本流の工程か項目)から分かれる枝。すでにあるフローに新しい工程を追加するときは必須。すでにある工程に渡すと本流と枝の間を移す。項目を枝にするときは、項目の id と from をこの並びに書く',
          },
          items: { type: 'array', items: ITEM_SCHEMA },
        },
      },
    },
    split: { type: 'string', description: '大きくなった枝を別のフローに分けるときの、元の枝の id。新しいフローの name・title・goal・steps と一緒に渡す。先にユーザーに確認する' },
    note: { type: 'string', description: '変更の理由。経路に残す' },
  },
}

/** 同じセッションの中の更新を 1 つずつ順に処理する */
let queue: Promise<unknown> = Promise.resolve()
function serial<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work)
  queue = run.catch(() => undefined)
  return run
}

/** 登録したツールを外すための関数。再読み込みで消えるが、そのときは session.start で登録し直す */
let disposers: (() => Promise<void>)[] = []

/**
 * ペインを自動で開いたフローのファイル。描画の中では $.state に書けないので、モジュールの変数に持つ。
 * 再読み込みで空に戻るので、そのときは開き直す
 */
const paneOpened = new Set<string>()

/** ほかのセッションの更新を拾うタイマーと、最後に読んだファイルの版。再読み込みで止まり、空に戻る */
let poll: Timer | undefined
let seenVersion: number | undefined
/** 接続していない・読めない間に、定期の確認で最後に見た接続先の版 */
let polledVersion: number | undefined
/** 最後に接続したフローのファイル。別のフローに接続し直したときだけペインの選択と図の位置を戻す */
let paneFile: string | undefined
/** 最後に描いたペインの図の位置(ペインの本文の行)。ホイールが図の上かを見るのに使う */
let graphRowsAt: { top: number; rows: number } | undefined
/** ホイールの 1 目盛りで図を横に動かす桁数 */
const WHEEL_COLUMNS = 4
/** 図の上の行数(見出しとボタンの行) */
const HEADER_ROWS = 2

/** このセッションの表示先がターミナルか。全体図を開く・書くのはターミナルのセッションだけ */
let terminal = false
/** 最後に接続した先。別のフローに移ったときに、そのページから作業中の記録を消す */
let pageAt: { root: string; file: string } | undefined
/** 主の会話のターンを始めた時刻(ターンの実行中だけ)。全体図の作業中の記録に使う */
let turnSince: number | undefined

/** 設定。register で options から決める */
const cfg = { flowDirs: ['docs/flows'], extensions: parseExtensions('md,pptx,docx,xlsx,pdf,html,ipynb'), autoOpen: true, autoCreate: true }

// ------------------------------------------------------------ 小さな道具

async function ctxOf($: EngineInterface): Promise<Context> {
  const id = await $.session.id()
  return { now: isoLocal(await $.clock.now()), session: id.slice(0, 8), full: id }
}

/** このセッションの ID の先頭 8 桁と、今の時刻。現在地とほかのセッションの印を決めるのに使う */
async function here($: EngineInterface): Promise<{ session: string; now: number }> {
  return { session: await shortId($), now: await $.clock.now() }
}

const abs = (root: string, file: string) => `${root}/${file}`

async function workRoot($: EngineInterface): Promise<string> {
  const cwd = await $.session.cwd()
  const copy = await $.vcs.detect({ path: cwd }).catch(() => null)
  return copy?.root ?? cwd
}

type Loaded = { ok: true; flow: Flow; version: number | undefined } | { ok: false; missing: boolean; message: string }

/** フローのファイルを読む。検査に通らないときは 1 回だけ読み直す */
async function load($: EngineInterface, root: string, file: string): Promise<Loaded> {
  for (let attempt = 0; ; attempt += 1) {
    const stat = await $.fs.stat(abs(root, file)).catch(() => undefined)
    if (!stat || stat.kind !== 'file') return { ok: false, missing: true, message: `${file} がありません` }
    const text = await $.fs.read(abs(root, file)).catch(() => undefined)
    if (text === undefined) return { ok: false, missing: true, message: `${file} を読めません` }
    const parsed = readFlow(text)
    if (parsed.ok) return { ok: true, flow: parsed.flow, version: stat.version }
    if (attempt >= 1) return { ok: false, missing: false, message: `フローを読めません: ${file}:${parsed.line} ${parsed.reason}` }
    await $.clock.sleep(200)
  }
}

type Found = { file: string; name: string; loaded: Loaded }

/** 置き場のフォルダのフローを探す */
async function scan($: EngineInterface, root: string): Promise<Found[]> {
  const found: Found[] = []
  for (const dir of cfg.flowDirs) {
    const entries = await $.fs.list(abs(root, dir)).catch(() => [])
    for (const entry of entries) {
      if (entry.kind !== 'file' || !entry.name.endsWith('.flow.yaml')) continue
      const file = `${dir}/${entry.name}`
      found.push({ file, name: entry.name.slice(0, -'.flow.yaml'.length), loaded: await load($, root, file) })
    }
  }
  return found
}

async function registerTools($: EngineInterface): Promise<void> {
  if (disposers.length > 0) return
  const set = await $.tool.register({
    name: 'flow_set',
    description: `作業のフロー(目標と、本流の工程・枝、その下の項目)を作る、工程や項目を追加する、題・完了条件・目標を直す、本流と枝の間を移す、フローをやめる・戻す。作るときは name・title・goal・steps を渡す。更新では変える工程だけを渡す。結果に更新後の現在地を返す。\n\n${BRANCH_RULES}`,
    inputSchema: SET_SCHEMA,
    isDeferred: false,
    whenToUse: 'フローを作るとき、計画に無い工程・項目が要るとき、題・完了条件・目標を直すとき、本流と枝の間を移すとき、作業をやめる・再開するとき',
    title: 'フローの更新',
  })
  const mark = await $.tool.register({
    name: 'flow_mark',
    description: `作業のフローの行(項目か、項目を持たない工程)と枝の状態を申告する。行を始めるとき(start)、終えたとき(done)、目標に要らない作業に分かれるとき(branch を付けた start)、枝を終えるとき(枝の id に done。結果を本流で使うなら to)に呼ぶ。結果に更新後の現在地を返す。\n\n${BRANCH_RULES}`,
    inputSchema: MARK_SCHEMA,
    isDeferred: false,
    whenToUse: '行を始める・終える・見送る・やり直すとき、それた議論・別案・派生した作業など目標に要らない作業に分かれるときと、それを終えるとき、成果物を記録するとき',
    title: 'フローの申告',
  })
  disposers = [set.dispose, mark.dispose]
}

async function dropTools(): Promise<void> {
  const list = disposers
  disposers = []
  for (const dispose of list) await dispose().catch(() => undefined)
}

/** 会話が始まっているか(再開や途中の接続では、Claude に要約を次のプロンプトで伝える) */
async function hasConversation($: EngineInterface): Promise<boolean> {
  const rows = await $.session.messages().catch(() => [])
  return rows.length > 0
}

/** Claude 向けの現在地の要約と、伝えた内容の比較に使うキー */
async function summaryOf($: EngineInterface, flow: Flow, file: string): Promise<{ text: string; key: string }> {
  const { session, now } = await here($)
  return { text: contextText(flow, file, session, otherPlaces(flow, session, now)), key: toldKey(flow, file, session) }
}

/**
 * 伝えた内容の比較に使うキー。ほかのセッションの現在地だけが変わったときに伝え直さないよう、現在地の一覧を入れない。
 * 自分の行がまだ無い間の現在地はフローの current(最後に申告したセッションの現在地)なので、これも除く
 */
function toldKey(flow: Flow, file: string, session: string): string {
  const isRecorded = flow.sessions.some(s => s.id === session && s.current !== undefined)
  return contextText(isRecorded ? flow : { ...flow, current: '' }, file, session)
}

async function addPending($: EngineInterface, text: string): Promise<void> {
  await update($, stPending, list => [...list.filter(t => t !== text), text])
}

/** フローに接続する。表示・ツール・Claude 向けの文を整える */
async function attach($: EngineInterface, file: string, flow: Flow, tell: 'context' | 'pending' | 'told', version?: number): Promise<void> {
  // 別のフローに接続し直したときは、ペインで選んでいる箱と図の位置の基準を戻す
  // (読めない状態や一時的に無かった状態から同じフローに戻ったときは戻さない)
  if (paneFile !== undefined && paneFile !== file) await resetPane($)
  paneFile = file
  seenVersion = version
  await update($, stView, (): FlowMapView => ({ kind: 'connected', file, flow }))
  syncPoll($)
  const root = await read($, stRoot)
  if (pageAt && (pageAt.root !== root || pageAt.file !== file)) void pageStop($, pageAt)
  pageAt = { root, file }
  await pageFlowChanged($, file, flow, version)
  await registerTools($)
  const { text, key } = await summaryOf($, flow, file)
  const told = await read($, stTold)
  // 再読み込みのように、伝えた内容が変わっていなければ伝え直さない
  if (told === key) return
  if (tell === 'pending') await addPending($, text)
  await update($, stTold, () => (tell === 'context' ? '' : key))
}

async function detach($: EngineInterface, view: FlowMapView): Promise<void> {
  await update($, stView, () => view)
  syncPoll($)
  await dropTools()
}

async function resetPane($: EngineInterface): Promise<void> {
  await update($, stSelected, (): FlowMapSelection => ({ kind: 'none' }))
  await update($, stFocus, () => '')
  await update($, stFault, () => null)
  // 図の部品が前のフローでの位置を引き継がないよう、現在地に寄せる指示を出す
  await update($, stMove, (prev): FlowMapMove => ({ seq: prev.seq + 1, panned: prev.panned ?? 0, kind: 'current' }))
}

/**
 * ほかのセッションの更新を拾うタイマーを、接続の状態に合わせて始める・止める。
 * 接続中と読めない状態の間だけ動かし、タイマーは 1 つだけにする
 */
function syncPoll($: EngineInterface): void {
  void (async () => {
    const view = await read($, stView)
    const link = await read($, stLink)
    // 接続先のファイルが一時的に見つからない・読めない間も、戻ったら接続し直せるよう確認を続ける
    const wanted = view.kind === 'connected' || view.kind === 'error' || link?.mode === 'connected'
    // 接続の処理のたびに作り直す(止まったタイマーや、古い $ を持ったタイマーを残さない)
    poll?.cancel()
    poll = undefined
    if (wanted) {
      poll = $.clock.every(POLL_MS, () => {
        void serial(() => pollOnce($)).catch(() => undefined)
      })
    }
  })().catch(() => undefined)
}

/** 版が変わっていれば(版が返らなければ毎回)読み直す。読めない状態からも戻す */
async function pollOnce($: EngineInterface): Promise<void> {
  const view = await read($, stView)
  if (view.kind === 'connected') {
    const root = await read($, stRoot)
    const stat = await $.fs.stat(abs(root, view.file)).catch(() => undefined)
    if (stat?.version !== undefined && stat.version === seenVersion) return
    await reload($)
    return
  }
  // 読めない間・接続先が見つからない間は、接続先のファイルが変わったときだけ接続し直す
  // (毎回の接続の処理は、会話と置き場を読み直すので重い)
  const link = await read($, stLink)
  if (link?.mode !== 'connected' || !isFlowLink(link.file)) {
    if (view.kind === 'error') await reload($)
    return
  }
  const root = await read($, stRoot)
  const stat = await $.fs.stat(abs(root, link.file)).catch(() => undefined)
  if (stat === undefined) return
  if (stat.version !== undefined && stat.version === polledVersion) return
  polledVersion = stat.version
  await connect($)
}

async function setLink($: EngineInterface, link: FlowMapLink | null): Promise<void> {
  await update($, stLink, () => link, { lasts: 'transcript' })
}

/** 会話から戻った接続先が、置き場のフォルダの下のフローのファイルか */
function isFlowLink(file: string): boolean {
  if (file.startsWith('/') || file.split('/').includes('..') || !file.endsWith('.flow.yaml')) return false
  return cfg.flowDirs.some(dir => file.startsWith(`${dir}/`) && !file.slice(dir.length + 1).includes('/'))
}

/** 接続の処理。会話が始まるたびに行い、何度行っても結果が変わらない */
async function connect($: EngineInterface): Promise<void> {
  const root = await workRoot($)
  await update($, stRoot, () => root)
  const link = await read($, stLink)
  const tell = (await hasConversation($)) ? 'pending' : 'context'
  if (link?.mode === 'off') {
    await detach($, { kind: 'none' })
    return
  }
  if (link?.mode === 'connected' && isFlowLink(link.file)) {
    const loaded = await load($, root, link.file)
    if (loaded.ok) return attach($, link.file, loaded.flow, tell, loaded.version)
    // 一時的に無い間(ブランチの切り替えなど)は、ほかのフローに移らずに戻るのを待つ(別のフローに成果物を付けないため)
    return detach($, loaded.missing ? { kind: 'none' } : { kind: 'error', message: loaded.message })
  }
  const found = await scan($, root)
  const active = found.filter(f => f.loaded.ok && f.loaded.flow.status === 'active')
  if (active.length === 1) {
    const only = active[0]
    if (only?.loaded.ok) {
      // 再開したときに同じフローへ戻れるよう、見つけて接続したフローも会話と一緒に保存する
      if (link === null) await setLink($, { mode: 'connected', file: only.file })
      return attach($, only.file, only.loaded.flow, tell, only.loaded.version)
    }
  }
  if (active.length > 1) return detach($, { kind: 'choose', count: active.length })
  const broken = found.find(f => !f.loaded.ok && !f.loaded.missing)
  if (broken && !broken.loaded.ok) return detach($, { kind: 'error', message: broken.loaded.message })
  await detach($, { kind: 'none' })
}

/** ファイルを読み直し、写しを新しくする。読めないときは表示を変える */
async function reload($: EngineInterface): Promise<Flow | undefined> {
  const view = await read($, stView)
  if (view.kind !== 'connected' && view.kind !== 'error') return undefined
  if (view.kind === 'error') {
    await connect($)
    const again = await read($, stView)
    return again.kind === 'connected' ? again.flow : undefined
  }
  const root = await read($, stRoot)
  const loaded = await load($, root, view.file)
  if (loaded.ok) {
    seenVersion = loaded.version
    // 読んでいる間に別のフローへの接続や /flow off があったときは、その結果を上書きしない
    if (JSON.stringify(loaded.flow) !== JSON.stringify(view.flow)) {
      await update($, stView, (now): FlowMapView => (sameFile(now, view.file) ? { kind: 'connected', file: view.file, flow: loaded.flow } : now))
      await noteMove($, view.flow, loaded.flow)
      await pageFlowChanged($, view.file, loaded.flow, loaded.version)
    }
    return loaded.flow
  }
  if (loaded.missing) {
    await connect($)
    return undefined
  }
  await update($, stView, (now): FlowMapView => (sameFile(now, view.file) ? { kind: 'error', message: loaded.message } : now))
  return undefined
}

/** ターンの中でこのセッションの現在地が変わったことを控える(ターンの終わりに拾ったファイルの付け先が決まらないため) */
async function noteMove($: EngineInterface, before: Flow, after: Flow): Promise<void> {
  const session = await shortId($)
  if (currentOf(before, session) !== currentOf(after, session)) await update($, stMoved, () => true)
}

const sameFile = (view: FlowMapView, file: string) => view.kind === 'connected' && view.file === file

type Written = { ok: true; flow: Flow; outcome: Accepted } | { ok: false; reason: string; flow?: Flow }

/**
 * フローを更新して書く。読んだときの版を条件にし、外れたら読み直して当て直す(3 回まで)。
 * only を渡すと、接続先がそのファイルのときだけ書く
 */
function commit($: EngineInterface, change: (flow: Flow, ctx: Context) => Outcome, only?: string): Promise<Written> {
  return serial(async () => {
    const view = await read($, stView)
    if (view.kind !== 'connected') return { ok: false, reason: 'フローに接続していません。/flow で接続する' }
    if (only !== undefined && view.file !== only) return { ok: false, reason: `接続先が ${only} から変わりました` }
    const root = await read($, stRoot)
    const path = abs(root, view.file)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const loaded = await load($, root, view.file)
      if (!loaded.ok) {
        if (!loaded.missing) await update($, stView, (): FlowMapView => ({ kind: 'error', message: loaded.message }))
        return { ok: false, reason: loaded.message }
      }
      const ctx = await ctxOf($)
      const outcome = change(touchSession(loaded.flow, ctx), ctx)
      if (!outcome.ok) {
        await update($, stView, (): FlowMapView => ({ kind: 'connected', file: view.file, flow: loaded.flow }))
        return { ok: false, reason: outcome.reason, flow: loaded.flow }
      }
      const text = writeFlow(outcome.flow)
      let version: number | undefined
      if (loaded.version === undefined) {
        await $.fs.write(path, text)
      } else {
        const written = await $.fs.write(path, text, { ifVersion: loaded.version })
        if (!written.isSet) continue
        seenVersion = written.version
        version = written.version
      }
      await update($, stView, (): FlowMapView => ({ kind: 'connected', file: view.file, flow: outcome.flow }))
      await noteMove($, loaded.flow, outcome.flow)
      await pageFlowChanged($, view.file, outcome.flow, version)
      return { ok: true, flow: outcome.flow, outcome }
    }
    return { ok: false, reason: 'ほかのセッションの書き込みと重なり、書けませんでした。もう一度申告する' }
  })
}

// ------------------------------------------------------------ 自動検出

async function detectOptions($: EngineInterface): Promise<DetectOptions> {
  return { root: await read($, stRoot), flowDirs: cfg.flowDirs, extensions: cfg.extensions }
}

/** 作業ツリーの新しく増えたファイル(未追跡のフォルダは中を展開する) */
async function snapshot($: EngineInterface): Promise<string[] | undefined> {
  const root = await read($, stRoot)
  const status = await $.vcs.status({ path: root }).catch(() => undefined)
  if (!status || status.unknown !== undefined) return undefined
  const { files, dirs } = addedPaths(status.changes)
  const out = [...files]
  // 新しいフォルダの中は、.gitignore の対象を除いて git に並べさせる(200 件まで)
  for (const dir of dirs) {
    if (out.length >= files.length + 200) break
    const listed = await $.process.run(['git', 'ls-files', '--others', '--exclude-standard', '-z', '--', dir], { cwd: root }).catch(() => undefined)
    if (!listed || listed.exitCode !== 0) continue
    for (const path of listed.stdout.split('\0')) if (path !== '' && out.length < files.length + 200) out.push(path)
  }
  return out
}

/** 最初の申告で自動検出を始め、作業ツリーの基準を控える */
async function declared($: EngineInterface, flow: Flow): Promise<void> {
  await update($, stTurns, () => 0)
  await update($, stMarkedTurn, () => true)
  await update($, stNudged, () => false)
  const view = await read($, stView)
  if (view.kind === 'connected') {
    const key = toldKey(flow, view.file, await shortId($))
    await update($, stTold, () => key)
  }
  if (await read($, stDetecting)) return
  await update($, stDetecting, () => true)
  const files = await snapshot($)
  // 基準を取れなかったときは、次に取れたときを基準にする(それまでのファイルを新しいものと数えない)
  await update($, stBaseline, () => files ?? [])
  await update($, stBaselineReady, () => files !== undefined)
}

/** 拾った成果物を付ける。現在地が空なら、次のプロンプトで Claude に申告を頼む */
async function attachFound($: EngineInterface, found: ArtifactInput[]): Promise<boolean> {
  if (found.length === 0) return true
  const written = await commit($, (flow, ctx) => addAutoArtifacts(flow, found, ctx))
  if (written.ok) return true
  if (written.reason === '現在地が空です') return askFound($, found)
  // 付いている・フローが終了しているときは拾い直さない。書けなかったときは次のターンで拾い直す
  return written.reason === 'すでに付いています' || written.reason === 'フローは終了しています'
}

/**
 * 拾った成果物の付け先が決まらないとき(現在地が空、ターンの中で現在地が変わった)に、次のプロンプトで Claude に申告を頼む。
 * Claude がすでにどこかの行に申告したものは除く
 */
async function askFound($: EngineInterface, found: ArtifactInput[]): Promise<boolean> {
  const view = await read($, stView)
  if (view.kind !== 'connected' || view.flow.status === 'closed') return true
  const known = artifactTargets(view.flow)
  const rest = found.map(a => a.path ?? a.url ?? '').filter(target => !known.has(target))
  if (rest.length > 0) await addPending($, artifactAskText(rest))
  return true
}

async function isDetecting($: EngineInterface): Promise<boolean> {
  const view = await read($, stView)
  return view.kind === 'connected' && (await read($, stDetecting))
}

// ------------------------------------------------------------ 申告のツール

const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
const artifactList = (value: unknown): ArtifactInput[] | undefined =>
  Array.isArray(value)
    ? value
        .filter(a => a && typeof a === 'object')
        .map(a => ({ path: text((a as ArtifactInput).path), url: text((a as ArtifactInput).url), label: text((a as ArtifactInput).label) }))
    : undefined
const rowInput = (value: unknown) => {
  const row = (value ?? {}) as Record<string, unknown>
  return { id: text(row.id), title: text(row.title), done_when: text(row.done_when), after: text(row.after), from: text(row.from) }
}

function markInput(e: Record<string, unknown>): MarkInput {
  const branch = e.branch && typeof e.branch === 'object' ? (e.branch as Record<string, unknown>) : undefined
  return {
    event: text(e.event) ?? '',
    target: text(e.target),
    note: text(e.note),
    artifacts: artifactList(e.artifacts),
    to: text(e.to),
    branch: branch ? { title: text(branch.title), from: text(branch.from), done_when: text(branch.done_when) } : undefined,
  }
}

function setInput(e: Record<string, unknown>): SetInput {
  const steps: StepInput[] | undefined = Array.isArray(e.steps)
    ? e.steps.map(step => ({ ...rowInput(step), items: Array.isArray((step as Record<string, unknown>)?.items) ? ((step as Record<string, unknown>).items as unknown[]).map(rowInput) : undefined }))
    : undefined
  return {
    name: text(e.name)?.trim(),
    title: text(e.title),
    goal: text(e.goal),
    source: text(e.source),
    status: text(e.status),
    steps,
    split: text(e.split)?.trim() || undefined,
    note: text(e.note),
  }
}

/** パスを、作業ツリーのルートからの相対パスにそろえる(絶対パスで申告されたとき) */
async function relativeArtifacts($: EngineInterface, list: readonly ArtifactInput[] | undefined): Promise<ArtifactInput[] | undefined> {
  if (!list) return list
  const root = await read($, stRoot)
  return list.map(a => (a.path?.startsWith('/') ? { ...a, path: relativeInRoot(a.path, root) ?? a.path } : a))
}

async function status($: EngineInterface, flow: Flow): Promise<string> {
  const { session, now } = await here($)
  return statusText(flow, session, otherPlaces(flow, session, now))
}

const accepted = async ($: EngineInterface, flow: Flow, extra = '') => ({ result: `受け付けました。${extra}\n${await status($, flow)}` })
const refused = async ($: EngineInterface, reason: string, flow?: Flow) => ({ result: `受け付けませんでした: ${reason}${flow ? `\n${await status($, flow)}` : ''}` })

async function handleMark($: EngineInterface, e: Record<string, unknown>) {
  const input = markInput(e)
  input.artifacts = await relativeArtifacts($, input.artifacts)
  const written = await commit($, (flow, ctx) => applyMark(flow, input, ctx))
  if (!written.ok) return refused($, written.reason, written.flow)
  await declared($, written.flow)
  return accepted($, written.flow, branchNotice(written.flow, written.outcome.achieved === true, written.outcome.openBranches ?? []))
}

async function handleSet($: EngineInterface, e: Record<string, unknown>) {
  const input = setInput(e)
  const view = await read($, stView)
  const name = input.name
  const isUpdate = view.kind === 'connected' && (name === undefined || name === '' || view.file.endsWith(`/${name}.flow.yaml`))
  if (isUpdate) {
    if (input.split) return refused($, 'split は、新しいフローの name・title・goal・steps と一緒に書く', view.flow)
    // 呼び出しの時点で無かった id。書く直前に読み直した内容にあれば、ほかのセッションが先に追加したもの
    const added = newIdsIn(view.flow, input)
    const written = await commit($, (flow, ctx) => applySet(flow, input, ctx, added))
    if (!written.ok) return refused($, written.reason, written.flow)
    await declared($, written.flow)
    return accepted($, written.flow)
  }
  if (!name) return refused($, 'フローを作るときは name を書く')
  if (!isValidName(name)) return refused($, `name は半角の英小文字・数字・- で、init・off・web 以外(${name})`)
  const root = await read($, stRoot)
  for (const dir of cfg.flowDirs) {
    const exists = await $.fs.exists(abs(root, `${dir}/${name}.flow.yaml`)).catch(() => false)
    if (exists) return refused($, `同じ名前のフロー ${dir}/${name}.flow.yaml があります。別の name を付けるか、/flow ${name} で接続してから更新する`)
  }
  const ctx = await ctxOf($)
  const split = input.split
  let originFile: string | undefined
  if (split !== undefined) {
    // 新しいファイルを作る前に、元の枝が終わっていない枝かを確認する
    const origin = await serial(() => reload($))
    if (!origin) return refused($, 'split は、元のフローに接続しているときに使う')
    const now = await read($, stView)
    originFile = now.kind === 'connected' ? now.file : undefined
    const check = splitBranch(origin, split, name, ctx)
    if (!check.ok) return refused($, check.reason, origin)
  }
  const made = createFlow(input, ctx)
  if (!made.ok) return refused($, made.reason)
  const file = `${cfg.flowDirs[0] ?? 'docs/flows'}/${name}.flow.yaml`
  const written = await $.fs.write(abs(root, file), writeFlow(made.flow), { ifVersion: 0 })
  if (!written.isSet) return refused($, `同じ名前のフロー ${file} があります`)
  if (split !== undefined) {
    const ended = await commit($, (flow, now) => splitBranch(flow, split, name, now), originFile)
    if (!ended.ok) return refused($, `${file} は作りましたが、元の枝 ${split} を見送りにできませんでした(${ended.reason})`, ended.flow)
    await declared($, ended.flow)
    return accepted($, ended.flow, `${file} を作り、元の枝 ${split} を見送りにしました。このセッションの接続は元のフローのままです。`)
  }
  await setLink($, { mode: 'connected', file })
  await attach($, file, made.flow, 'told', written.version)
  await declared($, made.flow)
  return accepted($, made.flow, `${file} を作り、このセッションを接続しました。`)
}

async function connectTo($: EngineInterface, root: string, file: string) {
  const loaded = await load($, root, file)
  if (!loaded.ok) return { text: loaded.message }
  await update($, stRoot, () => root)
  await setLink($, { mode: 'connected', file })
  await attach($, file, loaded.flow, 'told', loaded.version)
  await $.ui.open({ id: PANE, title: loaded.flow.title })
  const { text: summary } = await summaryOf($, loaded.flow, file)
  return { text: `フロー「${loaded.flow.title}」(${file})に接続しました。`, context: [summary] }
}

// ------------------------------------------------------------ ブラウザの全体図

/** 全体図の書き込みを 1 つずつ順に処理する(フローの書き込みとは別の順番待ち) */
let pageQueue: Promise<unknown> = Promise.resolve()
function pageSerial<T>(work: () => Promise<T>): Promise<T> {
  const run = pageQueue.then(work, work)
  pageQueue = run.catch(() => undefined)
  return run
}

type PageRequest = {
  root: string
  file: string
  /** ページが無ければ作る(開く操作だけ) */
  create?: boolean
  /** 図の HTML を入れ替えるときのフローと、そのフローを読んだときの版 */
  flow?: { flow: Flow; version: number | undefined; replace: boolean }
  /** このセッションの作業中の記録を入れる(since)か消す(null) */
  working?: { session: string; since: number | null }
}

type PageResult = { kind: 'written' | 'same' | 'newer'; html: string } | { kind: 'skipped' } | { kind: 'failed'; reason: string }

async function homePageBase($: EngineInterface): Promise<string | undefined> {
  const home = await $.env.get('HOME').catch(() => undefined)
  return home ? homeBase(home) : undefined
}

async function pluginPageBase($: EngineInterface): Promise<string | undefined> {
  const env = await $.process.hookEnv().catch(() => undefined)
  const dir = env?.CLAUDE_PLUGIN_DATA
  return dir ? `${dir.replace(/\/+$/, '')}/pages` : undefined
}

/** 置き場の候補。ホームの下が先で、書けなかったときの mod のデータのフォルダが後 */
async function pageBases($: EngineInterface): Promise<string[]> {
  const out: string[] = []
  for (const base of [await homePageBase($), await pluginPageBase($)]) if (base !== undefined && !out.includes(base)) out.push(base)
  return out
}

const dataPath = (base: string, root: string, file: string) => `${pageDir(base, root, file)}/flow.data.js`

type ReadPage = { data?: PageData; frame?: number }

/**
 * 中身のファイルを読む。書いている途中の空や欠けた中身は、1 回だけ読み直す。
 * 読めなくても、枠の版だけは読む(新しい版の mod が書いた、この mod が読めない形の中身を上書きしないため)
 */
async function readPage($: EngineInterface, path: string): Promise<ReadPage> {
  let frame: number | undefined
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const text = await $.fs.read(path).catch(() => undefined)
    const data = text === undefined ? undefined : parseData(text)
    if (data) return { data, frame: data.frame }
    frame = text === undefined ? frame : (peekFrame(text) ?? frame)
    if (attempt === 0) await $.clock.sleep(200)
  }
  return frame === undefined ? {} : { frame }
}

async function writePageAt($: EngineInterface, base: string, req: PageRequest): Promise<PageResult> {
  const dir = pageDir(base, req.root, req.file)
  const html = `${dir}/flow.html`
  const path = `${dir}/flow.data.js`
  for (let attempt = 0; attempt < 4; attempt += 1) {
    // 枠の版は中身より先に取る(中身を読んだ後に、ほかのセッションが新しい枠を書いていたら、版が外れて書かない)
    const frameStat = await $.fs.stat(html).catch(() => undefined)
    // 書く直前に毎回確かめる。無いときに書くと、消したページのフォルダが作り直されるため
    const stat = await $.fs.stat(path).catch(() => undefined)
    if (stat === undefined && !req.create) return { kind: 'skipped' }
    const read = stat === undefined ? {} : await readPage($, path)
    const existing = read.data
    // 新しい版の mod が書いたページには書かない
    if (read.frame !== undefined && read.frame > FRAME_VERSION) return { kind: 'newer', html }
    // 古い枠のページ。新しい枠に古い版の HTML を残さないよう、最新のフローから作り直せるときだけ書く
    const isOutdated = read.frame !== undefined && read.frame < FRAME_VERSION
    let body: PageBody | undefined = isOutdated ? undefined : existing
    if (req.flow && (req.flow.replace || !body)) {
      // 古い写しで、ほかのセッションが書いた新しい図を戻さない(新しい内容は 3 秒おきの読み直しが拾う)
      const flowStat = await $.fs.stat(abs(req.root, req.file)).catch(() => undefined)
      const fresh = flowStat !== undefined && (req.flow.version === undefined || flowStat.version === undefined || flowStat.version === req.flow.version)
      if (fresh || (!existing && !isOutdated)) body = pageBody(req.flow.flow, req.root, req.file)
    }
    if (!body) return { kind: 'skipped' }
    const now = await $.clock.now()
    const session = await shortId($)
    // 指定が無い書き込みでも、ターンの実行中なら、このセッションの記録を入れておく(読めない中身を書き直したときに消さない)
    const mine = req.working ?? (turnSince !== undefined ? { session, since: turnSince } : undefined)
    const working = mine ? withWorking(existing?.working ?? [], mine.session, mine.since, now) : withWorking(existing?.working ?? [], '', null, now)
    const next: PageData = {
      frame: FRAME_VERSION,
      written: isoLocal(now),
      title: body.title,
      header: body.header,
      graph: body.graph,
      log: body.log,
      sessions: body.sessions,
      places: body.places,
      current: body.current,
      working,
    }
    const needsFrame = frameStat === undefined || !existing || existing.frame < FRAME_VERSION
    if (!needsFrame && existing && sameData(existing, next)) return { kind: 'same', html }
    if (needsFrame) {
      // 枠も版を条件にして書く(確かめた後に、ほかのセッションが新しい枠を書いていたら戻さない)
      if (frameStat?.version !== undefined || frameStat === undefined) {
        const framed = await $.fs.write(html, frameHtml(), { ifVersion: frameStat?.version ?? 0 })
        if (!framed.isSet) continue
      } else {
        await $.fs.write(html, frameHtml())
      }
    }
    if (stat !== undefined && stat.version === undefined) {
      await $.fs.write(path, dataText(next))
      return { kind: 'written', html }
    }
    const written = await $.fs.write(path, dataText(next), { ifVersion: stat?.version ?? 0 })
    if (written.isSet) return { kind: 'written', html }
  }
  return { kind: 'failed', reason: 'ほかのセッションの書き込みと重なりました' }
}

/** 待てば直る失敗か(ほかの書き込みと重なった ELOCKED・EBUSY)。このときは別の置き場に切り替えない */
const isTransient = (error: unknown) => /ELOCKED|EBUSY/.test(String(error))

/**
 * 全体図を書く。ページがある置き場に書き、どこにも無ければ、開く操作のときだけホームの下に作る。
 * ホームの下に権限で書けなければ、mod のデータのフォルダに作る
 */
function writePage($: EngineInterface, req: PageRequest): Promise<PageResult> {
  return pageSerial(async () => {
    if (!terminal) return { kind: 'skipped' }
    const bases = await pageBases($)
    if (bases.length === 0) return { kind: 'failed', reason: 'ホームのフォルダが分かりません' }
    for (const base of bases) {
      if (await $.fs.stat(dataPath(base, req.root, req.file)).then(() => true, () => false)) return writePageAt($, base, { ...req, create: false })
    }
    if (!req.create) return { kind: 'skipped' }
    const [first, ...rest] = bases
    if (first === undefined) return { kind: 'skipped' }
    try {
      return await writePageAt($, first, req)
    } catch (error) {
      const alt = rest[0]
      if (alt === undefined || isTransient(error)) throw error
      return writePageAt($, alt, req)
    }
  })
}

/** 待たずに全体図を書く。失敗しても表示・申告・ターンを止めない(次の書く機会に直る) */
function pageSoon($: EngineInterface, req: PageRequest): void {
  void writePage($, req).catch(() => undefined)
}

const shortId = async ($: EngineInterface) => (await $.session.id()).slice(0, 8)

/** このセッションの作業中の記録を、前に書いたページから消す */
async function pageStop($: EngineInterface, at: { root: string; file: string } | undefined, session?: string): Promise<void> {
  if (!at) return
  await writePage($, await stopRequest($, at, session ?? (await shortId($)))).catch(() => undefined)
}

/**
 * 作業中の記録を消す書き込み。図の HTML はファイルのものを残し、ファイルを読めないときだけ、
 * 接続しているフローの写しで描く(このセッションの記録だけで書く)
 */
async function stopRequest($: EngineInterface, at: { root: string; file: string }, session: string): Promise<PageRequest> {
  const view = await read($, stView)
  const flow = view.kind === 'connected' && view.file === at.file ? { flow: { flow: view.flow, version: seenVersion, replace: false } } : {}
  return { root: at.root, file: at.file, working: { session, since: null }, ...flow }
}

/** フローの内容が変わったとき。ページがあれば図を入れ替える */
async function pageFlowChanged($: EngineInterface, file: string, flow: Flow, version: number | undefined): Promise<void> {
  const root = await read($, stRoot)
  pageSoon($, { root, file, flow: { flow, version, replace: true } })
}

async function opener($: EngineInterface): Promise<string> {
  const machine = await $.session.machine().catch(() => undefined)
  return machine?.sysname === 'Linux' ? 'xdg-open' : 'open'
}

/** [全体図] と /flow web。ページを書いて、OS の開くコマンドで開く */
async function openPage($: EngineInterface): Promise<{ text: string }> {
  if (!terminal) return { text: '全体図は、ターミナルのセッションで開けます。' }
  await serial(() => reload($)).catch(() => undefined)
  const view = await read($, stView)
  if (view.kind !== 'connected') return { text: '接続しているフローがありません。' }
  const root = await read($, stRoot)
  const result = await writePage($, { root, file: view.file, create: true, flow: { flow: view.flow, version: seenVersion, replace: true } }).catch(
    (error: unknown): PageResult => ({ kind: 'failed', reason: String(error) }),
  )
  if (result.kind === 'failed' || result.kind === 'skipped') {
    const reason = result.kind === 'failed' ? result.reason : 'ページを書けません'
    $.ui.toast(`全体図を開けませんでした: ${reason}`)
    return { text: `全体図を開けませんでした: ${reason}` }
  }
  pageAt = { root, file: view.file }
  const ran = await $.process.run([await opener($), result.html]).catch(() => undefined)
  if (!ran || ran.exitCode !== 0) {
    const reason = ran ? `開くコマンドが終了コード ${ran.exitCode} で終わりました` : '開くコマンドを起動できません'
    $.ui.toast(`全体図を開けませんでした: ${reason}`)
    return { text: `全体図を開けませんでした(${reason})。ブラウザで開いてください: ${result.html}` }
  }
  return { text: `全体図を開きました: ${result.html}` }
}

/**
 * ペインにキーを渡す。図の部品とボタンは、押しても本体がペインにキーを渡さないので、押したときに mod が渡す。
 * 本体は、プロンプトが空でキーを持っているときだけ受け付ける(入力中の文字があれば、キーはプロンプトに残る)
 */
function focusPane($: EngineInterface, title: string): void {
  void $.ui.open({ id: PANE, title, focus: true }).catch(() => undefined)
}

async function openArtifact($: EngineInterface, artifact: Artifact): Promise<void> {
  const root = await read($, stRoot)
  const checked = checkArtifacts([{ path: artifact.path, url: artifact.url }])
  if (!checked.ok) return
  const target = artifact.path !== undefined ? abs(root, artifact.path) : artifact.url
  if (!target) return
  const ran = await $.process.run([await opener($), target]).catch(() => undefined)
  if (!ran || ran.exitCode !== 0) $.ui.toast(`開けませんでした: ${target}`)
}


/**
 * 図を動かすボタン。[◀ 前]・[次 ▶] は注目の工程を隣に移し、[現在地] は現在地に寄せ、[▲]・[▼] は図の行数の半分だけ動かす。
 * fullscreen でない表示(マウスが届かない)では、動かした先の工程(現在地なら現在地の箱)を選ぶ
 */
async function moveGraph($: EngineInterface, button: MoveButton, flow: Flow, graphHeight: number, selects: boolean): Promise<void> {
  const { session, now } = await here($)
  const model = graphModel(flow, session, now)
  const target = currentTarget(model)
  // 通し番号は書く時点の値から進める(続けて押したときに 1 回分が消えないように)
  let move: { kind: 'current' } | { kind: 'step'; step: string } | { kind: 'scroll'; rows: number }
  let select: FlowMapSelection | undefined
  if (button === 'prev' || button === 'next') {
    const focus = (await read($, stFocus)) || target?.step || ''
    const at = Math.max(0, stepIndex(model, focus))
    const index = Math.min(Math.max(0, at + (button === 'prev' ? -1 : 1)), model.steps.length - 1)
    const step = model.steps[index]?.id
    if (step === undefined) return
    await update($, stFocus, () => step)
    move = { kind: 'step', step }
    select = { kind: 'box', id: step }
  } else if (button === 'current') {
    if (target) await update($, stFocus, () => target.step)
    move = { kind: 'current' }
    select = target ? { kind: 'box', id: target.box } : undefined
  } else {
    const half = Math.max(1, Math.floor((graphHeight - 1) / 2))
    move = { kind: 'scroll', rows: button === 'up' ? -half : half }
  }
  await update($, stMove, (prev): FlowMapMove => ({ ...move, seq: prev.seq + 1, panned: prev.panned ?? 0 }))
  if (selects && select) await update($, stSelected, () => select)
}

/** 主の会話のターンの終わり:光を止め、申告からのターン数を数え、作業ツリーの新しいファイルを拾う */
async function afterTurn($: EngineInterface): Promise<void> {
  await update($, stWorking, () => false)
  turnSince = undefined
  // フローを読めない間も、作業中の記録は消す(ターンの途中でブランチを切り替えたときに残さない)
  if (pageAt) pageSoon($, await stopRequest($, pageAt, await shortId($)))
  const view = await read($, stView)
  // Claude が質問を返すなど、フローを作らずにターンを終えても、ツールを残して作成中のままにする
  // (やめるときは /flow off か /flow <名前>)
  if (view.kind === 'init') return
  if (view.kind === 'error') {
    // 直されたファイルに戻る
    await serial(() => reload($))
    return
  }
  if (view.kind !== 'connected') return
  const marked = await read($, stMarkedTurn)
  await update($, stMarkedTurn, () => false)
  await update($, stTurns, n => (marked ? 0 : n + 1))
  await serial(() => reload($))
  if (!(await isDetecting($))) {
    await update($, stMoved, () => false)
    return
  }
  const files = await snapshot($)
  // 取れなかったときは、現在地が変わったことも次のターンに持ち越す(拾う範囲が、前に取れたときからになるため)
  if (!files) return
  const moved = await read($, stMoved)
  await update($, stMoved, () => false)
  if (!(await read($, stBaselineReady))) {
    await update($, stBaseline, () => files)
    await update($, stBaselineReady, () => true)
    return
  }
  const baseline = await read($, stBaseline)
  const picked = new Set(await read($, stPicked))
  const found = newArtifacts(baseline, files, await detectOptions($), picked)
  await update($, stPicked, () => [])
  const artifacts = found.map(path => ({ path }))
  const recorded = moved ? await askFound($, artifacts) : await attachFound($, artifacts)
  await update($, stBaseline, () => (recorded ? files : files.filter(f => !found.includes(f))))
}

/** Write が新しく作ったファイルを、成果物として付ける */
async function afterWrite($: EngineInterface, written: unknown): Promise<void> {
  if (!(await isDetecting($))) return
  const opts = await detectOptions($)
  const filePath = (written as { filePath?: unknown } | undefined)?.filePath
  const real = typeof filePath === 'string' ? (await $.fs.stat(filePath, { resolve: true }).catch(() => undefined))?.realPath : undefined
  const rel = fromWrite((written ?? {}) as { type?: unknown }, real, opts)
  if (rel === undefined) return
  await update($, stPicked, list => [...list, rel])
  await attachFound($, [{ path: rel }])
}

/**
 * フローが無いリポジトリで Claude が計画・設計の文書を書いたら、その文書からフローを作るよう頼む文を返す。
 * 置き場のフォルダがあるリポジトリで、接続しておらず、/flow off していないときだけ。1 セッションに 1 回
 */
async function autoCreateAsk($: EngineInterface, path: unknown): Promise<string | undefined> {
  if (!cfg.autoCreate || typeof path !== 'string') return undefined
  if (await read($, stAutoAsked)) return undefined
  const view = await read($, stView)
  if (view.kind !== 'none') return undefined
  if ((await read($, stLink))?.mode === 'off') return undefined
  const root = (await read($, stRoot)) || (await workRoot($))
  const real = (await $.fs.stat(path, { resolve: true }).catch(() => undefined))?.realPath ?? path
  const rel = relativeInRoot(real, root) ?? relativeInRoot(path, root)
  if (rel === undefined || !isPlanDoc(rel)) return undefined
  const dir = cfg.flowDirs[0] ?? 'docs/flows'
  const folder = await $.fs.stat(abs(root, dir)).catch(() => undefined)
  if (folder?.kind !== 'dir') return undefined
  await update($, stAutoAsked, () => true)
  await registerTools($)
  return autoCreateText(rel, dir)
}

/** gh pr create の出力の PR の URL を、成果物として付ける */
async function afterBash($: EngineInterface, command: string, output: string): Promise<void> {
  if (!(await isDetecting($))) return
  await attachFound(
    $,
    prUrls(command, output).map(url => ({ url })),
  )
}

/** 次のプロンプトに添える文:外での変更、5 ターンの促し、接続や成果物の依頼 */
async function promptExtras($: EngineInterface): Promise<string[]> {
  const view = await read($, stView)
  const pendingFirst = await read($, stPending)
  if (view.kind !== 'connected' && view.kind !== 'error' && pendingFirst.length === 0) return []
  const flow = await serial(() => reload($))
  const extra: string[] = []
  const now = await read($, stView)
  if (flow && now.kind === 'connected') {
    const { text: summary, key } = await summaryOf($, flow, now.file)
    const told = await read($, stTold)
    if (told !== '' && told !== key) {
      extra.push(summary)
      await update($, stTold, () => key)
    }
    // 促すのは、このセッションで申告を始めた後だけ(別件のセッションでは促さない)
    if ((await read($, stDetecting)) && (await read($, stTurns)) >= STALE_TURNS && !(await read($, stNudged))) {
      extra.push(reminderText(flow, await shortId($)))
      await update($, stNudged, () => true)
    }
  }
  const pending = await read($, stPending)
  if (pending.length > 0) {
    for (const p of pending) if (!extra.includes(p)) extra.push(p)
    await update($, stPending, () => [])
    const latest = await read($, stView)
    if (latest.kind === 'connected') {
      const key = toldKey(latest.flow, latest.file, await shortId($))
      await update($, stTold, () => key)
    }
  }
  return extra
}

/** フローを作る依頼を Claude に送る(/flow init と、フローが無いときの /flow) */
async function startInit($: EngineInterface, doc: string | undefined, consent: string): Promise<{ text: string }> {
  void pageStop($, pageAt)
  pageAt = undefined
  // 接続を外したので、このターンの残りでは作業中の記録を入れない
  turnSince = undefined
  await setLink($, null)
  await update($, stView, (): FlowMapView => ({ kind: 'init' }))
  syncPoll($)
  await update($, stDetecting, () => false)
  await registerTools($)
  // 待つと、このコマンドが握っているターンを待つことになるので、送るだけにする(返す前に送るのは同意の条件)
  void $.prompt.submit({ text: initPromptText(doc, cfg.flowDirs[0] ?? 'docs/flows'), consent }).catch((error: unknown) => $.ui.toast(`flow init: ${String(error)}`))
  return { text: doc ? 'フローを作る依頼を Claude に送りました。' : 'フローが無いので、会話から工程を整理してフローを作るよう Claude に頼みました。' }
}

/** 主の会話で計画・設計の文書を書いたとき、フローを作る依頼をツールの結果の後に添える */
async function withAutoCreate<R extends { context?: readonly string[] }>($: EngineInterface, agentId: string | undefined, path: unknown, result: R): Promise<R> {
  if (agentId !== undefined) return result
  const ask = await autoCreateAsk($, path).catch(() => undefined)
  return ask ? { ...result, context: [...(result.context ?? []), ask] } : result
}

export const register: Register = (on, options) => {
  cfg.flowDirs = parseFlowDirs(String(options.flow_dir ?? 'docs/flows'))
  cfg.extensions = parseExtensions(String(options.artifact_extensions ?? 'md,pptx,docx,xlsx,pdf,html,ipynb'))
  cfg.autoOpen = options.auto_open_pane !== false
  cfg.autoCreate = options.auto_create !== false

  // ------------------------------------------------------------ 会話の開始と終わり

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'flow',
      description: '作業のフローと現在地をペインに出す。/flow <名前> で接続、/flow init [文書] で作成、/flow web でブラウザの全体図、/flow off で外す',
      argumentHint: '[名前 | init [文書] | web | off]',
    })
    terminal = e.surface === 'terminal'
    if (terminal) await connect($)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    // 全体図から、このセッションの作業中の記録を消す。待たないと終了までに届かないので、1 秒まで待つ。
    // フックの中ではセッションの ID がまだ前の会話のものなので、ここで取る(/clear の後は ID が変わる)
    const at = pageAt
    // 終わった会話のターンなので、この後の書き込み(/clear の後の接続など)で作業中の記録を入れない
    turnSince = undefined
    if (at) {
      const session = await shortId($).catch(() => undefined)
      if (session) await Promise.race([pageStop($, at, session), $.clock.sleep(1000)]).catch(() => undefined)
    }
    if (e.reason === 'clear' || e.reason === 'resume') {
      // フックの中ではセッションの ID が前のままで、再開の後の値はこの後に戻るので、少し待ってから接続する。
      // /clear の後は保存した接続先が残らないので、新しい会話として探し直す(設計書の接続の手順)
      $.clock.after(500, () => {
        void connect($).catch(() => undefined)
      })
    }
    return next(e)
  })

  on('prompt.context', async ($, e, next) => {
    const result = await next(e)
    const view = await read($, stView)
    if (view.kind !== 'connected') return result
    const { session, now } = await here($)
    const summary = startText(view.flow, view.file, session, otherPlaces(view.flow, session, now))
    await update($, stTold, () => toldKey(view.flow, view.file, session))
    return { ...result, blocks: [...result.blocks, { name: 'flowMap', text: summary }] }
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command) return next(e)
    const extra = await promptExtras($).catch(() => [] as string[])
    if (extra.length === 0) return next(e)
    return next({ ...e, context: [...(e.context ?? []), ...extra] })
  })

  on('turn.start', async ($, e, next) => {
    const view = await read($, stView)
    if (e.agentId === undefined && view.kind === 'connected') {
      await update($, stWorking, () => true)
      // フックの答えを待たせない(待つと最初のリクエストが遅れる)
      const root = await read($, stRoot)
      turnSince = await $.clock.now()
      pageSoon($, { root, file: view.file, flow: { flow: view.flow, version: seenVersion, replace: false }, working: { session: await shortId($), since: turnSince } })
    }
    return next(e)
  })

  // ------------------------------------------------------------ ツール

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) await afterTurn($).catch(() => undefined)
    return result
  })

  // ------------------------------------------------------------ ツール

  on('tool.call', { tool: 'mcp__flow-map__flow_mark' }, async ($, e) =>
    handleMark($, e as unknown as Record<string, unknown>).catch((error: unknown) => refused($, `フローを更新できませんでした(${String(error)})`)),
  )
  on('tool.call', { tool: 'mcp__flow-map__flow_set' }, async ($, e) =>
    handleSet($, e as unknown as Record<string, unknown>).catch((error: unknown) => refused($, `フローを更新できませんでした(${String(error)})`)),
  )

  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined || result.isError) return result
    await afterWrite($, result.result).catch(() => undefined)
    return withAutoCreate($, e.agentId, e.file_path, result)
  })

  on('tool.call', { tool: 'Edit' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined || result.isError) return result
    return withAutoCreate($, e.agentId, e.file_path, result)
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined || !/\bgh\s+pr\s+create\b/.test(e.command)) return result
    const stdout = !result.isError && result.result && typeof (result.result as { stdout?: unknown }).stdout === 'string' ? (result.result as { stdout: string }).stdout : ''
    const text = typeof result.text === 'string' ? result.text : ''
    await afterBash($, e.command, `${stdout}\n${text}`).catch(() => undefined)
    return result
  })

  on('skill.prompt', async ($, e, next) => {
    const result = await next(e)
    if (next.origin?.agentId === undefined && (await isDetecting($).catch(() => false))) {
      await commit($, (flow, ctx) => logSkill(flow, e.skill, ctx)).catch(() => undefined)
    }
    return result
  })

  // ------------------------------------------------------------ コマンド

  on('command.run', { command: 'flow' }, async ($, e) => {
    const args = e.args.trim()
    const root = (await read($, stRoot)) || (await workRoot($))
    await update($, stRoot, () => root)
    if (args === 'off') {
      await setLink($, { mode: 'off' })
      await detach($, { kind: 'none' })
      await update($, stDetecting, () => false)
      await update($, stPending, () => [])
      await update($, stTold, () => '')
      await $.ui.close({ id: PANE }).catch(() => undefined)
      void pageStop($, pageAt)
      pageAt = undefined
      turnSince = undefined
      return { text: 'このセッションの接続を外しました(フローのファイルは変えていません)。' }
    }
    if (args === 'web') return openPage($)
    if (args === 'init' || args.startsWith('init ')) {
      const doc = args.slice('init'.length).trim() || undefined
      return startInit($, doc, `Typed /flow init${doc ? ` ${doc}` : ''}`)
    }
    if (args === '') {
      await update($, stFault, () => null)
      if ((await read($, stView)).kind === 'error') await connect($)
      // ペインを開く前に、ほかのセッションやブランチの切り替えで変わったファイルを読み直す
      await serial(() => reload($))
      const view = await read($, stView)
      if (view.kind === 'connected') {
        await $.ui.open({ id: PANE, title: view.flow.title })
        return { text: `フロー「${view.flow.title}」(${view.file})` }
      }
      const found = await scan($, root)
      const flows = found.filter(f => f.loaded.ok).map(f => ({ name: f.name, title: f.loaded.ok ? f.loaded.flow.title : '', status: f.loaded.ok ? f.loaded.flow.status : '' }))
      const onlyActive = found.filter(f => f.loaded.ok && f.loaded.flow.status === 'active')
      if (onlyActive.length === 1 && onlyActive[0]) return connectTo($, root, onlyActive[0].file)
      if (flows.length === 0) {
        if (view.kind === 'error') return { text: view.message }
        // フローが無いときは、/flow init と同じく、会話から工程を整理してフローを作るよう頼む
        return startInit($, undefined, 'Typed /flow')
      }
      return { text: `接続するフローを選びます。\n${chooseText(flows)}` }
    }
    if (!isValidName(args)) return { text: `フローの名前は半角の英小文字・数字・- です(${args})` }
    for (const dir of cfg.flowDirs) {
      const file = `${dir}/${args}.flow.yaml`
      if (await $.fs.exists(abs(root, file)).catch(() => false)) return connectTo($, root, file)
    }
    return { text: `フロー ${args} がありません(${cfg.flowDirs.join(', ')})。` }
  })

  // ------------------------------------------------------------ 描画

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.hasSurvey) return next(e)
    const view = await read($, stView)
    const els = $.ui.resolve(e)
    if (view.kind === 'choose') return drawLine(els, `フロー ${view.count}件 (/flow で選ぶ)`)
    if (view.kind === 'error') return drawLine(els, view.message, COLOR.amber)
    if (view.kind === 'init') return drawLine(els, 'フローを作成中 (/flow init)')
    if (view.kind !== 'connected') return next(e)
    // ペインを自動で開くのは、会話の中でそのフローに初めて接続したときだけ(閉じた後に開き直さない)
    if (cfg.autoOpen && e.viewport?.isFullscreen === true && !paneOpened.has(view.file)) {
      paneOpened.add(view.file)
      void $.ui.open({ id: PANE, title: view.flow.title }).catch(() => undefined)
    }
    // 「申告 N ターン前」は、このセッションで申告を始めた後だけ出す
    const turns = (await read($, stDetecting)) ? await read($, stTurns) : 0
    return drawBand(els, { flow: view.flow, session: await shortId($), width: e.props.bodyColumns, turns, working: e.props.isWorking })
  })

  // 図の部品から:押した箱と、ドラッグを終えたときの注目の工程
  on('ui.message', { requestId: PANE }, async ($, e, next) => {
    if (e.element !== 'graph') return next(e)
    const data = (e.data ?? {}) as { type?: unknown; id?: unknown; step?: unknown; by?: unknown }
    if (data.type === 'select') {
      const id = typeof data.id === 'string' ? data.id : null
      await update($, stSelected, (): FlowMapSelection => (id ? { kind: 'box', id } : { kind: 'none' }))
    } else if (data.type === 'focus' && typeof data.step === 'string') {
      const step = data.step
      await update($, stFocus, () => step)
    }
    // 図の部品は、描き始めたときと現在地が変わったときにも注目の工程を送るので、ヒトの操作のときだけキーを渡す
    const view = await read($, stView)
    if (data.by === 'person' && view.kind === 'connected') focusPane($, view.flow.title)
    return {}
  })

  // 図の部品が外されたら、そのフローの版の間は図の代わりに 1 行を出す
  on('ui.fault', { requestId: PANE }, async ($, e, next) => {
    if (e.element === 'graph') {
      const view = await read($, stView)
      if (view.kind === 'connected') await update($, stFault, (): FlowMapFault => ({ reason: e.reason, updated: view.flow.updated }))
    }
    return next(e)
  })

  // 図の上での縦のホイール(二本指のスクロール)は、下の領域を送らずに図を横に動かす
  on('ui.scroll', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const at = graphRowsAt
    const row = e.pointer?.row
    if (e.origin.kind !== 'person' || row === undefined || at === undefined || row < at.top || row >= at.top + at.rows) return next(e)
    if ((await read($, stView)).kind !== 'connected') return next(e)
    const columns = e.by * WHEEL_COLUMNS
    await update($, stMove, (prev): FlowMapMove => ({ seq: prev.seq + 1, panned: (prev.panned ?? 0) + columns, kind: 'pan', columns }))
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    if (e.surface !== 'terminal') {
      const { Box } = $.ui.resolve(e)
      return <Box />
    }
    const els = $.ui.resolve(e)
    const view = await read($, stView)
    const fault = await read($, stFault)
    if (view.kind === 'connected') {
      const { session, now } = await here($)
      const height = graphHeight(graphModel(view.flow, session, now), e.props.bodyColumns, e.props.scroll.bodyRows)
      graphRowsAt = { top: HEADER_ROWS, rows: height }
      return drawPane(els, {
        flow: view.flow,
        file: view.file,
        session,
        now,
        width: e.props.bodyColumns,
        rows: e.props.scroll.bodyRows,
        working: await read($, stWorking),
        selected: await read($, stSelected),
        move: await read($, stMove),
        fault: fault !== null && fault.updated === view.flow.updated ? fault.reason : undefined,
        onOpen: artifact => {
          focusPane($, view.flow.title)
          void openArtifact($, artifact)
        },
        onSelect: selection => {
          focusPane($, view.flow.title)
          void update($, stSelected, () => selection)
        },
        onMove: button => {
          focusPane($, view.flow.title)
          void moveGraph($, button, view.flow, height, e.viewport?.isFullscreen === false)
        },
        onClose: () => {
          void $.ui.close({ id: PANE }).catch(() => undefined)
        },
        onWeb: () => {
          focusPane($, view.flow.title)
          void openPage($).catch(() => undefined)
        },
        onCopy: text => {
          focusPane($, view.flow.title)
          void $.ui
            .copy({ text })
            .then(result => $.ui.toast(result.isCopied ? `コピーしました: ${text}` : `コピーできませんでした: ${text}`))
            .catch(() => undefined)
        },
      })
    }
    if (view.kind === 'choose') return drawLine(els, `進行中のフローが ${view.count}件あります。/flow で選びます。`)
    if (view.kind === 'error') return drawLine(els, view.message, COLOR.amber)
    if (view.kind === 'init') return drawLine(els, 'フローを作成中です。')
    return drawLine(els, 'フローに接続していません。/flow <名前> か /flow init [文書]')
  })
}

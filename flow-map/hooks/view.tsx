/**
 * 1 行表示とペインの描画。色と線、表示幅に合わせた組み立て。
 * ターミナルの要素の表(`$.ui.resolve(e)`)を受け取って木を返す。
 */

import type { Elements, RenderElement } from 'claude-code'

import type { FlowMapMove, FlowMapSelection } from '../types'
import { findDetour, findRow } from './flow'
import type { Artifact, Detour, Flow, Item, LogEntry, Step } from './flow'
import { graphHeight, graphModel } from './layout'
import { COLOR, STATUS_COLOR } from './palette'
import { bandLeft, bandModel, EVENT_LABEL, itemCount, KIND_LABEL, MARK, sessionLabel, shortTime, STALE_TURNS } from './summary'
import type { Band } from './summary'

export { COLOR } from './palette'

export type Els = Elements['terminal']

// ---------------------------------------------------------------- 1 行表示

export type BandArgs = { flow: Flow; width: number; turns: number; working: boolean }

export function drawBand(els: Els, args: BandArgs): RenderElement {
  const { Box, Text, Client } = els
  const band: Band = bandModel(args.flow, args.width, args.turns)
  const glowOnDetour = band.detour !== undefined

  const left = band.steps ? (
    <Text wrap="truncate-end">
      {band.steps.map((step, index) => (
        <Text>
          {index > 0 ? <Text color={COLOR.gray}>{' › '}</Text> : ''}
          <Text color={STATUS_COLOR[step.status]} bold={step.status === 'doing'}>
            {`${step.title} ${MARK[step.status]}${step.count ? ` ${step.count}` : ''}`}
          </Text>
        </Text>
      ))}
    </Text>
  ) : (
    <Text color={COLOR.accent}>{bandLeft(band)}</Text>
  )

  return (
    <Box flexDirection="row">
      {left}
      <Text color={COLOR.gray}>{' │ いま: '}</Text>
      {band.current === undefined ? (
        <Text color={COLOR.gray}>(未選択)</Text>
      ) : glowOnDetour ? (
        <Text color={COLOR.accent} bold>
          {band.current}
        </Text>
      ) : (
        <Client key="band-glow" module="./glow.tsx" props={{ text: band.current, active: args.working, base: COLOR.accent, highlight: COLOR.glow, bold: true }} />
      )}
      {band.detour !== undefined ? <Text color={COLOR.amber}>{' ↳ '}</Text> : null}
      {band.detour !== undefined ? (
        <Client key="band-glow-detour" module="./glow.tsx" props={{ text: band.detour, active: args.working, base: COLOR.amber, highlight: COLOR.amberGlow }} />
      ) : null}
      {band.stale !== undefined && band.stale >= STALE_TURNS ? <Text color={COLOR.gray}>{` · 申告 ${band.stale}ターン前`}</Text> : null}
    </Box>
  )
}

export function drawLine(els: Els, text: string, color: string = COLOR.gray): RenderElement {
  const { Text } = els
  return (
    <Text color={color} wrap="truncate-end">
      {text}
    </Text>
  )
}

// ---------------------------------------------------------------- ペイン

/** 図を動かすボタン */
export type MoveButton = 'prev' | 'current' | 'next' | 'up' | 'down'

export type PaneArgs = {
  flow: Flow
  file: string
  width: number
  rows: number
  working: boolean
  selected: FlowMapSelection
  move: FlowMapMove
  /** 図の部品が外された理由(このフローの版で外されたときだけ) */
  fault: string | undefined
  onOpen: (artifact: Artifact) => void
  onSelect: (selection: FlowMapSelection) => void
  onMove: (button: MoveButton) => void
  onCopy: (text: string) => void
  /** ペインを閉じる(セッションは閉じない) */
  onClose: () => void
  onWeb: () => void
}

/** 成果物のボタンの名前。ラベル、ファイル名、PR の番号の順に選ぶ */
export function artifactLabel(artifact: Artifact): string {
  if (artifact.label) return artifact.label
  if (artifact.path) return artifact.path.slice(artifact.path.lastIndexOf('/') + 1)
  const pr = /\/pull\/([0-9]+)/.exec(artifact.url ?? '')
  return pr ? `PR #${pr[1]}` : (artifact.url ?? '')
}

/** 見出しに出すセッションの印。5 つ以上なら新しい 4 つと、残りの数 */
export function sessionMarks(flow: Flow): { shown: { id: string; label: string; index: number }[]; rest: number } {
  const all = flow.sessions.map((s, index) => ({ id: s.id, label: `S${index + 1}`, index }))
  if (all.length <= 4) return { shown: all, rest: 0 }
  return { shown: all.slice(-4), rest: all.length - 4 }
}

const MOVE_BUTTONS: { key: MoveButton; label: string; hotkey: string }[] = [
  { key: 'prev', label: '◀ 前', hotkey: 'p' },
  { key: 'current', label: '現在地', hotkey: 'c' },
  { key: 'next', label: '次 ▶', hotkey: 'n' },
  { key: 'up', label: '▲', hotkey: 'k' },
  { key: 'down', label: '▼', hotkey: 'j' },
]

function logLine(flow: Flow, entry: LogEntry): string {
  return `${shortTime(entry.at)} ${sessionLabel(flow, entry.session)} ${EVENT_LABEL[entry.event]}  ${entry.title}${entry.note ? `(${entry.note})` : ''}`
}

function startedBy(flow: Flow, detour: Detour): string {
  const opened = flow.log.find(entry => entry.event === 'detour_open' && entry.target === detour.id)
  return opened ? `${sessionLabel(flow, opened.session)} で開始` : ''
}

/** 選んでいる箱の題(区切りの線に出す) */
function selectionTitle(flow: Flow, selected: FlowMapSelection): string | undefined {
  if (selected.kind === 'box') return findRow(flow, selected.id)?.step.title ?? findDetour(flow, selected.id)?.detour.title
  if (selected.kind === 'session') {
    const index = flow.sessions.findIndex(s => s.id === selected.id)
    return index < 0 ? undefined : `S${index + 1}`
  }
  if (selected.kind === 'sessions') return 'セッション'
  return undefined
}

export function drawPane(els: Els, args: PaneArgs): RenderElement {
  const { Box, Text, Button, Client } = els
  const { flow } = args
  const fix = (node: RenderElement) => <Box flexShrink={0}>{node}</Box>
  const gray = (text: string, key?: string) => (
    <Text color={COLOR.gray} wrap="truncate-end" {...(key ? { key } : {})}>
      {text}
    </Text>
  )

  const artifactRow = (ownerId: string, list: Artifact[], indent: string) =>
    list.length === 0 ? null : (
      <Box flexDirection="row" flexWrap="wrap">
        {fix(<Text color={COLOR.gray}>{`${indent}成果物:`}</Text>)}
        {list.map((artifact, index) => (
          <Box marginLeft={1} flexShrink={0}>
            <Button key={`art:${ownerId}:${index}`} plain dimColor={artifact.auto === true} label={artifactLabel(artifact)} onPress={() => args.onOpen(artifact)} />
          </Box>
        ))}
      </Box>
    )

  const detourLines = (detour: Detour, indent: string): RenderElement[] => {
    const isOpen = detour.status === 'open'
    const meta = [KIND_LABEL[detour.kind], startedBy(flow, detour)].filter(Boolean).join('・')
    const out: RenderElement[] = [<Text color={isOpen ? COLOR.amber : COLOR.gray}>{`${indent}↳ ${detour.title}(${meta})`}</Text>]
    if (!isOpen && detour.result) out.push(<Text color={COLOR.gray}>{`${indent}  → ${detour.result}`}</Text>)
    const arts = artifactRow(detour.id, detour.artifacts, `${indent}  `)
    if (arts) out.push(arts)
    return out
  }

  const rowNote = (row: Item, indent: string): RenderElement | null => {
    if ((row.status === 'doing' || row.status === 'todo') && row.done_when) return gray(`${indent}完了条件: ${row.done_when}`)
    if ((row.status === 'done' || row.status === 'skipped') && row.done_note) return gray(`${indent}${row.done_note}`)
    return null
  }

  const logFor = (targets: Set<string>): RenderElement[] => {
    const lines = [...flow.log].reverse().filter(entry => targets.has(entry.target))
    if (lines.length === 0) return []
    return [<Text bold>経路</Text>, ...lines.map(entry => gray(logLine(flow, entry)))]
  }

  const stepDetail = (step: Step): RenderElement[] => {
    const out: RenderElement[] = []
    const count = step.items.length > 0 ? itemCount(step) : undefined
    out.push(
      <Text color={STATUS_COLOR[step.status]} bold>
        {`${MARK[step.status]} ${step.title}${count && count.total > 0 ? `  ${count.done}/${count.total}` : ''}`}
      </Text>,
    )
    const note = rowNote(step, '  ')
    if (note) out.push(note)
    const arts = artifactRow(step.id, step.artifacts, '  ')
    if (arts) out.push(arts)
    for (const detour of step.detours) out.push(...detourLines(detour, '  '))
    const targets = new Set<string>([step.id, ...step.detours.map(d => d.id)])
    for (const item of step.items) {
      targets.add(item.id)
      for (const d of item.detours) targets.add(d.id)
      out.push(<Text color={STATUS_COLOR[item.status]} bold={item.id === flow.current}>{`  ${MARK[item.status]} ${item.title}`}</Text>)
      const itemNote = rowNote(item, '      ')
      if (itemNote) out.push(itemNote)
      const itemArts = artifactRow(item.id, item.artifacts, '      ')
      if (itemArts) out.push(itemArts)
      for (const detour of item.detours) out.push(...detourLines(detour, '    '))
    }
    return [...out, ...logFor(targets)]
  }

  const detourDetail = (detour: Detour, from: string): RenderElement[] => {
    const isOpen = detour.status === 'open'
    const meta = [`種類: ${KIND_LABEL[detour.kind]}`, `状態: ${isOpen ? '開いている' : '閉じた'}`, `外れた行: ${from}`, startedBy(flow, detour)].filter(Boolean).join(' · ')
    const out: RenderElement[] = [
      <Text color={isOpen ? COLOR.amber : COLOR.gray} bold>
        {`↳ ${detour.title}`}
      </Text>,
      gray(`  ${meta}`),
    ]
    if (detour.result) out.push(gray(`  結果: ${detour.result}`))
    const arts = artifactRow(detour.id, detour.artifacts, '  ')
    if (arts) out.push(arts)
    return [...out, ...logFor(new Set([detour.id]))]
  }

  const sessionDetail = (id: string): RenderElement[] => {
    const index = flow.sessions.findIndex(s => s.id === id)
    const session = flow.sessions[index]
    if (!session) return [gray('セッションが見つかりません')]
    const full = session.full ?? session.id
    return [
      <Box flexDirection="row">
        {fix(<Text bold>{`S${index + 1}  `}</Text>)}
        <Text wrap="truncate-end">{full}</Text>
      </Box>,
      gray(`  最初の更新 ${shortTime(session.started)}${session.full ? '' : '(完全な ID は記録されていません)'}`),
      <Box>
        <Button key="copy-session" plain hotkey="y" label="コピー" onPress={() => args.onCopy(full)} />
      </Box>,
    ]
  }

  const sessionList = (): RenderElement[] =>
    flow.sessions.map((session, index) => (
      <Box flexDirection="row">
        {fix(<Button key={`session-row:${session.id}`} plain label={`S${index + 1}`} onPress={() => args.onSelect({ kind: 'session', id: session.id })} />)}
        {gray(`  ${session.full ?? session.id}  ${shortTime(session.started)}`)}
      </Box>
    ))

  let body: RenderElement[]
  const selected = args.selected
  if (selected.kind === 'box') {
    const row = findRow(flow, selected.id)
    const detour = findDetour(flow, selected.id)
    if (row && !row.item) body = stepDetail(row.step)
    else if (detour) body = detourDetail(detour.detour, detour.row.title)
    else body = [gray('選んだ箱が見つかりません')]
  } else if (selected.kind === 'session') body = sessionDetail(selected.id)
  else if (selected.kind === 'sessions') body = sessionList()
  else body = [...flow.log].reverse().map(entry => gray(logLine(flow, entry)))
  if (body.length === 0) body = [gray('経路はまだありません')]

  // 見出し 1 行目:題、セッションの印、最後の更新
  const marks = sessionMarks(flow)
  const header = (
    <Box flexDirection="row" justifyContent="space-between">
      <Box flexShrink={1}>
        <Text bold wrap="truncate-end">
          {flow.title}
        </Text>
      </Box>
      <Box flexDirection="row" flexShrink={0}>
        {marks.shown.map(mark => (
          <Box marginLeft={1}>
            <Button
              key={`session:${mark.id}`}
              plain
              {...(mark.index < 9 ? { hotkey: String(mark.index + 1) } : {})}
              label={mark.label}
              onPress={() => args.onSelect({ kind: 'session', id: mark.id })}
            />
          </Box>
        ))}
        {marks.rest > 0 ? (
          <Box marginLeft={1}>
            <Button key="sessions" plain hotkey="s" label={`+${marks.rest}`} onPress={() => args.onSelect({ kind: 'sessions' })} />
          </Box>
        ) : null}
        <Text color={COLOR.gray}>{`  最後の更新 ${shortTime(flow.updated)}`}</Text>
      </Box>
    </Box>
  )

  // 見出し 2 行目:図を動かすボタン
  const buttons = (
    <Box flexDirection="row" justifyContent="space-between">
      {/* 幅が足りないときは、図を動かすボタンの右側を切る(右の [全体図]・[閉じる] に重ねない) */}
      <Box flexDirection="row" flexShrink={1} overflow="hidden" height={1}>
        {MOVE_BUTTONS.map((b, index) => (
          <Box marginLeft={index === 0 ? 0 : 1} flexShrink={0}>
            <Button key={`move:${b.key}`} plain hotkey={b.hotkey} label={b.label} onPress={() => args.onMove(b.key)} />
          </Box>
        ))}
      </Box>
      <Box flexDirection="row" flexShrink={0} marginLeft={1}>
        <Button key="web" plain hotkey="o" label="全体図" onPress={() => args.onWeb()} />
        <Box marginLeft={1}>
          <Button key="close" plain hotkey="q" label="閉じる" onPress={() => args.onClose()} />
        </Box>
      </Box>
    </Box>
  )

  const model = graphModel(flow)
  const g = graphHeight(model, args.width, args.rows)
  const graph =
    args.fault !== undefined ? (
      <Box height={g}>
        <Text color={COLOR.amber} wrap="truncate-end">{`図を描けません: ${args.fault}`}</Text>
      </Box>
    ) : (
      <Client
        key="graph"
        module="./graph.tsx"
        width={args.width}
        height={g}
        props={{ model, columns: args.width, rows: g, working: args.working, selected: selected.kind === 'box' ? selected.id : null, move: args.move }}
      />
    )

  const title = selectionTitle(flow, selected)
  const rule = (
    <Box flexDirection="row" justifyContent="space-between">
      <Box flexShrink={1}>
        <Text color={COLOR.gray} wrap="truncate-end">
          {`── ${title ? `詳細: ${title}` : '経路'} ${'─'.repeat(Math.max(0, args.width))}`}
        </Text>
      </Box>
      {selected.kind !== 'none' ? (
        <Box flexShrink={0} marginLeft={1}>
          <Button key="back" plain hotkey="b" label="経路へ" onPress={() => args.onSelect({ kind: 'none' })} />
        </Box>
      ) : null}
    </Box>
  )

  return (
    <Box flexDirection="column">
      {header}
      {buttons}
      {graph}
      {rule}
      <Box overflowY="scroll" flexDirection="column">
        {body}
      </Box>
    </Box>
  )
}

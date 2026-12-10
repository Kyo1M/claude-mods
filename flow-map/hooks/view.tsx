/**
 * 1 行表示とペインの描画。色と線、表示幅に合わせた組み立て。
 * ターミナルの要素の表(`$.ui.resolve(e)`)を受け取って木を返す。
 */

import type { Elements, RenderElement } from 'claude-code'

import type { Artifact, Detour, Flow, Item } from './flow'
import { bandLeft, bandModel, EVENT_LABEL, itemCount, KIND_LABEL, MARK, position, sessionLabel, shortTime, STALE_TURNS } from './summary'
import type { Band } from './summary'

export type Els = Elements['terminal']

export const COLOR = {
  done: '#8fbf7f',
  accent: '#7fb8ff',
  glow: '#f2f8ff',
  gray: '#7c818c',
  amber: '#e8a93a',
  amberGlow: '#fff3d6',
} as const

const STATUS_COLOR = { done: COLOR.done, doing: COLOR.accent, todo: COLOR.gray, skipped: COLOR.gray } as const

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

export type PaneArgs = {
  flow: Flow
  file: string
  width: number
  rows: number
  working: boolean
  onOpen: (artifact: Artifact) => void
}

/** 成果物のボタンの名前。ラベル、ファイル名、PR の番号の順に選ぶ */
export function artifactLabel(artifact: Artifact): string {
  if (artifact.label) return artifact.label
  if (artifact.path) return artifact.path.slice(artifact.path.lastIndexOf('/') + 1)
  const pr = /\/pull\/([0-9]+)/.exec(artifact.url ?? '')
  return pr ? `PR #${pr[1]}` : (artifact.url ?? '')
}

export function drawPane(els: Els, args: PaneArgs): RenderElement {
  const { Box, Text, Button, Client } = els
  const { flow } = args
  const here = position(flow)
  const glowId = here.detour?.id ?? here.row?.id
  const lines: RenderElement[] = []
  // 線・印・矢印・ボタンは縮めず、題と結果だけを幅に合わせて切る(縮めると折り返して行が崩れる)
  const fix = (node: RenderElement) => <Box flexShrink={0}>{node}</Box>
  const fit = (node: RenderElement, shrink = 1) => <Box flexShrink={shrink}>{node}</Box>

  const artifacts = (ownerId: string, list: Artifact[]) =>
    list.map((artifact, index) => (
      <Box marginLeft={1} flexShrink={0}>
        <Button key={`art:${ownerId}:${index}`} plain dimColor={artifact.auto === true} label={artifactLabel(artifact)} onPress={() => args.onOpen(artifact)} />
      </Box>
    ))

  const title = (id: string, text: string, color: string, bold: boolean, isDetour: boolean) =>
    fit(
    id === glowId ? (
      <Client
        key={`glow:${id}`}
        module="./glow.tsx"
        props={{ text, active: args.working, base: color, highlight: isDetour ? COLOR.amberGlow : COLOR.glow, bold }}
      />
    ) : (
      <Text color={color} bold={bold} wrap="truncate-end">
        {text}
      </Text>
    ),
    )

  const startedBy = (detour: Detour) => {
    const opened = flow.log.find(entry => entry.event === 'detour_open' && entry.target === detour.id)
    return opened ? `${sessionLabel(flow, opened.session)} で開始` : ''
  }

  const detourLines = (rail: RenderElement | null, row: Item, indent: string) =>
    row.detours.map(detour => {
      const isOpen = detour.status === 'open'
      const meta = [KIND_LABEL[detour.kind], isOpen ? startedBy(detour) : ''].filter(Boolean).join('・')
      return (
        <Box flexDirection="row">
          {rail}
          {fix(<Text color={isOpen ? COLOR.amber : COLOR.gray}>{`${indent}╰─↳ `}</Text>)}
          {title(detour.id, detour.title, isOpen ? COLOR.amber : COLOR.gray, false, true)}
          {fit(
            <Text color={isOpen ? COLOR.amber : COLOR.gray} wrap="truncate-end">
              {isOpen ? `(${meta})` : detour.result ? ` → ${detour.result}` : ''}
            </Text>,
            // 題より結果を先に縮める
            8,
          )}
          {artifacts(detour.id, detour.artifacts)}
        </Box>
      )
    })

  const noteLine = (rail: RenderElement | null, row: Item, indent: string) => {
    if (row.status === 'doing' && row.done_when) {
      return (
        <Box flexDirection="row">
          {rail}
          <Text color={COLOR.gray} wrap="truncate-end">{`${indent}完了条件: ${row.done_when}`}</Text>
        </Box>
      )
    }
    if ((row.status === 'done' || row.status === 'skipped') && row.done_note) {
      return (
        <Box flexDirection="row">
          {rail}
          <Text color={COLOR.gray} wrap="truncate-end">{`${indent}${row.done_note}`}</Text>
        </Box>
      )
    }
    return null
  }

  for (const step of flow.steps) {
    const color = STATUS_COLOR[step.status]
    const count = step.items.length > 0 && step.status === 'doing' ? itemCount(step) : undefined
    lines.push(
      <Box flexDirection="row">
        {fix(<Text color={color}>{`${MARK[step.status]} `}</Text>)}
        {title(step.id, step.title, color, step.status === 'doing', false)}
        {count ? fix(<Text color={COLOR.gray}>{`  ${count.done}/${count.total}`}</Text>) : null}
        {artifacts(step.id, step.artifacts)}
      </Box>,
    )
    const stepNote = step.items.length === 0 ? noteLine(null, step, '    ') : null
    if (stepNote) lines.push(stepNote)
    lines.push(...detourLines(null, step, '  '))

    for (const item of step.items) {
      const solid = item.status === 'done' || item.status === 'doing'
      const rail = fix(<Text color={solid ? STATUS_COLOR[item.status] : COLOR.gray}>{solid ? ' ┃ ' : ' ╎ '}</Text>)
      const itemColor = STATUS_COLOR[item.status]
      lines.push(
        <Box flexDirection="row">
          {rail}
          {fix(<Text color={itemColor}>{`${MARK[item.status]} `}</Text>)}
          {title(item.id, item.title, itemColor, item.id === flow.current, false)}
          {artifacts(item.id, item.artifacts)}
        </Box>,
      )
      const note = noteLine(rail, item, '    ')
      if (note) lines.push(note)
      lines.push(...detourLines(rail, item, '  '))
    }
  }

  const room = Math.max(0, args.rows - lines.length - 3)
  const log = [...flow.log].reverse().slice(0, room)

  return (
    <Box flexDirection="column">
      <Box flexDirection="row" justifyContent="space-between">
        {fit(
          <Text bold wrap="truncate-end">
            {flow.title}
          </Text>,
        )}
        {fix(<Text color={COLOR.gray}>{` 最後の更新 ${shortTime(flow.updated)}`}</Text>)}
      </Box>
      {lines}
      {log.length > 0 ? <Text> </Text> : null}
      {log.length > 0 ? <Text bold>経路</Text> : null}
      {log.map(entry => (
        <Text color={COLOR.gray} wrap="truncate-end">
          {`${shortTime(entry.at)} ${sessionLabel(flow, entry.session)} ${EVENT_LABEL[entry.event]}  ${entry.title}${entry.note ? `(${entry.note})` : ''}`}
        </Text>
      ))}
    </Box>
  )
}

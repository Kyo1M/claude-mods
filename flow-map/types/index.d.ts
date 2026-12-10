export type FlowMapRowStatus = 'todo' | 'doing' | 'done' | 'skipped'
export type FlowMapFlowStatus = 'active' | 'done' | 'closed'
export type FlowMapDetourKind = 'data' | 'question' | 'design' | 'review' | 'other'
export type FlowMapDetourStatus = 'open' | 'closed'
export type FlowMapMarkEvent = 'start' | 'done' | 'skip' | 'reopen' | 'detour_open' | 'detour_close' | 'artifact_add' | 'artifact_remove'
export type FlowMapLogEvent = FlowMapMarkEvent | 'init' | 'add' | 'edit' | 'status' | 'artifact' | 'skill' | 'session'

export type FlowMapArtifact = { path?: string; url?: string; label?: string; auto?: boolean }

export type FlowMapDetour = {
  id: string
  title: string
  kind: FlowMapDetourKind
  status: FlowMapDetourStatus
  result: string
  artifacts: FlowMapArtifact[]
}

export type FlowMapItem = {
  id: string
  title: string
  status: FlowMapRowStatus
  done_when: string
  done_note: string
  artifacts: FlowMapArtifact[]
  detours: FlowMapDetour[]
}

export type FlowMapStep = FlowMapItem & { items: FlowMapItem[] }

export type FlowMapSessionEntry = { id: string; started: string }

export type FlowMapLogEntry = {
  at: string
  session: string
  event: FlowMapLogEvent
  target: string
  title: string
  note: string
}

export type FlowMapFlow = {
  version: 1
  title: string
  source: string
  status: FlowMapFlowStatus
  current: string
  updated: string
  steps: FlowMapStep[]
  sessions: FlowMapSessionEntry[]
  log: FlowMapLogEntry[]
}

/** 会話と一緒に保存する接続先。`off` は /flow off で外したこと */
export type FlowMapLink = { mode: 'connected'; file: string } | { mode: 'off' }

/** 表示と比較のための写し。正本はファイル */
export type FlowMapView =
  | { kind: 'none' }
  | { kind: 'connected'; file: string; flow: FlowMapFlow }
  | { kind: 'choose'; count: number }
  | { kind: 'error'; message: string }
  | { kind: 'init' }

declare module 'claude-code' {
  interface PluginState {
    'flow-map': {
      /** 接続先(lasts: transcript) */
      link: Shaped<FlowMapLink | null>
      /** 作業ツリーのルート(絶対パス) */
      root: string
      view: Shaped<FlowMapView>
      /** Claude に最後に伝えた現在地の要約 */
      told: string
      /** 次のプロンプトに添える Claude 向けの文 */
      pending: string[]
      /** Claude の最後の申告からのターン数(主の会話) */
      turns: number
      /** このターンに申告があったか */
      markedTurn: boolean
      /** 5 ターンの促しを出したか */
      nudged: boolean
      /** このセッションで最初の申告があったか(自動検出を始めたか) */
      detecting: boolean
      /** 作業ツリーの新しいファイルの基準 */
      baseline: string[]
      /** このターンに Write で拾ったファイル */
      picked: string[]
      /** 主の会話のターンの実行中か */
      working: boolean
      /** 作業ツリーの基準を取れたか */
      baselineReady: boolean
    }
  }
}

export type FlowMapRowStatus = 'todo' | 'doing' | 'done' | 'skipped'
export type FlowMapFlowStatus = 'active' | 'done' | 'closed'
/** version: 1 の横道の種類。横道から読んだ枝だけが持つ */
export type FlowMapBranchKind = 'data' | 'question' | 'design' | 'review' | 'other'
export type FlowMapMarkEvent = 'start' | 'done' | 'skip' | 'reopen' | 'artifact_add' | 'artifact_remove'
/** detour_open・detour_close は version: 1 のファイルの経路にあり、読むだけで新しくは作らない */
export type FlowMapLogEvent =
  | FlowMapMarkEvent
  | 'merge'
  | 'move'
  | 'init'
  | 'add'
  | 'edit'
  | 'status'
  | 'artifact'
  | 'skill'
  | 'session'
  | 'detour_open'
  | 'detour_close'

export type FlowMapArtifact = { path?: string; url?: string; label?: string; auto?: boolean }

export type FlowMapItem = {
  id: string
  title: string
  status: FlowMapRowStatus
  done_when: string
  done_note: string
  artifacts: FlowMapArtifact[]
}

/**
 * 工程。from を持つものが枝で、分かれた元(本流の工程か、その項目)の id を指す。
 * to は完了した枝の合流先(本流の工程の id)。kind は version: 1 の横道から読んだ枝だけが持つ
 */
export type FlowMapStep = FlowMapItem & { items: FlowMapItem[]; from?: string; to?: string; kind?: FlowMapBranchKind }

/**
 * id は先頭 8 桁。full は完全な ID(full を持たない版で作ったファイルには無い)。
 * current はそのセッションの現在地。空の文字列は「現在地が無い」、キーが無いのは「まだ書いていない」(フローの current を使う)
 */
export type FlowMapSessionEntry = { id: string; full?: string; started: string; current?: string }

export type FlowMapLogEntry = {
  at: string
  session: string
  event: FlowMapLogEvent
  target: string
  title: string
  note: string
}

export type FlowMapFlow = {
  version: 2
  title: string
  /** 何のための作業か。version: 1 から読んだファイルでは空 */
  goal: string
  source: string
  status: FlowMapFlowStatus
  /** 状態の申告を最後に行ったセッションの現在地 */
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

/** ペインで選んでいるもの。box は工程か枝の id、session はセッションの id(先頭 8 桁)、sessions はセッションの一覧 */
export type FlowMapSelection = { kind: 'none' } | { kind: 'box'; id: string } | { kind: 'session'; id: string } | { kind: 'sessions' }

/**
 * 図を動かす指示。panned はホイールで横に動かした桁数の累計で、どの指示にも引き継ぐ
 * (部品が描き直す前に目盛りが続いても、前に描いたときとの差を動かせば取りこぼさない)
 */
export type FlowMapMove = { seq: number; panned?: number } & (
  | { kind: 'current' }
  | { kind: 'step'; step: string }
  | { kind: 'scroll'; rows: number }
  | { kind: 'pan'; columns: number }
)

export type FlowMapFault = { reason: string; updated: string }

declare module 'claude-code' {
  interface PluginState {
    'flow-map': {
      /** 接続先(lasts: transcript) */
      link: Shaped<FlowMapLink | null>
      /** 作業ツリーのルート(絶対パス) */
      root: string
      view: Shaped<FlowMapView>
      /** Claude に最後に伝えた現在地の要約(ほかのセッションの現在地を除く。比較に使う) */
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
      /** 計画・設計の文書を書いたときに、フローを作るよう Claude に頼んだか(1 セッションに 1 回) */
      autoAsked: boolean
      /** 作業ツリーの新しいファイルの基準 */
      baseline: string[]
      /** このターンに Write で拾ったファイル */
      picked: string[]
      /** このターンの中で、このセッションの現在地が変わったか */
      moved: boolean
      /** 主の会話のターンの実行中か */
      working: boolean
      /** 作業ツリーの基準を取れたか */
      baselineReady: boolean
      /** ペインで選んでいる箱かセッションの印 */
      selected: Shaped<FlowMapSelection>
      /** ペインの図の注目の工程 */
      focus: string
      /** ペインの図を動かす指示 */
      move: Shaped<FlowMapMove>
      /** 図の部品が外された理由と、そのときのフローの更新日時 */
      fault: Shaped<FlowMapFault | null>
    }
  }
}

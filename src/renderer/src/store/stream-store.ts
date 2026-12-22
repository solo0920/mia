import { create } from 'zustand'
import { validateEegStreamChunkEvent } from '../../../shared/streaming'
import type {
  EegStreamChunkEvent,
  EegStreamConnectionState,
  EegStreamSessionState,
  EegStreamStatus,
  MiaApi,
  Unsubscribe
} from '../../../shared/types'

export const STREAM_MAX_WINDOW_SECONDS = 60
const HARD_MAX_CHUNKS = 4096

export interface StreamGapMarker {
  afterSequence: number | null
  beforeSequence: number
  missingCount: number
}

export type StreamIndicatorState =
  | 'failed'
  | 'reconnecting'
  | 'paused'
  | 'playing'
  | 'connecting'
  | 'stopped'

export const STREAM_INDICATOR_LABELS: Record<StreamIndicatorState, string> = {
  failed: '失敗',
  reconnecting: '重連中',
  paused: '暫停',
  playing: '播放中',
  connecting: '連線中',
  stopped: '停止'
}

export function deriveStreamIndicator(
  status: Pick<StreamStoreState, 'connectionState' | 'sessionState'> & { pendingStart?: boolean }
): StreamIndicatorState {
  if (
    status.connectionState === 'failed' ||
    status.connectionState === 'unavailable' ||
    status.connectionState === 'stale' ||
    status.sessionState === 'FAILED'
  ) {
    return 'failed'
  }
  if (status.connectionState === 'reconnecting') return 'reconnecting'
  if (status.connectionState === 'connected' && status.sessionState === 'PAUSED') return 'paused'
  if (status.connectionState === 'connected' && status.sessionState === 'RUNNING') return 'playing'
  if (
    status.connectionState === 'connecting' ||
    status.pendingStart === true ||
    (status.connectionState === 'connected' &&
      (status.sessionState === 'CREATED' || status.sessionState === 'READY'))
  ) {
    return 'connecting'
  }
  return 'stopped'
}

export interface StreamStoreState {
  sessionId: string | null
  streamId: string | null
  connectionState: EegStreamConnectionState
  sessionState: EegStreamSessionState
  reason: string | null
  speed: number
  lastSequence: number | null
  nextSequence: number
  receivedChunks: number
  receivedSamples: number
  totalChunks: number
  totalSamples: number
  missingTailChunks: number
  incomplete: boolean
  droppedChunks: number
  droppedSamples: number
  proxyDroppedChunks: number
  proxyDroppedSamples: number
  missedChunks: number
  duplicateChunks: number
  lastLatencyMs: number
  userPauseIntent: boolean
  reconnectAttempt: number
  pausePending: boolean
  message: string | null
  pendingStart: boolean
  localMissed: number
  localDuplicate: number
  chunks: EegStreamChunkEvent[]
  gaps: StreamGapMarker[]
  channels: string[]
  samplingRate: number
  unit: string

  beginStart(): void
  applyStatus(status: EegStreamStatus): void
  applyChunkEvent(raw: unknown): void
  reset(): void
}

function initialState() {
  return {
    sessionId: null,
    streamId: null,
    connectionState: 'idle' as EegStreamConnectionState,
    sessionState: 'STOPPED' as EegStreamSessionState,
    reason: null,
    speed: 1,
    lastSequence: null as number | null,
    nextSequence: 0,
    receivedChunks: 0,
    receivedSamples: 0,
    totalChunks: 0,
    totalSamples: 0,
    missingTailChunks: 0,
    incomplete: false,
    droppedChunks: 0,
    droppedSamples: 0,
    proxyDroppedChunks: 0,
    proxyDroppedSamples: 0,
    missedChunks: 0,
    duplicateChunks: 0,
    lastLatencyMs: 0,
    userPauseIntent: false,
    reconnectAttempt: 0,
    pausePending: false,
    message: null as string | null,
    pendingStart: false,
    localMissed: 0,
    localDuplicate: 0,
    chunks: [] as EegStreamChunkEvent[],
    gaps: [] as StreamGapMarker[],
    channels: [] as string[],
    samplingRate: 0,
    unit: 'µV'
  }
}

let attachedMia: MiaApi | null = null
let offChunk: Unsubscribe | null = null
let offStatus: Unsubscribe | null = null

export function attachStreamListeners(mia: MiaApi): void {
  if (attachedMia === mia && offChunk && offStatus) return
  detachStreamListeners()
  attachedMia = mia
  offChunk = mia.eegStream.onChunk((chunk) => {
    useStreamStore.getState().applyChunkEvent(chunk)
  })
  offStatus = mia.eegStream.onStatus((status) => {
    useStreamStore.getState().applyStatus(status)
  })
}

export function detachStreamListeners(): void {
  const chunkOff = offChunk
  const statusOff = offStatus
  offChunk = null
  offStatus = null
  attachedMia = null
  try {
    chunkOff?.()
  } catch {
    /* ignore */
  }
  try {
    statusOff?.()
  } catch {
    /* ignore */
  }
}

export function isStreamListening(): boolean {
  return attachedMia !== null && offChunk !== null && offStatus !== null
}

export function isTerminalStatus(status: Pick<EegStreamStatus, 'sessionState' | 'connectionState'>): boolean {
  return (
    status.sessionState === 'STOPPED' ||
    status.sessionState === 'FAILED' ||
    status.connectionState === 'stopped' ||
    status.connectionState === 'stale' ||
    status.connectionState === 'failed'
  )
}

function trimWindow(
  chunks: EegStreamChunkEvent[],
  latestEndSample: number,
  samplingRate: number
): EegStreamChunkEvent[] {
  if (chunks.length === 0) return chunks
  const rate = samplingRate > 0 ? samplingRate : 256
  const cutoff = Math.max(0, latestEndSample - STREAM_MAX_WINDOW_SECONDS * rate)
  let kept = chunks.filter((chunk) => chunk.first_sample_index + chunk.sample_count > cutoff)
  if (kept.length > HARD_MAX_CHUNKS) kept = kept.slice(kept.length - HARD_MAX_CHUNKS)
  return kept
}

export const useStreamStore = create<StreamStoreState>((set, get) => ({
  ...initialState(),

  beginStart() {
    set({
      ...initialState(),
      pendingStart: true,
      connectionState: 'connecting',
      sessionState: 'CREATED'
    })
  },

  reset() {
    set(initialState())
  },

  applyStatus(status: EegStreamStatus) {
    if (!status || typeof status !== 'object') return
    const state = get()
    const incomingSession = status.sessionId ?? null
    const incomingStream = status.streamId ?? null
    if (state.sessionId !== null && incomingSession !== state.sessionId) {
      return // stale event from another session
    }
    if (
      state.sessionId === null &&
      incomingSession !== null &&
      !state.pendingStart &&
      state.connectionState !== 'connecting'
    ) {
      return
    }
    if (state.streamId !== null && incomingStream !== null && incomingStream !== state.streamId) {
      return
    }
    const terminal = isTerminalStatus(status)
    const totalChunks = status.totalChunks > 0 ? status.totalChunks : state.totalChunks
    const totalSamples = status.totalSamples > 0 ? status.totalSamples : state.totalSamples
    const localMissed = state.localMissed
    const localDuplicate = state.localDuplicate
    const missedChunks = Math.max(status.missedChunks ?? 0, localMissed)
    const duplicateChunks = Math.max(status.duplicateChunks ?? 0, localDuplicate)
    let missingTail = Math.max(0, status.missingTailChunks ?? 0)
    let incomplete = Boolean(status.incomplete)
    if (terminal && totalChunks > 0) {
      const lastApplied = state.lastSequence
      const tailFromApplied = Math.max(0, totalChunks - 1 - (lastApplied ?? -1))
      missingTail = Math.max(missingTail, tailFromApplied)
      if (tailFromApplied > 0) {
        // keep local gap accounting aligned for tail chunks not yet applied
      }
      incomplete =
        incomplete || missingTail > 0 || state.receivedChunks < totalChunks
    }
    const nextPending =
      incomingSession !== null || terminal || status.connectionState === 'unavailable'
        ? false
        : state.pendingStart || status.connectionState === 'connecting'
    set({
      sessionId: incomingSession ?? state.sessionId,
      streamId: incomingStream ?? state.streamId,
      connectionState: status.connectionState,
      sessionState: status.sessionState,
      reason: status.reason,
      speed: status.speed,
      nextSequence: status.nextSequence,
      totalChunks,
      totalSamples,
      missingTailChunks: missingTail,
      incomplete,
      droppedChunks: status.droppedChunks,
      droppedSamples: status.droppedSamples,
      proxyDroppedChunks: status.proxyDroppedChunks,
      proxyDroppedSamples: status.proxyDroppedSamples,
      missedChunks,
      duplicateChunks,
      lastLatencyMs: status.lastLatencyMs ?? state.lastLatencyMs,
      userPauseIntent: status.userPauseIntent,
      reconnectAttempt: status.reconnectAttempt,
      pausePending: status.pausePending,
      message: status.message,
      pendingStart: nextPending
    })
    if (terminal) {
      // Terminal/stop/failure detaches IPC subscriptions; a new start
      // explicitly reattaches through the panel action.
      detachStreamListeners()
    }
  },

  applyChunkEvent(raw: unknown) {
    const parsed = validateEegStreamChunkEvent(raw)
    if (!parsed.ok) return
    const chunk = parsed.value
    const state = get()
    if (state.sessionId === null) {
      if (!state.pendingStart) return
    } else if (chunk.session_id !== state.sessionId) {
      return
    }
    if (state.streamId !== null && chunk.stream_id !== state.streamId) return
    if (isTerminalStatus(state)) return
    if (state.totalChunks > 0 && (chunk.sequence < 0 || chunk.sequence >= state.totalChunks)) {
      return
    }
    if (state.lastSequence !== null && chunk.sequence <= state.lastSequence) {
      const localDuplicate = state.localDuplicate + 1
      set({
        localDuplicate,
        duplicateChunks: Math.max(state.duplicateChunks, localDuplicate)
      })
      return
    }
    const streamId = state.streamId ?? chunk.stream_id
    const channels = state.channels.length > 0 ? state.channels : chunk.channels
    const samplingRate = chunk.sampling_rate
    let localMissed = state.localMissed
    let gaps = state.gaps
    const previous = state.lastSequence
    if (chunk.sequence > (previous ?? -1) + 1) {
      const gapStart = (previous ?? -1) + 1
      localMissed += chunk.sequence - gapStart
      gaps = [
        ...gaps,
        {
          afterSequence: previous,
          beforeSequence: chunk.sequence,
          missingCount: chunk.sequence - gapStart
        }
      ]
    }
    const receivedChunks = state.receivedChunks + 1
    const receivedSamples = state.receivedSamples + chunk.sample_count
    const nextChunks = [...state.chunks, chunk]
    const latestEnd = Math.max(
      chunk.first_sample_index + chunk.sample_count,
      nextChunks.length > 0
        ? Math.max(
            ...nextChunks.map((entry) => entry.first_sample_index + entry.sample_count)
          )
        : 0
    )
    const trimmed = trimWindow(nextChunks, latestEnd, samplingRate)
    const oldestSequence = trimmed.length > 0 ? trimmed[0]!.sequence : chunk.sequence
    const prunedGaps = gaps.filter(
      (gap) => gap.beforeSequence >= oldestSequence && gap.beforeSequence <= chunk.sequence
    )
    set({
      sessionId: state.sessionId ?? chunk.session_id,
      streamId,
      channels,
      samplingRate,
      unit: chunk.unit,
      lastSequence: chunk.sequence,
      receivedChunks,
      receivedSamples,
      localMissed,
      missedChunks: Math.max(state.missedChunks, localMissed),
      chunks: trimmed,
      gaps: prunedGaps,
      pendingStart: state.pendingStart && state.sessionId === null ? false : state.pendingStart
    })
  }
}))

export function resetStreamStoreForTests(): void {
  detachStreamListeners()
  useStreamStore.setState(initialState())
}

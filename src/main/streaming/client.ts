import {
  decodeDspBinaryPacket,
  parseStreamServerFrame,
  STREAM_FIXTURE_DATASET_ID,
  STREAM_FIXTURE_DATASET_VERSION,
  STREAM_ORIGIN,
  STREAM_PROXY_QUEUE_CAPACITY,
  STREAM_SPEED_MAX,
  STREAM_SPEED_MIN,
  STREAM_SUBPROTOCOL,
  STREAM_TICKET_PREFIX,
  validateStreamSpeed,
  type StreamAckFrame,
  type StreamErrorFrame,
  type StreamHeartbeatAckFrame,
  type StreamStatusFrame,
} from '../../shared/streaming'
import type {
  DspChunkRequest,
  DspCreateRequest,
  DspDeleteResult,
  DspPacketResult,
  DspSessionResult,
  EegStreamChunkEvent,
  EegStreamConnectionState,
  EegStreamInferenceChunkRequest,
  EegStreamInferenceChunkResult,
  EegStreamInferenceDeleteResult,
  EegStreamInferenceSession,
  EegStreamSessionState,
  EegStreamStatus
} from '../../shared/types'

export class StreamClientError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status?: number
  ) {
    super(message)
    this.name = 'StreamClientError'
  }
}

export interface StreamWebSocketLike {
  readyState?: number
  protocol?: string
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener?(type: string, listener: (event: unknown) => void): void
  removeEventListener?(type: string, listener: (event: unknown) => void): void
  onopen?: ((event: unknown) => void) | null
  onmessage?: ((event: { data: unknown }) => void) | null
  onerror?: ((event: unknown) => void) | null
  onclose?: ((event: { code?: number; reason?: string }) => void) | null
}

export type StreamWebSocketConstructor = new (
  url: string,
  init: { protocols: string[]; headers: Record<string, string> }
) => StreamWebSocketLike

export interface StreamClientConfig {
  proxyQueueCapacity: number
  statusThrottleMs: number
  reconnectWindowMs: number
  reconnectDelaysMs: number[]
  commandTimeoutMs: number
  heartbeatIntervalMs: number
  heartbeatTimeoutMs: number
}

export interface StreamClientOptions {
  getBaseUrl: () => string
  getToken: () => string
  getServerInstanceId?: () => string | null
  fetchImpl?: typeof fetch
  WebSocketImpl?: StreamWebSocketConstructor
  createWebSocket?: (url: string, ticket: string) => StreamWebSocketLike
  randomUUID?: () => string
  now?: () => number
  setTimeout?: (handler: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
  onChunk?: (chunk: EegStreamChunkEvent) => void | Promise<void>
  onStatus?: (status: EegStreamStatus) => void
  log?: (event: string, meta?: Record<string, unknown>) => void
  config?: Partial<StreamClientConfig>
}

interface PendingCommand {
  commandId: string
  action: string
  resolve: (frame: StreamAckFrame) => void
  reject: (err: Error) => void
  timer: unknown
}

interface SessionCreateResponse {
  session_id: string
  stream_id: string
  server_instance_id: string
  total_chunks: number
  total_samples: number
  state: string
  reason: string | null
  source_sha256?: string
  channels?: string[]
  sampling_rate?: number
}

interface TicketResponse {
  ticket: string
  session_id: string
  server_instance_id: string
  expires_in_ms?: number
}

interface SummaryResponse {
  session_id: string
  stream_id: string
  server_instance_id: string
  state: EegStreamSessionState
  reason: string | null
  total_chunks: number
  total_samples: number
  last_emitted_sequence: number | null
  next_sequence: number
  dropped_chunks: number
  dropped_samples: number
  speed?: number
  error_message?: string | null
}

const DEFAULT_CONFIG: StreamClientConfig = {
  proxyQueueCapacity: STREAM_PROXY_QUEUE_CAPACITY,
  statusThrottleMs: 250,
  reconnectWindowMs: 30_000,
  reconnectDelaysMs: [250, 1000, 2000],
  commandTimeoutMs: 5_000,
  heartbeatIntervalMs: 5_000,
  heartbeatTimeoutMs: 15_000
}

function createInitialStatus(): EegStreamStatus {
  return {
    sessionId: null,
    streamId: null,
    connectionState: 'idle',
    sessionState: 'STOPPED',
    reason: null,
    speed: 1.0,
    lastSequence: null,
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
    message: null
  }
}

function defaultCreateWebSocketFactory(
  impl: StreamWebSocketConstructor | undefined
): (url: string, ticket: string) => StreamWebSocketLike {
  return (url: string, ticket: string): StreamWebSocketLike => {
    const Ctor =
      impl ??
      ((globalThis as { WebSocket?: unknown }).WebSocket as StreamWebSocketConstructor | undefined)
    if (typeof Ctor !== 'function') {
      throw new StreamClientError(
        'STREAM_WS_UNSUPPORTED',
        '實際 Electron 主程序 runtime 不具備可用於本機串流的內建 WebSocket，已拒絕連線'
      )
    }
    const protocols = [STREAM_SUBPROTOCOL, `${STREAM_TICKET_PREFIX}${ticket}`]
    const init = { protocols, headers: { Origin: STREAM_ORIGIN } }
    try {
      return new Ctor(url, init)
    } catch {
      throw new StreamClientError(
        'STREAM_WS_UNSUPPORTED',
        '實際 Electron 主程序 runtime 的 WebSocket 不支援 Origin／subprotocol 初始化選項，已拒絕連線'
      )
    }
  }
}

function attachWsListener(
  ws: StreamWebSocketLike,
  type: string,
  listener: (event: unknown) => void
): () => void {
  if (typeof ws.addEventListener === 'function') {
    ws.addEventListener(type, listener)
    return () => {
      try {
        ws.removeEventListener?.(type, listener)
      } catch {
        /* ignore */
      }
    }
  }
  const prop = `on${type}` as 'onopen' | 'onmessage' | 'onerror' | 'onclose'
  ;(ws as unknown as Record<string, unknown>)[prop] = listener
  return () => {
    try {
      ;(ws as unknown as Record<string, unknown>)[prop] = null
    } catch {
      /* ignore */
    }
  }
}

function wsDataToString(data: unknown): string {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data))
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
  }
  return String(data)
}

class ChunkDeliveryQueue {
  private pending: EegStreamChunkEvent[] = []
  private draining = false
  private current: EegStreamChunkEvent | null = null
  private generation = 0

  constructor(
    private readonly capacity: number,
    private readonly deliver: (chunk: EegStreamChunkEvent) => void | Promise<void>,
    private readonly onDelivered: (chunk: EegStreamChunkEvent) => void,
    private readonly onDropped: (chunk: EegStreamChunkEvent) => void
  ) {}

  get size(): number {
    return this.pending.length
  }

  get currentChunk(): EegStreamChunkEvent | null {
    return this.current
  }

  enqueue(chunk: EegStreamChunkEvent): void {
    if (this.pending.length >= this.capacity) {
      const dropped = this.pending.shift()
      if (dropped) this.onDropped(dropped)
    }
    this.pending.push(chunk)
    void this.drain()
  }

  private async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    const generation = this.generation
    try {
      while (this.pending.length > 0) {
        if (generation !== this.generation) break
        const chunk = this.pending.shift()
        if (!chunk) break
        this.current = chunk
        let result: void | Promise<void>
        try {
          result = this.deliver(chunk)
        } catch {
          result = undefined
        }
        if (result && typeof (result as Promise<void>).then === 'function') {
          try {
            await result
          } catch {
            /* delivery errors are isolated; main still counts as attempted */
          }
          if (generation !== this.generation) break
        }
        this.current = null
        this.onDelivered(chunk)
      }
    } finally {
      this.current = null
      this.draining = false
      if (this.pending.length > 0 && generation === this.generation) {
        void this.drain()
      }
    }
  }

  clear(options: { markDropped: boolean; includeCurrent?: boolean }): void {
    this.generation++
    const dropped = this.pending.splice(0)
    if (options.includeCurrent && this.current) dropped.unshift(this.current)
    this.current = null
    if (options.markDropped) {
      for (const chunk of dropped) this.onDropped(chunk)
    }
  }
}

export function createIdleStreamStatus(): EegStreamStatus {
  return createInitialStatus()
}

export class StreamClient {
  private status: EegStreamStatus = createInitialStatus()
  private sessionRequestId: string | null = null
  private serverInstanceId: string | null = null
  private totalChunks = 0
  private totalSamples = 0
  private speed = 1.0
  private lastServerSequence: number | null = null
  private lastDeliveredSequence: number | null = null
  private readonly deliveredSequences = new Set<number>()
  private readonly missedSequences = new Set<number>()
  private expectedChunkSize: number | null = null
  private ws: StreamWebSocketLike | null = null
  private wsOpen = false
  private wsDetach: Array<() => void> = []
  private wsOpenTimer: unknown = null
  private ticketValue: string | null = null
  private pendingCommands = new Map<string, PendingCommand>()
  private statusTimer: unknown = null
  private lastStatusEmittedAt = 0
  private reconnectTimer: unknown = null
  private reconnectAttempts = 0
  private reconnectDeadline = 0
  private reconnectInProgress = false
  private heartbeatSendTimer: unknown = null
  private heartbeatTimeoutTimer: unknown = null
  private started = false
  private stopping = false
  private terminated = false
  private disposed = false
  private operationGeneration = 0
  private dspSessions = new Set<string>()
  private inferenceSessions = new Set<string>()
  private userPauseIntent = false
  private pausePending = false
  private explicitResumePending = false
  private wasRunningBeforeDisconnect = false
  private generationAtDisconnect = 0
  private connectionGeneration = 0
  private deliveryQueue: ChunkDeliveryQueue
  private readonly config: StreamClientConfig
  private readonly now: () => number
  private readonly setTimer: (handler: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void
  private readonly randomUUID: () => string

  constructor(private readonly options: StreamClientOptions) {
    this.config = { ...DEFAULT_CONFIG, ...(options.config ?? {}) }
    this.now = options.now ?? (() => Date.now())
    this.setTimer =
      options.setTimeout ??
      ((handler, ms) => {
        const timer = setTimeout(handler, ms)
        timer.unref?.()
        return timer
      })
    this.clearTimer =
      options.clearTimeout ??
      ((handle) => {
        clearTimeout(handle as ReturnType<typeof setTimeout>)
      })
    this.randomUUID =
      options.randomUUID ??
      (() =>
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(16).slice(2)}`)
    this.deliveryQueue = this.createDeliveryQueue()
  }

  private createDeliveryQueue(): ChunkDeliveryQueue {
    return new ChunkDeliveryQueue(
      Math.max(1, this.config.proxyQueueCapacity),
      (chunk) => this.options.onChunk?.(chunk),
      (chunk) => this.onChunkDelivered(chunk),
      (chunk) => this.onChunkProxyDropped(chunk)
    )
  }

  private log(event: string, meta: Record<string, unknown> = {}): void {
    try {
      this.options.log?.(event, meta)
    } catch {
      /* ignore logger errors */
    }
  }

  getStatus(): EegStreamStatus {
    return { ...this.status }
  }

  private emitStatus(force = false): void {
    if (this.disposed) return
    const emit = (): void => {
      this.statusTimer = null
      this.lastStatusEmittedAt = this.now()
      try {
        this.options.onStatus?.(this.getStatus())
      } catch {
        /* ignore listener errors */
      }
    }
    if (force || this.config.statusThrottleMs <= 0) {
      if (this.statusTimer !== null) {
        this.clearTimer(this.statusTimer)
        this.statusTimer = null
      }
      emit()
      return
    }
    if (this.statusTimer !== null) return
    const elapsed = this.now() - this.lastStatusEmittedAt
    const delay = Math.max(0, this.config.statusThrottleMs - elapsed)
    this.statusTimer = this.setTimer(emit, delay)
  }

  private updateStatus(patch: Partial<EegStreamStatus>, force = false): void {
    this.status = { ...this.status, ...patch }
    this.emitStatus(force)
  }

  private syncCounters(): void {
    this.status = {
      ...this.status,
      speed: this.speed,
      totalChunks: this.totalChunks,
      totalSamples: this.totalSamples,
      receivedChunks: this.deliveredSequences.size,
      receivedSamples: this.status.receivedSamples,
      lastSequence: this.lastDeliveredSequence,
      proxyDroppedChunks: this.status.proxyDroppedChunks,
      proxyDroppedSamples: this.status.proxyDroppedSamples,
      missedChunks: this.missedSequences.size,
      duplicateChunks: this.status.duplicateChunks,
      userPauseIntent: this.userPauseIntent,
      pausePending: this.pausePending,
      reconnectAttempt: this.reconnectAttempts
    }
  }

  private setConnectionState(state: EegStreamConnectionState, force = true): void {
    if (this.status.connectionState === state) {
      if (force) this.emitStatus(true)
      return
    }
    this.updateStatus({ connectionState: state }, force)
  }

  private setSessionState(
    state: EegStreamSessionState,
    reason: string | null,
    force = true,
    message?: string | null
  ): void {
    const connectionState: EegStreamConnectionState =
      state === 'FAILED'
        ? this.status.connectionState === 'stale'
          ? 'stale'
          : 'failed'
        : state === 'STOPPED' && this.started && !this.status.connectionState.includes('stale')
          ? this.stopping
            ? 'stopped'
            : this.status.connectionState
          : this.status.connectionState
    this.status = {
      ...this.status,
      sessionState: state,
      reason,
      ...(connectionState !== this.status.connectionState ? { connectionState } : {}),
      ...(message !== undefined ? { message } : {})
    }
    this.emitStatus(force)
  }

  private async requestJson<T>(
    path: string,
    init: { method: string; body?: unknown; timeoutMs?: number } = { method: 'GET' }
  ): Promise<T> {
    const fetchImpl = this.options.fetchImpl ?? (globalThis as { fetch?: typeof fetch }).fetch
    if (typeof fetchImpl !== 'function') {
      throw new StreamClientError('STREAM_NETWORK_UNAVAILABLE', '無法使用主程序 HTTP 用戶端')
    }
    const base = this.options.getBaseUrl().replace(/\/+$/, '')
    const token = this.options.getToken()
    const controller = new AbortController()
    const timeoutMs = init.timeoutMs ?? this.config.commandTimeoutMs
    const timer = this.setTimer(() => controller.abort(), timeoutMs)
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`
    }
    let body: string | undefined
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(init.body)
    }
    let response: Response
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: init.method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal
      })
    } catch (err) {
      const aborted =
        err instanceof Error && (err.name === 'AbortError' || /aborted/i.test(err.message))
      throw new StreamClientError(
        aborted ? 'STREAM_TIMEOUT' : 'STREAM_NETWORK_ERROR',
        aborted ? '本機串流服務回應逾時' : '無法連線本機串流服務'
      )
    } finally {
      this.clearTimer(timer)
    }
    let text = ''
    try {
      text = await response.text()
    } catch {
      text = ''
    }
    let payload: unknown = null
    if (text !== '') {
      try {
        payload = JSON.parse(text)
      } catch {
        payload = null
      }
    }
    if (!response.ok) {
      const record =
        payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
      const code = typeof record.code === 'string' ? record.code : `HTTP_${response.status}`
      const message =
        typeof record.message === 'string' && record.message !== ''
          ? record.message
          : `本機串流服務回應 HTTP ${response.status}`
      throw new StreamClientError(code, message, response.status)
    }
    return payload as T
  }

  private async requestBinary(
    path: string,
    init: { method: string; body?: unknown; timeoutMs?: number } = { method: 'GET' }
  ): Promise<{ bytes: ArrayBuffer; headers: Record<string, string> }> {
    const fetchImpl = this.options.fetchImpl ?? (globalThis as { fetch?: typeof fetch }).fetch
    if (typeof fetchImpl !== 'function') {
      throw new StreamClientError('STREAM_NETWORK_UNAVAILABLE', '無法使用主程序 HTTP 用戶端')
    }
    const base = this.options.getBaseUrl().replace(/\/+$/, '')
    const token = this.options.getToken()
    const controller = new AbortController()
    const timeoutMs = init.timeoutMs ?? this.config.commandTimeoutMs
    const timer = this.setTimer(() => controller.abort(), timeoutMs)
    const headers: Record<string, string> = {
      Accept: 'application/octet-stream',
      Authorization: `Bearer ${token}`
    }
    let body: string | undefined
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(init.body)
    }
    let response: Response
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: init.method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal
      })
    } catch (err) {
      const aborted =
        err instanceof Error && (err.name === 'AbortError' || /aborted/i.test(err.message))
      throw new StreamClientError(
        aborted ? 'STREAM_TIMEOUT' : 'STREAM_NETWORK_ERROR',
        aborted ? '本機串流服務回應逾時' : '無法連線本機串流服務'
      )
    } finally {
      this.clearTimer(timer)
    }
    if (!response.ok) {
      let payload: unknown = null
      try {
        const text = await response.text()
        if (text !== '') payload = JSON.parse(text)
      } catch {
        payload = null
      }
      const record =
        payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
      const code = typeof record.code === 'string' ? record.code : `HTTP_${response.status}`
      const message =
        typeof record.message === 'string' && record.message !== ''
          ? record.message
          : `本機串流服務回應 HTTP ${response.status}`
      throw new StreamClientError(code, message, response.status)
    }
    const headerNames = ['x-dsp-ready', 'x-dsp-total-samples', 'x-dsp-reset']
    const responseHeaders: Record<string, string> = {}
    for (const name of headerNames) {
      const value = response.headers?.get?.(name)
      if (typeof value === 'string') responseHeaders[name] = value
    }
    let bytes: ArrayBuffer
    try {
      bytes = await response.arrayBuffer()
    } catch {
      throw new StreamClientError('STREAM_BINARY_READ_FAILED', '無法讀取本機串流二進位封包')
    }
    return { bytes, headers: responseHeaders }
  }

  async createDspSession(request: DspCreateRequest): Promise<DspSessionResult> {
    if (this.disposed) {
      throw new StreamClientError('STREAM_DISPOSED', '本機串流代理已關閉')
    }
    const body: Record<string, unknown> = { contract: request.contract }
    if (request.normalizationStats !== undefined) {
      body.normalization_stats = request.normalizationStats
    }
    if (request.eaMatrix !== undefined) body.ea_matrix = request.eaMatrix
    const payload = await this.requestJson<{ dsp_session_id?: unknown }>(
      '/api/v1/eeg/stream/dsp/sessions',
      { method: 'POST', body }
    )
    if (!payload || typeof payload.dsp_session_id !== 'string' || payload.dsp_session_id === '') {
      throw new StreamClientError('STREAM_INVALID_RESPONSE', '本機串流服務回傳無效的 DSP 工作階段')
    }
    if (!/^dsp-[a-f0-9]{1,32}$/.test(payload.dsp_session_id)) {
      throw new StreamClientError('STREAM_INVALID_RESPONSE', '本機串流服務回傳無效的 DSP 工作階段 ID')
    }
    this.dspSessions.add(payload.dsp_session_id)
    return { dspSessionId: payload.dsp_session_id }
  }

  async processDspChunk(request: DspChunkRequest): Promise<DspPacketResult> {
    if (this.disposed) {
      throw new StreamClientError('STREAM_DISPOSED', '本機串流代理已關閉')
    }
    if (!/^dsp-[a-f0-9]{1,32}$/.test(request.dspSessionId)) {
      throw new StreamClientError('VALIDATION_ERROR', 'dspSessionId 無效')
    }
    const body: Record<string, unknown> = {
      samples: request.samples,
      timestamp: request.timestamp
    }
    if (request.probs !== undefined) body.probs = request.probs
    const { bytes, headers } = await this.requestBinary(
      `/api/v1/eeg/stream/dsp/sessions/${encodeURIComponent(request.dspSessionId)}/chunks`,
      { method: 'POST', body, timeoutMs: this.config.commandTimeoutMs }
    )
    let packet
    try {
      packet = decodeDspBinaryPacket(bytes)
    } catch (err) {
      throw new StreamClientError(
        'STREAM_INVALID_PACKET',
        err instanceof Error ? err.message : 'DSP 二進位封包格式無效'
      )
    }
    const headerReady =
      headers['x-dsp-ready'] === '1'
        ? true
        : headers['x-dsp-ready'] === '0'
          ? false
          : packet.ready
    const totalRaw = headers['x-dsp-total-samples']
    const parsedTotal = totalRaw === undefined ? 0 : Number.parseInt(totalRaw, 10)
    if (!Number.isInteger(parsedTotal) || parsedTotal < 0) {
      throw new StreamClientError('STREAM_INVALID_PACKET', 'DSP 封包 total-samples header 無效')
    }
    return {
      ...packet,
      headerReady,
      totalSamples: parsedTotal,
      resetForGap: headers['x-dsp-reset'] === '1'
    }
  }

  async deleteDspSession(dspSessionId: string): Promise<DspDeleteResult> {
    if (this.disposed) {
      throw new StreamClientError('STREAM_DISPOSED', '本機串流代理已關閉')
    }
    if (!/^dsp-[a-f0-9]{1,32}$/.test(dspSessionId)) {
      throw new StreamClientError('VALIDATION_ERROR', 'dspSessionId 無效')
    }
    const payload = await this.requestJson<{ deleted?: unknown; dsp_session_id?: unknown }>(
      `/api/v1/eeg/stream/dsp/sessions/${encodeURIComponent(dspSessionId)}`,
      { method: 'DELETE' }
    )
    if (!payload || payload.deleted !== true || payload.dsp_session_id !== dspSessionId) {
      throw new StreamClientError('STREAM_INVALID_RESPONSE', '本機串流服務回傳無效的 DSP 刪除結果')
    }
    this.dspSessions.delete(dspSessionId)
    return { deleted: true, dspSessionId }
  }

  async createInferenceSession(request: {
    modelBase64: string
    contract: Record<string, unknown>
    normalizationStats?: Record<string, unknown>
    classNames?: string[]
    labelSource?: string
    historySize?: number
  }): Promise<EegStreamInferenceSession> {
    if (this.disposed) throw new StreamClientError('STREAM_DISPOSED', '本機串流代理已關閉')
    if (typeof request.modelBase64 !== 'string' || request.modelBase64 === '') {
      throw new StreamClientError('VALIDATION_ERROR', '需要 modelBase64')
    }
    const body: Record<string, unknown> = {
      modelBase64: request.modelBase64,
      contract: request.contract
    }
    if (request.normalizationStats !== undefined) body.normalizationStats = request.normalizationStats
    if (request.classNames !== undefined) body.classNames = request.classNames
    if (request.labelSource !== undefined) body.labelSource = request.labelSource
    if (request.historySize !== undefined) body.historySize = request.historySize
    const payload = await this.requestJson<Record<string, unknown>>(
      '/api/v1/eeg/stream/inference/sessions',
      { method: 'POST', body, timeoutMs: Math.max(this.config.commandTimeoutMs, 60000) }
    )
    if (
      !payload ||
      typeof payload.inferenceSessionId !== 'string' ||
      !/^inf-[a-f0-9]{1,32}$/.test(payload.inferenceSessionId) ||
      typeof payload.modelSha256 !== 'string' ||
      !Array.isArray(payload.modelInputShape) ||
      !Array.isArray(payload.classNames)
    ) {
      throw new StreamClientError('STREAM_INVALID_RESPONSE', '本機推論服務回傳無效的工作階段資訊')
    }
    this.inferenceSessions.add(payload.inferenceSessionId)
    return {
      inferenceSessionId: payload.inferenceSessionId,
      dspSessionId: typeof payload.dspSessionId === 'string' ? payload.dspSessionId : undefined,
      modelSha256: payload.modelSha256,
      contractSha256: typeof payload.contractSha256 === 'string' ? payload.contractSha256 : '',
      modelInputShape: payload.modelInputShape as number[],
      classNames: payload.classNames as string[],
      labelSource:
        payload.labelSource === 'simulated' || payload.labelSource === 'none' || payload.labelSource === 'manual'
          ? payload.labelSource
          : 'manual',
      ...(payload.processingMode === 'offline_window_emulation' || payload.processingMode === 'causal_iir'
        ? { processingMode: payload.processingMode }
        : {}),
      preprocessingWarning:
        typeof payload.preprocessingWarning === 'string' ? payload.preprocessingWarning : null,
      windowCount: typeof payload.windowCount === 'number' ? payload.windowCount : 0,
      researchOnly: payload.researchOnly === true,
      note: typeof payload.note === 'string' ? payload.note : undefined
    }
  }

  async processInferenceChunk(request: EegStreamInferenceChunkRequest): Promise<EegStreamInferenceChunkResult> {
    if (this.disposed) throw new StreamClientError('STREAM_DISPOSED', '本機串流代理已關閉')
    if (!/^inf-[a-f0-9]{1,32}$/.test(request.inferenceSessionId)) {
      throw new StreamClientError('VALIDATION_ERROR', 'inferenceSessionId 無效')
    }
    const body: Record<string, unknown> = { samples: request.samples }
    if (request.timestamp !== undefined) body.timestamp = request.timestamp
    if (request.samplingRate !== undefined) body.samplingRate = request.samplingRate
    if (request.truth !== undefined) body.truth = request.truth
    const payload = await this.requestJson<Record<string, unknown>>(
      `/api/v1/eeg/stream/inference/sessions/${encodeURIComponent(request.inferenceSessionId)}/chunks`,
      { method: 'POST', body, timeoutMs: Math.max(this.config.commandTimeoutMs, 30000) }
    )
    if (!payload || typeof payload.ready !== 'boolean' || !Array.isArray(payload.classNames)) {
      throw new StreamClientError('STREAM_INVALID_RESPONSE', '本機推論服務回傳無效的推論結果')
    }
    return payload as unknown as EegStreamInferenceChunkResult
  }

  async deleteInferenceSession(inferenceSessionId: string): Promise<EegStreamInferenceDeleteResult> {
    if (this.disposed) throw new StreamClientError('STREAM_DISPOSED', '本機串流代理已關閉')
    if (!/^inf-[a-f0-9]{1,32}$/.test(inferenceSessionId)) {
      throw new StreamClientError('VALIDATION_ERROR', 'inferenceSessionId 無效')
    }
    const payload = await this.requestJson<{ deleted?: unknown; inferenceSessionId?: unknown }>(
      `/api/v1/eeg/stream/inference/sessions/${encodeURIComponent(inferenceSessionId)}`,
      { method: 'DELETE' }
    )
    if (!payload || payload.deleted !== true || payload.inferenceSessionId !== inferenceSessionId) {
      throw new StreamClientError('STREAM_INVALID_RESPONSE', '本機推流服務回傳無效的推論刪除結果')
    }
    this.inferenceSessions.delete(inferenceSessionId)
    return { deleted: true, inferenceSessionId }
  }

  private createStreamWebSocket(): (url: string, ticket: string) => StreamWebSocketLike {
    if (this.options.createWebSocket) return this.options.createWebSocket
    return defaultCreateWebSocketFactory(this.options.WebSocketImpl)
  }

  private wsUrl(): string {
    const base = this.options.getBaseUrl().replace(/\/+$/, '')
    const wsBase = base.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://')
    return `${wsBase}/api/v1/eeg/stream/sessions/${encodeURIComponent(this.sessionId ?? '')}/ws`
  }

  private resetSessionState(): void {
    this.cancelTimersForReset()
    this.deliveryQueue.clear({ markDropped: false })
    this.deliveryQueue = this.createDeliveryQueue()
    this.closeWebSocketSilently()
    this.rejectAllPending(new StreamClientError('STREAM_RESET', '已建立新的串流工作階段'))
    this.status = createInitialStatus()
    this.sessionRequestId = null
    this.serverInstanceId = null
    this.totalChunks = 0
    this.totalSamples = 0
    this.speed = 1.0
    this.lastServerSequence = null
    this.lastDeliveredSequence = null
    this.deliveredSequences.clear()
    this.missedSequences.clear()
    this.expectedChunkSize = null
    this.ticketValue = null
    this.reconnectAttempts = 0
    this.reconnectDeadline = 0
    this.reconnectInProgress = false
    this.terminated = false
    this.stopping = false
    this.started = false
    this.userPauseIntent = false
    this.pausePending = false
    this.explicitResumePending = false
    this.wasRunningBeforeDisconnect = false
  }

  private cancelTimersForReset(): void {
    if (this.statusTimer !== null) {
      this.clearTimer(this.statusTimer)
      this.statusTimer = null
    }
    if (this.reconnectTimer !== null) {
      this.clearTimer(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.wsOpenTimer !== null) {
      this.clearTimer(this.wsOpenTimer)
      this.wsOpenTimer = null
    }
    this.stopHeartbeat()
  }

  private rejectAllPending(err: Error): void {
    const entries = [...this.pendingCommands.values()]
    this.pendingCommands.clear()
    for (const entry of entries) {
      this.clearTimer(entry.timer)
      try {
        entry.reject(err)
      } catch {
        /* ignore */
      }
    }
  }

  private closeWebSocketSilently(): void {
    const ws = this.ws
    this.ws = null
    this.wsOpen = false
    for (const detach of this.wsDetach) {
      try {
        detach()
      } catch {
        /* ignore */
      }
    }
    this.wsDetach = []
    if (ws) {
      try {
        ws.close(1000, 'client close')
      } catch {
        /* ignore */
      }
    }
  }

  async start(): Promise<EegStreamStatus> {
    if (this.disposed) {
      throw new StreamClientError('STREAM_DISPOSED', '本機串流代理已關閉')
    }
    if (
      (this.status.connectionState === 'connecting' ||
        this.status.connectionState === 'connected' ||
        this.status.connectionState === 'reconnecting') &&
      this.status.sessionState !== 'STOPPED' &&
      this.status.sessionState !== 'FAILED'
    ) {
      throw new StreamClientError('STREAM_ALREADY_ACTIVE', '即時串流工作階段已在進行中')
    }
    if (!this.options.createWebSocket) {
      const ctor =
        this.options.WebSocketImpl ??
        (globalThis as { WebSocket?: unknown }).WebSocket
      if (typeof ctor !== 'function') {
        const message =
          '實際 Electron 主程序 runtime 不具備內建 WebSocket，無法安全設定 Origin 與 subprotocol；已拒絕啟動本機串流'
        this.updateStatus(
          { connectionState: 'unavailable', sessionState: 'FAILED', reason: 'unavailable', message },
          true
        )
        throw new StreamClientError('STREAM_WS_UNSUPPORTED', message)
      }
    }
    this.resetSessionState()
    this.operationGeneration++
    this.userPauseIntent = false
    this.updateStatus(
      {
        connectionState: 'connecting',
        sessionState: 'CREATED',
        reason: null,
        message: null,
        userPauseIntent: false,
        pausePending: false
      },
      true
    )
    const requestId = this.randomUUID()
    this.sessionRequestId = requestId
    let created: SessionCreateResponse
    try {
      created = await this.requestJson<SessionCreateResponse>('/api/v1/eeg/stream/sessions', {
        method: 'POST',
        body: {
          request_id: requestId,
          source_kind: 'fixture',
          dataset_id: STREAM_FIXTURE_DATASET_ID,
          dataset_version: STREAM_FIXTURE_DATASET_VERSION,
          destination: 'local'
        }
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.updateStatus(
        {
          connectionState: 'unavailable',
          sessionState: 'FAILED',
          reason: 'start_failed',
          message
        },
        true
      )
      throw err
    }
    if (
      !created ||
      typeof created.session_id !== 'string' ||
      typeof created.stream_id !== 'string' ||
      typeof created.server_instance_id !== 'string' ||
      !Number.isInteger(created.total_chunks) ||
      !Number.isInteger(created.total_samples)
    ) {
      const err = new StreamClientError('STREAM_INVALID_RESPONSE', '本機串流服務回傳無效的工作階段描述')
      this.updateStatus(
        { connectionState: 'unavailable', sessionState: 'FAILED', reason: 'invalid_response', message: err.message },
        true
      )
      throw err
    }
    const managerInstance = this.options.getServerInstanceId?.()
    if (managerInstance && managerInstance !== created.server_instance_id) {
      const err = new StreamClientError(
        'STALE_SERVER_INSTANCE',
        '本機串流服務的 server_instance_id 與主程序紀錄不符，請重新開始'
      )
      this.updateStatus(
        { connectionState: 'stale', sessionState: 'FAILED', reason: 'stale', message: err.message },
        true
      )
      throw err
    }
    this.status = {
      ...this.status,
      sessionId: created.session_id,
      streamId: created.stream_id,
      sessionState: created.state === 'RUNNING' ? 'RUNNING' : 'READY',
      reason: created.reason,
      totalChunks: created.total_chunks,
      totalSamples: created.total_samples
    }
    this.totalChunks = created.total_chunks
    this.totalSamples = created.total_samples
    this.serverInstanceId = created.server_instance_id
    this.lastStatusEmittedAt = this.now()
    this.emitStatus(true)
    this.log('session_created', {
      session_id: created.session_id,
      stream_id: created.stream_id,
      total_chunks: created.total_chunks,
      total_samples: created.total_samples
    })
    try {
      await this.openInitialWebSocketAndStart()
    } catch (err) {
      await this.cleanupFailedStart(err)
      throw err
    }
    this.started = true
    return this.getStatus()
  }

  private async openInitialWebSocketAndStart(): Promise<void> {
    const ws = await this.openAuthenticatedWebSocket()
    this.attachSocket(ws, 'initial')
    await this.waitForOpen(ws)
    const ack = await this.sendCommand('start')
    if (ack.state !== 'RUNNING') {
      throw new StreamClientError('STREAM_START_FAILED', '本機串流服務未進入播放中狀態')
    }
    this.status = {
      ...this.status,
      connectionState: 'connected',
      sessionState: 'RUNNING',
      reason: ack.reason,
      speed: ack.speed,
      nextSequence: ack.next_sequence,
      message: null
    }
    this.started = true
    this.startHeartbeat()
    this.emitStatus(true)
  }

  private async cleanupFailedStart(err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : String(err)
    const code = err instanceof StreamClientError ? err.code : 'STREAM_START_FAILED'
    const stale = code === 'STALE_SERVER_INSTANCE' || code === 'STALE_SESSION'
    this.closeWebSocketSilently()
    this.stopHeartbeat()
    this.rejectAllPending(
      err instanceof Error ? err : new StreamClientError('STREAM_START_FAILED', message)
    )
    const sessionId = this.sessionId
    if (sessionId) {
      try {
        await this.requestJson(`/api/v1/eeg/stream/sessions/${encodeURIComponent(sessionId)}`, {
          method: 'DELETE',
          timeoutMs: 1000
        })
      } catch {
        /* best effort cleanup */
      }
    }
    this.updateStatus(
      {
        connectionState: stale ? 'stale' : 'failed',
        sessionState: 'FAILED',
        reason: stale ? 'stale' : 'start_failed',
        message
      },
      true
    )
    this.log('start_failed', {
      session_id: this.sessionId ?? null,
      error_code: code
    })
  }

  private get sessionId(): string | null {
    return this.status.sessionId
  }

  private async openAuthenticatedWebSocket(): Promise<StreamWebSocketLike> {
    const sessionId = this.sessionId
    if (!sessionId) throw new StreamClientError('STREAM_NO_SESSION', '尚未建立串流工作階段')
    const ticketRes = await this.requestJson<TicketResponse>(
      `/api/v1/eeg/stream/sessions/${encodeURIComponent(sessionId)}/ticket`,
      { method: 'POST' }
    )
    if (
      !ticketRes ||
      typeof ticketRes.ticket !== 'string' ||
      ticketRes.ticket === '' ||
      ticketRes.session_id !== sessionId
    ) {
      throw new StreamClientError('STREAM_INVALID_TICKET', '本機串流服務回傳無效 ticket')
    }
    const expectedInstance = this.serverInstanceId ?? this.options.getServerInstanceId?.()
    if (expectedInstance && ticketRes.server_instance_id !== expectedInstance) {
      throw new StreamClientError(
        'STALE_SERVER_INSTANCE',
        '本機串流服務已重新啟動（server_instance_id 已變更），請重新開始'
      )
    }
    const factory = this.createStreamWebSocket()
    const url = this.wsUrl()
    let ws: StreamWebSocketLike
    try {
      ws = factory(url, ticketRes.ticket)
      this.ticketValue = null
    } catch (err) {
      if (err instanceof StreamClientError) throw err
      throw new StreamClientError(
        'STREAM_WS_UNSUPPORTED',
        '無法以 Origin／subprotocol 建立本機串流 WebSocket，已拒絕連線'
      )
    }
    return ws
  }

  private waitForOpen(ws: StreamWebSocketLike): Promise<void> {
    if (ws.readyState === 1) {
      this.wsOpen = true
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false
      let detachOpen = (): void => {}
      let detachError = (): void => {}
      let detachClose = (): void => {}
      const cleanup = (): void => {
        this.clearTimer(timer)
        detachOpen()
        detachError()
        detachClose()
      }
      const finish = (err?: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        if (err) reject(err)
        else resolve()
      }
      const timer = this.setTimer(
        () => finish(new StreamClientError('STREAM_WS_TIMEOUT', '本機串流 WebSocket 握手逾時')),
        this.config.commandTimeoutMs
      )
      detachOpen = attachWsListener(ws, 'open', () => finish())
      detachError = attachWsListener(ws, 'error', () =>
        finish(new StreamClientError('STREAM_WS_ERROR', '本機串流 WebSocket 握手失敗'))
      )
      detachClose = attachWsListener(ws, 'close', () =>
        finish(new StreamClientError('STREAM_WS_CLOSED', '本機串流 WebSocket 在握手前關閉'))
      )
    })
  }

  private attachSocket(ws: StreamWebSocketLike, mode: 'initial' | 'reconnect'): void {
    this.ws = ws
    this.wsOpen = false
    const connectionGen = ++this.connectionGeneration
    const isCurrent = (): boolean => this.ws === ws && this.connectionGeneration === connectionGen
    const detachOpen = attachWsListener(ws, 'open', () => {
      if (!isCurrent()) return
      this.wsOpen = true
      if (this.wsOpenTimer !== null) {
        this.clearTimer(this.wsOpenTimer)
        this.wsOpenTimer = null
      }
      if (mode === 'initial') {
        // Initial open is awaited by waitForOpen/sendCommand path.
        return
      }
      void this.handleReconnectOpen(ws, connectionGen)
    })
    const detachMessage = attachWsListener(ws, 'message', (event) => {
      if (!isCurrent()) return
      const data = (event as { data?: unknown })?.data
      this.handleRawMessage(wsDataToString(data))
    })
    const detachError = attachWsListener(ws, 'error', () => {
      if (!isCurrent()) return
      this.log('ws_error', { session_id: this.sessionId })
    })
    const detachClose = attachWsListener(ws, 'close', (event) => {
      if (!isCurrent()) return
      const info = (event ?? {}) as { code?: number; reason?: string }
      this.handleSocketClosed(ws, info)
    })
    this.wsDetach = [detachOpen, detachMessage, detachError, detachClose]
  }

  private handleRawMessage(text: string): void {
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      this.log('frame_rejected', {
        session_id: this.sessionId,
        reason: 'malformed_json'
      })
      return
    }
    const parsed = parseStreamServerFrame(raw)
    if (!parsed.ok) {
      this.log('frame_rejected', {
        session_id: this.sessionId,
        reason: 'schema_invalid'
      })
      return
    }
    const frame = parsed.value
    switch (frame.type) {
      case 'chunk':
        this.handleChunkFrame(frame)
        break
      case 'status':
        this.handleStatusFrame(frame)
        break
      case 'ack':
        this.handleAckFrame(frame)
        break
      case 'error':
        this.handleErrorFrame(frame)
        break
      case 'heartbeat_ack':
        this.handleHeartbeatAck(frame)
        break
    }
  }

  private addMissedSequence(sequence: number, reason: string): void {
    if (sequence < 0) return
    if (this.deliveredSequences.has(sequence)) return
    if (this.missedSequences.has(sequence)) return
    this.missedSequences.add(sequence)
    if (this.missedSequences.size > 10_000) {
      // Bound in-memory tracking even for defensively large totals.
      const first = this.missedSequences.values().next().value
      if (typeof first === 'number') this.missedSequences.delete(first)
    }
    void reason
  }

  private handleChunkFrame(frame: EegStreamChunkEvent): void {
    if (
      !this.sessionId ||
      !this.status.streamId ||
      frame.session_id !== this.sessionId ||
      frame.stream_id !== this.status.streamId
    ) {
      this.log('frame_rejected', {
        session_id: frame.session_id,
        reason: 'session_or_stream_mismatch'
      })
      return
    }
    if (this.terminated || this.stopping) {
      this.log('frame_rejected', {
        session_id: this.sessionId,
        sequence: frame.sequence,
        reason: 'session_stopped'
      })
      return
    }
    if (this.totalChunks > 0 && (frame.sequence < 0 || frame.sequence >= this.totalChunks)) {
      this.log('frame_rejected', {
        session_id: this.sessionId,
        sequence: frame.sequence,
        reason: 'sequence_out_of_range'
      })
      return
    }
    if (this.expectedChunkSize === null && frame.sequence === 0) {
      this.expectedChunkSize = frame.sample_count
    }
    if (
      this.expectedChunkSize !== null &&
      this.expectedChunkSize > 0 &&
      frame.first_sample_index !== frame.sequence * this.expectedChunkSize
    ) {
      this.log('frame_rejected', {
        session_id: this.sessionId,
        sequence: frame.sequence,
        reason: 'sample_index_mismatch'
      })
      return
    }
    if (this.lastServerSequence !== null && frame.sequence <= this.lastServerSequence) {
      this.status = { ...this.status, duplicateChunks: this.status.duplicateChunks + 1 }
      this.log('chunk_duplicate', {
        session_id: this.sessionId,
        sequence: frame.sequence
      })
      this.emitStatus(false)
      return
    }
    if (frame.sequence > (this.lastServerSequence ?? -1) + 1) {
      const gapStart = (this.lastServerSequence ?? -1) + 1
      for (let seq = gapStart; seq < frame.sequence; seq++) {
        this.addMissedSequence(seq, 'server_gap')
      }
      this.log('chunk_gap', {
        session_id: this.sessionId,
        sequence_from: gapStart,
        sequence_to: frame.sequence - 1
      })
    }
    this.lastServerSequence = frame.sequence
    const receivedAt = Date.parse(frame.received_timestamp)
    let latency = 0
    if (Number.isFinite(receivedAt)) {
      latency = this.now() - receivedAt
      if (latency < 0) {
        this.log('latency_anomaly', {
          session_id: this.sessionId,
          sequence: frame.sequence
        })
        latency = 0
      }
    }
    this.status = { ...this.status, lastLatencyMs: latency }
    this.syncCounters()
    this.deliveryQueue.enqueue(frame)
    this.emitStatus(false)
  }

  private onChunkDelivered(chunk: EegStreamChunkEvent): void {
    if (this.deliveredSequences.has(chunk.sequence)) return
    this.deliveredSequences.add(chunk.sequence)
    this.lastDeliveredSequence =
      this.lastDeliveredSequence === null
        ? chunk.sequence
        : Math.max(this.lastDeliveredSequence, chunk.sequence)
    this.status = {
      ...this.status,
      receivedChunks: this.deliveredSequences.size,
      receivedSamples: this.status.receivedSamples + chunk.sample_count,
      lastSequence: this.lastDeliveredSequence
    }
    this.emitStatus(false)
  }

  private onChunkProxyDropped(chunk: EegStreamChunkEvent): void {
    this.status = {
      ...this.status,
      proxyDroppedChunks: this.status.proxyDroppedChunks + 1,
      proxyDroppedSamples: this.status.proxyDroppedSamples + chunk.sample_count
    }
    this.addMissedSequence(chunk.sequence, 'proxy_drop')
    this.syncCounters()
    this.log('proxy_dropped', {
      session_id: this.sessionId,
      sequence: chunk.sequence,
      sample_count: chunk.sample_count
    })
    this.emitStatus(false)
  }

  private handleStatusFrame(frame: StreamStatusFrame): void {
    if (!this.sessionId || frame.session_id !== this.sessionId) {
      this.log('frame_rejected', { session_id: frame.session_id, reason: 'status_session_mismatch' })
      return
    }
    if (this.serverInstanceId && frame.server_instance_id !== this.serverInstanceId) {
      this.markStale('本機串流服務已重新啟動（server_instance_id 已變更），請重新開始')
      return
    }
    if (this.status.streamId && frame.stream_id !== this.status.streamId) {
      this.log('frame_rejected', { session_id: frame.session_id, reason: 'status_stream_mismatch' })
      return
    }
    this.totalChunks = frame.total_chunks > 0 ? frame.total_chunks : this.totalChunks
    this.totalSamples = frame.total_samples > 0 ? frame.total_samples : this.totalSamples
    this.speed = frame.speed
    this.status = {
      ...this.status,
      totalChunks: this.totalChunks,
      totalSamples: this.totalSamples,
      speed: this.speed,
      droppedChunks: frame.dropped_chunks,
      droppedSamples: frame.dropped_samples,
      nextSequence: frame.next_sequence,
      sessionState: frame.state,
      reason: frame.reason
    }
    if (frame.state === 'PAUSED' && this.pausePending && this.userPauseIntent) {
      this.pausePending = false
    }
    if (frame.state === 'STOPPED' || frame.state === 'FAILED') {
      this.handleTermination(frame.state, frame.reason, frame.total_chunks, frame.error_message)
      return
    }
    this.syncCounters()
    this.emitStatus(false)
  }

  private handleAckFrame(frame: StreamAckFrame): void {
    const pending = this.pendingCommands.get(frame.command_id)
    this.totalChunks = frame.total_chunks > 0 ? frame.total_chunks : this.totalChunks
    this.totalSamples = frame.total_samples > 0 ? frame.total_samples : this.totalSamples
    this.speed = frame.speed
    this.status = {
      ...this.status,
      totalChunks: this.totalChunks,
      totalSamples: this.totalSamples,
      speed: this.speed,
      droppedChunks: frame.dropped_chunks,
      droppedSamples: frame.dropped_samples,
      nextSequence: frame.next_sequence,
      sessionState: frame.state,
      reason: frame.reason
    }
    if (frame.action === 'pause') {
      this.pausePending = false
      this.userPauseIntent = true
    } else if (frame.action === 'resume') {
      this.userPauseIntent = false
      this.pausePending = false
      this.explicitResumePending = false
    } else if (frame.action === 'start') {
      this.userPauseIntent = false
    }
    if (pending) {
      this.pendingCommands.delete(frame.command_id)
      this.clearTimer(pending.timer)
      pending.resolve(frame)
    }
    this.syncCounters()
    this.emitStatus(true)
  }

  private handleErrorFrame(frame: StreamErrorFrame): void {
    if (frame.session_id && this.sessionId && frame.session_id !== this.sessionId) {
      this.log('frame_rejected', { session_id: frame.session_id, reason: 'error_session_mismatch' })
      return
    }
    if (frame.command_id) {
      const pending = this.pendingCommands.get(frame.command_id)
      if (pending) {
        this.pendingCommands.delete(frame.command_id)
        this.clearTimer(pending.timer)
        pending.reject(new StreamClientError(frame.code, frame.message))
      }
    }
    if (frame.state) {
      this.status = { ...this.status, sessionState: frame.state }
      if (frame.state === 'FAILED' || frame.state === 'STOPPED') {
        this.handleTermination(frame.state, frame.reason ?? null, frame.total_chunks ?? this.totalChunks, frame.message)
        return
      }
    }
    this.syncCounters()
    this.log('server_error', {
      session_id: this.sessionId,
      error_code: frame.code
    })
    this.emitStatus(false)
  }

  private handleHeartbeatAck(_frame: StreamHeartbeatAckFrame): void {
    if (this.heartbeatTimeoutTimer !== null) {
      this.clearTimer(this.heartbeatTimeoutTimer)
      this.heartbeatTimeoutTimer = null
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    if (this.config.heartbeatIntervalMs <= 0) return
    this.heartbeatSendTimer = this.setTimer(() => {
      this.heartbeatSendTimer = null
      if (!this.ws || !this.wsOpen || this.terminated || this.stopping) return
      if (!this.sessionId) return
      try {
        this.ws.send(JSON.stringify({ type: 'heartbeat', session_id: this.sessionId }))
      } catch {
        this.handleTransportFailure('heartbeat_send_failed')
        return
      }
      if (this.heartbeatTimeoutTimer === null) {
        this.heartbeatTimeoutTimer = this.setTimer(() => {
          this.heartbeatTimeoutTimer = null
          this.log('heartbeat_timeout', { session_id: this.sessionId })
          this.handleTransportFailure('heartbeat_timeout')
        }, this.config.heartbeatTimeoutMs)
      }
      this.startHeartbeatTimerOnly()
    }, this.config.heartbeatIntervalMs)
  }

  private startHeartbeatTimerOnly(): void {
    if (this.config.heartbeatIntervalMs <= 0) return
    this.heartbeatSendTimer = this.setTimer(() => {
      this.heartbeatSendTimer = null
      if (!this.ws || !this.wsOpen || this.terminated || this.stopping) return
      if (!this.sessionId) return
      try {
        this.ws.send(JSON.stringify({ type: 'heartbeat', session_id: this.sessionId }))
      } catch {
        this.handleTransportFailure('heartbeat_send_failed')
        return
      }
      this.startHeartbeatTimerOnly()
    }, this.config.heartbeatIntervalMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatSendTimer !== null) {
      this.clearTimer(this.heartbeatSendTimer)
      this.heartbeatSendTimer = null
    }
    if (this.heartbeatTimeoutTimer !== null) {
      this.clearTimer(this.heartbeatTimeoutTimer)
      this.heartbeatTimeoutTimer = null
    }
  }

  private sendCommand(
    action: 'start' | 'pause' | 'resume' | 'stop' | 'set_speed',
    extra: Record<string, unknown> = {},
    timeoutMs?: number
  ): Promise<StreamAckFrame> {
    if (!this.ws || !this.wsOpen) {
      return Promise.reject(new StreamClientError('STREAM_NOT_CONNECTED', '本機串流尚未連線'))
    }
    if (!this.sessionId) {
      return Promise.reject(new StreamClientError('STREAM_NO_SESSION', '尚未建立串流工作階段'))
    }
    const commandId = this.randomUUID()
    const frame = {
      type: 'command',
      command_id: commandId,
      session_id: this.sessionId,
      action,
      ...extra
    }
    return new Promise<StreamAckFrame>((resolve, reject) => {
      const timer = this.setTimer(() => {
        const entry = this.pendingCommands.get(commandId)
        if (!entry) return
        this.pendingCommands.delete(commandId)
        reject(new StreamClientError('STREAM_COMMAND_TIMEOUT', '本機串流命令確認逾時'))
      }, timeoutMs ?? this.config.commandTimeoutMs)
      this.pendingCommands.set(commandId, { commandId, action, resolve, reject, timer })
      try {
        this.ws?.send(JSON.stringify(frame))
      } catch {
        const entry = this.pendingCommands.get(commandId)
        if (entry) {
          this.pendingCommands.delete(commandId)
          this.clearTimer(entry.timer)
        }
        reject(new StreamClientError('STREAM_SEND_FAILED', '無法送出本機串流命令'))
      }
    })
  }

  private async refreshFromSummary(): Promise<StreamStatusFrame | SummaryResponse | null> {
    const sessionId = this.sessionId
    if (!sessionId) return null
    try {
      const summary = await this.requestJson<SummaryResponse>(
        `/api/v1/eeg/stream/sessions/${encodeURIComponent(sessionId)}`,
        { method: 'GET' }
      )
      if (!summary || summary.session_id !== sessionId) return null
      if (this.serverInstanceId && summary.server_instance_id !== this.serverInstanceId) {
        this.markStale('本機串流服務已重新啟動（server_instance_id 已變更），請重新開始')
        return null
      }
      if (this.status.streamId && summary.stream_id !== this.status.streamId) return null
      this.totalChunks = summary.total_chunks > 0 ? summary.total_chunks : this.totalChunks
      this.totalSamples = summary.total_samples > 0 ? summary.total_samples : this.totalSamples
      this.status = {
        ...this.status,
        sessionState: summary.state,
        reason: summary.reason,
        totalChunks: this.totalChunks,
        totalSamples: this.totalSamples,
        droppedChunks: summary.dropped_chunks,
        droppedSamples: summary.dropped_samples,
        nextSequence: summary.next_sequence
      }
      if (summary.state === 'STOPPED' || summary.state === 'FAILED') {
        this.handleTermination(
          summary.state,
          summary.reason,
          summary.total_chunks,
          summary.error_message ?? null
        )
      } else {
        this.syncCounters()
        this.emitStatus(true)
      }
      return summary
    } catch (err) {
      if (
        err instanceof StreamClientError &&
        (err.code === 'STALE_SESSION' || err.status === 404)
      ) {
        this.markStale('工作階段已失效或本機串流服務已重新啟動，請重新開始')
      }
      return null
    }
  }

  async pause(): Promise<EegStreamStatus> {
    if (this.disposed) throw new StreamClientError('STREAM_DISPOSED', '本機串流代理已關閉')
    if (!this.sessionId || !this.started) {
      throw new StreamClientError('STREAM_NOT_ACTIVE', '目前沒有進行中的串流工作階段')
    }
    if (this.terminated) {
      throw new StreamClientError('STREAM_TERMINATED', '串流工作階段已終止')
    }
    // Pause intent is recorded immediately even during reconnect and cancels
    // any pending auto-resume by bumping the operation generation.
    this.operationGeneration++
    this.userPauseIntent = true
    this.pausePending = true
    this.explicitResumePending = false
    this.syncCounters()
    this.log('user_pause_intent', { session_id: this.sessionId })
    this.emitStatus(true)
    if (!this.ws || !this.wsOpen) {
      // Reconnecting / socket not open: intent is recorded; reconnect handler
      // will send the idempotent pause command and await its authoritative ack.
      return this.getStatus()
    }
    try {
      const ack = await this.sendCommand('pause')
      if (ack.state !== 'PAUSED') {
        // Server may be transiently sending the final in-flight chunk; status
        // frame will confirm. Do not fabricate paused state here.
        await this.refreshFromSummary()
      }
      return this.getStatus()
    } catch (err) {
      this.pausePending = false
      this.syncCounters()
      await this.refreshFromSummary()
      this.emitStatus(true)
      throw err
    }
  }

  async resume(): Promise<EegStreamStatus> {
    if (this.disposed) throw new StreamClientError('STREAM_DISPOSED', '本機串流代理已關閉')
    if (!this.sessionId || !this.started) {
      throw new StreamClientError('STREAM_NOT_ACTIVE', '目前沒有進行中的串流工作階段')
    }
    if (this.terminated) {
      throw new StreamClientError('STREAM_TERMINATED', '串流工作階段已終止')
    }
    this.operationGeneration++
    this.userPauseIntent = false
    this.pausePending = false
    if (!this.ws || !this.wsOpen) {
      // In reconnect: remember explicit resume request; reconnect open checks
      // generation and userPauseIntent before sending the resume command.
      this.explicitResumePending = true
      this.syncCounters()
      this.emitStatus(true)
      return this.getStatus()
    }
    this.explicitResumePending = false
    try {
      const ack = await this.sendCommand('resume')
      if (ack.state === 'RUNNING') {
        this.status = {
          ...this.status,
          connectionState: 'connected',
          sessionState: 'RUNNING',
          reason: ack.reason,
          message: null
        }
      }
      this.syncCounters()
      this.emitStatus(true)
      return this.getStatus()
    } catch (err) {
      await this.refreshFromSummary()
      throw err
    }
  }

  async setSpeed(speed: number): Promise<EegStreamStatus> {
    if (this.disposed) throw new StreamClientError('STREAM_DISPOSED', '本機串流代理已關閉')
    const valid = validateStreamSpeed(speed)
    if (!valid.ok) {
      throw new StreamClientError('INVALID_SPEED', valid.error)
    }
    if (!this.sessionId || !this.started) {
      throw new StreamClientError('STREAM_NOT_ACTIVE', '目前沒有進行中的串流工作階段')
    }
    if (this.terminated) {
      throw new StreamClientError('STREAM_TERMINATED', '串流工作階段已終止')
    }
    if (!this.ws || !this.wsOpen) {
      throw new StreamClientError('STREAM_RECONNECTING', '串流重連中，暫時無法變更速度')
    }
    try {
      const ack = await this.sendCommand('set_speed', { speed: valid.value })
      this.speed = ack.speed
      this.syncCounters()
      this.emitStatus(true)
      return this.getStatus()
    } catch (err) {
      await this.refreshFromSummary()
      throw err
    }
  }

  async stop(): Promise<EegStreamStatus> {
    if (this.disposed) return this.getStatus()
    if (!this.sessionId) {
      this.terminated = true
      this.stopping = false
      this.updateStatus(
        { connectionState: 'stopped', sessionState: 'STOPPED', reason: 'user', message: null },
        true
      )
      return this.getStatus()
    }
    const wasTerminal = this.terminated
    this.stopping = true
    this.operationGeneration++
    this.stopReconnect()
    this.stopHeartbeat()
    const sessionId = this.sessionId
    if (!wasTerminal) {
      if (this.ws && this.wsOpen) {
        try {
          await this.sendCommand('stop')
        } catch {
          /* fall through to HTTP delete/cleanup */
        }
      }
      try {
        await this.requestJson(
          `/api/v1/eeg/stream/sessions/${encodeURIComponent(sessionId)}`,
          { method: 'DELETE' }
        )
      } catch {
        /* idempotent stop: ignore missing/already stopped session */
      }
    }
    this.rejectAllPending(new StreamClientError('STREAM_STOPPED', '串流工作階段已停止'))
    this.closeWebSocketSilently()
    this.stopHeartbeat()
    this.stopReconnect()
    this.deliveryQueue.clear({ markDropped: false, includeCurrent: false })
    this.terminated = true
    this.stopping = false
    this.started = false
    this.userPauseIntent = false
    this.pausePending = false
    this.explicitResumePending = false
    this.status = {
      ...this.status,
      connectionState: 'stopped',
      sessionState: 'STOPPED',
      reason: 'user',
      userPauseIntent: false,
      pausePending: false,
      reconnectAttempt: 0,
      message: null
    }
    this.syncCounters()
    this.emitStatus(true)
    this.log('session_stopped', { session_id: sessionId })
    return this.getStatus()
  }

  private handleSocketClosed(ws: StreamWebSocketLike, event: { code?: number; reason?: string }): void {
    if (this.ws !== ws) return
    this.ws = null
    this.wsOpen = false
    for (const detach of this.wsDetach) {
      try {
        detach()
      } catch {
        /* ignore */
      }
    }
    this.wsDetach = []
    this.stopHeartbeat()
    if (this.stopping || this.terminated || this.disposed) return
    if (this.status.connectionState === 'stale') return
    // If a command was pending (e.g. initial start or terminal close), reject
    // it; reconnect only applies to an already-started session.
    if (!this.started) {
      this.rejectAllPending(new StreamClientError('STREAM_DISCONNECTED', '本機串流連線已中斷'))
      return
    }
    this.log('ws_disconnected', {
      session_id: this.sessionId,
      code: event.code ?? null
    })
    this.beginReconnect()
  }

  private handleTransportFailure(reason: string): void {
    this.log('transport_failure', { session_id: this.sessionId, reason })
    const ws = this.ws
    if (ws) {
      this.handleSocketClosed(ws, {})
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    }
  }

  private beginReconnect(): void {
    if (this.reconnectInProgress) return
    if (this.status.sessionState === 'STOPPED' || this.status.sessionState === 'FAILED') return
    if (!this.sessionId) return
    this.wasRunningBeforeDisconnect = this.status.sessionState === 'RUNNING'
    this.generationAtDisconnect = this.operationGeneration
    this.reconnectInProgress = true
    this.reconnectAttempts = 0
    this.reconnectDeadline = this.now() + this.config.reconnectWindowMs
    this.rejectAllPending(new StreamClientError('STREAM_DISCONNECTED', '本機串流連線已中斷'))
    this.status = {
      ...this.status,
      connectionState: 'reconnecting',
      sessionState: 'PAUSED',
      reason: 'disconnected',
      pausePending: this.userPauseIntent ? this.pausePending : false,
      reconnectAttempt: 0,
      message: '連線中斷，正在重新連線…'
    }
    this.emitStatus(true)
    this.scheduleReconnectAttempt(0)
  }

  private stopReconnect(): void {
    this.reconnectInProgress = false
    if (this.reconnectTimer !== null) {
      this.clearTimer(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private scheduleReconnectAttempt(attempt: number): void {
    if (!this.reconnectInProgress || this.disposed || this.stopping) return
    if (this.now() >= this.reconnectDeadline) {
      this.markStale('重連逾時，工作階段已失效，請重新開始')
      return
    }
    const delays = this.config.reconnectDelaysMs
    const delay = delays[Math.min(attempt, Math.max(0, delays.length - 1))] ?? 250
    this.reconnectAttempts = attempt + 1
    this.status = { ...this.status, reconnectAttempt: this.reconnectAttempts }
    this.emitStatus(false)
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null
      void this.attemptReconnect()
    }, delay)
  }

  private async attemptReconnect(): Promise<void> {
    if (!this.reconnectInProgress || this.disposed || this.stopping) return
    const sessionId = this.sessionId
    if (!sessionId) return
    if (this.now() >= this.reconnectDeadline) {
      this.markStale('重連逾時，工作階段已失效，請重新開始')
      return
    }
    let summary: SummaryResponse
    try {
      summary = await this.requestJson<SummaryResponse>(
        `/api/v1/eeg/stream/sessions/${encodeURIComponent(sessionId)}`,
        { method: 'GET' }
      )
    } catch (err) {
      if (err instanceof StreamClientError && (err.code === 'STALE_SESSION' || err.status === 404)) {
        this.markStale('工作階段已失效或本機串流服務已重新啟動，請重新開始')
        return
      }
      if (err instanceof StreamClientError && err.code === 'STALE_SERVER_INSTANCE') {
        this.markStale(err.message)
        return
      }
      this.scheduleReconnectAttempt(this.reconnectAttempts)
      return
    }
    if (!summary || summary.session_id !== sessionId) {
      this.scheduleReconnectAttempt(this.reconnectAttempts)
      return
    }
    if (this.serverInstanceId && summary.server_instance_id !== this.serverInstanceId) {
      this.markStale('本機串流服務已重新啟動（server_instance_id 已變更），請重新開始')
      return
    }
    if (this.status.streamId && summary.stream_id !== this.status.streamId) {
      this.markStale('工作階段識別已失效，請重新開始')
      return
    }
    this.totalChunks = summary.total_chunks > 0 ? summary.total_chunks : this.totalChunks
    this.totalSamples = summary.total_samples > 0 ? summary.total_samples : this.totalSamples
    this.status = {
      ...this.status,
      totalChunks: this.totalChunks,
      totalSamples: this.totalSamples,
      droppedChunks: summary.dropped_chunks,
      droppedSamples: summary.dropped_samples,
      nextSequence: summary.next_sequence,
      sessionState: summary.state,
      reason: summary.reason
    }
    if (summary.state === 'STOPPED' || summary.state === 'FAILED') {
      this.log('reconnect_summary_terminal', {
        session_id: sessionId,
        state: summary.state,
        reason: summary.reason,
        total_chunks: summary.total_chunks
      })
      this.handleTermination(
        summary.state,
        summary.reason,
        summary.total_chunks,
        summary.error_message ?? null
      )
      return
    }
    let ws: StreamWebSocketLike
    try {
      ws = await this.openAuthenticatedWebSocket()
    } catch (err) {
      if (err instanceof StreamClientError) {
        if (err.code === 'STALE_SERVER_INSTANCE') {
          this.markStale(err.message)
          return
        }
        if (err.code === 'STALE_SESSION' || err.status === 404) {
          this.markStale('工作階段已失效或本機串流服務已重新啟動，請重新開始')
          return
        }
        if (err.status === 409) {
          await this.refreshFromSummary()
          if (!this.terminated && this.status.connectionState !== 'stale') {
            this.markStale('工作階段已終止或已失效，請重新開始')
          }
          return
        }
      }
      this.scheduleReconnectAttempt(this.reconnectAttempts)
      return
    }
    const generation = this.connectionGeneration + 1
    this.attachSocket(ws, 'reconnect')
    if (this.wsOpenTimer !== null) this.clearTimer(this.wsOpenTimer)
    this.wsOpenTimer = this.setTimer(() => {
      this.wsOpenTimer = null
      if (this.ws !== ws || this.wsOpen) return
      this.log('ws_reconnect_timeout', { session_id: sessionId })
      this.closeWebSocketSilently()
      this.scheduleReconnectAttempt(this.reconnectAttempts)
    }, this.config.commandTimeoutMs)
    void generation
  }

  private async handleReconnectOpen(ws: StreamWebSocketLike, connectionGen: number): Promise<void> {
    if (this.ws !== ws || this.connectionGeneration !== connectionGen) return
    if (this.wsOpenTimer !== null) {
      this.clearTimer(this.wsOpenTimer)
      this.wsOpenTimer = null
    }
    const sessionId = this.sessionId
    if (!sessionId) return
    this.reconnectInProgress = false
    if (this.reconnectTimer !== null) {
      this.clearTimer(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.reconnectAttempts = 0
    this.wsOpen = true
    this.status = {
      ...this.status,
      connectionState: 'connected',
      message: null,
      reconnectAttempt: 0
    }
    this.emitStatus(true)
    this.log('ws_reconnected', { session_id: sessionId })
    this.startHeartbeat()
    // Final re-checks immediately before sending any control command.
    if (this.userPauseIntent) {
      // User paused before or during reconnect: stay PAUSED and obtain an
      // authoritative ack with an idempotent pause command.
      this.pausePending = true
      this.syncCounters()
      this.emitStatus(true)
      if (this.ws !== ws || !this.wsOpen) return
      try {
        const ack = await this.sendCommand('pause')
        if (ack.state === 'PAUSED') {
          this.pausePending = false
          this.status = { ...this.status, sessionState: 'PAUSED', reason: ack.reason ?? 'user' }
        }
      } catch {
        this.pausePending = false
        await this.refreshFromSummary()
      }
      this.emitStatus(true)
      return
    }
    const generationUnchanged = this.operationGeneration === this.generationAtDisconnect
    const allowResume =
      this.explicitResumePending ||
      (this.wasRunningBeforeDisconnect && generationUnchanged && !this.userPauseIntent)
    if (!allowResume) {
      this.syncCounters()
      this.emitStatus(true)
      return
    }
    // Re-check right before send (a pause click may have happened while the
    // microtask was queued).
    if (this.userPauseIntent || this.ws !== ws || !this.wsOpen) return
    this.explicitResumePending = false
    try {
      const ack = await this.sendCommand('resume')
      if (ack.state === 'RUNNING') {
        this.status = {
          ...this.status,
          sessionState: 'RUNNING',
          reason: ack.reason,
          connectionState: 'connected'
        }
      }
    } catch (err) {
      await this.refreshFromSummary()
      if (!this.terminated && this.status.connectionState !== 'stale' && !this.wsOpen) {
        this.beginReconnect()
      }
      throw err
    }
    this.syncCounters()
    this.emitStatus(true)
  }

  private handleTermination(
    state: 'STOPPED' | 'FAILED',
    reason: string | null,
    totalChunks: number | undefined,
    message: string | null
  ): void {
    if (this.terminated) return
    this.terminated = true
    this.reconnectInProgress = false
    this.stopReconnect()
    this.stopHeartbeat()
    this.rejectAllPending(new StreamClientError('STREAM_TERMINATED', '串流工作階段已終止'))
    this.deliveryQueue.clear({ markDropped: true })
    if (totalChunks && totalChunks > 0) this.totalChunks = totalChunks
    this.reconcileTail()
    this.closeWebSocketSilently()
    this.status = {
      ...this.status,
      connectionState: state === 'STOPPED' ? 'stopped' : 'failed',
      sessionState: state,
      reason,
      missingTailChunks: this.status.missingTailChunks,
      incomplete: this.status.incomplete,
      pausePending: false,
      userPauseIntent: state === 'STOPPED' ? false : this.userPauseIntent,
      reconnectAttempt: 0,
      message:
        state === 'FAILED'
          ? message ?? this.status.message ?? (reason ? `串流失敗：${reason}` : '串流失敗')
          : this.status.message
    }
    this.syncCounters()
    this.emitStatus(true)
    this.log('session_terminated', {
      session_id: this.sessionId,
      state,
      reason,
      total_chunks: this.totalChunks,
      received_chunks: this.status.receivedChunks,
      missing_tail_chunks: this.status.missingTailChunks,
      missed_chunks: this.status.missedChunks,
      duplicate_chunks: this.status.duplicateChunks
    })
  }

  private reconcileTail(): void {
    if (this.totalChunks <= 0) {
      this.status = { ...this.status, missingTailChunks: 0, incomplete: this.missedSequences.size > 0 }
      return
    }
    const start = this.lastDeliveredSequence === null ? 0 : this.lastDeliveredSequence + 1
    let tail = 0
    for (let seq = start; seq < this.totalChunks; seq++) {
      tail++
      this.addMissedSequence(seq, 'missing_tail')
    }
    const incomplete = tail > 0 || this.missedSequences.size > 0
    this.status = {
      ...this.status,
      totalChunks: this.totalChunks,
      missingTailChunks: tail,
      incomplete,
      missedChunks: this.missedSequences.size
    }
    this.syncCounters()
  }

  private markStale(message: string): void {
    this.stopReconnect()
    this.stopHeartbeat()
    this.terminated = true
    this.closeWebSocketSilently()
    this.deliveryQueue.clear({ markDropped: false })
    this.rejectAllPending(new StreamClientError('STALE_SESSION', message))
    this.status = {
      ...this.status,
      connectionState: 'stale',
      sessionState: 'FAILED',
      reason: 'stale',
      message,
      pausePending: false,
      reconnectAttempt: 0
    }
    this.syncCounters()
    this.emitStatus(true)
    this.log('stream_stale', { session_id: this.sessionId, error_code: 'STALE_SESSION' })
  }

  /** Record an unavailable start failure from the service process layer. */
  markUnavailable(message: string, stale = false): void {
    this.updateStatus(
      {
        connectionState: stale ? 'stale' : 'unavailable',
        sessionState: 'FAILED',
        reason: stale ? 'stale' : 'start_failed',
        message
      },
      true
    )
  }

  /** Called by the main service when the FastAPI process unexpectedly exits. */
  markProcessStale(message: string): void {
    if (!this.sessionId && !this.started) {
      this.updateStatus(
        { connectionState: 'stale', sessionState: 'FAILED', reason: 'stale', message },
        true
      )
      return
    }
    this.markStale(message)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopReconnect()
    this.stopHeartbeat()
    if (this.statusTimer !== null) {
      this.clearTimer(this.statusTimer)
      this.statusTimer = null
    }
    if (this.wsOpenTimer !== null) {
      this.clearTimer(this.wsOpenTimer)
      this.wsOpenTimer = null
    }
    this.rejectAllPending(new StreamClientError('STREAM_DISPOSED', '本機串流代理已關閉'))
    this.deliveryQueue.clear({ markDropped: false })
    this.closeWebSocketSilently()
    this.ws = null
    this.ticketValue = null
    const dspSessions = [...this.dspSessions]
    this.dspSessions.clear()
    for (const inferenceSessionId of [...this.inferenceSessions]) {
      void this.requestJson(`/api/v1/eeg/stream/inference/sessions/${encodeURIComponent(inferenceSessionId)}`, {
        method: 'DELETE',
        timeoutMs: 1000
      }).catch(() => {})
    }
    this.inferenceSessions.clear()
    for (const dspSessionId of dspSessions) {
      void this.requestJson(`/api/v1/eeg/stream/dsp/sessions/${encodeURIComponent(dspSessionId)}`, {
        method: 'DELETE',
        timeoutMs: 1000
      }).catch(() => {})
    }
  }
}

export function isAllowedStreamSpeed(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= STREAM_SPEED_MIN &&
    value <= STREAM_SPEED_MAX
  )
}

import type {
  DspChunkRequest,
  DspCreateRequest,
  DspDeleteResult,
  DspPacketResult,
  DspSessionResult,
  EegStreamChunkEvent,
  EegStreamInferenceChunkRequest,
  EegStreamInferenceChunkResult,
  EegStreamInferenceDeleteResult,
  EegStreamInferenceSession,
  EegStreamStatus
} from '../../shared/types'
import {
  StreamClient,
  StreamClientError,
  createIdleStreamStatus,
  type StreamClientConfig,
  type StreamClientOptions
} from './client'
import type { StreamExitInfo } from './process'

export interface StreamProcessHandle {
  ensureStarted(): Promise<{ port: number; serverInstanceId: string; pid: number | null }>
  stop(beforeStop?: () => Promise<void>): Promise<void>
  setUnexpectedExitHandler(handler: ((info: StreamExitInfo) => void) | null): void
  readonly tokenValue: string | null
  readonly processInfo: { port: number; serverInstanceId: string; pid: number | null } | null
}

export type StreamClientFactory = (options: StreamClientOptions) => StreamClient

export interface EegStreamServiceOptions {
  process: StreamProcessHandle
  createClient?: StreamClientFactory
  clientDeps?: Partial<
    Pick<
      StreamClientOptions,
      | 'fetchImpl'
      | 'WebSocketImpl'
      | 'createWebSocket'
      | 'randomUUID'
      | 'now'
      | 'setTimeout'
      | 'clearTimeout'
      | 'log'
    >
  >
  clientConfig?: Partial<StreamClientConfig>
  log?: (event: string, meta?: Record<string, unknown>) => void
  disposeTimeoutMs?: number
}

/**
 * Renderer-facing main-process streaming service. It lazily starts the local
 * FastAPI child on the first explicit streaming operation, owns the proxy
 * client, and fans out validated chunks/status snapshots through listeners.
 */
export class EegStreamService {
  private client: StreamClient | null = null
  private status: EegStreamStatus = createIdleStreamStatus()
  private readonly chunkListeners = new Set<(chunk: EegStreamChunkEvent) => void>()
  private readonly statusListeners = new Set<(status: EegStreamStatus) => void>()
  private disposed = false
  private starting: Promise<StreamClient> | null = null
  private readonly disposeTimeoutMs: number

  constructor(private readonly options: EegStreamServiceOptions) {
    this.disposeTimeoutMs = options.disposeTimeoutMs ?? 2000
    this.options.process.setUnexpectedExitHandler((info) => this.handleProcessExit(info))
  }

  private log(event: string, meta: Record<string, unknown> = {}): void {
    try {
      this.options.log?.(event, meta)
    } catch {
      /* ignore logger errors */
    }
  }

  private emitChunk(chunk: EegStreamChunkEvent): void {
    for (const listener of [...this.chunkListeners]) {
      try {
        listener(chunk)
      } catch {
        /* ignore listener failures */
      }
    }
  }

  private emitStatus(status: EegStreamStatus): void {
    this.status = { ...status }
    for (const listener of [...this.statusListeners]) {
      try {
        listener({ ...status })
      } catch {
        /* ignore listener failures */
      }
    }
  }

  onChunk(listener: (chunk: EegStreamChunkEvent) => void): () => void {
    this.chunkListeners.add(listener)
    return () => this.chunkListeners.delete(listener)
  }

  onStatus(listener: (status: EegStreamStatus) => void): () => void {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
  }

  getStatus(): EegStreamStatus {
    return this.client ? this.client.getStatus() : { ...this.status }
  }

  private async ensureClient(): Promise<StreamClient> {
    if (this.disposed) {
      throw new StreamClientError('STREAM_DISPOSED', '本機串流服務已關閉')
    }
    if (this.client) return this.client
    if (this.starting) return this.starting
    this.starting = (async () => {
      await this.options.process.ensureStarted()
      const processInfo = this.options.process.processInfo
      if (!processInfo || !this.options.process.tokenValue) {
        throw new StreamClientError('STREAM_UNAVAILABLE', '本機串流服務尚未就緒')
      }
      const clientOptions: StreamClientOptions = {
        ...(this.options.clientDeps ?? {}),
        getBaseUrl: () => {
          const info = this.options.process.processInfo
          if (!info) throw new StreamClientError('STREAM_UNAVAILABLE', '本機串流服務尚未就緒')
          return `http://127.0.0.1:${info.port}`
        },
        getToken: () => this.options.process.tokenValue ?? '',
        getServerInstanceId: () => this.options.process.processInfo?.serverInstanceId ?? null,
        onChunk: (chunk) => this.emitChunk(chunk),
        onStatus: (status) => this.emitStatus(status),
        log: (event, meta) => this.log(event, meta),
        ...(this.options.clientConfig ? { config: this.options.clientConfig } : {})
      }
      const factory: StreamClientFactory =
        this.options.createClient ?? ((opts) => new StreamClient(opts))
      const client = factory(clientOptions)
      this.client = client
      return client
    })()
    try {
      return await this.starting
    } finally {
      this.starting = null
    }
  }

  private recordUnavailable(err: unknown, stale = false): void {
    const message = err instanceof Error ? err.message : String(err)
    const code = err instanceof StreamClientError ? err.code : 'STREAM_UNAVAILABLE'
    const isStale = stale || code === 'STALE_SERVER_INSTANCE' || code === 'STALE_SESSION'
    if (this.client) {
      this.client.markUnavailable(message, isStale)
      return
    }
    this.emitStatus({
      ...this.status,
      connectionState: isStale ? 'stale' : 'unavailable',
      sessionState: 'FAILED',
      reason: isStale ? 'stale' : 'unavailable',
      message
    })
  }

  async start(): Promise<EegStreamStatus> {
    try {
      const client = await this.ensureClient()
      const status = await client.start()
      this.emitStatus(status)
      return status
    } catch (err) {
      this.recordUnavailable(err)
      throw err
    }
  }

  async pause(): Promise<EegStreamStatus> {
    if (!this.client) {
      throw new StreamClientError('STREAM_NOT_ACTIVE', '目前沒有進行中的串流工作階段')
    }
    return this.client.pause()
  }

  async resume(): Promise<EegStreamStatus> {
    if (!this.client) {
      throw new StreamClientError('STREAM_NOT_ACTIVE', '目前沒有進行中的串流工作階段')
    }
    return this.client.resume()
  }

  async setSpeed(speed: number): Promise<EegStreamStatus> {
    if (!this.client) {
      throw new StreamClientError('STREAM_NOT_ACTIVE', '目前沒有進行中的串流工作階段')
    }
    return this.client.setSpeed(speed)
  }

  async stop(): Promise<EegStreamStatus> {
    if (!this.client) {
      const status: EegStreamStatus = {
        ...this.status,
        connectionState: 'stopped',
        sessionState: 'STOPPED',
        reason: 'user',
        message: null
      }
      this.emitStatus(status)
      return { ...status }
    }
    const status = await this.client.stop()
    this.emitStatus(status)
    return status
  }

  async createDspSession(request: DspCreateRequest): Promise<DspSessionResult> {
    const client = await this.ensureClient()
    return client.createDspSession(request)
  }

  async processDspChunk(request: DspChunkRequest): Promise<DspPacketResult> {
    const client = await this.ensureClient()
    return client.processDspChunk(request)
  }

  async deleteDspSession(dspSessionId: string): Promise<DspDeleteResult> {
    if (!this.client) {
      throw new StreamClientError('STREAM_NOT_ACTIVE', '目前沒有可用的 DSP 工作階段')
    }
    return this.client.deleteDspSession(dspSessionId)
  }

  async createInferenceSession(request: {
    modelBase64: string
    contract: Record<string, unknown>
    normalizationStats?: Record<string, unknown>
    classNames?: string[]
    labelSource?: string
    historySize?: number
  }): Promise<EegStreamInferenceSession> {
    const client = await this.ensureClient()
    return client.createInferenceSession(request)
  }

  async processInferenceChunk(request: EegStreamInferenceChunkRequest): Promise<EegStreamInferenceChunkResult> {
    const client = await this.ensureClient()
    return client.processInferenceChunk(request)
  }

  async deleteInferenceSession(inferenceSessionId: string): Promise<EegStreamInferenceDeleteResult> {
    if (!this.client) {
      throw new StreamClientError('STREAM_NOT_ACTIVE', '目前沒有可用的推論工作階段')
    }
    return this.client.deleteInferenceSession(inferenceSessionId)
  }

  private handleProcessExit(info: StreamExitInfo): void {
    this.log('stream_process_unexpected_exit', {
      was_running: info.wasRunning,
      code: info.code,
      signal: info.signal
    })
    if (this.client) {
      try {
        this.client.markProcessStale(info.message)
      } catch {
        /* ignore */
      }
    } else {
      this.emitStatus({
        ...this.status,
        connectionState: 'stale',
        sessionState: 'FAILED',
        reason: 'stale',
        message: info.message
      })
    }
  }

  /** App shutdown: stop streaming session first, then terminate the child. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const client = this.client
    if (client) {
      try {
        await Promise.race([
          client.stop(),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, this.disposeTimeoutMs)
            timer.unref?.()
          })
        ])
      } catch {
        /* ignore stop failures during shutdown */
      }
      client.dispose()
      this.client = null
    }
    this.options.process.setUnexpectedExitHandler(null)
    try {
      await this.options.process.stop()
    } catch {
      /* ignore */
    }
    this.status = {
      ...this.status,
      connectionState: 'stopped',
      sessionState: 'STOPPED',
      reason: 'user',
      message: null
    }
    this.chunkListeners.clear()
    this.statusListeners.clear()
  }
}

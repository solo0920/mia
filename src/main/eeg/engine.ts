import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { EegPatternEvent, EngineStatus } from '../../shared/types'
import { validateEegPatternEvent } from '../../shared/validation'
import type { PythonResolution } from './interpreter'

export class EegEngineError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'EegEngineError'
  }
}

export interface EegEngineOptions {
  /** Resolve the Python interpreter each time a process is (re)started. */
  resolvePython: () => PythonResolution
  /** Absolute path of backend/eeg_service.py (or MIA_EEG_SCRIPT override). */
  scriptPath: string
  /** Working directory for the sidecar process (project root / resources). */
  cwd: string
  /** Extra environment variables merged over process.env. */
  env?: NodeJS.ProcessEnv
  onStatusChange?: (status: EngineStatus) => void
  now?: () => number
  handshakeTimeoutMs?: number
  requestTimeoutMs?: number
  /** Backoff delays between automatic restarts (ascending). */
  restartDelaysMs?: number[]
  restartWindowMs?: number
  maxRestartsPerWindow?: number
}

interface PendingEntry {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
  command: string
}

interface Waiter {
  resolve: () => void
  reject: (err: Error) => void
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 20000
const DEFAULT_REQUEST_TIMEOUT_MS = 30000
const DEFAULT_RESTART_DELAYS = [300, 1000, 3000]
const DEFAULT_RESTART_WINDOW_MS = 60000
const DEFAULT_MAX_RESTARTS = 3
const STDERR_TAIL_LIMIT = 8192

function defaultEnv(base: NodeJS.ProcessEnv | undefined, extra: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...(base ?? {}),
    ...(extra ?? {}),
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8'
  }
}

function errorFromUnknown(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

/**
 * Manages the Python/MNE EEG sidecar process.
 *
 * The engine starts lazily, speaks newline-delimited JSON over stdin/stdout,
 * enforces per-request timeouts, automatically restarts a crashed sidecar
 * with backoff (bounded per sliding window) and always tears the process down
 * on shutdown. No network sockets are ever opened.
 */
export class EegEngine {
  private status: EngineStatus = { state: 'not-started' }
  private child: ChildProcessWithoutNullStreams | null = null
  private generation = 0
  private pending = new Map<number, PendingEntry>()
  private waiters: Waiter[] = []
  private nextId = 0
  private stdoutBuffer = ''
  private stderrTail = ''
  private startupError: string | null = null
  private startPromise: Promise<void> | null = null
  private startResolve: (() => void) | null = null
  private startReject: ((err: Error) => void) | null = null
  private startMode: 'initial' | 'restart' = 'initial'
  private currentReady = false
  private launchPythonPath: string | undefined
  private launchResolvedFrom: EngineStatus['resolvedFrom']
  private stopping = false
  private disposed = false
  private restartTimer: NodeJS.Timeout | null = null
  private restartTimestamps: number[] = []

  private readonly handshakeTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly restartDelaysMs: number[]
  private readonly restartWindowMs: number
  private readonly maxRestarts: number
  private readonly now: () => number
  private readonly patternEventListeners = new Set<(event: EegPatternEvent) => void>()

  constructor(private readonly options: EegEngineOptions) {
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.restartDelaysMs = options.restartDelaysMs ?? DEFAULT_RESTART_DELAYS
    this.restartWindowMs = options.restartWindowMs ?? DEFAULT_RESTART_WINDOW_MS
    this.maxRestarts = options.maxRestartsPerWindow ?? DEFAULT_MAX_RESTARTS
    this.now = options.now ?? (() => Date.now())
  }

  get pid(): number | null {
    return this.child?.pid ?? null
  }

  get isActive(): boolean {
    return this.status.state !== 'not-started'
  }

  onPatternEvent(listener: (event: EegPatternEvent) => void): () => void {
    this.patternEventListeners.add(listener)
    return () => {
      this.patternEventListeners.delete(listener)
    }
  }

  private emitPatternEvent(event: EegPatternEvent): void {
    for (const listener of [...this.patternEventListeners]) {
      try {
        listener(event)
      } catch {
        /* ignore listener failures */
      }
    }
  }

  getStatus(): EngineStatus {
    return { ...this.status }
  }

  private setStatus(next: EngineStatus): void {
    const normalized: EngineStatus = { ...next }
    if (normalized.message === undefined) delete normalized.message
    this.status = normalized
    try {
      this.options.onStatusChange?.(this.getStatus())
    } catch {
      /* listener failures must never break the engine */
    }
  }

  private registerWaiter(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ resolve, reject })
    })
  }

  private resolveWaiters(): void {
    const list = this.waiters
    this.waiters = []
    for (const waiter of list) waiter.resolve()
  }

  private rejectWaiters(err: Error): void {
    const list = this.waiters
    this.waiters = []
    for (const waiter of list) waiter.reject(err)
  }

  /**
   * Ensure the sidecar is running and has answered its ping handshake.
   * Rejects with EegEngineError when the engine cannot be started.
   */
  start(mode: 'initial' | 'restart' = 'initial'): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new EegEngineError('DISPOSED', 'EEG 引擎已關閉'))
    }
    if (this.status.state === 'ready' && this.child) return Promise.resolve()
    if (this.startPromise) return this.startPromise
    if (this.status.state === 'unavailable') {
      return Promise.reject(
        new EegEngineError('ENGINE_UNAVAILABLE', this.status.message ?? 'EEG 引擎目前不可用')
      )
    }
    if (this.status.state === 'restarting') {
      // Waiting for a scheduled restart timer; wait until it settles.
      return this.registerWaiter()
    }
    if (this.status.state === 'starting') {
      return this.startPromise ?? this.registerWaiter()
    }
    return this.beginStart(mode)
  }

  private beginStart(mode: 'initial' | 'restart'): Promise<void> {
    this.startMode = mode
    let resolveFn!: () => void
    let rejectFn!: (err: Error) => void
    const promise = new Promise<void>((resolve, reject) => {
      resolveFn = resolve
      rejectFn = reject
    })
    // Restarts triggered by timers may have no external awaiter; keep the
    // rejection handled while still propagating it to explicit callers.
    promise.catch(() => {})
    this.startPromise = promise
    this.startResolve = resolveFn
    this.startReject = rejectFn

    const resolution = this.options.resolvePython()
    if (!resolution.ok) {
      this.failStart('ENGINE_UNAVAILABLE', resolution.message)
      return promise
    }

    this.launchPythonPath = resolution.path
    this.launchResolvedFrom = resolution.source
    const baseStatus: EngineStatus = {
      state: mode === 'restart' ? 'restarting' : 'starting',
      message: mode === 'restart' ? 'EEG 引擎重新連線中…' : '正在啟動 EEG 引擎…',
      pythonPath: resolution.path,
      resolvedFrom: resolution.source
    }
    this.setStatus(baseStatus)

    this.startupError = null
    this.stdoutBuffer = ''
    this.stderrTail = ''
    this.currentReady = false

    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(resolution.path, ['-u', this.options.scriptPath], {
        cwd: this.options.cwd,
        env: defaultEnv(undefined, this.options.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch (err) {
      const message = `無法啟動 Python 程序：${errorFromUnknown(err).message}`
      this.failStart('SPAWN_FAILED', message)
      return promise
    }

    this.child = child
    const gen = ++this.generation

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (gen !== this.generation) return
      this.onStdout(chunk)
    })
    child.stderr.on('data', (chunk: string) => {
      if (gen !== this.generation) return
      this.appendStderr(chunk)
    })
    child.stdin.on('error', () => {
      /* EPIPE when the child dies mid-write is handled by the exit event */
    })
    child.on('error', (err: Error) => {
      if (gen !== this.generation) return
      this.detachChild()
      const code = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'PYTHON_NOT_FOUND' : 'SPAWN_FAILED'
      this.failStart(code, `無法啟動 Python 程序：${err.message}`)
      this.rejectPending(new EegEngineError('ENGINE_EXITED', 'EEG 引擎啟動失敗'))
    })
    child.on('exit', (code, signal) => {
      if (gen !== this.generation) return
      this.onExit(code, signal)
    })

    // Ping handshake.
    const pingId = ++this.nextId
    const pingTimeout = Math.min(this.handshakeTimeoutMs, 2147483647)
    const pingPromise = this.registerPending(pingId, 'ping', pingTimeout)
    if (!this.writeLine({ id: pingId, command: 'ping', params: {} })) {
      this.killChild(child)
      this.detachChild()
      this.failStart('SPAWN_FAILED', '無法寫入 EEG 引擎程序')
      this.rejectPending(new EegEngineError('ENGINE_EXITED', 'EEG 引擎啟動失敗'))
      return promise
    }
    pingPromise.then(
      (result) => this.onPingSuccess(gen, result),
      (err) => this.onPingFailure(gen, err)
    )
    return promise
  }

  private onPingSuccess(gen: number, result: unknown): void {
    if (gen !== this.generation) return
    if (this.stopping || this.disposed) return
    const info = (result && typeof result === 'object' ? result : {}) as {
      mneVersion?: unknown
      pythonVersion?: unknown
    }
    this.currentReady = true
    const ready: EngineStatus = {
      state: 'ready',
      pythonPath: this.launchPythonPath,
      resolvedFrom: this.launchResolvedFrom
    }
    if (typeof info.mneVersion === 'string') ready.mneVersion = info.mneVersion
    if (typeof info.pythonVersion === 'string') ready.pythonVersion = info.pythonVersion
    this.setStatus(ready)
    const resolve = this.startResolve
    this.startPromise = null
    this.startResolve = null
    this.startReject = null
    resolve?.()
    this.resolveWaiters()
  }

  private onPingFailure(gen: number, err: Error): void {
    if (gen !== this.generation) return
    if (this.stopping || this.disposed) return
    const child = this.child
    this.detachChild()
    if (child) this.killChild(child)
    this.rejectPending(new EegEngineError('ENGINE_EXITED', 'EEG 引擎啟動失敗'))
    const code = err instanceof EegEngineError ? err.code : 'ENGINE_UNAVAILABLE'
    const message =
      code === 'TIMEOUT'
        ? `EEG 引擎啟動逾時（${Math.round(this.handshakeTimeoutMs / 1000)} 秒內未回應）`
        : err.message || 'EEG 引擎無法啟動'
    this.failStart(code, message)
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk
    let newlineIndex = this.stdoutBuffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '')
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1)
      if (line.trim() !== '') this.handleLine(line)
      newlineIndex = this.stdoutBuffer.indexOf('\n')
    }
    // Guard against unbounded growth if a process emits garbage without newlines.
    if (this.stdoutBuffer.length > 1024 * 1024) this.stdoutBuffer = ''
  }

  private handleLine(line: string): void {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (!message || typeof message !== 'object') return
    const payload = message as {
      type?: unknown
      event?: unknown
      id?: unknown
      ok?: unknown
      result?: unknown
      error?: { code?: unknown; message?: unknown }
    }
    if (payload.type === 'eeg_pattern_event') {
      const validation = validateEegPatternEvent(payload)
      if (validation.ok) this.emitPatternEvent(validation.value)
      return
    }
    if (typeof payload.id === 'number') {
      const entry = this.pending.get(payload.id)
      if (!entry) return
      this.pending.delete(payload.id)
      clearTimeout(entry.timer)
      if (payload.ok === true) {
        entry.resolve(payload.result)
      } else {
        const code = typeof payload.error?.code === 'string' ? payload.error.code : 'ENGINE_ERROR'
        const msg =
          typeof payload.error?.message === 'string' && payload.error.message !== ''
            ? payload.error.message
            : 'EEG 引擎發生錯誤'
        entry.reject(new EegEngineError(code, msg))
      }
      return
    }
    // Unsolicited error (e.g. ENGINE_UNAVAILABLE printed before exiting).
    if (payload.ok === false && payload.error) {
      const code = typeof payload.error.code === 'string' ? payload.error.code : 'ENGINE_ERROR'
      const msg = typeof payload.error.message === 'string' ? payload.error.message : 'EEG 引擎無法啟動'
      this.startupError = msg
      if (code === 'ENGINE_UNAVAILABLE') this.startupError = msg
    }
  }

  private appendStderr(chunk: string): void {
    this.stderrTail += chunk
    if (this.stderrTail.length > STDERR_TAIL_LIMIT) {
      this.stderrTail = this.stderrTail.slice(-STDERR_TAIL_LIMIT)
    }
  }

  private stderrSummary(): string {
    const lines = this.stderrTail
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '')
    if (lines.length === 0) return ''
    const last = lines[lines.length - 1] ?? ''
    return last.length > 300 ? `${last.slice(0, 297)}…` : last
  }

  private detachChild(): ChildProcessWithoutNullStreams | null {
    const child = this.child
    this.child = null
    this.generation++
    this.currentReady = false
    return child
  }

  private killChild(child: ChildProcessWithoutNullStreams): void {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }

  private failStart(code: string, message: string): void {
    const reject = this.startReject
    this.startPromise = null
    this.startResolve = null
    this.startReject = null
    const status: EngineStatus = { state: 'unavailable', message }
    if (this.launchPythonPath !== undefined) status.pythonPath = this.launchPythonPath
    if (this.launchResolvedFrom !== undefined) status.resolvedFrom = this.launchResolvedFrom
    this.setStatus(status)
    const error = new EegEngineError(code, message)
    reject?.(error)
    this.rejectWaiters(error)
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    const wasReady = this.currentReady
    const wasStarting = this.startPromise !== null
    const startMode = this.startMode
    const child = this.detachChild()
    void child

    const reason =
      code !== null ? `結束代碼 ${code}` : signal ? `訊號 ${signal}` : '未知原因'
    const detail = this.startupError ?? this.stderrSummary()
    this.rejectPending(
      new EegEngineError('ENGINE_EXITED', detail ? `EEG 引擎已結束：${detail}` : `EEG 引擎意外結束（${reason}）`)
    )

    if (this.stopping || this.disposed) return

    if (wasStarting) {
      const message = detail
        ? `EEG 引擎無法啟動：${detail}`
        : `EEG 引擎啟動失敗（${reason}）`
      if (startMode === 'restart' && this.startupError === null) {
        const rejected = this.startReject
        this.startPromise = null
        this.startResolve = null
        this.startReject = null
        rejected?.(new EegEngineError('ENGINE_EXITED', message))
        this.scheduleRestart()
        return
      }
      this.failStart(startMode === 'restart' ? 'ENGINE_UNAVAILABLE' : 'ENGINE_EXITED', message)
      return
    }

    if (wasReady) {
      this.scheduleRestart()
      return
    }

    // A process exited while waiting between restarts: schedule again if allowed.
    if (this.status.state === 'restarting') {
      this.scheduleRestart()
    }
  }

  private scheduleRestart(): void {
    if (this.stopping || this.disposed) return
    const now = this.now()
    this.restartTimestamps = this.restartTimestamps.filter((t) => now - t < this.restartWindowMs)
    if (this.restartTimestamps.length >= this.maxRestarts) {
      this.setStatus({
        state: 'unavailable',
        message: `EEG 引擎多次重新啟動失敗（${Math.round(
          this.restartWindowMs / 1000
        )} 秒內已重試 ${this.maxRestarts} 次），已停止重試。`,
        ...(this.launchPythonPath !== undefined ? { pythonPath: this.launchPythonPath } : {}),
        ...(this.launchResolvedFrom !== undefined ? { resolvedFrom: this.launchResolvedFrom } : {})
      })
      this.rejectWaiters(new EegEngineError('ENGINE_UNAVAILABLE', 'EEG 引擎多次重新啟動失敗'))
      return
    }
    this.restartTimestamps.push(now)
    const attempt = this.restartTimestamps.length
    const delay = this.restartDelaysMs[Math.min(attempt - 1, this.restartDelaysMs.length - 1)] ?? 1000
    this.setStatus({
      state: 'restarting',
      message: `EEG 引擎重新連線中（第 ${attempt} 次重試）…`,
      ...(this.launchPythonPath !== undefined ? { pythonPath: this.launchPythonPath } : {}),
      ...(this.launchResolvedFrom !== undefined ? { resolvedFrom: this.launchResolvedFrom } : {})
    })
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.stopping || this.disposed) return
      // No-op when already started by a manual request.
      if (this.status.state === 'ready' || this.startPromise) return
      this.beginStart('restart')
    }, delay)
    this.restartTimer.unref?.()
  }

  private registerPending(id: number, command: string, timeoutMs: number): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        reject(new EegEngineError('TIMEOUT', `EEG 引擎回應逾時（${command}）`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer, command })
    })
  }

  private writeLine(payload: unknown): boolean {
    const child = this.child
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return false
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`)
      return true
    } catch {
      return false
    }
  }

  private rejectPending(err: Error): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      clearTimeout(entry.timer)
      entry.reject(err)
    }
  }

  /** Send a JSON Lines request to a ready sidecar. */
  async request<T>(command: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    if (this.disposed) throw new EegEngineError('DISPOSED', 'EEG 引擎已關閉')
    if (this.status.state !== 'ready' || !this.child) {
      throw new EegEngineError(
        'ENGINE_UNAVAILABLE',
        this.status.message ?? 'EEG 引擎尚未就緒，請稍後再試'
      )
    }
    const id = ++this.nextId
    const timeout = timeoutMs ?? this.requestTimeoutMs
    const promise = this.registerPending(id, command, timeout)
    if (!this.writeLine({ id, command, params })) {
      const entry = this.pending.get(id)
      if (entry) {
        this.pending.delete(id)
        clearTimeout(entry.timer)
        entry.reject(new EegEngineError('ENGINE_EXITED', 'EEG 引擎程序已結束'))
      }
    }
    return (await promise) as T
  }

  private async terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve) => {
      let settled = false
      let termTimer: NodeJS.Timeout | undefined
      let killTimer: NodeJS.Timeout | undefined
      const done = (): void => {
        if (settled) return
        settled = true
        if (termTimer) clearTimeout(termTimer)
        if (killTimer) clearTimeout(killTimer)
        resolve()
      }
      child.once('exit', done)
      child.once('close', done)
      if (child.exitCode !== null || child.signalCode !== null) {
        done()
        return
      }
      termTimer = setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
        } catch {
          /* ignore */
        }
      }, 600)
      killTimer = setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        // If the process still has not emitted exit shortly after SIGKILL,
        // resolve anyway; the OS is tearing it down.
        setTimeout(done, 300)
      }, 1500)
      // Try a polite protocol shutdown first.
      try {
        if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
          child.stdin.write(`${JSON.stringify({ id: ++this.nextId, command: 'shutdown', params: {} })}\n`)
          child.stdin.end()
        }
      } catch {
        /* ignore */
      }
    })
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }

  private async stopInternal(): Promise<void> {
    this.stopping = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const child = this.detachChild()
    const rejectedStart = this.startReject
    this.startPromise = null
    this.startResolve = null
    this.startReject = null
    this.rejectPending(new EegEngineError('ENGINE_STOPPED', 'EEG 引擎已停止'))
    const stopError = new EegEngineError('ENGINE_STOPPED', 'EEG 引擎已停止')
    rejectedStart?.(stopError)
    this.rejectWaiters(stopError)
    if (child) await this.terminateChild(child)
    this.stopping = false
  }

  /** Stop the sidecar and return to the not-started state. */
  async stop(): Promise<void> {
    await this.stopInternal()
    if (!this.disposed) this.setStatus({ state: 'not-started' })
  }

  /** Stop and start again with the interpreter resolved from current settings. */
  async restart(): Promise<void> {
    if (this.disposed) throw new EegEngineError('DISPOSED', 'EEG 引擎已關閉')
    await this.stopInternal()
    this.restartTimestamps = []
    await this.beginStart('restart')
  }

  /** Shut the engine down permanently (called on application quit). */
  async dispose(): Promise<void> {
    if (this.disposed) return
    await this.stopInternal()
    this.disposed = true
    this.status = { state: 'not-started' }
  }
}

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { join, resolve as resolvePath } from 'node:path'
import type { PythonResolution } from '../eeg/interpreter'

export class StreamServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'StreamServiceError'
  }
}

export interface StreamPaths {
  projectRoot: string
  fixturePath: string
  venvRoots: string[]
}

export interface ResolveStreamPathsOptions {
  isPackaged: boolean
  appPath: string
  resourcesPath: string
  env: NodeJS.ProcessEnv
  workspaceRoot?: string
}

export function resolveStreamPaths(options: ResolveStreamPathsOptions): StreamPaths {
  const projectRoot = options.isPackaged ? options.resourcesPath : options.appPath
  const override = options.env['MIA_STREAM_FIXTURE_PATH']?.trim()
  let fixturePath: string
  if (override) {
    fixturePath = resolvePath(override)
  } else if (options.isPackaged) {
    fixturePath = resolvePath(options.resourcesPath, 'backend', 'fixtures', 'fixture.edf')
  } else {
    const devFixture = resolvePath(options.appPath, 'tests', 'fixtures', 'eeg', 'fixture.edf')
    fixturePath = existsSync(devFixture)
      ? devFixture
      : resolvePath(options.appPath, 'backend', 'fixtures', 'fixture.edf')
  }
  const workspaceRoot =
    typeof options.workspaceRoot === 'string' && options.workspaceRoot.trim() !== ''
      ? resolvePath(options.workspaceRoot)
      : null
  const root = resolvePath(projectRoot)
  const venvRoots =
    workspaceRoot && workspaceRoot !== root ? [workspaceRoot] : []
  return { projectRoot: root, fixturePath, venvRoots }
}

export interface StreamProcessInfo {
  port: number
  serverInstanceId: string
  pid: number | null
}

export interface StreamExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
  message: string
  wasRunning: boolean
}

export interface StreamProcessManagerOptions {
  resolvePython: () => PythonResolution
  projectRoot: string
  fixturePath: string
  env?: NodeJS.ProcessEnv
  spawnChild?: typeof spawn
  freePort?: () => Promise<number>
  probeHealth?: (url: string) => Promise<{ status: number; body: unknown }>
  now?: () => number
  delay?: (ms: number) => Promise<void>
  tokenFactory?: () => string
  startupTimeoutMs?: number
  healthPollIntervalMs?: number
  terminateWaitMs?: number
  killWaitMs?: number
  onUnexpectedExit?: (info: StreamExitInfo) => void
  log?: (event: string, meta?: Record<string, unknown>) => void
}

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000
const DEFAULT_HEALTH_POLL_MS = 100
const DEFAULT_TERMINATE_WAIT_MS = 3_000
const DEFAULT_KILL_WAIT_MS = 1_000
const STDERR_LIMIT = 8192

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

async function defaultFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => {
        if (port > 0) resolvePort(port)
        else reject(new Error('無法配置 loopback 動態埠'))
      })
    })
  })
}

async function defaultProbeHealth(url: string): Promise<{ status: number; body: unknown }> {
  const fetchImpl = (globalThis as { fetch?: typeof fetch }).fetch
  if (typeof fetchImpl !== 'function') {
    throw new Error('此執行環境不支援 fetch 健康檢查')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1500)
  timer.unref?.()
  try {
    const res = await fetchImpl(url, { signal: controller.signal, headers: { Accept: 'application/json' } })
    let body: unknown = null
    try {
      body = await res.json()
    } catch {
      body = null
    }
    return { status: res.status, body }
  } finally {
    clearTimeout(timer)
  }
}

function sanitizeDetail(text: string, token: string): string {
  let out = text
  if (token) out = out.split(token).join('***')
  const lines = out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const last = lines[lines.length - 1] ?? ''
  return last.length > 320 ? `${last.slice(0, 317)}…` : last
}

function isRuntimeMissingDetail(detail: string): boolean {
  return /ModuleNotFoundError|No module named|缺少必要.*套件|ImportError/i.test(detail)
}

/**
 * Owns the lazy loopback FastAPI streaming child process. The API token is
 * generated per process and written only to stdin; it is never placed in argv,
 * environment variables, files, logs or IPC.
 */
export class StreamProcessManager {
  private child: ChildProcessWithoutNullStreams | null = null
  private state: 'stopped' | 'starting' | 'ready' | 'unavailable' = 'stopped'
  private info: StreamProcessInfo | null = null
  private token: string | null = null
  private startPromise: Promise<StreamProcessInfo> | null = null
  private stopping = false
  private staleReason: string | null = null
  private stderrTail = ''
  private startupExit: { code: number | null; signal: NodeJS.Signals | null } | null = null
  private childGeneration = 0
  private loggedSpawn = false
  private unexpectedExitHandler: ((info: StreamExitInfo) => void) | null = null
  private readonly now: () => number
  private readonly delay: (ms: number) => Promise<void>
  private readonly startupTimeoutMs: number
  private readonly healthPollIntervalMs: number
  private readonly terminateWaitMs: number
  private readonly killWaitMs: number

  constructor(private readonly options: StreamProcessManagerOptions) {
    this.now = options.now ?? (() => Date.now())
    this.delay = options.delay ?? defaultDelay
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
    this.healthPollIntervalMs = options.healthPollIntervalMs ?? DEFAULT_HEALTH_POLL_MS
    this.terminateWaitMs = options.terminateWaitMs ?? DEFAULT_TERMINATE_WAIT_MS
    this.killWaitMs = options.killWaitMs ?? DEFAULT_KILL_WAIT_MS
  }

  get status(): 'stopped' | 'starting' | 'ready' | 'unavailable' {
    return this.state
  }

  get processInfo(): StreamProcessInfo | null {
    return this.info ? { ...this.info } : null
  }

  get staleMessage(): string | null {
    return this.staleReason
  }

  get pid(): number | null {
    return this.child?.pid ?? null
  }

  get tokenValue(): string | null {
    return this.token
  }

  setUnexpectedExitHandler(handler: ((info: StreamExitInfo) => void) | null): void {
    this.unexpectedExitHandler = handler
  }

  /** Tokens written to the child stdin; never logged or placed in argv. */
  private writeTokenToChild(child: ChildProcessWithoutNullStreams, token: string): void {
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      throw new StreamServiceError('STREAM_STDIN_UNAVAILABLE', '無法寫入本機串流服務 stdin')
    }
    child.stdin.on('error', () => {
      /* EPIPE is surfaced by the child's exit event */
    })
    child.stdin.write(`${token}\n`)
  }

  private log(event: string, meta: Record<string, unknown> = {}): void {
    try {
      this.options.log?.(event, meta)
    } catch {
      /* logger failures must not break lifecycle */
    }
  }

  async ensureStarted(): Promise<StreamProcessInfo> {
    if (this.state === 'ready' && this.info && this.child && this.child.exitCode === null) {
      return { ...this.info }
    }
    if (this.startPromise) return this.startPromise
    if (this.stopping) {
      throw new StreamServiceError('STREAM_STOPPING', '本機串流服務正在關閉')
    }
    const resolution = this.options.resolvePython()
    if (!resolution.ok) {
      const message = `缺少 Python 執行環境：${resolution.message}`
      this.state = 'unavailable'
      this.staleReason = message
      throw new StreamServiceError('STREAM_PYTHON_MISSING', message)
    }
    const promise = this.beginStart(resolution.path, resolution.source)
    this.startPromise = promise
    try {
      return await promise
    } finally {
      this.startPromise = null
    }
  }

  private async beginStart(pythonPath: string, resolvedFrom: string): Promise<StreamProcessInfo> {
    this.state = 'starting'
    this.staleReason = null
    this.startupExit = null
    this.stderrTail = ''
    this.loggedSpawn = false
    let port: number
    try {
      port = await (this.options.freePort ?? defaultFreePort)()
    } catch (err) {
      const message = `無法配置本機串流 loopback 埠：${err instanceof Error ? err.message : String(err)}`
      this.state = 'unavailable'
      this.staleReason = message
      throw new StreamServiceError('STREAM_PORT_UNAVAILABLE', message)
    }
    const token = this.options.tokenFactory?.() ?? randomBytes(32).toString('base64url')
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) {
      throw new StreamServiceError('STREAM_TOKEN_INVALID', '本機串流 Token 格式無效')
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(this.options.env ?? {}),
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
      MIA_STREAM_FIXTURE_PATH: this.options.fixturePath
    }
    let child: ChildProcessWithoutNullStreams
    try {
      const spawnImpl = this.options.spawnChild ?? spawn
      child = spawnImpl(
        pythonPath,
        ['-u', '-m', 'backend.streaming.server', '--host', '127.0.0.1', '--port', String(port)],
        {
          cwd: this.options.projectRoot,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        }
      ) as ChildProcessWithoutNullStreams
    } catch (err) {
      const message = `無法啟動本機串流 Python 程序：${err instanceof Error ? err.message : String(err)}`
      this.state = 'unavailable'
      this.staleReason = message
      throw new StreamServiceError('STREAM_SPAWN_FAILED', message)
    }
    this.child = child
    this.token = token
    const generation = ++this.childGeneration
    child.stdout?.setEncoding?.('utf8')
    child.stderr?.setEncoding?.('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (generation !== this.childGeneration && generation !== -1) return
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_LIMIT)
    })
    child.once('error', (err: Error) => {
      if (generation !== this.childGeneration) return
      if (!this.startupExit) this.startupExit = { code: -1, signal: null }
      this.stderrTail += `\n${err.message}`
    })
    child.once('exit', (code, signal) => {
      if (generation !== this.childGeneration) return
      if (this.startPromise && this.state === 'starting') {
        this.startupExit = { code, signal }
        return
      }
      if (this.stopping) return
      this.handleUnexpectedExit(child, code, signal, generation)
    })
    try {
      this.writeTokenToChild(child, token)
    } catch (err) {
      this.child = null
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      const message = err instanceof Error ? err.message : '無法傳送 Token 至子程序 stdin'
      this.state = 'unavailable'
      this.staleReason = message
      throw new StreamServiceError('STREAM_STDIN_FAILED', message)
    }
    this.log('stream_process_spawned', {
      pid: child.pid ?? null,
      resolvedFrom,
      origin: '127.0.0.1'
    })

    const deadline = this.now() + this.startupTimeoutMs
    let lastProbeError = ''
    while (true) {
      const startupExit = this.startupExit as {
        code: number | null
        signal: NodeJS.Signals | null
      } | null
      if (startupExit) {
        const detail = sanitizeDetail(this.stderrTail, token)
        const exitText =
          startupExit.code !== null
            ? `結束代碼 ${startupExit.code}`
            : `訊號 ${startupExit.signal ?? '未知'}`
        if (generation === this.childGeneration) {
          this.child = null
          this.childGeneration++
        }
        this.token = null
        this.state = 'unavailable'
        if (isRuntimeMissingDetail(detail)) {
          const message = `缺少必要 Python 套件或執行環境：${detail || exitText}`
          this.staleReason = message
          throw new StreamServiceError('STREAM_RUNTIME_MISSING', message)
        }
        const message = `本機串流服務啟動失敗（${exitText}）${detail ? `：${detail}` : ''}`
        this.staleReason = message
        throw new StreamServiceError('STREAM_START_FAILED', message)
      }
      if (this.now() >= deadline) {
        const timeoutMessage = `本機串流服務健康檢查逾時（${Math.round(this.startupTimeoutMs / 1000)} 秒）`
        await this.terminateChild(child, token)
        if (generation === this.childGeneration) {
          this.child = null
          this.childGeneration++
        }
        this.token = null
        this.state = 'unavailable'
        this.staleReason = timeoutMessage
        throw new StreamServiceError('STREAM_HEALTH_TIMEOUT', timeoutMessage)
      }
      try {
        const probe = await (this.options.probeHealth ?? defaultProbeHealth)(
          `http://127.0.0.1:${port}/health`
        )
        const startupExitAfterProbe = this.startupExit as {
          code: number | null
          signal: NodeJS.Signals | null
        } | null
        if (startupExitAfterProbe) continue
        const body = probe.body as Record<string, unknown> | null
        if (
          probe.status === 200 &&
          body &&
          body.status === 'ok' &&
          body.service === 'mia-eeg-stream' &&
          typeof body.server_instance_id === 'string' &&
          body.server_instance_id.trim() !== ''
        ) {
          const info: StreamProcessInfo = {
            port,
            serverInstanceId: body.server_instance_id,
            pid: child.pid ?? null
          }
          this.info = info
          this.state = 'ready'
          this.loggedSpawn = true
          this.log('stream_process_ready', {
            pid: info.pid,
            resolvedFrom,
            server_instance_id: info.serverInstanceId
          })
          return { ...info }
        }
        lastProbeError = `健康檢查回應無效（HTTP ${probe.status}）`
      } catch (err) {
        lastProbeError = err instanceof Error ? err.message : String(err)
      }
      const remaining = deadline - this.now()
      if (remaining <= 0) continue
      await this.delay(Math.min(this.healthPollIntervalMs, remaining))
    }
  }

  private handleUnexpectedExit(
    child: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null,
    generation: number
  ): void {
    if (generation !== this.childGeneration) return
    const token = this.token ?? ''
    const detail = sanitizeDetail(this.stderrTail, token)
    const reason =
      code !== null
        ? `結束代碼 ${code}`
        : signal
          ? `訊號 ${signal}`
          : '未知原因'
    const message = `本機串流服務非預期結束（${reason}）${detail ? `：${detail}` : ''}`
    this.child = null
    this.childGeneration++
    this.info = null
    this.token = null
    this.state = 'unavailable'
    this.staleReason = message
    this.log('stream_process_exited', { code, signal: signal ?? null })
    if (!this.stopping) {
      const info: StreamExitInfo = {
        code,
        signal,
        message,
        wasRunning: this.loggedSpawn
      }
      try {
        this.options.onUnexpectedExit?.(info)
      } catch {
        /* listener errors ignored */
      }
      try {
        this.unexpectedExitHandler?.(info)
      } catch {
        /* listener errors ignored */
      }
    }
    void child
  }

  private waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
    return new Promise((resolveExit) => {
      let settled = false
      const finish = (exited: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.removeListener('exit', onExit)
        resolveExit(exited)
      }
      const onExit = (): void => finish(true)
      const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs))
      timer.unref?.()
      child.once('exit', onExit)
    })
  }

  private async terminateChild(child: ChildProcessWithoutNullStreams, token: string | null): Promise<void> {
    const tokenRef = token ?? ''
    void tokenRef
    try {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end()
    } catch {
      /* ignore */
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
      const exited = await this.waitForExit(child, this.terminateWaitMs)
      if (!exited) {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        await this.waitForExit(child, this.killWaitMs)
      }
    }
  }

  /**
   * Stop all sessions first (via callback), then terminate the subprocess with
   * SIGTERM and escalate to SIGKILL after the wait budget. Idempotent.
   */
  async stop(beforeStop?: () => Promise<void>): Promise<void> {
    if (beforeStop) {
      try {
        await beforeStop()
      } catch {
        /* session cleanup failures must not prevent process shutdown */
      }
    }
    const child = this.child
    if (!child) {
      if (this.state !== 'starting') {
        this.state = 'stopped'
        this.info = null
        this.token = null
        this.staleReason = null
      }
      return
    }
    this.stopping = true
    this.childGeneration++
    this.child = null
    try {
      await this.terminateChild(child, this.token)
    } finally {
      this.info = null
      this.token = null
      this.state = 'stopped'
      this.stopping = false
      this.log('stream_process_stopped')
    }
  }

  async dispose(): Promise<void> {
    await this.stop()
  }
}

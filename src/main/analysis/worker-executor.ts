import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve as resolvePath, join } from 'node:path'
import type {
  AnalysisEnvironment,
  AnalysisRuntimeStatus
} from '../../shared/analysis'
import { resolvePython, type PythonResolution } from '../eeg/interpreter'

export interface AnalysisPaths {
  projectRoot: string
  workerModule: string
  venvRoots: string[]
}

export interface ResolveAnalysisPathsOptions {
  isPackaged: boolean
  appPath: string
  resourcesPath: string
  env: NodeJS.ProcessEnv
  workspaceRoot?: string
}

export function resolveAnalysisPaths(options: ResolveAnalysisPathsOptions): AnalysisPaths {
  const projectRoot = options.isPackaged ? options.resourcesPath : options.appPath
  const root = resolvePath(projectRoot)
  const workspaceRoot =
    typeof options.workspaceRoot === 'string' && options.workspaceRoot.trim() !== ''
      ? resolvePath(options.workspaceRoot)
      : null
  const venvRoots = workspaceRoot && workspaceRoot !== root ? [workspaceRoot] : []
  const workerModule = existsSync(resolvePath(root, 'backend', 'eeg_analysis', 'worker.py'))
    ? resolvePath(root, 'backend', 'eeg_analysis', 'worker.py')
    : resolvePath(root, 'backend', 'eeg_analysis', 'worker.py')
  return { projectRoot: root, workerModule, venvRoots }
}

export interface RuntimeProbeResult {
  python?: string | null
  mne?: string | null
  numpy?: string | null
  scipy?: string | null
  matplotlib?: string | null
  error?: string
}

export interface AnalysisRuntimeCheckerOptions {
  getConfiguredPythonPath: () => string | null
  projectRoot: string
  venvRoots?: string[]
  env?: NodeJS.ProcessEnv
  appVersion: string
  platform?: NodeJS.Platform
  isExecutableFile?: (candidate: string) => boolean
  resolvePythonImpl?: (options: Parameters<typeof resolvePython>[0]) => PythonResolution
  runProbe?: (pythonPath: string, cwd: string, env: NodeJS.ProcessEnv) => Promise<RuntimeProbeResult>
  probeTimeoutMs?: number
}

const PROBE_SCRIPT = [
  'import importlib.metadata as m, json, platform',
  'def v(n):',
  '    try:',
  '        return m.version(n)',
  '    except Exception:',
  '        return None',
  'print(json.dumps({"python": platform.python_version(), "mne": v("mne"), "numpy": v("numpy"), "scipy": v("scipy"), "matplotlib": v("matplotlib")}))'
].join('\n')

function parseVersion(value: string): number[] {
  const match = /^(\d+(?:\.\d+)*)/.exec(value.trim())
  if (!match) return []
  return match[1].split('.').map((part) => Number(part))
}

export function versionAtLeast(actual: string | null | undefined, minimum: number[]): boolean {
  if (!actual) return false
  const parsed = parseVersion(actual)
  if (parsed.length === 0) return false
  for (let index = 0; index < minimum.length; index++) {
    const value = parsed[index] ?? 0
    if (value > minimum[index]) return true
    if (value < minimum[index]) return false
  }
  return true
}

export function defaultRuntimeProbe(
  pythonPath: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000
): Promise<RuntimeProbeResult> {
  return new Promise((resolveProbe) => {
    execFile(
      pythonPath,
      ['-c', PROBE_SCRIPT],
      { cwd, env, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          resolveProbe({
            error: stderr?.trim() || error.message || 'Python runtime probe failed'
          })
          return
        }
        try {
          const lines = String(stdout).trim().split(/\r?\n/)
          const parsed = JSON.parse(lines[lines.length - 1] ?? '{}') as RuntimeProbeResult
          resolveProbe(parsed)
        } catch {
          resolveProbe({ error: 'Python runtime probe returned invalid output' })
        }
      }
    )
  })
}

const RUNTIME_GUIDANCE =
  '請安裝 Python 3 與 MNE>=1.6、NumPy>=1.24、SciPy、Matplotlib，或在「設定 > EEG 引擎」指定 Python 解譯器路徑（亦可設定環境變數 MIA_PYTHON）。'

export class AnalysisRuntimeChecker {
  private cached: AnalysisRuntimeStatus | null = null
  private checking: Promise<AnalysisRuntimeStatus> | null = null
  private readonly env: NodeJS.ProcessEnv
  private readonly platform: NodeJS.Platform
  private readonly probeTimeoutMs: number
  private readonly runProbe: (pythonPath: string, cwd: string, env: NodeJS.ProcessEnv) => Promise<RuntimeProbeResult>

  constructor(private readonly options: AnalysisRuntimeCheckerOptions) {
    this.env = options.env ?? process.env
    this.platform = options.platform ?? process.platform
    this.probeTimeoutMs = options.probeTimeoutMs ?? 10_000
    this.runProbe =
      options.runProbe ??
      ((pythonPath, cwd, env) => defaultRuntimeProbe(pythonPath, cwd, env, this.probeTimeoutMs))
  }

  getStatus(): AnalysisRuntimeStatus | null {
    return this.cached ? { ...this.cached, versions: this.cached.versions ? { ...this.cached.versions } : null } : null
  }

  resolvePython(): PythonResolution {
    const resolver = this.options.resolvePythonImpl ?? resolvePython
    return resolver({
      configuredPath: this.options.getConfiguredPythonPath(),
      env: this.env,
      projectRoot: this.options.projectRoot,
      ...(this.options.venvRoots ? { venvRoots: this.options.venvRoots } : {}),
      platform: this.platform,
      ...(this.options.isExecutableFile ? { isExecutableFile: this.options.isExecutableFile } : {})
    })
  }

  async check(): Promise<AnalysisRuntimeStatus> {
    if (this.checking) return this.checking
    this.checking = this.performCheck()
    try {
      const result = await this.checking
      this.cached = result
      return { ...result, versions: result.versions ? { ...result.versions } : null }
    } finally {
      this.checking = null
    }
  }

  private unavailable(
    code: string,
    message: string,
    extra: Partial<AnalysisRuntimeStatus> = {}
  ): AnalysisRuntimeStatus {
    return {
      available: false,
      state: 'unavailable',
      pythonPath: extra.pythonPath ?? null,
      resolvedFrom: extra.resolvedFrom ?? null,
      versions: extra.versions ?? null,
      code,
      message,
      guidance: RUNTIME_GUIDANCE
    }
  }

  private async performCheck(): Promise<AnalysisRuntimeStatus> {
    const resolution = this.resolvePython()
    if (!resolution.ok) {
      return this.unavailable(
        'PYTHON_NOT_FOUND',
        `找不到可用的 Python 執行環境：${resolution.message}`
      )
    }
    const probe = await this.runProbe(resolution.path, this.options.projectRoot, this.env)
    if (probe.error) {
      return this.unavailable(
        'RUNTIME_UNAVAILABLE',
        `無法啟動 Python 執行環境：${probe.error}`,
        { pythonPath: resolution.path, resolvedFrom: resolution.source }
      )
    }
    const missing = (['mne', 'numpy', 'scipy', 'matplotlib'] as const).filter(
      (name) => typeof probe[name] !== 'string' || String(probe[name]).trim() === ''
    )
    if (missing.length > 0) {
      return this.unavailable(
        'RUNTIME_PACKAGES_MISSING',
        `Python 環境缺少必要套件：${missing.join('、')}。${RUNTIME_GUIDANCE}`,
        { pythonPath: resolution.path, resolvedFrom: resolution.source }
      )
    }
    const mne = String(probe.mne)
    const numpy = String(probe.numpy)
    if (!versionAtLeast(mne, [1, 6])) {
      return this.unavailable(
        'UNSUPPORTED_ENVIRONMENT',
        `MNE 版本过低（需要 MNE>=1.6，目前 ${mne}）。${RUNTIME_GUIDANCE}`,
        { pythonPath: resolution.path, resolvedFrom: resolution.source }
      )
    }
    if (!versionAtLeast(numpy, [1, 24])) {
      return this.unavailable(
        'UNSUPPORTED_ENVIRONMENT',
        `NumPy 版本過低（需要 NumPy>=1.24，目前 ${numpy}）。${RUNTIME_GUIDANCE}`,
        { pythonPath: resolution.path, resolvedFrom: resolution.source }
      )
    }
    const versions: AnalysisEnvironment = {
      python: String(probe.python ?? ''),
      mne,
      numpy,
      scipy: String(probe.scipy),
      matplotlib: String(probe.matplotlib),
      platform: `${this.platform}-${process.arch}`,
      app_version: this.options.appVersion || '0.0.0'
    }
    if (!versions.python) {
      return this.unavailable(
        'UNSUPPORTED_ENVIRONMENT',
        `無法取得 Python 版本資訊。${RUNTIME_GUIDANCE}`,
        { pythonPath: resolution.path, resolvedFrom: resolution.source }
      )
    }
    return {
      available: true,
      state: 'available',
      pythonPath: resolution.path,
      resolvedFrom: resolution.source,
      versions,
      code: null,
      message: null,
      guidance: null
    }
  }
}

export interface WorkerExitInfo {
  code: number | null
  signal: string | null
}

export interface WorkerProcessHandle {
  readonly pid: number
  readonly hasExited: boolean
  writeLine(line: string): void
  closeStdin(): void
  onMessage(listener: (message: unknown) => void): () => void
  onExit(listener: (info: WorkerExitInfo) => void): () => void
  onStderr(listener: (line: string) => void): () => void
  waitForExit(timeoutMs: number): Promise<boolean>
  isAlive(): boolean
  killProcess(signal?: NodeJS.Signals): void
}

export interface WorkerSpawnContext {
  pythonPath: string
  projectRoot: string
  env?: NodeJS.ProcessEnv
  request: Record<string, unknown>
}

export interface AnalysisWorkerExecutor {
  spawn(context: WorkerSpawnContext): Promise<WorkerProcessHandle> | WorkerProcessHandle
  terminate(handle: WorkerProcessHandle, options: { graceMs: number }): Promise<void>
}

export interface WorkerTerminationOptions {
  graceMs: number
  killWaitMs?: number
  platform?: NodeJS.Platform
  killProcessGroup?: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void
  taskkillTree?: (pid: number) => Promise<void> | void
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    const timer = setTimeout(resolveDelay, ms)
    timer.unref?.()
  })
}

function defaultKillProcessGroup(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      /* already gone */
    }
  }
}

function defaultTaskkillTree(pid: number): Promise<void> {
  return new Promise((resolveKill) => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolveKill())
  })
}

/**
 * Platform-independent termination contract:
 *   1. close stdin and wait up to graceMs for graceful exit
 *   2. POSIX: SIGTERM the process group, wait, then SIGKILL the group
 *      Windows: taskkill /PID <pid> /T /F (or equivalent Job Object)
 *   3. wait for exit and confirm termination.
 * Idempotent when the worker already exited.
 */
export async function terminateWorkerProcess(
  handle: WorkerProcessHandle,
  options: WorkerTerminationOptions
): Promise<void> {
  if (handle.hasExited) return
  try {
    handle.closeStdin()
  } catch {
    /* ignore */
  }
  if (await handle.waitForExit(options.graceMs)) return
  const platform = options.platform ?? process.platform
  const killWaitMs = options.killWaitMs ?? 1000
  if (platform === 'win32') {
    const taskkill = options.taskkillTree ?? defaultTaskkillTree
    try {
      await taskkill(handle.pid)
    } catch {
      try {
        handle.killProcess()
      } catch {
        /* ignore */
      }
    }
    if (await handle.waitForExit(killWaitMs)) return
    try {
      handle.killProcess()
    } catch {
      /* ignore */
    }
    await handle.waitForExit(killWaitMs)
    return
  }
  const killGroup = options.killProcessGroup ?? defaultKillProcessGroup
  killGroup(handle.pid, 'SIGTERM')
  if (await handle.waitForExit(options.graceMs)) return
  killGroup(handle.pid, 'SIGKILL')
  if (await handle.waitForExit(killWaitMs)) return
  try {
    handle.killProcess('SIGKILL')
  } catch {
    /* ignore */
  }
  await handle.waitForExit(killWaitMs)
}

const MAX_WORKER_LINE = 16_000_000

class NodeWorkerHandle implements WorkerProcessHandle {
  readonly pid: number
  private exited = false
  private exitInfo: WorkerExitInfo = { code: null, signal: null }
  private exitResolvers: Array<(exited: boolean) => void> = []
  private readonly messageListeners = new Set<(message: unknown) => void>()
  private readonly exitListeners = new Set<(info: WorkerExitInfo) => void>()
  private readonly stderrListeners = new Set<(line: string) => void>()
  private stdoutBuffer = ''
  private stderrBuffer = ''

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    this.pid = child.pid ?? -1
    child.stdout?.setEncoding?.('utf8')
    child.stderr?.setEncoding?.('utf8')
    child.stdout?.on('data', (chunk: string) => this.onStdout(chunk))
    child.stderr?.on('data', (chunk: string) => this.consumeStderr(chunk))
    child.stdin?.on('error', () => {
      /* EPIPE surfaces through exit */
    })
    child.on('close', (code, signal) => {
      this.exited = true
      this.exitInfo = { code: code ?? null, signal: signal ?? null }
      for (const listener of [...this.exitListeners]) {
        try {
          listener({ ...this.exitInfo })
        } catch {
          /* ignore */
        }
      }
      for (const resolveExit of this.exitResolvers.splice(0)) resolveExit(true)
    })
    child.on('error', () => {
      if (!this.exited) {
        this.exited = true
        this.exitInfo = { code: 1, signal: null }
        for (const resolveExit of this.exitResolvers.splice(0)) resolveExit(true)
      }
    })
  }

  get hasExited(): boolean {
    return this.exited
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk
    if (this.stdoutBuffer.length > MAX_WORKER_LINE * 2) {
      this.stdoutBuffer = ''
      return
    }
    let newlineIndex = this.stdoutBuffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1)
      if (line !== '' && line.length <= MAX_WORKER_LINE) {
        try {
          const message: unknown = JSON.parse(line)
          for (const listener of [...this.messageListeners]) {
            try {
              listener(message)
            } catch {
              /* ignore listener errors */
            }
          }
        } catch {
          /* ignore malformed stdout; Main treats missing result as failure */
        }
      }
      newlineIndex = this.stdoutBuffer.indexOf('\n')
    }
  }

  private consumeStderr(chunk: string): void {
    this.stderrBuffer += chunk
    let newlineIndex = this.stderrBuffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const line = this.stderrBuffer.slice(0, newlineIndex).trim()
      this.stderrBuffer = this.stderrBuffer.slice(newlineIndex + 1)
      if (line !== '') {
        for (const listener of [...this.stderrListeners]) {
          try {
            listener(line)
          } catch {
            /* ignore */
          }
        }
      }
      newlineIndex = this.stderrBuffer.indexOf('\n')
    }
  }

  writeLine(line: string): void {
    if (!this.child.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      throw new Error('worker stdin unavailable')
    }
    this.child.stdin.write(line)
    if (!line.endsWith('\n')) this.child.stdin.write('\n')
  }

  closeStdin(): void {
    try {
      this.child.stdin?.end()
    } catch {
      /* ignore */
    }
  }

  onMessage(listener: (message: unknown) => void): () => void {
    this.messageListeners.add(listener)
    return () => this.messageListeners.delete(listener)
  }

  onExit(listener: (info: WorkerExitInfo) => void): () => void {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  onStderr(listener: (line: string) => void): () => void {
    this.stderrListeners.add(listener)
    return () => this.stderrListeners.delete(listener)
  }

  waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true)
    return new Promise((resolveWait) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolveWait(this.exited)
      }, Math.max(0, timeoutMs))
      timer.unref?.()
      this.exitResolvers.push((exited) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveWait(exited)
      })
    })
  }

  isAlive(): boolean {
    return !this.exited
  }

  killProcess(signal: NodeJS.Signals = 'SIGKILL'): void {
    try {
      this.child.kill(signal)
    } catch {
      /* ignore */
    }
  }
}

export interface NodeWorkerExecutorOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  spawnChild?: typeof spawn
  terminateGraceMs?: number
  killWaitMs?: number
  killProcessGroup?: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void
  taskkillTree?: (pid: number) => Promise<void> | void
  log?: (event: string, meta?: Record<string, unknown>) => void
}

export class NodeWorkerExecutor implements AnalysisWorkerExecutor {
  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private readonly spawnChild: typeof spawn

  constructor(private readonly options: NodeWorkerExecutorOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.spawnChild = options.spawnChild ?? spawn
  }

  spawn(context: WorkerSpawnContext): WorkerProcessHandle {
    const args = ['-u', '-m', 'backend.eeg_analysis.worker']
    const child = this.spawnChild(context.pythonPath, args, {
      cwd: context.projectRoot,
      env: {
        ...this.env,
        ...(context.env ?? {}),
        PYTHONUNBUFFERED: '1',
        ...(context.request.app_version
          ? { MIA_APP_VERSION: String(context.request.app_version) }
          : {})
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: this.platform !== 'win32',
      windowsHide: true
    }) as ChildProcessWithoutNullStreams
    const handle = new NodeWorkerHandle(child)
    handle.onStderr((line) => {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>
        const event = typeof parsed.event === 'string' ? parsed.event : 'worker_log'
        const safe: Record<string, unknown> = {}
        for (const key of ['level', 'operation_id', 'job_id', 'run_id', 'code', 'phase', 'percent']) {
          if (parsed[key] !== undefined) safe[key] = parsed[key]
        }
        this.options.log?.(`worker:${event}`, safe)
      } catch {
        /* non-JSON stderr is intentionally not forwarded (may contain library output) */
      }
    })
    try {
      handle.writeLine(JSON.stringify(context.request))
    } catch {
      /* exit/error handling surfaces failure */
    }
    return handle
  }

  async terminate(handle: WorkerProcessHandle, options: { graceMs: number }): Promise<void> {
    await terminateWorkerProcess(handle, {
      graceMs: options.graceMs,
      platform: this.platform,
      ...(this.options.killWaitMs !== undefined ? { killWaitMs: this.options.killWaitMs } : {}),
      ...(this.options.killProcessGroup ? { killProcessGroup: this.options.killProcessGroup } : {}),
      ...(this.options.taskkillTree ? { taskkillTree: this.options.taskkillTree } : {})
    })
  }
}

export { delay as delayMs, join as joinPath }

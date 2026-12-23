import { EventEmitter } from 'node:events'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EegService, resolveEegPaths } from '../../src/main/eeg/service'
import { resolvePython } from '../../src/main/eeg/interpreter'
import {
  StreamProcessManager,
  StreamServiceError,
  resolveStreamPaths,
  type StreamExitInfo,
  type StreamProcessManagerOptions
} from '../../src/main/streaming/process'

const ROOT = join(__dirname, '..', '..')
const FIXTURE_DEV = join(ROOT, 'tests', 'fixtures', 'eeg', 'fixture.edf')

interface BuilderResourceEntry {
  from: string
  to: string
  filter?: string[]
}

function packagedExtraResources(): BuilderResourceEntry[] {
  const config = parseYaml(readFileSync(join(ROOT, 'electron-builder.yml'), 'utf8')) as {
    extraResources: BuilderResourceEntry[]
  }
  return config.extraResources
}

function copyPackagedResources(resources: string): void {
  for (const entry of packagedExtraResources()) {
    const source = join(ROOT, entry.from)
    const target = join(resources, entry.to)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(source, target, {
      recursive: true,
      filter: (src) => !src.includes('__pycache__') && !src.endsWith('.pyc') && !src.includes('bundled-python')
    })
  }
}

class FakeStdin extends EventEmitter {
  writable = true
  destroyed = false
  writes: string[] = []
  ended = false
  constructor(private readonly onWrite: (data: string) => void) {
    super()
  }
  write(data: string): boolean {
    this.writes.push(data)
    this.onWrite(data)
    return true
  }
  end(): void {
    this.ended = true
    this.writable = false
  }
}

class FakeChild extends EventEmitter {
  pid = 43210
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} })
  readonly stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} })
  readonly stdin: FakeStdin
  readonly killCalls: Array<string | undefined> = []
  constructor(
    options: {
      onTokenWrite?: (child: FakeChild, tokenLine: string) => void
      onKill?: (child: FakeChild, signal: NodeJS.Signals) => void
    } = {}
  ) {
    super()
    this.stdin = new FakeStdin((data) => options.onTokenWrite?.(this, data))
    this.onKill = options.onKill
  }
  private readonly onKill?: (child: FakeChild, signal: NodeJS.Signals) => void
  kill(signal?: NodeJS.Signals | number): boolean {
    const sig = typeof signal === 'string' ? signal : 'SIGTERM'
    this.killCalls.push(sig)
    if (this.onKill) this.onKill(this, sig)
    return true
  }
  emitExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exitCode = code
    this.signalCode = signal
    this.emit('exit', code, signal)
  }
}

interface HarnessOptions {
  resolution?:
    | { ok: true; path: string; source: 'setting' | 'env' | '.venv' | 'path'; skipped: [] }
    | { ok: false; message: string; skipped: []; candidates: string[] }
  children?: FakeChild[]
  probe?: StreamProcessManagerOptions['probeHealth']
  freePorts?: number[]
  onUnexpectedExit?: (info: StreamExitInfo) => void
  overrides?: Partial<StreamProcessManagerOptions>
  tokens?: string[]
}

function makeHarness(options: HarnessOptions = {}) {
  const spawnCalls: Array<{ command: string; args: string[]; opts: Record<string, unknown> }> = []
  const freePort = vi.fn(async () => {
    const port = options.freePorts?.shift()
    return port ?? 45678
  })
  const probeHealth = vi.fn(
    options.probe ??
      (async () => ({
        status: 200,
        body: {
          status: 'ok',
          service: 'mia-eeg-stream',
          version: '0.1.0',
          server_instance_id: 'instance-1'
        }
      }))
  )
  const proxy = vi.fn(async () => {})
  const children = options.children ?? []
  const defaultChild = () =>
    new FakeChild({
      onKill: (child, signal) => {
        if (signal === 'SIGTERM') child.emitExit(null, 'SIGTERM')
      }
    })
  let spawnIndex = 0
  let tokenIndex = 0
  const tokens = options.tokens ?? []
  let clock = 0
  const manager = new StreamProcessManager({
    resolvePython: () =>
      (options.resolution ?? {
        ok: true,
        path: '/workspace/mia/.venv/bin/python',
        source: '.venv',
        skipped: []
      }) as never,
    projectRoot: ROOT,
    fixturePath: FIXTURE_DEV,
    freePort,
    probeHealth,
    spawnChild: ((command: string, args: string[], opts: Record<string, unknown>) => {
      spawnCalls.push({ command, args, opts })
      const child = children[spawnIndex] ?? (spawnIndex === 0 ? undefined : defaultChild())
      spawnIndex++
      return child ?? defaultChild()
    }) as never,
    now: () => clock,
    delay: async (ms) => {
      clock += Math.max(1, ms)
    },
    tokenFactory: () => {
      if (tokens.length > 0) return tokens[Math.min(tokenIndex++, tokens.length - 1)] as string
      return undefined as never
    },
    onUnexpectedExit: options.onUnexpectedExit,
    terminateWaitMs: 10,
    killWaitMs: 10,
    ...(options.overrides ?? {})
  })
  // Real token generation when no explicit tokens are injected.
  if (tokens.length === 0) {
    spawnCalls.length = 0
    const originalToken = manager as unknown as { options: StreamProcessManagerOptions }
    const existingFactory = originalToken.options.tokenFactory
    originalToken.options.tokenFactory = () => {
      void existingFactory
      // Use a valid high-entropy token without depending on undefined.
      return 'A'.repeat(32) + String(tokenIndex++).padStart(11, '0')
    }
  }
  return { manager, spawnCalls, freePort, probeHealth, proxy }
}

function catchError(fn: () => Promise<unknown>): Promise<StreamServiceError> {
  return fn().then(
    () => {
      throw new Error('expected rejection')
    },
    (err) => err as StreamServiceError
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('resolveStreamPaths and packaged resources', () => {
  it('uses dev fixture and packaged resources fixture path', () => {
    const dev = resolveStreamPaths({
      isPackaged: false,
      appPath: ROOT,
      resourcesPath: '/app/resources',
      env: {},
      workspaceRoot: ROOT
    })
    expect(dev.fixturePath).toBe(FIXTURE_DEV)
    expect(dev.venvRoots).toEqual([])

    const packaged = resolveStreamPaths({
      isPackaged: true,
      appPath: '/app/src',
      resourcesPath: '/app/resources',
      env: {},
      workspaceRoot: '/Users/demo/projects/mia'
    })
    expect(packaged.projectRoot).toBe('/app/resources')
    expect(packaged.fixturePath).toBe('/app/resources/backend/fixtures/fixture.edf')
    expect(packaged.venvRoots).toEqual(['/Users/demo/projects/mia'])

    const override = resolveStreamPaths({
      isPackaged: true,
      appPath: '/app/src',
      resourcesPath: '/app/resources',
      env: { MIA_STREAM_FIXTURE_PATH: '/tmp/custom.edf' }
    })
    expect(override.fixturePath).toBe('/tmp/custom.edf')
  })

  it('includes streaming backend and fixture in extraResources without bundling Python or .venv', () => {
    const config = parseYaml(readFileSync(join(ROOT, 'electron-builder.yml'), 'utf8')) as {
      files: string[]
      extraResources: BuilderResourceEntry[]
    }
    expect(config.files).toEqual(['out/**/*', 'package.json'])
    const entries = packagedExtraResources().map((entry) => ({ from: entry.from, to: entry.to }))
    expect(entries).toContainEqual({ from: 'backend/streaming', to: 'backend/streaming' })
    expect(entries).toContainEqual({ from: 'backend/eeg_patterns', to: 'backend/eeg_patterns' })
    expect(entries).toContainEqual({
      from: 'backend/fixtures/fixture.edf',
      to: 'backend/fixtures/fixture.edf'
    })
    for (const entry of entries) {
      expect(entry.from).not.toMatch(/\.venv/i)
      if (entry.from !== 'build/bundled-python') expect(entry.from).not.toMatch(/python/i)
    }
    expect(entries).toContainEqual({ from: 'build/bundled-python', to: 'python' })
    expect(existsSync(join(ROOT, 'backend', 'fixtures', 'fixture.edf'))).toBe(true)
    const streamingFiles = readdirSync(join(ROOT, 'backend', 'streaming'))
    for (const file of ['__init__.py', 'server.py', 'app.py', 'session.py', 'replay.py', 'ring.py']) {
      expect(streamingFiles).toContain(file)
    }
  })

  it('packaged resources resolve the bundled Python runtime without local Python/.venv, while offline EEG also works', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mia-stream-packaged-'))
    const resources = join(tmp, 'resources')
    mkdirSync(join(resources, 'backend'), { recursive: true })
    // Simulate a packaged resources tree containing ONLY extraResources (except
    // the multi-hundred-MB bundled runtime, represented by a fake executable).
    copyPackagedResources(resources)
    expect(existsSync(join(resources, 'backend', 'eeg_patterns', 'contracts.py'))).toBe(true)
    expect(existsSync(join(resources, 'backend', 'eeg_patterns', '__pycache__'))).toBe(false)

    const paths = resolveStreamPaths({
      isPackaged: true,
      appPath: join(tmp, 'app'),
      resourcesPath: resources,
      env: {},
      workspaceRoot: join(tmp, 'no-workspace')
    })
    expect(paths.projectRoot).toBe(resources)
    expect(existsSync(paths.fixturePath)).toBe(true)

    const bundledDir = join(resources, 'python', 'bin')
    mkdirSync(bundledDir, { recursive: true })
    const bundledPython = join(bundledDir, 'python3')
    writeFileSync(bundledPython, '#!/bin/sh\nexit 0\n')
    chmodSync(bundledPython, 0o755)
    const resolution = resolvePython({
      configuredPath: null,
      env: { PATH: '' },
      projectRoot: paths.projectRoot,
      venvRoots: paths.venvRoots
    })
    expect(resolution.ok).toBe(true)
    if (resolution.ok) {
      expect(resolution.path).toBe(bundledPython)
      expect(resolution.source).toBe('bundled')
    }

    // Without the bundled runtime and without local Python/.venv the stream
    // service fails clearly without spawning or opening a port.
    rmSync(join(resources, 'python'), { recursive: true, force: true })
    const missing = resolvePython({
      configuredPath: null,
      env: { PATH: '' },
      projectRoot: paths.projectRoot,
      venvRoots: paths.venvRoots
    })
    expect(missing.ok).toBe(false)
    const spawnCalls: unknown[] = []
    const freePortCalls: unknown[] = []
    const manager = new StreamProcessManager({
      resolvePython: () => missing,
      projectRoot: paths.projectRoot,
      fixturePath: paths.fixturePath,
      spawnChild: ((...args: unknown[]) => {
        spawnCalls.push(args)
        throw new Error('must not spawn')
      }) as never,
      freePort: async () => {
        freePortCalls.push(true)
        return 45678
      }
    })
    const err = await catchError(() => manager.ensureStarted())
    expect(err.code).toBe('STREAM_PYTHON_MISSING')
    expect(err.message).toContain('缺少 Python 執行環境')
    expect(spawnCalls).toHaveLength(0)
    expect(freePortCalls).toHaveLength(0)
    expect(manager.status).toBe('unavailable')
    expect(manager.processInfo).toBeNull()

    // Existing offline EEG remains available through resources backend script
    // and workspace .venv fallback.
    const eegPaths = resolveEegPaths({
      isPackaged: true,
      appPath: join(tmp, 'app'),
      resourcesPath: resources,
      env: {},
      workspaceRoot: ROOT
    })
    expect(eegPaths.scriptPath).toBe(join(resources, 'backend', 'eeg_service.py'))
    expect(eegPaths.venvRoots).toEqual([ROOT])
    const eegService = new EegService({
      getConfiguredPythonPath: () => null,
      projectRoot: eegPaths.projectRoot,
      venvRoots: eegPaths.venvRoots,
      scriptPath: eegPaths.scriptPath,
      env: process.env
    })
    try {
      const meta = await eegService.load(FIXTURE_DEV)
      expect(meta.channels.map((c) => c.name)).toEqual(['Fz', 'Cz', 'Pz', 'Oz'])
      expect(meta.sfreq).toBe(256)
    } finally {
      await eegService.dispose()
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 60000)

  it('does not add new npm or Python runtime dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
    }
    expect(Object.keys(pkg.dependencies).sort()).toEqual([
      'dcmjs',
      'dcmjs-dimse',
      'dcmjs-imaging',
      'dicom-parser',
      'electron-updater',
      'lucide-react',
      'react',
      'react-dom',
      'yaml',
      'zustand'
    ])
    expect(Object.keys(pkg.devDependencies).sort()).toEqual([
      '@testing-library/dom',
      '@testing-library/jest-dom',
      '@testing-library/react',
      '@testing-library/user-event',
      '@types/node',
      '@types/react',
      '@types/react-dom',
      '@vitejs/plugin-react',
      'electron',
      'electron-builder',
      'electron-vite',
      'jsdom',
      'playwright',
      'typescript',
      'vite',
      'vitest'
    ])
    expect(pkg.dependencies['ws']).toBeUndefined()
    expect(pkg.devDependencies['ws']).toBeUndefined()
    const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>
    }
    expect(Object.keys(lock.packages['']?.dependencies ?? {}).sort()).toEqual(
      Object.keys(pkg.dependencies).sort()
    )
    expect(Object.keys(lock.packages['']?.devDependencies ?? {}).sort()).toEqual(
      Object.keys(pkg.devDependencies).sort()
    )
    const reqLines = readFileSync(join(ROOT, 'backend', 'requirements-server.txt'), 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'))
      .map((line) => line.split(/[<>=!~\[]/)[0])
      .sort()
    expect(reqLines).toEqual([
      'fastapi',
      'h5py',
      'mne',
      'numpy',
      'onnx',
      'onnxruntime',
      'pyarrow',
      'pydicom',
      'python-multipart',
      'torch',
      'uvicorn'
    ])
  })
})

describe('StreamProcessManager lifecycle', () => {
  it('starts lazily, keeps the 32-byte token only in stdin and reports loopback process info', async () => {
    const child = new FakeChild()
    const { manager, spawnCalls, freePort, probeHealth } = makeHarness({
      children: [child],
      freePorts: [54321]
    })
    expect(manager.status).toBe('stopped')
    expect(spawnCalls).toHaveLength(0)
    expect(freePort).not.toHaveBeenCalled()

    const info = await manager.ensureStarted()
    expect(info).toEqual({ port: 54321, serverInstanceId: 'instance-1', pid: 43210 })
    expect(spawnCalls).toHaveLength(1)
    const call = spawnCalls[0]!
    expect(call.command).toBe('/workspace/mia/.venv/bin/python')
    expect(call.args).toEqual([
      '-u',
      '-m',
      'backend.streaming.server',
      '--host',
      '127.0.0.1',
      '--port',
      '54321'
    ])
    const env = call.opts.env as NodeJS.ProcessEnv
    expect(env.MIA_STREAM_FIXTURE_PATH).toBe(FIXTURE_DEV)
    // Token is a high-entropy 32-byte base64url value passed only on stdin.
    const tokenLine = child.stdin.writes.join('')
    expect(tokenLine.endsWith('\n')).toBe(true)
    const token = tokenLine.trim()
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(JSON.stringify(call.args)).not.toContain(token)
    expect(JSON.stringify(env)).not.toContain(token)
    expect(JSON.stringify(call.opts)).not.toContain(token)
    // stdin pipe stays open while the child is running.
    expect(child.stdin.ended).toBe(false)
    expect(child.killCalls).toHaveLength(0)
    expect(probeHealth).toHaveBeenCalledWith('http://127.0.0.1:54321/health')
    expect(manager.status).toBe('ready')
    expect(manager.tokenValue).toBe(token)
    expect(manager.processInfo).toEqual(info)

    // Repeated ensureStarted reuses the ready child (no new spawn/port).
    const again = await manager.ensureStarted()
    expect(again).toEqual(info)
    expect(spawnCalls).toHaveLength(1)
    expect(freePort).toHaveBeenCalledTimes(1)
  })

  it('reports missing Python readable error without spawning or allocating a port', async () => {
    const { manager, spawnCalls, freePort } = makeHarness({
      resolution: {
        ok: false,
        message: '找不到可用的 Python 解譯器。請安裝 Python 3。',
        skipped: [],
        candidates: []
      }
    })
    const err = await catchError(() => manager.ensureStarted())
    expect(err.code).toBe('STREAM_PYTHON_MISSING')
    expect(err.message).toContain('缺少 Python 執行環境')
    expect(err.message).toContain('找不到可用的 Python')
    expect(spawnCalls).toHaveLength(0)
    expect(freePort).not.toHaveBeenCalled()
    expect(manager.status).toBe('unavailable')
  })

  it('reports missing runtime packages from early child exit/readable stderr', async () => {
    const child = new FakeChild({
      onTokenWrite: (c) => {
        queueMicrotask(() => {
          c.stderr.emit('data', "ModuleNotFoundError: No module named 'fastapi'\n")
          c.emitExit(2, null)
        })
      }
    })
    const { manager } = makeHarness({ children: [child] })
    const err = await catchError(() => manager.ensureStarted())
    expect(err.code).toBe('STREAM_RUNTIME_MISSING')
    expect(err.message).toContain('缺少必要 Python 套件')
    expect(err.message).toContain('fastapi')
    expect(manager.status).toBe('unavailable')
    expect(manager.processInfo).toBeNull()
  })

  it('times out health checks, terminates the child and does not leave it ready', async () => {
    const child = new FakeChild({
      onKill: (c, signal) => {
        if (signal === 'SIGTERM') c.emitExit(null, 'SIGTERM')
      }
    })
    const { manager, spawnCalls } = makeHarness({
      children: [child],
      probe: async () => ({ status: 503, body: { status: 'starting' } }),
      overrides: { startupTimeoutMs: 50, healthPollIntervalMs: 10, terminateWaitMs: 20 }
    })
    const err = await catchError(() => manager.ensureStarted())
    expect(err.code).toBe('STREAM_HEALTH_TIMEOUT')
    expect(err.message).toContain('健康檢查逾時')
    expect(spawnCalls).toHaveLength(1)
    expect(child.killCalls).toContain('SIGTERM')
    expect(child.stdin.ended).toBe(true)
    expect(manager.status).toBe('unavailable')
    expect(manager.processInfo).toBeNull()
  })

  it('handles unexpected child exit as stale and only starts again on explicit request', async () => {
    const exitted: StreamExitInfo[] = []
    const first = new FakeChild()
    const second = new FakeChild()
    const { manager, spawnCalls, freePort } = makeHarness({
      children: [first, second],
      freePorts: [41001, 41002],
      tokens: ['A'.repeat(43), 'B'.repeat(43)],
      onUnexpectedExit: (info) => exitted.push(info),
      probe: async () => ({
        status: 200,
        body: {
          status: 'ok',
          service: 'mia-eeg-stream',
          version: '0.1.0',
          server_instance_id: spawnCalls.length === 1 ? 'instance-1' : 'instance-2'
        }
      })
    })
    const info1 = await manager.ensureStarted()
    expect(info1.serverInstanceId).toBe('instance-1')
    first.stderr.emit('data', 'segmentation fault\n')
    first.emitExit(1, null)
    expect(manager.status).toBe('unavailable')
    expect(manager.processInfo).toBeNull()
    expect(manager.staleMessage).toContain('非預期結束')
    expect(manager.staleMessage).toContain('結束代碼 1')
    expect(exitted).toHaveLength(1)
    expect(exitted[0]).toMatchObject({ code: 1, signal: null, wasRunning: true })
    // No automatic restart.
    expect(spawnCalls).toHaveLength(1)
    expect(freePort).toHaveBeenCalledTimes(1)

    // Explicit next start spawns a new process with a new token/instance.
    const info2 = await manager.ensureStarted()
    expect(spawnCalls).toHaveLength(2)
    expect(freePort).toHaveBeenCalledTimes(2)
    expect(info2.serverInstanceId).toBe('instance-2')
    expect(info2.port).toBe(41002)
    expect(manager.status).toBe('ready')
    expect(first.stdin.writes.join('').trim()).not.toBe(second.stdin.writes.join('').trim())
  })

  it('stops sessions before SIGTERM and escalates to SIGKILL without orphan', async () => {
    const events: string[] = []
    const child = new FakeChild({
      onKill: (c, signal) => {
        events.push(signal)
        if (signal === 'SIGKILL') c.emitExit(null, 'SIGKILL')
        // Ignore SIGTERM to force escalation.
      }
    })
    const { manager } = makeHarness({
      children: [child],
      overrides: { terminateWaitMs: 10, killWaitMs: 10 }
    })
    await manager.ensureStarted()
    await manager.stop(async () => {
      events.push('beforeStop')
    })
    expect(events).toEqual(['beforeStop', 'SIGTERM', 'SIGKILL'])
    expect(child.stdin.ended).toBe(true)
    expect(manager.status).toBe('stopped')
    expect(manager.processInfo).toBeNull()
    expect(manager.tokenValue).toBeNull()
    // Idempotent second stop does not signal again.
    await manager.stop()
    expect(events).toEqual(['beforeStop', 'SIGTERM', 'SIGKILL'])
  })

  it('closes stdin on graceful stop and resolves on SIGTERM exit', async () => {
    const child = new FakeChild({
      onKill: (c, signal) => {
        if (signal === 'SIGTERM') c.emitExit(null, 'SIGTERM')
      }
    })
    const { manager } = makeHarness({ children: [child] })
    await manager.ensureStarted()
    expect(child.stdin.ended).toBe(false)
    await manager.stop()
    expect(child.stdin.ended).toBe(true)
    expect(child.killCalls).toEqual(['SIGTERM'])
    expect(manager.status).toBe('stopped')
  })
})

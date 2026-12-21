import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { StreamClient, type StreamWebSocketLike } from '../../src/main/streaming/client'
import { STREAM_ORIGIN, STREAM_SUBPROTOCOL } from '../../src/shared/streaming'
import type { EegStreamChunkEvent, EegStreamStatus } from '../../src/shared/types'

const ROOT = join(__dirname, '..', '..')
const HARNESS = join(ROOT, 'tests', 'helpers', 'eeg-stream-electron-harness.mjs')
const PYTHON = join(ROOT, '.venv', 'bin', 'python')
const FIXTURE = join(ROOT, 'tests', 'fixtures', 'eeg', 'fixture.edf')
const require = createRequire(import.meta.url)
const ELECTRON = require('electron') as string

function expectedSignalTimestamp(sequence: number): string {
  const micro = sequence * 125_000
  const totalMicros = micro
  const seconds = Math.floor(totalMicros / 1_000_000)
  const fractional = totalMicros % 1_000_000
  const baseSeconds = 8 * 3600 + 30 * 60
  const clock = baseSeconds + seconds
  const hh = String(Math.floor(clock / 3600)).padStart(2, '0')
  const mm = String(Math.floor((clock % 3600) / 60)).padStart(2, '0')
  const ss = String(clock % 60).padStart(2, '0')
  return `2026-01-15T${hh}:${mm}:${ss}.${String(fractional).padStart(6, '0')}Z`
}

describe('actual Electron main runtime + real FastAPI loopback streaming', () => {
  it('receives all 80 fixture chunks with Origin/protocol handshake and matching samples', async () => {
    expect(existsSync(ELECTRON)).toBe(true)
    expect(existsSync(PYTHON)).toBe(true)
    expect(existsSync(FIXTURE)).toBe(true)
    expect(existsSync(HARNESS)).toBe(true)

    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(ELECTRON, [HARNESS], {
          cwd: ROOT,
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            MIA_HARNESS_ROOT: ROOT,
            MIA_HARNESS_PYTHON: PYTHON,
            MIA_HARNESS_FIXTURE: FIXTURE
          },
          stdio: ['ignore', 'pipe', 'pipe']
        })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString()
        })
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString()
        })
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          reject(new Error(`Electron harness timed out\n${stderr.slice(-1000)}`))
        }, 30_000)
        child.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        child.on('exit', (code) => {
          clearTimeout(timer)
          resolve({ code, stdout, stderr })
        })
      }
    )
    if (result.code !== 0) {
      throw new Error(`Electron harness failed (code ${result.code}): ${result.stderr.slice(-2000)}`)
    }
    const line = result.stdout
      .split(/\r?\n/)
      .find((entry) => entry.startsWith('__EEG_STREAM_RESULT__'))
    expect(line).toBeTruthy()
    const payload = JSON.parse(line!.slice('__EEG_STREAM_RESULT__'.length)) as {
      electron: string
      node: string
      protocol: string
      origin: string
      ticketInUrl: boolean
      tokenInUrl: boolean
      health: { status: string; service: string; version: string; server_instance_id: string }
      created: {
        session_id: string
        stream_id: string
        request_id: string
        total_chunks: number
        total_samples: number
        source_sha256: string
        channels: string[]
        state: string
      }
      chunks: Array<{
        type: string
        session_id: string
        stream_id: string
        request_id: string
        dataset_id: string
        dataset_version: string
        sequence: number
        first_sample_index: number
        signal_timestamp: string
        received_timestamp: string
        sampling_rate: number
        sample_period_ns: number
        channels: string[]
        sample_count: number
        unit: string
        source_node_id: string
        quality_flags: string[]
        processing_version: string
        samples: number[][]
      }>
      uniqueCount: number
      terminalStatus: Record<string, unknown>
    }

    // Real Electron runtime (not system node) performed the handshake.
    expect(payload.electron).toMatch(/^\d+\./)
    expect(payload.electron).not.toBe(process.versions.node)
    expect(payload.protocol).toBe('mia.v1')
    expect(payload.origin).toBe('mia-electron-main://eeg-stream')
    expect(payload.ticketInUrl).toBe(false)
    expect(payload.tokenInUrl).toBe(false)
    expect(payload.health.service).toBe('mia-eeg-stream')
    expect(payload.health.server_instance_id).toBeTruthy()

    const created = payload.created
    expect(created.state).toBe('READY')
    expect(created.total_chunks).toBe(80)
    expect(created.total_samples).toBe(2560)
    expect(created.channels).toEqual(['Fz', 'Cz', 'Pz', 'Oz'])
    expect(created.source_sha256).toBe(
      '8536b48dcb7c5d2c5131b2e42a175a90f5760458d495f7db00e33306f124ceee'
    )

    expect(payload.chunks).toHaveLength(80)
    expect(payload.uniqueCount).toBe(80)
    for (let seq = 0; seq < 80; seq++) {
      const chunk = payload.chunks[seq]!
      expect(chunk.type).toBe('chunk')
      expect(chunk.sequence).toBe(seq)
      expect(chunk.session_id).toBe(created.session_id)
      expect(chunk.stream_id).toBe(created.stream_id)
      expect(chunk.request_id).toBe(created.request_id)
      expect(chunk.dataset_id).toBe('mia-eeg-fixture')
      expect(chunk.dataset_version).toBe('1.0.0')
      expect(chunk.first_sample_index).toBe(seq * 32)
      expect(chunk.sample_count).toBe(32)
      expect(chunk.channels).toEqual(['Fz', 'Cz', 'Pz', 'Oz'])
      expect(chunk.sampling_rate).toBe(256)
      expect(chunk.sample_period_ns).toBe(3_906_250)
      expect(chunk.unit).toBe('µV')
      expect(chunk.source_node_id).toBe('local-replay')
      expect(chunk.processing_version).toBe('mia-eeg-stream-foundation-1.0.0')
      expect(chunk.signal_timestamp).toBe(expectedSignalTimestamp(seq))
      expect(Number.isNaN(Date.parse(chunk.received_timestamp))).toBe(false)
      expect(chunk.received_timestamp.endsWith('Z')).toBe(true)
      expect(chunk.quality_flags).toEqual(seq === 79 ? ['ok', 'end_of_stream'] : ['ok'])
      expect(chunk.samples).toHaveLength(4)
      for (const row of chunk.samples) {
        expect(row).toHaveLength(32)
        expect(row.every((v) => typeof v === 'number' && Number.isFinite(v))).toBe(true)
      }
    }

    expect(payload.terminalStatus).toMatchObject({
      type: 'status',
      session_id: created.session_id,
      stream_id: created.stream_id,
      state: 'STOPPED',
      reason: 'end_of_file',
      total_chunks: 80,
      total_samples: 2560,
      last_emitted_sequence: 79,
      next_sequence: 80,
      dropped_chunks: 0,
      dropped_samples: 0
    })
    expect(payload.terminalStatus['samples']).toBeUndefined()

    // Verify all four channels' sample matrices against MNE µV values.
    const expectedRaw = execFileSync(
      PYTHON,
      [
        '-c',
        [
          'import json, mne',
          'mne.set_log_level("ERROR")',
          `raw = mne.io.read_raw_edf(${JSON.stringify(FIXTURE)}, preload=True, verbose="ERROR")`,
          'print(json.dumps((raw.get_data() * 1e6).tolist()))'
        ].join('\n')
      ],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }
    )
    const expected = JSON.parse(expectedRaw) as number[][]
    expect(expected).toHaveLength(4)
    expect(expected[0]).toHaveLength(2560)
    for (let seq = 0; seq < 80; seq++) {
      const chunk = payload.chunks[seq]!
      for (let ch = 0; ch < 4; ch++) {
        for (let i = 0; i < 32; i++) {
          const actual = chunk.samples[ch]![i]!
          const target = expected[ch]![seq * 32 + i]!
          expect(Math.abs(actual - target)).toBeLessThan(1e-6)
        }
      }
    }
  }, 60_000)
})


const SCENARIOS = join(ROOT, 'tests', 'helpers', 'eeg-stream-electron-scenarios.mjs')

async function runElectronScenario(
  scenario: string
): Promise<{ code: number | null; stdout: string; stderr: string; payload?: Record<string, unknown> }> {
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(ELECTRON, [SCENARIOS], {
        cwd: ROOT,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          MIA_HARNESS_ROOT: ROOT,
          MIA_HARNESS_PYTHON: PYTHON,
          MIA_HARNESS_FIXTURE: FIXTURE,
          MIA_HARNESS_SCENARIO: scenario
        },
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => (stdout += chunk.toString()))
      child.stderr.on('data', (chunk) => (stderr += chunk.toString()))
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`scenario ${scenario} timed out\n${stderr.slice(-1000)}`))
      }, 40_000)
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        resolve({ code, stdout, stderr })
      })
    }
  )
  const line = result.stdout
    .split(/\r?\n/)
    .find((entry) => entry.startsWith('__EEG_STREAM_SCENARIO__'))
  return {
    ...result,
    ...(line ? { payload: JSON.parse(line.slice('__EEG_STREAM_SCENARIO__'.length)) } : {})
  }
}

async function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

interface RealServer {
  port: number
  token: string
  serverInstanceId: string
  baseUrl: string
  cleanup: () => Promise<boolean>
}

async function startRealStreamServer(): Promise<RealServer> {
  const port = await freeLoopbackPort()
  const token = randomBytes(32).toString('base64url')
  const proc = spawn(
    PYTHON,
    ['-u', '-m', 'backend.streaming.server', '--host', '127.0.0.1', '--port', String(port)],
    {
      cwd: ROOT,
      env: { ...process.env, PYTHONUNBUFFERED: '1', MIA_STREAM_FIXTURE_PATH: FIXTURE },
      stdio: ['pipe', 'pipe', 'pipe']
    }
  )
  proc.stdin.write(`${token}\n`)
  const deadline = Date.now() + 12_000
  let health: { server_instance_id?: string; service?: string } | null = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      if (res.ok) {
        health = (await res.json()) as { server_instance_id?: string; service?: string }
        break
      }
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  if (!health?.server_instance_id || health.service !== 'mia-eeg-stream') {
    proc.kill('SIGKILL')
    throw new Error('real streaming server did not become healthy')
  }
  const cleanup = async (): Promise<boolean> => {
    try {
      proc.stdin.end()
    } catch {
      /* ignore */
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGTERM')
      const waitDeadline = Date.now() + 2000
      while (proc.exitCode === null && proc.signalCode === null && Date.now() < waitDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
      const killDeadline = Date.now() + 1000
      while (proc.exitCode === null && proc.signalCode === null && Date.now() < killDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    }
    return proc.exitCode !== null || proc.signalCode !== null
  }
  return {
    port,
    token,
    serverInstanceId: health.server_instance_id,
    baseUrl: `http://127.0.0.1:${port}`,
    cleanup
  }
}

interface AdaptedSocket extends StreamWebSocketLike {
  real: WebSocket
}

function adaptRealWebSocket(
  real: WebSocket,
  filter?: (frame: Record<string, unknown>) => boolean
): AdaptedSocket {
  const listenerMaps = new Map<string, Map<(event: unknown) => void, EventListener>>()
  const wrapper: AdaptedSocket = {
    real,
    get readyState() {
      return real.readyState
    },
    send(data: string) {
      real.send(data)
    },
    close(code?: number, reason?: string) {
      real.close(code, reason)
    },
    addEventListener(type: string, listener: (event: unknown) => void) {
      let map = listenerMaps.get(type)
      if (!map) {
        map = new Map()
        listenerMaps.set(type, map)
      }
      if (map.has(listener)) return
      const wrapped: EventListener = (event: Event) => {
        if (type === 'message' && filter) {
          const data = String((event as MessageEvent).data)
          try {
            const frame = JSON.parse(data) as Record<string, unknown>
            if (filter(frame)) return
          } catch {
            /* pass through malformed */
          }
          listener({ data })
          return
        }
        listener(event)
      }
      map.set(listener, wrapped)
      real.addEventListener(type, wrapped)
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      const map = listenerMaps.get(type)
      const wrapped = map?.get(listener)
      if (!wrapped) return
      map?.delete(listener)
      real.removeEventListener(type, wrapped)
    }
  }
  return wrapper
}

interface ClientHarness {
  client: StreamClient
  statuses: EegStreamStatus[]
  chunks: EegStreamChunkEvent[]
  logs: Array<{ event: string; meta: Record<string, unknown> }>
  sockets: AdaptedSocket[]
  suppressed: Array<Record<string, unknown>>
  createRequests: () => number
}

function makeRealClient(
  server: RealServer,
  options: {
    onChunk?: (chunk: EegStreamChunkEvent) => void | Promise<void>
    filter?: (frame: Record<string, unknown>) => boolean
    onStatus?: (status: EegStreamStatus) => void
    reconnectDelaysMs?: number[]
    reconnectWindowMs?: number
  } = {}
): ClientHarness {
  const statuses: EegStreamStatus[] = []
  const chunks: EegStreamChunkEvent[] = []
  const logs: Array<{ event: string; meta: Record<string, unknown> }> = []
  const sockets: AdaptedSocket[] = []
  const suppressed: Array<Record<string, unknown>> = []
  let createRequests = 0
  const realFetch = globalThis.fetch.bind(globalThis)
  const fetchImpl: typeof fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input)
    if ((init?.method ?? 'GET').toUpperCase() === 'POST' && url.endsWith('/api/v1/eeg/stream/sessions')) {
      createRequests++
    }
    return realFetch(input, init)
  }) as typeof fetch
  const client = new StreamClient({
    getBaseUrl: () => server.baseUrl,
    getToken: () => server.token,
    getServerInstanceId: () => server.serverInstanceId,
    fetchImpl,
    createWebSocket: (url, ticket) => {
      const real = new WebSocket(url, {
        protocols: [STREAM_SUBPROTOCOL, `mia-ticket.${ticket}`],
        headers: { Origin: STREAM_ORIGIN }
      } as never)
      const adapted = adaptRealWebSocket(real, (frame) => {
        if (options.filter?.(frame)) {
          suppressed.push(frame)
          return true
        }
        return false
      })
      sockets.push(adapted)
      return adapted
    },
    now: () => Date.now(),
    onChunk: (chunk) => {
      chunks.push(chunk)
      return options.onChunk?.(chunk)
    },
    onStatus: (status) => {
      statuses.push(status)
      options.onStatus?.(status)
    },
    log: (event, meta) => logs.push({ event, meta: meta ?? {} }),
    config: {
      statusThrottleMs: 0,
      heartbeatIntervalMs: 0,
      commandTimeoutMs: 5000,
      reconnectWindowMs: options.reconnectWindowMs ?? 5000,
      reconnectDelaysMs: options.reconnectDelaysMs ?? [50]
    }
  })
  return {
    client,
    statuses,
    chunks,
    logs,
    sockets,
    suppressed,
    createRequests: () => createRequests
  }
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`timed out waiting for ${label}`)
}

describe('actual Electron runtime lifecycle and reconnect scenarios', () => {
  it('pause preserves queued chunks and resume continues with no duplicates; stop ends cleanly with no child left', async () => {
    const result = await runElectronScenario('lifecycle')
    if (result.code !== 0) throw new Error(result.stderr.slice(-2000))
    const payload = result.payload!
    expect(payload.scenario).toBe('lifecycle')
    expect(payload.protocol).toBe('mia.v1')
    expect(payload.uniqueChunks).toBe(true)
    expect(payload.sequencesMonotonic).toBe(true)
    expect(Number(payload.totalReceived)).toBeGreaterThan(5)
    expect(Number(payload.totalReceived)).toBeLessThan(80)
    const pauseAck = payload.pauseAck as { state: string; lastEmitted: number; nextSequence: number }
    expect(pauseAck.state).toBe('PAUSED')
    expect(pauseAck.nextSequence).toBeGreaterThanOrEqual(0)
    expect(payload.chunksDuringPauseWait).toBe(0)
    expect(payload.chunksAfterPauseAck).toBe(0)
    expect(payload.resumedStartsAtPauseNext).toBe(true)
    expect(payload.resumeAckState).toBe('RUNNING')
    expect(payload.stopAckState).toBe('STOPPED')
    expect(payload.chunksAfterStopAck).toBe(0)
    expect(payload.chunksAfterTerminal).toBe(0)
    expect(payload.terminalState).toBe('STOPPED')
    expect(payload.terminalReason).toBe('user')
    expect(payload.totalChunks).toBe(80)
    expect(payload.totalSamples).toBe(2560)
  }, 60_000)

  it('reconnect after unexpected disconnect keeps session PAUSED, respects pause intent, and resumes without replay', async () => {
    const result = await runElectronScenario('reconnect')
    if (result.code !== 0) throw new Error(result.stderr.slice(-2000))
    const payload = result.payload!
    expect(payload.scenario).toBe('reconnect')
    expect(payload.protocol).toBe('mia.v1')
    expect(payload.initialState).toBe('PAUSED')
    expect(payload.initialReason).toBe('disconnected')
    expect(payload.autoChunksAfterReconnect).toBe(0)
    expect(payload.pauseAckState).toBe('PAUSED')
    expect(payload.chunksDuringPause).toBe(false)
    expect(payload.noReplay).toBe(true)
    expect(payload.uniqueChunks).toBe(true)
    expect(payload.terminalState).toBe('STOPPED')
    expect(payload.terminalReason).toBe('user')
    expect(payload.totalChunks).toBe(80)
    expect(payload.totalSamples).toBe(2560)
  }, 60_000)
})

describe('main proxy integration with real local FastAPI subprocess', () => {
  it('runs full lifecycle pause/resume/stop with no secret logs and no orphan process', async () => {
    const server = await startRealStreamServer()
    const harness = makeRealClient(server)
    let cleaned = false
    try {
      await harness.client.start()
      await harness.client.setSpeed(4)
      await waitUntil(() => harness.chunks.length >= 4, 5000, 'initial chunks')
      const paused = await harness.client.pause()
      expect(paused.sessionState).toBe('PAUSED')
      expect(paused.userPauseIntent).toBe(true)
      const countAtPause = harness.chunks.length
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(harness.chunks.length).toBe(countAtPause)
      const resumed = await harness.client.resume()
      expect(resumed.sessionState).toBe('RUNNING')
      await waitUntil(() => harness.chunks.length >= countAtPause + 4, 5000, 'resumed chunks')
      const seqs = harness.chunks.map((c) => c.sequence)
      expect(new Set(seqs).size).toBe(seqs.length)
      expect(seqs.every((seq, i) => i === 0 || seq === seqs[i - 1]! + 1)).toBe(true)
      const stopped = await harness.client.stop()
      expect(stopped.connectionState).toBe('stopped')
      expect(stopped.sessionState).toBe('STOPPED')
      expect(stopped.reason).toBe('user')
      const countAtStop = harness.chunks.length
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(harness.chunks.length).toBe(countAtStop)
      const serializedLogs = JSON.stringify(harness.logs)
      const serializedStatuses = JSON.stringify(harness.statuses)
      expect(serializedLogs).not.toContain(server.token)
      expect(serializedStatuses).not.toContain(server.token)
      expect(serializedLogs).not.toContain('Authorization')
      expect(serializedLogs).not.toContain(STREAM_ORIGIN)
      expect(serializedLogs).not.toContain('"samples"')
      expect(serializedStatuses).not.toContain('127.0.0.1')
    } finally {
      harness.client.dispose()
      cleaned = await server.cleanup()
    }
    expect(cleaned).toBe(true)
  }, 45_000)

  it('slow renderer triggers bounded proxy queue drop-oldest and clears pending queue on terminal status', async () => {
    const server = await startRealStreamServer()
    const gate: { release: (() => void) | null } = { release: null }
    const harness = makeRealClient(server, {
      onChunk: () =>
        new Promise<void>((resolve) => {
          gate.release = resolve
        })
    })
    let cleaned = false
    try {
      await harness.client.start()
      await harness.client.setSpeed(8)
      await waitUntil(
        () => harness.client.getStatus().connectionState === 'stopped',
        8000,
        'terminal status with slow renderer'
      )
      const status = harness.client.getStatus()
      expect(status.reason).toBe('end_of_file')
      expect(status.proxyDroppedChunks).toBeGreaterThan(0)
      expect(status.proxyDroppedSamples).toBe(status.proxyDroppedChunks * 32)
      expect(status.incomplete).toBe(true)
      expect(status.missingTailChunks).toBeGreaterThan(0)
      expect(status.missedChunks).toBeGreaterThan(0)
      expect(harness.logs.filter((l) => l.event === 'proxy_dropped').length).toBe(
        status.proxyDroppedChunks
      )
      // Release the slow renderer after termination: no late chunk may apply.
      gate.release?.()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(harness.client.getStatus().incomplete).toBe(true)
    } finally {
      gate.release?.()
      harness.client.dispose()
      cleaned = await server.cleanup()
    }
    expect(cleaned).toBe(true)
  }, 45_000)

  it('reconciles a lost last chunk and lost terminal status through reconnect summary with no replay', async () => {
    const server = await startRealStreamServer()
    const harness = makeRealClient(server, {
      filter: (frame) => {
        if (frame.type === 'chunk' && frame.sequence === 79) return true
        if (frame.type === 'status' && frame.state === 'STOPPED') return true
        return false
      }
    })
    let cleaned = false
    try {
      await harness.client.start()
      await harness.client.setSpeed(8)
      await waitUntil(
        () => harness.client.getStatus().connectionState === 'stopped',
        8000,
        'summary reconciliation after lost terminal status'
      )
      const status = harness.client.getStatus()
      expect(status.sessionState).toBe('STOPPED')
      expect(status.reason).toBe('end_of_file')
      expect(status.receivedChunks).toBe(79)
      expect(status.missingTailChunks).toBe(1)
      expect(status.incomplete).toBe(true)
      expect(status.missedChunks).toBe(1)
      expect(harness.chunks.map((c) => c.sequence)).toEqual(
        Array.from({ length: 79 }, (_, i) => i)
      )
      expect(harness.suppressed.some((f) => f.type === 'chunk' && f.sequence === 79)).toBe(true)
      expect(harness.suppressed.some((f) => f.type === 'status' && f.state === 'STOPPED')).toBe(
        true
      )
      expect(harness.sockets).toHaveLength(1) // summary was terminal; no new WS / replay
      expect(harness.createRequests()).toBe(1) // never auto-creates a new session
      expect(harness.logs.some((l) => l.event === 'reconnect_summary_terminal')).toBe(true)
      expect(JSON.stringify(harness.logs)).not.toContain(server.token)
    } finally {
      harness.client.dispose()
      cleaned = await server.cleanup()
    }
    expect(cleaned).toBe(true)
  }, 45_000)

  it('pause during reconnect race records intent and keeps reconnected session PAUSED without auto-resume', async () => {
    const server = await startRealStreamServer()
    let pausePromise: Promise<EegStreamStatus> | null = null
    let triggered = false
    let harnessRef: ClientHarness | null = null
    const harness = makeRealClient(server, {
      reconnectDelaysMs: [150],
      reconnectWindowMs: 5000,
      onStatus: (status) => {
        if (status.connectionState === 'reconnecting' && !triggered) {
          triggered = true
          pausePromise = harnessRef!.client.pause()
        }
      }
    })
    harnessRef = harness
    let cleaned = false
    try {
      await harness.client.start()
      await harness.client.setSpeed(4)
      await waitUntil(() => harness.chunks.length >= 2, 5000, 'first chunks before drop')
      const first = harness.sockets[0]!
      first.real.close()
      await waitUntil(
        () => pausePromise !== null,
        3000,
        'pause invoked while reconnecting'
      )
      const pauseStatus = await pausePromise!
      expect(pauseStatus.userPauseIntent).toBe(true)
      expect(pauseStatus.pausePending).toBe(true)
      expect(pauseStatus.connectionState).toBe('reconnecting')
      await waitUntil(
        () => {
          const s = harness.client.getStatus()
          return s.connectionState === 'connected' && s.sessionState === 'PAUSED' && !s.pausePending
        },
        5000,
        'reconnected authoritative PAUSED'
      )
      const afterReconnect = harness.client.getStatus()
      expect(afterReconnect.userPauseIntent).toBe(true)
      expect(harness.sockets.length).toBe(2)
      const countAtReconnect = harness.chunks.length
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(harness.chunks.length).toBe(countAtReconnect)
      // No auto resume: only an explicit resume continues from the next sequence.
      await harness.client.resume()
      await waitUntil(() => harness.chunks.length >= countAtReconnect + 2, 5000, 'manual resume chunks')
      const seqs = harness.chunks.map((c) => c.sequence)
      expect(new Set(seqs).size).toBe(seqs.length)
      const stopped = await harness.client.stop()
      expect(stopped.connectionState).toBe('stopped')
    } finally {
      harness.client.dispose()
      cleaned = await server.cleanup()
    }
    expect(cleaned).toBe(true)
  }, 45_000)
})

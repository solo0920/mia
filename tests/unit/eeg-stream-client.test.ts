import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  StreamClient,
  StreamClientError,
  type StreamWebSocketLike
} from '../../src/main/streaming/client'
import {
  STREAM_ORIGIN,
  STREAM_SUBPROTOCOL,
  STREAM_TICKET_PREFIX
} from '../../src/shared/streaming'
import type { EegStreamChunkEvent, EegStreamStatus } from '../../src/shared/types'

const TOKEN = 'T'.repeat(43)
const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const STREAM_ID = '22222222-2222-4222-8222-222222222222'
const REQUEST_ID = '33333333-3333-4333-8333-333333333333'
const SERVER_INSTANCE_ID = 'instance-1'
const BASE_MS = Date.parse('2026-12-21T04:00:00.000Z')
const SAMPLE_SECRET_VALUE = 987654.321

interface HttpRequestRecord {
  method: string
  path: string
  headers: Record<string, string>
  body: unknown
}
type RouteResult = { status?: number; body: unknown }
type RouteHandler = (req: HttpRequestRecord) => RouteResult | Promise<RouteResult>

class FakeHttp {
  readonly requests: HttpRequestRecord[] = []
  private readonly routes = new Map<string, RouteHandler>()
  readonly fetchImpl: typeof fetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input))
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers: Record<string, string> = {}
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>
    for (const [k, v] of Object.entries(rawHeaders)) headers[k.toLowerCase()] = String(v)
    let body: unknown
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body)
      } catch {
        body = init.body
      }
    }
    const record: HttpRequestRecord = {
      method,
      path: url.pathname + url.search,
      headers,
      body
    }
    this.requests.push(record)
    const handler = this.routes.get(`${method} ${url.pathname}`)
    if (!handler) {
      return this.response(404, { code: 'NOT_FOUND', message: 'not found' })
    }
    const result = await handler(record)
    return this.response(result.status ?? 200, result.body)
  }) as unknown as typeof fetch

  private response(status: number, body: unknown): Response {
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body)
    } as unknown as Response
  }

  route(method: string, path: string, handler: RouteHandler | RouteResult): void {
    this.routes.set(
      `${method} ${path}`,
      typeof handler === 'function' ? (handler as RouteHandler) : () => handler
    )
  }

  calls(method: string, path: string): HttpRequestRecord[] {
    return this.requests.filter((r) => r.method === method && r.path === path)
  }
}

interface ManualTimers {
  setTimeout: (fn: () => void, ms: number) => number
  clearTimeout: (handle: unknown) => void
  advance: (ms: number) => void
  pending: () => number
}

function makeTimers(getNow: () => number, setNow: (v: number) => void): ManualTimers {
  let nextId = 1
  const entries = new Map<number, { at: number; fn: () => void }>()
  return {
    setTimeout: (fn, ms) => {
      const id = nextId++
      entries.set(id, { at: getNow() + Math.max(0, ms), fn })
      return id
    },
    clearTimeout: (handle) => {
      entries.delete(handle as number)
    },
    advance: (ms) => {
      setNow(getNow() + ms)
      const due = [...entries.entries()]
        .filter(([, entry]) => entry.at <= getNow())
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])
      for (const [id, entry] of due) {
        if (!entries.has(id)) continue
        entries.delete(id)
        entry.fn()
      }
    },
    pending: () => entries.size
  }
}

function createFrameFactory(overrides: { sequence?: number; sample?: number } = {}) {
  return function chunkFrame(sequence: number, extra: Partial<EegStreamChunkEvent> = {}): EegStreamChunkEvent {
    const first = sequence * 32
    const sample = overrides.sample ?? SAMPLE_SECRET_VALUE
    return {
      type: 'chunk',
      session_id: SESSION_ID,
      stream_id: STREAM_ID,
      request_id: REQUEST_ID,
      dataset_id: 'mia-eeg-fixture',
      dataset_version: '1.0.0',
      sequence,
      first_sample_index: first,
      signal_timestamp: new Date(Date.UTC(2026, 0, 15, 8, 30, 0) + (first * 1000) / 256)
        .toISOString()
        .replace(/\.(\d{3})Z$/, '.$1000Z'),
      received_timestamp: new Date(BASE_MS - 50).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z'),
      sampling_rate: 256,
      sample_period_ns: 3906250,
      channels: ['Fz', 'Cz', 'Pz', 'Oz'],
      sample_count: 32,
      unit: 'µV',
      source_node_id: 'local-replay',
      quality_flags: sequence === 79 ? ['ok', 'end_of_stream'] : ['ok'],
      processing_version: 'mia-eeg-stream-foundation-1.0.0',
      samples: Array.from({ length: 4 }, (_, ch) =>
        Array.from({ length: 32 }, (_, i) => (sequence === 0 && ch === 0 && i === 0 ? sample : ch + i / 100))
      ),
      ...extra
    }
  }
}

function statusFrame(
  overrides: Partial<Record<string, unknown>> = {}
): Record<string, unknown> {
  return {
    type: 'status',
    session_id: SESSION_ID,
    stream_id: STREAM_ID,
    request_id: REQUEST_ID,
    server_instance_id: SERVER_INSTANCE_ID,
    state: 'RUNNING',
    reason: null,
    speed: 1,
    total_chunks: 80,
    total_samples: 2560,
    last_emitted_sequence: null,
    next_sequence: 0,
    dropped_chunks: 0,
    dropped_samples: 0,
    last_dropped_first_sequence: null,
    last_dropped_last_sequence: null,
    buffered_chunks: 0,
    in_flight_sequence: null,
    connected: true,
    error_code: null,
    error_message: null,
    ...overrides
  }
}

function ackFrame(
  command: Record<string, unknown>,
  overrides: Partial<Record<string, unknown>> = {}
): Record<string, unknown> {
  const action = String(command.action)
  const state =
    action === 'pause'
      ? 'PAUSED'
      : action === 'stop'
        ? 'STOPPED'
        : action === 'resume' || action === 'start' || action === 'set_speed'
          ? 'RUNNING'
          : 'PAUSED'
  return {
    type: 'ack',
    command_id: String(command.command_id),
    action,
    accepted: true,
    state,
    reason: action === 'pause' ? 'user' : action === 'stop' ? 'user' : null,
    speed: typeof command.speed === 'number' ? command.speed : 1,
    last_emitted_sequence: null,
    next_sequence: 0,
    total_chunks: 80,
    total_samples: 2560,
    dropped_chunks: 0,
    dropped_samples: 0,
    ...overrides
  }
}

class FakeWebSocketBase implements StreamWebSocketLike {
  readyState = 0
  protocol = STREAM_SUBPROTOCOL
  readonly sent: Array<Record<string, unknown>> = []
  readonly listeners = new Map<string, Set<(event: unknown) => void>>()
  closed = false
  constructor(
    readonly url: string,
    readonly init: { protocols: string[]; headers: Record<string, string> },
    private readonly sendHandler: (ws: FakeWebSocketBase, frame: Record<string, unknown>) => void
  ) {}
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }
  send(data: string): void {
    const frame = JSON.parse(data) as Record<string, unknown>
    this.sent.push(frame)
    this.sendHandler(this, frame)
  }
  close(code?: number, reason?: string): void {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.emit('close', { code: code ?? 1000, reason: reason ?? '' })
  }
  open(): void {
    if (this.readyState !== 0) return
    this.readyState = 1
    this.emit('open', {})
  }
  emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
  }
  message(frame: unknown): void {
    this.emit('message', { data: typeof frame === 'string' ? frame : JSON.stringify(frame) })
  }
  drop(code = 1006): void {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.emit('close', { code, reason: '' })
  }
}

function defaultAutoSend(ws: FakeWebSocketBase, frame: Record<string, unknown>): void {
  if (frame.type === 'heartbeat') {
    queueMicrotask(() =>
      ws.message({
        type: 'heartbeat_ack',
        session_id: SESSION_ID,
        server_instance_id: SERVER_INSTANCE_ID
      })
    )
    return
  }
  if (frame.type === 'command') {
    queueMicrotask(() => ws.message(ackFrame(frame)))
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

interface HarnessOptions {
  autoOpen?: boolean
  slowChunks?: boolean
  totalChunks?: number
  totalSamples?: number
  config?: Partial<import('../../src/main/streaming/client').StreamClientConfig>
  sendHandler?: (ws: FakeWebSocketBase, frame: Record<string, unknown>) => void
}

function makeHarness(options: HarnessOptions = {}) {
  const http = new FakeHttp()
  let now = BASE_MS
  const timers = makeTimers(
    () => now,
    (value) => {
      now = value
    }
  )
  const statuses: EegStreamStatus[] = []
  const delivered: EegStreamChunkEvent[] = []
  const logs: Array<{ event: string; meta: Record<string, unknown> }> = []
  const wsInstances: FakeWebSocketBase[] = []
  const sendHandler = options.sendHandler ?? defaultAutoSend
  const autoOpen = options.autoOpen ?? true
  let ticketSeq = 0
  let idSeq = 0
  let createCalls = 0
  let currentSummary = statusFrame({ state: 'PAUSED', reason: 'disconnected' })
  let createTotalChunks = options.totalChunks ?? 80
  let createTotalSamples = options.totalSamples ?? 2560

  class FakeWebSocket extends FakeWebSocketBase {
    constructor(url: string, init: { protocols: string[]; headers: Record<string, string> }) {
      super(url, init, sendHandler)
      wsInstances.push(this)
      if (autoOpen) {
        setTimeout(() => this.open(), 0)
      }
    }
  }

  http.route('POST', '/api/v1/eeg/stream/sessions', (req) => {
    createCalls++
    const body = req.body as { request_id?: string }
    return {
      status: 201,
      body: {
        session_id: SESSION_ID,
        stream_id: STREAM_ID,
        server_instance_id: SERVER_INSTANCE_ID,
        request_id: body.request_id,
        dataset_id: 'mia-eeg-fixture',
        dataset_version: '1.0.0',
        source_kind: 'fixture',
        destination: 'local',
        state: 'READY',
        reason: null,
        total_chunks: createTotalChunks,
        total_samples: createTotalSamples,
        source_sha256:
          '8536b48dcb7c5d2c5131b2e42a175a90f5760458d495f7db00e33306f124ceee',
        channels: ['Fz', 'Cz', 'Pz', 'Oz'],
        sampling_rate: 256,
        unit: 'µV'
      }
    }
  })
  http.route('POST', `/api/v1/eeg/stream/sessions/${SESSION_ID}/ticket`, () => {
    ticketSeq++
    return {
      status: 200,
      body: {
        ticket: `ticket-value-${ticketSeq}`,
        session_id: SESSION_ID,
        server_instance_id: SERVER_INSTANCE_ID,
        expires_in_ms: 15000
      }
    }
  })
  http.route('GET', `/api/v1/eeg/stream/sessions/${SESSION_ID}`, () => ({
    status: 200,
    body: currentSummary
  }))
  http.route('DELETE', `/api/v1/eeg/stream/sessions/${SESSION_ID}`, () => ({
    status: 200,
    body: statusFrame({ state: 'STOPPED', reason: 'user' })
  }))

  let gates: Array<() => void> = []
  let slow = options.slowChunks ?? false
  const client = new StreamClient({
    getBaseUrl: () => 'http://127.0.0.1:45678',
    getToken: () => TOKEN,
    getServerInstanceId: () => SERVER_INSTANCE_ID,
    fetchImpl: http.fetchImpl,
    WebSocketImpl: FakeWebSocket as never,
    randomUUID: () => `cmd-${++idSeq}-${Math.random().toString(16).slice(2)}`,
    now: () => now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    onChunk: (chunk) => {
      delivered.push(chunk)
      if (slow) {
        return new Promise<void>((resolve) => gates.push(resolve))
      }
      return undefined
    },
    onStatus: (status) => statuses.push(status),
    log: (event, meta) => logs.push({ event, meta: meta ?? {} }),
    config: {
      statusThrottleMs: 0,
      reconnectDelaysMs: [250],
      reconnectWindowMs: 30_000,
      commandTimeoutMs: 5000,
      heartbeatIntervalMs: 0,
      heartbeatTimeoutMs: 15000,
      proxyQueueCapacity: 32,
      ...(options.config ?? {})
    }
  })
  const latestStatus = (): EegStreamStatus => client.getStatus()
  return {
    client,
    http,
    timers,
    statuses,
    delivered,
    logs,
    wsInstances,
    latestStatus,
    createCalls: () => createCalls,
    setSummary: (summary: Record<string, unknown>) => {
      currentSummary = summary
    },
    setTotal: (chunks: number, samples: number) => {
      createTotalChunks = chunks
      createTotalSamples = samples
    },
    setSlow: (value: boolean) => {
      slow = value
    },
    releaseDeliveries: async () => {
      for (let guard = 0; guard < 200; guard++) {
        if (gates.length === 0) {
          await flush()
          if (gates.length === 0) return
        }
        const next = gates.splice(0)
        for (const resolve of next) resolve()
        await flush()
      }
      throw new Error('delivery gates did not drain')
    },
    advanceTime: (ms: number) => {
      now += ms
      timers.advance(0)
    },
    advanceTimer: (ms: number) => timers.advance(ms),
    realTick: () => new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const chunkFactory = createFrameFactory()

async function startRunning(harness: ReturnType<typeof makeHarness>) {
  await harness.client.start()
  const ws = harness.wsInstances[harness.wsInstances.length - 1]!
  expect(harness.latestStatus().connectionState).toBe('connected')
  expect(harness.latestStatus().sessionState).toBe('RUNNING')
  return ws
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('StreamClient handshake, security boundary and frame validation', () => {
  it('uses fixed Origin/protocols init, ticket only in subprotocol, Bearer HTTP and leaks no secrets', async () => {
    const harness = makeHarness()
    const ws = await startRunning(harness)
    expect(ws.url).toBe(`ws://127.0.0.1:45678/api/v1/eeg/stream/sessions/${SESSION_ID}/ws`)
    expect(ws.url).not.toContain(TOKEN)
    expect(ws.url).not.toContain('ticket')
    expect(ws.url).not.toContain('?')
    expect(ws.init).toEqual({
      protocols: [STREAM_SUBPROTOCOL, `${STREAM_TICKET_PREFIX}ticket-value-1`],
      headers: { Origin: STREAM_ORIGIN }
    })
    const createReq = harness.http.calls('POST', '/api/v1/eeg/stream/sessions')[0]!
    expect(createReq.headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(createReq.body).toEqual({
      request_id: expect.any(String),
      source_kind: 'fixture',
      dataset_id: 'mia-eeg-fixture',
      dataset_version: '1.0.0',
      destination: 'local'
    })
    const ticketReq = harness.http.calls(
      'POST',
      `/api/v1/eeg/stream/sessions/${SESSION_ID}/ticket`
    )[0]!
    expect(ticketReq.headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(ws.sent[0]).toMatchObject({
      type: 'command',
      action: 'start',
      session_id: SESSION_ID
    })

    ws.message(chunkFactory(0))
    await flush()
    expect(harness.delivered).toHaveLength(1)
    expect(harness.delivered[0]!.sequence).toBe(0)
    expect(harness.delivered[0]!.channels).toEqual(['Fz', 'Cz', 'Pz', 'Oz'])
    expect(harness.delivered[0]!.samples[0]![0]).toBe(SAMPLE_SECRET_VALUE)

    const serializedStatuses = JSON.stringify(harness.statuses)
    expect(serializedStatuses).not.toContain(TOKEN)
    expect(serializedStatuses).not.toContain('ticket-value')
    expect(serializedStatuses).not.toContain('Authorization')
    expect(serializedStatuses).not.toContain(STREAM_ORIGIN)
    expect(serializedStatuses).not.toContain('127.0.0.1')
    expect(serializedStatuses).not.toContain('samples')
    const serializedChunks = JSON.stringify(harness.delivered)
    expect(serializedChunks).not.toContain(TOKEN)
    expect(serializedChunks).not.toContain('ticket-value')
    expect(serializedChunks).not.toContain('Authorization')
    // Logs contain structured metadata only: no secrets, headers or raw samples.
    const serializedLogs = JSON.stringify(harness.logs)
    expect(serializedLogs).not.toContain(TOKEN)
    expect(serializedLogs).not.toContain('ticket-value')
    expect(serializedLogs).not.toContain('Authorization')
    expect(serializedLogs).not.toContain(STREAM_ORIGIN)
    expect(serializedLogs).not.toContain(String(SAMPLE_SECRET_VALUE))
    expect(serializedLogs).not.toContain('"samples"')
    expect(harness.logs.some((l) => l.event === 'session_created')).toBe(true)
  })

  it('fails closed when the Electron runtime WebSocket is unavailable without creating a session', async () => {
    vi.stubGlobal('WebSocket', undefined)
    const harness = makeHarness()
    // Remove injected ctor to model missing runtime built-in.
    ;(harness.client as unknown as { options: Record<string, unknown> }).options.WebSocketImpl = undefined
    await expect(harness.client.start()).rejects.toMatchObject({ code: 'STREAM_WS_UNSUPPORTED' })
    expect(harness.http.calls('POST', '/api/v1/eeg/stream/sessions')).toHaveLength(0)
    expect(harness.wsInstances).toHaveLength(0)
    expect(harness.latestStatus().connectionState).toBe('unavailable')
  })

  it('fails closed and cleans up the session when WebSocket constructor cannot use Origin/protocol init', async () => {
    class BrokenSocket {
      constructor() {
        throw new Error('init options unsupported')
      }
    }
    const harness = makeHarness()
    ;(harness.client as unknown as { options: Record<string, unknown> }).options.WebSocketImpl =
      BrokenSocket
    await expect(harness.client.start()).rejects.toMatchObject({ code: 'STREAM_WS_UNSUPPORTED' })
    await flush()
    expect(harness.wsInstances).toHaveLength(0)
    expect(harness.http.calls('DELETE', `/api/v1/eeg/stream/sessions/${SESSION_ID}`)).toHaveLength(1)
    expect(harness.latestStatus().connectionState).toBe('failed')
    expect(harness.latestStatus().sessionState).toBe('FAILED')
  })

  it('validates frames strictly, filters duplicates/out-of-range, records gaps, latency and server drops', async () => {
    const harness = makeHarness()
    const ws = await startRunning(harness)
    const invalidFrames: unknown[] = [
      null,
      { ...chunkFactory(0), type: 'wrong' },
      { ...chunkFactory(0), extra_field: true },
      { ...chunkFactory(0), session_id: 'other-session' },
      { ...chunkFactory(0), samples: [[1, 2]] },
      { ...chunkFactory(0), samples: Array.from({ length: 4 }, () => [Number.NaN]) }
    ]
    for (const frame of invalidFrames) ws.message(frame)
    ws.message('{not json')
    ws.message({ type: 'unknown' })
    await flush()
    expect(harness.delivered).toHaveLength(0)
    expect(harness.latestStatus().receivedChunks).toBe(0)
    expect(
      harness.logs.filter((l) => l.event === 'frame_rejected').length
    ).toBeGreaterThanOrEqual(invalidFrames.length)

    // Valid chunk 0 with latency 50ms.
    ws.message(chunkFactory(0))
    await flush()
    expect(harness.delivered.map((c) => c.sequence)).toEqual([0])
    expect(harness.latestStatus().lastLatencyMs).toBe(50)
    expect(harness.latestStatus().receivedChunks).toBe(1)
    expect(harness.latestStatus().receivedSamples).toBe(32)

    // Duplicate sequence ignored and counted.
    ws.message(chunkFactory(0))
    await flush()
    expect(harness.delivered.map((c) => c.sequence)).toEqual([0])
    expect(harness.latestStatus().duplicateChunks).toBe(1)

    // Sequence jump to 3 records internal gap 1,2 as missed.
    ws.message(chunkFactory(3))
    await flush()
    expect(harness.delivered.map((c) => c.sequence)).toEqual([0, 3])
    expect(harness.latestStatus().missedChunks).toBe(2)
    expect(harness.latestStatus().lastSequence).toBe(3)

    // Sequence outside 0..totalChunks-1 is rejected.
    ws.message(chunkFactory(80))
    ws.message(chunkFactory(999))
    await flush()
    expect(harness.delivered.map((c) => c.sequence)).toEqual([0, 3])
    expect(harness.latestStatus().lastSequence).toBe(3)

    // Status merges server drop stats, speed and totals.
    ws.message(
      statusFrame({
        state: 'RUNNING',
        speed: 2,
        dropped_chunks: 5,
        dropped_samples: 160,
        next_sequence: 4,
        total_chunks: 80,
        total_samples: 2560
      })
    )
    await flush()
    expect(harness.latestStatus().droppedChunks).toBe(5)
    expect(harness.latestStatus().droppedSamples).toBe(160)
    expect(harness.latestStatus().speed).toBe(2)

    // Negative latency is clamped to zero and logged.
    const futureTs = new Date(BASE_MS + 500).toISOString()
    ws.message(
      chunkFactory(4, {
        received_timestamp: futureTs,
        first_sample_index: 128
      })
    )
    await flush()
    expect(harness.latestStatus().lastLatencyMs).toBe(0)
    expect(harness.logs.some((l) => l.event === 'latency_anomaly')).toBe(true)
  })

  it('drops oldest pending chunks with a bounded proxy queue when renderer delivery is slow', async () => {
    const harness = makeHarness({ slowChunks: true, totalChunks: 40, totalSamples: 1280 })
    await harness.client.start()
    const ws = harness.wsInstances[0]!
    // Feed 40 contiguous chunks; chunk 0 is in-flight in delivery, queue holds
    // at most 32, so 7 oldest queued chunks (1..7) must be dropped.
    for (let seq = 0; seq < 40; seq++) {
      ws.message(chunkFactory(seq))
    }
    await flush()
    const mid = harness.latestStatus()
    expect(mid.proxyDroppedChunks).toBe(7)
    expect(mid.proxyDroppedSamples).toBe(7 * 32)
    expect(mid.missedChunks).toBe(7)
    expect(mid.receivedChunks).toBe(0)
    expect(harness.logs.filter((l) => l.event === 'proxy_dropped')).toHaveLength(7)

    await harness.releaseDeliveries()
    const final = harness.latestStatus()
    expect(final.proxyDroppedChunks).toBe(7)
    expect(harness.delivered.map((c) => c.sequence)).toEqual([0, ...Array.from({ length: 32 }, (_, i) => i + 8)])
    expect(final.receivedChunks).toBe(33)
    expect(final.receivedSamples).toBe(33 * 32)
    expect(final.missedChunks).toBe(7)
  })
})

describe('StreamClient termination reconciliation and reconnect', () => {
  it('reconciles missing tail when last chunk is lost in-flight and terminal status is recovered from summary', async () => {
    const harness = makeHarness()
    const ws = await startRunning(harness)
    for (let seq = 0; seq <= 78; seq++) ws.message(chunkFactory(seq))
    await flush()
    expect(harness.latestStatus().receivedChunks).toBe(79)
    ws.drop(1006) // seq 79 was in-flight and never received
    await flush()
    expect(harness.latestStatus().connectionState).toBe('reconnecting')
    expect(harness.latestStatus().sessionState).toBe('PAUSED')
    expect(harness.latestStatus().reason).toBe('disconnected')
    harness.setSummary(
      statusFrame({ state: 'STOPPED', reason: 'end_of_file', last_emitted_sequence: 79 })
    )
    harness.advanceTimer(250)
    await flush()
    await harness.realTick()
    await flush()
    const final = harness.latestStatus()
    expect(final.connectionState).toBe('stopped')
    expect(final.sessionState).toBe('STOPPED')
    expect(final.reason).toBe('end_of_file')
    expect(final.missingTailChunks).toBe(1)
    expect(final.incomplete).toBe(true)
    expect(final.missedChunks).toBe(1)
    expect(final.receivedChunks).toBe(79)
    expect(harness.wsInstances).toHaveLength(1) // no replay/ws reconnect
    expect(harness.createCalls()).toBe(1) // never auto-creates a session
    expect(harness.delivered.map((c) => c.sequence)).not.toContain(79)
  })

  it('reconciles multiple missing tail chunks from a terminal status without double counting', async () => {
    const harness = makeHarness()
    const ws = await startRunning(harness)
    for (let seq = 0; seq <= 75; seq++) ws.message(chunkFactory(seq))
    await flush()
    ws.message(statusFrame({ state: 'STOPPED', reason: 'end_of_file', last_emitted_sequence: 79 }))
    await flush()
    const final = harness.latestStatus()
    expect(final.connectionState).toBe('stopped')
    expect(final.missingTailChunks).toBe(4)
    expect(final.incomplete).toBe(true)
    expect(final.missedChunks).toBe(4)
    expect(final.receivedChunks).toBe(76)
  })

  it('does not falsely report incomplete when all 80 chunks arrive and terminal status is complete', async () => {
    const harness = makeHarness()
    const ws = await startRunning(harness)
    for (let seq = 0; seq < 80; seq++) ws.message(chunkFactory(seq))
    await flush()
    ws.message(statusFrame({ state: 'STOPPED', reason: 'end_of_file', last_emitted_sequence: 79 }))
    await flush()
    const final = harness.latestStatus()
    expect(final.missingTailChunks).toBe(0)
    expect(final.incomplete).toBe(false)
    expect(final.missedChunks).toBe(0)
    expect(final.receivedChunks).toBe(80)
    expect(final.receivedSamples).toBe(2560)
  })

  it('completes tail reconciliation from summary when terminal status is lost but all 80 chunks arrived', async () => {
    const harness = makeHarness()
    const ws = await startRunning(harness)
    for (let seq = 0; seq < 80; seq++) ws.message(chunkFactory(seq))
    await flush()
    ws.drop(1006)
    await flush()
    harness.setSummary(
      statusFrame({
        state: 'STOPPED',
        reason: 'end_of_file',
        last_emitted_sequence: 79,
        next_sequence: 80
      })
    )
    harness.advanceTimer(250)
    await flush()
    await harness.realTick()
    await flush()
    const final = harness.latestStatus()
    expect(final.connectionState).toBe('stopped')
    expect(final.missingTailChunks).toBe(0)
    expect(final.incomplete).toBe(false)
    expect(final.missedChunks).toBe(0)
    expect(final.receivedChunks).toBe(80)
    expect(final.missedChunks).toBe(0) // reconciliation did not add duplicates
    expect(harness.wsInstances).toHaveLength(1)
    expect(harness.createCalls()).toBe(1)
  })

  it('reconnects with a new ticket and explicitly auto-resumes when running before disconnect', async () => {
    const harness = makeHarness()
    const ws0 = await startRunning(harness)
    harness.setSummary(statusFrame({ state: 'PAUSED', reason: 'disconnected' }))
    ws0.drop(1006)
    await flush()
    expect(harness.latestStatus().connectionState).toBe('reconnecting')
    harness.advanceTimer(250)
    await flush()
    await harness.realTick()
    await flush()
    await harness.realTick()
    await flush()
    expect(harness.wsInstances).toHaveLength(2)
    const ws1 = harness.wsInstances[1]!
    expect(ws1.init.protocols).toEqual([
      STREAM_SUBPROTOCOL,
      `${STREAM_TICKET_PREFIX}ticket-value-2`
    ])
    const actions = ws1.sent.filter((f) => f.type === 'command').map((f) => f.action)
    expect(actions).toContain('resume')
    const final = harness.latestStatus()
    expect(final.connectionState).toBe('connected')
    expect(final.sessionState).toBe('RUNNING')
    expect(final.reconnectAttempt).toBe(0)
    expect(harness.http.calls('POST', '/api/v1/eeg/stream/sessions')).toHaveLength(1)
  })

  it('pause during reconnect records intent immediately and prevents auto-resume until explicit resume', async () => {
    const harness = makeHarness()
    const ws0 = await startRunning(harness)
    harness.setSummary(statusFrame({ state: 'PAUSED', reason: 'disconnected' }))
    ws0.drop(1006)
    await flush()
    expect(harness.latestStatus().connectionState).toBe('reconnecting')
    // Pause while no WebSocket is open: returns pending intent immediately.
    const pauseStatus = await harness.client.pause()
    expect(pauseStatus.userPauseIntent).toBe(true)
    expect(pauseStatus.pausePending).toBe(true)
    expect(pauseStatus.connectionState).toBe('reconnecting')
    expect(pauseStatus.sessionState).not.toBe('RUNNING')

    harness.advanceTimer(250)
    await flush()
    await harness.realTick()
    await flush()
    await harness.realTick()
    await flush()
    expect(harness.wsInstances).toHaveLength(2)
    const ws1 = harness.wsInstances[1]!
    const actions = ws1.sent.filter((f) => f.type === 'command').map((f) => f.action)
    expect(actions).not.toContain('resume')
    expect(actions).toContain('pause')
    const afterReconnect = harness.latestStatus()
    expect(afterReconnect.connectionState).toBe('connected')
    expect(afterReconnect.sessionState).toBe('PAUSED')
    expect(afterReconnect.userPauseIntent).toBe(true)
    expect(afterReconnect.pausePending).toBe(false)

    // Explicit resume clears intent and resumes on same connection.
    const resumed = await harness.client.resume()
    expect(resumed.sessionState).toBe('RUNNING')
    expect(resumed.userPauseIntent).toBe(false)
    expect(ws1.sent.filter((f) => f.type === 'command').map((f) => f.action)).toContain('resume')
  })

  it('does not auto-resume after reconnect when user had already paused before disconnect', async () => {
    const harness = makeHarness()
    const ws0 = await startRunning(harness)
    const paused = await harness.client.pause()
    expect(paused.sessionState).toBe('PAUSED')
    harness.setSummary(statusFrame({ state: 'PAUSED', reason: 'user' }))
    ws0.drop(1006)
    await flush()
    harness.advanceTimer(250)
    await flush()
    await harness.realTick()
    await flush()
    await harness.realTick()
    await flush()
    const ws1 = harness.wsInstances[1]!
    const actions = ws1.sent.filter((f) => f.type === 'command').map((f) => f.action)
    expect(actions).not.toContain('resume')
    const status = harness.latestStatus()
    expect(status.sessionState).toBe('PAUSED')
    expect(status.userPauseIntent).toBe(true)
    await harness.releaseDeliveries()
  })

  it('marks session stale on server_instance_id change, 404 summary, or reconnect timeout without auto replay', async () => {
    // server_instance_id change
    const h1 = makeHarness()
    const ws1 = await startRunning(h1)
    ws1.drop(1006)
    await flush()
    h1.setSummary(statusFrame({ state: 'PAUSED', server_instance_id: 'instance-2' }))
    h1.advanceTimer(250)
    await flush()
    await h1.realTick()
    await flush()
    expect(h1.latestStatus().connectionState).toBe('stale')
    expect(h1.latestStatus().sessionState).toBe('FAILED')
    expect(h1.latestStatus().message).toContain('重新開始')
    expect(h1.wsInstances).toHaveLength(1)
    expect(h1.createCalls()).toBe(1)

    // summary 404 STALE_SESSION
    const h2 = makeHarness()
    const ws2 = await startRunning(h2)
    ws2.drop(1006)
    await flush()
    h2.http.route('GET', `/api/v1/eeg/stream/sessions/${SESSION_ID}`, {
      status: 404,
      body: { code: 'STALE_SESSION', message: '工作階段不存在' }
    })
    h2.advanceTimer(250)
    await flush()
    expect(h2.latestStatus().connectionState).toBe('stale')
    expect(h2.createCalls()).toBe(1)
    expect(h2.wsInstances).toHaveLength(1)

    // reconnect deadline exceeded
    const h3 = makeHarness({ config: { reconnectWindowMs: 100, reconnectDelaysMs: [50] } })
    const ws3 = await startRunning(h3)
    ws3.drop(1006)
    await flush()
    h3.http.route('GET', `/api/v1/eeg/stream/sessions/${SESSION_ID}`, {
      status: 503,
      body: { code: 'UNAVAILABLE', message: 'temporary' }
    })
    h3.advanceTimer(50)
    await flush()
    h3.advanceTimer(50)
    await flush()
    expect(h3.latestStatus().connectionState).toBe('stale')
    expect(h3.latestStatus().sessionState).toBe('FAILED')
    expect(h3.latestStatus().message).toContain('重連逾時')
    expect(h3.createCalls()).toBe(1)
    expect(h3.wsInstances).toHaveLength(1)
  })

  it('stop during reconnect clears timers/queue, cancels reconnect and leaves no delayed events', async () => {
    const harness = makeHarness()
    const ws0 = await startRunning(harness)
    ws0.message(chunkFactory(0))
    await flush()
    ws0.drop(1006)
    await flush()
    expect(harness.latestStatus().connectionState).toBe('reconnecting')
    const stopped = await harness.client.stop()
    expect(stopped.connectionState).toBe('stopped')
    expect(stopped.sessionState).toBe('STOPPED')
    expect(harness.http.calls('DELETE', `/api/v1/eeg/stream/sessions/${SESSION_ID}`).length).toBeGreaterThanOrEqual(1)
    harness.advanceTimer(250)
    await flush()
    await harness.realTick()
    await flush()
    expect(harness.wsInstances).toHaveLength(1)
    expect(harness.delivered).toHaveLength(1)
    expect(harness.latestStatus().connectionState).toBe('stopped')
  })

  it('keeps reconnect intent status and command failure authoritative from summary', async () => {
    const harness = makeHarness({
      sendHandler: (ws, frame) => {
        if (frame.type === 'command' && frame.action === 'pause') {
          queueMicrotask(() =>
            ws.message({
              type: 'error',
              code: 'COMMAND_REJECTED',
              message: '目前狀態不可暫停',
              command_id: String(frame.command_id),
              state: 'RUNNING',
              total_chunks: 80,
              total_samples: 2560
            })
          )
          return
        }
        defaultAutoSend(ws, frame)
      }
    })
    await startRunning(harness)
    harness.setSummary(statusFrame({ state: 'RUNNING', reason: null }))
    const err = await harness.client.pause().catch((e) => e)
    expect(err).toBeInstanceOf(StreamClientError)
    expect((err as StreamClientError).code).toBe('COMMAND_REJECTED')
    expect(harness.latestStatus().pausePending).toBe(false)
    // Authoritative summary still RUNNING: renderer must not show paused.
    expect(harness.latestStatus().sessionState).toBe('RUNNING')
    expect(harness.http.calls('GET', `/api/v1/eeg/stream/sessions/${SESSION_ID}`).length).toBeGreaterThanOrEqual(1)
  })
})

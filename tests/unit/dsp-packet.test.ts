import { describe, expect, it, vi } from 'vitest'
import { StreamClient } from '../../src/main/streaming/client'
import {
  buildCausalFixtureContract,
  decodeDspBinaryPacket,
  validateDspChunkRequest,
  validateDspCreateRequest
} from '../../src/shared/streaming'

function encodePacket(options: {
  timestamp?: number
  ready?: boolean
  probs?: number[]
  wave?: number[][]
} = {}): ArrayBuffer {
  const timestamp = options.timestamp ?? 1.25
  const ready = options.ready ?? true
  const probs = options.probs ?? [0.25, 0.75]
  const wave = options.wave ?? [
    [1, 2, 3],
    [4, 5, 6]
  ]
  const numChannels = wave.length
  const nSamples = wave[0]?.length ?? 0
  const buffer = new ArrayBuffer(24 + probs.length * 4 + numChannels * nSamples * 4)
  const view = new DataView(buffer)
  view.setFloat64(0, timestamp, true)
  view.setUint32(8, ready ? 1 : 0, true)
  view.setUint32(12, numChannels, true)
  view.setUint32(16, nSamples, true)
  view.setUint32(20, probs.length, true)
  let offset = 24
  for (const value of probs) {
    view.setFloat32(offset, value, true)
    offset += 4
  }
  for (const row of wave) {
    for (const value of row) {
      view.setFloat32(offset, value, true)
      offset += 4
    }
  }
  return buffer
}

describe('DSP binary packet codec and validation', () => {
  it('decodes the little-endian 24-byte header, probs and wave float32 arrays', () => {
    const packet = decodeDspBinaryPacket(
      encodePacket({ timestamp: 1700000000.5, ready: false, probs: [0.1, 0.9], wave: [[1.5, -2.5], [3.25, 4.5]] })
    )
    expect(packet).toEqual({
      timestamp: 1700000000.5,
      ready: false,
      numChannels: 2,
      nSamples: 2,
      numClasses: 2,
      probs: [expect.closeTo(0.1, 5), expect.closeTo(0.9, 5)],
      wave: [
        [expect.closeTo(1.5, 5), expect.closeTo(-2.5, 5)],
        [expect.closeTo(3.25, 5), expect.closeTo(4.5, 5)]
      ]
    })
    expect(() => decodeDspBinaryPacket(new Uint8Array(23))).toThrow(/24-byte/)
    const raw = encodePacket()
    expect(() => decodeDspBinaryPacket(raw.slice(0, raw.byteLength - 1))).toThrow(/長度/)
  })

  it('validates create/chunk IPC payloads and builds a causal fixture contract', () => {
    const contract = buildCausalFixtureContract(['Fz', 'Cz', 'Pz', 'Oz'], 256, 256)
    const create = validateDspCreateRequest({ contract })
    expect(create.ok).toBe(true)
    if (create.ok) expect(create.value.contract.channel_count).toBe(4)
    expect(validateDspCreateRequest({ contract, extra: true }).ok).toBe(false)
    expect(validateDspCreateRequest({ contract: [] }).ok).toBe(false)
    expect(validateDspCreateRequest({ contract, eaMatrix: [[1, 0], [0, 1]] }).ok).toBe(true)

    const chunk = validateDspChunkRequest({
      dspSessionId: 'dsp-0123456789abcdef',
      samples: [[1, 2], [3, 4]],
      timestamp: 0.5,
      probs: [0.4, 0.6]
    })
    expect(chunk.ok).toBe(true)
    expect(validateDspChunkRequest({ dspSessionId: 'bad', samples: [[1]], timestamp: 0 }).ok).toBe(false)
    expect(validateDspChunkRequest({ dspSessionId: 'dsp-abcdef', samples: [[1, 2], [3]], timestamp: 0 }).ok).toBe(false)
    expect(validateDspChunkRequest({ dspSessionId: 'dsp-abcdef', samples: [[1]], timestamp: Number.NaN }).ok).toBe(false)
    expect(validateDspChunkRequest({ dspSessionId: 'dsp-abcdef', samples: [[1]], timestamp: 0, probs: [0.5, Number.NaN] }).ok).toBe(false)
  })
})

describe('StreamClient DSP API', () => {
  it('creates a DSP session, decodes binary chunk headers and deletes the session', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown; auth?: string }> = []
    const packetBytes = encodePacket({ timestamp: 2.0, ready: true, probs: [0.3, 0.7], wave: [[1, 2, 3], [4, 5, 6]] })
    const headers = new Map([
      ['x-dsp-ready', '1'],
      ['x-dsp-total-samples', '96'],
      ['x-dsp-reset', '0']
    ])
    const fetchImpl = vi.fn(async (input: string, init: RequestInit = {}) => {
      const url = String(input)
      const method = (init.method ?? 'GET').toUpperCase()
      calls.push({
        url,
        method,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
        auth: (init.headers as Record<string, string> | undefined)?.Authorization
      })
      if (url.endsWith('/api/v1/eeg/stream/dsp/sessions') && method === 'POST') {
        return {
          ok: true,
          status: 201,
          headers: { get: () => null },
          text: async () => JSON.stringify({ dsp_session_id: 'dsp-0123456789abcdef' }),
          arrayBuffer: async () => new ArrayBuffer(0)
        } as unknown as Response
      }
      if (url.endsWith('/chunks') && method === 'POST') {
        return {
          ok: true,
          status: 200,
          headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
          text: async () => '',
          arrayBuffer: async () => packetBytes.slice(0)
        } as unknown as Response
      }
      if (url.endsWith('/dsp/sessions/dsp-0123456789abcdef') && method === 'DELETE') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ deleted: true, dsp_session_id: 'dsp-0123456789abcdef' }),
          arrayBuffer: async () => new ArrayBuffer(0)
        } as unknown as Response
      }
      throw new Error(`unexpected ${method} ${url}`)
    }) as unknown as typeof fetch

    const client = new StreamClient({
      getBaseUrl: () => 'http://127.0.0.1:9123',
      getToken: () => 'token-123',
      fetchImpl
    })
    const created = await client.createDspSession({
      contract: buildCausalFixtureContract(['Fz', 'Cz'], 256, 64),
      normalizationStats: { channel_means: [0, 0] }
    })
    expect(created).toEqual({ dspSessionId: 'dsp-0123456789abcdef' })
    const chunk = await client.processDspChunk({
      dspSessionId: created.dspSessionId,
      samples: [[1, 2, 3], [4, 5, 6]],
      timestamp: 2.0,
      probs: [0.3, 0.7]
    })
    expect(chunk.ready).toBe(true)
    expect(chunk.headerReady).toBe(true)
    expect(chunk.totalSamples).toBe(96)
    expect(chunk.resetForGap).toBe(false)
    expect(chunk.wave).toEqual([[1, 2, 3], [4, 5, 6]])
    expect(chunk.probs[0]).toBeCloseTo(0.3, 5)
    const deleted = await client.deleteDspSession(created.dspSessionId)
    expect(deleted).toEqual({ deleted: true, dspSessionId: 'dsp-0123456789abcdef' })

    expect(calls[0]).toMatchObject({
      method: 'POST',
      auth: 'Bearer token-123',
      body: { contract: expect.any(Object), normalization_stats: { channel_means: [0, 0] } }
    })
    expect(calls[1]).toMatchObject({
      method: 'POST',
      body: { samples: [[1, 2, 3], [4, 5, 6]], timestamp: 2, probs: [0.3, 0.7] }
    })
    expect(calls[2].method).toBe('DELETE')
  })
})

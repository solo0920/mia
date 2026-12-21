import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BackendService, BackendServiceError } from '../../src/main/backend/service'
import { BackendConfigStore } from '../../src/main/backend/config-store'

const cipher = {
  isAvailable: () => true,
  isWeak: () => false,
  encrypt: (plain: string) => Buffer.from(plain, 'utf8'),
  decrypt: (buf: Buffer) => buf.toString('utf8')
}

let server: ReturnType<typeof createServer>
let baseUrl = ''
let requests: Array<{ method: string; url: string; body: string; auth?: string }> = []
let handler: (req: IncomingMessage, res: ServerResponse, body: string) => void = (_req, res) => {
  res.statusCode = 404
  res.end()
}
let dir = ''

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mia-backend-datasets-'))
  requests = []
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += String(chunk)
    })
    req.on('end', () => {
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        body,
        auth: req.headers.authorization
      })
      handler(req, res, body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  baseUrl = `http://127.0.0.1:${port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  rmSync(dir, { recursive: true, force: true })
})

function makeService(withToken = false): BackendService {
  const store = new BackendConfigStore(join(dir, 'mia-backend.json'), cipher)
  store.load()
  store.save({ url: baseUrl, ...(withToken ? { token: 'secret-token' } : {}) })
  return new BackendService({ store })
}

describe('BackendService dataset governance client', () => {
  it('lists datasets and verifies actions through the FastAPI gateway with token auth', async () => {
    handler = (req, res) => {
      if (req.method === 'GET' && req.url === '/api/v1/datasets') {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ datasets: [{ dataset_id: 'demo', version: '1.0.0', license_id: 'CC0-1.0' }] }))
        return
      }
      if (req.method === 'POST' && req.url === '/api/v1/datasets/demo/1.0.0/verify') {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ dataset_id: 'demo', version: '1.0.0', action: 'demo', allowed: true, obligations: [] }))
        return
      }
      res.statusCode = 404
      res.end()
    }
    const service = makeService(true)
    const listed = await service.listDatasets()
    expect(listed).toHaveLength(1)
    expect(listed[0]?.dataset_id).toBe('demo')
    expect(requests[0]).toMatchObject({
      method: 'GET',
      url: '/api/v1/datasets',
      auth: 'Bearer secret-token'
    })

    const decision = await service.verifyDataset({
      datasetId: 'demo',
      version: '1.0.0',
      action: 'demo',
      commercial: true,
      destination: 'x570'
    })
    expect(decision.allowed).toBe(true)
    expect(requests[1]).toMatchObject({
      method: 'POST',
      url: '/api/v1/datasets/demo/1.0.0/verify',
      auth: 'Bearer secret-token'
    })
    expect(JSON.parse(requests[1]?.body ?? '{}')).toEqual({
      action: 'demo',
      commercial: true,
      destination: 'x570'
    })
  })

  it('surfaces configuration and backend errors without exposing tokens', async () => {
    const store = new BackendConfigStore(join(dir, 'empty.json'), cipher)
    store.load()
    const unconfigured = new BackendService({ store })
    await expect(unconfigured.listDatasets()).rejects.toMatchObject({ code: 'BACKEND_NOT_CONFIGURED' })

    handler = (_req, res) => {
      res.statusCode = 401
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ detail: '未授權：API Token 無效' }))
    }
    const service = makeService(true)
    const error = await service.verifyDataset({ datasetId: 'demo', version: '1.0.0', action: 'demo' }).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(BackendServiceError)
    expect((error as BackendServiceError).code).toBe('BACKEND_UNAUTHORIZED')
    expect((error as BackendServiceError).message).toContain('未授權')
  })

  it('validates dataset ids and rejects invalid responses', async () => {
    const service = makeService()
    await expect(
      service.verifyDataset({ datasetId: ' ', version: '1.0.0', action: 'demo' })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })

    handler = (_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ datasets: 'not-array' }))
    }
    await expect(service.listDatasets()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(vi.isMockFunction(service.listDatasets)).toBe(false)
  })
})

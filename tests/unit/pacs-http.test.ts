import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PacsHttpError, httpRequest } from '../../src/main/pacs/http'

let server: Server
let baseUrl: string
let closedPort: number

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

beforeAll(async () => {
  closedPort = await freePort()
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/ok') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Test': 'yes' })
      res.end(JSON.stringify({ path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization ?? null }))
      return
    }
    if (url.pathname === '/status/401') {
      res.writeHead(401, { 'Content-Type': 'text/plain' })
      res.end('unauthorized')
      return
    }
    if (url.pathname === '/status/500') {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end('boom')
      return
    }
    if (url.pathname === '/slow') {
      setTimeout(() => {
        res.writeHead(200)
        res.end('late')
      }, 1500)
      return
    }
    if (url.pathname === '/large') {
      res.writeHead(200)
      res.end(Buffer.alloc(4096, 1))
      return
    }
    if (url.pathname === '/post') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        res.writeHead(200)
        res.end(Buffer.concat(chunks))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  baseUrl = `http://127.0.0.1:${port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('httpRequest', () => {
  it('resolves 200 responses with body and headers', async () => {
    const res = await httpRequest({ url: `${baseUrl}/ok?limit=1&PatientName=DOE%20J`, timeoutMs: 2000 })
    expect(res.status).toBe(200)
    expect(res.headers['x-test']).toBe('yes')
    expect(JSON.parse(res.body.toString('utf8'))).toEqual({
      path: '/ok',
      query: { limit: '1', PatientName: 'DOE J' },
      auth: null
    })
  })

  it('adds Basic and Bearer authorization headers', async () => {
    const basic = await httpRequest({
      url: `${baseUrl}/ok`,
      timeoutMs: 2000,
      auth: { type: 'basic', username: 'alice', password: 'pw' }
    })
    expect(JSON.parse(basic.body.toString('utf8')).auth).toBe(`Basic ${Buffer.from('alice:pw').toString('base64')}`)

    const bearer = await httpRequest({
      url: `${baseUrl}/ok`,
      timeoutMs: 2000,
      auth: { type: 'bearer', token: 'tok-123' }
    })
    expect(JSON.parse(bearer.body.toString('utf8')).auth).toBe('Bearer tok-123')
  })

  it('resolves for HTTP error statuses so callers can map them', async () => {
    const unauthorized = await httpRequest({ url: `${baseUrl}/status/401`, timeoutMs: 2000 })
    expect(unauthorized.status).toBe(401)
    const failed = await httpRequest({ url: `${baseUrl}/status/500`, timeoutMs: 2000 })
    expect(failed.status).toBe(500)
  })

  it('sends request bodies', async () => {
    const res = await httpRequest({ url: `${baseUrl}/post`, method: 'POST', body: 'hello', timeoutMs: 2000 })
    expect(res.body.toString('utf8')).toBe('hello')
  })

  it('aborts and rejects with TIMEOUT when the server is too slow', async () => {
    await expect(httpRequest({ url: `${baseUrl}/slow`, timeoutMs: 150 })).rejects.toMatchObject({
      name: 'PacsHttpError',
      code: 'TIMEOUT'
    })
  })

  it('rejects responses larger than maxBytes', async () => {
    await expect(httpRequest({ url: `${baseUrl}/large`, timeoutMs: 2000, maxBytes: 512 })).rejects.toMatchObject({
      code: 'RESPONSE_TOO_LARGE'
    })
  })

  it('maps connection refused to NETWORK_ERROR', async () => {
    await expect(httpRequest({ url: `http://127.0.0.1:${closedPort}/ok`, timeoutMs: 2000 })).rejects.toMatchObject({
      code: 'NETWORK_ERROR'
    })
  })

  it('rejects invalid URLs', async () => {
    await expect(httpRequest({ url: 'not a url', timeoutMs: 1000 })).rejects.toMatchObject({ code: 'INVALID_URL' })
    await expect(httpRequest({ url: 'ftp://example.org/x', timeoutMs: 1000 })).rejects.toMatchObject({ code: 'INVALID_URL' })
  })

  it('removes embedded credentials from displayUrl', async () => {
    const res = await httpRequest({ url: `http://user:pass@127.0.0.1:${new URL(baseUrl).port}/ok`, timeoutMs: 2000 })
    expect(res.displayUrl).not.toContain('user')
    expect(res.displayUrl).not.toContain('pass')
    expect(res.displayUrl).toContain('/ok')
  })

  it('never includes the auth secret in network error messages', async () => {
    try {
      await httpRequest({
        url: `http://127.0.0.1:${closedPort}/ok`,
        timeoutMs: 2000,
        auth: { type: 'bearer', token: 'super-secret-token' }
      })
      expect.unreachable('expected rejection')
    } catch (err) {
      expect(err).toBeInstanceOf(PacsHttpError)
      expect((err as Error).message).not.toContain('super-secret-token')
    }
  })
})

describe('httpRequest TLS verification', () => {
  let tlsServer: https.Server
  let tlsUrl: string

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mia-tls-'))
    const keyPath = join(dir, 'key.pem')
    const certPath = join(dir, 'cert.pem')
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1'
      ],
      { stdio: 'ignore' }
    )
    tlsServer = https.createServer(
      { key: readFileSync(keyPath), cert: readFileSync(certPath) },
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('[]')
      }
    )
    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve))
    const address = tlsServer.address()
    const port = typeof address === 'object' && address ? address.port : 0
    tlsUrl = `https://127.0.0.1:${port}/studies`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => tlsServer.close(() => resolve()))
  })

  it('rejects a self-signed certificate by default', async () => {
    await expect(httpRequest({ url: tlsUrl, timeoutMs: 3000 })).rejects.toMatchObject({ code: 'TLS_ERROR' })
  })

  it('allows skipping verification when verifyTls is false', async () => {
    const res = await httpRequest({ url: tlsUrl, timeoutMs: 3000, verifyTls: false })
    expect(res.status).toBe(200)
    expect(res.body.toString('utf8')).toBe('[]')
  })
})

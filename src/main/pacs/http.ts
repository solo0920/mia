import http from 'node:http'
import https from 'node:https'
import { errorMessage } from '../../shared/errors'

export type HttpAuth =
  | { type: 'basic'; username: string; password: string }
  | { type: 'bearer'; token: string }

export interface HttpRequestOptions {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: Buffer | string
  timeoutMs: number
  verifyTls?: boolean
  auth?: HttpAuth
  /** Maximum accepted response size in bytes (defaults to 512 MiB). */
  maxBytes?: number
}

export interface HttpResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
  /** URL without credentials, safe to include in error messages. */
  displayUrl: string
}

export type HttpErrorCode = 'INVALID_URL' | 'TIMEOUT' | 'TLS_ERROR' | 'NETWORK_ERROR' | 'RESPONSE_TOO_LARGE'

export class PacsHttpError extends Error {
  constructor(
    public readonly code: HttpErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'PacsHttpError'
  }
}

const DEFAULT_MAX_BYTES = 512 * 1024 * 1024

function displayUrlOf(url: URL): string {
  const copy = new URL(url.toString())
  copy.username = ''
  copy.password = ''
  return copy.toString()
}

function isTlsError(err: NodeJS.ErrnoException): boolean {
  const code = err.code ?? ''
  return (
    code.startsWith('ERR_TLS') ||
    code.startsWith('ERR_SSL') ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'UNABLE_TO_GET_ISSUER_CERT' ||
    code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' ||
    code === 'CERT_HAS_EXPIRED' ||
    code === 'CERT_NOT_YET_VALID' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'HOSTNAME_MISMATCH' ||
    /certificate|self[- ]signed|tls|ssl/i.test(err.message)
  )
}

function networkMessage(err: NodeJS.ErrnoException, displayUrl: string): string {
  switch (err.code) {
    case 'ECONNREFUSED':
      return `無法連線至伺服器（連線被拒絕）：${displayUrl}`
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `找不到主機名稱：${displayUrl}`
    case 'ECONNRESET':
      return `連線被伺服器重設：${displayUrl}`
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return `網路不可達：${displayUrl}`
    case 'ETIMEDOUT':
      return `網路連線逾時：${displayUrl}`
    default:
      return `網路錯誤：${err.message || errorMessage(err)}`
  }
}

/**
 * Send an HTTP(S) request using node:http(s). Resolves for every HTTP status
 * (including 4xx/5xx) so callers can map statuses; rejects with typed errors
 * for transport failures. Secrets are only placed in the Authorization header
 * and never included in error messages.
 */
export function httpRequest(options: HttpRequestOptions): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    let url: URL
    try {
      url = new URL(options.url)
    } catch {
      reject(new PacsHttpError('INVALID_URL', 'URL 格式無效'))
      return
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      reject(new PacsHttpError('INVALID_URL', '只支援 http:// 或 https:// 網址'))
      return
    }
    const displayUrl = displayUrlOf(url)
    const isHttps = url.protocol === 'https:'
    const headers: Record<string, string> = { ...(options.headers ?? {}) }
    if (options.auth) {
      if (options.auth.type === 'basic') {
        headers['Authorization'] = `Basic ${Buffer.from(`${options.auth.username}:${options.auth.password}`, 'utf8').toString('base64')}`
      } else {
        headers['Authorization'] = `Bearer ${options.auth.token}`
      }
    }
    const body = options.body === undefined ? undefined : Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body, 'utf8')
    if (body !== undefined) headers['Content-Length'] = String(body.length)

    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    let settled = false
    let timedOut = false
    let timer: NodeJS.Timeout | undefined
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn()
    }

    const transport = isHttps ? https : http
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: options.method ?? 'GET',
        headers,
        ...(isHttps ? { rejectUnauthorized: options.verifyTls !== false } : {})
      },
      (res) => {
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > maxBytes) {
            req.destroy()
            finish(() => reject(new PacsHttpError('RESPONSE_TOO_LARGE', `伺服器回應超過大小上限（${maxBytes} bytes）`)))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          finish(() =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
              displayUrl
            })
          )
        })
        res.on('error', (err) => {
          finish(() => reject(new PacsHttpError('NETWORK_ERROR', networkMessage(err as NodeJS.ErrnoException, displayUrl))))
        })
      }
    )

    timer = setTimeout(() => {
      timedOut = true
      req.destroy()
      finish(() => reject(new PacsHttpError('TIMEOUT', `連線逾時（超過 ${options.timeoutMs} 毫秒）`)))
    }, options.timeoutMs)

    req.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return
      if (timedOut) {
        finish(() => reject(new PacsHttpError('TIMEOUT', `連線逾時（超過 ${options.timeoutMs} 毫秒）`)))
        return
      }
      if (isTlsError(err)) {
        finish(() => reject(new PacsHttpError('TLS_ERROR', `TLS 憑證驗證失敗：${err.message}`)))
        return
      }
      finish(() => reject(new PacsHttpError('NETWORK_ERROR', networkMessage(err, displayUrl))))
    })

    if (body !== undefined) req.write(body)
    req.end()
  })
}

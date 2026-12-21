import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { AccountState, AccountUser, FieldError } from '../../shared/types'
import { isRecord } from '../../shared/validation'
import { httpRequest, type HttpRequestOptions, type HttpResponse } from '../pacs/http'
import type { AccountStore } from '../store/account-store'
import type { GoogleAuthConfigStore, GoogleOAuthConfig, SaveGoogleConfigResult } from './google-auth-config-store'

export interface GoogleOAuthEndpoints {
  authorizationUrl: string
  tokenUrl: string
  userInfoUrl: string
}

export const GOOGLE_OAUTH_ENDPOINTS: GoogleOAuthEndpoints = {
  authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  userInfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo'
}

export interface GoogleAuthServiceOptions {
  configStore: GoogleAuthConfigStore
  accountStore: AccountStore
  openExternal: (url: string) => Promise<void> | void
  request?: (options: HttpRequestOptions) => Promise<HttpResponse>
  endpoints?: Partial<GoogleOAuthEndpoints>
  loginTimeoutMs?: number
}

export class GoogleAuthError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'GoogleAuthError'
  }
}

interface CallbackResult {
  code: string
  error: string
  state: string
  reply: (status: number, body: string) => void
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function resultPage(ok: boolean, message: string): string {
  const title = ok ? 'Google 登入成功' : 'Google 登入未完成'
  const accent = ok ? '#8be9c1' : '#ff7b86'
  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MIA Workstation — ${title}</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f141a;color:#e6edf3;font-family:system-ui,-apple-system,sans-serif}
main{max-width:480px;padding:28px 32px;border:1px solid #2a3441;border-radius:12px;background:#151c24;text-align:center}
h1{font-size:18px;margin:0 0 10px;color:${accent}}
p{margin:0;line-height:1.6;color:#b6c2cf}
</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p>${escapeHtml(message)}</p>
</main>
</body>
</html>`
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    return null
  }
}

function googleErrorMessage(parsed: unknown, status: number): string {
  if (isRecord(parsed)) {
    if (typeof parsed.error_description === 'string' && parsed.error_description.trim() !== '') {
      return parsed.error_description.trim()
    }
    if (typeof parsed.error === 'string' && parsed.error.trim() !== '') return parsed.error.trim()
  }
  return `HTTP ${status}`
}

/**
 * Google OAuth 2.0 desktop sign-in using the loopback redirect with PKCE.
 * The browser is opened externally and the authorization code is exchanged in
 * the main process. Only the public Google profile is persisted; tokens never
 * reach the renderer.
 */
export class GoogleAuthService {
  private readonly configStore: GoogleAuthConfigStore
  private readonly accountStore: AccountStore
  private readonly openExternal: (url: string) => Promise<void> | void
  private readonly request: (options: HttpRequestOptions) => Promise<HttpResponse>
  private readonly endpoints: GoogleOAuthEndpoints
  private readonly loginTimeoutMs: number
  private activeLogin: Promise<AccountState> | null = null

  constructor(options: GoogleAuthServiceOptions) {
    this.configStore = options.configStore
    this.accountStore = options.accountStore
    this.openExternal = options.openExternal
    this.request = options.request ?? httpRequest
    this.endpoints = { ...GOOGLE_OAUTH_ENDPOINTS, ...(options.endpoints ?? {}) }
    this.loginTimeoutMs = options.loginTimeoutMs ?? 180000
  }

  getState(): AccountState {
    return {
      currentUser: this.accountStore.getCurrentUser(),
      googleConfigured: this.configStore.getState().configured
    }
  }

  getGoogleConfig() {
    return this.configStore.getState()
  }

  saveGoogleConfig(raw: unknown): SaveGoogleConfigResult {
    return this.configStore.save(raw)
  }

  logout(): AccountState {
    this.accountStore.clear()
    return this.getState()
  }

  async signInWithGoogle(): Promise<AccountState> {
    if (this.activeLogin) {
      throw new GoogleAuthError('GOOGLE_AUTH_IN_PROGRESS', 'Google 登入正在進行中，請完成瀏覽器中的登入')
    }
    const run = this.performSignIn()
    this.activeLogin = run
    try {
      return await run
    } finally {
      if (this.activeLogin === run) this.activeLogin = null
    }
  }

  private async performSignIn(): Promise<AccountState> {
    const config = this.configStore.getConfig()
    if (!config.clientId) {
      throw new GoogleAuthError(
        'GOOGLE_NOT_CONFIGURED',
        '尚未設定 Google OAuth Client ID，請於帳號視窗的「Google OAuth 設定」填入'
      )
    }

    const verifier = randomBytes(48).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const state = randomBytes(24).toString('hex')
    const callbackPath = '/oauth2callback'

    let resolveCallback!: (value: CallbackResult) => void
    let rejectCallback!: (reason?: unknown) => void
    const callbackPromise = new Promise<CallbackResult>((resolve, reject) => {
      resolveCallback = resolve
      rejectCallback = reject
    })

    let settled = false
    const server: Server = createServer((req, res) => {
      let url: URL
      try {
        url = new URL(req.url ?? '/', 'http://127.0.0.1')
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Bad request')
        return
      }
      if (url.pathname !== callbackPath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Not found')
        return
      }
      const reply = (status: number, body: string): void => {
        if (res.writableEnded) return
        res.writeHead(status, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        })
        res.end(body)
      }
      if (settled) {
        reply(409, resultPage(false, '此登入連結已使用，請回到 MIA Workstation。'))
        return
      }
      settled = true
      resolveCallback({
        code: url.searchParams.get('code') ?? '',
        error: url.searchParams.get('error') ?? '',
        state: url.searchParams.get('state') ?? '',
        reply
      })
    })

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          server.off('listening', onListening)
          reject(new GoogleAuthError('GOOGLE_AUTH_SERVER_ERROR', `無法啟動本機 Google 登入回呼伺服器：${err.message}`))
        }
        const onListening = (): void => {
          server.off('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(0, '127.0.0.1')
      })
      server.on('error', (err) => {
        rejectCallback(new GoogleAuthError('GOOGLE_AUTH_SERVER_ERROR', `本機 Google 登入回呼伺服器發生錯誤：${err.message}`))
      })

      const address = server.address() as AddressInfo | null
      if (!address || typeof address === 'string') {
        throw new GoogleAuthError('GOOGLE_AUTH_SERVER_ERROR', '無法取得本機登入回呼埠號')
      }
      const redirectUri = `http://127.0.0.1:${address.port}${callbackPath}`
      const authUrl = new URL(this.endpoints.authorizationUrl)
      authUrl.searchParams.set('client_id', config.clientId)
      authUrl.searchParams.set('redirect_uri', redirectUri)
      authUrl.searchParams.set('response_type', 'code')
      authUrl.searchParams.set('scope', 'openid email profile')
      authUrl.searchParams.set('state', state)
      authUrl.searchParams.set('code_challenge', challenge)
      authUrl.searchParams.set('code_challenge_method', 'S256')
      authUrl.searchParams.set('prompt', 'select_account')

      try {
        await Promise.resolve(this.openExternal(authUrl.toString()))
      } catch (err) {
        throw new GoogleAuthError(
          'GOOGLE_AUTH_OPEN_FAILED',
          `無法開啟瀏覽器進行 Google 登入：${err instanceof Error ? err.message : String(err)}`
        )
      }

      const callback = await this.withTimeout(callbackPromise)
      if (callback.error !== '') {
        const cancelled = callback.error === 'access_denied'
        callback.reply(
          200,
          resultPage(
            false,
            cancelled
              ? '已取消 Google 登入。請關閉此頁並回到 MIA Workstation。'
              : 'Google 登入失敗。請關閉此頁並回到 MIA Workstation 查看錯誤訊息。'
          )
        )
        throw new GoogleAuthError(
          cancelled ? 'GOOGLE_AUTH_CANCELLED' : 'GOOGLE_AUTH_DENIED',
          cancelled ? '已取消 Google 登入' : `Google 登入失敗：${callback.error}`
        )
      }
      if (callback.state !== state) {
        callback.reply(400, resultPage(false, '登入狀態驗證失敗，請回到 MIA Workstation 重試。'))
        throw new GoogleAuthError('GOOGLE_AUTH_STATE_MISMATCH', 'Google 登入狀態驗證失敗，請重試')
      }
      if (callback.code === '') {
        callback.reply(400, resultPage(false, 'Google 未回傳授權碼，請回到 MIA Workstation 重試。'))
        throw new GoogleAuthError('GOOGLE_AUTH_FAILED', 'Google 未回傳授權碼，請重試')
      }

      try {
        const accessToken = await this.exchangeCode(config, callback.code, redirectUri, verifier)
        const user = await this.fetchUserInfo(accessToken)
        this.accountStore.setCurrentUser(user)
        callback.reply(
          200,
          resultPage(true, `已完成 Google 登入（${user.email}）。請關閉此頁並回到 MIA Workstation。`)
        )
        return this.getState()
      } catch (err) {
        callback.reply(400, resultPage(false, 'Google 登入未完成，請回到 MIA Workstation 查看錯誤訊息。'))
        throw err
      }
    } finally {
      server.close()
      server.closeAllConnections?.()
    }
  }

  private withTimeout<T>(promise: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new GoogleAuthError('GOOGLE_AUTH_TIMEOUT', 'Google 登入逾時，請重試'))
      }, this.loginTimeoutMs)
      timer.unref?.()
      promise.then(
        (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        (err) => {
          clearTimeout(timer)
          reject(err)
        }
      )
    })
  }

  private async exchangeCode(
    config: GoogleOAuthConfig,
    code: string,
    redirectUri: string,
    verifier: string
  ): Promise<string> {
    const params = new URLSearchParams({
      code,
      client_id: config.clientId,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: verifier
    })
    if (config.clientSecret) params.set('client_secret', config.clientSecret)

    let response: HttpResponse
    try {
      response = await this.request({
        url: this.endpoints.tokenUrl,
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json'
        },
        body: params.toString(),
        timeoutMs: 15000,
        maxBytes: 1024 * 1024
      })
    } catch (err) {
      throw new GoogleAuthError(
        'GOOGLE_TOKEN_EXCHANGE_FAILED',
        `無法連線至 Google 驗證服務：${err instanceof Error ? err.message : String(err)}`
      )
    }
    const parsed = parseJson(response.body)
    if (response.status < 200 || response.status >= 300) {
      throw new GoogleAuthError(
        'GOOGLE_TOKEN_EXCHANGE_FAILED',
        `Google 登入失敗：${googleErrorMessage(parsed, response.status)}`
      )
    }
    const accessToken = isRecord(parsed) && typeof parsed.access_token === 'string' ? parsed.access_token : ''
    if (accessToken === '') {
      throw new GoogleAuthError('GOOGLE_TOKEN_EXCHANGE_FAILED', 'Google 驗證服務回應格式無效')
    }
    return accessToken
  }

  private async fetchUserInfo(accessToken: string): Promise<AccountUser> {
    let response: HttpResponse
    try {
      response = await this.request({
        url: this.endpoints.userInfoUrl,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json'
        },
        timeoutMs: 15000,
        maxBytes: 1024 * 1024
      })
    } catch (err) {
      throw new GoogleAuthError(
        'GOOGLE_USERINFO_FAILED',
        `無法取得 Google 帳號資訊：${err instanceof Error ? err.message : String(err)}`
      )
    }
    const parsed = parseJson(response.body)
    if (response.status < 200 || response.status >= 300) {
      throw new GoogleAuthError(
        'GOOGLE_USERINFO_FAILED',
        `無法取得 Google 帳號資訊：${googleErrorMessage(parsed, response.status)}`
      )
    }
    if (!isRecord(parsed)) {
      throw new GoogleAuthError('GOOGLE_USERINFO_FAILED', 'Google 帳號資訊回應格式無效')
    }
    const sub = typeof parsed.sub === 'string' ? parsed.sub.trim() : ''
    const email = typeof parsed.email === 'string' ? parsed.email.trim() : ''
    if (sub === '' || email === '') {
      throw new GoogleAuthError('GOOGLE_USERINFO_FAILED', 'Google 帳號資訊缺少必要欄位')
    }
    const rawName = typeof parsed.name === 'string' ? parsed.name.trim() : ''
    const name = rawName !== '' ? rawName : email.split('@')[0] ?? email
    const picture = typeof parsed.picture === 'string' ? parsed.picture.trim() : ''
    return {
      sub,
      email,
      name,
      ...(picture !== '' ? { picture } : {})
    }
  }
}

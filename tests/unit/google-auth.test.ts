import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { AccountStore } from '../../src/main/store/account-store'
import type { SecretCipher } from '../../src/main/pacs/profiles'
import { GoogleAuthConfigStore } from '../../src/main/auth/google-auth-config-store'
import { GoogleAuthError, GoogleAuthService, type GoogleOAuthEndpoints } from '../../src/main/auth/google-auth-service'
import { resolveGoogleBuildCredentials } from '../../src/shared/google-build-credentials'

const NO_BUNDLED = { clientId: '', clientSecret: '' }

function fakeCipher(): SecretCipher {
  return {
    isAvailable: () => true,
    isWeak: () => false,
    encrypt: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decrypt: (buf) => buf.toString('utf8').replace(/^enc:/, '')
  }
}

let dir: string
let configFile: string
let accountFile: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mia-google-auth-'))
  configFile = join(dir, 'mia-google-auth.json')
  accountFile = join(dir, 'mia-account.json')
})

describe('GoogleAuthConfigStore', () => {
  it('persists client credentials with an encrypted secret and never returns the secret in state', () => {
    const store = new GoogleAuthConfigStore(configFile, fakeCipher(), {}, NO_BUNDLED)
    expect(store.load()).toEqual({ clientId: '', hasClientSecret: false, configured: false, source: 'none' })
    const saved = store.save({ clientId: 'client-123.apps.googleusercontent.com', clientSecret: 'super-secret' })
    expect(saved).toEqual({
      ok: true,
      state: {
        clientId: 'client-123.apps.googleusercontent.com',
        hasClientSecret: true,
        configured: true,
        source: 'settings'
      }
    })
    const raw = readFileSync(configFile, 'utf8')
    expect(raw).not.toContain('super-secret')
    expect(JSON.parse(raw).clientSecret.scheme).toBe('safeStorage')

    const reloaded = new GoogleAuthConfigStore(configFile, fakeCipher(), {}, NO_BUNDLED)
    expect(reloaded.load()).toMatchObject({ configured: true, hasClientSecret: true })
    expect(reloaded.getConfig()).toEqual({
      clientId: 'client-123.apps.googleusercontent.com',
      clientSecret: 'super-secret'
    })
  })

  it('keeps an existing secret when omitted and clears it when requested', () => {
    const store = new GoogleAuthConfigStore(configFile, fakeCipher(), {}, NO_BUNDLED)
    store.load()
    store.save({ clientId: 'id-1', clientSecret: 'secret-1' })
    store.save({ clientId: 'id-2' })
    expect(store.getConfig()).toEqual({ clientId: 'id-2', clientSecret: 'secret-1' })
    store.save({ clientId: 'id-2', clearClientSecret: true })
    expect(store.getConfig()).toEqual({ clientId: 'id-2', clientSecret: null })
  })

  it('prefers environment variables and supports a downloaded client JSON file', () => {
    const envStore = new GoogleAuthConfigStore(configFile, fakeCipher(), {
      MIA_GOOGLE_CLIENT_ID: 'env-client-id',
      MIA_GOOGLE_CLIENT_SECRET: 'env-secret'
    }, NO_BUNDLED)
    expect(envStore.load()).toEqual({
      clientId: 'env-client-id',
      hasClientSecret: true,
      configured: true,
      source: 'env'
    })
    expect(envStore.getConfig()).toEqual({ clientId: 'env-client-id', clientSecret: 'env-secret' })
    expect(envStore.save({ clientId: 'other' }).ok).toBe(false)

    const jsonFile = join(dir, 'client.json')
    writeFileSync(
      jsonFile,
      JSON.stringify({
        installed: { client_id: 'json-client-id', client_secret: 'json-secret' }
      })
    )
    const jsonStore = new GoogleAuthConfigStore(configFile, fakeCipher(), {
      MIA_GOOGLE_OAUTH_CLIENT_JSON: jsonFile
    }, NO_BUNDLED)
    expect(jsonStore.load()).toMatchObject({ clientId: 'json-client-id', source: 'env' })
    expect(jsonStore.getConfig()).toEqual({ clientId: 'json-client-id', clientSecret: 'json-secret' })
  })

  it('uses bundled credentials as the default and blocks in-app edits, while env overrides it', () => {
    const bundled = { clientId: 'bundled-client.apps.googleusercontent.com', clientSecret: 'bundled-secret' }
    const store = new GoogleAuthConfigStore(configFile, fakeCipher(), {}, bundled)
    expect(store.load()).toEqual({
      clientId: bundled.clientId,
      hasClientSecret: true,
      configured: true,
      source: 'bundled'
    })
    expect(store.getConfig()).toEqual(bundled)
    expect(store.save({ clientId: 'other-client' }).ok).toBe(false)

    const envStore = new GoogleAuthConfigStore(
      configFile,
      fakeCipher(),
      { MIA_GOOGLE_CLIENT_ID: 'env-client-id' },
      bundled
    )
    expect(envStore.getState()).toEqual({
      clientId: 'env-client-id',
      hasClientSecret: false,
      configured: true,
      source: 'env'
    })
  })

})

describe('resolveGoogleBuildCredentials', () => {
  it('reads direct environment credentials and trims whitespace', () => {
    expect(
      resolveGoogleBuildCredentials({
        MIA_GOOGLE_CLIENT_ID: ' client-build.apps.googleusercontent.com ',
        MIA_GOOGLE_CLIENT_SECRET: ' build-secret '
      })
    ).toEqual({
      clientId: 'client-build.apps.googleusercontent.com',
      clientSecret: 'build-secret'
    })
  })

  it('reads an installed client JSON file when direct env vars are absent', () => {
    const files: Record<string, string> = {
      '/tmp/client.json': JSON.stringify({
        installed: { client_id: 'json-client.apps.googleusercontent.com', client_secret: 'json-secret' }
      })
    }
    expect(
      resolveGoogleBuildCredentials(
        { MIA_GOOGLE_OAUTH_CLIENT_JSON: '/tmp/client.json' },
        (path) => files[path] ?? ''
      )
    ).toEqual({
      clientId: 'json-client.apps.googleusercontent.com',
      clientSecret: 'json-secret'
    })
  })

  it('returns empty credentials when nothing is configured', () => {
    expect(resolveGoogleBuildCredentials({})).toEqual({ clientId: '', clientSecret: '' })
    expect(resolveGoogleBuildCredentials({ MIA_GOOGLE_CLIENT_ID: '   ' })).toEqual({
      clientId: '',
      clientSecret: ''
    })
  })
})

async function startFakeGoogle(endpoints?: Partial<GoogleOAuthEndpoints>) {
  const http = await import('node:http')
  const requests: Array<{ path: string; body: string }> = []
  const fake = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      requests.push({ path: req.url ?? '', body })
      if (req.url === '/token') {
        if (!body.includes('code=valid-code') || !body.includes('code_verifier=')) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'bad code' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'google-access-token' }))
        return
      }
      if (req.url === '/userinfo') {
        if (req.headers.authorization !== 'Bearer google-access-token') {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_token' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            sub: 'google-sub-42',
            email: 'alice@gmail.com',
            name: 'Alice Chen',
            picture: 'https://lh3.googleusercontent.com/a/avatar'
          })
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
  const address = fake.address() as { port: number }
  const base = `http://127.0.0.1:${address.port}`
  const resolved: GoogleOAuthEndpoints = {
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: `${base}/token`,
    userInfoUrl: `${base}/userinfo`,
    ...(endpoints ?? {})
  }
  return { fake, base, endpoints: resolved, requests }
}

describe('GoogleAuthService', () => {
  it('completes loopback OAuth with PKCE and persists only the Google profile', async () => {
    const server = await startFakeGoogle()
    const configStore = new GoogleAuthConfigStore(configFile, fakeCipher(), {}, NO_BUNDLED)
    configStore.load()
    configStore.save({ clientId: 'client-123.apps.googleusercontent.com', clientSecret: 'secret-123' })
    const accountStore = new AccountStore(accountFile)
    accountStore.load()

    const authUrls: URL[] = []
    const service = new GoogleAuthService({
      configStore,
      accountStore,
      endpoints: server.endpoints,
      openExternal: async (rawUrl) => {
        const url = new URL(rawUrl)
        authUrls.push(url)
        const redirect = new URL(url.searchParams.get('redirect_uri') ?? '')
        redirect.searchParams.set('code', 'valid-code')
        redirect.searchParams.set('state', url.searchParams.get('state') ?? '')
        // Simulate the browser hitting the loopback callback.
        void fetch(redirect).catch(() => {})
      }
    })

    try {
      const state = await service.signInWithGoogle()
      expect(state).toEqual({
        currentUser: {
          sub: 'google-sub-42',
          email: 'alice@gmail.com',
          name: 'Alice Chen',
          picture: 'https://lh3.googleusercontent.com/a/avatar'
        },
        googleConfigured: true
      })
      const seenAuthUrl = authUrls[0] as URL
      expect(seenAuthUrl.searchParams.get('client_id')).toBe('client-123.apps.googleusercontent.com')
      expect(seenAuthUrl.searchParams.get('response_type')).toBe('code')
      expect(seenAuthUrl.searchParams.get('scope')).toBe('openid email profile')
      expect(seenAuthUrl.searchParams.get('code_challenge_method')).toBe('S256')
      expect(seenAuthUrl.searchParams.get('code_challenge')).not.toBe('')
      expect(seenAuthUrl.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/)

      const tokenRequest = server.requests.find((r) => r.path === '/token')
      expect(tokenRequest?.body).toContain('code=valid-code')
      expect(tokenRequest?.body).toContain('client_secret=secret-123')
      expect(tokenRequest?.body).toContain('code_verifier=')
      const rawSession = readFileSync(accountFile, 'utf8')
      expect(rawSession).toContain('alice@gmail.com')
      expect(rawSession).not.toContain('google-access-token')

      expect(service.logout()).toEqual({ currentUser: null, googleConfigured: true })
    } finally {
      server.fake.close()
    }
  })

  it('reports cancellation, state mismatch and missing configuration', async () => {
    const configStore = new GoogleAuthConfigStore(configFile, fakeCipher(), {}, NO_BUNDLED)
    configStore.load()
    const accountStore = new AccountStore(accountFile)
    accountStore.load()
    const service = new GoogleAuthService({
      configStore,
      accountStore,
      openExternal: () => {}
    })
    await expect(service.signInWithGoogle()).rejects.toMatchObject({
      code: 'GOOGLE_NOT_CONFIGURED'
    })

    const server = await startFakeGoogle()
    configStore.save({ clientId: 'client-123' })
    const makeService = (
      mutate: (url: URL, redirect: URL) => void
    ): GoogleAuthService =>
      new GoogleAuthService({
        configStore,
        accountStore,
        endpoints: server.endpoints,
        openExternal: async (rawUrl) => {
          const url = new URL(rawUrl)
          const redirect = new URL(url.searchParams.get('redirect_uri') ?? '')
          mutate(url, redirect)
          void fetch(redirect).catch(() => {})
        }
      })

    try {
      await expect(
        makeService((url, redirect) => {
          redirect.searchParams.set('error', 'access_denied')
          redirect.searchParams.set('state', url.searchParams.get('state') ?? '')
        }).signInWithGoogle()
      ).rejects.toMatchObject({ code: 'GOOGLE_AUTH_CANCELLED' })

      await expect(
        makeService((_url, redirect) => {
          redirect.searchParams.set('code', 'valid-code')
          redirect.searchParams.set('state', 'wrong-state')
        }).signInWithGoogle()
      ).rejects.toMatchObject({ code: 'GOOGLE_AUTH_STATE_MISMATCH' })
    } finally {
      server.fake.close()
    }
  })

  it('wraps token exchange failures as GoogleAuthError', async () => {
    const server = await startFakeGoogle()
    const configStore = new GoogleAuthConfigStore(configFile, fakeCipher(), {}, NO_BUNDLED)
    configStore.load()
    configStore.save({ clientId: 'client-123' })
    const accountStore = new AccountStore(accountFile)
    accountStore.load()
    const service = new GoogleAuthService({
      configStore,
      accountStore,
      endpoints: server.endpoints,
      openExternal: async (rawUrl) => {
        const url = new URL(rawUrl)
        const redirect = new URL(url.searchParams.get('redirect_uri') ?? '')
        redirect.searchParams.set('code', 'wrong-code')
        redirect.searchParams.set('state', url.searchParams.get('state') ?? '')
        void fetch(redirect).catch(() => {})
      }
    })

    try {
      const error = await service.signInWithGoogle().catch((err: unknown) => err)
      expect(error).toBeInstanceOf(GoogleAuthError)
      expect(error).toMatchObject({ code: 'GOOGLE_TOKEN_EXCHANGE_FAILED' })
    } finally {
      server.fake.close()
    }
  })
})

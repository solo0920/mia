import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type {
  FieldError,
  GoogleAuthConfigInput,
  GoogleAuthConfigState
} from '../../shared/types'
import { isRecord, validateGoogleAuthConfigInput } from '../../shared/validation'
import type { SecretCipher, StoredSecret } from '../pacs/profiles'
import { BUNDLED_GOOGLE_OAUTH } from './bundled-google-oauth'

interface GoogleAuthFile {
  version: 1
  clientId: string
  clientSecret?: StoredSecret
}

export interface GoogleOAuthConfig {
  clientId: string
  clientSecret: string | null
}

export type SaveGoogleConfigResult =
  | { ok: true; state: GoogleAuthConfigState }
  | { ok: false; errors: FieldError[] }

function encodeSecret(cipher: SecretCipher, plain: string): StoredSecret {
  let useSafe = false
  try {
    useSafe = cipher.isAvailable()
  } catch {
    useSafe = false
  }
  if (useSafe) {
    try {
      return { scheme: 'safeStorage', data: cipher.encrypt(plain).toString('base64') }
    } catch {
      /* fall back to plain */
    }
  }
  return { scheme: 'plain', data: Buffer.from(plain, 'utf8').toString('base64') }
}

function decodeSecret(cipher: SecretCipher, stored: StoredSecret): string | null {
  try {
    const buf = Buffer.from(stored.data, 'base64')
    const plain = stored.scheme === 'safeStorage' ? cipher.decrypt(buf) : buf.toString('utf8')
    return plain.trim() === '' ? null : plain
  } catch {
    return null
  }
}

function readEnvCredentials(env: NodeJS.ProcessEnv): GoogleOAuthConfig | null {
  const clientId = env.MIA_GOOGLE_CLIENT_ID?.trim() ?? ''
  if (clientId !== '') {
    return {
      clientId,
      clientSecret: env.MIA_GOOGLE_CLIENT_SECRET?.trim() || null
    }
  }
  const jsonPath = env.MIA_GOOGLE_OAUTH_CLIENT_JSON?.trim() ?? ''
  if (jsonPath === '') return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(jsonPath, 'utf8'))
    const root =
      isRecord(parsed) && isRecord(parsed.installed)
        ? parsed.installed
        : isRecord(parsed) && isRecord(parsed.web)
          ? parsed.web
          : parsed
    if (!isRecord(root)) return null
    const id = typeof root.client_id === 'string' ? root.client_id.trim() : ''
    if (id === '') return null
    const secret = typeof root.client_secret === 'string' ? root.client_secret.trim() : ''
    return { clientId: id, clientSecret: secret === '' ? null : secret }
  } catch {
    return null
  }
}

/**
 * Persists the Google OAuth desktop client credentials in
 * `<userData>/mia-google-auth.json`. Environment variables
 * (`MIA_GOOGLE_CLIENT_ID` / `MIA_GOOGLE_CLIENT_SECRET` or
 * `MIA_GOOGLE_OAUTH_CLIENT_JSON`) take precedence when set. The client secret
 * is encrypted with Electron safeStorage when available and never returned to
 * the renderer.
 */
export class GoogleAuthConfigStore {
  private clientId: string | null = null
  private clientSecret: StoredSecret | undefined
  private loaded = false

  constructor(
    private readonly filePath: string,
    private readonly cipher: SecretCipher,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly bundled: { clientId: string; clientSecret: string } = BUNDLED_GOOGLE_OAUTH
  ) {}

  load(): GoogleAuthConfigState {
    this.loaded = true
    this.clientId = null
    this.clientSecret = undefined
    if (!existsSync(this.filePath)) return this.getState()
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
    } catch {
      this.backupCorrupt()
      return this.getState()
    }
    if (!isRecord(raw) || raw.version !== 1 || typeof raw.clientId !== 'string') {
      this.backupCorrupt()
      return this.getState()
    }
    const clientId = raw.clientId.trim()
    if (clientId === '') {
      this.backupCorrupt()
      return this.getState()
    }
    this.clientId = clientId
    const secret = raw.clientSecret
    if (isRecord(secret) && (secret.scheme === 'safeStorage' || secret.scheme === 'plain')) {
      if (typeof secret.data === 'string' && secret.data !== '') {
        this.clientSecret = { scheme: secret.scheme, data: secret.data }
      }
    }
    return this.getState()
  }

  private ensureLoaded(): void {
    if (!this.loaded) this.load()
  }

  private backupCorrupt(): void {
    try {
      if (existsSync(this.filePath)) {
        writeFileSync(`${this.filePath}.bak`, readFileSync(this.filePath))
      }
    } catch {
      /* ignore backup failure */
    }
    this.clientId = null
    this.clientSecret = undefined
  }

  private envConfig(): GoogleOAuthConfig | null {
    return readEnvCredentials(this.env)
  }

  private bundledConfig(): GoogleOAuthConfig | null {
    const clientId = this.bundled.clientId.trim()
    if (clientId === '') return null
    const clientSecret = this.bundled.clientSecret.trim()
    return { clientId, clientSecret: clientSecret === '' ? null : clientSecret }
  }

  getState(): GoogleAuthConfigState {
    const env = this.envConfig()
    if (env) {
      return {
        clientId: env.clientId,
        hasClientSecret: Boolean(env.clientSecret),
        configured: true,
        source: 'env'
      }
    }
    const bundled = this.bundledConfig()
    if (bundled) {
      return {
        clientId: bundled.clientId,
        hasClientSecret: Boolean(bundled.clientSecret),
        configured: true,
        source: 'bundled'
      }
    }
    this.ensureLoaded()
    return {
      clientId: this.clientId ?? '',
      hasClientSecret: Boolean(this.clientSecret),
      configured: Boolean(this.clientId),
      source: this.clientId ? 'settings' : 'none'
    }
  }

  /** Main-process only: returns the client credentials including the secret. */
  getConfig(): GoogleOAuthConfig {
    const env = this.envConfig()
    if (env) return env
    const bundled = this.bundledConfig()
    if (bundled) return bundled
    this.ensureLoaded()
    return {
      clientId: this.clientId ?? '',
      clientSecret: this.clientSecret ? decodeSecret(this.cipher, this.clientSecret) : null
    }
  }

  save(raw: unknown): SaveGoogleConfigResult {
    const validation = validateGoogleAuthConfigInput(raw)
    if (!validation.ok) return { ok: false, errors: validation.errors }
    if (this.envConfig()) {
      return {
        ok: false,
        errors: [
          {
            field: 'clientId',
            message: 'Google OAuth 設定目前由環境變數管理，請移除環境變數後再於應用程式內修改'
          }
        ]
      }
    }
    if (this.bundledConfig()) {
      return {
        ok: false,
        errors: [
          {
            field: 'clientId',
            message: 'Google OAuth 設定已內建於應用程式，無法在應用程式內修改'
          }
        ]
      }
    }
    this.ensureLoaded()
    const input: GoogleAuthConfigInput = validation.value
    this.clientId = input.clientId
    if (input.clearClientSecret) {
      this.clientSecret = undefined
    } else if (input.clientSecret !== undefined) {
      this.clientSecret = encodeSecret(this.cipher, input.clientSecret)
    }
    this.persist()
    return { ok: true, state: this.getState() }
  }

  persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp`
    const payload: GoogleAuthFile = {
      version: 1,
      clientId: this.clientId ?? '',
      ...(this.clientSecret ? { clientSecret: this.clientSecret } : {})
    }
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.filePath)
  }
}

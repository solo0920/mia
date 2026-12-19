import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { BackendConfigState, FieldError } from '../../shared/types'
import { isRecord, validateBackendConfigInput, validateBackendUrl } from '../../shared/validation'
import type { SecretCipher, StoredSecret } from '../pacs/profiles'

interface BackendFile {
  version: 1
  url: string | null
  token?: StoredSecret
}

export type SaveBackendConfigResult =
  | { ok: true; state: BackendConfigState }
  | { ok: false; errors: FieldError[] }

export interface BackendConnection {
  url: string | null
  token: string | null
}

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

/**
 * Persists the remote backend URL and optional Bearer token in
 * `<userData>/mia-backend.json`. The token is encrypted with Electron
 * safeStorage when available and never leaves the main process except as a
 * `hasToken` / `tokenWeakStorage` DTO flag.
 */
export class BackendConfigStore {
  private url: string | null = null
  private token: StoredSecret | undefined
  private loaded = false

  constructor(
    private readonly filePath: string,
    private readonly cipher: SecretCipher
  ) {}

  load(): BackendConfigState {
    this.loaded = true
    this.url = null
    this.token = undefined
    if (!existsSync(this.filePath)) return this.getState()
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
    } catch {
      this.backupCorrupt()
      return this.getState()
    }
    if (!isRecord(raw) || raw.version !== 1) {
      this.backupCorrupt()
      return this.getState()
    }
    const urlResult = validateBackendUrl(raw.url === undefined ? '' : raw.url)
    if (!urlResult.ok) {
      this.backupCorrupt()
      return this.getState()
    }
    this.url = urlResult.value
    const storedToken = raw.token
    if (isRecord(storedToken) && (storedToken.scheme === 'safeStorage' || storedToken.scheme === 'plain')) {
      if (typeof storedToken.data === 'string' && storedToken.data !== '') {
        this.token = { scheme: storedToken.scheme, data: storedToken.data }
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
    this.url = null
    this.token = undefined
    this.persist()
  }

  private isWeakToken(): boolean {
    if (!this.token) return false
    if (this.token.scheme === 'plain') return true
    try {
      return this.cipher.isWeak?.() === true
    } catch {
      return false
    }
  }

  getState(): BackendConfigState {
    const state: BackendConfigState = {
      url: this.url,
      hasToken: Boolean(this.token)
    }
    if (this.token && this.isWeakToken()) state.tokenWeakStorage = true
    return state
  }

  save(raw: unknown): SaveBackendConfigResult {
    this.ensureLoaded()
    const validation = validateBackendConfigInput(raw)
    if (!validation.ok) return { ok: false, errors: validation.errors }
    const input = validation.value
    this.url = input.url
    if (input.clearToken) {
      this.token = undefined
    } else if (input.token !== undefined) {
      this.token = encodeSecret(this.cipher, input.token)
    }
    this.persist()
    return { ok: true, state: this.getState() }
  }

  /** Main-process only: returns the decrypted token for outbound requests. */
  getConnection(): BackendConnection {
    this.ensureLoaded()
    let token: string | null = null
    if (this.token) {
      try {
        const buf = Buffer.from(this.token.data, 'base64')
        token = this.token.scheme === 'safeStorage' ? this.cipher.decrypt(buf) : buf.toString('utf8')
        if (token.trim() === '') token = null
      } catch {
        token = null
      }
    }
    return { url: this.url, token }
  }

  persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp`
    const payload: BackendFile = {
      version: 1,
      url: this.url,
      ...(this.token ? { token: this.token } : {})
    }
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.filePath)
  }
}

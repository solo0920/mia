import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { FieldError, PacsProfile, PacsProfileInput, PacsProfilesState } from '../../shared/types'
import { isRecord, validatePacsProfileInput } from '../../shared/validation'

export interface SecretCipher {
  /** True when the OS backed encryption (Electron safeStorage) can be used. */
  isAvailable(): boolean
  /** True when encryption is technically available but uses a weak backend. */
  isWeak?(): boolean
  encrypt(plain: string): Buffer
  decrypt(encrypted: Buffer): string
}

export interface StoredSecret {
  scheme: 'safeStorage' | 'plain'
  /** Base64 encoded bytes. */
  data: string
}

export interface StoredPacsProfile {
  id: string
  name: string
  protocol: 'dicomweb' | 'dimse'
  baseUrl?: string
  authType?: 'none' | 'basic' | 'bearer'
  username?: string
  verifyTls?: boolean
  host?: string
  port?: number
  calledAeTitle?: string
  callingAeTitle?: string
  secret?: StoredSecret
  createdAt: string
  updatedAt: string
}

interface PacsFile {
  version: 1
  activeProfileId: string | null
  profiles: StoredPacsProfile[]
}

export type SaveProfileResult =
  | { ok: true; state: PacsProfilesState; profile: PacsProfile }
  | { ok: false; errors: FieldError[] }

function toBase64(buf: Buffer): string {
  return buf.toString('base64')
}

function fromBase64(data: string): Buffer {
  return Buffer.from(data, 'base64')
}

/** Map a stored profile to the renderer DTO. Never includes secret material. */
export function toProfileDto(stored: StoredPacsProfile): PacsProfile {
  const hasSecret = Boolean(stored.secret)
  const dto: PacsProfile = {
    id: stored.id,
    name: stored.name,
    protocol: stored.protocol,
    hasSecret
  }
  if (stored.protocol === 'dicomweb') {
    if (stored.baseUrl !== undefined) dto.baseUrl = stored.baseUrl
    if (stored.authType !== undefined) dto.authType = stored.authType
    if (stored.username !== undefined) dto.username = stored.username
    if (stored.verifyTls !== undefined) dto.verifyTls = stored.verifyTls
    if (hasSecret && stored.secret?.scheme === 'plain') dto.secretWeakStorage = true
  } else {
    if (stored.host !== undefined) dto.host = stored.host
    if (stored.port !== undefined) dto.port = stored.port
    if (stored.calledAeTitle !== undefined) dto.calledAeTitle = stored.calledAeTitle
    if (stored.callingAeTitle !== undefined) dto.callingAeTitle = stored.callingAeTitle
  }
  return dto
}

/**
 * Persists PACS profiles (including encrypted secrets) in
 * `<userData>/mia-pacs.json`. Secrets are encrypted with Electron safeStorage
 * when available and only ever leave this store decrypted for outbound
 * requests; the renderer only ever sees `hasSecret` / `secretWeakStorage`.
 */
export class PacsProfileStore {
  private profiles: StoredPacsProfile[] = []
  private activeProfileId: string | null = null
  private loaded = false

  constructor(
    private readonly filePath: string,
    private readonly cipher: SecretCipher
  ) {}

  load(): PacsProfilesState {
    this.loaded = true
    this.profiles = []
    this.activeProfileId = null
    if (!existsSync(this.filePath)) return this.getState()
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
    } catch {
      this.backupCorrupt()
      return this.getState()
    }
    if (!isRecord(raw) || !Array.isArray(raw.profiles)) {
      this.backupCorrupt()
      return this.getState()
    }
    const profiles: StoredPacsProfile[] = []
    for (const entry of raw.profiles) {
      const parsed = this.parseStored(entry)
      if (parsed) profiles.push(parsed)
    }
    this.profiles = profiles
    const active = typeof raw.activeProfileId === 'string' ? raw.activeProfileId : null
    this.activeProfileId = active && profiles.some((p) => p.id === active) ? active : (profiles[0]?.id ?? null)
    return this.getState()
  }

  private backupCorrupt(): void {
    try {
      if (existsSync(this.filePath)) {
        writeFileSync(`${this.filePath}.bak`, readFileSync(this.filePath))
      }
    } catch {
      /* ignore backup failure */
    }
    this.profiles = []
    this.activeProfileId = null
    this.persist()
  }

  private parseStored(raw: unknown): StoredPacsProfile | null {
    if (!isRecord(raw)) return null
    if (typeof raw.id !== 'string' || raw.id === '') return null
    if (typeof raw.name !== 'string' || raw.name === '') return null
    if (raw.protocol !== 'dicomweb' && raw.protocol !== 'dimse') return null
    const now = new Date().toISOString()
    const profile: StoredPacsProfile = {
      id: raw.id,
      name: raw.name,
      protocol: raw.protocol,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : now
    }
    if (raw.protocol === 'dicomweb') {
      if (typeof raw.baseUrl === 'string') profile.baseUrl = raw.baseUrl
      if (raw.authType === 'none' || raw.authType === 'basic' || raw.authType === 'bearer') profile.authType = raw.authType
      if (typeof raw.username === 'string') profile.username = raw.username
      if (typeof raw.verifyTls === 'boolean') profile.verifyTls = raw.verifyTls
    } else {
      if (typeof raw.host === 'string') profile.host = raw.host
      if (typeof raw.port === 'number' && Number.isFinite(raw.port)) profile.port = raw.port
      if (typeof raw.calledAeTitle === 'string') profile.calledAeTitle = raw.calledAeTitle
      if (typeof raw.callingAeTitle === 'string') profile.callingAeTitle = raw.callingAeTitle
    }
    if (isRecord(raw.secret)) {
      const scheme = raw.secret.scheme
      const data = raw.secret.data
      if ((scheme === 'safeStorage' || scheme === 'plain') && typeof data === 'string' && data !== '') {
        profile.secret = { scheme, data }
      }
    }
    return profile
  }

  private ensureLoaded(): void {
    if (!this.loaded) this.load()
  }

  private isWeakSecret(stored: StoredPacsProfile): boolean {
    if (!stored.secret) return false
    if (stored.secret.scheme === 'plain') return true
    try {
      return this.cipher.isWeak?.() === true
    } catch {
      return false
    }
  }

  private dto(stored: StoredPacsProfile): PacsProfile {
    const dto = toProfileDto(stored)
    if (dto.hasSecret && this.isWeakSecret(stored)) dto.secretWeakStorage = true
    return dto
  }

  getState(): PacsProfilesState {
    this.ensureLoaded()
    return {
      profiles: this.profiles.map((p) => this.dto(p)),
      activeProfileId: this.activeProfileId
    }
  }

  getProfileById(id: string): StoredPacsProfile | undefined {
    this.ensureLoaded()
    return this.profiles.find((p) => p.id === id)
  }

  /**
   * Internal use only: resolve a profile and its plaintext secret for an
   * outbound connection. Never expose the returned secret over IPC or logs.
   */
  getConnection(id: string): { profile: StoredPacsProfile; secret: string | null } | undefined {
    this.ensureLoaded()
    const profile = this.profiles.find((p) => p.id === id)
    if (!profile) return undefined
    let secret: string | null = null
    if (profile.secret) {
      try {
        const buf = fromBase64(profile.secret.data)
        secret = profile.secret.scheme === 'safeStorage' ? this.cipher.decrypt(buf) : buf.toString('utf8')
      } catch {
        secret = null
      }
    }
    return { profile, secret }
  }

  private encodeSecret(plain: string): StoredSecret {
    let useSafe = false
    try {
      useSafe = this.cipher.isAvailable()
    } catch {
      useSafe = false
    }
    if (useSafe) {
      try {
        return { scheme: 'safeStorage', data: toBase64(this.cipher.encrypt(plain)) }
      } catch {
        /* fall back to plain */
      }
    }
    return { scheme: 'plain', data: toBase64(Buffer.from(plain, 'utf8')) }
  }

  saveProfile(raw: unknown, now: Date = new Date()): SaveProfileResult {
    this.ensureLoaded()
    const rawObj = isRecord(raw) ? raw : {}
    const id = typeof rawObj.id === 'string' && rawObj.id.trim() !== '' ? rawObj.id.trim() : undefined
    const existing = id ? this.profiles.find((p) => p.id === id) : undefined
    const validation = validatePacsProfileInput(raw, { hasExistingSecret: Boolean(existing?.secret) })
    if (!validation.ok) return { ok: false, errors: validation.errors }
    const { input, keepExistingSecret } = validation.value
    const timestamp = now.toISOString()
    const idToUse = existing?.id ?? randomUUID()
    const stored: StoredPacsProfile = {
      id: idToUse,
      name: input.name,
      protocol: input.protocol,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp
    }
    if (input.protocol === 'dicomweb') {
      if (input.baseUrl !== undefined) stored.baseUrl = input.baseUrl
      if (input.authType !== undefined) stored.authType = input.authType
      if (input.username !== undefined) stored.username = input.username
      if (input.verifyTls !== undefined) stored.verifyTls = input.verifyTls
      if (input.authType === 'none') {
        // No secret for anonymous profiles.
      } else if (input.secret !== undefined && input.secret !== '') {
        stored.secret = this.encodeSecret(input.secret)
      } else if (keepExistingSecret && existing?.secret) {
        stored.secret = { ...existing.secret }
      }
    } else {
      if (input.host !== undefined) stored.host = input.host
      if (input.port !== undefined) stored.port = input.port
      if (input.calledAeTitle !== undefined) stored.calledAeTitle = input.calledAeTitle
      if (input.callingAeTitle !== undefined) stored.callingAeTitle = input.callingAeTitle
    }

    if (existing) {
      const idx = this.profiles.findIndex((p) => p.id === existing.id)
      this.profiles[idx] = stored
    } else {
      this.profiles.push(stored)
      // A newly created profile becomes the active selection.
      this.activeProfileId = stored.id
    }
    if (this.activeProfileId === null) this.activeProfileId = stored.id
    this.persist()
    return { ok: true, state: this.getState(), profile: this.dto(stored) }
  }

  deleteProfile(id: string): boolean {
    this.ensureLoaded()
    const idx = this.profiles.findIndex((p) => p.id === id)
    if (idx === -1) return false
    this.profiles.splice(idx, 1)
    if (this.activeProfileId === id) {
      this.activeProfileId = this.profiles[0]?.id ?? null
    }
    this.persist()
    return true
  }

  setActiveProfile(id: string | null): boolean {
    this.ensureLoaded()
    if (id !== null && !this.profiles.some((p) => p.id === id)) return false
    this.activeProfileId = id
    this.persist()
    return true
  }

  persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp`
    const payload: PacsFile = {
      version: 1,
      activeProfileId: this.activeProfileId,
      profiles: this.profiles
    }
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.filePath)
  }
}

/** Build a basic auth header value. Kept here so callers never log secrets. */
export function buildAuthHeader(
  authType: PacsProfileInput['authType'],
  username: string | undefined,
  secret: string | null
): Record<string, string> {
  if (!secret) return {}
  if (authType === 'basic') {
    const token = Buffer.from(`${username ?? ''}:${secret}`, 'utf8').toString('base64')
    return { Authorization: `Basic ${token}` }
  }
  if (authType === 'bearer') return { Authorization: `Bearer ${secret}` }
  return {}
}

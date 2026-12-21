import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AccountUser } from '../../shared/types'
import { isRecord } from '../../shared/validation'

interface AccountSessionFile {
  version: 1
  user?: AccountUser
}

function parseAccountUser(raw: unknown): AccountUser | null {
  if (!isRecord(raw)) return null
  if (
    typeof raw.sub !== 'string' ||
    raw.sub.trim() === '' ||
    typeof raw.email !== 'string' ||
    raw.email.trim() === '' ||
    typeof raw.name !== 'string' ||
    raw.name.trim() === ''
  ) {
    return null
  }
  const user: AccountUser = {
    sub: raw.sub,
    email: raw.email,
    name: raw.name
  }
  if (typeof raw.picture === 'string' && raw.picture.trim() !== '') user.picture = raw.picture
  return user
}

/**
 * Persists the current Google account session in `<userData>/mia-account.json`.
 * OAuth tokens are never stored — only the public profile returned by Google.
 */
export class AccountStore {
  private currentUser: AccountUser | null = null
  private loaded = false

  constructor(private readonly filePath: string) {}

  load(): AccountUser | null {
    this.loaded = true
    this.currentUser = null
    if (!existsSync(this.filePath)) return null
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
    } catch {
      this.backupCorrupt()
      return null
    }
    if (!isRecord(raw) || raw.version !== 1) {
      this.backupCorrupt()
      return null
    }
    this.currentUser = parseAccountUser(raw.user)
    return this.getCurrentUser()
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
    this.currentUser = null
  }

  getCurrentUser(): AccountUser | null {
    this.ensureLoaded()
    return this.currentUser ? { ...this.currentUser } : null
  }

  setCurrentUser(user: AccountUser): void {
    this.ensureLoaded()
    this.currentUser = parseAccountUser(user)
    if (!this.currentUser) throw new Error('Google 帳號資料格式無效')
    this.persist()
  }

  clear(): void {
    this.ensureLoaded()
    this.currentUser = null
    this.persist()
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp`
    const payload: AccountSessionFile = {
      version: 1,
      ...(this.currentUser ? { user: this.currentUser } : {})
    }
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.filePath)
  }
}

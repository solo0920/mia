import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BackendConfigStore } from '../../src/main/backend/config-store'
import type { SecretCipher } from '../../src/main/pacs/profiles'
import {
  BACKEND_TOKEN_MAX_LENGTH,
  BACKEND_URL_MAX_LENGTH,
  validateBackendConfigInput,
  validateBackendUrl
} from '../../src/shared/validation'

function makeCipher(options: { available?: boolean; weak?: boolean } = {}): SecretCipher & {
  encrypt: ReturnType<typeof vi.fn>
  decrypt: ReturnType<typeof vi.fn>
} {
  const available = options.available ?? true
  return {
    isAvailable: () => available,
    isWeak: () => options.weak === true,
    encrypt: vi.fn((plain: string) => Buffer.from(`enc:${plain}`, 'utf8')),
    decrypt: vi.fn((buf: Buffer) => buf.toString('utf8').replace(/^enc:/, ''))
  }
}

describe('backend URL & config validation', () => {
  it('accepts http/https URLs, trims trailing slashes and allows clearing with empty string', () => {
    expect(validateBackendUrl('http://x570:8787')).toEqual({ ok: true, value: 'http://x570:8787' })
    expect(validateBackendUrl('https://mia.example.com/backend/')).toEqual({
      ok: true,
      value: 'https://mia.example.com/backend'
    })
    expect(validateBackendUrl('  http://100.64.0.5:8787  ')).toEqual({
      ok: true,
      value: 'http://100.64.0.5:8787'
    })
    expect(validateBackendUrl('')).toEqual({ ok: true, value: null })
    expect(validateBackendUrl('   ')).toEqual({ ok: true, value: null })
  })

  it('rejects invalid URL protocols, malformed URLs, non-strings and oversized values', () => {
    const cases: unknown[] = [
      'ftp://x570:8787',
      'x570:8787',
      'http://',
      'javascript:alert(1)',
      'file:///etc/passwd',
      `https://example.com/${'a'.repeat(BACKEND_URL_MAX_LENGTH)}`
    ]
    for (const value of cases) {
      const res = validateBackendUrl(value)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.errors[0]?.field).toBe('url')
    }
    const nonString = validateBackendUrl(123)
    expect(nonString.ok).toBe(false)
  })

  it('validates config input with token keep/set/clear rules', () => {
    const cleared = validateBackendConfigInput({ url: '' })
    expect(cleared).toEqual({ ok: true, value: { url: null } })

    const token = validateBackendConfigInput({ url: 'http://x570:8787/', token: ' secret-token ' })
    expect(token).toEqual({ ok: true, value: { url: 'http://x570:8787', token: 'secret-token' } })

    // Blank token means "keep existing".
    const keep = validateBackendConfigInput({ url: 'http://x570:8787', token: '   ' })
    expect(keep).toEqual({ ok: true, value: { url: 'http://x570:8787' } })

    const clear = validateBackendConfigInput({ url: 'http://x570:8787', clearToken: true })
    expect(clear).toEqual({ ok: true, value: { url: 'http://x570:8787', clearToken: true } })

    const conflict = validateBackendConfigInput({ url: 'http://x570:8787', token: 'abc', clearToken: true })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.errors[0]?.field).toBe('token')

    const badToken = validateBackendConfigInput({ url: 'http://x570:8787', token: 42 })
    expect(badToken.ok).toBe(false)

    const longToken = validateBackendConfigInput({
      url: 'http://x570:8787',
      token: 'x'.repeat(BACKEND_TOKEN_MAX_LENGTH + 1)
    })
    expect(longToken.ok).toBe(false)

    expect(validateBackendConfigInput(null).ok).toBe(false)
    expect(validateBackendConfigInput({ url: 'ftp://x' }).ok).toBe(false)
  })
})

describe('BackendConfigStore', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mia-backend-config-'))
    file = join(dir, 'mia-backend.json')
  })

  it('starts empty and persists encrypted token without exposing it', () => {
    const cipher = makeCipher()
    const store = new BackendConfigStore(file, cipher)
    expect(store.load()).toEqual({ url: null, hasToken: false })
    expect(store.getConnection()).toEqual({ url: null, token: null })

    const saved = store.save({ url: 'http://x570:8787/', token: 'super-secret-token' })
    expect(saved).toEqual({
      ok: true,
      state: { url: 'http://x570:8787', hasToken: true }
    })
    expect(cipher.encrypt).toHaveBeenCalledWith('super-secret-token')
    expect(store.getState()).toEqual({ url: 'http://x570:8787', hasToken: true })
    expect(JSON.stringify(store.getState())).not.toContain('super-secret-token')
    expect(store.getConnection()).toEqual({ url: 'http://x570:8787', token: 'super-secret-token' })

    const rawText = readFileSync(file, 'utf8')
    expect(rawText).not.toContain('super-secret-token')
    const raw = JSON.parse(rawText)
    expect(raw.version).toBe(1)
    expect(raw.url).toBe('http://x570:8787')
    expect(raw.token.scheme).toBe('safeStorage')
    expect(Buffer.from(raw.token.data, 'base64').toString('utf8')).toBe('enc:super-secret-token')
    expect(existsSync(`${file}.tmp`)).toBe(false)

    // Reload in a fresh store instance.
    const reloaded = new BackendConfigStore(file, cipher)
    expect(reloaded.load()).toEqual({ url: 'http://x570:8787', hasToken: true })
    expect(reloaded.getConnection()).toEqual({ url: 'http://x570:8787', token: 'super-secret-token' })
  })

  it('keeps, replaces and clears tokens; rejects invalid updates without changing stored state', () => {
    const cipher = makeCipher()
    const store = new BackendConfigStore(file, cipher)
    store.load()
    store.save({ url: 'http://x570:8787', token: 'token-1' })

    // Saving a new URL without a token keeps the existing token.
    const changed = store.save({ url: 'https://mia.example.com/' })
    expect(changed).toEqual({
      ok: true,
      state: { url: 'https://mia.example.com', hasToken: true }
    })
    expect(store.getConnection()).toEqual({ url: 'https://mia.example.com', token: 'token-1' })

    // Explicit new token replaces it.
    store.save({ url: 'https://mia.example.com', token: 'token-2' })
    expect(store.getConnection().token).toBe('token-2')

    // Invalid URL is rejected and keeps previous values.
    const invalid = store.save({ url: 'ftp://nope', token: 'token-3' })
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.errors[0]?.field).toBe('url')
    expect(store.getState()).toEqual({ url: 'https://mia.example.com', hasToken: true })
    expect(store.getConnection().token).toBe('token-2')

    // Clearing the token removes it; connection has no token.
    expect(store.save({ url: '', clearToken: true })).toEqual({
      ok: true,
      state: { url: null, hasToken: false }
    })
    expect(store.getConnection()).toEqual({ url: null, token: null })
    const reloaded = new BackendConfigStore(file, cipher)
    expect(reloaded.load()).toEqual({ url: null, hasToken: false })
  })

  it('marks weak storage and falls back to plain scheme when secure storage is unavailable', () => {
    const weakStore = new BackendConfigStore(join(dir, 'weak.json'), makeCipher({ weak: true }))
    weakStore.load()
    weakStore.save({ url: 'http://x570:8787', token: 'weak-token' })
    expect(weakStore.getState()).toEqual({
      url: 'http://x570:8787',
      hasToken: true,
      tokenWeakStorage: true
    })

    const plainFile = join(dir, 'plain.json')
    const plainStore = new BackendConfigStore(plainFile, makeCipher({ available: false }))
    plainStore.load()
    plainStore.save({ url: 'http://x570:8787', token: 'plain-token' })
    expect(plainStore.getState().tokenWeakStorage).toBe(true)
    const raw = JSON.parse(readFileSync(plainFile, 'utf8'))
    expect(raw.token.scheme).toBe('plain')
    expect(Buffer.from(raw.token.data, 'base64').toString('utf8')).toBe('plain-token')
    expect(JSON.stringify(plainStore.getState())).not.toContain('plain-token')
    expect(new BackendConfigStore(plainFile, makeCipher({ available: false })).load().hasToken).toBe(true)
  })

  it('backs up corrupt files and starts from defaults', () => {
    const cipher = makeCipher()
    writeFileSync(file, '{not valid json')
    const store = new BackendConfigStore(file, cipher)
    expect(store.load()).toEqual({ url: null, hasToken: false })
    expect(existsSync(`${file}.bak`)).toBe(true)
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe('{not valid json')
    store.save({ url: 'http://x570:8787' })
    expect(store.getState().url).toBe('http://x570:8787')

    // Invalid stored URL also recovers with backup.
    const file2 = join(dir, 'bad-url.json')
    writeFileSync(file2, JSON.stringify({ version: 1, url: 'ftp://wrong' }))
    const store2 = new BackendConfigStore(file2, cipher)
    expect(store2.load()).toEqual({ url: null, hasToken: false })
    expect(existsSync(`${file2}.bak`)).toBe(true)
  })
})

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { PacsProfileStore, buildAuthHeader, toProfileDto, type SecretCipher } from '../../src/main/pacs/profiles'
import type { PacsProfileInput } from '../../src/shared/types'

function fakeCipher(available = true): SecretCipher {
  return {
    isAvailable: () => available,
    encrypt: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decrypt: (buf) => {
      const text = buf.toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('bad ciphertext')
      return text.slice(4)
    }
  }
}

const dicomwebProfile: PacsProfileInput = {
  name: '院內 PACS',
  protocol: 'dicomweb',
  baseUrl: 'https://pacs.example.org/dicom-web/',
  authType: 'basic',
  username: 'alice',
  secret: 's3cr3t-pass',
  verifyTls: true
}

let dir: string
let file: string
let store: PacsProfileStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mia-pacs-profiles-'))
  file = join(dir, 'mia-pacs.json')
  store = new PacsProfileStore(file, fakeCipher())
})

describe('PacsProfileStore', () => {
  it('starts empty', () => {
    expect(store.load()).toEqual({ profiles: [], activeProfileId: null })
  })

  it('creates a DICOMweb profile, makes it active and persists it', () => {
    const res = store.saveProfile(dicomwebProfile, new Date('2026-01-01T00:00:00Z'))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.profile.hasSecret).toBe(true)
    expect(res.profile.secretWeakStorage).toBeUndefined()
    expect(res.profile.baseUrl).toBe('https://pacs.example.org/dicom-web')
    expect(res.state.activeProfileId).toBe(res.profile.id)
    expect(res.state.profiles).toHaveLength(1)

    // Disk file holds the encrypted secret, never the plaintext password.
    const disk = readFileSync(file, 'utf8')
    expect(disk).not.toContain('s3cr3t-pass')
    expect(disk).not.toContain('alice:s3cr3t-pass')
    const parsed = JSON.parse(disk)
    expect(parsed.profiles[0].secret.scheme).toBe('safeStorage')

    // DTO/state serialisation never leaks secret material.
    const stateJson = JSON.stringify(res.state)
    expect(stateJson).not.toContain('s3cr3t-pass')
    expect(stateJson).not.toContain('"secret"')
    expect(stateJson).not.toContain('enc:')

    // A new store instance (restart) sees the same profile and can decrypt.
    const reopened = new PacsProfileStore(file, fakeCipher())
    const state = reopened.load()
    expect(state.profiles).toHaveLength(1)
    expect(state.activeProfileId).toBe(res.profile.id)
    const conn = reopened.getConnection(res.profile.id)
    expect(conn?.secret).toBe('s3cr3t-pass')
    expect(conn?.profile.baseUrl).toBe('https://pacs.example.org/dicom-web')
  })

  it('rejects invalid input with field errors and leaves existing profiles untouched', () => {
    const created = store.saveProfile(dicomwebProfile)
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const before = store.getState()

    const badUrl = store.saveProfile({ name: 'bad', protocol: 'dicomweb', baseUrl: 'pacs.local/dicom' })
    expect(badUrl.ok).toBe(false)
    if (!badUrl.ok) expect(badUrl.errors.map((e) => e.field)).toContain('baseUrl')

    const badPort = store.saveProfile({
      name: '',
      protocol: 'dimse',
      host: 'pacs.local',
      port: 70000,
      calledAeTitle: 'PACS',
      callingAeTitle: 'MIA'
    })
    expect(badPort.ok).toBe(false)
    if (!badPort.ok) {
      const fields = badPort.errors.map((e) => e.field)
      expect(fields).toContain('name')
      expect(fields).toContain('port')
    }

    // Editing an existing profile with invalid data does not modify it.
    const badEdit = store.saveProfile({ ...dicomwebProfile, id: created.profile.id, baseUrl: 'not-a-url' })
    expect(badEdit.ok).toBe(false)
    expect(store.getState()).toEqual(before)

    const noBearerSecret = store.saveProfile({ name: 'b', protocol: 'dicomweb', baseUrl: 'http://x', authType: 'bearer' })
    expect(noBearerSecret.ok).toBe(false)
    if (!noBearerSecret.ok) expect(noBearerSecret.errors.map((e) => e.field)).toContain('secret')
  })

  it('updates an existing profile and keeps the stored secret when the secret field is blank', () => {
    const created = store.saveProfile(dicomwebProfile)
    if (!created.ok) throw new Error('setup failed')
    const id = created.profile.id

    const updated = store.saveProfile(
      {
        id,
        name: '改名後 PACS',
        protocol: 'dicomweb',
        baseUrl: 'http://127.0.0.1:8042',
        authType: 'basic',
        username: 'alice',
        verifyTls: false
        // secret omitted -> keep existing
      },
      new Date('2026-02-01T00:00:00Z')
    )
    expect(updated.ok).toBe(true)
    if (!updated.ok) return
    expect(updated.profile.id).toBe(id)
    expect(updated.profile.name).toBe('改名後 PACS')
    expect(updated.profile.hasSecret).toBe(true)
    expect(store.getConnection(id)?.secret).toBe('s3cr3t-pass')
    expect(updated.state.profiles).toHaveLength(1)

    // Changing the secret replaces it.
    const rotated = store.saveProfile({ ...dicomwebProfile, id, secret: 'new-token' })
    expect(rotated.ok).toBe(true)
    expect(store.getConnection(id)?.secret).toBe('new-token')

    // Switching to authType none removes the stored secret.
    const anonymous = store.saveProfile({ ...dicomwebProfile, id, authType: 'none' })
    expect(anonymous.ok).toBe(true)
    if (!anonymous.ok) return
    expect(anonymous.profile.hasSecret).toBe(false)
    expect(store.getConnection(id)?.secret).toBeNull()
  })

  it('marks secrets stored without safeStorage as weak but never exposes the value', () => {
    const weak = new PacsProfileStore(file, fakeCipher(false))
    const res = weak.saveProfile({ ...dicomwebProfile, secret: 'plain-token' })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.profile.hasSecret).toBe(true)
    expect(res.profile.secretWeakStorage).toBe(true)
    expect(JSON.stringify(res.state)).not.toContain('plain-token')
    const disk = JSON.parse(readFileSync(file, 'utf8'))
    expect(disk.profiles[0].secret.scheme).toBe('plain')
    expect(JSON.stringify(res.profile)).not.toContain(Buffer.from('plain-token').toString('base64'))
    expect(weak.getConnection(res.profile.id)?.secret).toBe('plain-token')
  })

  it('creates DIMSE profiles without secret fields', () => {
    const res = store.saveProfile({
      name: 'DIMSE PACS',
      protocol: 'dimse',
      host: 'pacs.local',
      port: 11112,
      calledAeTitle: 'PACS',
      callingAeTitle: 'MIA-SCU',
      secret: 'ignored'
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.profile).toMatchObject({
      name: 'DIMSE PACS',
      protocol: 'dimse',
      host: 'pacs.local',
      port: 11112,
      calledAeTitle: 'PACS',
      callingAeTitle: 'MIA-SCU',
      hasSecret: false
    })
    expect(res.profile.baseUrl).toBeUndefined()
    expect(store.getConnection(res.profile.id)?.secret).toBeNull()
  })

  it('switches active profile on create, supports setActiveProfile and falls back on delete', () => {
    const a = store.saveProfile({ ...dicomwebProfile, name: 'A' })
    const b = store.saveProfile({ ...dicomwebProfile, name: 'B', baseUrl: 'http://pacs-b.local' })
    expect(a.ok && b.ok).toBe(true)
    if (!a.ok || !b.ok) return
    expect(b.state.profiles).toHaveLength(2)
    expect(b.state.activeProfileId).toBe(b.profile.id)

    const c = store.saveProfile({
      name: 'C',
      protocol: 'dimse',
      host: '10.0.0.5',
      port: 11112,
      calledAeTitle: 'PACS',
      callingAeTitle: 'MIA'
    })
    expect(c.ok).toBe(true)
    if (!c.ok) return
    const idA = a.profile.id
    const idB = b.profile.id
    const idC = c.profile.id
    expect(c.state.activeProfileId).toBe(idC)
    expect(c.state.profiles.map((p) => p.name)).toEqual(['A', 'B', 'C'])

    expect(store.setActiveProfile('missing')).toBe(false)
    expect(store.setActiveProfile(idA)).toBe(true)
    expect(store.getState().activeProfileId).toBe(idA)
    expect(store.setActiveProfile(null)).toBe(true)
    expect(store.getState().activeProfileId).toBeNull()
    expect(store.setActiveProfile(idA)).toBe(true)

    // Deleting the active profile selects the first remaining profile.
    expect(store.deleteProfile(idA)).toBe(true)
    expect(store.getState().activeProfileId).toBe(idB)
    expect(store.deleteProfile('missing')).toBe(false)
    expect(store.deleteProfile(idB)).toBe(true)
    expect(store.getState().activeProfileId).toBe(idC)
    expect(store.deleteProfile(idC)).toBe(true)
    expect(store.getState()).toEqual({ profiles: [], activeProfileId: null })
    expect(store.getState().activeProfileId).toBeNull()
  })

  it('backs up a corrupt file and recovers with an empty state', () => {
    writeFileSync(file, '{ broken json')
    const state = store.load()
    expect(state).toEqual({ profiles: [], activeProfileId: null })
    expect(existsSync(`${file}.bak`)).toBe(true)
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe('{ broken json')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, activeProfileId: null, profiles: [] })
  })

  it('builds auth headers and DTOs without leaking secrets', () => {
    expect(buildAuthHeader('basic', 'alice', 'pw')).toEqual({
      Authorization: `Basic ${Buffer.from('alice:pw').toString('base64')}`
    })
    expect(buildAuthHeader('bearer', undefined, 'tok')).toEqual({ Authorization: 'Bearer tok' })
    expect(buildAuthHeader('none', 'alice', 'tok')).toEqual({})
    expect(buildAuthHeader('basic', 'alice', null)).toEqual({})

    const dto = toProfileDto({
      id: 'x',
      name: 'n',
      protocol: 'dicomweb',
      baseUrl: 'http://x',
      authType: 'bearer',
      createdAt: 'now',
      updatedAt: 'now',
      secret: { scheme: 'safeStorage', data: Buffer.from('enc:secret').toString('base64') }
    })
    expect(dto.hasSecret).toBe(true)
    expect(dto.secretWeakStorage).toBeUndefined()
    expect(JSON.stringify(dto)).not.toContain('secret"')
    expect(JSON.stringify(dto)).not.toContain('ZW5jOnNlY3JldA==')
  })
})

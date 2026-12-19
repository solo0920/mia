import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { UpdateConfigStore } from '../../src/main/update/config-store'
import { parseCodesignOutput, selectUpdateEngine } from '../../src/main/update/engine'
import { validateUpdateFeedUrl } from '../../src/shared/validation'

describe('validateUpdateFeedUrl', () => {
  it('accepts http/https URLs, trims slashes and allows clearing', () => {
    expect(validateUpdateFeedUrl('https://updates.example.com/mia/')).toEqual({
      ok: true,
      value: 'https://updates.example.com/mia'
    })
    expect(validateUpdateFeedUrl('http://x570:9000')).toEqual({ ok: true, value: 'http://x570:9000' })
    expect(validateUpdateFeedUrl('  ')).toEqual({ ok: true, value: null })
    expect(validateUpdateFeedUrl('')).toEqual({ ok: true, value: null })
  })

  it('rejects invalid protocols, credentials, malformed and non-string inputs', () => {
    for (const bad of ['ftp://updates.example.com', 'updates.example.com', 'https://user:pass@updates.example.com', 'javascript:alert(1)', 42]) {
      const res = validateUpdateFeedUrl(bad)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.errors[0]?.field).toBe('url')
    }
    const tooLong = validateUpdateFeedUrl(`https://example.com/${'a'.repeat(2100)}`)
    expect(tooLong.ok).toBe(false)
  })
})

describe('UpdateConfigStore', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mia-update-config-'))
    file = join(dir, 'mia-update.json')
  })

  it('starts with no feed and persists saved URLs across reloads', () => {
    const store = new UpdateConfigStore(file, {}, join(dir, 'missing-app-update.yml'))
    expect(store.load()).toEqual({ feedUrl: null, source: 'none' })

    const saved = store.save('https://updates.example.com/mia/')
    expect(saved).toEqual({
      ok: true,
      config: { feedUrl: 'https://updates.example.com/mia', source: 'settings' }
    })
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    expect(raw).toEqual({ version: 1, feedUrl: 'https://updates.example.com/mia' })
    expect(existsSync(`${file}.tmp`)).toBe(false)

    const reloaded = new UpdateConfigStore(file, {}, join(dir, 'missing-app-update.yml'))
    expect(reloaded.load()).toEqual({ feedUrl: 'https://updates.example.com/mia', source: 'settings' })
  })

  it('validates URLs and allows clearing the saved value', () => {
    const store = new UpdateConfigStore(file, {})
    store.load()
    const bad = store.save('ftp://bad.example.com')
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.errors[0]?.field).toBe('url')
    expect(store.getConfig()).toEqual({ feedUrl: null, source: 'none' })

    store.save('https://updates.example.com/mia')
    expect(store.save('')).toEqual({ ok: true, config: { feedUrl: null, source: 'none' } })
    expect(JSON.parse(readFileSync(file, 'utf8')).feedUrl).toBeNull()
  })

  it('gives MIA_UPDATE_FEED_URL precedence and makes settings read-only while set', () => {
    const env = { MIA_UPDATE_FEED_URL: 'https://env.example.com/mia/' }
    const store = new UpdateConfigStore(file, env)
    expect(store.load()).toEqual({ feedUrl: 'https://env.example.com/mia', source: 'env' })
    const res = store.save('https://other.example.com/mia')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.errors[0]?.message).toMatch(/MIA_UPDATE_FEED_URL/)
    expect(existsSync(file)).toBe(false)

    // Saved settings still exist underneath and are used once env is removed.
    store.save('')
    const withSaved = new UpdateConfigStore(file, {})
    withSaved.save('https://saved.example.com/mia')
    expect(withSaved.getConfig()).toEqual({ feedUrl: 'https://saved.example.com/mia', source: 'settings' })
    const envOverride = new UpdateConfigStore(file, env)
    envOverride.load()
    expect(envOverride.getConfig()).toEqual({ feedUrl: 'https://env.example.com/mia', source: 'env' })
  })

  it('falls back to the packaged app-update.yml generic feed URL', () => {
    const bundled = join(dir, 'app-update.yml')
    writeFileSync(
      bundled,
      ['provider: generic', 'url: https://bundled.example.com/mia', 'updaterCacheDirName: mia-updater'].join('\n')
    )
    const store = new UpdateConfigStore(file, {}, bundled)
    expect(store.load()).toEqual({ feedUrl: 'https://bundled.example.com/mia', source: 'bundled' })

    // A saved setting overrides the bundled fallback.
    store.save('https://saved.example.com/mia')
    expect(store.getConfig()).toEqual({ feedUrl: 'https://saved.example.com/mia', source: 'settings' })

    writeFileSync(bundled, 'provider: generic\nurl: ftp://invalid\n')
    const fallback = new UpdateConfigStore(join(dir, 'none.json'), {}, bundled)
    expect(fallback.load()).toEqual({ feedUrl: null, source: 'none' })
  })


  it('parses a packaged GitHub publish config into the latest-release download feed', () => {
    const bundled = join(dir, 'app-update.yml')
    writeFileSync(
      bundled,
      [
        'provider: github',
        'owner: example-org',
        'repo: mia-workstation',
        'releaseType: release',
        'updaterCacheDirName: mia-workstation-updater'
      ].join('\n')
    )
    const store = new UpdateConfigStore(file, {}, bundled, () => 'http://100.67.216.108:8787')
    expect(store.load()).toEqual({
      feedUrl: 'https://github.com/example-org/mia-workstation/releases/latest/download',
      source: 'github'
    })

    for (const invalid of [
      'owner: ""\nrepo: mia-workstation',
      'owner: ../bad\nrepo: mia-workstation',
      'owner: example-org\nrepo: "bad/repo"',
      'owner: example-org',
      'repo: mia-workstation'
    ]) {
      writeFileSync(bundled, `provider: github\n${invalid}\n`)
      const fallback = new UpdateConfigStore(join(dir, 'missing.json'), {}, bundled, () => 'http://100.67.216.108:8787')
      expect(fallback.load()).toEqual({
        feedUrl: 'http://100.67.216.108:8787/updates',
        source: 'backend'
      })
    }

    // Environment variable still takes precedence over the packaged GitHub source.
    writeFileSync(bundled, 'provider: github\nowner: example-org\nrepo: mia-workstation\n')
    const envStore = new UpdateConfigStore(file, { MIA_UPDATE_FEED_URL: 'https://env.example.com/mia' }, bundled)
    expect(envStore.load()).toEqual({ feedUrl: 'https://env.example.com/mia', source: 'env' })
  })

  it('ignores a saved legacy x570 /updates URL when packaged with GitHub Releases, but keeps custom overrides', () => {
    const bundled = join(dir, 'app-update.yml')
    writeFileSync(bundled, 'provider: github\nowner: example-org\nrepo: mia-workstation\n')
    const githubFeed = {
      feedUrl: 'https://github.com/example-org/mia-workstation/releases/latest/download',
      source: 'github' as const
    }
    let backendUrl: string | null = 'http://100.67.216.108:8787/'
    const store = new UpdateConfigStore(file, {}, bundled, () => backendUrl)
    store.load()
    expect(store.save('http://100.67.216.108:8787/updates/')).toEqual({
      ok: true,
      config: githubFeed
    })
    expect(store.getConfig()).toEqual(githubFeed)
    expect(JSON.parse(readFileSync(file, 'utf8')).feedUrl).toBe('http://100.67.216.108:8787/updates')

    // Any other saved URL is an intentional override.
    store.save('https://updates.example.com/mia')
    expect(store.getConfig()).toEqual({
      feedUrl: 'https://updates.example.com/mia',
      source: 'settings'
    })

    // If the configured backend changes, the old saved URL is no longer the
    // legacy derived feed and becomes an explicit custom setting.
    backendUrl = 'https://other-backend.example.com'
    expect(store.getConfig()).toEqual({
      feedUrl: 'https://updates.example.com/mia',
      source: 'settings'
    })
  })

  it('falls back to <backendUrl>/updates when no explicit feed is configured', () => {
    let backendUrl: string | null = 'http://100.67.216.108:8787/'
    const store = new UpdateConfigStore(file, {}, join(dir, 'missing-app-update.yml'), () => backendUrl)
    expect(store.load()).toEqual({
      feedUrl: 'http://100.67.216.108:8787/updates',
      source: 'backend'
    })
    backendUrl = 'https://x570.example.com'
    expect(store.getConfig()).toEqual({
      feedUrl: 'https://x570.example.com/updates',
      source: 'backend'
    })
    backendUrl = null
    expect(store.getConfig()).toEqual({ feedUrl: null, source: 'none' })

    // Saved settings override the backend-derived fallback.
    backendUrl = 'http://100.67.216.108:8787'
    store.save('https://updates.example.com/mia')
    expect(store.getConfig()).toEqual({
      feedUrl: 'https://updates.example.com/mia',
      source: 'settings'
    })

    // Invalid backend URL values are ignored safely.
    const bad = new UpdateConfigStore(join(dir, 'bad.json'), {}, undefined, () => 'ftp://wrong')
    expect(bad.load()).toEqual({ feedUrl: null, source: 'none' })
  })

  it('prefers bundled app-update.yml over the backend fallback', () => {
    const bundled = join(dir, 'bundled.yml')
    writeFileSync(bundled, 'provider: generic\nurl: https://bundled.example.com/mia\n')
    const store = new UpdateConfigStore(file, {}, bundled, () => 'http://100.67.216.108:8787')
    expect(store.load()).toEqual({ feedUrl: 'https://bundled.example.com/mia', source: 'bundled' })
  })

  it('backs up corrupt files and starts clean', () => {
    writeFileSync(file, '{broken json')
    const store = new UpdateConfigStore(file, {})
    expect(store.load()).toEqual({ feedUrl: null, source: 'none' })
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe('{broken json')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, feedUrl: null })
  })
})

describe('update engine selection & signature detection', () => {
  it('uses electron-updater only where packaged in-place install is supported', () => {
    expect(selectUpdateEngine({ platform: 'win32', arch: 'x64', isPackaged: true, env: {} })).toEqual({
      kind: 'electron'
    })
    expect(selectUpdateEngine({ platform: 'win32', arch: 'x64', isPackaged: false, env: {} })).toEqual({
      kind: 'manual',
      manualReason: 'not-packaged'
    })
    expect(
      selectUpdateEngine({ platform: 'linux', arch: 'x64', isPackaged: true, env: { APPIMAGE: '/opt/MIA.AppImage' } })
    ).toEqual({ kind: 'electron' })
    expect(
      selectUpdateEngine({ platform: 'linux', arch: 'x64', isPackaged: true, env: {} })
    ).toEqual({ kind: 'manual', manualReason: 'not-appimage' })
    expect(
      selectUpdateEngine({ platform: 'linux', arch: 'x64', isPackaged: false, env: {} })
    ).toEqual({ kind: 'manual', manualReason: 'not-packaged' })
    expect(
      selectUpdateEngine({
        platform: 'darwin',
        arch: 'arm64',
        isPackaged: true,
        env: {},
        isMacDeveloperIdSigned: true
      })
    ).toEqual({ kind: 'electron' })
    expect(
      selectUpdateEngine({
        platform: 'darwin',
        arch: 'arm64',
        isPackaged: true,
        env: {},
        isMacDeveloperIdSigned: false
      })
    ).toEqual({ kind: 'manual', manualReason: 'unsigned-macos' })
    expect(
      selectUpdateEngine({
        platform: 'darwin',
        arch: 'arm64',
        isPackaged: false,
        env: {},
        isMacDeveloperIdSigned: false
      })
    ).toEqual({ kind: 'manual', manualReason: 'not-packaged' })
  })

  it('recognizes only Developer ID Application signatures', () => {
    expect(parseCodesignOutput('Authority=Developer ID Application: Example Corp (ABC123)')).toBe(true)
    expect(parseCodesignOutput('Authority=Apple Development: dev@example.com (XYZ)')).toBe(false)
    expect(parseCodesignOutput('code object is not signed at all')).toBe(false)
    expect(parseCodesignOutput('Authority=Developer ID Application: A')).toBe(true)
  })
})

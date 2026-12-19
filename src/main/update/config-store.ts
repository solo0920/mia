import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { FieldError, UpdateFeedConfig } from '../../shared/types'
import { isRecord, validateUpdateFeedUrl } from '../../shared/validation'

interface UpdateFile {
  version: 1
  feedUrl: string | null
}

export type SaveUpdateConfigResult =
  | { ok: true; config: UpdateFeedConfig }
  | { ok: false; errors: FieldError[] }

function normalizeValidUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  const result = validateUpdateFeedUrl(raw)
  return result.ok ? result.value : null
}

function normalizeGithubSegment(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (value === '' || value.length > 100) return null
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) return null
  return value
}

interface BundledFeed {
  feedUrl: string
  source: 'bundled' | 'github'
}

/**
 * Persists the update feed URL in `<userData>/mia-update.json` and resolves
 * the effective feed configuration in priority order:
 *   1. `MIA_UPDATE_FEED_URL` environment variable
 *   2. saved `mia-update.json`
 *   3. packaged `resources/app-update.yml` generic url or GitHub provider
 *   4. the configured remote backend URL + `/updates` (legacy static hosting)
 *
 * A saved URL equal to `<backendUrl>/updates` is ignored when the packaged
 * source is GitHub Releases, migrating old manually-entered x570 feeds.
 */
export class UpdateConfigStore {
  private feedUrl: string | null = null
  private loaded = false

  constructor(
    private readonly filePath: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly bundledConfigPath?: string,
    private readonly getBackendUrl?: () => string | null
  ) {}

  load(): UpdateFeedConfig {
    this.loaded = true
    this.feedUrl = null
    if (existsSync(this.filePath)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'))
        if (!isRecord(raw) || raw.version !== 1) throw new Error('invalid update config')
        const urlResult = validateUpdateFeedUrl(raw.feedUrl === undefined ? '' : raw.feedUrl)
        if (!urlResult.ok) throw new Error('invalid update feed url')
        this.feedUrl = urlResult.value
      } catch {
        this.backupCorrupt()
      }
    }
    return this.getConfig()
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
    this.feedUrl = null
    this.persistFile()
  }

  private readBundledFeed(): BundledFeed | null {
    if (!this.bundledConfigPath || !existsSync(this.bundledConfigPath)) return null
    try {
      const parsed: unknown = parseYaml(readFileSync(this.bundledConfigPath, 'utf8'))
      if (!isRecord(parsed)) return null
      if (parsed.provider === undefined || parsed.provider === 'generic') {
        if (typeof parsed.url !== 'string') return null
        const url = normalizeValidUrl(parsed.url)
        return url ? { feedUrl: url, source: 'bundled' } : null
      }
      if (parsed.provider === 'github') {
        const owner = normalizeGithubSegment(parsed.owner)
        const repo = normalizeGithubSegment(parsed.repo)
        if (!owner || !repo) return null
        const url = normalizeValidUrl(
          `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest/download`
        )
        return url ? { feedUrl: url, source: 'github' } : null
      }
      return null
    } catch {
      return null
    }
  }

  getConfig(): UpdateFeedConfig {
    const envUrl = normalizeValidUrl(this.env.MIA_UPDATE_FEED_URL)
    if (envUrl) return { feedUrl: envUrl, source: 'env' }
    this.ensureLoaded()
    const bundled = this.readBundledFeed()
    if (this.feedUrl) {
      const legacyBackendFeed = bundled?.source === 'github' ? this.deriveBackendFeedUrl() : null
      // Ignore the old x570 `<backendUrl>/updates` setting so packaged GitHub
      // builds switch to GitHub Releases instead of staying on the legacy feed.
      if (!(bundled?.source === 'github' && legacyBackendFeed !== null && this.feedUrl === legacyBackendFeed)) {
        return { feedUrl: this.feedUrl, source: 'settings' }
      }
    }
    if (bundled) return { feedUrl: bundled.feedUrl, source: bundled.source }
    const derived = this.deriveBackendFeedUrl()
    if (derived) return { feedUrl: derived, source: 'backend' }
    return { feedUrl: null, source: 'none' }
  }

  private deriveBackendFeedUrl(): string | null {
    if (!this.getBackendUrl) return null
    let base: string | null = null
    try {
      base = this.getBackendUrl()
    } catch {
      base = null
    }
    if (typeof base !== 'string') return null
    const trimmed = base.trim().replace(/\/+$/, '')
    if (trimmed === '') return null
    return normalizeValidUrl(`${trimmed}/updates`)
  }

  save(rawUrl: unknown): SaveUpdateConfigResult {
    this.ensureLoaded()
    const envUrl = normalizeValidUrl(this.env.MIA_UPDATE_FEED_URL)
    if (envUrl) {
      return {
        ok: false,
        errors: [
          {
            field: 'url',
            message: '更新來源由環境變數 MIA_UPDATE_FEED_URL 提供，無法在應用程式內修改'
          }
        ]
      }
    }
    const validation = validateUpdateFeedUrl(rawUrl)
    if (!validation.ok) return { ok: false, errors: validation.errors }
    this.feedUrl = validation.value
    this.persistFile()
    return { ok: true, config: this.getConfig() }
  }

  private persistFile(): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp`
    const payload: UpdateFile = { version: 1, feedUrl: this.feedUrl }
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.filePath)
  }
}

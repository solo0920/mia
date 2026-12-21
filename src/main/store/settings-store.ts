import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AppSettings, FieldError, LayoutSettings, ModuleId, RecentItem, RecentItemKind, SettingsUpdate, WindowBounds } from '../../shared/types'
import {
  ASIDE_MAX,
  ASIDE_MIN,
  DEFAULT_LAYOUT,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  SIDE_PANE_MAX,
  SIDE_PANE_MIN,
  clampAsideWidth,
  clampSidePaneWidth
} from '../../shared/layout'
import { DEFAULT_NAV_ORDER, normalizeNavOrder } from '../../shared/nav-order'
import {
  EEG_WINDOW_DEFAULT,
  EEG_WINDOW_MAX,
  EEG_WINDOW_MIN,
  MODULES,
  PACS_TIMEOUT_DEFAULT,
  PACS_TIMEOUT_MAX,
  PACS_TIMEOUT_MIN,
  isFiniteNumber,
  isRecord,
  validateSettingsUpdate
} from '../../shared/validation'

export const MAX_RECENT_ITEMS = 10
export const SETTINGS_VERSION = 1

export function defaultSettings(): AppSettings {
  return {
    version: SETTINGS_VERSION,
    pythonPath: null,
    pacsTimeoutMs: PACS_TIMEOUT_DEFAULT,
    eegDefaultWindowSec: EEG_WINDOW_DEFAULT,
    layout: { ...DEFAULT_LAYOUT },
    windowBounds: null,
    recentItems: [],
    ui: { lastModule: 'openspec', navOrder: [...DEFAULT_NAV_ORDER] }
  }
}

function sanitizeLayout(raw: unknown): LayoutSettings {
  const layout = { ...DEFAULT_LAYOUT }
  if (!isRecord(raw)) return layout
  if (isFiniteNumber(raw.asideWidth)) layout.asideWidth = clampAsideWidth(raw.asideWidth)
  if (isFiniteNumber(raw.sidePaneWidth)) layout.sidePaneWidth = clampSidePaneWidth(raw.sidePaneWidth)
  if (typeof raw.sidePaneCollapsed === 'boolean') layout.sidePaneCollapsed = raw.sidePaneCollapsed
  return layout
}

function sanitizeBounds(raw: unknown): WindowBounds | null {
  if (!isRecord(raw)) return null
  if (!isFiniteNumber(raw.width) || !isFiniteNumber(raw.height)) return null
  const bounds: WindowBounds = {
    width: Math.max(1024, Math.round(raw.width)),
    height: Math.max(640, Math.round(raw.height)),
    maximized: raw.maximized === true
  }
  if (isFiniteNumber(raw.x)) bounds.x = Math.round(raw.x)
  if (isFiniteNumber(raw.y)) bounds.y = Math.round(raw.y)
  return bounds
}

function sanitizeRecent(raw: unknown): RecentItem[] {
  if (!Array.isArray(raw)) return []
  const items: RecentItem[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    if (entry.kind !== 'dicom' && entry.kind !== 'eeg') continue
    if (typeof entry.path !== 'string' || entry.path.trim() === '') continue
    if (typeof entry.label !== 'string' || typeof entry.openedAt !== 'string') continue
    const key = `${entry.kind}:${entry.path}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push({
      id: typeof entry.id === 'string' && entry.id ? entry.id : randomUUID(),
      kind: entry.kind,
      label: entry.label,
      path: entry.path,
      openedAt: entry.openedAt
    })
    if (items.length >= MAX_RECENT_ITEMS) break
  }
  return items
}

export interface ParsedSettings {
  settings: AppSettings
  corrupt: boolean
}

/** Parse raw settings file content into a safe AppSettings object. */
export function parseSettings(raw: unknown): ParsedSettings {
  const settings = defaultSettings()
  if (!isRecord(raw)) return { settings, corrupt: true }
  if (raw.pythonPath !== undefined && raw.pythonPath !== null) {
    if (typeof raw.pythonPath !== 'string') return { settings, corrupt: true }
    if (raw.pythonPath.trim() !== '') settings.pythonPath = raw.pythonPath.trim()
  }
  if (isFiniteNumber(raw.pacsTimeoutMs) && Number.isInteger(raw.pacsTimeoutMs) && raw.pacsTimeoutMs >= PACS_TIMEOUT_MIN && raw.pacsTimeoutMs <= PACS_TIMEOUT_MAX) {
    settings.pacsTimeoutMs = raw.pacsTimeoutMs
  }
  if (isFiniteNumber(raw.eegDefaultWindowSec) && raw.eegDefaultWindowSec >= EEG_WINDOW_MIN && raw.eegDefaultWindowSec <= EEG_WINDOW_MAX) {
    settings.eegDefaultWindowSec = raw.eegDefaultWindowSec
  }
  settings.layout = sanitizeLayout(raw.layout)
  settings.windowBounds = sanitizeBounds(raw.windowBounds)
  settings.recentItems = sanitizeRecent(raw.recentItems)
  if (isRecord(raw.ui)) {
    if (typeof raw.ui.lastModule === 'string' && MODULES.includes(raw.ui.lastModule as ModuleId)) {
      settings.ui.lastModule = raw.ui.lastModule as ModuleId
    }
    settings.ui.navOrder = normalizeNavOrder(raw.ui.navOrder)
  }
  return { settings, corrupt: false }
}

export type UpdateResult = { ok: true; settings: AppSettings } | { ok: false; errors: FieldError[] }

/**
 * Application settings persisted as JSON in the user data directory.
 * Writes are atomic (tmp file + rename) and a corrupt file is backed up.
 */
export class SettingsStore {
  private settings: AppSettings = defaultSettings()
  private warning: string | null = null
  private loaded = false

  constructor(private readonly filePath: string) {}

  get path(): string {
    return this.filePath
  }

  load(): AppSettings {
    this.loaded = true
    this.warning = null
    if (!existsSync(this.filePath)) {
      this.settings = defaultSettings()
      return this.getSettings()
    }
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
    } catch {
      return this.recoverCorrupt('設定檔內容不是合法 JSON')
    }
    const parsed = parseSettings(raw)
    if (parsed.corrupt) {
      return this.recoverCorrupt('設定檔格式無效')
    }
    this.settings = parsed.settings
    return this.getSettings()
  }

  private recoverCorrupt(reason: string): AppSettings {
    const backup = `${this.filePath}.bak`
    try {
      if (existsSync(this.filePath)) {
        try {
          writeFileSync(backup, readFileSync(this.filePath))
        } catch {
          /* ignore backup failure */
        }
      }
    } catch {
      /* ignore */
    }
    this.settings = defaultSettings()
    this.warning = `${reason}，已備份原檔並以預設值啟動。`
    this.persist()
    return this.getSettings()
  }

  getSettings(): AppSettings {
    if (!this.loaded) this.load()
    return structuredClone(this.settings)
  }

  getWarning(): string | null {
    return this.warning
  }

  clearWarning(): void {
    this.warning = null
  }

  /** Validated partial update coming from the renderer. */
  update(patch: unknown): UpdateResult {
    const validation = validateSettingsUpdate(patch)
    if (!validation.ok) return { ok: false, errors: validation.errors }
    this.applyValidated(validation.value)
    this.persist()
    return { ok: true, settings: this.getSettings() }
  }

  private applyValidated(patch: SettingsUpdate): void {
    if (patch.pythonPath !== undefined) this.settings.pythonPath = patch.pythonPath
    if (patch.pacsTimeoutMs !== undefined) this.settings.pacsTimeoutMs = patch.pacsTimeoutMs
    if (patch.eegDefaultWindowSec !== undefined) this.settings.eegDefaultWindowSec = patch.eegDefaultWindowSec
    if (patch.layout) {
      const next = { ...this.settings.layout, ...patch.layout }
      next.asideWidth = clampAsideWidth(next.asideWidth)
      next.sidePaneWidth = clampSidePaneWidth(next.sidePaneWidth)
      this.settings.layout = next
    }
    if (patch.ui?.lastModule) this.settings.ui.lastModule = patch.ui.lastModule
    if (patch.ui?.navOrder) this.settings.ui.navOrder = [...patch.ui.navOrder]
  }

  /** Reset the general app settings (not layout, recents, PACS or window bounds). */
  resetDefaults(): AppSettings {
    this.settings.pythonPath = null
    this.settings.pacsTimeoutMs = PACS_TIMEOUT_DEFAULT
    this.settings.eegDefaultWindowSec = EEG_WINDOW_DEFAULT
    this.persist()
    return this.getSettings()
  }

  setLayout(layout: Partial<LayoutSettings>): void {
    const next = { ...this.settings.layout, ...layout }
    next.asideWidth = clampAsideWidth(next.asideWidth)
    next.sidePaneWidth = clampSidePaneWidth(next.sidePaneWidth)
    this.settings.layout = next
    this.persist()
  }

  setWindowBounds(bounds: WindowBounds | null): void {
    this.settings.windowBounds = bounds
    this.persist()
  }

  setLastModule(moduleId: ModuleId): void {
    this.settings.ui.lastModule = moduleId
    this.persist()
  }

  // -------------------------------------------------------------------------
  // Recent items
  // -------------------------------------------------------------------------

  addRecent(item: { kind: RecentItemKind; label: string; path: string }, now: Date = new Date()): RecentItem[] {
    const path = item.path.trim()
    if (path === '') return this.getSettings().recentItems
    const label = item.label.trim() === '' ? path : item.label.trim()
    const filtered = this.settings.recentItems.filter((r) => !(r.kind === item.kind && r.path === path))
    const next: RecentItem = {
      id: randomUUID(),
      kind: item.kind,
      label,
      path,
      openedAt: now.toISOString()
    }
    this.settings.recentItems = [next, ...filtered].slice(0, MAX_RECENT_ITEMS)
    this.persist()
    return this.getRecentItems()
  }

  removeRecent(id: string): RecentItem[] {
    this.settings.recentItems = this.settings.recentItems.filter((r) => r.id !== id)
    this.persist()
    return this.getRecentItems()
  }

  clearRecent(): RecentItem[] {
    this.settings.recentItems = []
    this.persist()
    return this.getRecentItems()
  }

  /** Return recent items with their `available` flag refreshed from disk. */
  getRecentItems(): RecentItem[] {
    return this.settings.recentItems.map((item) => ({ ...item, available: existsSync(item.path) }))
  }

  getRecentRaw(): RecentItem[] {
    return this.settings.recentItems.map((item) => ({ ...item }))
  }

  persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp`
    const payload = JSON.stringify({ ...this.settings, recentItems: this.settings.recentItems.map(({ available: _a, ...rest }) => rest) }, null, 2)
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.filePath)
  }
}

export { ASIDE_MIN, ASIDE_MAX, SIDE_PANE_MIN, SIDE_PANE_MAX, DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT }

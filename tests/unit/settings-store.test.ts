import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { MAX_RECENT_ITEMS, SettingsStore, defaultSettings } from '../../src/main/store/settings-store'

let dir: string
let file: string
let store: SettingsStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mia-settings-'))
  file = join(dir, 'mia-settings.json')
  store = new SettingsStore(file)
})

describe('SettingsStore', () => {
  it('applies defaults on first launch', () => {
    const s = store.load()
    expect(s).toEqual(defaultSettings())
    expect(s.pythonPath).toBeNull()
    expect(s.pacsTimeoutMs).toBe(10000)
    expect(s.eegDefaultWindowSec).toBe(10)
    expect(store.getWarning()).toBeNull()
  })

  it('persists valid updates atomically and survives restarts', () => {
    store.load()
    const res = store.update({ pacsTimeoutMs: 20000 })
    expect(res.ok).toBe(true)
    expect(existsSync(`${file}.tmp`)).toBe(false)
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    expect(raw.pacsTimeoutMs).toBe(20000)
    const reloaded = new SettingsStore(file).load()
    expect(reloaded.pacsTimeoutMs).toBe(20000)
  })

  it('rejects out-of-range values and keeps the previous value', () => {
    store.load()
    store.update({ pacsTimeoutMs: 15000 })
    const bad = store.update({ pacsTimeoutMs: 50, eegDefaultWindowSec: 120 })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.errors.map((e) => e.field)).toEqual(['pacsTimeoutMs', 'eegDefaultWindowSec'])
    const reloaded = new SettingsStore(file).load()
    expect(reloaded.pacsTimeoutMs).toBe(15000)
    expect(reloaded.eegDefaultWindowSec).toBe(10)
  })

  it('backs up a corrupt settings file and starts with defaults', () => {
    writeFileSync(file, '{ this is not json')
    const s = store.load()
    expect(s).toEqual(defaultSettings())
    expect(store.getWarning()).toContain('預設值')
    expect(existsSync(`${file}.bak`)).toBe(true)
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe('{ this is not json')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(defaultSettings())
  })

  it('treats structurally invalid settings as corrupt', () => {
    writeFileSync(file, JSON.stringify({ pythonPath: 123 }))
    const s = store.load()
    expect(s.pythonPath).toBeNull()
    expect(store.getWarning()).not.toBeNull()
  })

  it('resets only the general settings', () => {
    store.load()
    store.update({ pythonPath: '/opt/python', pacsTimeoutMs: 30000, eegDefaultWindowSec: 20, layout: { asideWidth: 300 }, ui: { lastModule: 'eeg' } })
    store.addRecent({ kind: 'eeg', label: 'a.edf', path: '/tmp/a.edf' })
    const s = store.resetDefaults()
    expect(s.pythonPath).toBeNull()
    expect(s.pacsTimeoutMs).toBe(10000)
    expect(s.eegDefaultWindowSec).toBe(10)
    expect(s.layout.asideWidth).toBe(300)
    expect(s.ui.lastModule).toBe('eeg')
    expect(s.recentItems).toHaveLength(1)
  })

  it('persists nav order and sanitizes invalid entries on load', () => {
    store.load()
    const order = ['eeg', 'openspec', 'acceptance', 'acceptance-records', 'settings', 'home', 'pacs', 'dicom', 'library', 'downloads', 'pytorch']
    const res = store.update({ ui: { navOrder: order } })
    expect(res.ok).toBe(true)
    expect(new SettingsStore(file).load().ui.navOrder).toEqual(order)

    writeFileSync(file, JSON.stringify({ ui: { lastModule: 'eeg', navOrder: ['eeg', 'eeg', 'bogus', 'home'] } }))
    const loaded = new SettingsStore(file).load()
    expect(loaded.ui.navOrder).toEqual([
      'eeg',
      'home',
      'openspec',
      'acceptance',
      'acceptance-records',
      'dicom',
      'pacs',
      'downloads',
      'library',
      'pytorch',
      'settings'
    ])
  })

  it('sanitizes loaded layout and bounds', () => {
    writeFileSync(
      file,
      JSON.stringify({
        layout: { asideWidth: 999, sidePaneWidth: 1, sidePaneCollapsed: 'no' },
        windowBounds: { x: 10, y: 20, width: 500, height: 300, maximized: true }
      })
    )
    const s = new SettingsStore(file).load()
    expect(s.layout).toEqual({ asideWidth: 420, sidePaneWidth: 240, sidePaneCollapsed: false })
    expect(s.windowBounds).toEqual({ x: 10, y: 20, width: 1024, height: 640, maximized: true })
  })
})

describe('recent items', () => {
  it('deduplicates, keeps newest first and caps at 10 items', () => {
    store.load()
    for (let i = 0; i < 12; i++) store.addRecent({ kind: 'dicom', label: `file-${i}`, path: `/data/file-${i}.dcm` })
    let items = store.getSettings().recentItems
    expect(items).toHaveLength(MAX_RECENT_ITEMS)
    expect(items[0].label).toBe('file-11')
    expect(items[items.length - 1].label).toBe('file-2')

    const now = new Date('2026-01-02T03:04:05.000Z')
    store.addRecent({ kind: 'dicom', label: 'file-5', path: '/data/file-5.dcm' }, now)
    items = store.getSettings().recentItems
    expect(items).toHaveLength(MAX_RECENT_ITEMS)
    expect(items[0]).toMatchObject({ label: 'file-5', openedAt: now.toISOString() })
    expect(items.filter((i) => i.path === '/data/file-5.dcm')).toHaveLength(1)
  })

  it('marks missing files as unavailable and supports removal', () => {
    store.load()
    const existing = join(dir, 'exists.dcm')
    writeFileSync(existing, 'x')
    store.addRecent({ kind: 'dicom', label: 'exists', path: existing })
    store.addRecent({ kind: 'eeg', label: 'missing', path: join(dir, 'missing.edf') })
    const items = store.getRecentItems()
    expect(items.find((i) => i.kind === 'eeg')?.available).toBe(false)
    expect(items.find((i) => i.kind === 'dicom')?.available).toBe(true)

    const remaining = store.removeRecent(items[0].id)
    expect(remaining).toHaveLength(1)
    expect(remaining[0].kind).toBe('dicom')

    expect(store.clearRecent()).toEqual([])
    expect(new SettingsStore(file).load().recentItems).toEqual([])
  })
})

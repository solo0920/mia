import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateState } from '../../src/shared/types'
import { UpdateConfigStore } from '../../src/main/update/config-store'
import type { UpdateCheckResult, UpdateEngine, UpdateProgressInfo } from '../../src/main/update/engine'
import { UpdateError } from '../../src/main/update/errors'
import { UpdateService } from '../../src/main/update/update-service'

interface FakeEngine {
  check: ReturnType<typeof vi.fn>
  download: ReturnType<typeof vi.fn>
  install: ReturnType<typeof vi.fn>
  onProgress: ReturnType<typeof vi.fn>
  emitProgress(progress: UpdateProgressInfo): void
}

function makeFakeEngine(): FakeEngine {
  let progressListener: ((progress: UpdateProgressInfo) => void) | null = null
  const engine: FakeEngine = {
    check: vi.fn(),
    download: vi.fn(),
    install: vi.fn(),
    onProgress: vi.fn((listener: (progress: UpdateProgressInfo) => void) => {
      progressListener = listener
      return () => {
        progressListener = null
      }
    }),
    emitProgress(progress) {
      progressListener?.(progress)
    }
  }
  return engine
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeService(options: { feedUrl?: string | null; manualReason?: 'not-packaged' | 'unsigned-macos' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mia-update-service-'))
  const store = new UpdateConfigStore(join(dir, 'mia-update.json'), {}, join(dir, 'missing-app-update.yml'))
  store.load()
  if (options.feedUrl) store.save(options.feedUrl)
  const engine = makeFakeEngine()
  const showItemInFolder = vi.fn()
  const service = new UpdateService({
    engine: engine as unknown as UpdateEngine,
    config: store,
    currentVersion: '0.1.0',
    platform: 'linux',
    arch: 'x64',
    manualReason: options.manualReason ?? 'not-packaged',
    showItemInFolder
  })
  return { dir, store, engine, service, showItemInFolder }
}

const availableInfo = {
  version: '0.2.0',
  releaseNotes: '修正錯誤',
  releaseDate: '2026-02-01T00:00:00.000Z',
  assetUrl: 'https://updates.example.com/mia/app.bin',
  assetName: 'app.bin',
  size: 1000
}

function availableResult(): UpdateCheckResult {
  return { status: 'available', info: availableInfo }
}

describe('UpdateService state machine', () => {
  let harness: ReturnType<typeof makeService>

  beforeEach(() => {
    harness = makeService({ feedUrl: 'https://updates.example.com/mia/' })
  })

  it('starts idle with version, host platform and feed info', () => {
    expect(harness.service.getState()).toEqual({
      status: 'idle',
      currentVersion: '0.1.0',
      platform: 'linux',
      arch: 'x64',
      feed: { feedUrl: 'https://updates.example.com/mia', source: 'settings' }
    })
  })

  it('reports a readable error without calling the engine when no feed URL is configured', async () => {
    const fresh = makeService({ feedUrl: null })
    const events: string[] = []
    fresh.service.onStateChange((state) => events.push(state.status))
    const state = await fresh.service.check()
    expect(state.status).toBe('error')
    expect(state.error).toEqual({
      stage: 'check',
      message: expect.stringContaining('尚未設定更新來源')
    })
    expect(fresh.engine.check).not.toHaveBeenCalled()
    expect(events).toEqual(['error'])
  })

  it('validates feed URLs and rejects changes while downloading', async () => {
    const bad = harness.service.setFeedUrl('ftp://updates.example.com')
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.errors[0]?.field).toBe('url')
    expect(harness.service.getState().feed.feedUrl).toBe('https://updates.example.com/mia')

    const good = harness.service.setFeedUrl('https://other.example.com/mia/')
    expect(good).toEqual({
      ok: true,
      config: { feedUrl: 'https://other.example.com/mia', source: 'settings' }
    })
    expect(harness.service.getState().feed.feedUrl).toBe('https://other.example.com/mia')
    expect(harness.service.getState().status).toBe('idle')

    // While downloading, changing the feed is refused.
    harness.engine.check.mockResolvedValueOnce(availableResult())
    await harness.service.check()
    const pending = deferred<never>()
    harness.engine.download.mockReturnValueOnce(pending.promise)
    void harness.service.download()
    expect(harness.service.getState().status).toBe('downloading')
    const blocked = harness.service.setFeedUrl('https://third.example.com/mia')
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.errors[0]?.message).toContain('下載更新進行中')
    pending.reject(new Error('abort'))
  })

  it('transitions checking → available → up-to-date and dedupes concurrent checks', async () => {
    const events: UpdateState[] = []
    const off = harness.service.onStateChange((state) => events.push(state))
    const pending = deferred<UpdateCheckResult>()
    harness.engine.check.mockReturnValueOnce(pending.promise)

    const first = harness.service.check()
    expect(harness.service.getState().status).toBe('checking')
    expect(harness.engine.check).toHaveBeenCalledWith('0.1.0', 'https://updates.example.com/mia')

    // Busy guard: a second check while checking returns the current state without a new call.
    const second = await harness.service.check()
    expect(second.status).toBe('checking')
    expect(harness.engine.check).toHaveBeenCalledTimes(1)

    pending.resolve(availableResult())
    const available = await first
    expect(available).toMatchObject({
      status: 'available',
      currentVersion: '0.1.0',
      latestVersion: '0.2.0',
      releaseNotes: '修正錯誤',
      releaseDate: '2026-02-01T00:00:00.000Z',
      feed: { feedUrl: 'https://updates.example.com/mia', source: 'settings' }
    })
    expect(events.map((e) => e.status)).toEqual(['checking', 'available'])

    // A new check can report up-to-date.
    harness.engine.check.mockResolvedValueOnce({ status: 'up-to-date' })
    const upToDate = await harness.service.check()
    expect(upToDate.status).toBe('up-to-date')
    expect(upToDate.latestVersion).toBeUndefined()
    expect(upToDate.releaseNotes).toBeUndefined()

    // Engine errors become readable error state with stage 'check'.
    harness.engine.check.mockRejectedValueOnce(new UpdateError('NETWORK', '無法連線至更新來源'))
    const failed = await harness.service.check()
    expect(failed.status).toBe('error')
    expect(failed.error).toEqual({ stage: 'check', message: '無法連線至更新來源' })
    off()
  })

  it('downloads with progress, prompts restart state, opens the download and installs', async () => {
    harness.engine.check.mockResolvedValueOnce(availableResult())
    await harness.service.check()
    const pending = deferred<Awaited<ReturnType<UpdateEngine['download']>>>()
    harness.engine.download.mockReturnValueOnce(pending.promise)
    const events: UpdateState[] = []
    const off = harness.service.onStateChange((state) => events.push(state))

    const downloading = harness.service.download()
    expect(harness.service.getState()).toMatchObject({
      status: 'downloading',
      latestVersion: '0.2.0',
      releaseNotes: '修正錯誤',
      progress: { percent: 0, transferred: 0, total: 1000 }
    })
    harness.engine.emitProgress({ percent: 42.4, transferred: 424, total: 1000 })
    await vi.waitFor(() => expect(harness.service.getState().progress?.percent).toBe(42))
    expect(harness.service.getState().progress).toEqual({ percent: 42, transferred: 424, total: 1000 })

    pending.resolve({
      version: '0.2.0',
      downloadedPath: '/home/user/.config/MIA/updates/0.2.0/app.bin',
      manualInstall: true,
      manualReason: 'not-packaged'
    })
    const downloaded = await downloading
    expect(downloaded).toMatchObject({
      status: 'downloaded',
      latestVersion: '0.2.0',
      downloadedPath: '/home/user/.config/MIA/updates/0.2.0/app.bin',
      manualInstall: true,
      manualReason: 'not-packaged',
      progress: { percent: 100, transferred: 1000, total: 1000 }
    })
    expect(events.map((e) => e.status)).toEqual(['downloading', 'downloading', 'downloaded'])

    // Checking or downloading again while downloaded does not restart the download.
    expect((await harness.service.check()).status).toBe('downloaded')
    expect((await harness.service.download()).status).toBe('downloaded')
    expect(harness.engine.check).toHaveBeenCalledTimes(1)
    expect(harness.engine.download).toHaveBeenCalledTimes(1)

    harness.service.openDownloaded()
    expect(harness.showItemInFolder).toHaveBeenCalledWith('/home/user/.config/MIA/updates/0.2.0/app.bin')

    harness.service.install()
    expect(harness.engine.install).toHaveBeenCalledWith(true)
    off()
  })

  it('retries failed downloads while keeping the available version and release notes', async () => {
    harness.engine.check.mockResolvedValueOnce(availableResult())
    await harness.service.check()
    harness.engine.download.mockRejectedValueOnce(new UpdateError('DOWNLOAD_FAILED', '下載中斷'))
    const failed = await harness.service.download()
    expect(failed).toMatchObject({
      status: 'error',
      latestVersion: '0.2.0',
      releaseNotes: '修正錯誤',
      error: { stage: 'download', message: '下載中斷' }
    })

    harness.engine.download.mockResolvedValueOnce({
      version: '0.2.0',
      downloadedPath: '/tmp/app.bin',
      manualInstall: false
    })
    const retried = await harness.service.download()
    expect(retried.status).toBe('downloaded')
    expect(retried.manualInstall).toBe(false)
    expect(retried.manualReason).toBeUndefined()
    expect(retried.downloadedPath).toBe('/tmp/app.bin')
    harness.service.install()
    expect(harness.engine.install).toHaveBeenCalledWith(false)
  })

  it('ignores late check results after the feed URL changes while checking', async () => {
    const pending = deferred<UpdateCheckResult>()
    harness.engine.check.mockReturnValueOnce(pending.promise)
    const checkPromise = harness.service.check()
    expect(harness.service.getState().status).toBe('checking')

    const saved = harness.service.setFeedUrl('https://new.example.com/mia')
    expect(saved.ok).toBe(true)
    expect(harness.service.getState().status).toBe('idle')
    expect(harness.service.getState().feed.feedUrl).toBe('https://new.example.com/mia')

    pending.resolve(availableResult())
    const state = await checkPromise
    expect(state.status).toBe('idle')
    expect(state.latestVersion).toBeUndefined()
  })

  it('returns cloned state snapshots to callers and listeners', async () => {
    const received: UpdateState[] = []
    harness.service.onStateChange((state) => {
      state.status = 'error'
      received.push(state)
    })
    harness.engine.check.mockResolvedValueOnce({ status: 'up-to-date' })
    const result = await harness.service.check()
    result.status = 'error'
    expect(harness.service.getState().status).toBe('up-to-date')
    expect(received.length).toBeGreaterThan(0)
    expect(harness.service.getState().feed).not.toBe(harness.store.getConfig())
  })

  it('performs silent startup checks without emitting up-to-date, error or unconfigured states', async () => {
    const events: string[] = []
    harness.service.onStateChange((state) => events.push(state.status))

    // Up-to-date stays silent.
    harness.engine.check.mockResolvedValueOnce({ status: 'up-to-date' })
    const upToDate = await harness.service.check({ silent: true })
    expect(upToDate.status).toBe('up-to-date')
    expect(events).toEqual([])

    // Errors stay silent and readable in the stored state.
    harness.engine.check.mockRejectedValueOnce(new UpdateError('NETWORK', '後端離線'))
    const errored = await harness.service.check({ silent: true })
    expect(errored).toMatchObject({
      status: 'error',
      error: { stage: 'check', message: '後端離線' }
    })
    expect(events).toEqual([])

    // No feed URL: silent check does not call the engine or emit anything.
    const fresh = makeService({ feedUrl: null })
    const freshEvents: string[] = []
    fresh.service.onStateChange((state) => freshEvents.push(state.status))
    const idle = await fresh.service.check({ silent: true })
    expect(idle.status).toBe('idle')
    expect(fresh.engine.check).not.toHaveBeenCalled()
    expect(freshEvents).toEqual([])
  })

  it('emits only available results from silent startup checks', async () => {
    const events: string[] = []
    harness.service.onStateChange((state) => events.push(state.status))
    harness.engine.check.mockResolvedValueOnce(availableResult())
    const available = await harness.service.check({ silent: true })
    expect(available.status).toBe('available')
    expect(available.latestVersion).toBe('0.2.0')
    expect(events).toEqual(['available'])
  })

  it('upgrades an in-flight silent check to a visible manual check', async () => {
    const pending = deferred<UpdateCheckResult>()
    harness.engine.check.mockReturnValueOnce(pending.promise)
    const events: string[] = []
    harness.service.onStateChange((state) => events.push(state.status))

    const silentPromise = harness.service.check({ silent: true })
    expect(harness.service.getState().status).toBe('checking')
    expect(events).toEqual([])

    // Menu click while the startup check is still running opens the dialog.
    const manual = await harness.service.check()
    expect(manual.status).toBe('checking')
    expect(events).toEqual(['checking'])

    pending.resolve(availableResult())
    const final = await silentPromise
    expect(final.status).toBe('available')
    expect(events).toEqual(['checking', 'available'])
  })
})

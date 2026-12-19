import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  ElectronUpdaterEngine,
  type ElectronUpdaterLike
} from '../../src/main/update/electron-engine'

class FakeUpdater extends EventEmitter implements ElectronUpdaterLike {
  autoDownload = true
  autoInstallOnAppQuit = true
  allowPrerelease = true
  setFeedURL = vi.fn()
  checkForUpdates = vi.fn(async (): Promise<unknown> => undefined)
  downloadUpdate = vi.fn(async (): Promise<unknown> => undefined)
  quitAndInstall = vi.fn()
}

function makeEngine(timeoutMs?: number) {
  const updater = new FakeUpdater()
  const engine = new ElectronUpdaterEngine({
    updater,
    ...(timeoutMs !== undefined ? { checkTimeoutMs: timeoutMs } : {})
  })
  return { updater, engine }
}

describe('ElectronUpdaterEngine', () => {
  it('configures autoUpdater flags and maps update-available info', async () => {
    const { updater, engine } = makeEngine()
    expect(updater.autoDownload).toBe(false)
    expect(updater.autoInstallOnAppQuit).toBe(false)
    expect(updater.allowPrerelease).toBe(false)

    updater.checkForUpdates.mockImplementationOnce(async () => {
      queueMicrotask(() =>
        updater.emit('update-available', {
          version: '0.2.0',
          releaseNotes: [{ version: '0.2.0', note: '修正錯誤' }],
          releaseDate: '2026-02-01T00:00:00.000Z',
          files: [{ url: 'MIA-Workstation-0.2.0.AppImage', sha512: 'abc==', size: 12345 }]
        })
      )
    })
    const result = await engine.check('0.1.0', 'https://updates.example.com/mia/')
    expect(updater.setFeedURL).toHaveBeenCalledWith({
      provider: 'generic',
      url: 'https://updates.example.com/mia/'
    })
    expect(result).toEqual({
      status: 'available',
      info: {
        version: '0.2.0',
        releaseNotes: '0.2.0: 修正錯誤',
        releaseDate: '2026-02-01T00:00:00.000Z',
        assetName: 'MIA-Workstation-0.2.0.AppImage',
        sha512: 'abc==',
        size: 12345
      }
    })
  })

  it('maps update-not-available to up-to-date and omits setFeedURL for bundled feeds', async () => {
    const { updater, engine } = makeEngine()
    updater.checkForUpdates.mockImplementationOnce(async () => {
      queueMicrotask(() => updater.emit('update-not-available', {}))
    })
    expect(await engine.check('0.1.0', null)).toEqual({ status: 'up-to-date' })
    expect(updater.setFeedURL).not.toHaveBeenCalled()
  })

  it('maps error events and rejected promises to readable UpdateErrors', async () => {
    const { updater, engine } = makeEngine()
    updater.checkForUpdates.mockImplementationOnce(async () => {
      queueMicrotask(() => updater.emit('error', new Error('feed unavailable')))
    })
    const eventError = await engine.check('0.1.0', 'https://updates.example.com/mia').catch((err: unknown) => err)
    expect(eventError).toMatchObject({ code: 'ELECTRON_UPDATER_ERROR' })
    expect(String((eventError as Error).message)).toContain('feed unavailable')

    updater.checkForUpdates.mockRejectedValueOnce(new Error('network down'))
    const rejectError = await engine.check('0.1.0', 'https://updates.example.com/mia').catch((err: unknown) => err)
    expect(rejectError).toMatchObject({ code: 'ELECTRON_UPDATER_ERROR' })
    expect(String((rejectError as Error).message)).toContain('network down')
  })

  it('times out checks that never emit an event', async () => {
    const { engine } = makeEngine(25)
    const err = await engine.check('0.1.0', 'https://updates.example.com/mia').catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'TIMEOUT' })
    expect(String((err as Error).message)).toContain('逾時')
  })

  it('forwards download progress, resolves update-downloaded and calls quitAndInstall', async () => {
    const { updater, engine } = makeEngine()
    updater.downloadUpdate.mockImplementationOnce(async () => {
      queueMicrotask(() => {
        updater.emit('download-progress', { percent: 25.6, transferred: 256, total: 1000 })
        updater.emit('download-progress', { percent: 100, transferred: 1000, total: 1000 })
        updater.emit('update-downloaded', { version: '0.2.0' })
      })
    })
    const progress: Array<{ percent: number; transferred: number; total: number }> = []
    const off = engine.onProgress((p) => progress.push(p))
    const result = await engine.download({ version: '0.2.0', assetName: 'x.zip' })
    off()
    expect(result).toEqual({ version: '0.2.0', downloadedPath: '', manualInstall: false })
    expect(progress).toEqual([
      { percent: 26, transferred: 256, total: 1000 },
      { percent: 100, transferred: 1000, total: 1000 }
    ])
    engine.install()
    expect(updater.quitAndInstall).toHaveBeenCalledWith(false, true)
  })

  it('rejects pending downloads on error events and downloadUpdate rejection', async () => {
    const { updater, engine } = makeEngine()
    updater.downloadUpdate.mockImplementationOnce(async () => {
      queueMicrotask(() => updater.emit('error', 'disk full'))
    })
    const eventErr = await engine.download({ version: '0.2.0' }).catch((e: unknown) => e)
    expect(eventErr).toMatchObject({ code: 'ELECTRON_UPDATER_ERROR' })
    expect(String((eventErr as Error).message)).toContain('disk full')

    updater.downloadUpdate.mockRejectedValueOnce(new Error('cannot write'))
    const rejectErr = await engine.download({ version: '0.2.0' }).catch((e: unknown) => e)
    expect(String((rejectErr as Error).message)).toContain('cannot write')
  })
})

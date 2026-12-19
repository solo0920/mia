import type {
  UpdateCheckInfo,
  UpdateCheckResult,
  UpdateDownloadedResult,
  UpdateEngine,
  UpdateProgressInfo
} from './engine'
import { normalizeReleaseNotes } from './engine'
import { UpdateError } from './errors'

export interface UpdateInfoLike {
  version?: unknown
  releaseNotes?: unknown
  releaseDate?: unknown
  files?: unknown
}

export interface ProgressInfoLike {
  percent?: unknown
  transferred?: unknown
  total?: unknown
}

export interface ElectronUpdaterLike {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  allowPrerelease: boolean
  setFeedURL(options: { provider: 'generic'; url: string }): void
  checkForUpdates(): Promise<unknown>
  downloadUpdate(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
  on(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown
}

/** Lazily load electron-updater's singleton only inside the Electron main process. */
export function createDefaultElectronUpdater(): ElectronUpdaterLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('electron-updater') as { autoUpdater: ElectronUpdaterLike }
  return mod.autoUpdater
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function mapUpdateInfo(raw: unknown): UpdateCheckInfo | null {
  const record = asRecord(raw)
  if (!record) return null
  const version = typeof record.version === 'string' ? record.version.trim() : ''
  if (version === '') return null
  const info: UpdateCheckInfo = { version }
  const notes = normalizeReleaseNotes(record.releaseNotes)
  if (notes !== undefined) info.releaseNotes = notes
  if (typeof record.releaseDate === 'string' && record.releaseDate.trim() !== '') {
    info.releaseDate = record.releaseDate.trim()
  }
  if (Array.isArray(record.files)) {
    const first = record.files.map(asRecord).find((file) => file && typeof file.url === 'string' && file.url !== '')
    if (first) {
      const url = String(first.url)
      const base = url.split('/').pop() ?? ''
      if (base !== '') info.assetName = base
      if (typeof first.sha512 === 'string' && first.sha512 !== '') info.sha512 = first.sha512
      if (typeof first.size === 'number' && Number.isFinite(first.size) && first.size > 0) {
        info.size = Math.round(first.size)
      }
    }
  }
  return info
}

function mapUpdaterError(err: unknown): UpdateError {
  if (err instanceof UpdateError) return err
  const message =
    err instanceof Error && err.message.trim() !== ''
      ? err.message
      : typeof err === 'string' && err.trim() !== ''
        ? err.trim()
        : '更新服務發生未知錯誤'
  return new UpdateError('ELECTRON_UPDATER_ERROR', `更新失敗：${message}`)
}

export interface ElectronUpdaterEngineOptions {
  updater: ElectronUpdaterLike
  checkTimeoutMs?: number
}

interface PendingCheck {
  resolve: (result: UpdateCheckResult) => void
  reject: (err: unknown) => void
  timer: NodeJS.Timeout
}

interface PendingDownload {
  resolve: (result: UpdateDownloadedResult) => void
  reject: (err: unknown) => void
}

/**
 * Wrapper around electron-updater's autoUpdater for packaged platforms where
 * in-place installation is supported (Windows NSIS, Linux AppImage, Developer
 * ID signed macOS).
 */
export class ElectronUpdaterEngine implements UpdateEngine {
  private readonly progressListeners = new Set<(progress: UpdateProgressInfo) => void>()
  private pendingCheck: PendingCheck | null = null
  private pendingDownload: PendingDownload | null = null
  private pendingDownloadInfo: UpdateCheckInfo | null = null

  private readonly handleUpdateAvailable = (raw: unknown): void => {
    const pending = this.pendingCheck
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingCheck = null
    const info = mapUpdateInfo(raw)
    if (!info) pending.reject(new UpdateError('INVALID_RESPONSE', '更新服務回傳的版本資訊無效'))
    else pending.resolve({ status: 'available', info })
  }

  private readonly handleUpdateNotAvailable = (): void => {
    const pending = this.pendingCheck
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingCheck = null
    pending.resolve({ status: 'up-to-date' })
  }

  private readonly handleError = (raw: unknown): void => {
    const error = mapUpdaterError(raw)
    if (this.pendingCheck) {
      const pending = this.pendingCheck
      clearTimeout(pending.timer)
      this.pendingCheck = null
      pending.reject(error)
    }
    if (this.pendingDownload) {
      const pending = this.pendingDownload
      this.pendingDownload = null
      pending.reject(error)
    }
  }

  private readonly handleDownloadProgress = (raw: unknown): void => {
    const record = asRecord(raw)
    if (!record) return
    const percentRaw = typeof record.percent === 'number' && Number.isFinite(record.percent) ? record.percent : 0
    const transferred =
      typeof record.transferred === 'number' && Number.isFinite(record.transferred) ? Math.round(record.transferred) : 0
    const total = typeof record.total === 'number' && Number.isFinite(record.total) ? Math.round(record.total) : 0
    const progress: UpdateProgressInfo = {
      percent: Math.max(0, Math.min(100, Math.round(percentRaw))),
      transferred,
      total
    }
    for (const listener of [...this.progressListeners]) {
      try {
        listener(progress)
      } catch {
        /* listener errors must not break updates */
      }
    }
  }

  private readonly handleUpdateDownloaded = (raw: unknown): void => {
    const pending = this.pendingDownload
    if (!pending) return
    this.pendingDownload = null
    const info = mapUpdateInfo(raw) ?? this.pendingDownloadInfo
    const version = info?.version ?? '0.0.0'
    const result: UpdateDownloadedResult = {
      version,
      downloadedPath: '',
      manualInstall: false
    }
    pending.resolve(result)
  }

  constructor(private readonly options: ElectronUpdaterEngineOptions) {
    const updater = options.updater
    updater.autoDownload = false
    updater.autoInstallOnAppQuit = false
    updater.allowPrerelease = false
    updater.on('update-available', this.handleUpdateAvailable as (...args: unknown[]) => void)
    updater.on('update-not-available', this.handleUpdateNotAvailable as (...args: unknown[]) => void)
    updater.on('error', this.handleError as (...args: unknown[]) => void)
    updater.on('download-progress', this.handleDownloadProgress as (...args: unknown[]) => void)
    updater.on('update-downloaded', this.handleUpdateDownloaded as (...args: unknown[]) => void)
  }

  onProgress(listener: (progress: UpdateProgressInfo) => void): () => void {
    this.progressListeners.add(listener)
    return () => {
      this.progressListeners.delete(listener)
    }
  }

  check(_currentVersion: string, feedUrl: string | null): Promise<UpdateCheckResult> {
    const timeoutMs = this.options.checkTimeoutMs ?? 30000
    return new Promise<UpdateCheckResult>((resolve, reject) => {
      if (this.pendingCheck) {
        clearTimeout(this.pendingCheck.timer)
        this.pendingCheck.reject(new UpdateError('CANCELLED', '已開始新的更新檢查'))
        this.pendingCheck = null
      }
      let settled = false
      const entry: PendingCheck = {
        resolve: (result) => {
          if (settled) return
          settled = true
          resolve(result)
        },
        reject: (err) => {
          if (settled) return
          settled = true
          reject(err)
        },
        timer: setTimeout(() => {
          if (this.pendingCheck === entry) {
            this.pendingCheck = null
            entry.reject(new UpdateError('TIMEOUT', '檢查更新逾時'))
          }
        }, timeoutMs)
      }
      this.pendingCheck = entry
      try {
        if (feedUrl) this.options.updater.setFeedURL({ provider: 'generic', url: feedUrl })
      } catch (err) {
        this.pendingCheck = null
        clearTimeout(entry.timer)
        entry.reject(mapUpdaterError(err))
        return
      }
      Promise.resolve()
        .then(() => this.options.updater.checkForUpdates())
        .catch((err: unknown) => {
          if (this.pendingCheck === entry) {
            this.pendingCheck = null
            clearTimeout(entry.timer)
            entry.reject(mapUpdaterError(err))
          }
        })
    })
  }

  download(info: UpdateCheckInfo): Promise<UpdateDownloadedResult> {
    this.pendingDownloadInfo = info
    return new Promise<UpdateDownloadedResult>((resolve, reject) => {
      if (this.pendingDownload) {
        this.pendingDownload.reject(new UpdateError('CANCELLED', '已開始新的更新下載'))
        this.pendingDownload = null
      }
      let settled = false
      const entry: PendingDownload = {
        resolve: (result) => {
          if (settled) return
          settled = true
          resolve(result)
        },
        reject: (err) => {
          if (settled) return
          settled = true
          reject(err)
        }
      }
      this.pendingDownload = entry
      Promise.resolve()
        .then(() => this.options.updater.downloadUpdate())
        .catch((err: unknown) => {
          if (this.pendingDownload === entry) {
            this.pendingDownload = null
            entry.reject(mapUpdaterError(err))
          }
        })
    })
  }

  install(): void {
    this.options.updater.quitAndInstall(false, true)
  }

  dispose(): void {
    if (this.pendingCheck) {
      clearTimeout(this.pendingCheck.timer)
      this.pendingCheck.reject(new UpdateError('DISPOSED', '更新服務已關閉'))
      this.pendingCheck = null
    }
    const remove = this.options.updater.removeListener
    if (typeof remove === 'function') {
      remove.call(this.options.updater, 'update-available', this.handleUpdateAvailable as (...args: unknown[]) => void)
      remove.call(this.options.updater, 'update-not-available', this.handleUpdateNotAvailable as (...args: unknown[]) => void)
      remove.call(this.options.updater, 'error', this.handleError as (...args: unknown[]) => void)
      remove.call(this.options.updater, 'download-progress', this.handleDownloadProgress as (...args: unknown[]) => void)
      remove.call(this.options.updater, 'update-downloaded', this.handleUpdateDownloaded as (...args: unknown[]) => void)
    }
  }
}

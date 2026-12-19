import type {
  UpdateErrorInfo,
  UpdateFeedConfig,
  UpdateManualReason,
  UpdateProgress,
  UpdateState
} from '../../shared/types'
import type { UpdateConfigStore, SaveUpdateConfigResult } from './config-store'
import type { UpdateCheckInfo, UpdateEngine } from './engine'

export interface UpdateServiceOptions {
  engine: UpdateEngine
  config: UpdateConfigStore
  currentVersion: string
  platform: NodeJS.Platform
  arch: string
  manualReason?: UpdateManualReason
  showItemInFolder: (path: string) => void
}

type StateCore = Pick<UpdateState, 'currentVersion' | 'platform' | 'arch' | 'feed'>

/**
 * Orchestrates the update state machine independently of Electron/UI:
 * `idle → checking → up-to-date | available → downloading → downloaded | error`.
 * Network and filesystem work happens in the injected engine; state changes
 * are broadcast to subscribers and returned from every action.
 */
export class UpdateService {
  private state: UpdateState
  private availableInfo: UpdateCheckInfo | null = null
  private readonly listeners = new Set<(state: UpdateState) => void>()
  private readonly unsubscribeProgress: () => void
  private seq = 0
  private disposed = false
  /** True while an in-flight check was started in silent/startup mode. */
  private pendingCheckSilent = false

  constructor(private readonly options: UpdateServiceOptions) {
    this.state = {
      status: 'idle',
      currentVersion: options.currentVersion,
      platform: options.platform,
      arch: options.arch,
      feed: options.config.getConfig()
    }
    this.unsubscribeProgress = options.engine.onProgress((progress) => {
      if (this.state.status !== 'downloading') return
      const next: UpdateState = {
        ...this.state,
        progress: {
          percent: Math.max(0, Math.min(100, Math.round(progress.percent))),
          transferred: progress.transferred,
          total: progress.total
        },
        feed: this.options.config.getConfig()
      }
      this.emit(next)
    })
  }

  private core(): StateCore {
    return {
      currentVersion: this.options.currentVersion,
      platform: this.options.platform,
      arch: this.options.arch,
      feed: this.options.config.getConfig()
    }
  }

  private clone(state: UpdateState): UpdateState {
    const copy: UpdateState = { ...state, feed: { ...state.feed } }
    if (state.progress) copy.progress = { ...state.progress }
    if (state.error) copy.error = { ...state.error }
    return copy
  }

  private emit(next: UpdateState): void {
    this.state = next
    const snapshot = this.clone(next)
    for (const listener of [...this.listeners]) {
      try {
        listener(this.clone(snapshot))
      } catch {
        /* listener errors must not break updates */
      }
    }
  }

  private build(extra: Partial<UpdateState>): UpdateState {
    return { ...this.core(), ...extra } as UpdateState
  }

  getState(): UpdateState {
    return this.clone(this.state)
  }

  onStateChange(listener: (state: UpdateState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private setError(stage: UpdateErrorInfo['stage'], message: string, extra: Partial<UpdateState> = {}): void {
    this.emit(this.build({ ...extra, status: 'error', error: { stage, message } }))
  }

  async check(options: { silent?: boolean } = {}): Promise<UpdateState> {
    if (this.disposed) return this.getState()
    const silent = options.silent === true
    if (this.state.status === 'checking' || this.state.status === 'downloading' || this.state.status === 'downloaded') {
      // A manual check while a silent startup check is in flight opens the
      // dialog immediately and upgrades the pending result to non-silent.
      if (!silent && this.state.status === 'checking' && this.pendingCheckSilent) {
        this.pendingCheckSilent = false
        this.emit(this.state)
      }
      return this.getState()
    }
    const feed = this.options.config.getConfig()
    if (!feed.feedUrl) {
      this.availableInfo = null
      this.pendingCheckSilent = false
      this.seq += 1
      if (silent) {
        // Startup checks stay completely silent when no update source exists.
        this.state = this.build({ status: 'idle' })
        return this.getState()
      }
      this.setError('check', '尚未設定更新來源 URL，請先設定更新來源網址（例如 GitHub Releases）。')
      return this.getState()
    }
    const mySeq = ++this.seq
    this.availableInfo = null
    this.pendingCheckSilent = silent
    const checking = this.build({ status: 'checking' })
    if (silent) this.state = checking
    else this.emit(checking)
    try {
      const result = await this.options.engine.check(this.options.currentVersion, feed.feedUrl)
      if (mySeq !== this.seq) return this.getState()
      const staySilent = silent && this.pendingCheckSilent
      this.pendingCheckSilent = false
      if (result.status === 'up-to-date') {
        this.availableInfo = null
        const next = this.build({ status: 'up-to-date' })
        if (staySilent) this.state = next
        else this.emit(next)
        return this.getState()
      }
      this.availableInfo = result.info
      const extra: Partial<UpdateState> = {
        status: 'available',
        latestVersion: result.info.version
      }
      if (result.info.releaseNotes !== undefined) extra.releaseNotes = result.info.releaseNotes
      if (result.info.releaseDate !== undefined) extra.releaseDate = result.info.releaseDate
      // New versions always notify, even after a silent startup check.
      this.emit(this.build(extra))
      return this.getState()
    } catch (err) {
      if (mySeq !== this.seq) return this.getState()
      const staySilent = silent && this.pendingCheckSilent
      this.pendingCheckSilent = false
      this.availableInfo = null
      const message = err instanceof Error && err.message.trim() !== '' ? err.message : '檢查更新失敗'
      if (staySilent) {
        this.state = this.build({ status: 'error', error: { stage: 'check', message } })
      } else {
        this.setError('check', message)
      }
      return this.getState()
    }
  }

  async download(): Promise<UpdateState> {
    if (this.disposed) return this.getState()
    if (this.state.status === 'downloading' || this.state.status === 'downloaded') return this.getState()
    const isDownloadRetry = this.state.status === 'error' && this.state.error?.stage === 'download'
    const info = this.availableInfo
    if ((this.state.status !== 'available' && !isDownloadRetry) || !info) {
      return this.getState()
    }
    const feed = this.options.config.getConfig()
    if (!feed.feedUrl) {
      this.setError('download', '尚未設定更新來源 URL，請先設定更新來源網址（例如 GitHub Releases）。', {
        latestVersion: info.version,
        ...(info.releaseNotes !== undefined ? { releaseNotes: info.releaseNotes } : {})
      })
      return this.getState()
    }
    const mySeq = this.seq
    const pendingExtra: Partial<UpdateState> = {
      status: 'downloading',
      latestVersion: info.version,
      progress: { percent: 0, transferred: 0, total: info.size ?? 0 }
    }
    if (info.releaseNotes !== undefined) pendingExtra.releaseNotes = info.releaseNotes
    if (info.releaseDate !== undefined) pendingExtra.releaseDate = info.releaseDate
    this.emit(this.build(pendingExtra))
    try {
      const result = await this.options.engine.download(info)
      if (mySeq !== this.seq) return this.getState()
      const extra: Partial<UpdateState> = {
        status: 'downloaded',
        latestVersion: result.version,
        downloadedPath: result.downloadedPath,
        manualInstall: result.manualInstall,
        progress: { percent: 100, transferred: info.size ?? 0, total: info.size ?? 0 }
      }
      const reason = result.manualReason ?? (result.manualInstall ? this.options.manualReason : undefined)
      if (reason !== undefined) extra.manualReason = reason
      if (info.releaseNotes !== undefined) extra.releaseNotes = info.releaseNotes
      if (info.releaseDate !== undefined) extra.releaseDate = info.releaseDate
      this.emit(this.build(extra))
      return this.getState()
    } catch (err) {
      if (mySeq !== this.seq) return this.getState()
      const message = err instanceof Error && err.message.trim() !== '' ? err.message : '下載更新失敗'
      this.setError('download', message, {
        latestVersion: info.version,
        ...(info.releaseNotes !== undefined ? { releaseNotes: info.releaseNotes } : {})
      })
      return this.getState()
    }
  }

  install(): UpdateState {
    if (this.disposed) return this.getState()
    if (this.state.status !== 'downloaded') return this.getState()
    try {
      this.options.engine.install(this.state.manualInstall === true)
    } catch (err) {
      const message = err instanceof Error && err.message.trim() !== '' ? err.message : '重新啟動失敗'
      this.setError('install', message, {
        latestVersion: this.state.latestVersion,
        downloadedPath: this.state.downloadedPath,
        ...(this.state.manualInstall !== undefined ? { manualInstall: this.state.manualInstall } : {}),
        ...(this.state.manualReason !== undefined ? { manualReason: this.state.manualReason } : {})
      })
    }
    return this.getState()
  }

  openDownloaded(): UpdateState {
    const path = this.state.downloadedPath
    if (this.state.status === 'downloaded' && typeof path === 'string' && path !== '') {
      try {
        this.options.showItemInFolder(path)
      } catch {
        /* ignore shell failures */
      }
    }
    return this.getState()
  }

  setFeedUrl(rawUrl: unknown): SaveUpdateConfigResult {
    if (this.disposed) {
      return { ok: false, errors: [{ field: 'url', message: '更新服務已關閉' }] }
    }
    if (this.state.status === 'downloading') {
      return {
        ok: false,
        errors: [{ field: 'url', message: '下載更新進行中，無法變更更新來源 URL' }]
      }
    }
    const result = this.options.config.save(rawUrl)
    if (!result.ok) return result
    this.seq += 1
    this.pendingCheckSilent = false
    this.availableInfo = null
    this.emit(this.build({ status: 'idle' }))
    return { ok: true, config: this.getConfigSnapshot() }
  }

  getConfigSnapshot(): UpdateFeedConfig {
    return { ...this.options.config.getConfig() }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeProgress()
    this.listeners.clear()
  }
}

export type { UpdateProgress }

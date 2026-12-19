import { useEffect } from 'react'
import type { UpdateManualReason } from '../../../shared/types'
import { useAppStore } from '../store/app-store'
import { useUpdateStore } from '../store/update-store'

const PLATFORM_LABELS: Record<string, string> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux'
}

export function platformDisplayName(platform: string, arch: string): string {
  const name = PLATFORM_LABELS[platform] ?? platform
  const archLabel =
    arch === 'x64'
      ? 'x64'
      : arch === 'arm64'
        ? 'arm64'
        : arch === 'ia32'
          ? 'ia32'
          : arch
  return archLabel ? `${name} (${archLabel})` : name
}

function manualGuidance(reason: UpdateManualReason | undefined): string {
  switch (reason) {
    case 'unsigned-macos':
      return 'macOS 未簽章版本無法自動安裝更新：請按「開啟下載位置」，解壓縮下載的 zip 並將 MIA Workstation.app 拖曳替換「應用程式」內的舊版本，然後重新啟動應用程式。'
    case 'not-appimage':
      return '目前不是 AppImage 執行環境，無法自動替換：請按「開啟下載位置」，以新檔案替換目前的應用程式後再重新啟動。'
    default:
      return '開發／未封裝模式不會自動安裝更新：請按「開啟下載位置」，依需要手動套用下載的檔案，然後重新啟動應用程式。'
  }
}

function formatBytes(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return '0 B'
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${Math.round(value)} B`
}

export function UpdateDialog(): React.JSX.Element | null {
  const state = useUpdateStore((s) => s.state)
  const open = useUpdateStore((s) => s.dialogOpen)
  const feedDraft = useUpdateStore((s) => s.feedDraft)
  const feedError = useUpdateStore((s) => s.feedError)
  const savingFeed = useUpdateStore((s) => s.savingFeed)
  const acting = useUpdateStore((s) => s.acting)
  const closeDialog = useUpdateStore((s) => s.closeDialog)
  const download = useUpdateStore((s) => s.download)
  const install = useUpdateStore((s) => s.install)
  const openDownloaded = useUpdateStore((s) => s.openDownloaded)
  const openCheck = useUpdateStore((s) => s.openCheck)
  const setFeedDraft = useUpdateStore((s) => s.setFeedDraft)
  const saveFeedUrl = useUpdateStore((s) => s.saveFeedUrl)
  const hydrated = useAppStore((s) => s.hydrated)

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        closeDialog()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, closeDialog])

  if (!open || !state) return null

  const status = state.status
  const currentVersion = state.currentVersion || '未知'
  const latestVersion = state.latestVersion
  const platformLabel = platformDisplayName(state.platform, state.arch)
  const feed = state.feed
  const feedIsEnv = feed.source === 'env'
  const busy = acting || savingFeed

  return (
    <div className="modal-backdrop" role="presentation">
      <div
        className="update-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-dialog-title"
        data-status={status}
      >
        <div className="update-dialog-header">
          <h2 id="update-dialog-title">檢查更新</h2>
          <button
            type="button"
            className="update-dialog-close"
            aria-label="關閉更新對話框"
            onClick={closeDialog}
          >
            ×
          </button>
        </div>

        <div className="update-dialog-meta muted small">
          <span>目前版本 v{currentVersion}</span>
          <span>主機：{platformLabel}</span>
        </div>

        <div className="update-dialog-body">
          {status === 'idle' ? (
            <p className="muted">尚未開始檢查更新。</p>
          ) : null}

          {status === 'checking' ? (
            <p role="status" className="update-status-text">
              檢查更新中…
            </p>
          ) : null}

          {status === 'up-to-date' ? (
            <div role="status" className="update-status-block update-success">
              <h3>已是最新版本</h3>
              <p>目前版本 v{currentVersion} 已是最新版本，不需要更新。</p>
            </div>
          ) : null}

          {status === 'available' ? (
            <div role="status" className="update-status-block">
              <h3>發現新版本 v{latestVersion ?? '未知'}</h3>
              <p className="muted small">目前版本 v{currentVersion}</p>
              {state.releaseNotes ? (
                <pre className="update-release-notes">{state.releaseNotes}</pre>
              ) : null}
              {state.releaseDate ? (
                <p className="muted small">發佈日期：{state.releaseDate}</p>
              ) : null}
              <div className="form-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => void download()}
                >
                  {acting ? '準備下載…' : '立即更新'}
                </button>
                <button type="button" className="btn" onClick={closeDialog} disabled={busy}>
                  稍後
                </button>
              </div>
            </div>
          ) : null}

          {status === 'downloading' ? (
            <div role="status" className="update-status-block">
              <h3>正在下載更新… {state.progress?.percent ?? 0}%</h3>
              <div
                className="update-progress"
                role="progressbar"
                aria-label="更新下載進度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={state.progress?.percent ?? 0}
              >
                <div
                  className="update-progress-fill"
                  style={{ width: `${Math.max(0, Math.min(100, state.progress?.percent ?? 0))}%` }}
                />
              </div>
              <p className="muted small">
                {formatBytes(state.progress?.transferred)} / {formatBytes(state.progress?.total)}
                {' · '}可關閉此視窗，下載會繼續進行。
              </p>
            </div>
          ) : null}

          {status === 'downloaded' ? (
            <div role="status" className="update-status-block update-success">
              <h3>下載完成（v{latestVersion ?? currentVersion}）</h3>
              {state.manualInstall ? (
                <>
                  <p>{manualGuidance(state.manualReason)}</p>
                  <div className="form-actions">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void openDownloaded()}
                    >
                      開啟下載位置
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy}
                      onClick={() => void install()}
                    >
                      重新啟動
                    </button>
                    <button type="button" className="btn" onClick={closeDialog}>
                      稍後
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p>更新已下載完成，請重新啟動應用程式以完成更新。</p>
                  <div className="form-actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy}
                      onClick={() => void install()}
                    >
                      立即重新啟動
                    </button>
                    <button type="button" className="btn" onClick={closeDialog}>
                      稍後
                    </button>
                  </div>
                </>
              )}
            </div>
          ) : null}

          {status === 'error' ? (
            <div role="alert" className="update-status-block update-error">
              <h3>更新失敗</h3>
              <p>{state.error?.message ?? '發生未預期的更新錯誤'}</p>
              <div className="form-actions">
                {state.error?.stage === 'download' && latestVersion ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy}
                    onClick={() => void download()}
                  >
                    重試下載
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy}
                    onClick={() => void openCheck()}
                  >
                    重試
                  </button>
                )}
                <button type="button" className="btn" onClick={closeDialog}>
                  關閉
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <section className="update-feed-section" aria-label="更新來源設定">
          <h3>更新來源</h3>
          {feedIsEnv ? (
            <>
              <p className="muted small">
                由環境變數 <code>MIA_UPDATE_FEED_URL</code> 提供（唯讀）
              </p>
              <p className="mono small break-all">{feed.feedUrl ?? '—'}</p>
            </>
          ) : (
            <>
              <p className="muted small">
                {feed.source === 'settings'
                  ? '目前使用應用程式內儲存的更新來源。'
                  : feed.source === 'bundled'
                    ? '目前使用封裝內建的更新來源，可在此以自訂 URL 覆蓋。'
                    : feed.source === 'github'
                      ? '目前使用封裝內建的 GitHub Releases 更新來源，可在此以自訂 URL 覆蓋。'
                      : feed.source === 'backend'
                        ? '目前自動使用遠端後端（x570）的 /updates 目錄，可在此以自訂 URL 覆蓋。'
                        : '尚未設定更新來源，請輸入 GitHub Releases 的更新來源 URL，或放有 latest*.yml 的目錄。'}
              </p>
              <label className="field">
                <span>更新來源 URL</span>
                <input
                  type="text"
                  aria-label="更新來源 URL"
                  placeholder="https://github.com/<owner>/<repo>/releases/latest/download"
                  value={feedDraft}
                  disabled={savingFeed}
                  aria-invalid={Boolean(feedError)}
                  onChange={(e) => setFeedDraft(e.target.value)}
                />
                {feedError ? (
                  <span className="field-error" role="alert">
                    {feedError}
                  </span>
                ) : null}
              </label>
              <div className="form-actions">
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={savingFeed || busy}
                  onClick={() => void saveFeedUrl()}
                >
                  {savingFeed ? '儲存中…' : '儲存並檢查'}
                </button>
                {!hydrated ? <span className="muted small">正在載入應用程式資訊…</span> : null}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  )
}

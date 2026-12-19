import { useEffect, useState } from 'react'
import { diagnosticText, resolveAboutInfo } from '../lib/diagnostics'
import { getMia } from '../lib/mia'
import { useAppStore } from '../store/app-store'

export function AboutDialog(): React.JSX.Element | null {
  const open = useAppStore((s) => s.aboutOpen)
  const appInfo = useAppStore((s) => s.appInfo)
  const snapshot = useAppStore((s) => s.snapshot)
  const setAboutOpen = useAppStore((s) => s.setAboutOpen)
  const pushToast = useAppStore((s) => s.pushToast)
  const [copied, setCopied] = useState<{ ok: boolean; text: string } | null>(null)
  const info = resolveAboutInfo(appInfo, snapshot)

  useEffect(() => {
    if (!open) return
    setCopied(null)
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setAboutOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, setAboutOpen])

  if (!open) return null

  const close = (): void => setAboutOpen(false)

  const copyDiagnostics = async (): Promise<void> => {
    const mia = getMia()
    if (!mia) return
    const res = await mia.clipboard.writeText(diagnosticText(info))
    if (res.ok) {
      setCopied({ ok: true, text: '已複製診斷資訊到剪貼簿' })
      pushToast('success', '已複製診斷資訊')
    } else {
      setCopied({ ok: false, text: `複製失敗：${res.error.message}` })
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <div
        className="about-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-dialog-title"
      >
        <div className="update-dialog-header">
          <h2 id="about-dialog-title">關於 {info.name}</h2>
          <button
            type="button"
            className="update-dialog-close"
            aria-label="關閉關於對話框"
            onClick={close}
          >
            ×
          </button>
        </div>
        <p className="muted">MIA — Medical Imaging &amp; Analytics Workstation</p>
        <dl className="summary-list" aria-label="版本與環境資訊">
          <dt>應用程式名稱</dt>
          <dd>{info.name}</dd>
          <dt>應用程式版本</dt>
          <dd>{info.version}</dd>
          <dt>Electron</dt>
          <dd>{info.electron}</dd>
          <dt>Chromium</dt>
          <dd>{info.chrome}</dd>
          <dt>Node.js</dt>
          <dd>{info.node}</dd>
          <dt>平台</dt>
          <dd>{info.platform}</dd>
          <dt>架構</dt>
          <dd>{info.arch}</dd>
          <dt>使用者資料目錄</dt>
          <dd className="mono small break-all">{info.userDataPath}</dd>
        </dl>
        <div className="form-actions">
          <button type="button" className="btn btn-primary" onClick={() => void copyDiagnostics()}>
            複製診斷資訊
          </button>
          <button type="button" className="btn" onClick={close}>
            關閉
          </button>
        </div>
        {copied ? (
          <p className={copied.ok ? 'form-success' : 'form-error'} role={copied.ok ? 'status' : 'alert'}>
            {copied.text}
          </p>
        ) : null}
      </div>
    </div>
  )
}

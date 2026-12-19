import { useEffect, useMemo, useState } from 'react'
import type { BackendConnectionStatus } from '../../../shared/types'
import { fieldErrorsFromError } from '../../../shared/errors'
import { formatMs, getMia } from '../lib/mia'
import { useAppStore } from '../store/app-store'
import {
  backendFieldErrors,
  isBackendDirty,
  useBackendFormStore
} from '../store/backend-form-store'

export function BackendSettings(): React.JSX.Element {
  const url = useBackendFormStore((s) => s.url)
  const token = useBackendFormStore((s) => s.token)
  const clearToken = useBackendFormStore((s) => s.clearToken)
  const saved = useBackendFormStore((s) => s.saved)
  const setUrl = useBackendFormStore((s) => s.setUrl)
  const setToken = useBackendFormStore((s) => s.setToken)
  const setClearToken = useBackendFormStore((s) => s.setClearToken)
  const reset = useBackendFormStore((s) => s.reset)
  const loadFromConfig = useBackendFormStore((s) => s.loadFromConfig)
  const snapshot = useAppStore((s) => s.snapshot)
  const setSnapshot = useAppStore((s) => s.setSnapshot)
  const pushToast = useAppStore((s) => s.pushToast)
  const dirty = useBackendFormStore((s) => isBackendDirty(s))
  const errors = useMemo(() => backendFieldErrors({ url, token, clearToken }), [url, token, clearToken])
  const hasErrors = Object.keys(errors).length > 0

  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [status, setStatus] = useState<BackendConnectionStatus | null>(null)

  const savedUrl = snapshot?.backend.url ?? saved.url

  const save = async (): Promise<void> => {
    const mia = getMia()
    if (!mia || hasErrors || saving) return
    setSaving(true)
    setFeedback(null)
    const input: { url: string; token?: string; clearToken?: boolean } = { url: url.trim() }
    const trimmedToken = token.trim()
    if (trimmedToken !== '') input.token = trimmedToken
    if (clearToken) input.clearToken = true
    const res = await mia.backend.saveConfig(input)
    setSaving(false)
    if (!res.ok) {
      const fieldErrors = fieldErrorsFromError(res.error)
      const detail = fieldErrors.map((e) => e.message).join('；')
      setFeedback({ kind: 'error', text: `儲存失敗：${detail || res.error.message}` })
      return
    }
    setSnapshot(res.data)
    loadFromConfig(res.data.backend)
    setFeedback({ kind: 'ok', text: '已儲存遠端後端設定' })
    pushToast('success', '已儲存遠端後端設定')
    setStatus(null)
  }

  const testConnection = async (): Promise<void> => {
    const mia = getMia()
    if (!mia || testing) return
    setTesting(true)
    setStatus(null)
    try {
      const res = await mia.backend.testConnection()
      if (!res.ok) {
        setStatus({ state: 'error', message: res.error.message })
      } else {
        setStatus(res.data)
      }
    } finally {
      setTesting(false)
    }
  }

  useEffect(() => {
    // Reset transient connection feedback when switching away from the category.
    return () => {
      setStatus(null)
    }
  }, [])

  const statusInfo = status?.state === 'success' ? status.info : undefined

  return (
    <div className="settings-page backend-settings">
      <h2>遠端後端設定</h2>
      <p className="muted">
        連線至 x570 上的 MIA GPU 後端（FastAPI + PyTorch）。MBP 可透過 Tailscale 或區網連線；所有請求與 Token
        都由主程序代理，渲染端不直接連網。
      </p>

      <section className="settings-section" aria-label="後端連線設定">
        <h3>連線設定</h3>
        <label className="field">
          <span>Backend URL</span>
          <input
            type="text"
            aria-label="Backend URL"
            placeholder="http://x570:8787（或 http://<Tailscale IP>:8787）"
            value={url}
            aria-invalid={Boolean(errors.url)}
            onChange={(e) => {
              setUrl(e.target.value)
              setFeedback(null)
            }}
          />
          <span className="muted small">
            僅支援 http:// 或 https://；留空可停用遠端後端。建議以 Tailscale 或 SSH tunnel 保護，不要直接暴露公網。
          </span>
          {errors.url ? (
            <span className="field-error" role="alert">
              {errors.url}
            </span>
          ) : null}
        </label>

        <label className="field">
          <span>API Token（選填）</span>
          <input
            type="password"
            aria-label="API Token"
            autoComplete="off"
            placeholder={saved.hasToken ? '已儲存 Token；留空表示保留既有 Token' : '若後端設定 MIA_BACKEND_API_TOKEN 請填入'}
            value={token}
            aria-invalid={Boolean(errors.token)}
            disabled={clearToken}
            onChange={(e) => {
              setToken(e.target.value)
              setFeedback(null)
            }}
          />
          {saved.hasToken ? (
            <span className="muted small">
              已儲存 Token（已遮蔽{saved.tokenWeakStorage ? '；系統金鑰儲存較弱' : ''}）
            </span>
          ) : (
            <span className="muted small">尚未儲存 Token。</span>
          )}
          {errors.token ? (
            <span className="field-error" role="alert">
              {errors.token}
            </span>
          ) : null}
        </label>

        {saved.hasToken ? (
          <label className="field field-checkbox">
            <input
              type="checkbox"
              aria-label="清除已儲存的 Token"
              checked={clearToken}
              onChange={(e) => {
                setClearToken(e.target.checked)
                setFeedback(null)
              }}
            />
            <span>清除已儲存的 Token</span>
          </label>
        ) : null}

        <div className="settings-dirty-row">
          {dirty ? (
            <span className="dirty-badge" role="status">
              未儲存變更
            </span>
          ) : (
            <span className="muted small">目前沒有未儲存的變更</span>
          )}
        </div>

        <div className="form-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={hasErrors || !dirty || saving}
            onClick={() => void save()}
          >
            {saving ? '儲存中…' : '儲存'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={!dirty}
            onClick={() => {
              reset()
              setFeedback(null)
            }}
          >
            還原
          </button>
          <button
            type="button"
            className="btn"
            disabled={testing || saving}
            onClick={() => void testConnection()}
          >
            {testing ? '測試中…' : '測試連線'}
          </button>
        </div>
        <p className="muted small">
          「測試連線」使用已儲存的 URL 與 Token 呼叫後端 /health；修改欄位後請先儲存。
        </p>
        {savedUrl ? null : (
          <p className="muted small">後端 URL 尚未儲存，測試連線會提示尚未設定。</p>
        )}

        {feedback ? (
          <p
            className={feedback.kind === 'ok' ? 'form-success' : 'form-error'}
            role={feedback.kind === 'ok' ? 'status' : 'alert'}
          >
            {feedback.text}
          </p>
        ) : null}
      </section>

      {status ? (
        <section
          className={`backend-status ${status.state === 'success' ? 'backend-status-success' : 'backend-status-error'}`}
          aria-label="後端連線狀態"
          role={status.state === 'success' ? 'status' : 'alert'}
        >
          {status.state === 'success' ? (
            <>
              <h3>
                連線成功
                {status.latencyMs !== undefined ? `（${formatMs(status.latencyMs)}）` : ''}
              </h3>
              {statusInfo ? (
                <dl className="summary-list">
                  <dt>服務</dt>
                  <dd>
                    {statusInfo.service} {statusInfo.version}
                  </dd>
                  <dt>PyTorch</dt>
                  <dd>{statusInfo.torchVersion || '—'}</dd>
                  <dt>CUDA</dt>
                  <dd>{statusInfo.cudaAvailable ? '可用' : '不可用（使用 CPU）'}</dd>
                  <dt>裝置</dt>
                  <dd>{statusInfo.deviceName || '—'}</dd>
                  <dt>MNE</dt>
                  <dd>{statusInfo.mneVersion || '—'}</dd>
                  <dt>Python</dt>
                  <dd>{statusInfo.pythonVersion || '—'}</dd>
                </dl>
              ) : null}
            </>
          ) : (
            <>
              <h3>連線失敗</h3>
              <p>{status.message ?? '未知錯誤'}</p>
            </>
          )}
        </section>
      ) : null}

      <section className="settings-section" aria-label="Docker 啟動提示">
        <h3>x570 後端啟動提示</h3>
        <p className="muted small">
          在 x570 專案目錄執行 <code>docker compose up -d --build</code>，預設監聽 8787/TCP；可先以{' '}
          <code>curl http://127.0.0.1:8787/health</code> 確認就緒。完整環境變數與 MBP 部署步驟見 README。
        </p>
      </section>
    </div>
  )
}

import { useEffect, useState } from 'react'
import type { GoogleAuthConfigInput } from '../../../shared/types'
import { validateGoogleAuthConfigInput } from '../../../shared/validation'
import { useAccountStore } from '../store/account-store'

function GoogleIcon(): React.JSX.Element {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#FFC107"
        d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.2-.1-2.3-.4-3.5z"
      />
      <path
        fill="#FF3D00"
        d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
      />
      <path
        fill="#4CAF50"
        d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.6 39.6 16.2 44 24 44z"
      />
      <path
        fill="#1976D2"
        d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.1-4.1 5.6l6.2 5.2C36.9 39.2 44 34 44 24c0-1.2-.1-2.3-.4-3.5z"
      />
    </svg>
  )
}

export function AccountDialog(): React.JSX.Element | null {
  const open = useAccountStore((s) => s.dialogOpen)
  const account = useAccountStore((s) => s.account)
  const googleConfig = useAccountStore((s) => s.googleConfig)
  const closeDialog = useAccountStore((s) => s.closeDialog)
  const loadGoogleConfig = useAccountStore((s) => s.loadGoogleConfig)
  const saveGoogleConfig = useAccountStore((s) => s.saveGoogleConfig)
  const signInWithGoogle = useAccountStore((s) => s.signInWithGoogle)
  const logout = useAccountStore((s) => s.logout)

  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [configOpen, setConfigOpen] = useState(false)
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [clearSecret, setClearSecret] = useState(false)
  const [savingConfig, setSavingConfig] = useState(false)
  const [configFeedback, setConfigFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  useEffect(() => {
    if (!open) return
    setError(null)
    setBusy(false)
    setConfigFeedback(null)
    setClientSecret('')
    setClearSecret(false)
    setConfigOpen(!account.googleConfigured)
    void loadGoogleConfig()
    // Only reset transient form state when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, loadGoogleConfig])

  useEffect(() => {
    if (!open || !googleConfig) return
    setClientId(googleConfig.clientId)
    setClientSecret('')
    setClearSecret(false)
    if (googleConfig.configured && googleConfig.source !== 'none') setConfigOpen(false)
  }, [open, googleConfig])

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

  if (!open) return null

  const currentUser = account.currentUser

  if (currentUser) {
    const initial = (currentUser.name || currentUser.email).slice(0, 1).toUpperCase()
    return (
      <div className="modal-backdrop" role="presentation">
        <div
          className="account-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="account-dialog-title"
        >
          <div className="update-dialog-header">
            <h2 id="account-dialog-title">帳號</h2>
            <button
              type="button"
              className="update-dialog-close"
              aria-label="關閉帳號對話框"
              onClick={closeDialog}
            >
              ×
            </button>
          </div>
          <div className="account-current">
            {currentUser.picture ? (
              <img
                className="account-avatar account-avatar-image"
                src={currentUser.picture}
                alt=""
                referrerPolicy="no-referrer"
              />
            ) : (
              <div className="account-avatar" aria-hidden="true">
                {initial}
              </div>
            )}
            <div className="account-current-copy">
              <div className="account-current-name">{currentUser.name}</div>
              <div className="muted small">{currentUser.email}</div>
            </div>
          </div>
          <p className="muted small">已使用 Google 帳號登入，登入狀態會保留在此電腦直到登出。</p>
          <div className="form-actions">
            <button type="button" className="btn btn-danger" onClick={() => void logout()}>
              登出
            </button>
            <button type="button" className="btn" onClick={closeDialog}>
              關閉
            </button>
          </div>
        </div>
      </div>
    )
  }

  const handleGoogleSignIn = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    const result = await signInWithGoogle()
    setBusy(false)
    if (!result.ok) setError(result.error ?? 'Google 登入失敗')
  }

  const handleSaveConfig = async (e: React.FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault()
    if (savingConfig) return
    setConfigFeedback(null)
    const input: GoogleAuthConfigInput = {
      clientId,
      ...(clientSecret.trim() !== '' ? { clientSecret: clientSecret.trim() } : {}),
      ...(clearSecret ? { clearClientSecret: true } : {})
    }
    const validation = validateGoogleAuthConfigInput(input)
    if (!validation.ok) {
      setConfigFeedback({ kind: 'error', text: validation.errors[0]?.message ?? '設定資料無效' })
      return
    }
    setSavingConfig(true)
    const result = await saveGoogleConfig(validation.value)
    setSavingConfig(false)
    if (!result.ok) {
      setConfigFeedback({ kind: 'error', text: result.error ?? '儲存失敗' })
      return
    }
    setConfigFeedback({ kind: 'ok', text: '已儲存 Google OAuth 設定，現在可以使用 Google 登入。' })
  }

  const managedExternally = googleConfig?.source === 'env' || googleConfig?.source === 'bundled'

  return (
    <div className="modal-backdrop" role="presentation">
      <div
        className="account-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-dialog-title"
      >
        <div className="update-dialog-header">
          <h2 id="account-dialog-title">帳號登入</h2>
          <button
            type="button"
            className="update-dialog-close"
            aria-label="關閉帳號對話框"
            onClick={closeDialog}
          >
            ×
          </button>
        </div>

        <p className="muted small">使用 Google 帳號登入 MIA Workstation。</p>

        {!account.googleConfigured ? (
          <p className="form-error" role="status">
            尚未設定 Google OAuth，請先展開下方「Google OAuth 設定」填入 Client ID。
          </p>
        ) : null}

        <button
          type="button"
          className="btn btn-primary account-google-button"
          disabled={busy || !account.googleConfigured}
          onClick={() => void handleGoogleSignIn()}
        >
          <GoogleIcon />
          <span>{busy ? '正在等待 Google 登入…' : '使用 Google 登入'}</span>
        </button>
        {busy ? (
          <p className="muted small" role="status">
            請在瀏覽器中完成 Google 登入；完成後會自動回到這裡。
          </p>
        ) : null}
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}

        <details
          className="account-oauth-details"
          open={configOpen}
          onToggle={(e) => setConfigOpen(e.currentTarget.open)}
        >
          <summary>Google OAuth 設定</summary>
          {managedExternally && googleConfig ? (
            <p className="muted small account-oauth-env">
              {googleConfig.source === 'env'
                ? '目前由環境變數管理'
                : '已內建於應用程式'}
              （Client ID：<span className="mono break-all">{googleConfig.clientId}</span>
              {googleConfig.hasClientSecret ? '；已包含 Client Secret' : '；未包含 Client Secret'}）。
            </p>
          ) : (
            <form className="account-oauth-form" onSubmit={(e) => void handleSaveConfig(e)}>
              <p className="muted small">
                在 Google Cloud Console 建立「桌面應用程式」OAuth 用戶端，將 Client ID（與 Client Secret，若 Google
                提供）貼上即可；重新導向會在登入時以本機 loopback 自動處理。
              </p>
              <label className="field">
                <span>Google OAuth Client ID</span>
                <input
                  type="text"
                  aria-label="Google OAuth Client ID"
                  placeholder="xxxxxxxx.apps.googleusercontent.com"
                  value={clientId}
                  onChange={(e) => {
                    setClientId(e.target.value)
                    setConfigFeedback(null)
                  }}
                />
              </label>
              <label className="field">
                <span>Google OAuth Client Secret（選填）</span>
                <input
                  type="password"
                  aria-label="Google OAuth Client Secret"
                  autoComplete="off"
                  placeholder={
                    googleConfig?.hasClientSecret
                      ? '已儲存 Client Secret；留空表示保留'
                      : 'Desktop App 用戶端通常需要填入'
                  }
                  value={clientSecret}
                  disabled={clearSecret}
                  onChange={(e) => {
                    setClientSecret(e.target.value)
                    setConfigFeedback(null)
                  }}
                />
              </label>
              {googleConfig?.hasClientSecret ? (
                <label className="field field-checkbox">
                  <input
                    type="checkbox"
                    aria-label="清除已儲存的 Client Secret"
                    checked={clearSecret}
                    onChange={(e) => {
                      setClearSecret(e.target.checked)
                      if (e.target.checked) setClientSecret('')
                      setConfigFeedback(null)
                    }}
                  />
                  <span>清除已儲存的 Client Secret</span>
                </label>
              ) : null}
              <div className="form-actions">
                <button type="submit" className="btn btn-primary" disabled={savingConfig}>
                  {savingConfig ? '儲存中…' : '儲存 Google OAuth 設定'}
                </button>
              </div>
              {configFeedback ? (
                <p
                  className={configFeedback.kind === 'ok' ? 'form-success' : 'form-error'}
                  role={configFeedback.kind === 'ok' ? 'status' : 'alert'}
                >
                  {configFeedback.text}
                </p>
              ) : null}
            </form>
          )}
        </details>

        <div className="form-actions">
          <button type="button" className="btn" onClick={closeDialog} disabled={busy}>
            取消
          </button>
        </div>
      </div>
    </div>
  )
}

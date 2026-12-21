import type { PacsAuthType, PacsProtocol } from '../../../shared/types'
import { endpointLabel } from '../lib/mia'
import { useAppLocations } from '../lib/use-app-locations'
import { profileToForm, usePacsStore, type QueryFormValues } from '../store/pacs-store'

function ProfileForm(): React.JSX.Element {
  const form = usePacsStore((s) => s.formValues)
  const errors = usePacsStore((s) => s.formErrors)
  const formError = usePacsStore((s) => s.formError)
  const saving = usePacsStore((s) => s.savingProfile)
  const setField = usePacsStore((s) => s.setFormField)
  const save = usePacsStore((s) => s.saveProfileForm)
  const close = usePacsStore((s) => s.closeProfileForm)
  const editing = Boolean(form.id)
  const isWeb = form.protocol === 'dicomweb'

  return (
    <form
      className="pacs-profile-form"
      aria-label={editing ? '編輯伺服器設定' : '新增伺服器設定'}
      noValidate
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <h3>{editing ? '編輯伺服器' : '新增伺服器'}</h3>
      {formError ? (
        <p className="form-error" role="alert">
          {formError}
        </p>
      ) : null}
      <label className="field">
        <span>名稱</span>
        <input
          type="text"
          value={form.name}
          aria-label="名稱"
          aria-invalid={Boolean(errors.name)}
          onChange={(e) => setField('name', e.target.value)}
        />
        {errors.name ? <span className="field-error">{errors.name}</span> : null}
      </label>
      <label className="field">
        <span>協定類型</span>
        <select
          value={form.protocol}
          aria-label="協定類型"
          onChange={(e) => setField('protocol', e.target.value as PacsProtocol)}
        >
          <option value="dicomweb">DICOMweb (QIDO/WADO-RS)</option>
          <option value="dimse">DIMSE (C-ECHO/C-FIND/C-GET)</option>
        </select>
      </label>

      {isWeb ? (
        <>
          <label className="field">
            <span>Base URL</span>
            <input
              type="text"
              value={form.baseUrl}
              aria-label="Base URL"
              placeholder="https://pacs.example.com/dicomweb"
              aria-invalid={Boolean(errors.baseUrl)}
              onChange={(e) => setField('baseUrl', e.target.value)}
            />
            {errors.baseUrl ? <span className="field-error">{errors.baseUrl}</span> : null}
          </label>
          <label className="field">
            <span>驗證方式</span>
            <select
              value={form.authType}
              aria-label="驗證方式"
              onChange={(e) => setField('authType', e.target.value as PacsAuthType)}
            >
              <option value="none">無</option>
              <option value="basic">Basic</option>
              <option value="bearer">Bearer Token</option>
            </select>
          </label>
          {form.authType === 'basic' ? (
            <label className="field">
              <span>使用者名稱</span>
              <input
                type="text"
                value={form.username}
                aria-label="使用者名稱"
                aria-invalid={Boolean(errors.username)}
                onChange={(e) => setField('username', e.target.value)}
              />
              {errors.username ? <span className="field-error">{errors.username}</span> : null}
            </label>
          ) : null}
          {form.authType === 'basic' || form.authType === 'bearer' ? (
            <label className="field">
              <span>{form.authType === 'bearer' ? 'Bearer Token' : '密碼'}</span>
              <input
                type="password"
                value={form.secret}
                aria-label={form.authType === 'bearer' ? 'Bearer Token' : '密碼'}
                placeholder={editing ? '留空則保留既有秘密' : ''}
                autoComplete="off"
                aria-invalid={Boolean(errors.secret)}
                onChange={(e) => setField('secret', e.target.value)}
              />
              {errors.secret ? <span className="field-error">{errors.secret}</span> : null}
            </label>
          ) : null}
          <label className="field field-checkbox">
            <input
              type="checkbox"
              checked={form.verifyTls}
              aria-label="驗證 TLS 憑證"
              onChange={(e) => setField('verifyTls', e.target.checked)}
            />
            <span>驗證 TLS 憑證</span>
          </label>
        </>
      ) : (
        <>
          <label className="field">
            <span>Host</span>
            <input
              type="text"
              value={form.host}
              aria-label="Host"
              placeholder="pacs.example.com"
              aria-invalid={Boolean(errors.host)}
              onChange={(e) => setField('host', e.target.value)}
            />
            {errors.host ? <span className="field-error">{errors.host}</span> : null}
          </label>
          <label className="field">
            <span>Port</span>
            <input
              type="text"
              inputMode="numeric"
              value={form.port}
              aria-label="Port"
              aria-invalid={Boolean(errors.port)}
              onChange={(e) => setField('port', e.target.value)}
            />
            {errors.port ? <span className="field-error">{errors.port}</span> : null}
          </label>
          <label className="field">
            <span>Called AE Title</span>
            <input
              type="text"
              value={form.calledAeTitle}
              aria-label="Called AE Title"
              aria-invalid={Boolean(errors.calledAeTitle)}
              onChange={(e) => setField('calledAeTitle', e.target.value)}
            />
            {errors.calledAeTitle ? <span className="field-error">{errors.calledAeTitle}</span> : null}
          </label>
          <label className="field">
            <span>Calling AE Title</span>
            <input
              type="text"
              value={form.callingAeTitle}
              aria-label="Calling AE Title"
              aria-invalid={Boolean(errors.callingAeTitle)}
              onChange={(e) => setField('callingAeTitle', e.target.value)}
            />
            {errors.callingAeTitle ? <span className="field-error">{errors.callingAeTitle}</span> : null}
          </label>
        </>
      )}

      <div className="form-actions">
        <button type="submit" className="btn btn-primary btn-small" disabled={saving}>
          {saving ? '儲存中…' : '儲存設定檔'}
        </button>
        <button type="button" className="btn btn-small" onClick={close} disabled={saving}>
          取消
        </button>
      </div>
    </form>
  )
}

function QueryForm(): React.JSX.Element {
  const queryForm = usePacsStore((s) => s.queryForm)
  const errors = usePacsStore((s) => s.queryErrors)
  const loading = usePacsStore((s) => s.studiesLoading)
  const activeProfileId = usePacsStore((s) => s.activeProfileId)
  const setQueryField = usePacsStore((s) => s.setQueryField)
  const runQuery = usePacsStore((s) => s.runQuery)

  const fields: Array<{ key: keyof QueryFormValues; label: string; placeholder?: string }> = [
    { key: 'patientName', label: '病人姓名' },
    { key: 'patientId', label: '病人 ID' },
    { key: 'studyDateFrom', label: '開始日期 (YYYYMMDD)', placeholder: '20260101' },
    { key: 'studyDateTo', label: '結束日期 (YYYYMMDD)', placeholder: '20261231' },
    { key: 'modality', label: '模態', placeholder: 'CT / MR' },
    { key: 'accessionNumber', label: 'Accession Number' },
    { key: 'studyDescription', label: '檢查描述' }
  ]

  return (
    <form
      className="pacs-query-form"
      aria-label="PACS 查詢條件"
      noValidate
      onSubmit={(e) => {
        e.preventDefault()
        if (activeProfileId) void runQuery()
      }}
    >
      <h3>查詢檢查</h3>
      {fields.map((field) => {
        const error = errors[field.key] ?? (field.key === 'studyDateFrom' || field.key === 'studyDateTo' ? errors.studyDate : undefined)
        return (
          <label key={field.key} className="field">
            <span>{field.label}</span>
            <input
              type="text"
              value={queryForm[field.key]}
              aria-label={field.label}
              aria-invalid={Boolean(error)}
              placeholder={field.placeholder ?? ''}
              onChange={(e) => setQueryField(field.key, e.target.value)}
            />
            {error ? <span className="field-error">{error}</span> : null}
          </label>
        )
      })}
      <div className="form-actions">
        <button type="submit" className="btn btn-primary btn-small" disabled={loading || !activeProfileId}>
          {loading ? '查詢中…' : '查詢 Studies'}
        </button>
      </div>
    </form>
  )
}

export function PacsAside(): React.JSX.Element {
  const profiles = usePacsStore((s) => s.profiles)
  const activeProfileId = usePacsStore((s) => s.activeProfileId)
  const profilesError = usePacsStore((s) => s.profilesError)
  const formOpen = usePacsStore((s) => s.formOpen)
  const deleteConfirmId = usePacsStore((s) => s.deleteConfirmId)
  const connectionStatuses = usePacsStore((s) => s.connectionStatuses)
  const selectProfile = usePacsStore((s) => s.selectProfile)
  const openNew = usePacsStore((s) => s.openNewProfileForm)
  const openLocalOrthanc = usePacsStore((s) => s.openLocalOrthancForm)
  const openEdit = usePacsStore((s) => s.openEditProfileForm)
  const locations = useAppLocations()
  const requestDelete = usePacsStore((s) => s.requestDelete)
  const cancelDelete = usePacsStore((s) => s.cancelDelete)
  const confirmDelete = usePacsStore((s) => s.confirmDelete)
  const testConnection = usePacsStore((s) => s.testConnection)

  const active = profiles.find((p) => p.id === activeProfileId) ?? null
  const pendingDelete = profiles.find((p) => p.id === deleteConfirmId) ?? null
  const activeStatus = active ? (connectionStatuses[active.id] ?? { profileId: active.id, state: 'untested' as const }) : null

  return (
    <div className="aside-inner">
      <h2 className="aside-title">PACS 伺服器</h2>
      {profilesError ? (
        <p className="form-error" role="alert">
          {profilesError}
        </p>
      ) : null}

      {profiles.length === 0 ? (
        <div className="aside-empty">
          <p>尚未新增 PACS 伺服器設定。</p>
          <p className="muted small">新增 DICOMweb 或 DIMSE 伺服器後即可測試連線、查詢與擷取影像。</p>
          <p className="muted small">
            本機 Demo Orthanc 只綁定 127.0.0.1；DICOMweb：
            <code>{locations?.orthancWebUrl ?? 'http://127.0.0.1:8042/dicom-web/'}</code>，
            DIMSE：<code>{locations?.orthancDimseHost ?? '127.0.0.1'}:{locations?.orthancDimsePort ?? 4242}</code>
            （AE Title：<code>{locations?.orthancAeTitle ?? 'MIA_DEMO'}</code>）。Basic Auth 帳號為
            <code>orthanc</code>，密碼為 <code>docker-compose.demo.yml</code> 設定的{' '}
            <code>ORTHANC_PASSWORD</code>。
          </p>
          <div className="form-actions">
            <button
              type="button"
              className="btn btn-primary btn-small"
              onClick={() => openLocalOrthanc(locations?.orthancWebUrl)}
            >
              建立本機 Orthanc 設定
            </button>
            <button type="button" className="btn btn-small" onClick={openNew}>
              新增伺服器
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="aside-actions">
            <button type="button" className="btn btn-small" onClick={openNew}>
              新增伺服器
            </button>
            {active ? (
              <button type="button" className="btn btn-small" onClick={() => openEdit(active.id)}>
                編輯
              </button>
            ) : null}
            {active ? (
              <button
                type="button"
                className="btn btn-small btn-danger"
                onClick={() => requestDelete(active.id)}
              >
                刪除
              </button>
            ) : null}
          </div>

          <label className="field">
            <span>目前伺服器</span>
            <select
              aria-label="選擇 PACS 伺服器"
              value={activeProfileId ?? ''}
              onChange={(e) => {
                if (e.target.value) void selectProfile(e.target.value)
              }}
            >
              {profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name}（{profile.protocol === 'dicomweb' ? 'DICOMweb' : 'DIMSE'}）
                </option>
              ))}
            </select>
          </label>

          {active ? (
            <div className="profile-summary">
              <p className="mono small break-all">{endpointLabel(active)}</p>
              {active.hasSecret ? (
                <p className="muted small">
                  已儲存秘密（已遮蔽{active.secretWeakStorage ? '；系統金鑰儲存較弱' : ''}）
                </p>
              ) : null}
              {activeStatus ? (
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={activeStatus.state === 'testing'}
                  onClick={() => void testConnection(active.id)}
                >
                  {activeStatus.state === 'testing' ? '測試中…' : '測試連線'}
                </button>
              ) : null}
            </div>
          ) : null}

          {pendingDelete ? (
            <div className="confirm-box" role="alertdialog" aria-label="確認刪除伺服器">
              <p>確定要刪除「{pendingDelete.name}」嗎？此動作無法復原。</p>
              <div className="form-actions">
                <button type="button" className="btn btn-small btn-danger" onClick={() => void confirmDelete()}>
                  確認刪除
                </button>
                <button type="button" className="btn btn-small" onClick={cancelDelete}>
                  取消
                </button>
              </div>
            </div>
          ) : null}
        </>
      )}

      {formOpen ? <ProfileForm /> : null}

      {active && !formOpen ? <QueryForm /> : null}
      {!active && profiles.length > 0 && !formOpen ? (
        <p className="muted small">請先選擇或新增一個伺服器設定檔。</p>
      ) : null}
    </div>
  )
}

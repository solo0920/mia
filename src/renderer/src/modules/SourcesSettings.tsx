import { useCallback, useEffect, useState } from 'react'
import type {
  SourceHealthStatus,
  SourceRegistryEntry,
  SourceRegistryOverview,
  SourceTermsSnapshot
} from '../../../shared/types'
import { getMia } from '../lib/mia'
import { formatDateTime } from '../lib/mia'
import { useAppStore } from '../store/app-store'

function accessLabel(entry: SourceRegistryEntry): string {
  switch (entry.accessMode) {
    case 'public':
      return '公開'
    case 'credentialed':
      return '需認證'
    case 'controlled':
      return '受控存取'
    case 'local':
      return '本機'
  }
}

function healthLabel(health: SourceHealthStatus): string {
  switch (health) {
    case 'available':
      return '可用'
    case 'degraded':
      return '降級'
    case 'unavailable':
      return '不可用'
    default:
      return '尚未檢查'
  }
}

function termsStatusLabel(status: SourceTermsSnapshot['reviewStatus']): string {
  switch (status) {
    case 'unverified':
      return '未查核'
    case 'pending-review':
      return '待人工審閱'
    case 'reviewed':
      return '已查核'
    case 'overdue':
      return '查核逾期'
  }
}

function capabilityLabels(entry: SourceRegistryEntry): string[] {
  const labels: string[] = []
  if (entry.capabilities.search) labels.push('搜尋')
  if (entry.capabilities.browse) labels.push('瀏覽')
  if (entry.capabilities.subsetDownload) labels.push('子集下載')
  if (entry.capabilities.recordSelection) labels.push('依 record 選取')
  if (entry.capabilities.runSelection) labels.push('依 run 選取')
  if (entry.capabilities.resumable) labels.push('續傳')
  if (entry.capabilities.remoteChecksum) labels.push('遠端 hash')
  if (entry.capabilities.pagination) labels.push('分頁')
  return labels
}

function SourceCard({
  entry,
  checking,
  onCheckHealth
}: {
  entry: SourceRegistryEntry
  checking: boolean
  onCheckHealth: (entry: SourceRegistryEntry) => void
}): React.JSX.Element {
  const capabilities = capabilityLabels(entry)
  return (
    <li className={`source-card${entry.enabled ? '' : ' disabled'}`}>
      <div className="section-heading">
        <div>
          <h4>
            {entry.name}{' '}
            <span className="muted small mono">
              {entry.providerId} / {entry.sourceId}
            </span>
          </h4>
          <p className="muted small">{entry.description}</p>
        </div>
        <span className="source-badges">
          <span className={`openspec-badge source-access-${entry.accessMode}`}>
            {accessLabel(entry)}
          </span>
          <span className={`openspec-badge source-status-${entry.enabled ? 'enabled' : 'disabled'}`}>
            {entry.enabled ? '已啟用' : '停用'}
          </span>
          <span className={`openspec-badge source-health-${entry.health}`}>
            {healthLabel(entry.health)}
          </span>
        </span>
      </div>

      {!entry.enabled && entry.disabledReason ? (
        <div className="source-disabled-note" role="note">
          {entry.disabledReason}
        </div>
      ) : null}

      <dl className="summary-list source-summary">
        <dt>Adapter</dt>
        <dd className="mono small">
          {entry.adapterId}@{entry.adapterVersion}
        </dd>
        <dt>Base URL／Protocol</dt>
        <dd className="mono small break-all">
          {entry.baseUrl} · {entry.protocol} · API {entry.apiVersion}
        </dd>
        <dt>認證</dt>
        <dd>
          {entry.accessMode === 'public' || entry.accessMode === 'local'
            ? '免登入'
            : entry.credentialConfigured
              ? `已設定憑證引用 ${entry.credentialRef ?? ''}`
              : '未設定；第一版不支援自動登入或受控下載'}
          {entry.credentialRef ? (
            <span className="muted small">（credentialRef: {entry.credentialRef}）</span>
          ) : null}
        </dd>
        <dt>能力</dt>
        <dd>{capabilities.length > 0 ? capabilities.join('、') : '無'}</dd>
        <dt>政策限制</dt>
        <dd className="small">
          並行 {entry.policy.maxConcurrency}；每分鐘請求{' '}
          {entry.policy.rateLimitPerMinute === null ? '未設定' : entry.policy.rateLimitPerMinute}；
          續傳 {entry.policy.resumePolicy}；校驗 {entry.policy.checksumPolicy}；子集{' '}
          {entry.policy.subsetPolicy}；跨機／外部傳送 {entry.policy.transferPolicy}
        </dd>
        <dt>健康狀態</dt>
        <dd>
          {healthLabel(entry.health)}
          {entry.lastCheckedAt ? ` · ${formatDateTime(entry.lastCheckedAt)}` : ''}
          {entry.healthMessage ? ` · ${entry.healthMessage}` : ''}
          {entry.lastError ? ` · 最近錯誤：${entry.lastError}` : ''}
        </dd>
        <dt>條款查核</dt>
        <dd className="small">
          {termsStatusLabel(entry.terms.reviewStatus)}
          {entry.terms.termsUrl ? (
            <>
              {' · '}
              <span className="break-all">{entry.terms.termsUrl}</span>
            </>
          ) : null}
          {entry.terms.termsVersion ? ` · 版本 ${entry.terms.termsVersion}` : ''}
          {entry.terms.checkedAt
            ? ` · 查核時間 ${formatDateTime(entry.terms.checkedAt)}`
            : ' · 尚未人工查核'}
          {entry.terms.nextReviewAt
            ? ` · 下次查核 ${formatDateTime(entry.terms.nextReviewAt)}`
            : ''}
          {entry.terms.note ? (
            <span className="muted">（{entry.terms.note}）</span>
          ) : null}
        </dd>
        {entry.notes ? (
          <>
            <dt>備註</dt>
            <dd className="small">{entry.notes}</dd>
          </>
        ) : null}
      </dl>

      {entry.activity.length > 0 ? (
        <div className="source-activity">
          <strong className="small">來源活動</strong>
          <ul className="library-activity-list">
            {entry.activity.slice(0, 5).map((activity) => (
              <li key={activity.id}>
                <span className="mono small muted">{formatDateTime(activity.timestamp)}</span>
                <span>{activity.message}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="form-actions">
        <button
          type="button"
          className="btn btn-small"
          disabled={!entry.enabled || checking}
          onClick={() => onCheckHealth(entry)}
        >
          {checking ? '檢查中…' : '檢查可用性'}
        </button>
      </div>
    </li>
  )
}

export function SourcesSettings(): React.JSX.Element {
  const [overview, setOverview] = useState<SourceRegistryOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [checkingKey, setCheckingKey] = useState<string | null>(null)
  const pushToast = useAppStore((s) => s.pushToast)

  const load = useCallback(async (force = false): Promise<void> => {
    const mia = getMia()
    if (!mia) {
      setError('無法使用來源登錄服務')
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = force ? await mia.sources.refresh() : await mia.sources.overview()
      if (!res.ok) {
        setError(res.error.message)
        setOverview(null)
      } else {
        setOverview(res.data)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '無法載入資料來源清單')
      setOverview(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const checkHealth = async (entry: SourceRegistryEntry): Promise<void> => {
    const mia = getMia()
    if (!mia) return
    setCheckingKey(entry.key)
    try {
      const res = await mia.sources.checkHealth({ sourceKey: entry.key })
      if (res.ok) {
        setOverview(res.data)
        const updated = res.data.sources.find((source) => source.key === entry.key)
        if (updated) {
          pushToast(
            updated.health === 'available' ? 'success' : 'error',
            `${entry.name}：${healthLabel(updated.health)}`
          )
        }
      } else {
        setError(res.error.message)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '健康檢查失敗')
    } finally {
      setCheckingKey(null)
    }
  }

  return (
    <div className="settings-page sources-settings">
      <h2>資料來源管理</h2>
      <p className="muted">
        Source Registry 管理外部資料來源、存取模式、能力、政策限制、認證引用、健康狀態與條款查核紀錄。公開來源可直接使用；受認證來源預設停用，僅在明確設定環境憑證引用（env:…）與 MIA_ALLOW_CREDENTIALED_DOWNLOADS=1 後才可下載，且憑證只會送往與來源 baseUrl 同源的 URL。
      </p>
      <div className="dataset-non-clinical" role="note">
        實際授權與使用限制仍以各資料集條款為準；本頁摘要不是法律意見。憑證不會寫入 manifest、lockfile 或 log；受控來源仍需完成外部申請，環境憑證引用與來源同源檢查僅是額外技術閘門。
      </div>

      <section className="settings-section" aria-label="來源摘要">
        <div className="section-heading">
          <h3>來源摘要</h3>
          <button
            type="button"
            className="btn btn-small"
            disabled={loading}
            onClick={() => void load(true)}
          >
            {loading ? '載入中…' : '重新整理'}
          </button>
        </div>
        {error ? (
          <div className="error-box" role="alert">
            {error}
          </div>
        ) : null}
        {loading && !overview ? <p className="muted">正在載入資料來源登錄…</p> : null}
        {overview ? (
          <>
            <div className="source-summary-cards">
              <div className="source-summary-card">
                <strong>{overview.counts.enabled}</strong>
                <span className="muted small">已啟用來源</span>
              </div>
              <div className="source-summary-card">
                <strong>{overview.counts.needsAuthentication}</strong>
                <span className="muted small">需認證或受控</span>
              </div>
              <div className="source-summary-card">
                <strong>{overview.counts.issues}</strong>
                <span className="muted small">異常來源</span>
              </div>
              <div className="source-summary-card">
                <strong>{overview.counts.total}</strong>
                <span className="muted small">來源總數</span>
              </div>
            </div>
            {overview.warnings.length > 0 ? (
              <div className="source-warning-list" role="status">
                {overview.warnings.map((warning) => (
                  <div key={warning}>{warning}</div>
                ))}
              </div>
            ) : null}
            <p className="muted small mono break-all">Registry：{overview.registryPath}</p>
          </>
        ) : null}
      </section>

      {overview ? (
        <section className="settings-section" aria-label="資料來源清單">
          <h3>資料來源清單</h3>
          {overview.sources.length === 0 ? (
            <p className="empty-hint">目前沒有登錄的資料來源。</p>
          ) : (
            <ul className="source-list">
              {overview.sources.map((entry) => (
                <SourceCard
                  key={entry.key}
                  entry={entry}
                  checking={checkingKey === entry.key}
                  onCheckHealth={(source) => void checkHealth(source)}
                />
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  )
}

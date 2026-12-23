import { useEffect } from 'react'
import type { OpenSpecReviewItem } from '../../../shared/types'
import { useAppStore } from '../store/app-store'
import { useReviewInboxStore } from '../store/review-inbox-store'
import { useReviewWorkspaceStore } from '../store/review-workspace-store'

const KIND_LABELS: Record<OpenSpecReviewItem['kind'], string> = {
  report: '報告',
  spec: '規格'
}

const STATUS_LABELS: Record<OpenSpecReviewItem['status'], string> = {
  pending: '待決定',
  approved: '已核准',
  changes_requested: '要求修改',
  deferred: '暫緩',
  invalid: '無效'
}

const RISK_LABELS: Record<OpenSpecReviewItem['risk'], string> = {
  none: '',
  info: '資訊',
  warning: '風險警示',
  high: '高風險'
}

export function ReviewInboxAside(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const activeTab = useReviewWorkspaceStore((s) => s.activeTab)
  const overview = useReviewInboxStore((s) => s.overview)
  const loading = useReviewInboxStore((s) => s.loading)
  const error = useReviewInboxStore((s) => s.error)
  const selectedId = useReviewInboxStore((s) => s.selectedId)
  const load = useReviewInboxStore((s) => s.load)
  const selectItem = useReviewInboxStore((s) => s.selectItem)

  useEffect(() => {
    if (activeModule !== 'openspec' || activeTab !== 'review') return
    void load(true)
  }, [activeModule, activeTab, load])

  return (
    <div className="openspec-aside-pane review-inbox-aside">
      <div className="section-heading">
        <button
          type="button"
          className="btn btn-small"
          onClick={() => void load(true)}
          disabled={loading}
        >
          {loading ? '載入中…' : '重新整理'}
        </button>
      </div>
      {overview?.workspaceRoot ? (
        <p
          className="openspec-workspace muted small mono break-all"
          title={overview.workspaceRoot}
        >
          {overview.workspaceRoot}
        </p>
      ) : null}
      {error ? (
        <div className="error-box" role="alert">
          {error}
        </div>
      ) : null}
      {overview && !overview.workspaceFound ? (
        <p className="empty-hint">
          找不到 OpenSpec 工作區。請確認專案目錄含 <code>openspec/changes</code>，或以
          <code>MIA_OPENSPEC_ROOT</code> 指定。
        </p>
      ) : null}
      {overview?.workspaceFound ? (
        <>
          <p className="muted small review-inbox-summary">
            待決策 {overview.counts.pendingReview} · 全部 {overview.items.length}
          </p>
          {overview.items.length === 0 ? (
            <p className="empty-hint">目前沒有待審核文件。將 review.json 放入 openspec/reviews/ 後會出現在這裡。</p>
          ) : (
            <ul className="review-item-list">
              {overview.items.map((item) => {
                const active = selectedId === item.id
                const riskLabel = RISK_LABELS[item.risk]
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      className={`review-item${active ? ' selected' : ''} status-${item.status}`}
                      aria-current={active ? 'page' : undefined}
                      aria-label={`${STATUS_LABELS[item.status]}：${item.title}（${KIND_LABELS[item.kind]}）`}
                      onClick={() => void selectItem(item.id)}
                    >
                      <span className="review-item-head">
                        <span className="review-item-title">{item.title}</span>
                        <span className={`review-badge status-${item.status}`}>
                          {STATUS_LABELS[item.status]}
                        </span>
                      </span>
                      <span className="review-item-meta muted small">
                        <span className="review-badge kind">{KIND_LABELS[item.kind]}</span>
                        {riskLabel ? (
                          <span className={`review-badge risk-${item.risk}`}>{riskLabel}</span>
                        ) : null}
                        {item.branch ? <span className="mono">{item.branch}</span> : null}
                      </span>
                      {item.summary ? (
                        <span className="review-item-summary muted small">{item.summary}</span>
                      ) : null}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </>
      ) : loading && !overview ? (
        <p className="muted small">正在載入審核收件匣…</p>
      ) : null}
    </div>
  )
}

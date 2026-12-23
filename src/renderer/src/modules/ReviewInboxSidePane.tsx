import type { OpenSpecReviewItem } from '../../../shared/types'
import { reviewItemFromOverview, useReviewInboxStore } from '../store/review-inbox-store'

const KIND_LABELS: Record<OpenSpecReviewItem['kind'], string> = {
  report: '研究報告',
  spec: '規格文件'
}
const STATUS_LABELS: Record<OpenSpecReviewItem['status'], string> = {
  pending: '待決定',
  approved: '已核准',
  changes_requested: '要求修改',
  deferred: '暫緩',
  invalid: '無效'
}
const RISK_LABELS: Record<OpenSpecReviewItem['risk'], string> = {
  none: '無',
  info: '資訊',
  warning: '風險警示',
  high: '高風險'
}
const DECISION_LABELS: Record<string, string> = {
  approved: '核准',
  changes_requested: '要求修改',
  deferred: '暫緩'
}

function formatTime(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-TW')
}

export function ReviewInboxSidePane(): React.JSX.Element {
  const overview = useReviewInboxStore((s) => s.overview)
  const selectedId = useReviewInboxStore((s) => s.selectedId)
  const selected = reviewItemFromOverview(overview, selectedId)

  if (!overview) {
    return (
      <div className="side-empty">
        <p className="muted">正在載入審核摘要…</p>
      </div>
    )
  }
  if (!selected) {
    return (
      <div className="side-empty">
        <p>尚未選擇審核項目。</p>
        <p className="muted small">選取報告後，這裡會顯示來源、hash 與決策歷史。</p>
      </div>
    )
  }
  const history = selected.history.slice().sort((a, b) => b.decidedAt.localeCompare(a.decidedAt))
  return (
    <div className="side-pane-body review-inbox-side-pane">
      <section className="side-section" aria-label="審核項目摘要">
        <h3>{selected.title}</h3>
        <dl className="summary-list">
          <dt>類型</dt>
          <dd>{KIND_LABELS[selected.kind]}</dd>
          <dt>狀態</dt>
          <dd className={`review-side-status status-${selected.status}`}>
            {STATUS_LABELS[selected.status]}
          </dd>
          <dt>風險</dt>
          <dd>{RISK_LABELS[selected.risk]}</dd>
          <dt>報告路徑</dt>
          <dd className="mono small break-all">{selected.reportPath}</dd>
          <dt>Sidecar</dt>
          <dd className="mono small break-all">{selected.sidecarPath}</dd>
          {selected.contentHash ? (
            <>
              <dt>內容 hash</dt>
              <dd className="mono small break-all">{selected.contentHash}</dd>
            </>
          ) : null}
          {selected.branch ? (
            <>
              <dt>Branch</dt>
              <dd className="mono small break-all">{selected.branch}</dd>
            </>
          ) : null}
          {selected.commit ? (
            <>
              <dt>Commit</dt>
              <dd className="mono small break-all">{selected.commit}</dd>
            </>
          ) : null}
          {selected.worktree ? (
            <>
              <dt>Worktree</dt>
              <dd className="mono small break-all">{selected.worktree}</dd>
            </>
          ) : null}
          <dt>決策時間</dt>
          <dd>{formatTime(selected.decidedAt)}</dd>
          {selected.decisionNote ? (
            <>
              <dt>目前註記</dt>
              <dd className="small break-all">{selected.decisionNote}</dd>
            </>
          ) : null}
        </dl>
        {selected.error ? (
          <div className="error-box" role="alert">
            {selected.error}
          </div>
        ) : null}
      </section>
      <section className="side-section" aria-label="決策歷史">
        <h3>決策歷史（{history.length}）</h3>
        {history.length === 0 ? (
          <p className="muted small">尚未記錄任何決策。</p>
        ) : (
          <ul className="review-history-list">
            {history.map((entry, index) => (
              <li key={`${entry.decidedAt}-${index}`} className="small">
                <strong>{DECISION_LABELS[entry.decision] ?? entry.decision}</strong> ·{' '}
                {formatTime(entry.decidedAt)}
                {entry.note ? <div className="muted break-all">{entry.note}</div> : null}
                <div className="mono muted small break-all">{entry.contentHash}</div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

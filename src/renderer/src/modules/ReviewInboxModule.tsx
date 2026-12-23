import { useEffect, useMemo, useState } from 'react'
import type { OpenSpecReviewDecision, OpenSpecReviewItem } from '../../../shared/types'
import { MarkdownView } from '../components/MarkdownView'
import { getMia } from '../lib/mia'
import { useAppStore } from '../store/app-store'
import { reviewItemFromOverview, useReviewInboxStore } from '../store/review-inbox-store'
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
const DECISION_LABELS: Record<OpenSpecReviewDecision, string> = {
  approved: '核准',
  changes_requested: '要求修改',
  deferred: '暫緩'
}

export function ReviewInboxModule(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const activeTab = useReviewWorkspaceStore((s) => s.activeTab)
  const pushToast = useAppStore((s) => s.pushToast)
  const overview = useReviewInboxStore((s) => s.overview)
  const loading = useReviewInboxStore((s) => s.loading)
  const error = useReviewInboxStore((s) => s.error)
  const selectedId = useReviewInboxStore((s) => s.selectedId)
  const report = useReviewInboxStore((s) => s.report)
  const reportLoading = useReviewInboxStore((s) => s.reportLoading)
  const reportError = useReviewInboxStore((s) => s.reportError)
  const actionBusy = useReviewInboxStore((s) => s.actionBusy)
  const actionError = useReviewInboxStore((s) => s.actionError)
  const externalUpdatedAt = useReviewInboxStore((s) => s.externalUpdatedAt)
  const load = useReviewInboxStore((s) => s.load)
  const decide = useReviewInboxStore((s) => s.decide)
  const refreshFromExternalChange = useReviewInboxStore((s) => s.refreshFromExternalChange)
  const [noteDraft, setNoteDraft] = useState('')

  const selected = reviewItemFromOverview(overview, selectedId)
  const savedNote = selected?.decisionNote ?? ''
  const hasOverview = overview !== null
  useEffect(() => {
    setNoteDraft(savedNote)
  }, [selectedId, savedNote])

  useEffect(() => {
    if (activeModule !== 'openspec' || activeTab !== 'review') return
    if (!hasOverview) void load(true)
    const mia = getMia()
    if (!mia) return
    const offChanged = mia.openspec.onChanged(() => {
      void refreshFromExternalChange()
    })
    return offChanged
  }, [activeModule, activeTab, hasOverview, load, refreshFromExternalChange])

  const riskLabel = selected ? RISK_LABELS[selected.risk] : ''
  const history = useMemo(
    () => (selected?.history ?? []).slice().sort((a, b) => b.decidedAt.localeCompare(a.decidedAt)),
    [selected]
  )
  const noteDirty = noteDraft.trim() !== savedNote.trim()

  const choose = async (decision: OpenSpecReviewDecision): Promise<void> => {
    if (!selected || actionBusy) return
    const result = await decide(decision, noteDraft.trim())
    if (result.ok) pushToast('success', `已記錄審核決策：${DECISION_LABELS[decision]}`)
    else if (result.message) pushToast('error', `審核決策儲存失敗：${result.message}`)
  }

  if (loading && !overview) {
    return (
      <div className="module-scroll openspec-module review-inbox-module" aria-label="審核模組">
        <p className="muted">正在載入審核收件匣…</p>
      </div>
    )
  }

  if (error) {
    return (
      <div className="module-scroll openspec-module review-inbox-module" aria-label="審核模組">
        <div className="error-box" role="alert">
          <span>載入審核收件匣失敗：{error}</span>
          <button type="button" className="btn btn-small" onClick={() => void load(true)}>
            重試
          </button>
        </div>
      </div>
    )
  }

  if (!selected) {
    return (
      <div className="module-scroll openspec-module review-inbox-module" aria-label="審核模組">
        <div className="empty-state">
          <h2>目前沒有待審核文件</h2>
          <p className="muted">
            將 <code>review.json</code> 放入 <code>openspec/reviews/</code> 並指向工作區內的報告文件，
            即可在此審閱並記錄決策。
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="module-fill openspec-module review-inbox-module" aria-label="審核模組">
      <div className="openspec-header review-inbox-header">
        <div className="openspec-header-main">
          <div className="openspec-title-row">
            <h2>{selected.title}</h2>
            <span className={`review-badge status-${selected.status}`}>
              {STATUS_LABELS[selected.status]}
            </span>
            <span className="review-badge kind">{KIND_LABELS[selected.kind]}</span>
            {riskLabel ? (
              <span className={`review-badge risk-${selected.risk}`}>{riskLabel}</span>
            ) : null}
          </div>
          {selected.summary ? <p className="muted small">{selected.summary}</p> : null}
          <p className="muted small mono break-all review-item-source">
            {selected.reportPath}
            {selected.branch ? ` · ${selected.branch}` : ''}
            {selected.commit ? ` @ ${selected.commit}` : ''}
          </p>
        </div>
      </div>

      <div className="review-decision-toolbar" role="region" aria-label="審核決策">
        <label className="review-note-field">
          <span className="muted small">審核註記（選填）</span>
          <textarea
            aria-label="審核註記"
            rows={2}
            maxLength={2000}
            value={noteDraft}
            placeholder="記錄決策理由、要求修改項目或風險備註…"
            disabled={actionBusy || selected.status === 'invalid'}
            onChange={(event) => setNoteDraft(event.target.value)}
          />
        </label>
        <div className="form-actions review-decision-actions">
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={actionBusy || selected.status === 'invalid' || !selected.contentHash}
            onClick={() => void choose('approved')}
          >
            核准
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={actionBusy || selected.status === 'invalid' || !selected.contentHash}
            onClick={() => void choose('changes_requested')}
          >
            要求修改
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={actionBusy || selected.status === 'invalid' || !selected.contentHash}
            onClick={() => void choose('deferred')}
          >
            暫緩
          </button>
          {noteDirty && savedNote ? (
            <span className="muted small">註記修改後請選擇右側決策按鈕儲存</span>
          ) : null}
        </div>
        {selected.decidedAt ? (
          <p className="muted small review-decision-current">
            目前決策：{STATUS_LABELS[selected.status]} · {new Date(selected.decidedAt).toLocaleString('zh-TW')}
            {selected.decisionNote ? ` · ${selected.decisionNote}` : ''}
          </p>
        ) : null}
        {actionError ? (
          <div className="error-box" role="alert">
            {actionError}
          </div>
        ) : null}
        {externalUpdatedAt ? (
          <span className="muted small openspec-refresh-notice" role="status">
            已自動重新載入更新（{new Date(externalUpdatedAt).toLocaleTimeString('zh-TW')}）
          </span>
        ) : null}
      </div>

      {history.length > 0 ? (
        <div className="review-history-strip" aria-label="審核歷史">
          <span className="muted small">歷史：</span>
          {history.slice(0, 4).map((entry, index) => (
            <span key={`${entry.decidedAt}-${index}`} className="review-history-item muted small">
              {DECISION_LABELS[entry.decision]} · {new Date(entry.decidedAt).toLocaleString('zh-TW')}
              {entry.note ? ` — ${entry.note}` : ''}
            </span>
          ))}
        </div>
      ) : null}

      <div className="openspec-doc-scroll">
        {selected.error ? (
          <div className="error-box" role="alert">
            {selected.error}
          </div>
        ) : reportLoading && !report ? (
          <p className="muted">正在載入審核報告…</p>
        ) : reportError ? (
          <div className="error-box" role="alert">
            {reportError}
          </div>
        ) : report ? (
          <div className="openspec-doc-card review-report-card">
            <MarkdownView content={report.content} />
          </div>
        ) : (
          <p className="muted">此審核項目沒有可顯示的報告內容。</p>
        )}
      </div>
    </div>
  )
}

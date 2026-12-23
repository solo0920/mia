import { useEffect } from 'react'
import { AcceptanceItemCode } from '../components/AcceptanceItemCode'
import { MarkdownView } from '../components/MarkdownView'
import { getMia } from '../lib/mia'
import { useAppStore } from '../store/app-store'
import { useAcceptanceRecordsStore } from '../store/acceptance-records-store'

function formatTime(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('zh-TW')
}

export function AcceptanceRecordsModule(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const overview = useAcceptanceRecordsStore((s) => s.overview)
  const loading = useAcceptanceRecordsStore((s) => s.loading)
  const error = useAcceptanceRecordsStore((s) => s.error)
  const selectedChangePath = useAcceptanceRecordsStore((s) => s.selectedChangePath)
  const detail = useAcceptanceRecordsStore((s) => s.detail)
  const detailLoading = useAcceptanceRecordsStore((s) => s.detailLoading)
  const detailError = useAcceptanceRecordsStore((s) => s.detailError)
  const selectedItemIndex = useAcceptanceRecordsStore((s) => s.selectedItemIndex)
  const externalUpdatedAt = useAcceptanceRecordsStore((s) => s.externalUpdatedAt)
  const load = useAcceptanceRecordsStore((s) => s.load)
  const refreshFromExternalChange = useAcceptanceRecordsStore(
    (s) => s.refreshFromExternalChange
  )

  useEffect(() => {
    if (activeModule !== 'acceptance-records') return
    void load(true)
    const mia = getMia()
    if (!mia) return
    const offChanged = mia.openspec.onChanged(() => {
      void refreshFromExternalChange()
    })
    return offChanged
  }, [activeModule, load, refreshFromExternalChange])

  if (!overview) {
    if (error) {
      return (
        <div className="module-scroll openspec-module acceptance-records-module" aria-label="驗收記錄模組">
          <div className="error-box" role="alert">
            <span>載入驗收記錄失敗：{error}</span>
            <button type="button" className="btn btn-small" onClick={() => void load(true)}>
              重試
            </button>
          </div>
        </div>
      )
    }
    return (
      <div className="module-scroll openspec-module acceptance-records-module" aria-label="驗收記錄模組">
        <p className="muted">{loading ? '正在載入驗收記錄…' : '正在準備驗收記錄…'}</p>
      </div>
    )
  }

  if (!overview.workspaceFound) {
    return (
      <div className="module-scroll openspec-module acceptance-records-module" aria-label="驗收記錄模組">
        <div className="empty-state">
          <h2>找不到 OpenSpec 工作區</h2>
          <p className="muted">
            請在專案目錄（含 <code>openspec/changes</code>）啟動 MIA，或設定
            <code>MIA_OPENSPEC_ROOT</code> 指向專案根目錄。
          </p>
        </div>
      </div>
    )
  }

  if (overview.records.length === 0) {
    return (
      <div className="module-scroll openspec-module acceptance-records-module" aria-label="驗收記錄模組">
        <div className="empty-state acceptance-records-empty">
          <h2>尚無驗收記錄</h2>
          <p className="muted">
            完成驗收動作或歸檔後，系統會在此保存唯讀的驗收備份快照。
          </p>
        </div>
      </div>
    )
  }

  const selectedRecord =
    overview.records.find((record) => record.workspacePath === selectedChangePath) ??
    overview.records[0] ??
    null
  const items = detail?.items ?? []
  const selectedItem =
    selectedItemIndex !== null ? items[selectedItemIndex] ?? null : items[0] ?? null
  const selectedItemPosition = selectedItem ? items.indexOf(selectedItem) : -1

  return (
    <div className="module-fill openspec-module acceptance-records-module" aria-label="驗收記錄模組">
      <div className="openspec-header acceptance-header acceptance-records-header">
        <div className="openspec-header-main">
          <div className="openspec-title-row">
            <h2>{selectedRecord?.change ?? detail?.change ?? '驗收記錄'}</h2>
            {selectedRecord?.archivedPath || detail?.archivedPath ? (
              <span className="openspec-badge status-archived acceptance-records-archived-badge">
                已歸檔
              </span>
            ) : (
              <span className="openspec-badge acceptance-badge pending">備份中</span>
            )}
            <span
              className={`openspec-badge acceptance-badge ${
                (detail?.manualAcceptancePassed ?? selectedRecord?.manualAcceptancePassed)
                  ? 'passed'
                  : 'pending'
              }`}
            >
              {(detail?.manualAcceptancePassed ?? selectedRecord?.manualAcceptancePassed)
                ? '人工驗收通過'
                : '待人工驗收'}
            </span>
          </div>
          {(detail?.summary ?? selectedRecord?.summary) ? (
            <p className="muted small openspec-summary">
              {detail?.summary ?? selectedRecord?.summary}
            </p>
          ) : null}
          <div className="openspec-progress-row">
            <span>
              驗收項目：
              {detail?.acceptedItems ?? selectedRecord?.acceptedItems ?? 0}/
              {detail?.totalItems ?? selectedRecord?.totalItems ?? 0}
            </span>
            <span>
              文件驗收：
              {detail?.acceptedCount ?? selectedRecord?.acceptedCount ?? 0}/
              {detail?.totalDocuments ?? selectedRecord?.totalDocuments ?? 0}
            </span>
            {selectedRecord?.archivedPath || detail?.archivedPath ? (
              <span>
                歸檔路徑：
                <span className="mono small">
                  {detail?.archivedPath ?? selectedRecord?.archivedPath}
                </span>
              </span>
            ) : null}
            {selectedRecord?.archivedAt || detail?.archivedAt ? (
              <span>歸檔時間：{formatTime(detail?.archivedAt ?? selectedRecord?.archivedAt ?? null)}</span>
            ) : null}
            <span className="mono small muted">{selectedRecord?.workspacePath ?? detail?.workspacePath}</span>
          </div>
        </div>
      </div>

      <div className="openspec-doc-toolbar acceptance-records-toolbar">
        <span className="muted small acceptance-records-readonly" role="note">
          唯讀：驗收記錄僅供查閱，不提供修改、驗收或歸檔操作。
        </span>
        {detail?.updatedAt ? (
          <span className="muted small">備份更新：{formatTime(detail.updatedAt)}</span>
        ) : null}
        {externalUpdatedAt ? (
          <span className="muted small openspec-refresh-notice" role="status">
            已自動重新載入更新（{new Date(externalUpdatedAt).toLocaleTimeString('zh-TW')}）
          </span>
        ) : null}
      </div>

      <div className="openspec-doc-scroll">
        {detailLoading && !detail ? (
          <div className="openspec-doc-card acceptance-doc-card">
            <p className="muted">正在載入驗收記錄內容…</p>
          </div>
        ) : detailError ? (
          <div className="error-box" role="alert">
            {detailError}
          </div>
        ) : detail ? (
          <>
            {selectedItem ? (
              <section
                className="openspec-doc-card acceptance-doc-card acceptance-item-card acceptance-records-item-card"
                aria-label="驗收記錄項目內容"
              >
                <div className="acceptance-doc-banner">
                  <span
                    className={`acceptance-doc-state ${
                      selectedItem.accepted ? 'passed' : 'pending'
                    }`}
                    role="status"
                  >
                    {selectedItem.accepted ? '✓ 已驗收通過' : '○ 尚未驗收'} · 驗收項目{' '}
                    {selectedItemPosition + 1}/{items.length}
                  </span>
                  <span className="muted small mono break-all">
                    {selectedItem.path}
                    {selectedItem.line ? `:${selectedItem.line}` : ''}
                    {selectedItem.acceptedAt
                      ? ` · 驗收時間 ${formatTime(selectedItem.acceptedAt)}`
                      : ''}
                  </span>
                </div>
                <div className="acceptance-item-header">
                  <h3>{selectedItem.label}</h3>
                  {selectedItem.symbol ? (
                    <p className="muted small mono break-all">
                      函式／元件：{selectedItem.symbol}
                    </p>
                  ) : null}
                  {selectedItem.note ? (
                    <p className="muted small">檢查重點：{selectedItem.note}</p>
                  ) : null}
                </div>
                {selectedItem.content ? (
                  selectedItem.content.kind === 'markdown' ? (
                    <div className="acceptance-item-markdown">
                      <MarkdownView content={selectedItem.content.content} />
                    </div>
                  ) : (
                    <AcceptanceItemCode
                      name={selectedItem.content.name}
                      content={selectedItem.content.content}
                    />
                  )
                ) : (
                  <p className="muted acceptance-records-no-content">此項目無備份內容。</p>
                )}
              </section>
            ) : (
              <div className="openspec-doc-card acceptance-doc-card acceptance-item-empty">
                <h3>驗收項目</h3>
                <p className="muted">此 change 沒有逐項驗收項目備份。</p>
              </div>
            )}

            {detail.documents.length > 0 ? (
              <section
                className="openspec-doc-card acceptance-doc-card acceptance-records-documents"
                aria-label="文件驗收狀態"
              >
                <h3>文件驗收狀態</h3>
                <ul className="acceptance-history-list">
                  {detail.documents.map((doc) => (
                    <li
                      key={doc.path}
                      className={`acceptance-history-item${doc.accepted ? ' accepted' : ' revoked'}`}
                    >
                      <div className="acceptance-history-row">
                        <span
                          className={
                            doc.accepted
                              ? 'acceptance-state-passed'
                              : 'acceptance-state-pending'
                          }
                        >
                          {doc.accepted ? '✓ 已驗收通過' : '○ 尚未驗收'}
                        </span>
                        <span className="muted small">
                          {doc.acceptedAt ? formatTime(doc.acceptedAt) : '—'}
                        </span>
                      </div>
                      <div className="acceptance-history-target">{doc.title}</div>
                      <div className="mono small muted break-all">{doc.path}</div>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <section
              className="openspec-doc-card acceptance-doc-card acceptance-history-card acceptance-records-history"
              aria-label="驗收事件歷史"
            >
              <h3>驗收事件歷史</h3>
              {detail.history.length === 0 ? (
                <p className="muted">尚無驗收事件紀錄。</p>
              ) : (
                <ul className="acceptance-history-list">
                  {detail.history.map((record, index) => (
                    <li
                      key={`${record.at}-${record.path}-${record.index ?? ''}-${record.accepted}-${index}`}
                      className={`acceptance-history-item${
                        record.accepted ? ' accepted' : ' revoked'
                      }`}
                    >
                      <div className="acceptance-history-row">
                        <span
                          className={
                            record.accepted
                              ? 'acceptance-state-passed'
                              : 'acceptance-state-pending'
                          }
                        >
                          {record.accepted ? '✓ 驗收通過' : '↺ 取消驗收通過'}
                        </span>
                        <span className="muted small">{formatTime(record.at)}</span>
                      </div>
                      <div className="acceptance-history-target">
                        {record.kind === 'item' && typeof record.index === 'number'
                          ? `驗收項目 ${record.index + 1}：${record.label}`
                          : record.label}
                      </div>
                      <div className="mono small muted break-all">{record.path}</div>
                      {record.note ? (
                        <p className="acceptance-history-note">註記：{record.note}</p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        ) : null}
      </div>
    </div>
  )
}

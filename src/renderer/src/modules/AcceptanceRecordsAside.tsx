import { useEffect } from 'react'
import { useAppStore } from '../store/app-store'
import { useAcceptanceRecordsStore } from '../store/acceptance-records-store'

export function AcceptanceRecordsAside(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const overview = useAcceptanceRecordsStore((s) => s.overview)
  const loading = useAcceptanceRecordsStore((s) => s.loading)
  const error = useAcceptanceRecordsStore((s) => s.error)
  const selectedChangePath = useAcceptanceRecordsStore((s) => s.selectedChangePath)
  const detail = useAcceptanceRecordsStore((s) => s.detail)
  const detailLoading = useAcceptanceRecordsStore((s) => s.detailLoading)
  const detailError = useAcceptanceRecordsStore((s) => s.detailError)
  const selectedItemIndex = useAcceptanceRecordsStore((s) => s.selectedItemIndex)
  const load = useAcceptanceRecordsStore((s) => s.load)
  const selectChange = useAcceptanceRecordsStore((s) => s.selectChange)
  const selectRecordItem = useAcceptanceRecordsStore((s) => s.selectRecordItem)

  useEffect(() => {
    if (activeModule !== 'acceptance-records') return
    void load(true)
  }, [activeModule, load])

  const selectedRecord =
    overview?.records.find((record) => record.workspacePath === selectedChangePath) ??
    overview?.records[0] ??
    null

  return (
    <div className="aside-inner openspec-aside acceptance-aside acceptance-records-aside">
      <div className="section-heading">
        <h2 className="aside-title">驗收記錄</h2>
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
        overview.records.length === 0 ? (
          <p className="empty-hint">尚無驗收記錄。</p>
        ) : (
          <>
            <section
              className="aside-section acceptance-records-change-section"
              aria-label="驗收記錄 change 清單"
            >
              <h3>備份 change（{overview.records.length}）</h3>
              <ul className="acceptance-records-change-list">
                {overview.records.map((record) => {
                  const active = record.workspacePath === selectedRecord?.workspacePath
                  const archived = Boolean(record.archivedPath)
                  return (
                    <li key={record.workspacePath}>
                      <button
                        type="button"
                        className={`acceptance-records-change${active ? ' selected' : ''}${
                          archived ? ' archived' : ''
                        }`}
                        aria-current={active ? 'page' : undefined}
                        aria-label={`${record.change}${
                          archived ? '（已歸檔）' : ''
                        }：驗收進度 ${record.acceptedItems}/${record.totalItems}`}
                        title={`${record.change} — ${record.workspacePath}`}
                        onClick={() => void selectChange(record.workspacePath)}
                      >
                        <span className="acceptance-records-change-head">
                          <span className="acceptance-records-change-name">
                            {record.change}
                          </span>
                          {archived ? (
                            <span className="acceptance-records-archived-badge">已歸檔</span>
                          ) : null}
                        </span>
                        <span className="muted small">
                          驗收進度 {record.acceptedItems}/{record.totalItems} · 人工驗收{' '}
                          {record.manualAcceptancePassed ? '已通過' : '尚未通過'}
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
            {selectedRecord ? (
              <section
                className="aside-section acceptance-item-section acceptance-records-item-section"
                aria-label="驗收記錄項目"
              >
                <h3>
                  驗收項目（
                  {detail?.items.length ?? selectedRecord.totalItems}）
                </h3>
                {detailLoading && !detail ? (
                  <p className="muted small">正在載入驗收記錄…</p>
                ) : detailError ? (
                  <div className="error-box" role="alert">
                    {detailError}
                  </div>
                ) : detail ? (
                  detail.items.length === 0 ? (
                    <p className="empty-hint">此 change 尚無驗收項目備份。</p>
                  ) : (
                    <ul className="acceptance-item-list">
                      {detail.items.map((item, index) => {
                        const active = selectedItemIndex === index
                        return (
                          <li key={`${item.path}-${item.symbol ?? ''}-${index}`}>
                            <button
                              type="button"
                              className={`acceptance-item${active ? ' selected' : ''}${
                                item.accepted ? ' accepted' : ''
                              }`}
                              aria-current={active ? 'page' : undefined}
                              aria-label={`${
                                item.accepted ? '已驗收通過' : '尚未驗收'
                              }：驗收項目 ${index + 1}：${item.label}（${item.path}）`}
                              title={`${item.label} — ${item.path}`}
                              onClick={() => selectRecordItem(index)}
                            >
                              <span className="acceptance-item-check" aria-hidden="true">
                                {item.accepted ? '✓' : '○'}
                              </span>
                              <span className="acceptance-item-index" aria-hidden="true">
                                {index + 1}.
                              </span>
                              <span className="acceptance-item-body">
                                <span className="acceptance-item-label">{item.label}</span>
                                <span className="acceptance-item-path mono small break-all">
                                  {item.path}
                                  {item.line ? `:${item.line}` : ''}
                                  {item.symbol ? ` · ${item.symbol}` : ''}
                                </span>
                                {item.note ? (
                                  <span className="acceptance-item-note muted small">
                                    {item.note}
                                  </span>
                                ) : null}
                                {item.acceptanceNote ? (
                                  <span className="acceptance-item-note muted small">
                                    註記：{item.acceptanceNote}
                                  </span>
                                ) : null}
                              </span>
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  )
                ) : null}
              </section>
            ) : null}
          </>
        )
      ) : loading && !overview ? (
        <p className="muted small">正在載入驗收記錄…</p>
      ) : null}
    </div>
  )
}

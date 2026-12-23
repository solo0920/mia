import { useEffect } from 'react'
import { useAppStore } from '../store/app-store'
import { useAcceptanceStore } from '../store/acceptance-store'
import { useReviewWorkspaceStore } from '../store/review-workspace-store'

export function AcceptanceAsideContent({
  embedded = false
}: {
  embedded?: boolean
} = {}): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const activeTab = useReviewWorkspaceStore((s) => s.activeTab)
  const overview = useAcceptanceStore((s) => s.overview)
  const loading = useAcceptanceStore((s) => s.loading)
  const error = useAcceptanceStore((s) => s.error)
  const selectedChangePath = useAcceptanceStore((s) => s.selectedChangePath)
  const selectedItemIndex = useAcceptanceStore((s) => s.selectedItemIndex)
  const load = useAcceptanceStore((s) => s.load)
  const selectChange = useAcceptanceStore((s) => s.selectChange)
  const selectAcceptanceItem = useAcceptanceStore((s) => s.selectAcceptanceItem)

  useEffect(() => {
    if (activeModule !== 'openspec' || activeTab !== 'acceptance') return
    void load(true)
  }, [activeModule, activeTab, load])

  const selectedChange =
    overview?.changes.find((change) => change.workspacePath === selectedChangePath) ??
    overview?.changes[0] ??
    null

  return (
    <div className={embedded ? 'openspec-aside-pane acceptance-aside' : 'aside-inner openspec-aside acceptance-aside'}>
      <div className={`section-heading${embedded ? ' openspec-pane-toolbar' : ''}`}>
        {embedded ? null : <h2 className="aside-title">驗收</h2>}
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
        overview.changes.length === 0 ? (
          <p className="empty-hint">目前沒有待人工驗收的 change。</p>
        ) : (
          <>
            <label className="acceptance-change-picker">
              <span className="muted small">待驗收 change</span>
              <select
                aria-label="選擇驗收 change"
                value={selectedChange?.workspacePath ?? ''}
                onChange={(e) => void selectChange(e.target.value)}
              >
                {overview.changes.map((change) => (
                  <option key={change.workspacePath} value={change.workspacePath}>
                    {change.name}（{change.acceptedItems}/{change.totalItems}）
                  </option>
                ))}
              </select>
            </label>
            {selectedChange ? (
              <section className="aside-section acceptance-item-section" aria-label="驗收項目">
                <h3>
                  驗收項目（
                  {selectedChange.acceptanceSetupError
                    ? '未設定'
                    : selectedChange.acceptanceTask?.locations?.length ?? 0}
                  ）
                </h3>
                {selectedChange.acceptanceSetupError ? (
                  <p className="error-box" role="alert">
                    無法進行人工驗收：{selectedChange.acceptanceSetupError}
                  </p>
                ) : (selectedChange.acceptanceTask?.locations?.length ?? 0) === 0 ? (
                  <p className="empty-hint">此 change 尚未設定驗收項目。</p>
                ) : (
                  <ul className="acceptance-item-list">
                    {(selectedChange.acceptanceTask?.locations ?? []).map((item, index) => {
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
                            title={`${item.label} — ${item.path}${item.note ? `\n${item.note}` : ''}`}
                            onClick={() => void selectAcceptanceItem(index)}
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
                            </span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </section>
            ) : null}
          </>
        )
      ) : loading && !overview ? (
        <p className="muted small">正在載入人工驗收文件…</p>
      ) : null}
    </div>
  )
}

export function AcceptanceAside(): React.JSX.Element {
  return <AcceptanceAsideContent />
}

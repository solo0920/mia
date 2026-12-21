import { useEffect } from 'react'
import { useAppStore } from '../store/app-store'
import { useAcceptanceStore } from '../store/acceptance-store'

function docDirectory(changePath: string, docPath: string): string {
  const prefix = `${changePath}/`
  const relative = docPath.startsWith(prefix) ? docPath.slice(prefix.length) : docPath
  const slash = relative.lastIndexOf('/')
  return slash > 0 ? relative.slice(0, slash) : ''
}

export function AcceptanceAside(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const overview = useAcceptanceStore((s) => s.overview)
  const loading = useAcceptanceStore((s) => s.loading)
  const error = useAcceptanceStore((s) => s.error)
  const selectedChangePath = useAcceptanceStore((s) => s.selectedChangePath)
  const selectedDocPath = useAcceptanceStore((s) => s.selectedDocPath)
  const load = useAcceptanceStore((s) => s.load)
  const selectChange = useAcceptanceStore((s) => s.selectChange)
  const selectDocument = useAcceptanceStore((s) => s.selectDocument)

  useEffect(() => {
    if (activeModule !== 'acceptance') return
    void load(true)
  }, [activeModule, load])

  const selectedChange =
    overview?.changes.find((change) => change.workspacePath === selectedChangePath) ??
    overview?.changes[0] ??
    null

  return (
    <div className="aside-inner openspec-aside acceptance-aside">
      <div className="section-heading">
        <h2 className="aside-title">驗收</h2>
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
                    {change.name}（{change.acceptedCount}/{change.totalDocuments}）
                  </option>
                ))}
              </select>
            </label>
            {selectedChange ? (
              <section className="aside-section acceptance-doc-section" aria-label="人工驗收文件">
                <h3>文件（{selectedChange.totalDocuments}）</h3>
                {selectedChange.totalDocuments === 0 ? (
                  <p className="empty-hint">此 change 沒有可驗收的文件。</p>
                ) : (
                  <ul className="acceptance-doc-list">
                    {selectedChange.documents.map((doc) => {
                      const active = selectedDocPath === doc.path
                      const dir = docDirectory(selectedChange.workspacePath, doc.path)
                      const label = `${dir ? `${dir}/` : ''}${doc.name}`
                      const statusLabel = doc.accepted ? '已驗收通過' : '尚未驗收'
                      return (
                        <li key={doc.path}>
                          <button
                            type="button"
                            className={`acceptance-doc-item${active ? ' selected' : ''}${
                              doc.accepted ? ' accepted' : ''
                            }`}
                            aria-current={active ? 'page' : undefined}
                            aria-label={`${label}（${statusLabel}）`}
                            title={`${doc.path}（${statusLabel}）`}
                            onClick={() => void selectDocument(doc.path)}
                          >
                            <span className="acceptance-doc-check" aria-hidden="true">
                              {doc.accepted ? '✓' : '○'}
                            </span>
                            <span className="acceptance-doc-labels">
                              <span className="acceptance-doc-name">{doc.name}</span>
                              {dir ? <span className="acceptance-doc-dir">{dir}</span> : null}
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

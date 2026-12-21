import {
  selectedChangeFromState,
  useOpenSpecStore
} from '../store/openspec-store'

export function OpenSpecSidePane(): React.JSX.Element {
  const overview = useOpenSpecStore((s) => s.overview)
  const selectedKey = useOpenSpecStore((s) => s.selectedKey)
  const load = useOpenSpecStore((s) => s.load)
  const loading = useOpenSpecStore((s) => s.loading)
  const selected = selectedChangeFromState(overview, selectedKey)

  if (!overview) {
    return (
      <div className="side-empty">
        <p className="muted">正在載入 OpenSpec 摘要…</p>
      </div>
    )
  }
  return (
    <div className="side-pane-body">
      {selected ? (
        <section className="side-section" aria-label="所選 change">
          <h3>{selected.name}</h3>
          <dl className="summary-list">
            <dt>狀態</dt>
            <dd>{selected.archived ? '已歸檔' : selected.status}</dd>
            <dt>任務</dt>
            <dd>
              {selected.completedTasks}/{selected.totalTasks}
            </dd>
            <dt>驗證</dt>
            <dd>
              {selected.validateValid === true
                ? '通過'
                : selected.validateValid === false
                  ? '失敗'
                  : '未知'}
            </dd>
            <dt>路徑</dt>
            <dd className="mono small break-all">{selected.workspacePath}</dd>
          </dl>
        </section>
      ) : null}
      {selected && selected.documents.length > 0 ? (
        <section className="side-section" aria-label="文件">
          <h3>文件</h3>
          <ul className="openspec-side-doc-list">
            {selected.documents.map((doc) => (
              <li key={doc.path} className="small">
                <span className="mono">{doc.name}</span>
                {doc.kind === 'spec' ? <span className="muted">（{doc.title}）</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {selected && selected.remainingTasks.length > 0 ? (
        <section className="side-section" aria-label="未完成任務">
          <h3>未完成任務（{selected.remainingTasks.length}）</h3>
          <ul className="openspec-remaining-list">
            {selected.remainingTasks.slice(0, 15).map((task) => (
              <li key={task} className="small">
                {task}
              </li>
            ))}
          </ul>
          {selected.remainingTasks.length > 15 ? (
            <p className="muted small">…另有 {selected.remainingTasks.length - 15} 項</p>
          ) : null}
        </section>
      ) : null}
      {selected && selected.specDeltas.length > 0 ? (
        <section className="side-section" aria-label="規格變更">
          <h3>規格變更</h3>
          <ul className="openspec-remaining-list">
            {selected.specDeltas.map((delta) => (
              <li key={delta.path} className="small">
                {delta.capability}：+{delta.added} ~{delta.modified} -{delta.removed} R{delta.renamed}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="side-section" aria-label="OpenSpec 工作區">
        <div className="section-heading">
          <h3>工作區</h3>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => void load(true)}
            disabled={loading}
          >
            重新整理
          </button>
        </div>
        <dl className="summary-list">
          <dt>根目錄</dt>
          <dd className="mono small break-all">{overview.workspaceRoot ?? '未找到'}</dd>
          <dt>OpenSpec CLI</dt>
          <dd>{overview.cliAvailable ? '可用' : '不可用'}</dd>
          {overview.cliMessage ? (
            <>
              <dt>訊息</dt>
              <dd className="small break-all">{overview.cliMessage}</dd>
            </>
          ) : null}
          <dt>待審 changes</dt>
          <dd>{overview.changes.length}</dd>
          <dt>已歸檔</dt>
          <dd>{overview.archived.length}</dd>
          <dt>主規格</dt>
          <dd>{overview.specs.length}</dd>
        </dl>
      </section>
    </div>
  )
}

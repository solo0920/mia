import { useAcceptanceRecordsStore } from '../store/acceptance-records-store'

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('zh-TW')
}

interface PriorNote {
  at: string
  accepted: boolean
  note: string
}

function collectPriorNotes(
  history: { at: string; accepted: boolean; note?: string; kind: string; path: string; index?: number }[],
  itemPath: string,
  itemIndex: number | null
): PriorNote[] {
  const seen = new Set<string>()
  return history
    .filter(
      (record) =>
        record.kind === 'item' &&
        record.path === itemPath &&
        (itemIndex === null || record.index === undefined || record.index === itemIndex) &&
        typeof record.note === 'string' &&
        record.note.trim() !== ''
    )
    .map((record) => ({
      at: record.at,
      accepted: record.accepted,
      note: record.note!.trim()
    }))
    .sort((a, b) => b.at.localeCompare(a.at))
    .filter((record) => {
      if (seen.has(record.note)) return false
      seen.add(record.note)
      return true
    })
}

export function AcceptanceRecordsSidePane(): React.JSX.Element {
  const overview = useAcceptanceRecordsStore((s) => s.overview)
  const loading = useAcceptanceRecordsStore((s) => s.loading)
  const detail = useAcceptanceRecordsStore((s) => s.detail)
  const detailLoading = useAcceptanceRecordsStore((s) => s.detailLoading)
  const detailError = useAcceptanceRecordsStore((s) => s.detailError)
  const selectedChangePath = useAcceptanceRecordsStore((s) => s.selectedChangePath)
  const selectedItemIndex = useAcceptanceRecordsStore((s) => s.selectedItemIndex)

  if (!overview) {
    return (
      <div className="side-empty">
        <p className="muted">
          {loading ? '正在載入驗收記錄資訊…' : '尚無驗收記錄資訊。'}
        </p>
      </div>
    )
  }

  if (!overview.workspaceFound) {
    return (
      <div className="side-empty">
        <p>找不到 OpenSpec 工作區。</p>
      </div>
    )
  }

  const selectedRecord =
    overview.records.find((record) => record.workspacePath === selectedChangePath) ??
    overview.records[0] ??
    null
  if (!selectedRecord) {
    return (
      <div className="side-empty">
        <p>尚無驗收記錄。</p>
        <p className="muted small">完成驗收動作或歸檔後，這裡會顯示備份項目的詳細資訊。</p>
      </div>
    )
  }

  if (detailLoading && !detail) {
    return (
      <div className="side-empty">
        <p className="muted">正在載入驗收記錄資訊…</p>
      </div>
    )
  }

  if (detailError) {
    return (
      <div className="side-empty">
        <div className="error-box" role="alert">
          {detailError}
        </div>
      </div>
    )
  }

  if (!detail) {
    return (
      <div className="side-empty">
        <p className="muted">尚無驗收記錄資訊。</p>
      </div>
    )
  }

  const items = detail.items
  const selectedItem =
    selectedItemIndex !== null ? items[selectedItemIndex] ?? null : items[0] ?? null
  const selectedItemPosition = selectedItem ? items.indexOf(selectedItem) : -1

  if (!selectedItem) {
    return (
      <div className="side-pane-body acceptance-side-pane acceptance-records-side-pane">
        <section className="side-section" aria-label="驗收記錄進度">
          <h3>驗收記錄</h3>
          <dl className="summary-list">
            <dt>Change</dt>
            <dd>{detail.change}</dd>
            <dt>歸檔狀態</dt>
            <dd>{detail.archivedPath ? '已歸檔' : '進行中'}</dd>
            {detail.archivedPath ? (
              <>
                <dt>歸檔路徑</dt>
                <dd className="mono small break-all">{detail.archivedPath}</dd>
              </>
            ) : null}
            {detail.archivedAt ? (
              <>
                <dt>歸檔時間</dt>
                <dd>{formatTime(detail.archivedAt)}</dd>
              </>
            ) : null}
            <dt>驗收項目</dt>
            <dd>
              {detail.acceptedItems}/{detail.totalItems}
            </dd>
            <dt>文件驗收</dt>
            <dd>
              {detail.acceptedCount}/{detail.totalDocuments}
            </dd>
            <dt>人工驗收</dt>
            <dd
              className={
                detail.manualAcceptancePassed
                  ? 'acceptance-state-passed'
                  : 'acceptance-state-pending'
              }
            >
              {detail.manualAcceptancePassed ? '已通過' : '尚未通過'}
            </dd>
            <dt>備份更新</dt>
            <dd>{formatTime(detail.updatedAt)}</dd>
          </dl>
          <p className="muted small">
            {items.length === 0
              ? '此 change 沒有逐項驗收項目備份。'
              : '請從左側選擇驗收項目。'}
          </p>
        </section>
      </div>
    )
  }

  const priorNotes = collectPriorNotes(
    detail.history,
    selectedItem.path,
    selectedItemIndex ?? selectedItemPosition
  )
  const backupNote = selectedItem.acceptanceNote?.trim() ?? ''

  return (
    <div className="side-pane-body acceptance-side-pane acceptance-records-side-pane">
      <section
        className="side-section acceptance-item-side-pane acceptance-records-item-info"
        aria-label="驗收記錄項目資訊"
      >
        <h3>項目資訊</h3>
        <dl className="summary-list">
          <dt>驗收項目</dt>
          <dd>
            {selectedItemPosition + 1}. {selectedItem.label}
          </dd>
          <dt>檔案路徑</dt>
          <dd className="mono small break-all">{selectedItem.path}</dd>
          {selectedItem.symbol ? (
            <>
              <dt>函式／元件</dt>
              <dd className="mono small break-all">{selectedItem.symbol}</dd>
            </>
          ) : null}
          {selectedItem.line ? (
            <>
              <dt>行號</dt>
              <dd>{selectedItem.line}</dd>
            </>
          ) : null}
          {selectedItem.note ? (
            <>
              <dt>檢查重點</dt>
              <dd>{selectedItem.note}</dd>
            </>
          ) : null}
          <dt>Change</dt>
          <dd>{detail.change}</dd>
          <dt>歸檔狀態</dt>
          <dd>{detail.archivedPath ? '已歸檔' : '進行中'}</dd>
          <dt>項目狀態</dt>
          <dd
            className={
              selectedItem.accepted ? 'acceptance-state-passed' : 'acceptance-state-pending'
            }
          >
            {selectedItem.accepted ? '已驗收通過' : '尚未通過'}
          </dd>
          <dt>驗收時間</dt>
          <dd>{selectedItem.accepted ? formatTime(selectedItem.acceptedAt) : '—'}</dd>
          <dt>人工驗收</dt>
          <dd
            className={
              detail.manualAcceptancePassed
                ? 'acceptance-state-passed'
                : 'acceptance-state-pending'
            }
          >
            {detail.manualAcceptancePassed ? '已通過（tasks.md 已勾選）' : '尚未通過'}
          </dd>
          <dt>備份更新</dt>
          <dd>{formatTime(detail.updatedAt)}</dd>
        </dl>
      </section>

      <section
        className="side-section acceptance-records-note-section"
        aria-label="目前註記"
      >
        <h3>目前註記</h3>
        {backupNote ? (
          <>
            <p className="acceptance-records-note-text">{backupNote}</p>
            {selectedItem.acceptanceNoteUpdatedAt ? (
              <p className="muted small">
                註記更新：{formatTime(selectedItem.acceptanceNoteUpdatedAt)}
              </p>
            ) : null}
          </>
        ) : (
          <p className="muted small">尚無註記。</p>
        )}
      </section>

      <section
        className="side-section acceptance-prior-notes acceptance-records-prior-notes"
        aria-label="先前註記"
      >
        <h3>先前註記</h3>
        {priorNotes.length === 0 ? (
          <p className="muted small">尚無先前註記。</p>
        ) : (
          <ul>
            {priorNotes.map((record, index) => (
              <li key={`${record.at}-${record.accepted}-${index}`}>
                <span className="muted small">
                  {formatTime(record.at)} · {record.accepted ? '驗收通過' : '取消驗收通過'}
                </span>
                <p>{record.note}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

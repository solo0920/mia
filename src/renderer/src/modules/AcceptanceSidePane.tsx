import type { OpenSpecDocumentKind } from '../../../shared/types'
import { useAppStore } from '../store/app-store'
import { useAcceptanceStore } from '../store/acceptance-store'

const KIND_LABELS: Record<OpenSpecDocumentKind, string> = {
  proposal: 'Proposal（提案）',
  design: 'Design（設計）',
  tasks: 'Tasks（任務）',
  spec: 'Delta Spec（規格變更）',
  other: '其他文件'
}

function formatTime(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('zh-TW')
}

export function AcceptanceSidePane(): React.JSX.Element {
  const pushToast = useAppStore((s) => s.pushToast)
  const overview = useAcceptanceStore((s) => s.overview)
  const loading = useAcceptanceStore((s) => s.loading)
  const selectedChangePath = useAcceptanceStore((s) => s.selectedChangePath)
  const doc = useAcceptanceStore((s) => s.doc)
  const docLoading = useAcceptanceStore((s) => s.docLoading)
  const docError = useAcceptanceStore((s) => s.docError)
  const actionBusy = useAcceptanceStore((s) => s.actionBusy)
  const actionError = useAcceptanceStore((s) => s.actionError)
  const acceptCurrent = useAcceptanceStore((s) => s.acceptCurrent)

  const selectedChange =
    overview?.changes.find((change) => change.workspacePath === selectedChangePath) ??
    overview?.changes[0] ??
    null

  if (!overview) {
    return (
      <div className="side-empty">
        <p className="muted">{loading ? '正在載入人工驗收資訊…' : '尚無人工驗收資訊。'}</p>
      </div>
    )
  }

  if (!selectedChange) {
    return (
      <div className="side-empty">
        <p>目前沒有待人工驗收的 change。</p>
        <p className="muted small">所有 change 都通過驗收並歸檔後，這裡不會再有待辦項目。</p>
      </div>
    )
  }

  const docState = doc
    ? selectedChange.documents.find((item) => item.path === doc.path) ?? null
    : null
  const staleDoc = Boolean(docState && doc && docState.hash !== doc.hash)
  const accepted = docState?.accepted === true
  const percent =
    selectedChange.totalDocuments > 0
      ? Math.round((selectedChange.acceptedCount / selectedChange.totalDocuments) * 100)
      : 0

  const runAccept = async (): Promise<void> => {
    const before = selectedChange
    const currentDoc = doc
    const result = await acceptCurrent()
    if (!result.ok) {
      pushToast('error', `驗收失敗：${result.message ?? '未知錯誤'}`)
      return
    }
    const after = useAcceptanceStore
      .getState()
      .overview?.changes.find((change) => change.name === before.name)
    if (!before.manualAcceptancePassed && after?.manualAcceptancePassed) {
      pushToast('success', `人工驗收已通過：${before.name}，可準備歸檔`)
    } else if (currentDoc) {
      pushToast('success', `已驗收通過：${currentDoc.name}`)
    }
  }

  return (
    <div className="side-pane-body acceptance-side-pane">
      <section className="side-section" aria-label="人工驗收進度">
        <h3>人工驗收進度</h3>
        <dl className="summary-list">
          <dt>Change</dt>
          <dd>{selectedChange.name}</dd>
          <dt>文件驗收</dt>
          <dd>
            {selectedChange.acceptedCount}/{selectedChange.totalDocuments}（{percent}%）
          </dd>
          <dt>人工驗收</dt>
          <dd
            className={
              selectedChange.manualAcceptancePassed
                ? 'acceptance-state-passed'
                : 'acceptance-state-pending'
            }
          >
            {selectedChange.manualAcceptancePassed ? '已通過' : '尚未通過'}
          </dd>
          <dt>任務進度</dt>
          <dd>
            {selectedChange.completedTasks}/{selectedChange.totalTasks}
          </dd>
          <dt>驗證</dt>
          <dd>
            {selectedChange.validateValid === true
              ? '通過'
              : selectedChange.validateValid === false
                ? '失敗'
                : '未知'}
          </dd>
          <dt>歸檔狀態</dt>
          <dd>
            {selectedChange.archiveReady
              ? '可一鍵歸檔'
              : selectedChange.archiveBlockers[0] ?? '尚未就緒'}
          </dd>
        </dl>
        <div
          className="acceptance-progress"
          role="progressbar"
          aria-label="文件驗收進度"
          aria-valuemin={0}
          aria-valuemax={selectedChange.totalDocuments}
          aria-valuenow={selectedChange.acceptedCount}
          aria-valuetext={`文件驗收 ${selectedChange.acceptedCount}/${selectedChange.totalDocuments}（${percent}%）`}
        >
          <span className="acceptance-progress-fill" style={{ width: `${percent}%` }} />
        </div>
      </section>

      <section className="side-section" aria-label="目前文件">
        <h3>目前文件</h3>
        {doc ? (
          <>
            <dl className="summary-list">
              <dt>文件名稱</dt>
              <dd>{doc.name}</dd>
              <dt>類型</dt>
              <dd>{KIND_LABELS[doc.kind] ?? doc.kind}</dd>
              <dt>路徑</dt>
              <dd className="mono small break-all">{doc.path}</dd>
              <dt>行數</dt>
              <dd>{doc.content.split(/\r\n|\n|\r/).length}</dd>
              <dt>字元數</dt>
              <dd>{doc.content.length}</dd>
              <dt>SHA-256</dt>
              <dd className="mono small break-all">{doc.hash}</dd>
              <dt>驗收狀態</dt>
              <dd
                className={
                  accepted ? 'acceptance-state-passed' : 'acceptance-state-pending'
                }
              >
                {accepted ? '已驗收通過' : '尚未驗收'}
              </dd>
              {docState?.acceptedAt ? (
                <>
                  <dt>驗收時間</dt>
                  <dd>{formatTime(docState.acceptedAt)}</dd>
                </>
              ) : null}
            </dl>
            {staleDoc ? (
              <p className="muted small acceptance-stale-note" role="status">
                文件內容已變更，請重新載入後再驗收。
              </p>
            ) : null}
            <button
              type="button"
              className="btn btn-primary acceptance-pass-btn"
              disabled={accepted || actionBusy || staleDoc}
              title={
                accepted
                  ? '此文件已驗收通過'
                  : staleDoc
                    ? '文件已變更，請重新載入'
                    : actionBusy
                      ? '正在更新驗收狀態…'
                      : '將此文件標記為已驗收通過'
              }
              onClick={() => void runAccept()}
            >
              {accepted ? '已驗收通過' : actionBusy ? '驗收中…' : '驗收通過'}
            </button>
            <p className="muted small acceptance-pass-hint">
              按下「驗收通過」後，此文件會標記為已驗收；全部文件通過時會自動完成人工驗收並勾選
              <code>[使用者驗收]</code>。
            </p>
          </>
        ) : (
          <p className="muted small">
            {docError ?? (docLoading ? '正在載入文件…' : '請從左側選擇要審閱的文件。')}
          </p>
        )}
        {actionError ? (
          <div className="error-box" role="alert">
            {actionError}
          </div>
        ) : null}
      </section>
    </div>
  )
}

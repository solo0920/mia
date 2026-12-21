import { useEffect, useState } from 'react'
import { MarkdownView } from '../components/MarkdownView'
import { getMia } from '../lib/mia'
import { useAppStore } from '../store/app-store'
import { useAcceptanceStore } from '../store/acceptance-store'
import { useOpenSpecStore } from '../store/openspec-store'

export function AcceptanceModule(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const pushToast = useAppStore((s) => s.pushToast)
  const overview = useAcceptanceStore((s) => s.overview)
  const loading = useAcceptanceStore((s) => s.loading)
  const error = useAcceptanceStore((s) => s.error)
  const selectedChangePath = useAcceptanceStore((s) => s.selectedChangePath)
  const doc = useAcceptanceStore((s) => s.doc)
  const docLoading = useAcceptanceStore((s) => s.docLoading)
  const docError = useAcceptanceStore((s) => s.docError)
  const actionBusy = useAcceptanceStore((s) => s.actionBusy)
  const actionError = useAcceptanceStore((s) => s.actionError)
  const externalUpdatedAt = useAcceptanceStore((s) => s.externalUpdatedAt)
  const load = useAcceptanceStore((s) => s.load)
  const refreshFromExternalChange = useAcceptanceStore((s) => s.refreshFromExternalChange)
  const archiveCurrent = useAcceptanceStore((s) => s.archiveCurrent)
  const [archiving, setArchiving] = useState(false)

  useEffect(() => {
    if (activeModule !== 'acceptance') return
    void load(true)
    const mia = getMia()
    if (!mia) return
    const offChanged = mia.openspec.onChanged(() => {
      void refreshFromExternalChange()
    })
    return offChanged
  }, [activeModule, load, refreshFromExternalChange])

  const selectedChange =
    overview?.changes.find((change) => change.workspacePath === selectedChangePath) ??
    overview?.changes[0] ??
    null

  if (!overview) {
    if (error) {
      return (
        <div className="module-scroll openspec-module acceptance-module" aria-label="驗收模組">
          <div className="error-box" role="alert">
            <span>載入人工驗收資料失敗：{error}</span>
            <button type="button" className="btn btn-small" onClick={() => void load(true)}>
              重試
            </button>
          </div>
        </div>
      )
    }
    return (
      <div className="module-scroll openspec-module acceptance-module" aria-label="驗收模組">
        <p className="muted">{loading ? '正在載入人工驗收文件…' : '正在準備人工驗收…'}</p>
      </div>
    )
  }

  if (!overview.workspaceFound) {
    return (
      <div className="module-scroll openspec-module acceptance-module" aria-label="驗收模組">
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

  if (!selectedChange) {
    return (
      <div className="module-scroll openspec-module acceptance-module" aria-label="驗收模組">
        <div className="empty-state">
          <h2>目前沒有待人工驗收的 change</h2>
          <p className="muted">
            待審 change 的 tasks.md 都會有獨立的 <code>[使用者驗收]</code> 任務；建立後即可在此逐份審閱文件並標記驗收通過。
          </p>
        </div>
      </div>
    )
  }

  const docState = doc
    ? selectedChange.documents.find((item) => item.path === doc.path) ?? null
    : null
  const accepted = docState?.accepted === true
  const percent =
    selectedChange.totalDocuments > 0
      ? Math.round((selectedChange.acceptedCount / selectedChange.totalDocuments) * 100)
      : 0
  const archiveReason = selectedChange.archiveReady
    ? '確認驗收並歸檔'
    : selectedChange.archiveBlockers.length > 0
      ? selectedChange.archiveBlockers.join('；')
      : '等待人工驗收完成'

  const goToOpenSpec = async (): Promise<void> => {
    const workspacePath = selectedChange.workspacePath
    try {
      const openSpec = useOpenSpecStore.getState()
      await openSpec.load(true)
      await openSpec.selectChange(workspacePath)
    } finally {
      useAppStore.getState().setActiveModule('openspec')
    }
  }

  const archive = async (): Promise<void> => {
    if (!selectedChange.archiveReady || archiving) return
    const name = selectedChange.name
    setArchiving(true)
    try {
      const result = await archiveCurrent()
      if (result.ok) pushToast('success', `已歸檔：${name}`)
      else pushToast('error', `歸檔失敗：${result.message ?? '未知錯誤'}`)
    } finally {
      setArchiving(false)
    }
  }

  return (
    <div className="module-fill openspec-module acceptance-module" aria-label="驗收模組">
      <div className="openspec-header acceptance-header">
        <div className="openspec-header-main">
          <div className="openspec-title-row">
            <h2>{selectedChange.name}</h2>
            <span
              className={`openspec-badge acceptance-badge ${
                selectedChange.manualAcceptancePassed ? 'passed' : 'pending'
              }`}
            >
              {selectedChange.manualAcceptancePassed ? '人工驗收通過' : '待人工驗收'}
            </span>
          </div>
          {selectedChange.summary ? (
            <p className="muted small openspec-summary">{selectedChange.summary}</p>
          ) : null}
          <div className="openspec-progress-row">
            <span>
              文件驗收：{selectedChange.acceptedCount}/{selectedChange.totalDocuments}（{percent}%）
            </span>
            <span>
              人工驗收：{selectedChange.manualAcceptancePassed ? '已通過' : '尚未通過'}
            </span>
            <span>
              任務：{selectedChange.completedTasks}/{selectedChange.totalTasks}
            </span>
            <span>
              歸檔：
              {selectedChange.archiveReady
                ? '可一鍵歸檔'
                : selectedChange.archiveBlockers[0] ?? '尚未就緒'}
            </span>
            <span className="mono small muted">{selectedChange.workspacePath}</span>
          </div>
        </div>
        <div className="openspec-header-actions">
          <button
            type="button"
            className="btn btn-small acceptance-back-btn"
            disabled={actionBusy}
            title="回到 OpenSpec 模組檢視此 change"
            onClick={() => void goToOpenSpec()}
          >
            回 OpenSpec
          </button>
          <button
            type="button"
            className="btn btn-small openspec-archive-btn acceptance-archive-btn"
            disabled={!selectedChange.archiveReady || actionBusy || archiving}
            title={archiveReason}
            aria-label={
              selectedChange.archiveReady
                ? `一鍵歸檔：${selectedChange.name}`
                : `Archive 不可用：${archiveReason}`
            }
            onClick={() => void archive()}
          >
            {archiving ? '歸檔中…' : '一鍵歸檔'}
          </button>
        </div>
      </div>

      {selectedChange.archiveBlockers.length > 0 && !selectedChange.archiveReady ? (
        <div className="openspec-blockers" role="status">
          <strong>歸檔前尚待完成：</strong>
          <ul>
            {selectedChange.archiveBlockers.map((blocker) => (
              <li key={blocker}>{blocker}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {actionError ? (
        <div className="error-box" role="alert">
          {actionError}
        </div>
      ) : null}
      {externalUpdatedAt ? (
        <div className="openspec-doc-toolbar acceptance-refresh-bar">
          <span className="muted small openspec-refresh-notice" role="status">
            已自動重新載入更新（{new Date(externalUpdatedAt).toLocaleTimeString('zh-TW')}）
          </span>
        </div>
      ) : null}

      <div className="openspec-doc-scroll">
        {docLoading && !doc ? (
          <p className="muted">正在載入文件…</p>
        ) : docError ? (
          <div className="error-box" role="alert">
            {docError}
          </div>
        ) : doc ? (
          <div className="openspec-doc-card acceptance-doc-card">
            <div className="acceptance-doc-banner">
              <span
                className={`acceptance-doc-state${accepted ? ' passed' : ' pending'}`}
                role="status"
              >
                {accepted ? '✓ 已驗收通過' : '○ 尚未驗收'}
              </span>
              <span className="muted small mono break-all">{doc.path}</span>
            </div>
            <MarkdownView content={doc.content} tasks={doc.tasks} taskDisabled />
          </div>
        ) : (
          <p className="muted">請從左側選擇要審閱的文件。</p>
        )}
      </div>
    </div>
  )
}

import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { AcceptanceItemCode } from '../components/AcceptanceItemCode'
import { MarkdownView } from '../components/MarkdownView'
import { getMia } from '../lib/mia'
import { useAppStore } from '../store/app-store'
import { useAcceptanceStore } from '../store/acceptance-store'
import { useOpenSpecStore } from '../store/openspec-store'
import { useReviewWorkspaceStore } from '../store/review-workspace-store'

export function AcceptanceModule(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const activeTab = useReviewWorkspaceStore((s) => s.activeTab)
  const pushToast = useAppStore((s) => s.pushToast)
  const overview = useAcceptanceStore((s) => s.overview)
  const loading = useAcceptanceStore((s) => s.loading)
  const error = useAcceptanceStore((s) => s.error)
  const selectedChangePath = useAcceptanceStore((s) => s.selectedChangePath)
  const actionBusy = useAcceptanceStore((s) => s.actionBusy)
  const actionError = useAcceptanceStore((s) => s.actionError)
  const externalUpdatedAt = useAcceptanceStore((s) => s.externalUpdatedAt)
  const load = useAcceptanceStore((s) => s.load)
  const refreshFromExternalChange = useAcceptanceStore((s) => s.refreshFromExternalChange)
  const archiveCurrent = useAcceptanceStore((s) => s.archiveCurrent)
  const acceptAllItems = useAcceptanceStore((s) => s.acceptAllItems)
  const selectedItemIndex = useAcceptanceStore((s) => s.selectedItemIndex)
  const itemContent = useAcceptanceStore((s) => s.itemContent)
  const itemLoading = useAcceptanceStore((s) => s.itemLoading)
  const itemError = useAcceptanceStore((s) => s.itemError)
  const [archiving, setArchiving] = useState(false)
  const [acceptingAll, setAcceptingAll] = useState(false)

  useEffect(() => {
    if (activeModule !== 'openspec' || activeTab !== 'acceptance') return
    void load(true)
    const mia = getMia()
    if (!mia) return
    const offChanged = mia.openspec.onChanged(() => {
      void refreshFromExternalChange()
    })
    return offChanged
  }, [activeModule, activeTab, load, refreshFromExternalChange])

  const selectedChange =
    overview?.changes.find((change) => change.workspacePath === selectedChangePath) ??
    overview?.changes[0] ??
    null
  const shortcutItem =
    selectedChange && selectedItemIndex !== null
      ? (selectedChange.acceptanceTask?.locations ?? [])[selectedItemIndex] ?? null
      : null

  const handleMainKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.key.toLowerCase() !== 'y'
    ) {
      return
    }
    const target = event.target as HTMLElement | null
    if (target) {
      if (target.isContentEditable) return
      const tag = target.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
    }
    const state = useAcceptanceStore.getState()
    if (
      state.selectedItemIndex === null ||
      state.actionBusy ||
      !selectedChange ||
      !shortcutItem
    ) {
      return
    }
    event.preventDefault()
    void state.acceptSelectedItemAndAdvance()
  }

  const focusMainOnBackgroundPress = (event: ReactMouseEvent<HTMLDivElement>): void => {
    const target = event.target as HTMLElement | null
    if (!target) return
    const interactive = target.closest(
      'button, a, input, textarea, select, [contenteditable], [tabindex]'
    )
    if (interactive && interactive !== event.currentTarget) return
    event.currentTarget.focus()
  }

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
        <p className="muted">{loading ? '正在載入人工驗收資料…' : '正在準備人工驗收…'}</p>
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
            待審 change 的 tasks.md 都會有獨立的 <code>[使用者驗收]</code> 任務；建立後即可在此逐項審閱驗收項目。
          </p>
        </div>
      </div>
    )
  }

  const acceptanceLocations = selectedChange.acceptanceTask?.locations ?? []
  const pendingAcceptanceCount = acceptanceLocations.filter((item) => !item.accepted).length
  const canAcceptAll = acceptanceLocations.length > 0 && pendingAcceptanceCount > 0
  const acceptAllReason =
    acceptanceLocations.length === 0
      ? '此 change 尚無驗收項目位置對照'
      : pendingAcceptanceCount === 0
        ? '所有驗收項目已通過'
        : `將 ${pendingAcceptanceCount} 項待驗收項目全部標記為通過`
  const selectedItem =
    selectedItemIndex !== null ? acceptanceLocations[selectedItemIndex] ?? null : null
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
      useReviewWorkspaceStore.getState().setActiveTab('spec')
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

  const acceptAll = async (): Promise<void> => {
    if (!canAcceptAll || acceptingAll || actionBusy || archiving) return
    const name = selectedChange.name
    setAcceptingAll(true)
    try {
      const result = await acceptAllItems()
      if (result.ok) {
        const count = result.acceptedCount ?? 0
        pushToast(
          'success',
          count > 0 ? `全部驗收通過：${name}（${count} 項）` : `所有驗收項目已通過：${name}`
        )
      } else {
        pushToast('error', `全部驗收失敗：${result.message ?? '未知錯誤'}`)
      }
    } finally {
      setAcceptingAll(false)
    }
  }

  return (
    <div
      className="module-fill openspec-module acceptance-module"
      aria-label="驗收模組"
      tabIndex={-1}
      onKeyDown={handleMainKeyDown}
      onMouseDown={focusMainOnBackgroundPress}
    >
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
              人工驗收：{selectedChange.manualAcceptancePassed ? '已通過' : '尚未通過'}
            </span>
            <span>
              驗收項目：
              {selectedChange.acceptanceSetupError
                ? '未設定'
                : `${selectedChange.acceptedItems}/${selectedChange.totalItems}`}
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
            className="btn btn-small acceptance-accept-all-btn"
            disabled={!canAcceptAll || actionBusy || archiving || acceptingAll}
            title={acceptAllReason}
            aria-label={
              canAcceptAll
                ? `全部驗收通過：${selectedChange.name}`
                : `全部驗收通過不可用：${acceptAllReason}`
            }
            onClick={() => void acceptAll()}
          >
            {acceptingAll ? '全部驗收中…' : '全部驗收通過'}
          </button>
          <button
            type="button"
            className="btn btn-small openspec-archive-btn acceptance-archive-btn"
            disabled={!selectedChange.archiveReady || actionBusy || archiving || acceptingAll}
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
        {selectedItem ? (
          <section
            className="openspec-doc-card acceptance-doc-card acceptance-item-card"
            aria-label="驗收項目內容"
          >
            <div className="acceptance-doc-banner">
              <span
                className={`acceptance-doc-state ${
                  selectedItem.accepted ? 'passed' : 'pending'
                }`}
                role="status"
              >
                {selectedItem.accepted ? '✓ 已驗收通過' : '○ 尚未驗收'} · 驗收項目{' '}
                {selectedItemIndex! + 1}/{acceptanceLocations.length}
              </span>
              <span className="muted small mono break-all">
                {selectedItem.path}
                {selectedItem.line ? `:${selectedItem.line}` : ''}
              </span>
            </div>
            <div className="acceptance-item-header">
              <h3>{selectedItem.label}</h3>
              {selectedItem.symbol ? (
                <p className="muted small mono break-all">函式／元件：{selectedItem.symbol}</p>
              ) : null}
              {selectedItem.note ? (
                <p className="muted small">檢查重點：{selectedItem.note}</p>
              ) : null}
            </div>
            {itemLoading && !itemContent ? (
              <p className="muted">正在載入驗收項目內容…</p>
            ) : itemError ? (
              <div className="error-box" role="alert">
                {itemError}
              </div>
            ) : itemContent ? (
              itemContent.kind === 'markdown' ? (
                <div className="acceptance-item-markdown">
                  <MarkdownView content={itemContent.content} />
                </div>
              ) : (
                <AcceptanceItemCode name={itemContent.name} content={itemContent.content} />
              )
            ) : null}
          </section>
        ) : (
          <div className="openspec-doc-card acceptance-doc-card acceptance-item-empty">
            <h3>驗收項目</h3>
            {selectedChange.acceptanceSetupError ? (
              <div className="error-box" role="alert">
                無法進行人工驗收：{selectedChange.acceptanceSetupError}
              </div>
            ) : (
              <p className="muted">
                {acceptanceLocations.length === 0
                  ? '此 change 尚未設定驗收項目。'
                  : '請從左側選擇驗收項目。'}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import { useAcceptanceStore } from '../store/acceptance-store'

const NOTE_MIN_HEIGHT = 72

function formatTime(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('zh-TW')
}

export function AcceptanceSidePane(): React.JSX.Element {
  const overview = useAcceptanceStore((s) => s.overview)
  const loading = useAcceptanceStore((s) => s.loading)
  const selectedChangePath = useAcceptanceStore((s) => s.selectedChangePath)
  const actionBusy = useAcceptanceStore((s) => s.actionBusy)
  const actionError = useAcceptanceStore((s) => s.actionError)
  const selectedItemIndex = useAcceptanceStore((s) => s.selectedItemIndex)
  const setAcceptanceItem = useAcceptanceStore((s) => s.setAcceptanceItem)
  const setAcceptanceItemNote = useAcceptanceStore((s) => s.setAcceptanceItemNote)

  const selectedChange =
    overview?.changes.find((change) => change.workspacePath === selectedChangePath) ??
    overview?.changes[0] ??
    null
  const acceptanceLocations = selectedChange?.acceptanceTask?.locations ?? []
  const selectedItem =
    selectedItemIndex !== null ? acceptanceLocations[selectedItemIndex] ?? null : null

  const [noteDraft, setNoteDraft] = useState('')
  const noteRef = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => {
    setNoteDraft(selectedItem?.acceptanceNote ?? '')
  }, [selectedChangePath, selectedItemIndex, selectedItem?.acceptanceNote])

  const resizeNoteTextarea = useCallback(() => {
    const textarea = noteRef.current
    if (!textarea) return
    const scrollContainer = textarea.closest('.side-pane-scroll') as HTMLElement | null
    const textareaRect = textarea.getBoundingClientRect()
    const containerRect = scrollContainer?.getBoundingClientRect()
    let maxHeight = Number.POSITIVE_INFINITY
    if (
      scrollContainer &&
      containerRect &&
      containerRect.height > 0 &&
      containerRect.bottom > 0
    ) {
      const bottomPadding =
        Number.parseFloat(window.getComputedStyle(scrollContainer).paddingBottom) || 0
      maxHeight = Math.max(
        NOTE_MIN_HEIGHT,
        Math.floor(containerRect.bottom - textareaRect.top - bottomPadding)
      )
    }

    const scrollTop = textarea.scrollTop
    textarea.style.height = 'auto'
    const borderHeight = Math.max(0, textarea.offsetHeight - textarea.clientHeight)
    const contentHeight = Math.max(NOTE_MIN_HEIGHT, textarea.scrollHeight + borderHeight)
    const nextHeight = Math.min(contentHeight, maxHeight)
    textarea.style.height = `${nextHeight}px`
    textarea.style.overflowY = contentHeight > maxHeight ? 'auto' : 'hidden'
    textarea.scrollTop = scrollTop
  }, [])

  useLayoutEffect(() => {
    resizeNoteTextarea()
  }, [noteDraft, selectedChangePath, selectedItemIndex, resizeNoteTextarea])

  useEffect(() => {
    const textarea = noteRef.current
    if (!textarea) return
    const scrollContainer = textarea.closest('.side-pane-scroll') as HTMLElement | null
    const onResize = (): void => resizeNoteTextarea()
    window.addEventListener('resize', onResize)
    const observer =
      typeof ResizeObserver !== 'undefined' && scrollContainer
        ? new ResizeObserver(onResize)
        : null
    if (observer && scrollContainer) observer.observe(scrollContainer)
    return () => {
      window.removeEventListener('resize', onResize)
      observer?.disconnect()
    }
  }, [selectedChangePath, selectedItemIndex, resizeNoteTextarea])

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

  if (!selectedItem) {
    return (
      <div className="side-pane-body acceptance-side-pane">
        <section className="side-section" aria-label="驗收項目進度">
          <h3>驗收項目</h3>
          <dl className="summary-list">
            <dt>Change</dt>
            <dd>{selectedChange.name}</dd>
            <dt>驗收項目</dt>
            <dd>
              {selectedChange.acceptanceSetupError
                ? '未設定'
                : `${selectedChange.acceptedItems}/${selectedChange.totalItems}`}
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
          </dl>
          {selectedChange.acceptanceSetupError ? (
            <div className="error-box" role="alert">
              無法進行人工驗收：{selectedChange.acceptanceSetupError}
            </div>
          ) : (
            <p className="muted small">
              {acceptanceLocations.length === 0
                ? '此 change 尚未設定驗收項目。'
                : '請從左側選擇驗收項目。'}
            </p>
          )}
        </section>
      </div>
    )
  }

  const savedNote = selectedItem.acceptanceNote ?? ''
  const noteDirty = noteDraft.trim() !== savedNote.trim()

  return (
    <div className="side-pane-body acceptance-side-pane">
      <section
        className="side-section acceptance-item-side-pane"
        aria-label="驗收項目的驗收通過內容"
      >
        <h3>驗收項目內容</h3>
        <dl className="summary-list">
          <dt>驗收項目</dt>
          <dd>
            {selectedItemIndex! + 1}. {selectedItem.label}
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
          <dt>驗收通過內容</dt>
          <dd>{selectedItem.note ?? '—'}</dd>
          <dt>Change</dt>
          <dd>{selectedChange.name}</dd>
          <dt>項目狀態</dt>
          <dd
            className={
              selectedItem.accepted ? 'acceptance-state-passed' : 'acceptance-state-pending'
            }
          >
            {selectedItem.accepted ? '已驗收通過' : '尚未通過'}
          </dd>
          {selectedItem.accepted && selectedItem.acceptedAt ? (
            <>
              <dt>驗收時間</dt>
              <dd>{formatTime(selectedItem.acceptedAt)}</dd>
            </>
          ) : null}
          <dt>人工驗收</dt>
          <dd
            className={
              selectedChange.manualAcceptancePassed
                ? 'acceptance-state-passed'
                : 'acceptance-state-pending'
            }
          >
            {selectedChange.manualAcceptancePassed
              ? '已通過（tasks.md 已勾選）'
              : '尚未通過'}
          </dd>
        </dl>
        <div className="acceptance-note-field">
          <label htmlFor="acceptance-item-note" className="small">
            註記
          </label>
          <textarea
            ref={noteRef}
            id="acceptance-item-note"
            aria-label="註記"
            rows={3}
            maxLength={4000}
            value={noteDraft}
            placeholder="記錄驗收時發現的問題或意見…"
            disabled={actionBusy}
            onChange={(event) => setNoteDraft(event.target.value)}
          />
          <div className="form-actions acceptance-note-actions">
            <button
              type="button"
              className="btn btn-small acceptance-note-save-btn"
              disabled={actionBusy || !noteDirty}
              onClick={() => void setAcceptanceItemNote(selectedItemIndex!, noteDraft.trim())}
            >
              {actionBusy ? '更新中…' : '儲存註記'}
            </button>
            {selectedItem.acceptanceNoteUpdatedAt ? (
              <span className="muted small">
                註記更新：{formatTime(selectedItem.acceptanceNoteUpdatedAt)}
              </span>
            ) : null}
          </div>
        </div>
        <div className="form-actions acceptance-item-actions">
          {!selectedItem.accepted ? (
            <button
              type="button"
              className="btn btn-primary btn-small acceptance-item-accept-btn"
              disabled={actionBusy}
              aria-keyshortcuts="Y"
              title="快捷鍵：Y"
              onClick={() => void setAcceptanceItem(selectedItemIndex!, true)}
            >
              {actionBusy ? '更新中…' : '驗收通過'}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-small acceptance-item-revoke-btn"
              disabled={actionBusy}
              onClick={() => void setAcceptanceItem(selectedItemIndex!, false)}
            >
              {actionBusy ? '更新中…' : '取消驗收通過'}
            </button>
          )}
        </div>
        <p className="muted small acceptance-shortcut-hint">
          快捷鍵：焦點位於主要內容區時按 <kbd>Y</kbd> 驗收目前項目並自動跳至下一個尚未通過項目。
        </p>
        {actionError ? (
          <div className="error-box" role="alert">
            {actionError}
          </div>
        ) : null}
      </section>
    </div>
  )
}

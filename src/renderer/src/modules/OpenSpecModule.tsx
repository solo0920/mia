import { useEffect, useMemo, useRef, useState } from 'react'
import type { OpenSpecApplyBlocker, OpenSpecChangeSummary } from '../../../shared/types'
import { useErrorTooltip } from '../components/ErrorTooltip'
import { MarkdownView } from '../components/MarkdownView'
import { OpenSpecApplyWaterfall } from '../components/OpenSpecApplyWaterfall'
import {
  explainApplyState,
  explainArchiveBlocker,
  explainOpenSpecError
} from '../lib/error-explanations'
import { getMia } from '../lib/mia'
import { useAppStore } from '../store/app-store'
import {
  selectedChangeFromState,
  useOpenSpecStore
} from '../store/openspec-store'

const STATUS_LABELS: Record<string, string> = {
  complete: '待歸檔',
  'in-progress': '進行中',
  'no-tasks': '無任務',
  archived: '已歸檔'
}

function buildApplyPrompt(change: OpenSpecChangeSummary): string {
  const remaining = change.remainingTasks
  const lines = [
    `請套用 OpenSpec change「${change.name}」：先執行 openspec instructions apply --change ${change.name} --json，並閱讀此 change 的 proposal、design、specs、tasks。依 tasks 順序實作，每完成一項才勾選；不要擅自擴大變更範圍；遇到規格衝突或阻塞先詢問。`,
    '不得勾選或代勾標示 [使用者驗收] 的 task；這些項目只能由使用者驗收。'
  ]
  if (remaining.length > 0) {
    lines.push('目前未完成 tasks：')
    for (const item of remaining) lines.push(`- ${item}`)
  }
  return lines.join('\n')
}

function buildArchiveSummary(change: OpenSpecChangeSummary): string {
  const lines: string[] = [
    `# 歸檔摘要：${change.name}`,
    '',
    `- 狀態：${STATUS_LABELS[change.status] ?? change.status}`,
    `- 任務進度：${change.completedTasks}/${change.totalTasks}`,
    `- 驗證：${
      change.validateValid === true ? '通過' : change.validateValid === false ? '失敗' : '未知'
    }${change.validationMessage && change.validateValid !== true ? `（${change.validationMessage}）` : ''}`,
    `- 工作區路徑：\`${change.workspacePath}\``,
    '',
    '## 文件清單'
  ]
  for (const doc of change.documents) {
    lines.push(`- ${doc.title}：\`${doc.path}\``)
  }
  if (change.specDeltas.length > 0) {
    lines.push('', '## 規格變更')
    for (const delta of change.specDeltas) {
      lines.push(
        `- ${delta.capability}：ADDED ${delta.added}、MODIFIED ${delta.modified}、REMOVED ${delta.removed}、RENAMED ${delta.renamed}`
      )
    }
  }
  lines.push('', '## 歸檔前檢查')
  if (change.archiveBlocked) {
    for (const blocker of change.archiveBlockers) lines.push(`- [ ] ${blocker}`)
  } else if (change.archived) {
    lines.push('- [x] 已歸檔')
  } else {
    lines.push('- [x] tasks 全部完成', '- [x] validate 通過', '- [x] 可執行一鍵歸檔')
  }
  return lines.join('\n')
}

function BlockerItem({ blocker }: { blocker: string }): React.JSX.Element {
  const tip = useErrorTooltip(explainArchiveBlocker(blocker))
  return (
    <li tabIndex={0} {...tip.triggerProps}>
      {blocker}
      {tip.tooltip}
    </li>
  )
}

type ApplyDialogState =
  | { kind: 'confirm'; change: string; remainingTasks: string[] }
  | { kind: 'blocked'; change: string; blockers: OpenSpecApplyBlocker[] }
  | { kind: 'error'; change: string; message: string }

function blockedDialogMessage(change: string, blockers: OpenSpecApplyBlocker[]): string {
  return `無法套用 ${change}：前置 change 尚未完成：${blockers
    .map((blocker) => `${blocker.change}（${blocker.reason}）`)
    .join('；')}`
}

function OpenSpecApplyDialog({
  dialog,
  onClose,
  onConfirm
}: {
  dialog: ApplyDialogState
  onClose: () => void
  onConfirm: () => void
}): React.JSX.Element {
  const errorMessage =
    dialog.kind === 'blocked'
      ? blockedDialogMessage(dialog.change, dialog.blockers)
      : dialog.kind === 'error'
        ? dialog.message
        : ''
  const tip = useErrorTooltip(errorMessage ? explainOpenSpecError('action', errorMessage) : null)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return (
    <div className="modal-backdrop" role="presentation">
      <div
        className="openspec-apply-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="openspec-apply-dialog-title"
      >
        {dialog.kind === 'confirm' ? (
          <>
            <h2 id="openspec-apply-dialog-title">啟動 OpenCode Agent？</h2>
            <p>
              「Apply」會啟動 OpenCode Agent 依 tasks 實作，並
              <strong>實際修改工作區檔案與 tasks.md</strong>；這不是重試 UI 或錯誤預覽。
            </p>
            <div className="openspec-apply-dialog-summary">
              <p>
                Change：<strong>{dialog.change}</strong>
              </p>
              <p>剩餘實作任務：{dialog.remainingTasks.length} 項</p>
              {dialog.remainingTasks.length > 0 ? (
                <ul>
                  {dialog.remainingTasks.slice(0, 6).map((task) => (
                    <li key={task}>{task}</li>
                  ))}
                </ul>
              ) : null}
              {dialog.remainingTasks.length > 6 ? (
                <p className="muted small">…另有 {dialog.remainingTasks.length - 6} 項</p>
              ) : null}
            </div>
            <p className="muted small">
              只想檢查錯誤 tooltip 時請勿啟動 Apply；MIA 會保留上次失敗狀態供重播檢視。
            </p>
            <div className="form-actions">
              <button type="button" className="btn" onClick={onClose}>
                取消
              </button>
              <button type="button" className="btn btn-primary" onClick={onConfirm}>
                啟動 Apply
              </button>
            </div>
          </>
        ) : (
          <>
            <h2 id="openspec-apply-dialog-title">
              {dialog.kind === 'blocked' ? '無法套用：前置 change 尚未完成' : '無法啟動 Apply'}
            </h2>
            <div className="error-box" role="alert" tabIndex={0} {...tip.triggerProps}>
              {dialog.kind === 'blocked' ? (
                <>
                  <p>以下前置 change 尚未完成，MIA 已阻止啟動 OpenCode：</p>
                  <ul>
                    {dialog.blockers.map((blocker) => (
                      <li key={blocker.change}>
                        <strong>{blocker.change}</strong>：{blocker.reason}
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <span>{dialog.message}</span>
              )}
            </div>
            {tip.tooltip}
            <div className="form-actions">
              <button type="button" className="btn" onClick={onClose}>
                關閉
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

export function OpenSpecModule(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const pushToast = useAppStore((s) => s.pushToast)
  const overview = useOpenSpecStore((s) => s.overview)
  const loading = useOpenSpecStore((s) => s.loading)
  const error = useOpenSpecStore((s) => s.error)
  const selectedKey = useOpenSpecStore((s) => s.selectedKey)
  const doc = useOpenSpecStore((s) => s.doc)
  const docLoading = useOpenSpecStore((s) => s.docLoading)
  const docError = useOpenSpecStore((s) => s.docError)
  const actionBusy = useOpenSpecStore((s) => s.actionBusy)
  const actionError = useOpenSpecStore((s) => s.actionError)
  const externalUpdatedAt = useOpenSpecStore((s) => s.externalUpdatedAt)
  const applyState = useOpenSpecStore((s) => s.applyState)
  const load = useOpenSpecStore((s) => s.load)
  const refreshFromExternalChange = useOpenSpecStore((s) => s.refreshFromExternalChange)
  const refreshApplyState = useOpenSpecStore((s) => s.refreshApplyState)
  const setApplyState = useOpenSpecStore((s) => s.setApplyState)
  const openDocument = useOpenSpecStore((s) => s.openDocument)
  const toggleTask = useOpenSpecStore((s) => s.toggleTask)
  const applySelected = useOpenSpecStore((s) => s.applySelected)
  const cancelApply = useOpenSpecStore((s) => s.cancelApply)
  const archiveSelected = useOpenSpecStore((s) => s.archiveSelected)
  const [view, setView] = useState<'doc' | 'archive-summary'>('doc')
  const [applyDialog, setApplyDialog] = useState<ApplyDialogState | null>(null)
  const [preflightBusy, setPreflightBusy] = useState(false)
  const previousApplyStatus = useRef(applyState.status)

  useEffect(() => {
    if (activeModule !== 'openspec') return
    void load(true)
    void refreshApplyState()
  }, [activeModule, load, refreshApplyState])

  useEffect(() => {
    const mia = getMia()
    if (!mia) return
    void refreshApplyState()
    const offChanged = mia.openspec.onChanged(() => {
      void refreshFromExternalChange()
      void refreshApplyState()
    })
    const offApply = mia.openspec.onApplyStateChanged((state) => {
      setApplyState(state)
    })
    return () => {
      offChanged()
      offApply()
    }
  }, [refreshApplyState, refreshFromExternalChange, setApplyState])

  useEffect(() => {
    const previous = previousApplyStatus.current
    previousApplyStatus.current = applyState.status
    if (previous === 'running' && applyState.status === 'completed') {
      pushToast('success', applyState.message || 'Apply 完成，等待使用者驗收')
    } else if (previous === 'running' && applyState.status === 'failed') {
      pushToast(
        'error',
        applyState.message || 'Apply 失敗',
        explainApplyState(applyState) ?? undefined
      )
    } else if (previous === 'running' && applyState.status === 'cancelled') {
      pushToast('info', applyState.message || 'Apply 已取消')
    }
  }, [applyState, pushToast])

  useEffect(() => {
    setView('doc')
    setApplyDialog(null)
    setPreflightBusy(false)
  }, [selectedKey])

  const selected = selectedChangeFromState(overview, selectedKey)
  const orderedDocs = useMemo(() => {
    if (!selected) return []
    const tasks = selected.documents.filter((item) => item.name === 'tasks.md')
    const rest = selected.documents.filter((item) => item.name !== 'tasks.md')
    return [...tasks, ...rest]
  }, [selected])
  const archiveSummary = useMemo(
    () => (selected ? buildArchiveSummary(selected) : ''),
    [selected]
  )
  const loadErrorTip = useErrorTooltip(error ? explainOpenSpecError('load', error) : null)
  const actionErrorTip = useErrorTooltip(
    actionError ? explainOpenSpecError('action', actionError) : null
  )
  const docErrorTip = useErrorTooltip(docError ? explainOpenSpecError('doc', docError) : null)
  const validateErrorTip = useErrorTooltip(
    selected && selected.validateValid === false
      ? explainOpenSpecError('validate', selected.validationMessage || 'validate 失敗')
      : null
  )
  const applyFailureTip = useErrorTooltip(explainApplyState(applyState))

  if (loading && !overview) {
    return (
      <div className="module-scroll openspec-module" aria-label="OpenSpec 模組">
        <p className="muted">正在載入 OpenSpec 變更…</p>
      </div>
    )
  }
  if (error) {
    return (
      <div className="module-scroll openspec-module" aria-label="OpenSpec 模組">
        <div
          className="error-box"
          role="alert"
          tabIndex={0}
          {...loadErrorTip.triggerProps}
        >
          <span>載入 OpenSpec 失敗：{error}</span>
          <button type="button" className="btn btn-small" onClick={() => void load(true)}>
            重試
          </button>
        </div>
        {loadErrorTip.tooltip}
      </div>
    )
  }
  if (overview && !overview.workspaceFound) {
    return (
      <div className="module-scroll openspec-module" aria-label="OpenSpec 模組">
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
  if (!selected) {
    return (
      <div className="module-scroll openspec-module" aria-label="OpenSpec 模組">
        <div className="empty-state">
          <h2>尚未選擇 OpenSpec change</h2>
          <p className="muted">從左側清單選擇待審 change 或已歸檔紀錄。</p>
        </div>
      </div>
    )
  }

  const archived = selected.archived
  const applyRunning = applyState.status === 'running'
  const applyForSelected = applyState.change === selected.name
  const taskList = doc?.kind === 'tasks' ? doc.tasks : []
  const implementationTasks = taskList.filter((task) => !task.acceptance)
  const implementationDone = implementationTasks.filter((task) => task.checked).length
  const implementationTotal = implementationTasks.length
  const remainingImplementation = taskList.filter((task) => !task.checked && !task.acceptance)
  const pendingAcceptance = taskList.some((task) => !task.checked && task.acceptance)
  const implementationComplete = implementationTotal > 0 && remainingImplementation.length === 0
  const showApplyState = applyForSelected && applyState.status !== 'idle'
  const showCompletedState =
    !showApplyState && applyState.status === 'idle' && implementationComplete
  const showTrace =
    doc?.kind === 'tasks' && !archived && (showApplyState || showCompletedState)
  const applyCancelling = applyRunning && applyState.cancelling
  const applyStatusMessage =
    applyState.status === 'completed' && implementationComplete && !pendingAcceptance
      ? 'Apply 完成且人工驗收已完成，可準備歸檔'
      : applyState.message
  const applyDisabled =
    actionBusy || applyRunning || remainingImplementation.length === 0 || archived
  const applyReason = applyRunning
    ? applyForSelected
      ? '正在套用所有實作任務…'
      : `正在套用其他 change：${applyState.change ?? '未知'}`
    : remainingImplementation.length === 0
      ? pendingAcceptance
        ? '實作任務已完成，等待使用者驗收'
        : '所有實作任務已完成'
      : `套用剩餘 ${remainingImplementation.length} 項實作任務，完成後交給使用者驗收`
  const canArchive =
    !archived &&
    !applyRunning &&
    selected.totalTasks > 0 &&
    selected.completedTasks >= selected.totalTasks &&
    !selected.archiveBlocked &&
    !actionBusy
  const archiveReason = archived
    ? '此 change 已歸檔'
    : selected.archiveBlocked
      ? selected.archiveBlockers.join('；')
      : selected.totalTasks <= 0
        ? '找不到 tasks.md'
        : selected.completedTasks < selected.totalTasks
          ? `tasks 尚未完成：${selected.completedTasks}/${selected.totalTasks}`
          : '確認驗收並歸檔'

  const copyText = async (text: string, successMessage: string): Promise<void> => {
    const mia = getMia()
    if (!mia) {
      pushToast('error', '無法存取剪貼簿')
      return
    }
    const res = await mia.clipboard.writeText(text)
    if (res.ok) pushToast('success', successMessage)
    else pushToast('error', res.error.message || '複製失敗')
  }

  const archive = async (): Promise<void> => {
    const result = await archiveSelected()
    if (result.ok) pushToast('success', `已歸檔：${selected.name}`)
    else pushToast('error', `歸檔失敗：${result.message ?? '未知錯誤'}`)
  }

  const startApply = async (): Promise<void> => {
    const result = await applySelected()
    if (!result.ok) pushToast('error', result.message ?? 'Apply 啟動失敗')
  }

  const requestApply = async (): Promise<void> => {
    if (!selected || applyDisabled || preflightBusy) return
    const mia = getMia()
    if (!mia) {
      pushToast('error', '無法存取 OpenSpec')
      return
    }
    setPreflightBusy(true)
    try {
      const res = await mia.openspec.preflightApply(selected.name)
      if (!res.ok) {
        setApplyDialog({ kind: 'error', change: selected.name, message: res.error.message })
      } else if (!res.data.canApply) {
        setApplyDialog({
          kind: 'blocked',
          change: selected.name,
          blockers: res.data.blockers
        })
      } else {
        setApplyDialog({
          kind: 'confirm',
          change: selected.name,
          remainingTasks: res.data.remainingTasks
        })
      }
    } catch (err) {
      setApplyDialog({
        kind: 'error',
        change: selected.name,
        message: err instanceof Error ? err.message : '無法檢查前置條件'
      })
    } finally {
      setPreflightBusy(false)
    }
  }

  const confirmApply = async (): Promise<void> => {
    setApplyDialog(null)
    await startApply()
  }

  const cancelApplyRun = async (): Promise<void> => {
    const result = await cancelApply()
    if (!result.ok) pushToast('error', result.message ?? '取消 Apply 失敗')
  }

  const tasksDoc = doc?.kind === 'tasks'

  return (
    <div className="module-fill openspec-module" aria-label="OpenSpec 模組">
      <div className="openspec-header">
        <div className="openspec-header-main">
          <div className="openspec-title-row">
            <h2>{selected.name}</h2>
            <span className={`openspec-badge status-${selected.status}`}>
              {STATUS_LABELS[selected.status] ?? selected.status}
            </span>
            {selected.archiveDate ? (
              <span className="muted small">歸檔日期：{selected.archiveDate}</span>
            ) : null}
          </div>
          {selected.summary ? <p className="muted small openspec-summary">{selected.summary}</p> : null}
          <div className="openspec-progress-row">
            <span>
              任務：{selected.completedTasks}/{selected.totalTasks}
            </span>
            <span>
              驗證：
              {selected.validateValid === true ? (
                '通過'
              ) : selected.validateValid === false ? (
                <span
                  className="openspec-inline-error"
                  tabIndex={0}
                  {...validateErrorTip.triggerProps}
                >
                  失敗
                </span>
              ) : (
                '未知'
              )}
            </span>
            <span className="mono small muted">{selected.workspacePath}</span>
          </div>
        </div>
        <div className="openspec-header-actions">
          <button
            type="button"
            className="btn btn-small"
            onClick={() => void copyText(buildApplyPrompt(selected), '已複製 Apply 提示')}
          >
            複製 Apply 提示
          </button>
          <button
            type="button"
            className="btn btn-small openspec-archive-btn"
            disabled={!canArchive}
            title={archiveReason}
            aria-label={canArchive ? `一鍵歸檔：${selected.name}` : `Archive 不可用：${archiveReason}`}
            onClick={() => void archive()}
          >
            {actionBusy ? '歸檔中…' : '一鍵歸檔'}
          </button>
        </div>
      </div>

      {selected.archiveBlockers.length > 0 && !archived ? (
        <div className="openspec-blockers" role="status">
          <strong>歸檔前尚待完成：</strong>
          <ul>
            {selected.archiveBlockers.map((blocker) => (
              <BlockerItem key={blocker} blocker={blocker} />
            ))}
          </ul>
        </div>
      ) : null}
      {selected.validationMessage && selected.validateValid === false && !archived ? (
        <>
          <div
            className="error-box openspec-validate-error"
            role="alert"
            tabIndex={0}
            {...validateErrorTip.triggerProps}
          >
            validate：{selected.validationMessage}
          </div>
          {validateErrorTip.tooltip}
        </>
      ) : null}
      {actionError ? (
        <>
          <div className="error-box" role="alert" tabIndex={0} {...actionErrorTip.triggerProps}>
            {actionError}
          </div>
          {actionErrorTip.tooltip}
        </>
      ) : null}

      <div className="openspec-tabs" role="tablist" aria-label="OpenSpec 文件">
        {orderedDocs.map((item) => {
          const active = view === 'doc' && doc?.path === item.path
          return (
            <button
              key={item.path}
              type="button"
              role="tab"
              aria-selected={active}
              className={`openspec-tab${active ? ' active' : ''}`}
              onClick={() => {
                setView('doc')
                void openDocument(item.path)
              }}
            >
              {item.title}
            </button>
          )
        })}
        <button
          type="button"
          role="tab"
          aria-selected={view === 'archive-summary'}
          className={`openspec-tab${view === 'archive-summary' ? ' active' : ''}`}
          onClick={() => setView('archive-summary')}
        >
          歸檔摘要
        </button>
      </div>

      <div className="openspec-doc-toolbar">
        {view === 'doc' && doc?.kind === 'tasks' && !archived ? (
          <>
            <span className="muted small">
              「Apply」會套用所有未完成的實作任務；完成後交由使用者人工驗收，`[使用者驗收]` 不會被自動勾選。
            </span>
            {applyForSelected && applyRunning ? (
              <button
                type="button"
                className="btn btn-small btn-danger openspec-apply-btn openspec-cancel-btn"
                disabled={applyCancelling}
                onClick={() => void cancelApplyRun()}
                title={
                  applyCancelling
                    ? '正在中斷 OpenCode 執行流程…'
                    : '立即中斷 OpenCode 執行流程'
                }
                aria-label={applyCancelling ? '取消中…' : '取消 Apply'}
              >
                {applyCancelling ? '取消中…' : '取消'}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-small openspec-apply-btn"
                disabled={applyDisabled || preflightBusy}
                onClick={() => void requestApply()}
                title={preflightBusy ? '正在檢查前置 change 與 tasks…' : applyReason}
              >
                {preflightBusy ? '檢查中…' : 'Apply'}
              </button>
            )}
            {showApplyState ? (
              <>
                <span
                  className={`small openspec-apply-status status-${applyState.status}`}
                  role="status"
                  tabIndex={applyState.status === 'failed' ? 0 : undefined}
                  {...(applyState.status === 'failed' ? applyFailureTip.triggerProps : {})}
                >
                  {applyState.status === 'running'
                    ? `Apply 中：${applyState.message}`
                    : applyStatusMessage}
                </span>
                {applyState.status === 'failed' ? applyFailureTip.tooltip : null}
              </>
            ) : showCompletedState ? (
              <span className="small openspec-apply-status status-completed" role="status">
                實作任務 {implementationDone}/{implementationTotal} 完成，
                {pendingAcceptance ? '等待使用者驗收' : '可準備歸檔'}
              </span>
            ) : null}
          </>
        ) : null}
        {view === 'archive-summary' ? (
          <>
            <span className="muted small">整理後可直接複製作為歸檔備註或審核紀錄。</span>
            <button
              type="button"
              className="btn btn-small"
              onClick={() => void copyText(archiveSummary, '已複製歸檔摘要')}
            >
              複製歸檔摘要
            </button>
          </>
        ) : null}
        {externalUpdatedAt ? (
          <span className="muted small openspec-refresh-notice" role="status">
            已自動重新載入更新（{new Date(externalUpdatedAt).toLocaleTimeString('zh-TW')}）
          </span>
        ) : null}
      </div>

      {showTrace ? (
        <OpenSpecApplyWaterfall
          state={applyState}
          implementationDone={implementationDone}
          implementationTotal={implementationTotal}
          pendingAcceptance={pendingAcceptance}
        />
      ) : null}

      <div className="openspec-doc-scroll">
        {view === 'archive-summary' ? (
          <div className="openspec-doc-card">
            <MarkdownView content={archiveSummary} />
          </div>
        ) : docLoading && !doc ? (
          <p className="muted">正在載入文件…</p>
        ) : docError ? (
          <>
            <div className="error-box" role="alert" tabIndex={0} {...docErrorTip.triggerProps}>
              {docError}
            </div>
            {docErrorTip.tooltip}
          </>
        ) : doc ? (
          <div className="openspec-doc-card">
            <MarkdownView
              content={doc.content}
              tasks={doc.tasks}
              onToggleTask={tasksDoc && !archived ? (line, checked) => void toggleTask(line, checked) : undefined}
              taskDisabled={actionBusy || archived || applyRunning}
            />
          </div>
        ) : (
          <p className="muted">此 change 沒有可顯示的 Markdown 文件。</p>
        )}
      </div>
      {applyDialog ? (
        <OpenSpecApplyDialog
          dialog={applyDialog}
          onClose={() => setApplyDialog(null)}
          onConfirm={() => void confirmApply()}
        />
      ) : null}
    </div>
  )
}

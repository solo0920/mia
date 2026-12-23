import { useEffect, useState } from 'react'
import type { OpenSpecChangeSummary } from '../../../shared/types'
import { useErrorTooltip } from '../components/ErrorTooltip'
import { useHoverTooltip } from '../components/HoverTooltip'
import { explainOpenSpecError } from '../lib/error-explanations'
import { useAppStore } from '../store/app-store'
import { useOpenSpecStore } from '../store/openspec-store'

const STATUS_LABELS: Record<string, string> = {
  complete: '待歸檔',
  'in-progress': '進行中',
  'no-tasks': '無任務',
  archived: '已歸檔'
}

function progressText(completed: number, total: number): string {
  return total > 0 ? `${completed}/${total}` : '0/0'
}

function validationText(change: OpenSpecChangeSummary): string {
  if (change.validateValid === true) return '通過'
  if (change.validateValid === false) return '失敗'
  return '未知'
}

function ChangeTooltip({ change }: { change: OpenSpecChangeSummary }): React.JSX.Element {
  return (
    <div className="openspec-change-tooltip-content">
      {change.summary ? (
        <p className="openspec-change-tooltip-summary">{change.summary}</p>
      ) : null}
      <div className="openspec-change-tooltip-meta">
        <span>任務：{progressText(change.completedTasks, change.totalTasks)}</span>
        <span>驗證：{validationText(change)}</span>
        {change.archived && change.archiveDate ? (
          <span>歸檔：{change.archiveDate}</span>
        ) : null}
      </div>
      <p className="openspec-change-tooltip-path mono">{change.workspacePath}</p>
    </div>
  )
}

function ChangeItem({
  change,
  selected,
  archived = false,
  onSelect
}: {
  change: OpenSpecChangeSummary
  selected: boolean
  archived?: boolean
  onSelect: (workspacePath: string) => void
}): React.JSX.Element {
  const tip = useHoverTooltip(
    <ChangeTooltip change={change} />,
    'hover-tooltip openspec-change-tooltip'
  )
  return (
    <li>
      <button
        type="button"
        className={`openspec-change-item${archived ? ' archived' : ''}${selected ? ' selected' : ''}`}
        aria-current={selected ? 'page' : undefined}
        onClick={() => onSelect(change.workspacePath)}
        {...tip.triggerProps}
      >
        <span className="openspec-change-head">
          <span className="openspec-change-name">{change.name}</span>
          {archived ? (
            <span className="openspec-badge status-archived">✓ 已歸檔</span>
          ) : (
            <span className={`openspec-badge status-${change.status}`}>
              {STATUS_LABELS[change.status] ?? change.status}
            </span>
          )}
        </span>
        {archived ? (
          <span className="openspec-change-meta muted small">
            {change.archiveDate ? `${change.archiveDate} · ` : ''}任務{' '}
            {progressText(change.completedTasks, change.totalTasks)}
          </span>
        ) : (
          <>
            {change.summary ? (
              <span className="openspec-change-summary muted small">{change.summary}</span>
            ) : null}
            <span
              className={`openspec-change-meta small${
                change.archiveBlocked ? ' has-blocker' : ''
              }`}
            >
              任務 {progressText(change.completedTasks, change.totalTasks)}
              {change.archiveBlocked ? ` · ${change.archiveBlockers[0] ?? '尚未可歸檔'}` : ' · 可歸檔'}
            </span>
          </>
        )}
      </button>
      {tip.tooltip}
    </li>
  )
}

function CollapsibleSection({
  label,
  title,
  count,
  defaultOpen,
  children
}: {
  label: string
  title: string
  count: number
  defaultOpen: boolean
  children: React.ReactNode
}): React.JSX.Element {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <section className="aside-section openspec-group" aria-label={label}>
      <h3 className="openspec-group-heading">
        <button
          type="button"
          className="openspec-group-toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="openspec-group-chevron" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
          <span>
            {title}（{count}）
          </span>
        </button>
      </h3>
      {open ? children : null}
    </section>
  )
}

export function OpenSpecAsideContent({
  embedded = false
}: {
  embedded?: boolean
} = {}): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const overview = useOpenSpecStore((s) => s.overview)
  const loading = useOpenSpecStore((s) => s.loading)
  const error = useOpenSpecStore((s) => s.error)
  const selectedKey = useOpenSpecStore((s) => s.selectedKey)
  const load = useOpenSpecStore((s) => s.load)
  const selectChange = useOpenSpecStore((s) => s.selectChange)
  const loadErrorTip = useErrorTooltip(error ? explainOpenSpecError('load', error) : null)

  useEffect(() => {
    if (activeModule !== 'openspec') return
    void load(true)
  }, [activeModule, load])

  return (
    <div className={embedded ? 'openspec-aside-pane' : 'aside-inner openspec-aside'}>
      <div className={`section-heading${embedded ? ' openspec-pane-toolbar' : ''}`}>
        {embedded ? null : <h2 className="aside-title">OpenSpec</h2>}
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
        <p className="openspec-workspace muted small mono break-all" title={overview.workspaceRoot}>
          {overview.workspaceRoot}
        </p>
      ) : null}
      {error ? (
        <>
          <div className="error-box" role="alert" tabIndex={0} {...loadErrorTip.triggerProps}>
            {error}
          </div>
          {loadErrorTip.tooltip}
        </>
      ) : null}
      {overview && !overview.workspaceFound ? (
        <p className="empty-hint">
          找不到 OpenSpec 工作區。請確認專案目錄含 <code>openspec/changes</code>，或以
          <code>MIA_OPENSPEC_ROOT</code> 指定。
        </p>
      ) : null}
      {overview?.workspaceFound ? (
        <>
          <CollapsibleSection
            label="待審 changes"
            title="待審 changes"
            count={overview.changes.length}
            defaultOpen={overview.changes.length > 0}
          >
            {overview.changes.length === 0 ? (
              <p className="empty-hint">目前沒有待審的 OpenSpec change。</p>
            ) : (
              <ul className="openspec-list">
                {overview.changes.map((change) => (
                  <ChangeItem
                    key={change.workspacePath}
                    change={change}
                    selected={selectedKey === change.workspacePath}
                    onSelect={(workspacePath) => void selectChange(workspacePath)}
                  />
                ))}
              </ul>
            )}
          </CollapsibleSection>
          <CollapsibleSection
            label="已歸檔 changes"
            title="已歸檔"
            count={overview.archived.length}
            defaultOpen={false}
          >
            {overview.archived.length === 0 ? (
              <p className="empty-hint">尚無已歸檔的 change。</p>
            ) : (
              <ul className="openspec-list openspec-archive-list">
                {overview.archived.map((change) => (
                  <ChangeItem
                    key={change.workspacePath}
                    change={change}
                    selected={selectedKey === change.workspacePath}
                    archived
                    onSelect={(workspacePath) => void selectChange(workspacePath)}
                  />
                ))}
              </ul>
            )}
          </CollapsibleSection>
          {overview.specs.length > 0 ? (
            <CollapsibleSection
              label="主規格"
              title="主規格"
              count={overview.specs.length}
              defaultOpen={false}
            >
              <p className="muted small openspec-spec-list">{overview.specs.join('、')}</p>
            </CollapsibleSection>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

export function OpenSpecAside(): React.JSX.Element {
  return <OpenSpecAsideContent />
}

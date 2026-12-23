import { useEffect, useRef, useState } from 'react'
import type { ModuleId } from '../../../shared/types'
import { moveNavModule, normalizeNavOrder, type NavDropPosition } from '../../../shared/nav-order'
import { useAccountStore } from '../store/account-store'
import { useAppStore } from '../store/app-store'
import { useReviewInboxStore } from '../store/review-inbox-store'

export const NAV_TOOLTIP_DELAY_MS = 100

export interface NavModule {
  id: ModuleId
  label: string
  description: string
}

export const NAV_MODULES: NavModule[] = [
  {
    id: 'openspec',
    label: 'OpenSpec',
    description: 'OpenSpec：審核 changes、檢視提案／設計／任務／規格文件並一鍵歸檔'
  },
  {
    id: 'acceptance-records',
    label: '驗收記錄',
    description: '驗收記錄：唯讀檢視已備份的驗收快照、註記與事件歷史'
  },
  {
    id: 'home',
    label: '首頁',
    description: '首頁：查看捷徑、EEG 引擎狀態與最近開啟項目'
  },
  {
    id: 'dicom',
    label: 'DICOM',
    description: 'DICOM：匯入本機 DICOM 檔案，檢視 Study/Series、影像與中繼資料'
  },
  {
    id: 'pacs',
    label: 'PACS',
    description: 'PACS：設定 DICOMweb／DIMSE 伺服器，查詢並擷取影像'
  },
  {
    id: 'downloads',
    label: '資料下載',
    description: '資料下載：探索外部資料集、評估授權與資料結構、選取子集並加入全域下載佇列'
  },
  {
    id: 'library',
    label: '資料庫',
    description: '資料庫：瀏覽本機已下載的 EEG、DICOM、表格與文件，預覽內容與檢視來源及活動歷程'
  },
  {
    id: 'eeg',
    label: 'EEG',
    description: 'EEG：檔案檢視、即時串流（模擬資料）與分析功能'
  },
  {
    id: 'pytorch',
    label: 'PyTorch',
    description: 'PyTorch：檢視各模型製作記錄、模型原始碼與模型概要'
  },
  {
    id: 'docker',
    label: 'Docker',
    description: 'Docker：檢視目前容器、啟動 EEG Demo 容器並查看服務狀態與日誌'
  },
  {
    id: 'settings',
    label: '設定',
    description: '設定：調整遠端後端、PACS 逾時、EEG 引擎與版本資訊'
  }
]

function ModuleIcon({ id }: { id: ModuleId }): React.JSX.Element {
  const common = {
    width: 20,
    height: 20,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true
  }
  switch (id) {
    case 'home':
      return (
        <svg {...common}>
          <path d="M3 10.5 12 3l9 7.5" />
          <path d="M5 9.5V21h14V9.5" />
          <path d="M9.5 21v-6h5v6" />
        </svg>
      )
    case 'dicom':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="12" cy="12" r="4" />
          <path d="M7 8h.01M17 16h.01" />
        </svg>
      )
    case 'pacs':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="7" height="7" rx="1" />
          <rect x="14" y="4" width="7" height="7" rx="1" />
          <rect x="3" y="15" width="18" height="5" rx="1" />
          <path d="M6.5 7.5h0M17.5 7.5h0" />
        </svg>
      )
    case 'downloads':
      return (
        <svg {...common}>
          <path d="M12 3v12" />
          <path d="m7 10 5 5 5-5" />
          <path d="M5 21h14" />
        </svg>
      )
    case 'library':
      return (
        <svg {...common}>
          <ellipse cx="12" cy="5" rx="7" ry="3" />
          <path d="M5 5v6c0 1.7 3.1 3 7 3s7-1.3 7-3V5" />
          <path d="M5 11v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6" />
        </svg>
      )
    case 'eeg':
      return (
        <svg {...common}>
          <path d="M3 12h3l2-6 4 12 3-9 2 3h4" />
        </svg>
      )
    case 'pytorch':
      return (
        <svg {...common}>
          <path d="M12 3c1.8 2.7 5.5 4.2 5.5 8.5A5.5 5.5 0 0 1 12 17a5.5 5.5 0 0 1-5.5-5.5c0-2 1-3.7 2.3-5.2.1 1.4.9 2.4 1.9 2.9C10.4 7.1 11 4.9 12 3z" />
          <path d="M8.5 19.5h7M10 21.5h4" />
        </svg>
      )
    case 'docker':
      return (
        <svg {...common}>
          <path d="M3 12.5h16.5c0 2.9-2.3 5.2-5.2 5.2H8.2C5.3 17.7 3 15.4 3 12.5z" />
          <path d="M19.5 12.5c1.1-.1 2-.8 2.4-1.9-.9-.2-1.9.1-2.5.9" />
          <rect x="6" y="9.4" width="2.6" height="3.1" rx="0.3" />
          <rect x="9.1" y="9.4" width="2.6" height="3.1" rx="0.3" />
          <rect x="12.2" y="9.4" width="2.6" height="3.1" rx="0.3" />
          <rect x="7.55" y="6.2" width="2.6" height="3.1" rx="0.3" />
          <rect x="10.65" y="6.2" width="2.6" height="3.1" rx="0.3" />
          <circle cx="5.4" cy="11.6" r="0.55" fill="currentColor" stroke="none" />
        </svg>
      )
    case 'openspec':
      return (
        <svg {...common}>
          <path d="M6 3h9l3 3v15H6z" />
          <path d="M15 3v3h3" />
          <path d="M9 11h6M9 14h6M9 17h4" />
        </svg>
      )
    case 'acceptance':
      return (
        <svg {...common}>
          <path d="M9 11l3 3L22 4" />
          <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
        </svg>
      )
    case 'acceptance-records':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="4" rx="1" />
          <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" />
          <path d="m9 13 2 2 4-4" />
        </svg>
      )
    case 'settings':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
        </svg>
      )
  }
}

function NavButton({
  buttonId,
  label,
  ariaLabel,
  description,
  icon,
  active,
  tooltipOpen,
  draggable,
  dragging,
  dropPosition,
  ariaHasPopup,
  itemClassName,
  badgeCount,
  onSelect,
  onTooltipOpen,
  onTooltipClose,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop
}: {
  buttonId: string
  label: string
  ariaLabel: string
  description: string
  icon: React.ReactNode
  active: boolean
  tooltipOpen: boolean
  draggable: boolean
  dragging: boolean
  dropPosition: NavDropPosition | null
  ariaHasPopup?: 'dialog'
  itemClassName?: string
  badgeCount?: number
  onSelect: () => void
  onTooltipOpen: (id: string) => void
  onTooltipClose: (id: string) => void
  onDragStart?: (e: React.DragEvent<HTMLButtonElement>) => void
  onDragEnd?: () => void
  onDragOver?: (e: React.DragEvent<HTMLDivElement>) => void
  onDrop?: (e: React.DragEvent<HTMLDivElement>) => void
}): React.JSX.Element {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hoverRef = useRef(false)
  const focusRef = useRef(false)
  const tooltipId = `nav-tooltip-${buttonId}`

  const clearTimer = (): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  useEffect(() => clearTimer, [])

  const syncTooltip = (): void => {
    if (!hoverRef.current && !focusRef.current) {
      clearTimer()
      onTooltipClose(buttonId)
      return
    }
    if (tooltipOpen || timerRef.current !== null) return
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      if (hoverRef.current || focusRef.current) onTooltipOpen(buttonId)
    }, NAV_TOOLTIP_DELAY_MS)
  }

  const dismissTooltip = (): void => {
    clearTimer()
    onTooltipClose(buttonId)
  }

  const itemClass = `nav-item${itemClassName ? ` ${itemClassName}` : ''}${dragging ? ' dragging' : ''}${dropPosition ? ` drop-${dropPosition}` : ''}`

  return (
    <div
      className={itemClass}
      onDragOver={draggable ? (e) => onDragOver?.(e) : undefined}
      onDrop={draggable ? (e) => onDrop?.(e) : undefined}
    >
      <button
        type="button"
        className={`nav-button${active ? ' active' : ''}`}
        aria-label={ariaLabel}
        aria-current={active ? 'page' : undefined}
        aria-haspopup={ariaHasPopup}
        aria-describedby={tooltipOpen ? tooltipId : undefined}
        draggable={draggable}
        onDragStart={
          draggable
            ? (e) => {
                dismissTooltip()
                onDragStart?.(e)
              }
            : undefined
        }
        onDragEnd={draggable ? onDragEnd : undefined}
        onClick={onSelect}
        onMouseEnter={() => {
          hoverRef.current = true
          syncTooltip()
        }}
        onMouseLeave={() => {
          hoverRef.current = false
          dismissTooltip()
        }}
        onFocus={() => {
          focusRef.current = true
          syncTooltip()
        }}
        onBlur={() => {
          focusRef.current = false
          syncTooltip()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            dismissTooltip()
            return
          }
          if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
            e.preventDefault()
            onSelect()
          }
        }}
      >
        {icon}
        {badgeCount && badgeCount > 0 ? (
          <span className="nav-badge" aria-hidden="true">
            {badgeCount > 99 ? '99+' : badgeCount}
          </span>
        ) : null}
        <span className="nav-label">{label}</span>
      </button>
      {tooltipOpen ? (
        <span id={tooltipId} role="tooltip" className="nav-tooltip">
          {description}
        </span>
      ) : null}
    </div>
  )
}

function UserIcon(): React.JSX.Element {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
    </svg>
  )
}

export function NavRail(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const setActiveModule = useAppStore((s) => s.setActiveModule)
  const navOrder = useAppStore((s) => s.navOrder)
  const setNavOrder = useAppStore((s) => s.setNavOrder)
  const pendingCounts = useReviewInboxStore((s) => s.overview?.counts ?? null)
  const pendingTotal = pendingCounts?.totalPending ?? 0
  const account = useAccountStore((s) => s.account)
  const openAccountDialog = useAccountStore((s) => s.openDialog)
  const [openTooltipId, setOpenTooltipId] = useState<string | null>(null)
  const [draggingId, setDraggingId] = useState<ModuleId | null>(null)
  const [dropTarget, setDropTarget] = useState<{ id: ModuleId; position: NavDropPosition } | null>(null)
  const dragIdRef = useRef<ModuleId | null>(null)

  const normalizedOrder = normalizeNavOrder(navOrder)
  const topOrder = normalizedOrder.filter((id) => id !== 'settings')
  const orderedModules = topOrder
    .map((id) => NAV_MODULES.find((module) => module.id === id))
    .filter((module): module is NavModule => module !== undefined)
  const settingsModule = NAV_MODULES.find((module) => module.id === 'settings') as NavModule
  const currentUser = account.currentUser

  const select = (id: ModuleId): void => {
    setActiveModule(id)
  }

  const openTooltip = (id: string): void => {
    setOpenTooltipId(id)
  }

  const closeTooltip = (id: string): void => {
    setOpenTooltipId((current) => (current === id ? null : current))
  }

  const openAccount = (): void => {
    setOpenTooltipId(null)
    openAccountDialog()
  }

  const dropPositionFor = (e: React.DragEvent<HTMLDivElement>): NavDropPosition => {
    const rect = e.currentTarget.getBoundingClientRect()
    return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
  }

  const startDrag = (id: ModuleId, e: React.DragEvent<HTMLButtonElement>): void => {
    dragIdRef.current = id
    setDraggingId(id)
    setDropTarget(null)
    setOpenTooltipId(null)
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', id)
    }
  }

  const dragOverItem = (targetId: ModuleId, e: React.DragEvent<HTMLDivElement>): void => {
    const dragId = dragIdRef.current
    if (!dragId) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
    if (dragId === targetId) {
      setDropTarget(null)
      return
    }
    const position = dropPositionFor(e)
    setDropTarget((current) =>
      current && current.id === targetId && current.position === position
        ? current
        : { id: targetId, position }
    )
  }

  const dropOnItem = (targetId: ModuleId, e: React.DragEvent<HTMLDivElement>): void => {
    const dragId = dragIdRef.current
    if (!dragId) return
    e.preventDefault()
    const position =
      dropTarget && dropTarget.id === targetId ? dropTarget.position : dropPositionFor(e)
    if (dragId !== targetId) {
      setNavOrder(moveNavModule(topOrder, dragId, targetId, position))
    }
    dragIdRef.current = null
    setDraggingId(null)
    setDropTarget(null)
  }

  const endDrag = (): void => {
    dragIdRef.current = null
    setDraggingId(null)
    setDropTarget(null)
  }

  return (
    <nav className="nav-rail" aria-label="模組導覽">
      <div className="nav-items">
        {orderedModules.map((module) => {
          const badgeCount = module.id === 'openspec' ? pendingTotal : 0
          const ariaLabel =
            badgeCount > 0 ? `${module.label}，${badgeCount} 項待處理` : module.label
          const description =
            badgeCount > 0 && pendingCounts
              ? `${module.description} · 待處理 ${badgeCount}（審核 ${pendingCounts.pendingReview}、驗收 ${pendingCounts.pendingAcceptance}）`
              : module.description
          return (
            <NavButton
              key={module.id}
              buttonId={module.id}
              label={module.label}
              ariaLabel={ariaLabel}
              description={description}
              icon={<ModuleIcon id={module.id} />}
              active={activeModule === module.id}
              tooltipOpen={openTooltipId === module.id}
              draggable
              dragging={draggingId === module.id}
              dropPosition={dropTarget?.id === module.id ? dropTarget.position : null}
              badgeCount={badgeCount}
              onSelect={() => select(module.id)}
              onTooltipOpen={openTooltip}
              onTooltipClose={closeTooltip}
              onDragStart={(e) => startDrag(module.id, e)}
              onDragEnd={endDrag}
              onDragOver={(e) => dragOverItem(module.id, e)}
              onDrop={(e) => dropOnItem(module.id, e)}
            />
          )
        })}
      </div>
      <div className="nav-bottom">
        <div className="nav-bottom-divider" aria-hidden="true" />
        <NavButton
          buttonId="account"
          label={currentUser ? currentUser.name : '登入'}
          ariaLabel={currentUser ? `帳號：${currentUser.name}` : '帳號登入'}
          description={
            currentUser
              ? `已登入：${currentUser.name}（${currentUser.email}）— 點擊查看帳號或登出`
              : '帳號登入：使用 Google 帳號登入'
          }
          icon={<UserIcon />}
          active={false}
          tooltipOpen={openTooltipId === 'account'}
          draggable={false}
          dragging={false}
          dropPosition={null}
          ariaHasPopup="dialog"
          itemClassName={currentUser ? 'nav-account signed-in' : 'nav-account'}
          onSelect={openAccount}
          onTooltipOpen={openTooltip}
          onTooltipClose={closeTooltip}
        />
        <NavButton
          buttonId={settingsModule.id}
          label={settingsModule.label}
          ariaLabel={settingsModule.label}
          description={settingsModule.description}
          icon={<ModuleIcon id="settings" />}
          active={activeModule === 'settings'}
          tooltipOpen={openTooltipId === 'settings'}
          draggable={false}
          dragging={false}
          dropPosition={null}
          onSelect={() => select('settings')}
          onTooltipOpen={openTooltip}
          onTooltipClose={closeTooltip}
        />
      </div>
    </nav>
  )
}

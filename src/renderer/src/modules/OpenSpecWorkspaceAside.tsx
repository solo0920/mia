import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { AcceptanceAsideContent } from './AcceptanceAside'
import { OpenSpecAsideContent } from './OpenSpecAside'
import { ReviewInboxAside } from './ReviewInboxAside'
import { useReviewInboxStore } from '../store/review-inbox-store'
import {
  REVIEW_WORKSPACE_TABS,
  useReviewWorkspaceStore,
  type ReviewWorkspaceTab
} from '../store/review-workspace-store'

const TAB_LABELS: Record<ReviewWorkspaceTab, string> = {
  spec: 'Spec',
  review: '審核',
  acceptance: '驗收'
}

export function OpenSpecWorkspaceAside(): React.JSX.Element {
  const activeTab = useReviewWorkspaceStore((s) => s.activeTab)
  const setActiveTab = useReviewWorkspaceStore((s) => s.setActiveTab)
  const counts = useReviewInboxStore((s) => s.overview?.counts ?? null)

  const countFor = (tab: ReviewWorkspaceTab): number => {
    if (!counts) return 0
    if (tab === 'review') return counts.pendingReview
    if (tab === 'acceptance') return counts.pendingAcceptance
    return 0
  }

  const onTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number
  ): void => {
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % REVIEW_WORKSPACE_TABS.length
    else if (event.key === 'ArrowLeft')
      nextIndex = (index - 1 + REVIEW_WORKSPACE_TABS.length) % REVIEW_WORKSPACE_TABS.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = REVIEW_WORKSPACE_TABS.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const next = REVIEW_WORKSPACE_TABS[nextIndex]
    setActiveTab(next)
    document.getElementById(`review-workspace-tab-${next}`)?.focus()
  }

  return (
    <div className="aside-inner openspec-workspace-aside">
      <div
        className="review-workspace-tabs"
        role="tablist"
        aria-label="OpenSpec 工作台分頁"
      >
        {REVIEW_WORKSPACE_TABS.map((tab, index) => {
          const selected = activeTab === tab
          const count = countFor(tab)
          return (
            <button
              key={tab}
              id={`review-workspace-tab-${tab}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`review-workspace-panel-${tab}`}
              tabIndex={selected ? 0 : -1}
              className={`review-workspace-tab${selected ? ' active' : ''}`}
              onClick={() => setActiveTab(tab)}
              onKeyDown={(event) => onTabKeyDown(event, index)}
            >
              <span>{TAB_LABELS[tab]}</span>
              {count > 0 ? (
                <span className="review-workspace-tab-count" aria-hidden="true">
                  {count > 99 ? '99+' : count}
                </span>
              ) : null}
            </button>
          )
        })}
      </div>
      <div
        id={`review-workspace-panel-${activeTab}`}
        role="tabpanel"
        aria-labelledby={`review-workspace-tab-${activeTab}`}
        className="review-workspace-panel"
      >
        {activeTab === 'spec' ? (
          <OpenSpecAsideContent embedded />
        ) : activeTab === 'review' ? (
          <ReviewInboxAside />
        ) : (
          <AcceptanceAsideContent embedded />
        )}
      </div>
    </div>
  )
}

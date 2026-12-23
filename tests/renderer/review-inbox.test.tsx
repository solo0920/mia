// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import type {
  OpenSpecReviewCounts,
  OpenSpecReviewItem,
  OpenSpecReviewOverview,
  OpenSpecSetReviewDecisionInput
} from '../../src/shared/types'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useReviewWorkspaceStore } from '../../src/renderer/src/store/review-workspace-store'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  removeMia,
  setWindowWidth,
  uninstallCanvasMock
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

const contentHash = 'a'.repeat(64)

function makeItem(overrides: Partial<OpenSpecReviewItem> = {}): OpenSpecReviewItem {
  return {
    id: 'a1-confound-check',
    kind: 'report',
    title: 'A1 Pre-Registered Confound Check',
    summary: 'Frontal-only EEGNet above chance',
    risk: 'warning',
    requiresDecision: true,
    status: 'pending',
    reportPath: 'eeg_demo/a1_results/A1_REPORT.md',
    reportName: 'A1_REPORT.md',
    contentHash,
    sidecarPath: 'openspec/reviews/a1-confound-check/review.json',
    branch: 'a1-eeg-confound-checks',
    commit: 'fbd7517',
    worktree: null,
    decisionNote: null,
    decidedAt: null,
    history: [],
    ...overrides
  }
}

function makeOverview(item: OpenSpecReviewItem, counts?: Partial<OpenSpecReviewCounts>): OpenSpecReviewOverview {
  const pendingReview = item.requiresDecision && item.status === 'pending' ? 1 : 0
  const pendingAcceptance = counts?.pendingAcceptance ?? 2
  return {
    workspaceRoot: '/tmp/mia',
    workspaceFound: true,
    items: [item],
    counts: {
      pendingReview: counts?.pendingReview ?? pendingReview,
      pendingAcceptance,
      totalPending: counts?.totalPending ?? pendingReview + pendingAcceptance
    },
    generatedAt: '2026-12-23T00:00:00.000Z'
  }
}

async function renderReviewInbox() {
  const mia = createMockMia()
  let item = makeItem()
  let overview = makeOverview(item)
  mia.api.openspec.reviewOverview = vi.fn(async () => ({ ok: true as const, data: overview }))
  mia.api.openspec.readReviewReport = vi.fn(async (input: { id: string }) => ({
    ok: true as const,
    data: {
      id: input.id,
      path: item.reportPath,
      title: item.title,
      content: '# A1 Report\n\nFrontal-only EEGNet risk warning.\n',
      hash: contentHash
    }
  }))
  mia.api.openspec.setReviewDecision = vi.fn(async (input: OpenSpecSetReviewDecisionInput) => {
    item = {
      ...item,
      status: input.decision,
      decisionNote: input.note.trim() || null,
      decidedAt: '2026-12-23T01:00:00.000Z',
      history: [
        {
          decision: input.decision,
          note: input.note.trim(),
          decidedAt: '2026-12-23T01:00:00.000Z',
          contentHash: input.contentHash
        },
        ...item.history
      ]
    }
    overview = makeOverview(item)
    return { ok: true as const, data: { overview } }
  })
  installMia(mia.api)
  render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  const aside = screen.getByRole('complementary', { name: '模組面板' })
  fireEvent.click(within(aside).getByRole('tab', { name: '審核' }))
  await waitFor(() => expect(useReviewWorkspaceStore.getState().activeTab).toBe('review'))
  await screen.findByText('A1 Report')
  return { mia, getItem: () => item, getOverview: () => overview }
}

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  installCanvasMock()
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
})

describe('OpenSpec workspace tabs and review inbox', () => {
  it('shows Spec / 審核 / 驗收 tabs in order and nav badge sums pending review and acceptance', async () => {
    const mia = createMockMia()
    const item = makeItem()
    mia.api.openspec.reviewOverview = vi.fn(async () => ({
      ok: true as const,
      data: makeOverview(item, { pendingReview: 1, pendingAcceptance: 2 })
    }))
    installMia(mia.api)
    render(<App />)
    await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))

    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    const openspecButton = await within(nav).findByRole('button', {
      name: 'OpenSpec，3 項待處理'
    })
    expect(openspecButton).toBeInTheDocument()
    expect(openspecButton.querySelector('.nav-badge')).toHaveTextContent('3')
    expect(within(nav).queryByRole('button', { name: '驗收' })).not.toBeInTheDocument()
    fireEvent.mouseEnter(openspecButton)
    vi.useFakeTimers()
    // Tooltip text is part of the nav button description; assert through the DOM.
    fireEvent.mouseLeave(openspecButton)
    vi.useRealTimers()

    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const tabs = within(aside).getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Spec', '審核1', '驗收2'])
    const reviewTab = within(aside).getByRole('tab', { name: '審核' })
    expect(reviewTab).toHaveTextContent('1')
    expect(within(aside).getByRole('tab', { name: '驗收' })).toHaveTextContent('2')
    expect(within(aside).getByRole('tab', { name: 'Spec' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
  })

  it('switches tabs with keyboard arrows and opens review report with side-pane metadata', async () => {
    const { mia } = await renderReviewInbox()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const specTab = within(aside).getByRole('tab', { name: 'Spec' })
    fireEvent.keyDown(specTab, { key: 'ArrowRight' })
    expect(within(aside).getByRole('tab', { name: '審核' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(useReviewWorkspaceStore.getState().activeTab).toBe('review')
    const module = screen.getByLabelText('審核模組')
    expect(within(module).getByRole('heading', { level: 2, name: 'A1 Pre-Registered Confound Check' })).toBeInTheDocument()
    expect(module).toHaveTextContent('風險警示')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(sidePane).toHaveTextContent('a1-eeg-confound-checks')
    expect(sidePane).toHaveTextContent(contentHash)
    expect(sidePane).toHaveTextContent('eeg_demo/a1_results/A1_REPORT.md')
    expect(mia.api.openspec.readReviewReport).toHaveBeenCalledWith({ id: 'a1-confound-check' })

    fireEvent.click(within(aside).getByRole('tab', { name: '驗收' }))
    expect(useReviewWorkspaceStore.getState().activeTab).toBe('acceptance')
    expect(screen.getByLabelText('驗收模組')).toBeInTheDocument()
  })

  it('records an explicit decision with note and updates pending badge', async () => {
    const { mia } = await renderReviewInbox()
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    expect(await within(nav).findByRole('button', { name: 'OpenSpec，3 項待處理' })).toBeInTheDocument()
    const module = screen.getByLabelText('審核模組')
    fireEvent.change(within(module).getByLabelText('審核註記'), {
      target: { value: '已確認需揭露風險' }
    })
    fireEvent.click(within(module).getByRole('button', { name: '核准' }))
    await waitFor(() =>
      expect(mia.api.openspec.setReviewDecision).toHaveBeenCalledWith({
        id: 'a1-confound-check',
        contentHash,
        decision: 'approved',
        note: '已確認需揭露風險'
      })
    )
    await waitFor(() => expect(within(module).getByText('已核准')).toBeInTheDocument())
    expect(within(module).getAllByText(/已確認需揭露風險/).length).toBeGreaterThan(0)
    // Pending review count decreases; pending acceptance 2 remains.
    expect(
      await within(nav).findByRole('button', { name: 'OpenSpec，2 項待處理' })
    ).toBeInTheDocument()
    expect(within(nav).getByRole('button', { name: /OpenSpec/ }).querySelector('.nav-badge')).toHaveTextContent('2')
  })

  it('hides the nav badge when nothing is pending', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    render(<App />)
    await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    const button = await within(nav).findByRole('button', { name: 'OpenSpec' })
    expect(button.querySelector('.nav-badge')).toBeNull()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    expect(within(aside).getByRole('tab', { name: '審核' }).querySelector('.review-workspace-tab-count')).toBeNull()
    expect(within(aside).getByRole('tab', { name: '驗收' }).querySelector('.review-workspace-tab-count')).toBeNull()
  })

  it('caps badge and tab counts at 99+ and keeps the badge while switching tabs', async () => {
    const mia = createMockMia()
    const overview = {
      workspaceRoot: '/tmp/mia',
      workspaceFound: true,
      items: [],
      counts: { pendingReview: 120, pendingAcceptance: 60, totalPending: 180 },
      generatedAt: '2026-12-23T00:00:00.000Z'
    }
    mia.api.openspec.reviewOverview = vi.fn(async () => ({ ok: true as const, data: overview }))
    installMia(mia.api)
    render(<App />)
    await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    const button = await within(nav).findByRole('button', { name: 'OpenSpec，180 項待處理' })
    expect(button.querySelector('.nav-badge')).toHaveTextContent('99+')
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    expect(within(aside).getByRole('tab', { name: '審核' })).toHaveTextContent('99+')
    expect(within(aside).getByRole('tab', { name: '驗收' })).toHaveTextContent('60')
    fireEvent.click(within(aside).getByRole('tab', { name: '驗收' }))
    expect(within(nav).getByRole('button', { name: 'OpenSpec，180 項待處理' }).querySelector('.nav-badge')).toHaveTextContent('99+')
    fireEvent.click(within(aside).getByRole('tab', { name: '審核' }))
    expect(within(nav).getByRole('button', { name: 'OpenSpec，180 項待處理' }).querySelector('.nav-badge')).toHaveTextContent('99+')
  })
})

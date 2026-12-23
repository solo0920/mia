import { create } from 'zustand'

export type ReviewWorkspaceTab = 'spec' | 'review' | 'acceptance'

export const REVIEW_WORKSPACE_TABS: readonly ReviewWorkspaceTab[] = [
  'spec',
  'review',
  'acceptance'
] as const

export interface ReviewWorkspaceState {
  activeTab: ReviewWorkspaceTab
  setActiveTab(tab: ReviewWorkspaceTab): void
}

export const useReviewWorkspaceStore = create<ReviewWorkspaceState>((set) => ({
  activeTab: 'spec',
  setActiveTab(tab) {
    set({ activeTab: tab })
  }
}))

export function resetReviewWorkspaceStoreForTests(): void {
  useReviewWorkspaceStore.setState({ activeTab: 'spec' })
}

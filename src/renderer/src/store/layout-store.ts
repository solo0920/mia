import { create } from 'zustand'
import type { LayoutSettings } from '../../../shared/types'
import {
  ASIDE_MAX,
  ASIDE_MIN,
  DEFAULT_LAYOUT,
  SIDE_PANE_MAX,
  SIDE_PANE_MIN,
  clampAsideWidth,
  clampSidePaneWidth
} from '../../../shared/layout'
import { getMia } from '../lib/mia'

export interface LayoutState extends LayoutSettings {
  hydrated: boolean
  applyLayout(layout: LayoutSettings): void
  setAsideWidth(width: number): void
  setSidePaneWidth(width: number): void
  setSidePaneCollapsed(collapsed: boolean): void
  toggleSidePane(): void
  resetAsideWidth(): void
  resetSidePaneWidth(): void
}

let persistTimer: ReturnType<typeof setTimeout> | null = null

function schedulePersist(): void {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = null
    const mia = getMia()
    if (!mia) return
    const { asideWidth, sidePaneWidth } = useLayoutStore.getState()
    void mia.settings
      .update({ layout: { asideWidth, sidePaneWidth } })
      .catch(() => {})
  }, 150)
}

export const useLayoutStore = create<LayoutState>((set, get) => ({
  ...DEFAULT_LAYOUT,
  hydrated: false,

  applyLayout(layout) {
    set({
      asideWidth: clampAsideWidth(layout.asideWidth),
      sidePaneWidth: clampSidePaneWidth(layout.sidePaneWidth),
      // 右側資訊面板每次啟動預設展開；收合僅為當次工作階段狀態，不從舊設定還原。
      sidePaneCollapsed: false,
      hydrated: true
    })
  },

  setAsideWidth(width) {
    const next = clampAsideWidth(width)
    if (next === get().asideWidth) return
    set({ asideWidth: next })
    schedulePersist()
  },

  setSidePaneWidth(width) {
    const next = clampSidePaneWidth(width)
    if (next === get().sidePaneWidth) return
    set({ sidePaneWidth: next })
    schedulePersist()
  },

  setSidePaneCollapsed(collapsed) {
    if (collapsed === get().sidePaneCollapsed) return
    set({ sidePaneCollapsed: collapsed })
  },

  toggleSidePane() {
    get().setSidePaneCollapsed(!get().sidePaneCollapsed)
  },

  resetAsideWidth() {
    get().setAsideWidth(DEFAULT_LAYOUT.asideWidth)
  },

  resetSidePaneWidth() {
    get().setSidePaneWidth(DEFAULT_LAYOUT.sidePaneWidth)
  }
}))

export { ASIDE_MIN, ASIDE_MAX, SIDE_PANE_MIN, SIDE_PANE_MAX }

export function resetLayoutStoreForTests(): void {
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  useLayoutStore.setState({ ...DEFAULT_LAYOUT, hydrated: false })
}

import type { LayoutSettings } from './types'

export const NAV_WIDTH = 56
export const RESIZER_WIDTH = 6
export const ASIDE_MIN = 200
export const ASIDE_MAX = 420
export const SIDE_PANE_MIN = 240
export const SIDE_PANE_MAX = 480
export const MAIN_MIN_WIDTH = 400

export const DEFAULT_LAYOUT: LayoutSettings = {
  asideWidth: 260,
  sidePaneWidth: 296,
  sidePaneCollapsed: false
}

export const DEFAULT_WINDOW_WIDTH = 1440
export const DEFAULT_WINDOW_HEIGHT = 900
export const MIN_WINDOW_WIDTH = 1024
export const MIN_WINDOW_HEIGHT = 640

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

export function clampAsideWidth(width: number): number {
  return Math.round(clamp(width, ASIDE_MIN, ASIDE_MAX))
}

export function clampSidePaneWidth(width: number): number {
  return Math.round(clamp(width, SIDE_PANE_MIN, SIDE_PANE_MAX))
}

/**
 * Fit layout widths into a window width so that the main region can always
 * keep at least MAIN_MIN_WIDTH pixels. The side pane yields first, then the
 * aside, down to their minimum widths.
 */
export function fitLayoutToWindow(layout: LayoutSettings, windowWidth: number): LayoutSettings {
  let asideWidth = clampAsideWidth(layout.asideWidth)
  let sidePaneWidth = clampSidePaneWidth(layout.sidePaneWidth)
  const resizers = RESIZER_WIDTH * (layout.sidePaneCollapsed ? 1 : 2)
  const fixed = NAV_WIDTH + resizers
  const availableForPanes = Math.max(ASIDE_MIN, windowWidth - fixed - MAIN_MIN_WIDTH)

  if (!layout.sidePaneCollapsed) {
    while (asideWidth + sidePaneWidth > availableForPanes && sidePaneWidth > SIDE_PANE_MIN) {
      sidePaneWidth -= 1
    }
    while (asideWidth + sidePaneWidth > availableForPanes && asideWidth > ASIDE_MIN) {
      asideWidth -= 1
    }
  } else {
    while (asideWidth > availableForPanes && asideWidth > ASIDE_MIN) {
      asideWidth -= 1
    }
  }
  return { ...layout, asideWidth, sidePaneWidth }
}

/** Width available to <main> for a given window width and layout. */
export function mainWidthFor(windowWidth: number, layout: LayoutSettings): number {
  const fitted = fitLayoutToWindow(layout, windowWidth)
  const resizers = RESIZER_WIDTH * (fitted.sidePaneCollapsed ? 1 : 2)
  const sidePane = fitted.sidePaneCollapsed ? 0 : fitted.sidePaneWidth
  return windowWidth - NAV_WIDTH - fitted.asideWidth - sidePane - resizers
}

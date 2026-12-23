import { describe, expect, it } from 'vitest'
import {
  ASIDE_MAX,
  ASIDE_MIN,
  DEFAULT_LAYOUT,
  MAIN_MIN_WIDTH,
  SIDE_PANE_MAX,
  SIDE_PANE_MIN,
  clampAsideWidth,
  clampSidePaneWidth,
  fitLayoutToWindow,
  mainWidthFor
} from '../../src/shared/layout'

describe('layout helpers', () => {
  it('clamps pane widths to their allowed ranges', () => {
    expect(clampAsideWidth(10)).toBe(ASIDE_MIN)
    expect(clampAsideWidth(900)).toBe(ASIDE_MAX)
    expect(clampAsideWidth(320)).toBe(320)
    expect(clampAsideWidth(Number.NaN)).toBe(ASIDE_MIN)
    expect(clampSidePaneWidth(100)).toBe(SIDE_PANE_MIN)
    expect(clampSidePaneWidth(999)).toBe(SIDE_PANE_MAX)
  })

  it('keeps main at least 400px wide at the minimum window width', () => {
    const layouts = [
      DEFAULT_LAYOUT,
      { asideWidth: 420, sidePaneWidth: 480, sidePaneCollapsed: false },
      { asideWidth: 420, sidePaneWidth: 480, sidePaneCollapsed: true }
    ]
    for (const layout of layouts) {
      expect(mainWidthFor(1024, layout)).toBeGreaterThanOrEqual(MAIN_MIN_WIDTH)
      const fitted = fitLayoutToWindow(layout, 1024)
      expect(fitted.asideWidth).toBeGreaterThanOrEqual(ASIDE_MIN)
      expect(fitted.asideWidth).toBeLessThanOrEqual(ASIDE_MAX)
      expect(fitted.sidePaneWidth).toBeGreaterThanOrEqual(SIDE_PANE_MIN)
      expect(fitted.sidePaneWidth).toBeLessThanOrEqual(SIDE_PANE_MAX)
    }
  })

  it('defaults the side pane to open', () => {
    expect(DEFAULT_LAYOUT.sidePaneCollapsed).toBe(false)
  })

  it('gives the full freed space to main when the side pane is collapsed', () => {
    const open = mainWidthFor(1440, { ...DEFAULT_LAYOUT, sidePaneCollapsed: false })
    const collapsed = mainWidthFor(1440, { ...DEFAULT_LAYOUT, sidePaneCollapsed: true })
    expect(collapsed - open).toBe(DEFAULT_LAYOUT.sidePaneWidth + 6)
  })
})

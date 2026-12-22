import { describe, expect, it } from 'vitest'
import {
  PYTORCH_TOOLTIP_ESTIMATED_HEIGHT,
  PYTORCH_TOOLTIP_GAP,
  PYTORCH_TOOLTIP_MARGIN,
  PYTORCH_TOOLTIP_WIDTH,
  computePyTorchTooltipPosition,
  type PyTorchTooltipPosition
} from '../../src/renderer/src/lib/pytorch-tooltip-position'

const VIEWPORT = { viewportWidth: 1440, viewportHeight: 900 }
const LINE = { left: 80, right: 900, top: 300, bottom: 322 }

function verticalTooltipSpan(position: PyTorchTooltipPosition, viewportHeight: number): { top: number; bottom: number } {
  if (position.top !== undefined) {
    return { top: position.top, bottom: position.top + Math.min(PYTORCH_TOOLTIP_ESTIMATED_HEIGHT, position.maxHeight) }
  }
  const bottomEdge = viewportHeight - (position.bottom ?? 0)
  return { top: bottomEdge - Math.min(PYTORCH_TOOLTIP_ESTIMATED_HEIGHT, position.maxHeight), bottom: bottomEdge }
}

describe('PyTorch tooltip positioning', () => {
  it('places the tooltip to the right of the cursor and below the hovered line without overlapping it', () => {
    const position = computePyTorchTooltipPosition({ anchorX: 500, lineRect: LINE, ...VIEWPORT })
    expect(position.horizontal).toBe('right')
    expect(position.vertical).toBe('below')
    expect(position.left).toBe(500 + PYTORCH_TOOLTIP_GAP)
    expect(position.left).toBeGreaterThan(500)
    expect(position.width).toBe(PYTORCH_TOOLTIP_WIDTH)
    expect(position.top).toBe(LINE.bottom + PYTORCH_TOOLTIP_GAP)
    expect(position.bottom).toBeUndefined()
    expect(position.maxHeight).toBe(VIEWPORT.viewportHeight - PYTORCH_TOOLTIP_MARGIN - position.top!)

    // The tooltip's top edge starts below the hovered line, so even its full
    // rendered height can never cover/block the hovered line.
    expect(position.top!).toBeGreaterThanOrEqual(LINE.bottom + PYTORCH_TOOLTIP_GAP)
    const span = verticalTooltipSpan(position, VIEWPORT.viewportHeight)
    expect(span.top).toBeGreaterThan(LINE.bottom)
    expect(span.bottom).toBeLessThanOrEqual(VIEWPORT.viewportHeight - PYTORCH_TOOLTIP_MARGIN)
    expect(position.left! + position.width).toBeLessThanOrEqual(VIEWPORT.viewportWidth - PYTORCH_TOOLTIP_MARGIN)
  })

  it('tracks the cursor horizontally while staying right of it and leaves the hovered line uncovered', () => {
    for (const cursorX of [420, 500, 640, 820]) {
      const position = computePyTorchTooltipPosition({ anchorX: cursorX, lineRect: LINE, ...VIEWPORT })
      expect(position.horizontal).toBe('right')
      expect(position.left).toBe(cursorX + PYTORCH_TOOLTIP_GAP)
      expect(position.left).toBeGreaterThan(cursorX)
      expect(verticalTooltipSpan(position, VIEWPORT.viewportHeight).top).toBeGreaterThan(LINE.bottom)
    }
  })

  it('flips above a line near the bottom of the viewport and keeps the same right-of-cursor anchor', () => {
    const nearBottomLine = { left: 80, right: 900, top: 650, bottom: 672 }
    const viewportHeight = 768
    const position = computePyTorchTooltipPosition({
      anchorX: 560,
      lineRect: nearBottomLine,
      viewportWidth: 1440,
      viewportHeight
    })
    expect(position.horizontal).toBe('right')
    expect(position.left).toBe(560 + PYTORCH_TOOLTIP_GAP)
    expect(position.vertical).toBe('above')
    expect(position.top).toBeUndefined()
    expect(position.bottom).toBe(viewportHeight - (nearBottomLine.top - PYTORCH_TOOLTIP_GAP))
    const bottomEdge = viewportHeight - position.bottom!
    expect(bottomEdge).toBe(nearBottomLine.top - PYTORCH_TOOLTIP_GAP)
    expect(bottomEdge).toBeLessThan(nearBottomLine.top)
    const span = verticalTooltipSpan(position, viewportHeight)
    expect(span.bottom).toBeLessThanOrEqual(nearBottomLine.top - PYTORCH_TOOLTIP_GAP)
    expect(span.top).toBeGreaterThanOrEqual(PYTORCH_TOOLTIP_MARGIN)
    expect(position.left! + position.width).toBeLessThanOrEqual(1440 - PYTORCH_TOOLTIP_MARGIN)
  })

  it('falls back to the left of the cursor when the right side has no room, while still avoiding the line vertically', () => {
    const position = computePyTorchTooltipPosition({
      anchorX: 700,
      lineRect: { left: 380, right: 850, top: 200, bottom: 222 },
      viewportWidth: 900,
      viewportHeight: 700
    })
    expect(position.horizontal).toBe('left')
    expect(position.left).toBe(700 - PYTORCH_TOOLTIP_GAP - PYTORCH_TOOLTIP_WIDTH)
    expect(position.left! + position.width).toBeLessThan(700)
    expect(position.left!).toBeGreaterThanOrEqual(PYTORCH_TOOLTIP_MARGIN)
    expect(position.vertical).toBe('below')
    expect(position.top!).toBeGreaterThan(222)
    expect(position.left! + position.width).toBeLessThanOrEqual(900 - PYTORCH_TOOLTIP_MARGIN)
  })

  it('clamps within narrow viewports and still separates the tooltip vertically from the hovered line', () => {
    const line = { left: 30, right: 350, top: 100, bottom: 120 }
    const position = computePyTorchTooltipPosition({
      anchorX: 200,
      lineRect: line,
      viewportWidth: 400,
      viewportHeight: 300
    })
    expect(position.width).toBe(400 - PYTORCH_TOOLTIP_MARGIN * 2)
    expect(position.left).toBe(PYTORCH_TOOLTIP_MARGIN)
    expect(position.left! + position.width).toBeLessThanOrEqual(400 - PYTORCH_TOOLTIP_MARGIN)
    const span = verticalTooltipSpan(position, 300)
    expect(
      span.top >= line.bottom + PYTORCH_TOOLTIP_GAP || span.bottom <= line.top - PYTORCH_TOOLTIP_GAP
    ).toBe(true)
    expect(span.top).toBeGreaterThanOrEqual(PYTORCH_TOOLTIP_MARGIN)
    expect(span.bottom).toBeLessThanOrEqual(300 - PYTORCH_TOOLTIP_MARGIN)
  })

  it('never intersects the hovered line across a grid of cursor and scroll positions', () => {
    const gap = PYTORCH_TOOLTIP_GAP
    for (const top of [40, 180, 320, 520, 700]) {
      for (const cursorX of [120, 360, 620, 900, 1180, 1380]) {
        const line = { left: 60, right: 1320, top, bottom: top + 22 }
        const position = computePyTorchTooltipPosition({
          anchorX: cursorX,
          lineRect: line,
          viewportWidth: 1440,
          viewportHeight: 900
        })
        const span = verticalTooltipSpan(position, 900)
        const overlapsVertically = span.top < line.bottom && span.bottom > line.top
        expect(overlapsVertically).toBe(false)
        expect(span.top).toBeGreaterThanOrEqual(PYTORCH_TOOLTIP_MARGIN)
        expect(span.bottom).toBeLessThanOrEqual(900 - PYTORCH_TOOLTIP_MARGIN)
        expect(position.left).toBeGreaterThanOrEqual(PYTORCH_TOOLTIP_MARGIN)
        expect(position.left + position.width).toBeLessThanOrEqual(1440 - PYTORCH_TOOLTIP_MARGIN)
        if (position.horizontal === 'right' && position.left === cursorX + gap) {
          expect(position.left).toBeGreaterThan(cursorX)
        }
      }
    }
  })
})

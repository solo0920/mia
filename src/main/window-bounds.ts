import { DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH } from '../shared/layout'
import type { WindowBounds } from '../shared/types'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

function centerIn(area: Rect, width: number, height: number): Rect {
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height
  }
}

function intersectionArea(a: Rect, b: Rect): number {
  const w = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
  const h = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  return w * h
}

/**
 * Compute window bounds guaranteed to be visible on one of the given display
 * work areas. `areas` is expected to list the primary display first.
 */
export function computeVisibleBounds(saved: WindowBounds | null, areas: Rect[]): Rect {
  if (areas.length === 0) {
    return {
      x: 0,
      y: 0,
      width: Math.max(MIN_WINDOW_WIDTH, saved?.width ?? DEFAULT_WINDOW_WIDTH),
      height: Math.max(MIN_WINDOW_HEIGHT, saved?.height ?? DEFAULT_WINDOW_HEIGHT)
    }
  }
  const primary = areas[0]
  if (!saved) {
    const width = Math.min(DEFAULT_WINDOW_WIDTH, primary.width)
    const height = Math.min(DEFAULT_WINDOW_HEIGHT, primary.height)
    return centerIn(primary, width, height)
  }

  // Pick the display with the largest overlap with the saved rectangle.
  let target = primary
  if (saved.x !== undefined && saved.y !== undefined) {
    const savedRect: Rect = { x: saved.x, y: saved.y, width: saved.width, height: saved.height }
    let best = -1
    for (const area of areas) {
      const overlap = intersectionArea(savedRect, area)
      if (overlap > best) {
        best = overlap
        target = area
      }
    }
  }

  const width = Math.min(Math.max(MIN_WINDOW_WIDTH, Math.round(saved.width)), target.width)
  const height = Math.min(Math.max(MIN_WINDOW_HEIGHT, Math.round(saved.height)), target.height)
  const rawX = saved.x ?? target.x + Math.round((target.width - width) / 2)
  const rawY = saved.y ?? target.y + Math.round((target.height - height) / 2)
  const x = Math.min(Math.max(rawX, target.x), target.x + target.width - width)
  const y = Math.min(Math.max(rawY, target.y), target.y + target.height - height)
  return { x: Math.round(x), y: Math.round(y), width, height }
}

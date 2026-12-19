import { describe, expect, it } from 'vitest'
import { computeVisibleBounds } from '../../src/main/window-bounds'

const primary = { x: 0, y: 0, width: 1920, height: 1040 }
const secondary = { x: 1920, y: 0, width: 1280, height: 1024 }

describe('computeVisibleBounds', () => {
  it('centers the default window on the primary display when no bounds are saved', () => {
    const rect = computeVisibleBounds(null, [primary, secondary])
    expect(rect).toEqual({ x: 240, y: 70, width: 1440, height: 900 })
  })

  it('shrinks defaults that do not fit the primary display', () => {
    const rect = computeVisibleBounds(null, [{ x: 0, y: 0, width: 1280, height: 720 }])
    expect(rect).toEqual({ x: 0, y: 0, width: 1280, height: 720 })
  })

  it('restores saved bounds on the matching display', () => {
    const rect = computeVisibleBounds({ x: 2000, y: 100, width: 1100, height: 700, maximized: false }, [primary, secondary])
    expect(rect).toEqual({ x: 2000, y: 100, width: 1100, height: 700 })
  })

  it('clamps off-screen bounds back into the visible work area', () => {
    const rect = computeVisibleBounds({ x: 99999, y: 99999, width: 1000, height: 700, maximized: false }, [primary, secondary])
    expect(rect.x).toBeLessThanOrEqual(primary.x + primary.width - rect.width)
    expect(rect.y).toBeLessThanOrEqual(primary.y + primary.height - rect.height)
    expect(rect.x).toBeGreaterThanOrEqual(primary.x)
    expect(rect.y).toBeGreaterThanOrEqual(primary.y)
  })

  it('clamps oversized windows and enforces minimum sizes', () => {
    const big = computeVisibleBounds({ x: 2000, y: 0, width: 5000, height: 4000, maximized: false }, [primary, secondary])
    expect(big).toEqual({ x: 1920, y: 0, width: 1280, height: 1024 })
    const tiny = computeVisibleBounds({ x: 10, y: 10, width: 300, height: 200, maximized: false }, [primary])
    expect(tiny.width).toBe(1024)
    expect(tiny.height).toBe(640)
  })

  it('handles an empty display list', () => {
    const rect = computeVisibleBounds({ x: 10, y: 20, width: 1300, height: 800, maximized: false }, [])
    expect(rect).toEqual({ x: 0, y: 0, width: 1300, height: 800 })
  })
})

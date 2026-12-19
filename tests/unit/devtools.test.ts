import { describe, expect, it, vi } from 'vitest'
import { DEVTOOLS_STATE_CHANNEL, DevToolsController, shouldAutoOpenDevTools, type DevToolsTarget } from '../../src/main/devtools'

class FakeTarget implements DevToolsTarget {
  opened = false
  mode: string | null = null
  inspected: Array<[number, number]> = []
  sent: Array<[string, ...unknown[]]> = []
  listeners: Record<string, Array<() => void>> = {}
  openDevTools(options: { mode: 'right' }): void {
    this.mode = options.mode
    this.opened = true
    this.emit('devtools-opened')
  }
  closeDevTools(): void {
    this.opened = false
    this.emit('devtools-closed')
  }
  isDevToolsOpened(): boolean {
    return this.opened
  }
  inspectElement(x: number, y: number): void {
    this.inspected.push([x, y])
  }
  send(channel: string, ...args: unknown[]): void {
    this.sent.push([channel, ...args])
  }
  on(event: string, listener: () => void): void {
    ;(this.listeners[event] ??= []).push(listener)
  }
  emit(event: string): void {
    for (const fn of this.listeners[event] ?? []) fn()
  }
}

describe('DevToolsController', () => {
  it('opens docked right, toggles closed and broadcasts state changes', () => {
    const target = new FakeTarget()
    const controller = new DevToolsController(target)
    controller.init()

    expect(controller.toggle()).toEqual({ open: true })
    expect(target.mode).toBe('right')
    expect(target.sent).toContainEqual([DEVTOOLS_STATE_CHANNEL, { open: true }])

    const res = controller.toggle()
    expect(res).toEqual({ open: false })
    expect(target.sent).toContainEqual([DEVTOOLS_STATE_CHANNEL, { open: false }])
  })

  it('broadcasts when DevTools is closed externally', () => {
    const target = new FakeTarget()
    const controller = new DevToolsController(target)
    controller.init()
    controller.open()
    target.sent = []
    // Simulate the user clicking DevTools' own close control.
    target.opened = false
    target.emit('devtools-closed')
    expect(controller.getState()).toEqual({ open: false })
    expect(target.sent).toEqual([[DEVTOOLS_STATE_CHANNEL, { open: false }]])
  })

  it('opens DevTools and inspects the given element coordinates', () => {
    const target = new FakeTarget()
    const controller = new DevToolsController(target)
    controller.inspect(120.4, 88.6)
    expect(target.opened).toBe(true)
    expect(target.mode).toBe('right')
    expect(target.inspected).toEqual([[120, 89]])
  })

  it('rejects invalid inspect coordinates', () => {
    const controller = new DevToolsController(new FakeTarget())
    expect(() => controller.inspect(-1, 10)).toThrow()
    expect(() => controller.inspect(Number.NaN, 10)).toThrow()
  })

  it('auto opens only in dev mode and when not disabled', () => {
    const target = new FakeTarget()
    const controller = new DevToolsController(target)
    controller.maybeAutoOpen(true, {})
    expect(target.opened).toBe(false)
    controller.maybeAutoOpen(false, { MIA_OPEN_DEVTOOLS: '0' })
    expect(target.opened).toBe(false)
    controller.maybeAutoOpen(false, {})
    expect(target.opened).toBe(true)
    expect(target.mode).toBe('right')
  })

  it('computes auto-open policy', () => {
    expect(shouldAutoOpenDevTools(false, {})).toBe(true)
    expect(shouldAutoOpenDevTools(false, { MIA_OPEN_DEVTOOLS: '0' })).toBe(false)
    expect(shouldAutoOpenDevTools(true, {})).toBe(false)
  })

  it('does not reopen when already open', () => {
    const target = new FakeTarget()
    const openSpy = vi.spyOn(target, 'openDevTools')
    const controller = new DevToolsController(target)
    controller.open()
    controller.open()
    expect(openSpy).toHaveBeenCalledTimes(1)
  })
})

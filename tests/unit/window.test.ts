import { describe, expect, it, vi } from 'vitest'
import type { WindowBounds } from '../../src/shared/types'
import {
  createMainWindow,
  focusExistingWindow,
  installContextMenu,
  installDevToolsShortcuts,
  orderWorkAreas,
  persistableBounds
} from '../../src/main/window'

describe('focusExistingWindow', () => {
  it('restores, shows and focuses a minimized window', () => {
    const win = {
      isMinimized: vi.fn(() => true),
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn()
    }
    expect(focusExistingWindow(win)).toBe(true)
    expect(win.restore).toHaveBeenCalledTimes(1)
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.focus).toHaveBeenCalledTimes(1)
  })

  it('does not restore a window that is not minimized', () => {
    const win = { isMinimized: () => false, restore: vi.fn(), show: vi.fn(), focus: vi.fn() }
    expect(focusExistingWindow(win)).toBe(true)
    expect(win.restore).not.toHaveBeenCalled()
    expect(win.focus).toHaveBeenCalled()
  })

  it('returns false for a missing window or one that was destroyed', () => {
    const destroyed = {
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      isDestroyed: () => true
    }
    expect(focusExistingWindow(null)).toBe(false)
    expect(focusExistingWindow(undefined)).toBe(false)
    expect(focusExistingWindow(destroyed)).toBe(false)
    expect(destroyed.focus).not.toHaveBeenCalled()
  })
})

describe('persistableBounds', () => {
  it('snapshots normal bounds, clamping to the minimum window size', () => {
    const win = {
      getNormalBounds: () => ({ x: 100.4, y: 50.6, width: 1200.2, height: 800.9 }),
      isMaximized: () => false
    }
    expect(persistableBounds(win)).toEqual({ x: 100, y: 51, width: 1200, height: 801, maximized: false })

    const tiny = {
      getNormalBounds: () => ({ x: 0, y: 0, width: 600, height: 300 }),
      isMaximized: () => true
    }
    expect(persistableBounds(tiny)).toEqual({ x: 0, y: 0, width: 1024, height: 640, maximized: true })
  })
})

describe('createMainWindow', () => {
  function setup(savedBounds: WindowBounds | null) {
    const readyHandlers: Array<() => void> = []
    const webContents = {
      on: vi.fn(),
      once: vi.fn(),
      send: vi.fn(),
      reload: vi.fn(),
      isDevToolsOpened: vi.fn(() => false),
      openDevTools: vi.fn(),
      closeDevTools: vi.fn(),
      inspectElement: vi.fn()
    }
    const win = {
      webContents,
      on: vi.fn(),
      once: vi.fn((event: string, handler: () => void) => {
        if (event === 'ready-to-show') readyHandlers.push(handler)
      }),
      show: vi.fn(),
      maximize: vi.fn(),
      setFullScreen: vi.fn(),
      isFullScreen: vi.fn(() => false),
      isDestroyed: vi.fn(() => false),
      loadURL: vi.fn(() => Promise.resolve()),
      loadFile: vi.fn(() => Promise.resolve())
    }
    const BrowserWindow = vi.fn(function (_options: Record<string, unknown>) {
      return win
    })
    const workArea = { x: 0, y: 0, width: 1920, height: 1040 }
    const screen = {
      getPrimaryDisplay: () => ({ id: 1, workArea }),
      getAllDisplays: () => [{ id: 1, workArea }]
    }
    const Menu = { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) }
    const onBoundsChanged = vi.fn()
    const handle = createMainWindow(
      { BrowserWindow: BrowserWindow as never, screen: screen as never, Menu: Menu as never },
      {
        preloadPath: '/tmp/preload.js',
        rendererUrl: null,
        rendererIndexPath: '/tmp/index.html',
        savedBounds,
        isPackaged: true,
        env: {},
        onBoundsChanged
      }
    )
    return { BrowserWindow, win, readyHandlers, handle, onBoundsChanged }
  }

  it('creates the main window maximized by default when ready (not fullscreen)', () => {
    const { BrowserWindow, win, readyHandlers, handle } = setup(null)
    expect(BrowserWindow).toHaveBeenCalledWith(
      expect.objectContaining({ show: false, minWidth: 1024, minHeight: 640 })
    )
    const options = BrowserWindow.mock.calls[0]?.[0]
    expect(options?.fullscreen).not.toBe(true)
    if (process.platform === 'darwin') {
      expect(options).toMatchObject({
        titleBarStyle: 'hiddenInset',
        trafficLightPosition: { x: 14, y: 12 }
      })
    } else {
      expect(options?.titleBarStyle).toBeUndefined()
    }
    expect(handle.win).toBe(win)
    expect(readyHandlers).toHaveLength(1)
    readyHandlers[0]()
    expect(win.maximize).toHaveBeenCalledTimes(1)
    expect(win.setFullScreen).not.toHaveBeenCalled()
    expect(win.show).toHaveBeenCalledTimes(1)
  })

  it('still maximizes when saved bounds are non-maximized, while keeping saved bounds', () => {
    const saved: WindowBounds = { x: 120, y: 80, width: 1280, height: 800, maximized: false }
    const { BrowserWindow, win, readyHandlers } = setup(saved)
    expect(BrowserWindow).toHaveBeenCalledWith(
      expect.objectContaining({ x: 120, y: 80, width: 1280, height: 800 })
    )
    readyHandlers[0]()
    expect(win.maximize).toHaveBeenCalledTimes(1)
    expect(win.setFullScreen).not.toHaveBeenCalled()
    expect(win.show).toHaveBeenCalledTimes(1)
  })

  it('maximizes once without entering fullscreen when saved bounds were maximized', () => {
    const saved: WindowBounds = { x: 120, y: 80, width: 1280, height: 800, maximized: true }
    const { win, readyHandlers } = setup(saved)
    readyHandlers[0]()
    expect(win.maximize).toHaveBeenCalledTimes(1)
    expect(win.setFullScreen).not.toHaveBeenCalled()
  })
})

describe('orderWorkAreas', () => {
  it('places the primary display work area first and keeps the others', () => {
    const primary = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
    const secondary = { id: 2, workArea: { x: 1920, y: 0, width: 1280, height: 1024 } }
    expect(orderWorkAreas(1, [secondary, primary])).toEqual([primary.workArea, secondary.workArea])
    expect(orderWorkAreas(99, [secondary])).toEqual([secondary.workArea])
    expect(orderWorkAreas(1, [])).toEqual([])
  })
})

describe('installDevToolsShortcuts', () => {
  function setup() {
    const listeners: Record<string, Array<(...args: unknown[]) => void>> = {}
    const win = {
      webContents: {
        on: (event: string, listener: (...args: unknown[]) => void) => {
          ;(listeners[event] ??= []).push(listener)
        }
      }
    }
    const devtools = { toggle: vi.fn() }
    installDevToolsShortcuts(win as never, devtools as never)
    const press = (input: Record<string, unknown>) => {
      const preventDefault = vi.fn()
      for (const fn of listeners['before-input-event'] ?? []) fn({ preventDefault }, input)
      return preventDefault
    }
    return { devtools, press }
  }

  it('toggles DevTools on F12 and Ctrl+Shift+I and prevents the default action', () => {
    const { devtools, press } = setup()
    expect(press({ type: 'keyDown', key: 'F12' })).toHaveBeenCalledTimes(1)
    expect(devtools.toggle).toHaveBeenCalledTimes(1)
    expect(press({ type: 'keyDown', key: 'I', control: true, shift: true })).toHaveBeenCalledTimes(1)
    expect(devtools.toggle).toHaveBeenCalledTimes(2)
  })

  it('ignores key releases, auto-repeat and unrelated shortcuts', () => {
    const { devtools, press } = setup()
    press({ type: 'keyUp', key: 'F12' })
    press({ type: 'keyDown', key: 'F12', isAutoRepeat: true })
    const prevent = press({ type: 'keyDown', key: 'r', control: true })
    expect(prevent).not.toHaveBeenCalled()
    expect(devtools.toggle).not.toHaveBeenCalled()
  })
})

describe('installContextMenu', () => {
  it('pops up a menu with Inspect Element and Reload wired to the controller and window', () => {
    const listeners: Record<string, Array<(...args: unknown[]) => void>> = {}
    const win = {
      webContents: {
        on: (event: string, listener: (...args: unknown[]) => void) => {
          ;(listeners[event] ??= []).push(listener)
        },
        reload: vi.fn()
      }
    }
    const popup = vi.fn()
    let capturedTemplate: Array<{ label?: string; click?: () => void }> = []
    const Menu = {
      buildFromTemplate: (template: unknown) => {
        capturedTemplate = template as Array<{ label?: string; click?: () => void }>
        return { popup }
      }
    }
    const devtools = { inspect: vi.fn() }
    installContextMenu(win as never, Menu as never, devtools as never)
    for (const fn of listeners['context-menu'] ?? []) {
      fn({}, { x: 15, y: 25, isEditable: false, selectionText: '', editFlags: {} })
    }
    expect(popup).toHaveBeenCalledWith({ window: win })
    capturedTemplate.find((i) => i.label === 'Inspect Element')?.click?.()
    expect(devtools.inspect).toHaveBeenCalledWith(15, 25)
    capturedTemplate.find((i) => i.label === 'Reload')?.click?.()
    expect(win.webContents.reload).toHaveBeenCalledTimes(1)
  })
})

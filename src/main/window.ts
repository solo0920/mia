import type { BrowserWindow, MenuItemConstructorOptions } from 'electron'
import { buildContextMenuTemplate, type ContextMenuItem } from './context-menu'
import { DevToolsController, type DevToolsTarget } from './devtools'
import { computeVisibleBounds, type Rect } from './window-bounds'
import type { WindowBounds } from '../shared/types'
import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH } from '../shared/layout'

export interface FocusableWindow {
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
  isDestroyed?(): boolean
}

/** Restore (if minimized), show and focus an existing window. */
export function focusExistingWindow(win: FocusableWindow | null | undefined): boolean {
  if (!win) return false
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return false
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  return true
}

export interface PersistableWindow {
  getNormalBounds(): { x: number; y: number; width: number; height: number }
  isMaximized(): boolean
}

/** Snapshot the window's restorable bounds and maximized state. */
export function persistableBounds(win: PersistableWindow): WindowBounds {
  const bounds = win.getNormalBounds()
  return {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.max(MIN_WINDOW_WIDTH, Math.round(bounds.width)),
    height: Math.max(MIN_WINDOW_HEIGHT, Math.round(bounds.height)),
    maximized: win.isMaximized()
  }
}

/** Order display work areas with the primary display first. */
export function orderWorkAreas(
  primaryId: number,
  displays: Array<{ id: number; workArea: Rect }>
): Rect[] {
  const primary = displays.find((d) => d.id === primaryId) ?? displays[0]
  if (!primary) return []
  return [primary.workArea, ...displays.filter((d) => d.id !== primary.id).map((d) => d.workArea)]
}

export interface MainWindowElectron {
  BrowserWindow: typeof import('electron').BrowserWindow
  screen: typeof import('electron').screen
  Menu: typeof import('electron').Menu
}

export interface CreateMainWindowOptions {
  preloadPath: string
  rendererUrl: string | null
  rendererIndexPath: string
  savedBounds: WindowBounds | null
  isPackaged: boolean
  env: NodeJS.ProcessEnv
  onBoundsChanged: (bounds: WindowBounds) => void
}

export interface MainWindowHandle {
  win: BrowserWindow
  devtools: DevToolsController
}

export function installContextMenu(
  win: BrowserWindow,
  Menu: typeof import('electron').Menu,
  devtools: DevToolsController
): void {
  win.webContents.on('context-menu', (_event, params) => {
    const template = buildContextMenuTemplate(
      {
        x: params.x,
        y: params.y,
        isEditable: params.isEditable,
        selectionText: params.selectionText,
        editFlags: params.editFlags
      },
      {
        inspect: (x, y) => devtools.inspect(x, y),
        reload: () => win.webContents.reload()
      }
    )
    const menu = Menu.buildFromTemplate(template as unknown as MenuItemConstructorOptions[])
    menu.popup({ window: win })
  })
}

export function installDevToolsShortcuts(win: BrowserWindow, devtools: DevToolsController): void {
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return
    const key = input.key.toLowerCase()
    const isMac = process.platform === 'darwin'
    const toggle =
      input.key === 'F12' ||
      (input.control && input.shift && key === 'i') ||
      (isMac && input.meta && input.alt && key === 'i')
    if (toggle) {
      event.preventDefault()
      devtools.toggle()
    }
  })
}

/**
 * Create the single main application window with remembered bounds clamped to
 * the visible displays, a secure preload-only renderer bridge, DevTools
 * controller, native context menu and DevTools keyboard shortcuts.
 */
export function createMainWindow(
  electron: MainWindowElectron,
  options: CreateMainWindowOptions
): MainWindowHandle {
  const { BrowserWindow, screen, Menu } = electron
  const primary = screen.getPrimaryDisplay()
  const displays = screen.getAllDisplays()
  const areas = orderWorkAreas(primary.id, displays)
  const bounds = computeVisibleBounds(options.savedBounds, areas)

  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false,
    title: 'MIA — Medical Imaging & Analytics Workstation',
    backgroundColor: '#0f141a',
    autoHideMenuBar: false,
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 12 } }
      : {}),
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
      spellcheck: false
    }
  })

  const devtools = new DevToolsController(win.webContents as unknown as DevToolsTarget)
  devtools.init()

  win.once('ready-to-show', () => {
    win.maximize()
    win.show()
  })

  const saveBounds = (): void => {
    if (win.isDestroyed()) return
    try {
      options.onBoundsChanged(persistableBounds(win))
    } catch {
      /* ignore bounds persistence errors during shutdown */
    }
  }
  win.on('close', saveBounds)

  installContextMenu(win, Menu, devtools)
  installDevToolsShortcuts(win, devtools)

  win.webContents.once('did-finish-load', () => {
    devtools.maybeAutoOpen(options.isPackaged, options.env)
  })

  if (options.rendererUrl) {
    void win.loadURL(options.rendererUrl).catch(() => {
      /* load errors surface in the window; DevTools can inspect them */
    })
  } else {
    void win.loadFile(options.rendererIndexPath).catch(() => {
      /* ignore */
    })
  }

  return { win, devtools }
}

// Re-exported helpers used by menu tests / context menu typing.
export type { ContextMenuItem }
export { buildContextMenuTemplate }

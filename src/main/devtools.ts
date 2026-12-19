import type { DevToolsState } from '../shared/types'

export const DEVTOOLS_STATE_CHANNEL = 'devtools:state-changed'

export interface DevToolsTarget {
  openDevTools(options: { mode: 'right' }): void
  closeDevTools(): void
  isDevToolsOpened(): boolean
  inspectElement(x: number, y: number): void
  send(channel: string, ...args: unknown[]): void
  on(event: 'devtools-opened' | 'devtools-closed', listener: () => void): void
}

export function shouldAutoOpenDevTools(isPackaged: boolean, env: Record<string, string | undefined>): boolean {
  if (isPackaged) return false
  return env['MIA_OPEN_DEVTOOLS'] !== '0'
}

/**
 * Controls Chrome DevTools for a single window and broadcasts state changes to
 * the renderer so the toolbar button stays in sync.
 */
export class DevToolsController {
  constructor(private readonly target: DevToolsTarget) {}

  /** Subscribe to webContents DevTools events. Call once after window creation. */
  init(): void {
    this.target.on('devtools-opened', () => this.broadcast())
    this.target.on('devtools-closed', () => this.broadcast())
  }

  private broadcast(): void {
    this.target.send(DEVTOOLS_STATE_CHANNEL, this.getState())
  }

  getState(): DevToolsState {
    return { open: this.target.isDevToolsOpened() }
  }

  open(): DevToolsState {
    if (!this.target.isDevToolsOpened()) this.target.openDevTools({ mode: 'right' })
    return this.getState()
  }

  close(): DevToolsState {
    if (this.target.isDevToolsOpened()) this.target.closeDevTools()
    return this.getState()
  }

  toggle(): DevToolsState {
    return this.target.isDevToolsOpened() ? this.close() : this.open()
  }

  inspect(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
      throw new Error('Inspect 座標必須是非負數字')
    }
    if (!this.target.isDevToolsOpened()) this.target.openDevTools({ mode: 'right' })
    this.target.inspectElement(Math.round(x), Math.round(y))
  }

  /** Open DevTools after the first load only when running in dev mode. */
  maybeAutoOpen(isPackaged: boolean, env: Record<string, string | undefined>): void {
    if (shouldAutoOpenDevTools(isPackaged, env)) this.open()
  }
}

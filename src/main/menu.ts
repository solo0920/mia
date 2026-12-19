import type { MenuItemConstructorOptions } from 'electron'
import { buildMenuTemplate, type MenuItemTemplate, type MenuContext } from './menu-template'

export interface AppMenuElectron {
  Menu: {
    buildFromTemplate(template: MenuItemConstructorOptions[]): unknown
    setApplicationMenu(menu: unknown): void
  }
}

/** Build and install the Traditional Chinese application menu. */
export function installAppMenu(electron: AppMenuElectron, ctx: MenuContext): void {
  const template = buildMenuTemplate(ctx) as unknown as MenuItemConstructorOptions[]
  const menu = electron.Menu.buildFromTemplate(template)
  electron.Menu.setApplicationMenu(menu)
}

export type { MenuItemTemplate }

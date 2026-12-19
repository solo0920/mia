import { describe, expect, it, vi } from 'vitest'
import { installAppMenu } from '../../src/main/menu'
import type { MenuItemTemplate } from '../../src/main/menu-template'

function captureMenu() {
  let captured: MenuItemTemplate[] = []
  let builtMenu: unknown = null
  const setApplicationMenu = vi.fn()
  const electron = {
    Menu: {
      buildFromTemplate: vi.fn((template: unknown) => {
        captured = template as MenuItemTemplate[]
        builtMenu = { template }
        return builtMenu
      }),
      setApplicationMenu
    }
  }
  return { electron, setApplicationMenu, getTemplate: () => captured, getBuilt: () => builtMenu }
}

describe('installAppMenu', () => {
  it('builds the platform menu and wires reload, devtools and menu actions', () => {
    const { electron, setApplicationMenu, getTemplate, getBuilt } = captureMenu()
    const ctx = {
      isMac: false,
      appName: 'MIA Workstation',
      reload: vi.fn(),
      toggleDevTools: vi.fn(),
      checkForUpdates: vi.fn(),
      send: vi.fn()
    }
    installAppMenu(electron, ctx)
    expect(electron.Menu.buildFromTemplate).toHaveBeenCalledTimes(1)
    expect(setApplicationMenu).toHaveBeenCalledWith(getBuilt())
    const template = getTemplate()
    expect(template.map((i) => i.label)).toEqual(['檔案', '檢視', '視窗', '說明'])

    const file = template.find((i) => i.label === '檔案')?.submenu ?? []
    file.find((i) => i.label === '開啟 DICOM 檔案…')?.click?.()
    expect(ctx.send).toHaveBeenCalledWith({ type: 'open-dicom-files' })
    file.find((i) => i.label === '開啟 DICOM 資料夾…')?.click?.()
    expect(ctx.send).toHaveBeenCalledWith({ type: 'open-dicom-folder' })
    file.find((i) => i.label === '開啟 EEG 檔案…')?.click?.()
    expect(ctx.send).toHaveBeenCalledWith({ type: 'open-eeg-file' })

    const view = template.find((i) => i.label === '檢視')?.submenu ?? []
    view.find((i) => i.label === '重新載入')?.click?.()
    expect(ctx.reload).toHaveBeenCalledTimes(1)
    view.find((i) => i.label === '切換開發者工具')?.click?.()
    expect(ctx.toggleDevTools).toHaveBeenCalledTimes(1)
    view.find((i) => i.label === '切換右側面板')?.click?.()
    expect(ctx.send).toHaveBeenCalledWith({ type: 'toggle-side-pane' })

    const help = template.find((i) => i.label === '說明')?.submenu ?? []
    help.find((i) => i.label === '檢查更新…')?.click?.()
    expect(ctx.checkForUpdates).toHaveBeenCalledTimes(1)
    help.find((i) => i.label === '關於 MIA Workstation')?.click?.()
    expect(ctx.send).toHaveBeenCalledWith({ type: 'navigate', payload: 'settings' })
  })

  it('prepends the macOS application menu', () => {
    const { electron, getTemplate } = captureMenu()
    installAppMenu(electron, {
      isMac: true,
      appName: 'MIA Workstation',
      reload: vi.fn(),
      toggleDevTools: vi.fn(),
      checkForUpdates: vi.fn(),
      send: vi.fn()
    })
    expect(getTemplate().map((i) => i.label)).toEqual(['MIA Workstation', '檔案', '檢視', '視窗', '說明'])
  })
})

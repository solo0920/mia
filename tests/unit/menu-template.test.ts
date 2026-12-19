import { describe, expect, it, vi } from 'vitest'
import { buildMenuTemplate, type MenuItemTemplate } from '../../src/main/menu-template'

function makeCtx(isMac: boolean) {
  return {
    isMac,
    appName: 'MIA Workstation',
    reload: vi.fn(),
    toggleDevTools: vi.fn(),
    checkForUpdates: vi.fn(),
    send: vi.fn()
  }
}

function labels(items: MenuItemTemplate[] | undefined): string[] {
  return (items ?? []).map((i) => i.label ?? `<${i.role ?? i.type}>`)
}

describe('buildMenuTemplate', () => {
  it('builds the Windows/Linux menu with file, view, window and help sections', () => {
    const template = buildMenuTemplate(makeCtx(false))
    expect(labels(template)).toEqual(['檔案', '檢視', '視窗', '說明'])
    const file = template[0].submenu ?? []
    expect(labels(file)).toContain('開啟 DICOM 檔案…')
    expect(labels(file)).toContain('開啟 DICOM 資料夾…')
    expect(labels(file)).toContain('開啟 EEG 檔案…')
    expect(file.some((i) => i.role === 'quit')).toBe(true)
  })

  it('adds the macOS application menu first and opens the About modal', () => {
    const ctx = makeCtx(true)
    const template = buildMenuTemplate(ctx)
    expect(template[0].label).toBe('MIA Workstation')
    const appMenu = template[0].submenu ?? []
    const aboutItem = appMenu.find((i) => i.label === '關於 MIA Workstation')
    expect(aboutItem?.role).toBeUndefined()
    aboutItem?.click?.()
    expect(ctx.send).toHaveBeenCalledWith({ type: 'show-about' })
    expect(appMenu.some((i) => i.role === 'quit')).toBe(true)
    expect(labels(template)).toEqual(['MIA Workstation', '檔案', '檢視', '視窗', '說明'])
  })

  it('sends file actions and side pane toggles to the renderer', () => {
    const ctx = makeCtx(false)
    const template = buildMenuTemplate(ctx)
    const file = template[0].submenu ?? []
    file.find((i) => i.label === '開啟 DICOM 檔案…')?.click?.()
    file.find((i) => i.label === '開啟 DICOM 資料夾…')?.click?.()
    file.find((i) => i.label === '開啟 EEG 檔案…')?.click?.()
    const view = template[1].submenu ?? []
    view.find((i) => i.label === '切換右側面板')?.click?.()
    const help = template[template.length - 1].submenu ?? []
    expect(labels(help)).toContain('檢查更新…')
    help.find((i) => i.label === '檢查更新…')?.click?.()
    expect(ctx.checkForUpdates).toHaveBeenCalledOnce()
    help.find((i) => i.label === `關於 ${ctx.appName}`)?.click?.()

    expect(ctx.send).toHaveBeenCalledWith({ type: 'open-dicom-files' })
    expect(ctx.send).toHaveBeenCalledWith({ type: 'open-dicom-folder' })
    expect(ctx.send).toHaveBeenCalledWith({ type: 'open-eeg-file' })
    expect(ctx.send).toHaveBeenCalledWith({ type: 'toggle-side-pane' })
    expect(ctx.send).toHaveBeenCalledWith({ type: 'show-about' })
  })

  it('uses platform specific DevTools accelerators and wires reload', () => {
    const winCtx = makeCtx(false)
    const winView = buildMenuTemplate(winCtx)[1].submenu ?? []
    const winToggle = winView.find((i) => i.label === '切換開發者工具')
    expect(winToggle?.accelerator).toBe('F12')
    winToggle?.click?.()
    expect(winCtx.toggleDevTools).toHaveBeenCalledOnce()
    winView.find((i) => i.label === '重新載入')?.click?.()
    expect(winCtx.reload).toHaveBeenCalledOnce()

    const macCtx = makeCtx(true)
    const macView = buildMenuTemplate(macCtx)[2].submenu ?? []
    expect(macView.find((i) => i.label === '切換開發者工具')?.accelerator).toBe('Command+Option+I')
    expect(winView.find((i) => i.label === '切換右側面板')?.accelerator).toBe('CommandOrControl+B')
  })
})

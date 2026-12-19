import type { MenuAction } from '../shared/types'

export interface MenuItemTemplate {
  label?: string
  role?: string
  type?: 'separator'
  accelerator?: string
  click?: () => void
  submenu?: MenuItemTemplate[]
}

export interface MenuContext {
  isMac: boolean
  appName: string
  reload: () => void
  toggleDevTools: () => void
  checkForUpdates: () => void
  send: (action: MenuAction) => void
}

export function buildMenuTemplate(ctx: MenuContext): MenuItemTemplate[] {
  const template: MenuItemTemplate[] = []

  if (ctx.isMac) {
    template.push({
      label: ctx.appName,
      submenu: [
        {
          label: `關於 ${ctx.appName}`,
          click: () => ctx.send({ type: 'show-about' })
        },
        { type: 'separator' },
        { role: 'hide', label: `隱藏 ${ctx.appName}` },
        { role: 'hideOthers', label: '隱藏其他' },
        { role: 'unhide', label: '顯示全部' },
        { type: 'separator' },
        { role: 'quit', label: `結束 ${ctx.appName}` }
      ]
    })
  }

  template.push({
    label: '檔案',
    submenu: [
      {
        label: '開啟 DICOM 檔案…',
        accelerator: 'CommandOrControl+O',
        click: () => ctx.send({ type: 'open-dicom-files' })
      },
      {
        label: '開啟 DICOM 資料夾…',
        accelerator: 'CommandOrControl+Shift+O',
        click: () => ctx.send({ type: 'open-dicom-folder' })
      },
      {
        label: '開啟 EEG 檔案…',
        accelerator: 'CommandOrControl+E',
        click: () => ctx.send({ type: 'open-eeg-file' })
      },
      { type: 'separator' },
      ctx.isMac
        ? { role: 'close', label: '關閉視窗' }
        : { role: 'quit', label: '結束' }
    ]
  })

  template.push({
    label: '檢視',
    submenu: [
      { label: '重新載入', accelerator: 'CommandOrControl+R', click: () => ctx.reload() },
      {
        label: '切換開發者工具',
        accelerator: ctx.isMac ? 'Command+Option+I' : 'F12',
        click: () => ctx.toggleDevTools()
      },
      {
        label: '切換右側面板',
        accelerator: 'CommandOrControl+B',
        click: () => ctx.send({ type: 'toggle-side-pane' })
      },
      { type: 'separator' },
      { role: 'zoomIn', label: '放大' },
      { role: 'zoomOut', label: '縮小' },
      { role: 'resetZoom', label: '重設縮放' },
      { type: 'separator' },
      { role: 'togglefullscreen', label: '切換全螢幕' }
    ]
  })

  template.push({
    label: '視窗',
    submenu: ctx.isMac
      ? [
          { role: 'minimize', label: '最小化' },
          { role: 'zoom', label: '縮放' },
          { type: 'separator' },
          { role: 'front', label: '全部置於最前' }
        ]
      : [
          { role: 'minimize', label: '最小化' },
          { role: 'close', label: '關閉' }
        ]
  })

  template.push({
    label: '說明',
    submenu: [
      {
        label: '檢查更新…',
        click: () => ctx.checkForUpdates()
      },
      { type: 'separator' },
      {
        label: `關於 ${ctx.appName}`,
        click: () => ctx.send({ type: 'show-about' })
      }
    ]
  })

  return template
}

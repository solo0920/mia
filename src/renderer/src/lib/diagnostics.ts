import type { AppInfo, SettingsSnapshot } from '../../../shared/types'

export function resolveAboutInfo(appInfo: AppInfo | null, snapshot: SettingsSnapshot | null): AppInfo {
  return (
    appInfo ?? {
      name: 'MIA Workstation',
      version: snapshot?.appVersion ?? '0.1.0',
      electron: '—',
      chrome: '—',
      node: '—',
      platform: '—',
      arch: '—',
      userDataPath: snapshot?.userDataPath ?? '—',
      isPackaged: snapshot?.isPackaged ?? false
    }
  )
}

export function diagnosticText(info: AppInfo): string {
  return [
    `${info.name} ${info.version}`,
    `Electron ${info.electron}`,
    `Chromium ${info.chrome}`,
    `Node.js ${info.node}`,
    `Platform ${info.platform} (${info.arch})`,
    `User Data ${info.userDataPath}`
  ].join('\n')
}

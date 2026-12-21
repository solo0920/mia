import { useAppStore } from '../store/app-store'
import { ENGINE_STATE_LABELS, useEngineStore } from '../store/engine-store'
import { NAV_MODULES } from './NavRail'

export function StatusBar(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const appInfo = useAppStore((s) => s.appInfo)
  const snapshot = useAppStore((s) => s.snapshot)
  const engineStatus = useEngineStore((s) => s.status)
  const moduleLabel = NAV_MODULES.find((m) => m.id === activeModule)?.label ?? activeModule
  const version = appInfo?.version ?? snapshot?.appVersion ?? ''

  return (
    <footer className="status-bar" aria-label="狀態列">
      <span>模組：{moduleLabel}</span>
      <span>EEG 引擎：{ENGINE_STATE_LABELS[engineStatus.state]}</span>
      <span className="status-spacer" />
      {version ? <span>MIA v{version}</span> : null}
    </footer>
  )
}

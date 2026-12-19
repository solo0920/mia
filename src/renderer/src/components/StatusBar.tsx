import { useEffect, useState } from 'react'
import { getMia } from '../lib/mia'
import { useAppStore } from '../store/app-store'
import { ENGINE_STATE_LABELS, useEngineStore } from '../store/engine-store'
import { useLayoutStore } from '../store/layout-store'
import { NAV_MODULES } from './NavRail'

export function StatusBar(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const appInfo = useAppStore((s) => s.appInfo)
  const snapshot = useAppStore((s) => s.snapshot)
  const pushToast = useAppStore((s) => s.pushToast)
  const engineStatus = useEngineStore((s) => s.status)
  const collapsed = useLayoutStore((s) => s.sidePaneCollapsed)
  const toggleSidePane = useLayoutStore((s) => s.toggleSidePane)
  const [devToolsOpen, setDevToolsOpen] = useState(false)
  const moduleLabel = NAV_MODULES.find((m) => m.id === activeModule)?.label ?? activeModule
  const version = appInfo?.version ?? snapshot?.appVersion ?? ''

  useEffect(() => {
    const mia = getMia()
    if (!mia) return
    let active = true
    void mia.devtools.getState().then((res) => {
      if (active && res.ok) setDevToolsOpen(res.data.open)
    })
    const unsubscribe = mia.devtools.onStateChanged((state) => {
      if (active) setDevToolsOpen(state.open)
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  const toggleInspect = async (): Promise<void> => {
    const mia = getMia()
    if (!mia) return
    const res = await mia.devtools.toggle()
    if (res.ok) setDevToolsOpen(res.data.open)
    else pushToast('error', res.error.message)
  }

  return (
    <footer className="status-bar" aria-label="狀態列">
      <span>模組：{moduleLabel}</span>
      <span>EEG 引擎：{ENGINE_STATE_LABELS[engineStatus.state]}</span>
      <span className="status-spacer" />
      <div className="status-bar-toolbar" role="toolbar" aria-label="工作台工具列">
        <button
          type="button"
          className={`btn btn-small inspect-btn${devToolsOpen ? ' active' : ''}`}
          aria-label="Inspect"
          aria-pressed={devToolsOpen}
          title="切換開發者工具（F12 / Ctrl+Shift+I）"
          onClick={() => {
            void toggleInspect()
          }}
        >
          Inspect
        </button>
        <button
          type="button"
          className="btn btn-small"
          aria-expanded={!collapsed}
          aria-label="切換右側面板"
          title="切換右側面板（Ctrl/Cmd+B）"
          onClick={toggleSidePane}
        >
          右側面板
        </button>
      </div>
      {version ? <span>MIA v{version}</span> : null}
    </footer>
  )
}

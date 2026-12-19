import { useEffect, useState } from 'react'
import { fitLayoutToWindow, ASIDE_MAX, ASIDE_MIN, DEFAULT_LAYOUT, SIDE_PANE_MAX, SIDE_PANE_MIN } from '../../shared/layout'
import type { MenuAction } from '../../shared/types'
import { getMia } from './lib/mia'
import { AboutDialog } from './components/AboutDialog'
import { MetadataPanel } from './components/MetadataPanel'
import { NavRail } from './components/NavRail'
import { Resizer } from './components/Resizer'
import { StatusBar } from './components/StatusBar'
import { Toasts } from './components/Toasts'
import { UpdateDialog } from './components/UpdateDialog'
import { DicomAside } from './modules/DicomAside'
import { DicomModule } from './modules/DicomModule'
import { EegAside } from './modules/EegAside'
import { EegModule } from './modules/EegModule'
import { EegSidePane } from './modules/EegSidePane'
import { HomeAside, HomeModule } from './modules/HomeModule'
import { PacsAside } from './modules/PacsAside'
import { PacsModule } from './modules/PacsModule'
import { PacsSidePane } from './modules/PacsSidePane'
import { SettingsAside } from './modules/SettingsAside'
import { SettingsModule } from './modules/SettingsModule'
import { SettingsSidePane } from './modules/SettingsSidePane'
import { useAppStore } from './store/app-store'
import { useBackendFormStore } from './store/backend-form-store'
import { useDicomStore } from './store/dicom-store'
import { useEegStore } from './store/eeg-store'
import { useEngineStore } from './store/engine-store'
import { useLayoutStore } from './store/layout-store'
import { usePacsStore } from './store/pacs-store'
import { useSettingsFormStore } from './store/settings-form-store'
import { initUpdateStore } from './store/update-store'

function applyMenuAction(action: MenuAction): void {
  const app = useAppStore.getState()
  switch (action.type) {
    case 'navigate': {
      const payload = action.payload
      if (
        payload === 'home' ||
        payload === 'dicom' ||
        payload === 'pacs' ||
        payload === 'eeg' ||
        payload === 'settings'
      ) {
        app.setActiveModule(payload)
      }
      break
    }
    case 'open-dicom-files':
      app.setActiveModule('dicom')
      void useDicomStore.getState().importViaDialog('files')
      break
    case 'open-dicom-folder':
      app.setActiveModule('dicom')
      void useDicomStore.getState().importViaDialog('folder')
      break
    case 'open-eeg-file':
      app.setActiveModule('eeg')
      void useEegStore.getState().openViaDialog()
      break
    case 'toggle-side-pane':
      useLayoutStore.getState().toggleSidePane()
      break
    case 'show-about':
      app.setAboutOpen(true)
      break
  }
}

function currentViewportWidth(): number {
  if (typeof window === 'undefined') return 1440
  return Math.max(320, window.innerWidth || 1440)
}

function ModuleAsideContent({ moduleId }: { moduleId: string }): React.JSX.Element {
  switch (moduleId) {
    case 'dicom':
      return <DicomAside />
    case 'pacs':
      return <PacsAside />
    case 'eeg':
      return <EegAside />
    case 'settings':
      return <SettingsAside />
    default:
      return <HomeAside />
  }
}

function SidePaneContent(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const instances = useDicomStore((s) => s.instances)
  const selectedInstanceId = useDicomStore((s) => s.selectedInstanceId)
  const meta = instances.find((i) => i.instanceId === selectedInstanceId) ?? null
  switch (activeModule) {
    case 'dicom':
      return <MetadataPanel meta={meta} />
    case 'pacs':
      return <PacsSidePane />
    case 'eeg':
      return <EegSidePane />
    case 'settings':
      return <SettingsSidePane />
    default:
      return (
        <div className="side-empty">
          <p>首頁資訊。</p>
          <p className="muted small">切換至 DICOM、PACS、EEG 或設定模組時，這裡會顯示相關的中繼資料、連線狀態或設定摘要。</p>
        </div>
      )
  }
}

export function App(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const asideWidth = useLayoutStore((s) => s.asideWidth)
  const sidePaneWidth = useLayoutStore((s) => s.sidePaneWidth)
  const sidePaneCollapsed = useLayoutStore((s) => s.sidePaneCollapsed)
  const setAsideWidth = useLayoutStore((s) => s.setAsideWidth)
  const setSidePaneWidth = useLayoutStore((s) => s.setSidePaneWidth)
  const toggleSidePane = useLayoutStore((s) => s.toggleSidePane)
  const resetAsideWidth = useLayoutStore((s) => s.resetAsideWidth)
  const resetSidePaneWidth = useLayoutStore((s) => s.resetSidePaneWidth)
  const [windowWidth, setWindowWidth] = useState(currentViewportWidth)

  // Hydrate settings, app info, engine status and PACS profiles from the bridge.
  useEffect(() => {
    const mia = getMia()
    if (!mia) return
    let active = true
    const unsubscribers: Array<() => void> = []

    void (async () => {
      try {
        const [snapshotRes, infoRes, statusRes] = await Promise.all([
          mia.settings.get(),
          mia.app.getInfo(),
          mia.eeg.getStatus()
        ])
        if (!active) return
        if (snapshotRes.ok) {
          useAppStore.getState().hydrate(snapshotRes.data, infoRes.ok ? infoRes.data : null)
          useLayoutStore.getState().applyLayout(snapshotRes.data.settings.layout)
          useSettingsFormStore.getState().loadFromSnapshot(snapshotRes.data)
          useBackendFormStore.getState().loadFromConfig(snapshotRes.data.backend)
        } else if (infoRes.ok) {
          useAppStore.getState().setAppInfo(infoRes.data)
        }
        if (statusRes.ok) useEngineStore.getState().setStatus(statusRes.data)
        void usePacsStore.getState().init()
      } catch {
        /* bridge unavailable: app stays usable with defaults */
      }
    })()

    unsubscribers.push(mia.app.onMenuAction((action) => applyMenuAction(action)))
    unsubscribers.push(
      mia.eeg.onStatusChanged((status) => {
        useEngineStore.getState().setStatus(status)
      })
    )
    unsubscribers.push(
      mia.pacs.onTransferProgress((progress) => {
        usePacsStore.getState().applyProgress(progress)
      })
    )
    unsubscribers.push(initUpdateStore())
    return () => {
      active = false
      for (const off of unsubscribers) off()
    }
  }, [])

  useEffect(() => {
    const onResize = (): void => setWindowWidth(currentViewportWidth())
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'b') {
        e.preventDefault()
        toggleSidePane()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [toggleSidePane])

  const layout = { asideWidth, sidePaneWidth, sidePaneCollapsed }
  const fitted = fitLayoutToWindow(layout, windowWidth)

  return (
    <div className="app-shell">
      <div className="workbench">
        <NavRail />
        <aside
          className="module-aside"
          aria-label="模組面板"
          style={{ width: `${fitted.asideWidth}px` }}
        >
          <ModuleAsideContent moduleId={activeModule} />
        </aside>
        <Resizer
          label="調整模組面板寬度"
          value={asideWidth}
          min={ASIDE_MIN}
          max={ASIDE_MAX}
          onChange={setAsideWidth}
          onReset={resetAsideWidth}
        />
        <main className="main-workspace" id="main">
          <section className="module-host" data-module="home" hidden={activeModule !== 'home'}>
            <HomeModule />
          </section>
          <section className="module-host" data-module="dicom" hidden={activeModule !== 'dicom'}>
            <DicomModule />
          </section>
          <section className="module-host" data-module="pacs" hidden={activeModule !== 'pacs'}>
            <PacsModule />
          </section>
          <section className="module-host" data-module="eeg" hidden={activeModule !== 'eeg'}>
            <EegModule />
          </section>
          <section className="module-host" data-module="settings" hidden={activeModule !== 'settings'}>
            <SettingsModule />
          </section>
        </main>
        {!sidePaneCollapsed ? (
          <Resizer
            label="調整右側面板寬度"
            value={sidePaneWidth}
            min={SIDE_PANE_MIN}
            max={SIDE_PANE_MAX}
            onChange={setSidePaneWidth}
            onReset={resetSidePaneWidth}
            invertDrag
          />
        ) : null}
        <aside
          className="side-pane"
          aria-label="右側資訊面板"
          hidden={sidePaneCollapsed}
          style={{ width: sidePaneCollapsed ? undefined : `${fitted.sidePaneWidth}px` }}
        >
          <h2 className="side-pane-title">資訊面板</h2>
          <div className="side-pane-scroll">
            <SidePaneContent />
          </div>
        </aside>
      </div>
      <StatusBar />
      <Toasts />
      <UpdateDialog />
      <AboutDialog />
    </div>
  )
}

export { DEFAULT_LAYOUT }

import { useEffect, useState } from 'react'
import { fitLayoutToWindow, ASIDE_MAX, ASIDE_MIN, DEFAULT_LAYOUT, SIDE_PANE_MAX, SIDE_PANE_MIN } from '../../shared/layout'
import type { MenuAction } from '../../shared/types'
import { getMia } from './lib/mia'
import { AboutDialog } from './components/AboutDialog'
import { AccountDialog } from './components/AccountDialog'
import { GlobalSearch } from './components/GlobalSearch'
import { GlobalTooltip } from './components/GlobalTooltip'
import { LibraryPickerDialog } from './components/LibraryPickerDialog'
import { MetadataPanel } from './components/MetadataPanel'
import { NavRail } from './components/NavRail'
import { Resizer } from './components/Resizer'
import { StatusBar } from './components/StatusBar'
import { Toasts } from './components/Toasts'
import { UpdateDialog } from './components/UpdateDialog'
import { AcceptanceRecordsAside } from './modules/AcceptanceRecordsAside'
import { AcceptanceRecordsModule } from './modules/AcceptanceRecordsModule'
import { AcceptanceRecordsSidePane } from './modules/AcceptanceRecordsSidePane'
import { DicomAside } from './modules/DicomAside'
import { DicomModule } from './modules/DicomModule'
import { DockerAside } from './modules/DockerAside'
import { DockerModule } from './modules/DockerModule'
import { DockerSidePane } from './modules/DockerSidePane'
import { DownloadsAside } from './modules/DownloadsAside'
import { DownloadsModule } from './modules/DownloadsModule'
import { DownloadsSidePane } from './modules/DownloadsSidePane'
import { EegAside } from './modules/EegAside'
import { EegModule } from './modules/EegModule'
import { EegSidePane } from './modules/EegSidePane'
import { HomeAside, HomeModule } from './modules/HomeModule'
import { LibraryAside } from './modules/LibraryAside'
import { LibraryModule } from './modules/LibraryModule'
import { LibrarySidePane } from './modules/LibrarySidePane'
import { OpenSpecWorkspaceAside } from './modules/OpenSpecWorkspaceAside'
import { OpenSpecWorkspaceModule } from './modules/OpenSpecWorkspaceModule'
import { OpenSpecWorkspaceSidePane } from './modules/OpenSpecWorkspaceSidePane'
import { PacsAside } from './modules/PacsAside'
import { PacsModule } from './modules/PacsModule'
import { PacsSidePane } from './modules/PacsSidePane'
import { PyTorchAside } from './modules/PyTorchAside'
import { PyTorchModule } from './modules/PyTorchModule'
import { PyTorchSidePane } from './modules/PyTorchSidePane'
import { SettingsAside } from './modules/SettingsAside'
import { SettingsModule } from './modules/SettingsModule'
import { SettingsSidePane } from './modules/SettingsSidePane'
import { useAccountStore } from './store/account-store'
import { useAppStore } from './store/app-store'
import { useBackendFormStore } from './store/backend-form-store'
import { useDicomStore } from './store/dicom-store'
import { openEegForViewing } from './store/eeg-workbench-store'
import { useEngineStore } from './store/engine-store'
import { useLayoutStore } from './store/layout-store'
import { usePacsStore } from './store/pacs-store'
import { useReviewInboxStore } from './store/review-inbox-store'
import { useReviewWorkspaceStore } from './store/review-workspace-store'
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
        payload === 'pytorch' ||
        payload === 'downloads' ||
        payload === 'library' ||
        payload === 'openspec' ||
        payload === 'acceptance-records' ||
        payload === 'docker' ||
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
      void openEegForViewing({ kind: 'dialog' })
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
    case 'pytorch':
      return <PyTorchAside />
    case 'downloads':
      return <DownloadsAside />
    case 'library':
      return <LibraryAside />
    case 'openspec':
      return <OpenSpecWorkspaceAside />
    case 'acceptance-records':
      return <AcceptanceRecordsAside />
    case 'docker':
      return <DockerAside />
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
    case 'pytorch':
      return <PyTorchSidePane />
    case 'downloads':
      return <DownloadsSidePane />
    case 'library':
      return <LibrarySidePane />
    case 'openspec':
      return <OpenSpecWorkspaceSidePane />
    case 'acceptance-records':
      return <AcceptanceRecordsSidePane />
    case 'docker':
      return <DockerSidePane />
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
        void useAccountStore.getState().load()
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
    unsubscribers.push(
      mia.openspec.onChanged(() => {
        void useReviewInboxStore.getState().refreshSummary()
      })
    )
    void useReviewInboxStore.getState().refreshSummary()
    if (useAppStore.getState().activeModule === 'acceptance') {
      useReviewWorkspaceStore.getState().setActiveTab('acceptance')
      useAppStore.getState().setActiveModule('openspec')
    }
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
      <div className="window-drag-region">
        <GlobalSearch />
      </div>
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
          <section className="module-host" data-module="pytorch" hidden={activeModule !== 'pytorch'}>
            <PyTorchModule />
          </section>
          <section className="module-host" data-module="downloads" hidden={activeModule !== 'downloads'}>
            <DownloadsModule />
          </section>
          <section className="module-host" data-module="library" hidden={activeModule !== 'library'}>
            <LibraryModule />
          </section>
          <section className="module-host" data-module="openspec" hidden={activeModule !== 'openspec'}>
            <OpenSpecWorkspaceModule />
          </section>
          <section
            className="module-host"
            data-module="acceptance-records"
            hidden={activeModule !== 'acceptance-records'}
          >
            <AcceptanceRecordsModule />
          </section>
          <section className="module-host" data-module="docker" hidden={activeModule !== 'docker'}>
            <DockerModule />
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
          id="side-pane"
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
      <button
        type="button"
        className="side-pane-toggle"
        aria-label="切換右側面板"
        aria-controls="side-pane"
        aria-expanded={!sidePaneCollapsed}
        title={sidePaneCollapsed ? '展開右側面板（Ctrl/Cmd+B）' : '收合右側面板（Ctrl/Cmd+B）'}
        onClick={toggleSidePane}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M15 4v16" />
          <path className="side-pane-toggle-panel" d="M15 5h4a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-4z" />
        </svg>
      </button>
      <StatusBar />
      <Toasts />
      <GlobalTooltip />
      <UpdateDialog />
      <LibraryPickerDialog />
      <AboutDialog />
      <AccountDialog />
    </div>
  )
}

export { DEFAULT_LAYOUT }

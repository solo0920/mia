import { useEffect, useRef, useState } from 'react'
import { LibraryPickerButton } from '../components/LibraryPickerDialog'
import { getMia } from '../lib/mia'
import { useAppLocations } from '../lib/use-app-locations'
import { useEegStore } from '../store/eeg-store'
import {
  openEegForViewing,
  useEegWorkbenchStore,
  type EegWorkbenchTab
} from '../store/eeg-workbench-store'
import { deriveStreamIndicator, STREAM_INDICATOR_LABELS, useStreamStore } from '../store/stream-store'
import { EegAnalysisWorkbench } from './EegAnalysisWorkbench'
import { EegStreamPanel } from './EegStreamPanel'
import { EegViewer } from './EegViewer'

export function EegModule(): React.JSX.Element {
  const files = useEegStore((s) => s.files)
  const activeFileId = useEegStore((s) => s.activeFileId)
  const opening = useEegStore((s) => s.opening)
  const tab = useEegWorkbenchStore((s) => s.tab)
  const setTab = useEegWorkbenchStore((s) => s.setTab)
  const fileViewerMode = useEegWorkbenchStore((s) => s.fileViewerMode)
  const setFileViewerMode = useEegWorkbenchStore((s) => s.setFileViewerMode)
  const openCompletionSeq = useEegWorkbenchStore((s) => s.openCompletionSeq)
  const resetFileViewerToWaveform = useEegWorkbenchStore((s) => s.resetFileViewerToWaveform)
  const connectionState = useStreamStore((s) => s.connectionState)
  const sessionState = useStreamStore((s) => s.sessionState)
  const pendingStart = useStreamStore((s) => s.pendingStart)
  const streamIndicator = deriveStreamIndicator({ connectionState, sessionState, pendingStart })
  const streamIndicatorLabel = STREAM_INDICATOR_LABELS[streamIndicator]
  const locations = useAppLocations()
  const [dropActive, setDropActive] = useState(false)
  const tabRefs = useRef<Record<EegWorkbenchTab, HTMLButtonElement | null>>({
    'file-viewer': null,
    'live-stream': null
  })
  const filePanelRef = useRef<HTMLDivElement>(null)
  const livePanelRef = useRef<HTMLDivElement>(null)
  const view = fileViewerMode === 'analysis' ? 'workbench' : 'viewer'

  const active = files.find((f) => f.fileId === activeFileId) ?? null

  useEffect(() => {
    if (openCompletionSeq > 0) resetFileViewerToWaveform()
  }, [openCompletionSeq, resetFileViewerToWaveform])

  useEffect(() => {
    const panels: Array<[HTMLDivElement | null, boolean]> = [
      [filePanelRef.current, tab === 'file-viewer'],
      [livePanelRef.current, tab === 'live-stream']
    ]
    for (const [panel, selected] of panels) {
      if (!panel) continue
      if ('inert' in panel) panel.inert = !selected
    }
    const inactivePanel = tab === 'file-viewer' ? livePanelRef.current : filePanelRef.current
    const focused = document.activeElement as HTMLElement | null
    if (focused && inactivePanel?.contains(focused)) {
      tabRefs.current[tab]?.focus()
    }
  }, [tab])

  const selectTab = (next: EegWorkbenchTab): void => {
    if (next === tab) return
    const hidePanel = next === 'live-stream' ? filePanelRef.current : livePanelRef.current
    const focused = document.activeElement as HTMLElement | null
    if (focused && hidePanel?.contains(focused)) {
      tabRefs.current[next]?.focus()
    }
    setTab(next)
    tabRefs.current[next]?.focus()
  }

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, current: EegWorkbenchTab): void => {
    let next: EegWorkbenchTab | null = null
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      next = current === 'file-viewer' ? 'live-stream' : 'file-viewer'
    } else if (e.key === 'Home') {
      next = 'file-viewer'
    } else if (e.key === 'End') {
      next = 'live-stream'
    }
    if (!next) return
    e.preventDefault()
    selectTab(next)
    tabRefs.current[next]?.focus()
  }

  const handleDrop = (e: React.DragEvent<HTMLDivElement>): void => {
    e.preventDefault()
    setDropActive(false)
    const dropped = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : []
    const mia = getMia()
    if (!mia || dropped.length === 0) return
    const paths = dropped.map((file) => mia.dicom.getPathForFile(file)).filter((p) => p !== '')
    if (paths.length > 0) void openEegForViewing({ kind: 'paths', paths })
  }

  return (
    <div
      className={`module-fill eeg-module${dropActive ? ' drop-active' : ''}`}
      aria-label="EEG 模組"
      onDragOver={(e) => {
        e.preventDefault()
        setDropActive(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
        setDropActive(false)
      }}
      onDrop={handleDrop}
    >
      <div className="eeg-workbench-header">
        <h2 className="eeg-workbench-title">EEG 工作台</h2>
        <div className="eeg-workbench-tabs" role="tablist" aria-label="EEG 工作台頁籤">
          <button
            ref={(el) => {
              tabRefs.current['file-viewer'] = el
            }}
            id="eeg-tab-file-viewer"
            type="button"
            role="tab"
            aria-label="檔案檢視"
            aria-selected={tab === 'file-viewer'}
            aria-controls="eeg-panel-file-viewer"
            tabIndex={tab === 'file-viewer' ? 0 : -1}
            className={`eeg-workbench-tab${tab === 'file-viewer' ? ' active' : ''}`}
            data-tooltip="檔案檢視：開啟本機 EEG 檔案並檢視波形、事件與分析工作台"
            onClick={() => selectTab('file-viewer')}
            onKeyDown={(e) => handleTabKeyDown(e, 'file-viewer')}
          >
            檔案檢視
          </button>
          <button
            ref={(el) => {
              tabRefs.current['live-stream'] = el
            }}
            id="eeg-tab-live-stream"
            type="button"
            role="tab"
            aria-label="即時串流"
            aria-selected={tab === 'live-stream'}
            aria-controls="eeg-panel-live-stream"
            tabIndex={tab === 'live-stream' ? 0 : -1}
            className={`eeg-workbench-tab${tab === 'live-stream' ? ' active' : ''}`}
            data-tooltip="即時串流：使用內建 fixture 重播模擬 EEG，測試 causal DSP 與串流推論流程"
            onClick={() => selectTab('live-stream')}
            onKeyDown={(e) => handleTabKeyDown(e, 'live-stream')}
          >
            <span>即時串流</span>
            <span className="eeg-simulated-badge" data-tooltip="模擬資料：內建 fixture 重播，非真實裝置擷取">
              模擬資料
            </span>
            <span
              className="eeg-tab-stream-status"
              data-testid="eeg-tab-stream-status"
              data-state={streamIndicator}
            >
              <span
                className="eeg-stream-status-dot"
                role="img"
                aria-label={`串流狀態：${streamIndicatorLabel}`}
                data-tooltip={`串流狀態：${streamIndicatorLabel}（模擬 fixture 重播）`}
                data-state={streamIndicator}
              />
              <span className="eeg-tab-stream-status-text">{streamIndicatorLabel}</span>
            </span>
          </button>
        </div>
      </div>

      <div
        ref={filePanelRef}
        id="eeg-panel-file-viewer"
        role="tabpanel"
        aria-labelledby="eeg-tab-file-viewer"
        hidden={tab !== 'file-viewer'}
        aria-hidden={tab !== 'file-viewer'}
        inert={tab !== 'file-viewer'}
        className="eeg-workbench-panel"
      >
        <div className="eeg-view-switch" role="tablist" aria-label="EEG 檢視模式">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'viewer'}
            className={`btn btn-small${view === 'viewer' ? ' active' : ''}`}
            data-tooltip="波形檢視：顯示多通道 EEG 波形、時間軸控制與事件註記"
            onClick={() => setFileViewerMode('waveform')}
          >
            波形檢視
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'workbench'}
            aria-label="分析工作台"
            className={`btn btn-small${view === 'workbench' ? ' active' : ''}`}
            data-tooltip="分析工作台：建立可重現的 EEG 前處理 Recipe、Preview 與正式分析 Run"
            onClick={() => setFileViewerMode('analysis')}
          >
            分析工作台
          </button>
        </div>
        {view === 'workbench' ? (
          <EegAnalysisWorkbench />
        ) : !active ? (
          <div className="empty-state eeg-empty">
            <h2>尚未開啟 EEG 檔案</h2>
            <p className="muted">
              開啟 EDF、BDF、BrainVision、EEGLAB 或 FIF 檔案後即可檢視波形、事件與頻譜。也可將檔案拖放到此區域。
            </p>
            <div className="empty-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={opening}
                data-tooltip="開啟 EEG 檔案：從本機選擇 EDF、BDF、BrainVision、EEGLAB 或 FIF 檔案"
                onClick={() => void openEegForViewing({ kind: 'dialog' })}
              >
                {opening ? '開啟中…' : '開啟 EEG 檔案'}
              </button>
              <LibraryPickerButton
                defaultCategory="eeg"
                className="btn"
                data-tooltip="從資料庫選擇：從已下載的 EEG 資料集挑選檔案並載入波形"
              />
              {locations ? (
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={opening || !locations.eegSampleExists}
                  data-tooltip="載入 T0 合成 EEG：開啟內建合成示範檔，用於離線測試波形與分析功能"
                  onClick={() =>
                    void openEegForViewing({
                      kind: 'paths',
                      paths: [locations.eegSamplePath]
                    })
                  }
                >
                  {locations.eegSampleExists
                    ? '載入 T0 合成 EEG'
                    : '尚未產生 T0 範例'}
                </button>
              ) : null}
            </div>
            {locations ? (
              <p className="muted small mono break-all">預設資料位置：{locations.dataRoot}</p>
            ) : null}
          </div>
        ) : (
          <EegViewer meta={active} active={tab === 'file-viewer'} />
        )}
      </div>

      <div
        ref={livePanelRef}
        id="eeg-panel-live-stream"
        role="tabpanel"
        aria-labelledby="eeg-tab-live-stream"
        hidden={tab !== 'live-stream'}
        aria-hidden={tab !== 'live-stream'}
        inert={tab !== 'live-stream'}
        className="eeg-workbench-panel"
      >
        <EegStreamPanel active={tab === 'live-stream'} />
      </div>
    </div>
  )
}

import { useState } from 'react'
import { LibraryPickerButton } from '../components/LibraryPickerDialog'
import { getMia } from '../lib/mia'
import { useAppLocations } from '../lib/use-app-locations'
import { useEegStore } from '../store/eeg-store'
import { EegStreamPanel } from './EegStreamPanel'
import { EegViewer } from './EegViewer'

export function EegModule(): React.JSX.Element {
  const files = useEegStore((s) => s.files)
  const activeFileId = useEegStore((s) => s.activeFileId)
  const openViaDialog = useEegStore((s) => s.openViaDialog)
  const loadPath = useEegStore((s) => s.loadPath)
  const loadPaths = useEegStore((s) => s.loadPaths)
  const opening = useEegStore((s) => s.opening)
  const locations = useAppLocations()
  const [dropActive, setDropActive] = useState(false)

  const active = files.find((f) => f.fileId === activeFileId) ?? null

  const handleDrop = (e: React.DragEvent<HTMLDivElement>): void => {
    e.preventDefault()
    setDropActive(false)
    const dropped = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : []
    const mia = getMia()
    if (!mia || dropped.length === 0) return
    const paths = dropped.map((file) => mia.dicom.getPathForFile(file)).filter((p) => p !== '')
    if (paths.length > 0) void loadPaths(paths)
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
      <EegStreamPanel />
      {!active ? (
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
              onClick={() => void openViaDialog()}
            >
              {opening ? '開啟中…' : '開啟 EEG 檔案'}
            </button>
            <LibraryPickerButton defaultCategory="eeg" className="btn" />
            {locations ? (
              <button
                type="button"
                className="btn btn-small"
                disabled={opening || !locations.eegSampleExists}
                onClick={() => void loadPath(locations.eegSamplePath)}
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
        <EegViewer meta={active} />
      )}
    </div>
  )
}

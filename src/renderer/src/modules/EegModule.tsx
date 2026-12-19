import { useState } from 'react'
import { getMia } from '../lib/mia'
import { useEegStore } from '../store/eeg-store'
import { EegViewer } from './EegViewer'

export function EegModule(): React.JSX.Element {
  const files = useEegStore((s) => s.files)
  const activeFileId = useEegStore((s) => s.activeFileId)
  const openViaDialog = useEegStore((s) => s.openViaDialog)
  const loadPaths = useEegStore((s) => s.loadPaths)
  const opening = useEegStore((s) => s.opening)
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
          </div>
        </div>
      ) : (
        <EegViewer meta={active} />
      )}
    </div>
  )
}

import { useMemo, useState } from 'react'
import { DicomViewer } from '../components/DicomViewer'
import { getMia } from '../lib/mia'
import { groupDicomInstances, importSummaryText, useDicomStore } from '../store/dicom-store'

export function DicomModule(): React.JSX.Element {
  const instances = useDicomStore((s) => s.instances)
  const selectedInstanceId = useDicomStore((s) => s.selectedInstanceId)
  const selectedSeriesUid = useDicomStore((s) => s.selectedSeriesUid)
  const importing = useDicomStore((s) => s.importing)
  const lastImport = useDicomStore((s) => s.lastImport)
  const importViaDialog = useDicomStore((s) => s.importViaDialog)
  const importPaths = useDicomStore((s) => s.importPaths)
  const clearImportSummary = useDicomStore((s) => s.clearImportSummary)
  const [dropActive, setDropActive] = useState(false)

  const studies = useMemo(() => groupDicomInstances(instances), [instances])
  const selectedMeta = useMemo(
    () => instances.find((i) => i.instanceId === selectedInstanceId) ?? null,
    [instances, selectedInstanceId]
  )

  const position = useMemo(() => {
    if (!selectedMeta) return null
    const study = studies.find((s) => s.studyInstanceUid === selectedMeta.studyInstanceUid)
    const series =
      study?.series.find((s) => s.seriesInstanceUid === selectedSeriesUid) ??
      study?.series.find((s) => s.seriesInstanceUid === selectedMeta.seriesInstanceUid)
    const list = series?.instances ?? [selectedMeta]
    const index = list.findIndex((i) => i.instanceId === selectedMeta.instanceId)
    return { current: index >= 0 ? index + 1 : 1, total: list.length }
  }, [selectedMeta, studies, selectedSeriesUid])

  const handleDrop = (e: React.DragEvent<HTMLDivElement>): void => {
    e.preventDefault()
    setDropActive(false)
    const files = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : []
    const mia = getMia()
    if (!mia || files.length === 0) return
    const paths = files.map((file) => mia.dicom.getPathForFile(file)).filter((p) => p !== '')
    if (paths.length === 0) return
    void importPaths(paths)
  }

  const hasSummary = lastImport !== null && (lastImport.ok > 0 || lastImport.failed > 0)

  return (
    <div
      className={`module-fill dicom-module${dropActive ? ' drop-active' : ''}`}
      aria-label="DICOM 模組"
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
      {hasSummary && lastImport ? (
        <div
          className={`import-banner${lastImport.failed > 0 ? ' has-errors' : ''}`}
          role="status"
        >
          <span>
            匯入結果：{importSummaryText(lastImport)}
            {lastImport.failed > 0 && lastImport.errors[0]
              ? `（${lastImport.errors[0].message}）`
              : ''}
          </span>
          <button
            type="button"
            className="btn btn-small"
            aria-label="關閉匯入摘要"
            data-tooltip="關閉匯入摘要：隱藏本次 DICOM 匯入結果提示"
            onClick={clearImportSummary}
          >
            關閉
          </button>
        </div>
      ) : null}

      {instances.length === 0 ? (
        <div className="empty-state dicom-empty">
          <h2>尚未匯入 DICOM 資料</h2>
          <p className="muted">
            點擊下方按鈕選擇 DICOM 檔案或資料夾，或直接將檔案拖放到此區域。支援單一檔案、遞迴資料夾與多幀影像。
          </p>
          <div className="empty-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={importing}
              data-tooltip="匯入 DICOM 檔案：選擇一個或多個本機 DICOM 檔案並解析為 Study／Series／Instance"
              onClick={() => void importViaDialog('files')}
            >
              {importing ? '匯入中…' : '匯入 DICOM 檔案'}
            </button>
            <button
              type="button"
              className="btn"
              disabled={importing}
              data-tooltip="匯入資料夾：遞迴掃描本機資料夾中的 DICOM 檔案並匯入"
              onClick={() => void importViaDialog('folder')}
            >
              匯入資料夾
            </button>
          </div>
          <p className="muted small">也可以從「檔案」選單開啟，或使用 aside 的匯入按鈕。</p>
        </div>
      ) : (
        <DicomViewer
          meta={selectedMeta}
          position={position}
          emptyTitle="請選取影像"
          emptyHint="從左側 Study / Series 清單選取 Series 或 Instance 即可檢視。"
        />
      )}
    </div>
  )
}

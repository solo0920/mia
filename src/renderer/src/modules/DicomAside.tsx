import { useMemo } from 'react'
import { basename, displayUnknown } from '../lib/mia'
import { groupDicomInstances, importSummaryText, useDicomStore } from '../store/dicom-store'

export function DicomAside(): React.JSX.Element {
  const instances = useDicomStore((s) => s.instances)
  const expandedStudies = useDicomStore((s) => s.expandedStudies)
  const expandedSeries = useDicomStore((s) => s.expandedSeries)
  const selectedSeriesUid = useDicomStore((s) => s.selectedSeriesUid)
  const selectedInstanceId = useDicomStore((s) => s.selectedInstanceId)
  const importing = useDicomStore((s) => s.importing)
  const lastImport = useDicomStore((s) => s.lastImport)
  const importViaDialog = useDicomStore((s) => s.importViaDialog)
  const toggleStudy = useDicomStore((s) => s.toggleStudy)
  const toggleSeries = useDicomStore((s) => s.toggleSeries)
  const selectSeries = useDicomStore((s) => s.selectSeries)
  const selectInstance = useDicomStore((s) => s.selectInstance)

  const studies = useMemo(() => groupDicomInstances(instances), [instances])

  return (
    <div className="aside-inner">
      <h2 className="aside-title">Study / Series 清單</h2>
      <div className="aside-actions">
        <button
          type="button"
          className="btn btn-small"
          disabled={importing}
          data-tooltip="匯入 DICOM 檔案：選擇一個或多個本機 DICOM 檔案並解析為 Study／Series／Instance"
          onClick={() => void importViaDialog('files')}
        >
          匯入 DICOM 檔案
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={importing}
          data-tooltip="匯入資料夾：遞迴掃描本機資料夾中的 DICOM 檔案並匯入"
          onClick={() => void importViaDialog('folder')}
        >
          匯入資料夾
        </button>
      </div>

      {lastImport && (lastImport.ok > 0 || lastImport.failed > 0) ? (
        <div className={`import-summary${lastImport.failed > 0 ? ' has-errors' : ''}`} role="status">
          <p>{importSummaryText(lastImport)}</p>
          {lastImport.errors.length > 0 ? (
            <ul className="import-error-list">
              {lastImport.errors.map((error, index) => (
                <li key={`${error.path}-${index}`}>
                  <span className="mono">{basename(error.path)}</span>：{error.message}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {studies.length === 0 ? (
        <div className="aside-empty">
          <p>尚未匯入 DICOM 資料。</p>
          <p className="muted small">
            請點擊上方「匯入 DICOM 檔案」或「匯入資料夾」，也可以將檔案拖放到主區域。
          </p>
        </div>
      ) : (
        <ul className="study-tree" aria-label="DICOM Study 清單">
          {studies.map((study) => {
            const studyExpanded = expandedStudies[study.studyInstanceUid] ?? false
            return (
              <li key={study.studyInstanceUid} className="study-node">
                <div className="tree-row">
                  <button
                    type="button"
                    className="tree-toggle"
                    aria-expanded={studyExpanded}
                    aria-label={`${studyExpanded ? '收合' : '展開'} Study ${displayUnknown(study.patientName)}`}
                    onClick={() => toggleStudy(study.studyInstanceUid)}
                  >
                    {studyExpanded ? '▾' : '▸'}
                  </button>
                  <button
                    type="button"
                    className="tree-main study-main"
                    onClick={() => toggleStudy(study.studyInstanceUid)}
                  >
                    <span className="study-patient">{displayUnknown(study.patientName)}</span>
                    <span className="study-meta muted small">
                      {displayUnknown(study.studyDate)} · {displayUnknown(study.studyDescription)}
                    </span>
                    <span className="study-count muted small">{study.series.length} 個序列</span>
                  </button>
                </div>
                {studyExpanded ? (
                  <ul className="series-list">
                    {study.series.map((series) => {
                      const seriesExpanded = expandedSeries[series.seriesInstanceUid] ?? false
                      const selected = selectedSeriesUid === series.seriesInstanceUid
                      return (
                        <li key={series.seriesInstanceUid} className="series-node">
                          <div className={`tree-row series-row${selected ? ' selected' : ''}`}>
                            <button
                              type="button"
                              className="tree-toggle"
                              aria-expanded={seriesExpanded}
                              aria-label={`${seriesExpanded ? '收合' : '展開'} Series ${series.modality} ${displayUnknown(series.seriesDescription)}`}
                              onClick={() => toggleSeries(series.seriesInstanceUid)}
                            >
                              {seriesExpanded ? '▾' : '▸'}
                            </button>
                            <button
                              type="button"
                              className={`tree-main series-main${selected ? ' selected' : ''}`}
                              aria-pressed={selected}
                              onClick={() => {
                                selectSeries(study.studyInstanceUid, series.seriesInstanceUid)
                                if (!seriesExpanded) toggleSeries(series.seriesInstanceUid)
                              }}
                            >
                              <span className="series-title">
                                <span className="modality-badge">{displayUnknown(series.modality)}</span>{' '}
                                {displayUnknown(series.seriesDescription)}
                              </span>
                              <span className="muted small">{series.instances.length} 張影像</span>
                            </button>
                          </div>
                          {seriesExpanded ? (
                            <ul className="instance-list">
                              {series.instances.map((instance) => {
                                const selectedInstance = selectedInstanceId === instance.instanceId
                                return (
                                  <li key={instance.instanceId}>
                                    <button
                                      type="button"
                                      className={`instance-row${selectedInstance ? ' selected' : ''}`}
                                      aria-current={selectedInstance ? 'true' : undefined}
                                      onClick={() => selectInstance(instance.instanceId)}
                                    >
                                      <span>
                                        Instance {instance.instanceNumber === null ? '未知' : instance.instanceNumber}
                                      </span>
                                      {instance.hasWaveformData ? (
                                        <span className="muted small">（Waveform）</span>
                                      ) : !instance.hasPixelData ? (
                                        <span className="muted small">（無像素）</span>
                                      ) : instance.numberOfFrames > 1 ? (
                                        <span className="muted small">（{instance.numberOfFrames} 幀）</span>
                                      ) : null}
                                    </button>
                                  </li>
                                )
                              })}
                            </ul>
                          ) : null}
                        </li>
                      )
                    })}
                  </ul>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

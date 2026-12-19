import { useMemo } from 'react'
import type { PacsInstance } from '../../../shared/types'
import { DicomViewer } from '../components/DicomViewer'
import { displayUnknown, formatMs } from '../lib/mia'
import { instanceRefKey, usePacsStore } from '../store/pacs-store'

function instanceNumberText(instance: PacsInstance): string {
  return instance.instanceNumber === null ? 'Instance 未知' : `Instance ${instance.instanceNumber}`
}

function DimseRetrieveBar(): React.JSX.Element | null {
  const progress = usePacsStore((s) => s.dimseProgress)
  const summary = usePacsStore((s) => s.lastDimseSummary)
  const retrieving = usePacsStore((s) => s.dimseRetrieving)

  if (!progress && !summary && !retrieving) return null
  return (
    <div className="dimse-status" role="status" aria-label="DIMSE 擷取狀態">
      {retrieving ? <span>正在以 C-GET 擷取影像…</span> : null}
      {progress ? (
        <div className="progress-line">
          <span>已完成 {progress.completed}</span>
          <span>剩餘 {progress.remaining}</span>
          <span>失敗 {progress.failures}</span>
          {progress.warnings > 0 ? <span>警示 {progress.warnings}</span> : null}
          <span className="muted">{progress.done ? '（完成）' : '（進行中）'}</span>
        </div>
      ) : null}
      {summary ? (
        <div className={`dimse-summary${summary.failures > 0 || summary.warnings > 0 ? ' has-warnings' : ''}`}>
          <span>
            C-GET 完成：取得 {summary.completed} 張、失敗 {summary.failures} 張
            {summary.warnings > 0 ? `、警示 ${summary.warnings}` : ''}
          </span>
          {summary.message ? <span className="field-error"> {summary.message}</span> : null}
        </div>
      ) : null}
    </div>
  )
}

function QueryResults(): React.JSX.Element {
  const activeProfileId = usePacsStore((s) => s.activeProfileId)
  const profiles = usePacsStore((s) => s.profiles)
  const studies = usePacsStore((s) => s.studies)
  const loading = usePacsStore((s) => s.studiesLoading)
  const error = usePacsStore((s) => s.studiesError)
  const hasQueried = usePacsStore((s) => s.hasQueried)
  const expandedStudies = usePacsStore((s) => s.expandedStudies)
  const studySeries = usePacsStore((s) => s.studySeries)
  const studySeriesLoading = usePacsStore((s) => s.studySeriesLoading)
  const studySeriesError = usePacsStore((s) => s.studySeriesError)
  const expandedSeries = usePacsStore((s) => s.expandedSeries)
  const seriesInstances = usePacsStore((s) => s.seriesInstances)
  const seriesInstancesLoading = usePacsStore((s) => s.seriesInstancesLoading)
  const seriesInstancesError = usePacsStore((s) => s.seriesInstancesError)
  const selectedStudyUid = usePacsStore((s) => s.selectedStudyUid)
  const selectedInstance = usePacsStore((s) => s.selectedInstance)
  const retrievingKey = usePacsStore((s) => s.retrievingKey)
  const dimseRetrieving = usePacsStore((s) => s.dimseRetrieving)
  const retrievedInstances = usePacsStore((s) => s.retrievedInstances)

  const toggleStudy = usePacsStore((s) => s.toggleStudy)
  const loadSeries = usePacsStore((s) => s.loadSeries)
  const toggleSeries = usePacsStore((s) => s.toggleSeries)
  const loadInstances = usePacsStore((s) => s.loadInstances)
  const selectInstance = usePacsStore((s) => s.selectInstance)
  const retrieveDimse = usePacsStore((s) => s.retrieveDimse)
  const retryQuery = usePacsStore((s) => s.retryQuery)
  const openViewerMeta = usePacsStore((s) => s.openViewerMeta)

  const profile = profiles.find((p) => p.id === activeProfileId)
  if (!profile) {
    return (
      <div className="empty-state">
        <h3>尚未選擇伺服器</h3>
        <p className="muted">請在左側新增或選擇 PACS 伺服器設定檔後再查詢。</p>
      </div>
    )
  }
  const isDimse = profile.protocol === 'dimse'

  return (
    <div className="pacs-results">
      {loading ? (
        <p className="loading-text" role="status">
          查詢中…
        </p>
      ) : null}
      {error ? (
        <div className="error-box" role="alert">
          <p>查詢失敗：{error}</p>
          <button type="button" className="btn btn-small" onClick={() => void retryQuery()}>
            重試
          </button>
        </div>
      ) : null}
      {hasQueried && !loading && !error && studies.length === 0 ? (
        <p className="empty-hint" role="status">
          查無資料，請調整查詢條件後再試。
        </p>
      ) : null}
      {!hasQueried && !loading && !error ? (
        <p className="empty-hint">在上方查詢表單輸入條件後送出，或直接查詢全部 Studies。</p>
      ) : null}

      {studies.length > 0 ? (
        <ul className="pacs-study-list" aria-label="PACS Study 查詢結果">
          {studies.map((study) => {
            const expanded = expandedStudies[study.studyInstanceUid] ?? false
            const seriesList = studySeries[study.studyInstanceUid]
            const seriesLoading = studySeriesLoading[study.studyInstanceUid] ?? false
            const seriesError = studySeriesError[study.studyInstanceUid] ?? ''
            const studySelected = selectedStudyUid === study.studyInstanceUid
            return (
              <li key={study.studyInstanceUid} className="pacs-study">
                <div className={`pacs-row study-row${studySelected ? ' selected' : ''}`}>
                  <button
                    type="button"
                    className="tree-toggle"
                    aria-expanded={expanded}
                    aria-label={`${expanded ? '收合' : '展開'} Study ${displayUnknown(study.patientName)}`}
                    onClick={() => toggleStudy(study.studyInstanceUid)}
                  >
                    {expanded ? '▾' : '▸'}
                  </button>
                  <button
                    type="button"
                    className="pacs-row-main"
                    onClick={() => toggleStudy(study.studyInstanceUid)}
                  >
                    <span className="study-patient">{displayUnknown(study.patientName)}</span>
                    <span className="muted small">
                      {displayUnknown(study.patientId)} · {displayUnknown(study.studyDate)} ·{' '}
                      {displayUnknown(study.modalities)}
                    </span>
                    <span className="small">{displayUnknown(study.studyDescription)}</span>
                    <span className="muted small">
                      序列 {study.numberOfSeries ?? '—'} · 影像 {study.numberOfInstances ?? '—'}
                      {study.accessionNumber ? ` · Acc ${study.accessionNumber}` : ''}
                    </span>
                  </button>
                  {isDimse ? (
                    <button
                      type="button"
                      className="btn btn-small"
                      aria-label={`C-GET 擷取 Study ${displayUnknown(study.patientName)}`}
                      disabled={dimseRetrieving}
                      onClick={() => void retrieveDimse('study', study.studyInstanceUid)}
                    >
                      C-GET Study
                    </button>
                  ) : null}
                </div>

                {expanded ? (
                  <div className="pacs-nested">
                    {seriesLoading ? <p className="muted small">載入 Series 中…</p> : null}
                    {seriesError ? (
                      <div className="error-inline" role="alert">
                        <span>查詢 Series 失敗：{seriesError}</span>
                        <button
                          type="button"
                          className="btn btn-small"
                          onClick={() => void loadSeries(study.studyInstanceUid)}
                        >
                          重試
                        </button>
                      </div>
                    ) : null}
                    {seriesList && seriesList.length === 0 ? (
                      <p className="muted small">此 Study 沒有 Series。</p>
                    ) : null}
                    {seriesList && seriesList.length > 0 ? (
                      <ul className="pacs-series-list">
                        {seriesList.map((series) => {
                          const key = `${study.studyInstanceUid}|${series.seriesInstanceUid}`
                          const seriesExpanded = expandedSeries[key] ?? false
                          const instances = seriesInstances[key]
                          const instancesLoading = seriesInstancesLoading[key] ?? false
                          const instancesError = seriesInstancesError[key] ?? ''
                          return (
                            <li key={series.seriesInstanceUid} className="pacs-series">
                              <div className="pacs-row series-row">
                                <button
                                  type="button"
                                  className="tree-toggle"
                                  aria-expanded={seriesExpanded}
                                  aria-label={`${seriesExpanded ? '收合' : '展開'} Series ${series.modality} ${displayUnknown(series.seriesDescription)}`}
                                  onClick={() => toggleSeries(study.studyInstanceUid, series.seriesInstanceUid)}
                                >
                                  {seriesExpanded ? '▾' : '▸'}
                                </button>
                                <button
                                  type="button"
                                  className="pacs-row-main"
                                  onClick={() => toggleSeries(study.studyInstanceUid, series.seriesInstanceUid)}
                                >
                                  <span>
                                    <span className="modality-badge">{displayUnknown(series.modality)}</span>{' '}
                                    {displayUnknown(series.seriesDescription)}
                                  </span>
                                  <span className="muted small">
                                    序列 {displayUnknown(series.seriesNumber)} · 影像{' '}
                                    {series.numberOfInstances ?? '—'}
                                  </span>
                                </button>
                                {isDimse ? (
                                  <button
                                    type="button"
                                    className="btn btn-small"
                                    aria-label={`C-GET 擷取 Series ${displayUnknown(series.seriesDescription)}`}
                                    disabled={dimseRetrieving}
                                    onClick={() =>
                                      void retrieveDimse('series', study.studyInstanceUid, series.seriesInstanceUid)
                                    }
                                  >
                                    C-GET Series
                                  </button>
                                ) : null}
                              </div>
                              {seriesExpanded ? (
                                <div className="pacs-nested">
                                  {instancesLoading ? (
                                    <p className="muted small">載入 Instances 中…</p>
                                  ) : null}
                                  {instancesError ? (
                                    <div className="error-inline" role="alert">
                                      <span>查詢 Instances 失敗：{instancesError}</span>
                                      <button
                                        type="button"
                                        className="btn btn-small"
                                        onClick={() =>
                                          void loadInstances(study.studyInstanceUid, series.seriesInstanceUid)
                                        }
                                      >
                                        重試
                                      </button>
                                    </div>
                                  ) : null}
                                  {instances && instances.length === 0 ? (
                                    <p className="muted small">此 Series 沒有 Instances。</p>
                                  ) : null}
                                  {instances && instances.length > 0 ? (
                                    <ul className="pacs-instance-list">
                                      {instances.map((instance) => {
                                        const refKey = instanceRefKey(
                                          instance.studyInstanceUid,
                                          instance.seriesInstanceUid,
                                          instance.sopInstanceUid
                                        )
                                        const selected =
                                          selectedInstance?.studyInstanceUid === instance.studyInstanceUid &&
                                          selectedInstance?.seriesInstanceUid === instance.seriesInstanceUid &&
                                          selectedInstance?.sopInstanceUid === instance.sopInstanceUid
                                        const busy = retrievingKey === refKey
                                        return (
                                          <li key={instance.sopInstanceUid}>
                                            <button
                                              type="button"
                                              className={`instance-row${selected ? ' selected' : ''}`}
                                              aria-current={selected ? 'true' : undefined}
                                              onClick={() => selectInstance(instance)}
                                            >
                                              <span>{instanceNumberText(instance)}</span>
                                              {instance.rows !== null && instance.columns !== null ? (
                                                <span className="muted small">
                                                  {' '}
                                                  · {instance.columns}×{instance.rows}
                                                </span>
                                              ) : null}
                                              {busy ? <span className="muted small"> · 擷取中…</span> : null}
                                            </button>
                                          </li>
                                        )
                                      })}
                                    </ul>
                                  ) : null}
                                </div>
                              ) : null}
                            </li>
                          )
                        })}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}

      {isDimse && retrievedInstances.length > 0 ? (
        <section className="retrieved-section" aria-label="已擷取的影像">
          <h3>已擷取的影像（{retrievedInstances.length}）</h3>
          <ul className="retrieved-list">
            {retrievedInstances.map((meta) => (
              <li key={meta.instanceId}>
                <button
                  type="button"
                  className="retrieved-open"
                  onClick={() => openViewerMeta(meta, meta.instanceId)}
                >
                  開啟 {displayUnknown(meta.seriesDescription)} · Instance{' '}
                  {meta.instanceNumber === null ? '未知' : meta.instanceNumber}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  )
}

function ViewerPane(): React.JSX.Element {
  const viewerTabs = usePacsStore((s) => s.viewerTabs)
  const activeViewerKey = usePacsStore((s) => s.activeViewerKey)
  const retrievingKey = usePacsStore((s) => s.retrievingKey)
  const selectViewerTab = usePacsStore((s) => s.selectViewerTab)
  const closeViewerTab = usePacsStore((s) => s.closeViewerTab)
  const active = viewerTabs.find((t) => t.key === activeViewerKey) ?? viewerTabs[viewerTabs.length - 1] ?? null

  return (
    <section className="pacs-viewer-pane" aria-label="PACS 影像檢視">
      {retrievingKey ? (
        <p className="loading-text" role="status">
          擷取 WADO-RS 影像中…
        </p>
      ) : null}
      {viewerTabs.length === 0 ? (
        <div className="viewer-empty">
          <h3>尚未擷取影像</h3>
          <p className="muted">從查詢結果展開 Series 並點選 Instance，擷取後會在此顯示影像。</p>
        </div>
      ) : (
        <>
          <div className="viewer-tabs" role="tablist" aria-label="已擷取影像分頁">
            {viewerTabs.map((tab) => {
              const selected = active?.key === tab.key
              return (
                <div key={tab.key} className={`viewer-tab${selected ? ' active' : ''}`}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className="viewer-tab-label"
                    onClick={() => selectViewerTab(tab.key)}
                  >
                    {tab.label}
                  </button>
                  <button
                    type="button"
                    className="viewer-tab-close"
                    aria-label={`關閉 ${tab.label}`}
                    onClick={() => closeViewerTab(tab.key)}
                  >
                    ×
                  </button>
                </div>
              )
            })}
          </div>
          {active ? <DicomViewer meta={active.meta} /> : null}
        </>
      )}
    </section>
  )
}

export function PacsModule(): React.JSX.Element {
  const profiles = usePacsStore((s) => s.profiles)
  const profilesLoaded = usePacsStore((s) => s.profilesLoaded)
  const retrieveError = usePacsStore((s) => s.retrieveError)
  const clearRetrieveError = usePacsStore((s) => s.clearRetrieveError)
  const openNew = usePacsStore((s) => s.openNewProfileForm)
  const viewerCount = usePacsStore((s) => s.viewerTabs.length)
  const retrievingKey = usePacsStore((s) => s.retrievingKey)

  const retrievalStatus = useMemo(() => {
    if (!retrieveError) return null
    return (
      <div className="error-box pacs-retrieve-error" role="alert">
        <span>影像擷取失敗：{retrieveError}</span>
        <button type="button" className="btn btn-small" onClick={clearRetrieveError}>
          關閉
        </button>
      </div>
    )
  }, [retrieveError, clearRetrieveError])

  if (profilesLoaded && profiles.length === 0) {
    return (
      <div className="module-fill pacs-module" aria-label="PACS 模組">
        <div className="empty-state">
          <h2>尚未設定 PACS 伺服器</h2>
          <p className="muted">
            新增 DICOMweb 或 DIMSE 伺服器設定後，即可測試連線、查詢 Studies、擷取並檢視影像。
          </p>
          <div className="empty-actions">
            <button type="button" className="btn btn-primary" onClick={openNew}>
              新增伺服器
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="module-fill pacs-module" aria-label="PACS 模組">
      <DimseRetrieveBar />
      {retrievalStatus}
      <div className={`pacs-layout${viewerCount > 0 ? ' with-viewer' : ''}`}>
        <section className="pacs-results-pane" aria-label="PACS 查詢結果區">
          <h2 className="pane-title">查詢結果</h2>
          <QueryResults />
        </section>
        {viewerCount > 0 || retrieveError || retrievingKey ? <ViewerPane /> : null}
      </div>
    </div>
  )
}

export function formatLatency(latencyMs: number | undefined): string {
  return formatMs(latencyMs)
}

import { MetadataPanel } from '../components/MetadataPanel'
import { displayUnknown, endpointLabel } from '../lib/mia'
import { connectionStateLabel, usePacsStore } from '../store/pacs-store'

export function PacsSidePane(): React.JSX.Element {
  const profiles = usePacsStore((s) => s.profiles)
  const activeProfileId = usePacsStore((s) => s.activeProfileId)
  const connectionStatuses = usePacsStore((s) => s.connectionStatuses)
  const studies = usePacsStore((s) => s.studies)
  const studySeries = usePacsStore((s) => s.studySeries)
  const selectedStudyUid = usePacsStore((s) => s.selectedStudyUid)
  const selectedInstance = usePacsStore((s) => s.selectedInstance)
  const viewerTabs = usePacsStore((s) => s.viewerTabs)
  const activeViewerKey = usePacsStore((s) => s.activeViewerKey)
  const testConnection = usePacsStore((s) => s.testConnection)

  const profile = profiles.find((p) => p.id === activeProfileId) ?? null
  if (!profile) {
    return (
      <div className="side-empty">
        <p>尚未選擇 PACS 伺服器。</p>
        <p className="muted small">新增或選擇伺服器後，這裡會顯示連線狀態與所選檢查資訊。</p>
      </div>
    )
  }

  const status = connectionStatuses[profile.id] ?? { profileId: profile.id, state: 'untested' as const }
  const study = studies.find((s) => s.studyInstanceUid === selectedStudyUid) ?? null
  const series =
    study && selectedInstance
      ? (studySeries[study.studyInstanceUid] ?? []).find(
          (s) => s.seriesInstanceUid === selectedInstance.seriesInstanceUid
        )
      : undefined
  const activeMeta =
    (viewerTabs.find((t) => t.key === activeViewerKey) ?? viewerTabs[viewerTabs.length - 1])?.meta ?? null

  return (
    <div className="side-pane-body">
      <section aria-label="伺服器連線狀態" className="side-section">
        <h3>伺服器連線狀態</h3>
        <dl className="summary-list">
          <dt>名稱</dt>
          <dd>{profile.name}</dd>
          <dt>協定</dt>
          <dd>{profile.protocol === 'dicomweb' ? 'DICOMweb' : 'DIMSE'}</dd>
          <dt>端點</dt>
          <dd className="mono small break-all">{endpointLabel(profile)}</dd>
          <dt>狀態</dt>
          <dd className={`conn-state conn-${status.state}`}>{connectionStateLabel(status)}</dd>
        </dl>
        <button
          type="button"
          className="btn btn-small"
          disabled={status.state === 'testing'}
          onClick={() => void testConnection(profile.id)}
        >
          {status.state === 'testing' ? '測試中…' : '測試連線'}
        </button>
      </section>

      <section aria-label="所選 Study 摘要" className="side-section">
        <h3>所選 Study / Instance</h3>
        {study ? (
          <dl className="summary-list">
            <dt>病人</dt>
            <dd>{displayUnknown(study.patientName)}</dd>
            <dt>病人 ID</dt>
            <dd>{displayUnknown(study.patientId)}</dd>
            <dt>日期</dt>
            <dd>{displayUnknown(study.studyDate)}</dd>
            <dt>描述</dt>
            <dd>{displayUnknown(study.studyDescription)}</dd>
            <dt>模態</dt>
            <dd>{displayUnknown(study.modalities)}</dd>
          </dl>
        ) : (
          <p className="muted small">尚未選取 Study。</p>
        )}
        {selectedInstance ? (
          <dl className="summary-list">
            <dt>Instance</dt>
            <dd>{selectedInstance.instanceNumber === null ? '未知' : selectedInstance.instanceNumber}</dd>
            <dt>Series</dt>
            <dd>{series ? displayUnknown(series.seriesDescription) : selectedInstance.seriesInstanceUid}</dd>
            <dt>SOP UID</dt>
            <dd className="mono small break-all">{selectedInstance.sopInstanceUid}</dd>
          </dl>
        ) : null}
      </section>

      <section aria-label="擷取影像中繼資料" className="side-section">
        <h3>影像中繼資料</h3>
        <MetadataPanel meta={activeMeta} />
      </section>
    </div>
  )
}

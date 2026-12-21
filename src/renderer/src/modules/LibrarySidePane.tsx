import { useEffect } from 'react'
import type {
  LibraryFile,
  LibraryRecord,
  LibrarySourceFolder,
  QualityCheck,
  QualityOverallStatus,
  QualityStatus
} from '../../../shared/types'
import { formatDateTime } from '../lib/mia'
import { findSelectedFile, useLibraryStore } from '../store/library-store'
import { useEegStore } from '../store/eeg-store'

function healthLabel(health: string): string {
  switch (health) {
    case 'unverified':
      return '未驗證（legacy v1 遷移）'
    case 'ok':
      return '驗證通過'
    case 'mismatch':
      return '檔案大小或存在性不符'
    default:
      return health
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function FileInfoSection({ file }: { file: LibraryFile }): React.JSX.Element {
  return (
    <section className="side-section" aria-label="檔案資訊">
      <h3>檔案資訊</h3>
      <dl className="summary-list">
        <dt>檔名</dt>
        <dd className="break-all">{file.name}</dd>
        <dt>相對路徑</dt>
        <dd className="mono small break-all">{file.relativePath}</dd>
        <dt>格式／角色</dt>
        <dd>
          {file.format} · {file.role}
        </dd>
        <dt>大小</dt>
        <dd>{formatBytes(file.sizeBytes)}</dd>
        <dt>存在／大小相符</dt>
        <dd>
          {file.present ? '存在' : '缺少檔案'} · {file.sizeMatches ? '大小相符' : '大小不符'}
        </dd>
        <dt>SHA-256（lockfile）</dt>
        <dd className="mono small break-all">{file.actualSha256 ?? '未記錄'}</dd>
        <dt>來源 SHA-256</dt>
        <dd className="mono small break-all">{file.sourceSha256 ?? '來源未提供'}</dd>
        <dt>本機建立時間</dt>
        <dd>{formatDateTime(file.createdAt)}</dd>
        <dt>本機修改時間</dt>
        <dd>{formatDateTime(file.modifiedAt)}</dd>
        {file.localPath ? (
          <>
            <dt>本機路徑</dt>
            <dd className="mono small break-all">{file.localPath}</dd>
          </>
        ) : null}
      </dl>
    </section>
  )
}

function qualityStatusLabel(status: QualityStatus): string {
  switch (status) {
    case 'pass':
      return '通過'
    case 'warning':
      return '警告'
    case 'fail':
      return '失敗'
    case 'skipped':
      return '略過'
  }
}

function qualityOverallLabel(status: QualityOverallStatus): string {
  switch (status) {
    case 'ok':
      return '通過'
    case 'warnings':
      return '有警告'
    case 'failed':
      return '失敗'
  }
}

function qualityCompletenessLabel(completeness: string): string {
  switch (completeness) {
    case 'complete':
      return '完整'
    case 'partial':
      return '部分'
    default:
      return '未知'
  }
}

const QUALITY_CATEGORY_LABELS: Record<QualityCheck['category'], string> = {
  integrity: '完整性',
  format: '格式',
  metadata: '中繼資料',
  companions: '配套檔',
  governance: '治理'
}

function QualityCheckList({ checks }: { checks: QualityCheck[] }): React.JSX.Element {
  return (
    <ul className="quality-check-list">
      {checks.map((item, index) => (
        <li key={`${item.id}-${index}`} className={`quality-check quality-${item.status}`}>
          <div className="quality-check-head">
            <span className={`quality-badge quality-${item.status}`}>
              {qualityStatusLabel(item.status)}
            </span>
            <strong>{item.name}</strong>
            <span className="muted small">{QUALITY_CATEGORY_LABELS[item.category]}</span>
          </div>
          <div className="small quality-check-message">{item.message}</div>
        </li>
      ))}
    </ul>
  )
}

function QualitySection({ source }: { source: LibrarySourceFolder }): React.JSX.Element {
  const report = useLibraryStore((state) => state.qualityReports[source.id] ?? null)
  const loaded = useLibraryStore((state) => state.qualityLoaded[source.id] === true)
  const inspecting = useLibraryStore((state) => state.inspectingQuality === source.id)
  const error = useLibraryStore((state) => state.qualityErrors[source.id] ?? null)
  const loadQualityReport = useLibraryStore((state) => state.loadQualityReport)
  const inspectQuality = useLibraryStore((state) => state.inspectQuality)

  useEffect(() => {
    if (!loaded) void loadQualityReport(source.id)
  }, [source.id, loaded, loadQualityReport])

  const summary = report
    ? {
        reportId: report.reportId,
        generatedAt: report.generatedAt,
        status: report.status,
        completeness: report.completeness,
        verifyHashes: report.verifyHashes,
        passed: report.summary.passed,
        warnings: report.summary.warnings,
        failed: report.summary.failed
      }
    : source.quality ?? null

  return (
    <section className="side-section" aria-label="品質檢查">
      <h3>品質檢查</h3>
      <div className="quality-actions">
        <button
          type="button"
          className="btn btn-small"
          disabled={inspecting}
          onClick={() => void inspectQuality(source.id, false)}
        >
          {inspecting ? '檢查中…' : '快速檢查'}
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={inspecting}
          onClick={() => void inspectQuality(source.id, true)}
        >
          重算 SHA-256
        </button>
      </div>
      {error ? (
        <div className="error-box" role="alert">
          {error}
        </div>
      ) : null}
      {summary ? (
        <dl className="summary-list">
          <dt>狀態</dt>
          <dd>
            <span className={`quality-badge quality-${summary.status}`}>
              {qualityOverallLabel(summary.status)}
            </span>
          </dd>
          <dt>報告 ID</dt>
          <dd className="mono small break-all">{summary.reportId}</dd>
          <dt>產生時間</dt>
          <dd>{formatDateTime(summary.generatedAt)}</dd>
          <dt>完整性</dt>
          <dd>{qualityCompletenessLabel(summary.completeness)}</dd>
          <dt>雜湊驗證</dt>
          <dd>{summary.verifyHashes ? '已重算 SHA-256' : '快速檢查（未重算）'}</dd>
          <dt>檢查結果</dt>
          <dd>
            {summary.passed} 通過 · {summary.warnings} 警告 · {summary.failed} 失敗
          </dd>
        </dl>
      ) : (
        <p className="muted small">尚未執行品質檢查。</p>
      )}
      {report ? (
        <div className="quality-report-details">
          <h4>資料集檢查</h4>
          <QualityCheckList checks={report.checks} />
          <h4>檔案檢查（{report.files.length}）</h4>
          {report.files.length === 0 ? (
            <p className="muted small">沒有可檢查的檔案。</p>
          ) : (
            <ul className="quality-file-list">
              {report.files.map((file) => (
                <li key={file.path}>
                  <details className="quality-file" open={file.status === 'fail'}>
                    <summary className="quality-file-summary">
                      <span className={`quality-badge quality-${file.status}`}>
                        {qualityStatusLabel(file.status)}
                      </span>
                      <span className="mono small break-all">{file.path}</span>
                      <span className="muted small">
                        {file.format} · {formatBytes(file.sizeBytes)}
                      </span>
                    </summary>
                    <QualityCheckList checks={file.checks} />
                  </details>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  )
}

function SourceSection({ source }: { source: LibrarySourceFolder }): React.JSX.Element {
  return (
    <section className="side-section" aria-label="來源與授權">
      <h3>來源與授權</h3>
      <dl className="summary-list">
        <dt>資料集</dt>
        <dd>{source.title}</dd>
        <dt>識別</dt>
        <dd className="mono small">
          {source.datasetId}@{source.version}
        </dd>
        <dt>Provider</dt>
        <dd>{source.provider}</dd>
        <dt>Registry 狀態</dt>
        <dd>
          {source.origin} · {source.sourceRegistryStatus}
        </dd>
        <dt>License</dt>
        <dd>{source.licenseId}</dd>
        {source.sourceDoi ? (
          <>
            <dt>DOI</dt>
            <dd className="small break-all">{source.sourceDoi}</dd>
          </>
        ) : null}
        {source.sourceUrl ? (
          <>
            <dt>來源網址</dt>
            <dd className="small break-all">{source.sourceUrl}</dd>
          </>
        ) : null}
        {source.licenseCitation ? (
          <>
            <dt>Citation</dt>
            <dd className="small">{source.licenseCitation}</dd>
          </>
        ) : null}
        {source.licenseAttribution ? (
          <>
            <dt>Attribution</dt>
            <dd className="small">{source.licenseAttribution}</dd>
          </>
        ) : null}
        <dt>Approval</dt>
        <dd>
          {source.approval.present ? '已建立' : '未建立'}
          {source.approval.reviewedAt ? ` · ${formatDateTime(source.approval.reviewedAt)}` : ''}
        </dd>
        <dt>已核准用途</dt>
        <dd className="small">
          {Object.entries(source.approval.approvedFor)
            .filter(([, allowed]) => allowed)
            .map(([action]) => action)
            .join('、') || '無'}
        </dd>
      </dl>
    </section>
  )
}

function ActivitySection({ source }: { source: LibrarySourceFolder }): React.JSX.Element {
  return (
    <section className="side-section" aria-label="活動與歷程">
      <h3>活動與歷程</h3>
      {source.activity.length === 0 ? (
        <p className="muted small">尚無活動紀錄。</p>
      ) : (
        <ul className="library-activity-list">
          {source.activity.map((item) => (
            <li key={item.id}>
              <span className="mono small muted">{formatDateTime(item.timestamp)}</span>
              <span>{item.message}</span>
              {item.detail ? <span className="muted small">{item.detail}</span> : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function RecordSection({
  source,
  record
}: {
  source: LibrarySourceFolder
  record: LibraryRecord
}): React.JSX.Element {
  const m = source.materialization
  return (
    <section className="side-section" aria-label="所選資料摘要">
      <h3>{record.label}</h3>
      <dl className="summary-list">
        <dt>來源 folder</dt>
        <dd>{source.title}</dd>
        <dt>類型</dt>
        <dd>
          {record.category.toUpperCase()}
          {record.derived ? '（衍生）' : ''}
        </dd>
        <dt>檔案數</dt>
        <dd>{record.files.length}</dd>
        <dt>Materialization</dt>
        <dd>
          {m.status} · {healthLabel(m.health)}
        </dd>
        <dt>遷移時間</dt>
        <dd>{formatDateTime(m.migratedAt)}</dd>
        <dt>Legacy lockfile</dt>
        <dd className="mono small break-all">{m.lockfilePath}</dd>
        <dt>RAW 目錄</dt>
        <dd className="mono small break-all">{m.rawPath}</dd>
      </dl>
    </section>
  )
}

function openLineageSource(
  catalog: ReturnType<typeof useLibraryStore.getState>['catalog'],
  selectRecord: ReturnType<typeof useLibraryStore.getState>['selectRecord'],
  selectFile: ReturnType<typeof useLibraryStore.getState>['selectFile'],
  datasetId: string,
  version: string,
  relativePath: string | null
): void {
  const source = catalog?.sources.find(
    (item) => item.datasetId === datasetId && item.version === version
  )
  if (!source) return
  const record =
    (relativePath
      ? source.records.find((item) => item.files.some((file) => file.relativePath === relativePath))
      : null) ?? source.records[0]
  if (!record) return
  selectRecord(source.id, record.id)
  const file = relativePath
    ? record.files.find((item) => item.relativePath === relativePath)
    : record.files[0]
  if (file) selectFile(source.id, record.id, file.id)
}

function LineageSection({ source }: { source: LibrarySourceFolder }): React.JSX.Element {
  const catalog = useLibraryStore((state) => state.catalog)
  const selectRecord = useLibraryStore((state) => state.selectRecord)
  const selectFile = useLibraryStore((state) => state.selectFile)
  const hasUpstream = source.lineage.upstream.length > 0
  const hasDownstream = source.lineage.downstream.length > 0

  const canOpen = (datasetId: string, version: string, relativePath: string | null): boolean => {
    const target = catalog?.sources.find(
      (item) => item.datasetId === datasetId && item.version === version
    )
    if (!target) return false
    if (!relativePath) return target.records.length > 0
    return target.records.some((record) =>
      record.files.some((file) => file.relativePath === relativePath)
    )
  }

  return (
    <section className="side-section" aria-label="資料血緣">
      <h3>資料血緣</h3>
      {!hasUpstream && !hasDownstream ? (
        <p className="muted small">尚無血緣紀錄（原始 RAW 或未登錄衍生資料）。</p>
      ) : null}
      {hasUpstream ? (
        <div className="lineage-block">
          <h4>上游來源（{source.lineage.upstream.length}）</h4>
          <ul className="lineage-list">
            {source.lineage.upstream.map((edge) => {
              const openable = canOpen(
                edge.source.datasetId,
                edge.source.version,
                edge.source.path
              )
              return (
                <li key={edge.edgeId}>
                  <div className="lineage-edge-head">
                    <strong>
                      {edge.source.datasetId}@{edge.source.version}
                    </strong>
                    <span className="muted small">
                      {edge.converter.name}@{edge.converter.version}
                    </span>
                  </div>
                  {edge.source.path ? (
                    <div className="mono small break-all">{edge.source.path}</div>
                  ) : null}
                  {edge.source.sha256 ? (
                    <div className="mono small muted break-all">
                      sha256: {edge.source.sha256.slice(0, 16)}…
                    </div>
                  ) : null}
                  <div className="muted small break-all">→ {edge.target.path}</div>
                  {openable ? (
                    <button
                      type="button"
                      className="btn btn-small"
                      onClick={() =>
                        openLineageSource(
                          catalog,
                          selectRecord,
                          selectFile,
                          edge.source.datasetId,
                          edge.source.version,
                          edge.source.path
                        )
                      }
                    >
                      開啟來源資料
                    </button>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
      {hasDownstream ? (
        <div className="lineage-block">
          <h4>衍生輸出（{source.lineage.downstream.length}）</h4>
          <ul className="lineage-list">
            {source.lineage.downstream.map((edge) => {
              const isDatasetOutput = edge.target.kind === 'dataset-output'
              const openable = isDatasetOutput
                ? canOpen(edge.target.datasetId, edge.target.version, edge.target.path)
                : false
              return (
                <li key={edge.edgeId}>
                  <div className="lineage-edge-head">
                    <strong>
                      {isDatasetOutput
                        ? `${edge.target.datasetId}@${edge.target.version}`
                        : `衍生檔案 ${edge.target.derivativeId ?? ''}`}
                    </strong>
                    <span className="muted small">
                      {edge.converter.name}@{edge.converter.version}
                    </span>
                  </div>
                  <div className="mono small break-all">→ {edge.target.path}</div>
                  {edge.target.sha256 ? (
                    <div className="mono small muted break-all">
                      sha256: {edge.target.sha256.slice(0, 16)}…
                    </div>
                  ) : null}
                  {edge.createdAt ? (
                    <div className="muted small">建立：{formatDateTime(edge.createdAt)}</div>
                  ) : null}
                  {openable ? (
                    <button
                      type="button"
                      className="btn btn-small"
                      onClick={() =>
                        openLineageSource(
                          catalog,
                          selectRecord,
                          selectFile,
                          edge.target.datasetId,
                          edge.target.version,
                          edge.target.path
                        )
                      }
                    >
                      開啟衍生資料
                    </button>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
    </section>
  )
}

export function LibrarySidePane(): React.JSX.Element {
  const catalog = useLibraryStore((s) => s.catalog)
  const sourceId = useLibraryStore((s) => s.selectedSourceId)
  const recordId = useLibraryStore((s) => s.selectedRecordId)
  const fileId = useLibraryStore((s) => s.selectedFileId)
  const activeEeg = useEegStore((s) => s.files.find((file) => file.fileId === s.activeFileId) ?? null)
  const selected = findSelectedFile(catalog, sourceId, recordId, fileId)

  if (!selected) {
    return (
      <div className="side-empty">
        <p>尚未選取本機資料。</p>
        <p className="muted small">
          從左側選擇來源 folder 與資料項目後，這裡會顯示檔案資訊、來源授權與活動歷程。
        </p>
      </div>
    )
  }
  const { source, record, file } = selected
  const eegMeta =
    activeEeg && file.localPath && activeEeg.path === file.localPath ? activeEeg : null

  return (
    <div className="side-pane-body library-side-pane">
      <RecordSection source={source} record={record} />
      {eegMeta ? (
        <section className="side-section" aria-label="內容中繼資料">
          <h3>內容中繼資料</h3>
          <dl className="summary-list">
            <dt>取樣率</dt>
            <dd>{eegMeta.sfreq} Hz</dd>
            <dt>通道數</dt>
            <dd>{eegMeta.nChannels}</dd>
            <dt>時間長度</dt>
            <dd>{eegMeta.durationSec.toFixed(2)} 秒</dd>
            <dt>事件數</dt>
            <dd>{eegMeta.nAnnotations}</dd>
          </dl>
        </section>
      ) : null}
      <FileInfoSection file={file} />
      <QualitySection source={source} />
      <LineageSection source={source} />
      <SourceSection source={source} />
      <ActivitySection source={source} />
    </div>
  )
}

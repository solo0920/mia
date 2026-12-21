import type { DownloadCatalogDataset, DownloadJob } from '../../../shared/types'
import { formatDateTime } from '../lib/mia'
import {
  selectedEntryCount,
  selectedTotalBytes,
  useDownloadsStore
} from '../store/downloads-store'

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function statusLabel(status: DownloadJob['status']): string {
  switch (status) {
    case 'queued':
      return '等待中'
    case 'preflight':
      return '檢查前置條件'
    case 'downloading':
      return '下載中'
    case 'verifying':
      return '驗證中'
    case 'inspecting':
      return '檢查檔案'
    case 'committing':
      return '提交中'
    case 'completed':
      return '已完成'
    case 'failed':
      return '失敗'
    case 'cancelled':
      return '已取消'
    case 'paused':
      return '已暫停'
    case 'recovery_required':
      return '需恢復'
  }
}

function DatasetInspector({ dataset }: { dataset: DownloadCatalogDataset }): React.JSX.Element {
  const selected = useDownloadsStore((state) => state.selections[dataset.id]) ?? []
  const jobs = useDownloadsStore((state) => state.jobs)
  const selectedCount = selectedEntryCount(dataset, selected)
  const selectedBytes = selectedTotalBytes(dataset, selected)
  const datasetJobs = jobs.filter(
    (job) => job.datasetId === dataset.datasetId && job.version === dataset.version
  )
  const formats = [...new Set(dataset.records.flatMap((record) => record.entries.map((entry) => entry.format)))].sort()
  return (
    <div className="side-pane-body downloads-side-pane">
      <section className="side-section" aria-label="資料集摘要">
        <h3>{dataset.title}</h3>
        <dl className="summary-list">
          <dt>資料集</dt>
          <dd className="mono small">
            {dataset.datasetId}@{dataset.version}
          </dd>
          <dt>Provider／Source</dt>
          <dd>
            {dataset.sourceName}
            <span className="muted small">（{dataset.sourceKey}）</span>
          </dd>
          <dt>類型／Tier</dt>
          <dd>
            {dataset.modality}
            {dataset.tier ? ` · ${dataset.tier}` : ''}
          </dd>
          <dt>規模</dt>
          <dd>
            {dataset.recordCount} records · {dataset.totalFiles} files · {formatBytes(dataset.totalBytes)}
          </dd>
          <dt>本機狀態</dt>
          <dd>
            {dataset.localStatus === 'complete'
              ? '已在本機'
              : dataset.localStatus === 'partial'
                ? `部分下載（${dataset.localFiles}/${dataset.totalFiles}）`
                : '尚未下載'}
          </dd>
          <dt>來源狀態</dt>
          <dd>
            {dataset.sourceEnabled ? '已啟用' : '停用'} · {dataset.sourceAccessMode} · health {dataset.sourceHealth}
          </dd>
        </dl>
      </section>

      <section className="side-section" aria-label="授權與引用">
        <h3>授權與引用</h3>
        <dl className="summary-list">
          <dt>License</dt>
          <dd>{dataset.licenseId}</dd>
          {dataset.sourceDoi ? (
            <>
              <dt>DOI</dt>
              <dd className="small break-all">{dataset.sourceDoi}</dd>
            </>
          ) : null}
          <dt>條款查核</dt>
          <dd>{dataset.sourceTermsStatus}</dd>
          {dataset.citation ? (
            <>
              <dt>Citation</dt>
              <dd className="small">{dataset.citation}</dd>
            </>
          ) : null}
          {dataset.attribution ? (
            <>
              <dt>Attribution</dt>
              <dd className="small">{dataset.attribution}</dd>
            </>
          ) : null}
          <dt>來源網址</dt>
          <dd className="small break-all">{dataset.sourceUrl}</dd>
        </dl>
      </section>

      <section className="side-section" aria-label="資料結構">
        <h3>資料結構</h3>
        <dl className="summary-list">
          <dt>Records</dt>
          <dd>{dataset.recordCount}</dd>
          <dt>Run 欄位</dt>
          <dd>{dataset.runColumns.length > 0 ? dataset.runColumns.join('、') : '無固定 run 欄位'}</dd>
          <dt>格式</dt>
          <dd>{formats.join('、') || '—'}</dd>
        </dl>
      </section>

      <section className="side-section" aria-label="下載選擇">
        <h3>下載選擇</h3>
        <dl className="summary-list">
          <dt>已選未下載檔案</dt>
          <dd>{selectedCount} 檔</dd>
          <dt>預估大小</dt>
          <dd>{formatBytes(selectedBytes)}</dd>
          <dt>可下載</dt>
          <dd>{dataset.downloadable ? '是' : `否（${dataset.disabledReason ?? '來源不允許'}）`}</dd>
        </dl>
      </section>

      {datasetJobs.length > 0 ? (
        <section className="side-section" aria-label="此資料集的下載工作">
          <h3>此資料集的下載工作</h3>
          <ul className="library-activity-list">
            {datasetJobs.slice(0, 8).map((job) => (
              <li key={job.jobId}>
                <span className="mono small">{job.jobId}</span>
                <span>
                  {statusLabel(job.status)} · {job.completedFiles}/{job.totalFiles} 檔
                </span>
                <span className="muted small">{formatDateTime(job.createdAt)}</span>
                {job.error ? <span className="small">{job.error}</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  )
}

export function DownloadsSidePane(): React.JSX.Element {
  const catalog = useDownloadsStore((s) => s.catalog)
  const selectedDatasetId = useDownloadsStore((s) => s.selectedDatasetId)
  const dataset = catalog?.datasets.find((item) => item.id === selectedDatasetId) ?? null
  if (!dataset) {
    return (
      <div className="side-empty">
        <p>尚未選取資料集。</p>
        <p className="muted small">
          從主區域選擇資料集後，這裡會顯示授權、資料結構、政策限制與下載狀態。
        </p>
      </div>
    )
  }
  return <DatasetInspector dataset={dataset} />
}

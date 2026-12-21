import { useEffect } from 'react'
import type { DownloadJob } from '../../../shared/types'
import { formatDateTime } from '../lib/mia'
import { useAppStore } from '../store/app-store'
import { useDownloadsStore } from '../store/downloads-store'
import { useLibraryStore } from '../store/library-store'

const ACTIVE_STATUSES: DownloadJob['status'][] = [
  'queued',
  'preflight',
  'downloading',
  'verifying',
  'inspecting',
  'committing'
]

export function downloadStatusLabel(status: DownloadJob['status']): string {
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

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function JobRow({ job }: { job: DownloadJob }): React.JSX.Element {
  const cancelJob = useDownloadsStore((state) => state.cancelJob)
  const resumeJob = useDownloadsStore((state) => state.resumeJob)
  const active = ACTIVE_STATUSES.includes(job.status)
  const resumable = ['failed', 'cancelled', 'recovery_required', 'paused'].includes(job.status)
  const percent =
    job.totalFiles > 0
      ? Math.min(100, Math.round((job.completedFiles / job.totalFiles) * 100))
      : job.totalBytes > 0
        ? Math.min(100, Math.round((job.downloadedBytes / job.totalBytes) * 100))
        : 0

  const openInLibrary = async (): Promise<void> => {
    const app = useAppStore.getState()
    app.setActiveModule('library')
    await useLibraryStore.getState().load(true)
    const source = useLibraryStore
      .getState()
      .catalog?.sources.find(
        (item) => item.datasetId === job.datasetId && item.version === job.version
      )
    if (source) {
      const firstRecord = source.records[0]
      if (firstRecord) useLibraryStore.getState().selectRecord(source.id, firstRecord.id)
    }
  }

  return (
    <li className={`download-job status-${job.status}`}>
      <div className="download-job-head">
        <strong className="mono">{job.jobId}</strong>
        <span className={`openspec-badge download-job-status status-${job.status}`}>
          {downloadStatusLabel(job.status)}
        </span>
      </div>
      <div className="small">
        {job.datasetId}@{job.version} · {job.sourceKey}
      </div>
      <div className="muted small">
        {job.completedFiles}/{job.totalFiles} 檔 · {formatBytes(job.downloadedBytes)} /{' '}
        {formatBytes(job.totalBytes)} · {formatDateTime(job.createdAt)}
      </div>
      {active || percent > 0 ? (
        <div
          className="download-job-progress"
          role="progressbar"
          aria-label={`${job.jobId} 下載進度`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <span style={{ width: `${percent}%` }} />
        </div>
      ) : null}
      {job.addedCompanionPaths.length > 0 ? (
        <div className="muted small">自動加入配套檔：{job.addedCompanionPaths.length} 檔</div>
      ) : null}
      {job.error ? <div className="download-job-error small">{job.error}</div> : null}
      <div className="download-job-actions">
        {active ? (
          <button
            type="button"
            className="btn btn-small btn-danger"
            onClick={() => void cancelJob(job.jobId)}
          >
            取消
          </button>
        ) : null}
        {resumable ? (
          <button type="button" className="btn btn-small" onClick={() => void resumeJob(job.jobId)}>
            續傳／重試
          </button>
        ) : null}
        {job.status === 'completed' ? (
          <button type="button" className="btn btn-small" onClick={() => void openInLibrary()}>
            在資料庫開啟
          </button>
        ) : null}
      </div>
    </li>
  )
}

export function DownloadsJobsPane(): React.JSX.Element {
  const jobs = useDownloadsStore((state) => state.jobs)
  const jobsLoading = useDownloadsStore((state) => state.jobsLoading)
  const refreshJobs = useDownloadsStore((state) => state.refreshJobs)
  const activeCount = jobs.filter((job) => ACTIVE_STATUSES.includes(job.status)).length

  useEffect(() => {
    void refreshJobs()
    const timer = setInterval(() => {
      void refreshJobs()
    }, 2000)
    return () => clearInterval(timer)
  }, [refreshJobs])

  return (
    <section className="downloads-jobs-pane" aria-label="下載中心">
      <div className="downloads-jobs-head">
        <h3>下載中心</h3>
        <span className="muted small" role="status">
          {activeCount > 0 ? `進行中 ${activeCount} 個` : `${jobs.length} 筆工作`}
        </span>
        <button
          type="button"
          className="btn btn-small"
          disabled={jobsLoading}
          onClick={() => void refreshJobs()}
        >
          重新整理
        </button>
      </div>
      <div className="downloads-jobs-scroll">
        {jobs.length === 0 ? (
          <p className="muted small">目前沒有下載工作。</p>
        ) : (
          <ul className="download-job-list">
            {jobs.map((job) => (
              <JobRow key={job.jobId} job={job} />
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

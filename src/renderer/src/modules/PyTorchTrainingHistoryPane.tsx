import { formatDateTime } from '../lib/mia'
import {
  TRAINING_JOB_STATUS_LABELS,
  describeTrainingConfig,
  formatMetricValueSafe,
  shortSha
} from '../lib/pytorch-workbench'
import { usePyTorchStore } from '../store/pytorch-store'

export function PyTorchTrainingHistoryPane(): React.JSX.Element {
  const workbench = usePyTorchStore((s) => s.workbench)
  const workbenchLoading = usePyTorchStore((s) => s.workbenchLoading)
  const workbenchError = usePyTorchStore((s) => s.workbenchError)
  const loadWorkbench = usePyTorchStore((s) => s.loadWorkbench)
  const setMode = usePyTorchStore((s) => s.setMode)
  const jobs = workbench?.jobs ?? []
  const completedCount = jobs.filter((job) => job.status === 'completed').length
  const resumingJobId = usePyTorchStore((s) => s.resumingJobId)
  const resumeError = usePyTorchStore((s) => s.resumeError)
  const resumeTraining = usePyTorchStore((s) => s.resumeTraining)

  return (
    <div className="side-pane-body pytorch-side-pane pytorch-training-history-pane">
      <section className="side-section" aria-label="後端訓練歷史">
        <div className="pytorch-training-history-head">
          <div>
            <h3>後端訓練歷史</h3>
            <span className="muted small">
              {jobs.length} 筆 · {completedCount} 筆完成
              {jobs.length - completedCount > 0 ? ` · ${jobs.length - completedCount} 筆未完成` : ''}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-small"
            aria-label="重新整理後端訓練歷史"
            disabled={workbenchLoading}
            onClick={() => void loadWorkbench(false)}
          >
            {workbenchLoading ? '更新中…' : '重新整理'}
          </button>
        </div>

        {workbenchError ? (
          <div className="error-box" role="alert">
            {workbenchError}
          </div>
        ) : null}
        {resumeError ? (
          <div className="error-box" role="alert">
            {resumeError}
          </div>
        ) : null}

        {!workbench && !workbenchError ? (
          <p className="muted small">正在載入後端訓練歷史…</p>
        ) : workbench && !workbench.backendConfigured ? (
          <div className="pytorch-inline-empty">
            <p className="muted small">尚未設定遠端後端，沒有可顯示的訓練歷史。請先完成「設定 → 遠端後端」。</p>
          </div>
        ) : jobs.length === 0 ? (
          <div className="pytorch-inline-empty">
            <p className="muted small">尚無後端訓練工作。送出設定後，這裡會顯示排隊、執行、完成或失敗狀態與訓練指標。</p>
          </div>
        ) : (
          <ul className="pytorch-job-list" aria-label="後端訓練工作清單">
            {jobs.map((job) => (
              <li key={job.id} className="pytorch-job-card" data-job-id={job.id}>
                <div className="pytorch-job-head">
                  <span className="mono small">{job.id}</span>
                  <span className={`pytorch-badge job-${job.status}`}>{TRAINING_JOB_STATUS_LABELS[job.status]}</span>
                </div>
                <div className="pytorch-job-title">
                  {job.modelName} <span className="muted">v{job.version}</span>
                </div>
                <div className="muted small">
                  {formatDateTime(job.createdAt)} · {job.config.datasetId}@{job.config.version}
                  {job.entryClass ? ` · 入口 ${job.entryClass}` : ''}
                </div>
                <div className="muted small break-all">{describeTrainingConfig(job.config)}</div>
                <div className="muted small">
                  已儲存原始碼 SHA-256：<span className="mono">{shortSha(job.sourceSha256)}</span>
                  {job.split ? (
                    <>
                      {' '}· 切分 train {job.split.trainSubjects.length}／validation {job.split.validationSubjects.length}／test {job.split.testSubjects.length} 位
                    </>
                  ) : null}
                </div>
                {job.notes ? <p className="small pytorch-job-notes">備註：{job.notes}</p> : null}
                {job.error ? (
                  <div className="error-box" role="alert">
                    {job.error}
                  </div>
                ) : null}
                {job.metrics.length > 0 ? (
                  <ul className="pytorch-job-metrics" aria-label={`${job.id} 訓練指標`}>
                    {job.metrics.map((metric, index) => (
                      <li key={`${metric.name}-${index}`} className="small">
                        <span>{metric.label ?? metric.name}</span>
                        <span className="mono">{formatMetricValueSafe(metric.value, metric.name)}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {job.checkpointSha256 ? (
                  <div className="muted small mono break-all">checkpoint {shortSha(job.checkpointSha256)}…</div>
                ) : null}
                {job.resumedFromJobId ? (
                  <div className="muted small">自 {job.resumedFromJobId} checkpoint 續訓</div>
                ) : null}
                {job.effectiveTrainingOptions ? (
                  <div className="muted small">
                    生效選項：scheduler {String(job.effectiveTrainingOptions.lrScheduler ?? 'none')} · early stop{' '}
                    {String(job.effectiveTrainingOptions.earlyStoppingPatience ?? 0)} · class weight{' '}
                    {String(job.effectiveTrainingOptions.classWeight ?? 'none')} · AMP{' '}
                    {job.effectiveTrainingOptions.ampEffective ? 'on' : 'off'}
                    {job.effectiveTrainingOptions.ampReason ? `（${String(job.effectiveTrainingOptions.ampReason)}）` : ''} · grad accum{' '}
                    {String(job.effectiveTrainingOptions.gradientAccumulationSteps ?? 1)} · clip{' '}
                    {String(job.effectiveTrainingOptions.gradientClipNorm ?? 0)} · compile{' '}
                    {job.effectiveTrainingOptions.torchCompileEffective ? 'on' : 'off'}
                  </div>
                ) : null}
                {job.status === 'completed' || job.status === 'failed' ? (
                  <div className="form-actions">
                    {job.status === 'completed' ? (
                      <button
                        type="button"
                        className="btn btn-small btn-primary"
                        onClick={() => setMode('acceptance')}
                      >
                        前往模型驗收
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={resumingJobId !== null}
                      onClick={() => void resumeTraining(job.id)}
                    >
                      {resumingJobId === job.id ? '續訓中…' : '從 checkpoint 續訓'}
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

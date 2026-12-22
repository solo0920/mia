import { useEffect, useMemo, useRef } from 'react'
import type {
  AnalysisJob,
  AnalysisJobStatus,
  AnalysisRunSummary
} from '../../../shared/analysis'
import type { EegMetadata, EegSignalResult } from '../../../shared/types'
import { formatDateTime, formatMs, getMia } from '../lib/mia'
import { drawEegWaveforms, eegCanvasHeight, EEG_ROW_HEIGHT } from '../lib/eeg-draw'
import { useEegStore } from '../store/eeg-store'
import {
  buildRecipeFromDraft,
  useEegAnalysisStore,
  type FilterPreset
} from '../store/eeg-analysis-store'

const FALLBACK_WIDTH = 760

const FILTER_PRESETS: Array<{ preset: FilterPreset; label: string }> = [
  { preset: 'high_pass', label: 'High-pass' },
  { preset: 'low_pass', label: 'Low-pass' },
  { preset: 'band_pass', label: 'Band-pass' },
  { preset: 'notch', label: 'Notch' }
]

const STATUS_LABEL: Record<AnalysisJobStatus, string> = {
  queued: '排隊中',
  running: '執行中',
  cancelling: '取消中',
  publishing: '發布中…',
  completed: '已完成',
  failed: '失敗',
  cancelled: '已取消'
}

function statusText(status: AnalysisJobStatus): string {
  if (status === 'publishing') return '發布中…（publishing）'
  return `${STATUS_LABEL[status]}（${status}）`
}

function isTerminal(status: AnalysisJobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function CompareCanvas({
  label,
  meta,
  signal,
  t0,
  t1,
  amplitudeUv
}: {
  label: string
  meta: EegMetadata | null
  signal: EegSignalResult | null
  t0: number
  t1: number
  amplitudeUv: number
}): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const rows = useMemo(
    () =>
      (signal?.channels ?? []).map((channel) => ({
        channel: channel.channel,
        minMax: channel.minMax
      })),
    [signal]
  )
  const height = eegCanvasHeight(rows.length, EEG_ROW_HEIGHT)
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const width = FALLBACK_WIDTH
    const dpr = typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1
    canvas.width = Math.max(1, Math.round(width * dpr))
    canvas.height = Math.max(1, Math.round(height * dpr))
    canvas.style.width = `${width}px`
    canvas.style.height = `${height}px`
    let ctx: CanvasRenderingContext2D | null = null
    try {
      ctx = canvas.getContext?.('2d') ?? null
    } catch {
      ctx = null
    }
    if (!ctx) return
    drawEegWaveforms(ctx, {
      width,
      height,
      dpr,
      channels: rows,
      channelMeta: meta?.channels ?? [],
      t0,
      t1: Math.max(t0 + 0.001, t1),
      amplitudeUv,
      annotations: meta?.annotations ?? [],
      rowHeight: EEG_ROW_HEIGHT
    })
  }, [rows, meta, t0, t1, amplitudeUv, height])
  return (
    <div className="analysis-compare-panel">
      <h4>{label}</h4>
      <p className="muted small">
        {meta ? `${meta.name} · ${meta.format} · ${meta.sfreq} Hz` : '尚未載入'}
      </p>
      <canvas ref={canvasRef} className="eeg-canvas" role="img" aria-label={`${label}波形畫布`} />
      {rows.length === 0 ? <p className="muted small">尚無可比較的訊號</p> : null}
    </div>
  )
}

function JobRow({
  job,
  runtimeAvailable,
  onCancel,
  onRetry
}: {
  job: AnalysisJob
  runtimeAvailable: boolean
  onCancel: (jobId: string) => void
  onRetry: (jobId: string) => void
}): React.JSX.Element {
  const canCancel = (job.status === 'queued' || job.status === 'running') && runtimeAvailable
  const showCancel = job.status === 'queued' || job.status === 'running' || job.status === 'cancelling' || job.status === 'publishing'
  const retryable = job.status === 'failed' || job.status === 'cancelled'
  return (
    <li className="analysis-job-row" data-job-id={job.jobId} data-status={job.status}>
      <div className="analysis-job-head">
        <span className="mono small">{job.jobId}</span>
        <span className="analysis-job-status" role="status">
          {statusText(job.status)}
        </span>
      </div>
      <div className="analysis-job-progress">
        <progress max={100} value={job.progress.percent} aria-label={`Job ${job.jobId} 進度`} />
        <span className="small">
          {job.progress.phase} · {Math.round(job.progress.percent)}%
        </span>
        <span className="muted small">耗時：{formatMs(job.durationMs)}</span>
      </div>
      {job.error ? (
        <div className="error-box" role="alert">
          錯誤（{job.error.code}）：{job.error.message}
        </div>
      ) : null}
      <div className="analysis-job-actions">
        {showCancel ? (
          <button
            type="button"
            className="btn btn-small"
            disabled={!canCancel}
            onClick={() => onCancel(job.jobId)}
          >
            {job.status === 'cancelling' ? '取消中…' : '取消'}
          </button>
        ) : null}
        {retryable ? (
          <button
            type="button"
            className="btn btn-small"
            disabled={!runtimeAvailable}
            onClick={() => onRetry(job.jobId)}
          >
            重試
          </button>
        ) : null}
      </div>
    </li>
  )
}

function RunRow({
  run,
  selected,
  disabled,
  onSelect,
  onLoad,
  onCompare,
  onExport
}: {
  run: AnalysisRunSummary
  selected: boolean
  disabled: boolean
  onSelect: (runId: string) => void
  onLoad: (runId: string) => void
  onCompare: (runId: string) => void
  onExport: (runId: string, kind: 'fif' | 'manifest') => void
}): React.JSX.Element {
  return (
    <li className={`analysis-run-row${selected ? ' selected' : ''}`} data-run-id={run.runId}>
      <div className="analysis-run-head">
        <button
          type="button"
          className="btn btn-small"
          onClick={() => onSelect(run.runId)}
          aria-pressed={selected}
        >
          檢視 Manifest
        </button>
        <span className="mono small">{run.runId}</span>
        <span className="muted small">{formatDateTime(run.finishedAt ?? run.createdAt ?? null)}</span>
      </div>
      <div className="analysis-run-actions">
        <button
          type="button"
          className="btn btn-small"
          disabled={disabled}
          onClick={() => onLoad(run.runId)}
        >
          載入衍生結果
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={disabled}
          onClick={() => onCompare(run.runId)}
        >
          前後比較
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={disabled}
          onClick={() => onExport(run.runId, 'fif')}
        >
          匯出 FIF
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={disabled}
          onClick={() => onExport(run.runId, 'manifest')}
        >
          匯出 Manifest
        </button>
      </div>
    </li>
  )
}

export function EegAnalysisWorkbench(): React.JSX.Element {
  const files = useEegStore((s) => s.files)
  const activeFileId = useEegStore((s) => s.activeFileId)
  const t0 = useEegStore((s) => s.t0)
  const windowSec = useEegStore((s) => s.windowSec)
  const amplitudeUv = useEegStore((s) => s.amplitudeUv)
  const activeMeta = files.find((file) => file.fileId === activeFileId) ?? null

  const runtime = useEegAnalysisStore((s) => s.runtime)
  const runtimeLoading = useEegAnalysisStore((s) => s.runtimeLoading)
  const runtimeError = useEegAnalysisStore((s) => s.runtimeError)
  const source = useEegAnalysisStore((s) => s.source)
  const sourceLoading = useEegAnalysisStore((s) => s.sourceLoading)
  const sourceError = useEegAnalysisStore((s) => s.sourceError)
  const recipeDraft = useEegAnalysisStore((s) => s.recipeDraft)
  const recipeErrors = useEegAnalysisStore((s) => s.recipeErrors)
  const recipeSha256 = useEegAnalysisStore((s) => s.recipeSha256)
  const preview = useEegAnalysisStore((s) => s.preview)
  const jobs = useEegAnalysisStore((s) => s.jobs)
  const jobError = useEegAnalysisStore((s) => s.jobError)
  const runs = useEegAnalysisStore((s) => s.runs)
  const runsLoading = useEegAnalysisStore((s) => s.runsLoading)
  const runsError = useEegAnalysisStore((s) => s.runsError)
  const selectedRunId = useEegAnalysisStore((s) => s.selectedRunId)
  const selectedRunDetail = useEegAnalysisStore((s) => s.selectedRunDetail)
  const selectedRunLoading = useEegAnalysisStore((s) => s.selectedRunLoading)
  const selectedRunError = useEegAnalysisStore((s) => s.selectedRunError)
  const resultLoad = useEegAnalysisStore((s) => s.resultLoad)
  const compare = useEegAnalysisStore((s) => s.compare)
  const exportState = useEegAnalysisStore((s) => s.exportState)

  const refreshRuntime = useEegAnalysisStore((s) => s.refreshRuntime)
  const syncActiveSource = useEegAnalysisStore((s) => s.syncActiveSource)
  const addFilterStep = useEegAnalysisStore((s) => s.addFilterStep)
  const addAverageReferenceStep = useEegAnalysisStore((s) => s.addAverageReferenceStep)
  const updateStep = useEegAnalysisStore((s) => s.updateStep)
  const removeStep = useEegAnalysisStore((s) => s.removeStep)
  const moveStep = useEegAnalysisStore((s) => s.moveStep)
  const toggleExcludedChannel = useEegAnalysisStore((s) => s.toggleExcludedChannel)
  const validateDraft = useEegAnalysisStore((s) => s.validateDraft)
  const runPreview = useEegAnalysisStore((s) => s.runPreview)
  const startJob = useEegAnalysisStore((s) => s.startJob)
  const cancelJob = useEegAnalysisStore((s) => s.cancelJob)
  const retryJob = useEegAnalysisStore((s) => s.retryJob)
  const refreshJobs = useEegAnalysisStore((s) => s.refreshJobs)
  const refreshRuns = useEegAnalysisStore((s) => s.refreshRuns)
  const selectRun = useEegAnalysisStore((s) => s.selectRun)
  const loadRunResult = useEegAnalysisStore((s) => s.loadRunResult)
  const openCompare = useEegAnalysisStore((s) => s.openCompare)
  const refreshCompare = useEegAnalysisStore((s) => s.refreshCompare)
  const closeCompare = useEegAnalysisStore((s) => s.closeCompare)
  const exportRun = useEegAnalysisStore((s) => s.exportRun)
  const attachJobEvents = useEegAnalysisStore((s) => s.attachJobEvents)
  const detachJobEvents = useEegAnalysisStore((s) => s.detachJobEvents)

  useEffect(() => {
    attachJobEvents()
    return () => detachJobEvents()
  }, [attachJobEvents, detachJobEvents])

  useEffect(() => {
    void refreshRuntime()
    void refreshJobs()
    void refreshRuns()
  }, [refreshRuntime, refreshJobs, refreshRuns])

  useEffect(() => {
    void syncActiveSource(activeMeta)
  }, [activeMeta, syncActiveSource])

  useEffect(() => {
    if (!compare.active) return
    void refreshCompare()
  }, [compare.active, compare.runId, t0, windowSec, refreshCompare])

  const runtimeAvailable = runtime?.available === true
  const controlsDisabled = !runtimeAvailable || runtimeLoading || !source || sourceLoading || !source.sha256
  const localValidation = useMemo(
    () => (source ? buildRecipeFromDraft(source, recipeDraft) : null),
    [source, recipeDraft]
  )
  const liveErrors = localValidation && !localValidation.ok ? localValidation.errors : []
  const displayErrors = liveErrors.length > 0 ? liveErrors : recipeErrors
  const draftInvalid = !localValidation || !localValidation.ok
  const eegChannels = useMemo(
    () => source?.channels.filter((channel) => channel.type === 'eeg') ?? [],
    [source]
  )
  const validRuns = runs.filter((run) => run.valid && run.loadable)
  const invalidRuns = runs.filter((run) => !run.valid || !run.loadable)
  const activeJob = jobs.find((job) => job.jobId === useEegAnalysisStore.getState().activeJobId) ?? null
  const orderedJobs = [...jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt))

  return (
    <div className="eeg-analysis-workbench" aria-label="EEG 分析工作台">
      <header className="analysis-header">
        <h2>EEG 分析工作台</h2>
        <p className="analysis-disclaimer" role="note">
          研究分析用途，非臨床診斷。演算法輸出不等於臨床診斷。
        </p>
      </header>

      {!activeMeta ? (
        <div className="empty-state" role="status">
          <h3>請先開啟 EEG 檔案</h3>
          <p className="muted">分析工作台需要作用中的 EEG 檔案才能建立 Recipe、Preview 與正式 Run。</p>
        </div>
      ) : null}

      <section className="analysis-section" aria-label="作用中來源">
        <h3>作用中來源</h3>
        {!activeMeta ? (
          <p className="muted">尚未開啟 EEG 檔案。</p>
        ) : (
          <dl className="summary-list">
            <dt>檔名</dt>
            <dd>{activeMeta.name}</dd>
            <dt>格式</dt>
            <dd>{activeMeta.format}</dd>
            <dt>取樣率</dt>
            <dd>{activeMeta.sfreq} Hz</dd>
            <dt>來源 SHA-256</dt>
            <dd className="mono small break-all">
              {sourceLoading ? '計算中…' : source?.sha256 || sourceError || '尚未取得'}
            </dd>
            <dt>通道數</dt>
            <dd>{activeMeta.nChannels}</dd>
            <dt>長度</dt>
            <dd>{activeMeta.durationSec.toFixed(2)} 秒</dd>
          </dl>
        )}
        {sourceError ? (
          <div className="error-box" role="alert">
            來源資訊取得失敗：{sourceError}
          </div>
        ) : null}
      </section>

      {runtime && !runtime.available ? (
        <div className="error-box analysis-runtime-unavailable" role="alert">
          <strong>分析執行環境不可用</strong>
          <p>{runtime.message ?? runtimeError ?? '找不到可用的 Python 或必要套件'}</p>
          {runtime.guidance ? <p className="small">{runtime.guidance}</p> : null}
          <p className="small">Preview 與正式 Run 已停用；既有離線 EEG 波形與 PSD 仍可使用。</p>
        </div>
      ) : null}
      {runtimeError && !runtime ? (
        <div className="error-box" role="alert">
          {runtimeError}
        </div>
      ) : null}

      <section className="analysis-section" aria-label="Recipe 編輯">
        <h3>Recipe 步驟</h3>
        <div className="analysis-add-buttons">
          {FILTER_PRESETS.map(({ preset, label }) => (
            <button
              key={preset}
              type="button"
              className="btn btn-small"
              onClick={() => addFilterStep(preset)}
            >
              新增 {label}
            </button>
          ))}
          <button type="button" className="btn btn-small" onClick={() => addAverageReferenceStep()}>
            新增 Average Reference
          </button>
        </div>
        {recipeDraft.steps.length === 0 ? (
          <p className="muted small">尚未新增任何分析步驟。</p>
        ) : (
          <ol className="analysis-steps">
            {recipeDraft.steps.map((step, index) => (
              <li key={step.id} className="analysis-step-row" data-step-id={step.id}>
                <div className="analysis-step-head">
                  <span className="small">步驟 {index + 1}</span>
                  <span className="mono small">{step.op}</span>
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={index === 0}
                    onClick={() => moveStep(step.id, -1)}
                  >
                    上移
                  </button>
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={index === recipeDraft.steps.length - 1}
                    onClick={() => moveStep(step.id, 1)}
                  >
                    下移
                  </button>
                  <button type="button" className="btn btn-small" onClick={() => removeStep(step.id)}>
                    移除
                  </button>
                </div>
                {step.op === 'filter' ? (
                  <div className="analysis-step-fields">
                    <label className="field-inline">
                      <span>Filter 模式</span>
                      <select
                        aria-label={`步驟 ${index + 1} Filter 模式`}
                        value={step.preset ?? 'band_pass'}
                        onChange={(e) => updateStep(step.id, { preset: e.target.value as FilterPreset })}
                      >
                        <option value="high_pass">High-pass</option>
                        <option value="low_pass">Low-pass</option>
                        <option value="band_pass">Band-pass</option>
                        <option value="notch">Notch</option>
                      </select>
                    </label>
                    {step.preset === 'high_pass' || step.preset === 'band_pass' ? (
                      <label className="field-inline">
                        <span>High-pass (Hz)</span>
                        <input
                          type="number"
                          aria-label={`步驟 ${index + 1} High-pass (Hz)`}
                          step="0.1"
                          value={step.highPassHz ?? ''}
                          onChange={(e) => updateStep(step.id, { highPassHz: e.target.value })}
                        />
                      </label>
                    ) : null}
                    {step.preset === 'low_pass' || step.preset === 'band_pass' ? (
                      <label className="field-inline">
                        <span>Low-pass (Hz)</span>
                        <input
                          type="number"
                          aria-label={`步驟 ${index + 1} Low-pass (Hz)`}
                          step="0.1"
                          value={step.lowPassHz ?? ''}
                          onChange={(e) => updateStep(step.id, { lowPassHz: e.target.value })}
                        />
                      </label>
                    ) : null}
                    {step.preset === 'notch' ? (
                      <label className="field-inline">
                        <span>Notch (Hz，逗號分隔)</span>
                        <input
                          type="text"
                          aria-label={`步驟 ${index + 1} Notch (Hz，逗號分隔)`}
                          value={step.notchHz ?? ''}
                          onChange={(e) => updateStep(step.id, { notchHz: e.target.value })}
                        />
                      </label>
                    ) : null}
                  </div>
                ) : (
                  <p className="muted small">
                    Average Reference：僅使用未排除的 EEG 通道計算平均並扣除；不內插、不偵測壞通道。
                  </p>
                )}
              </li>
            ))}
          </ol>
        )}
        {displayErrors.length > 0 ? (
          <div className="error-box analysis-recipe-errors" role="alert">
            <strong>Recipe 驗證錯誤</strong>
            <ul>
              {displayErrors.map((error, index) => (
                <li key={`${error.field}-${index}`}>
                  {error.field ? `${error.field}：` : ''}
                  <span>{error.message}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="analysis-recipe-actions">
          <button type="button" className="btn btn-small" onClick={() => validateDraft()}>
            驗證 Recipe
          </button>
          <span className="analysis-hash-line" aria-label="Python recipe_sha256">
            Python recipe_sha256：
            <span className="mono small break-all">{recipeSha256 ?? '尚未由 Python 驗證'}</span>
          </span>
        </div>
      </section>

      <section className="analysis-section" aria-label="人工排除 EEG 通道">
        <h3>人工排除 EEG 通道</h3>
        <p className="muted small">
          僅列出 EEG 類型通道；標示為人工排除，不進行自動壞通道偵測或內插，輸出保留原通道數值（不參與 Filter 與 Average Reference）。
        </p>
        {!source ? (
          <p className="muted small">尚未綁定來源。</p>
        ) : eegChannels.length === 0 ? (
          <p className="muted small">來源沒有 EEG 通道。</p>
        ) : (
          <ul className="analysis-excluded-list">
            {eegChannels.map((channel) => {
              const checked = recipeDraft.excludedChannels.includes(channel.name)
              return (
                <li key={channel.name}>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      aria-label={`排除通道 ${channel.name}`}
                      checked={checked}
                      onChange={() => toggleExcludedChannel(channel.name)}
                    />
                    <span>{channel.name}</span>
                    <span className="muted small">
                      {checked ? '已排除（不內插、不參與運算、保留原值）' : '參與 EEG 處理'}
                    </span>
                  </label>
                </li>
              )
            })}
          </ul>
        )}
        {recipeDraft.excludedChannels.length > 0 ? (
          <p className="small">
            排除通道：{recipeDraft.excludedChannels.join('、')}（不內插；非 EEG 通道不列入）
          </p>
        ) : null}
      </section>

      <section className="analysis-section" aria-label="Preview 與正式 Run">
        <div className="analysis-run-buttons">
          <button
            type="button"
            className="btn"
            disabled={controlsDisabled || draftInvalid || preview.loading}
            onClick={() => void runPreview()}
          >
            {preview.loading ? 'Preview 執行中…' : 'Preview（非正式）'}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={controlsDisabled || draftInvalid}
            onClick={() => void startJob()}
          >
            執行正式分析（Run）
          </button>
        </div>
        {jobError ? (
          <div className="error-box" role="alert">
            {jobError}
          </div>
        ) : null}

        <div className="analysis-preview" role="region" aria-label="Preview 非正式結果">
          <h3>Preview 結果</h3>
          <p className="analysis-preview-badge" role="note">
            Preview（非正式結果）：不會寫入正式 Run 歷史、Run Manifest 或完成 audit。
          </p>
          {preview.loading ? <p role="status">Preview 執行中…</p> : null}
          {preview.error ? (
            <div className="error-box" role="alert">
              Preview 失敗：{preview.error}
            </div>
          ) : null}
          {preview.result ? (
            <div className="analysis-preview-result">
              <p className="small">
                狀態：Preview（非正式） · Recipe SHA-256：
                <span className="mono small">{preview.result.recipe_sha256}</span>
              </p>
              {preview.result.boundary_limited ? (
                <div className="warning-box" role="status">
                  邊界限制：來源於
                  {preview.result.boundary_sides.includes('start') ? '開頭' : ''}
                  {preview.result.boundary_sides.length > 1 ? '與' : ''}
                  {preview.result.boundary_sides.includes('end') ? '結尾' : ''}
                  無法提供足夠 padding，結果不代表等同完整正式 Run。
                  （前 padding {preview.result.padding_before_samples} samples、後 padding{' '}
                  {preview.result.padding_after_samples} samples）
                </div>
              ) : null}
              <dl className="summary-list">
                <dt>目標區間</dt>
                <dd>
                  {preview.result.target_range.t0.toFixed(2)} – {preview.result.target_range.t1.toFixed(2)} 秒
                </dd>
                <dt>讀取區間</dt>
                <dd>
                  {preview.result.read_range.t0.toFixed(2)} – {preview.result.read_range.t1.toFixed(2)} 秒
                </dd>
                <dt>前 padding samples</dt>
                <dd>{preview.result.padding_before_samples}</dd>
                <dt>後 padding samples</dt>
                <dd>{preview.result.padding_after_samples}</dd>
                <dt>通道數</dt>
                <dd>{preview.result.channels.length}</dd>
                <dt>來源 SHA-256</dt>
                <dd className="mono small break-all">{preview.result.input_sha256}</dd>
              </dl>
            </div>
          ) : (
            <p className="muted small">尚無 Preview 結果。</p>
          )}
        </div>
      </section>

      <section className="analysis-section" aria-label="正式分析 Jobs">
        <div className="section-heading">
          <h3>正式分析 Jobs</h3>
          {activeJob ? <span className="muted small">目前 Job：{activeJob.jobId}</span> : null}
        </div>
        {orderedJobs.length === 0 ? (
          <p className="muted small">尚無正式分析 Job。</p>
        ) : (
          <ul className="analysis-job-list">
            {orderedJobs.map((job) => (
              <JobRow
                key={job.jobId}
                job={job}
                runtimeAvailable={runtimeAvailable}
                onCancel={(id) => void cancelJob(id)}
                onRetry={(id) => void retryJob(id)}
              />
            ))}
          </ul>
        )}
      </section>

      <section className="analysis-section" aria-label="本機 Run 歷史">
        <div className="section-heading">
          <h3>本機 Run 歷史</h3>
          <button type="button" className="btn btn-small" onClick={() => void refreshRuns()}>
            重新整理歷史
          </button>
        </div>
        {runsLoading ? <p role="status">載入歷史中…</p> : null}
        {runsError ? (
          <div className="error-box" role="alert">
            歷史載入失敗：{runsError}
          </div>
        ) : null}
        {validRuns.length === 0 && invalidRuns.length === 0 && !runsLoading ? (
          <p className="muted small">尚無已發布 Run。</p>
        ) : null}
        {validRuns.length > 0 ? (
          <ul className="analysis-run-list">
            {validRuns.map((run) => (
              <RunRow
                key={run.runId}
                run={run}
                selected={selectedRunId === run.runId}
                disabled={false}
                onSelect={(id) => void selectRun(id)}
                onLoad={(id) => void loadRunResult(id)}
                onCompare={(id) => void openCompare(id)}
                onExport={(id, kind) => void exportRun(id, kind)}
              />
            ))}
          </ul>
        ) : null}
        {invalidRuns.length > 0 ? (
          <div className="analysis-invalid-runs">
            <h4>未通過驗證的 Run（不可載入）</h4>
            <ul>
              {invalidRuns.map((run) => (
                <li key={run.runId} role="alert">
                  {run.runId}：{run.errorMessage ?? run.errorCode ?? '驗證失敗'}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {resultLoad.error ? (
          <div className="error-box" role="alert">
            載入衍生結果失敗：{resultLoad.error}
          </div>
        ) : null}
        {resultLoad.loading ? <p role="status">載入衍生結果中…</p> : null}
        {resultLoad.loaded ? (
          <p className="small">
            已載入衍生結果：{resultLoad.loaded.meta?.name ?? resultLoad.loaded.path}
            （原始檔案仍保留於 EEG 檔案清單，可切換）
          </p>
        ) : null}

        {selectedRunLoading ? <p role="status">載入 Manifest 中…</p> : null}
        {selectedRunError ? (
          <div className="error-box" role="alert">
            {selectedRunError}
          </div>
        ) : null}
        {selectedRunDetail?.loadable && selectedRunDetail.manifest ? (
          <div className="analysis-manifest-summary" aria-label="Run Manifest 摘要">
            <h4>Run Manifest 摘要</h4>
            <dl className="summary-list">
              <dt>Run ID</dt>
              <dd className="mono small">{selectedRunDetail.manifest.run_id}</dd>
              <dt>狀態</dt>
              <dd>{selectedRunDetail.manifest.status}</dd>
              <dt>Recipe SHA-256</dt>
              <dd className="mono small break-all">{selectedRunDetail.manifest.recipe_sha256}</dd>
              <dt>Input SHA-256</dt>
              <dd className="mono small break-all">{selectedRunDetail.manifest.input.sha256}</dd>
              <dt>環境</dt>
              <dd className="small">
                Python {selectedRunDetail.manifest.environment.python} · MNE {selectedRunDetail.manifest.environment.mne} · NumPy{' '}
                {selectedRunDetail.manifest.environment.numpy} · SciPy {selectedRunDetail.manifest.environment.scipy} · Matplotlib{' '}
                {selectedRunDetail.manifest.environment.matplotlib} · {selectedRunDetail.manifest.environment.platform} · App{' '}
                {selectedRunDetail.manifest.environment.app_version}
              </dd>
              <dt>Participating channels</dt>
              <dd className="small">
                {selectedRunDetail.manifest.channels.participating.length > 0
                  ? selectedRunDetail.manifest.channels.participating.join('、')
                  : '（無）'}
              </dd>
              <dt>Excluded channels</dt>
              <dd className="small">
                {selectedRunDetail.manifest.channels.excluded.length > 0
                  ? selectedRunDetail.manifest.channels.excluded.join('、')
                  : '（無）'}
              </dd>
              <dt>Ignored channels</dt>
              <dd className="small">
                {selectedRunDetail.manifest.channels.ignored.length > 0
                  ? selectedRunDetail.manifest.channels.ignored.join('、')
                  : '（無）'}
              </dd>
              <dt>Annotations 摘要</dt>
              <dd className="small">
                數量 {selectedRunDetail.manifest.annotations_summary.count} · hash{' '}
                <span className="mono small break-all">{selectedRunDetail.manifest.annotations_summary.sha256}</span>
              </dd>
              <dt>Artifacts</dt>
              <dd className="small">
                {selectedRunDetail.manifest.artifacts.map((artifact) => (
                  <div key={artifact.role} className="mono small break-all">
                    {artifact.role} · {artifact.format} · {artifact.size_bytes} bytes · {artifact.sha256}
                  </div>
                ))}
              </dd>
              <dt>來源分類</dt>
              <dd className="small">
                {selectedRunDetail.manifest.classification.source_trust} /{' '}
                {selectedRunDetail.manifest.classification.privacy_classification} /{' '}
                {selectedRunDetail.manifest.classification.distribution}
              </dd>
            </dl>
          </div>
        ) : null}

        {exportState.error ? (
          <div className="error-box" role="alert">
            匯出失敗：{exportState.error}
          </div>
        ) : null}
        {exportState.lastPath ? (
          <p className="small" role="status">
            已匯出（{exportState.lastKind === 'fif' ? '衍生 FIF' : 'Manifest'}）：{exportState.lastPath}
          </p>
        ) : null}
        {exportState.canceled ? <p className="muted small">已取消匯出。</p> : null}
      </section>

      {compare.active ? (
        <section className="analysis-section analysis-compare" aria-label="前後波形比較">
          <div className="section-heading">
            <h3>前後波形比較</h3>
            <button type="button" className="btn btn-small" onClick={() => closeCompare()}>
              關閉比較
            </button>
          </div>
          <p className="muted small">
            相同時間窗（{compare.t0.toFixed(2)} – {compare.t1.toFixed(2)} 秒）與振幅刻度（{amplitudeUv} µV）；並列標示原始與衍生。
          </p>
          {compare.loading ? <p role="status">比較訊號載入中…</p> : null}
          {compare.error ? (
            <div className="error-box" role="alert">
              比較失敗：{compare.error}
            </div>
          ) : null}
          <div className="analysis-compare-grid">
            <CompareCanvas
              label="原始"
              meta={compare.originalMeta}
              signal={compare.originalSignal}
              t0={compare.t0}
              t1={compare.t1}
              amplitudeUv={amplitudeUv}
            />
            <CompareCanvas
              label="衍生"
              meta={compare.derivedMeta}
              signal={compare.derivedSignal}
              t0={compare.t0}
              t1={compare.t1}
              amplitudeUv={amplitudeUv}
            />
          </div>
        </section>
      ) : null}
    </div>
  )
}

export function analysisStatusText(status: AnalysisJobStatus): string {
  return statusText(status)
}

export function analysisStatusTerminal(status: AnalysisJobStatus): boolean {
  return isTerminal(status)
}

export function analysisSourceLabel(meta: EegMetadata | null, sha256: string): string {
  if (!meta) return '尚未開啟 EEG 檔案'
  return `${meta.name} · ${sha256}`
}

// Keep getMia referenced for renderer security tests (no direct fetch/spawn).
void getMia

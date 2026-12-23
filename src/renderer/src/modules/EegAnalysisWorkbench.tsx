import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  AnalysisJob,
  AnalysisJobStatus,
  AnalysisRunSummary
} from '../../../shared/analysis'
import type { EegMetadata, EegSignalResult } from '../../../shared/types'
import { formatDateTime, formatMs, getMia } from '../lib/mia'
import { eegChannelTooltip } from '../lib/eeg-channel-info'
import { drawEegWaveforms, eegCanvasHeight, EEG_ROW_HEIGHT } from '../lib/eeg-draw'
import { useEegStore } from '../store/eeg-store'
import { EegAdvancedPanel } from './EegAdvancedPanel'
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

function MontageSummary({ result }: { result: Record<string, unknown> }): React.JSX.Element {
  const positions2d =
    result.positions_2d && typeof result.positions_2d === 'object'
      ? (result.positions_2d as Record<string, unknown>)
      : {}
  const points = Object.entries(positions2d)
    .map(([name, value]) => {
      if (!Array.isArray(value) || value.length < 2) return null
      const x = Number(value[0])
      const y = Number(value[1])
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null
      return { name, x, y }
    })
    .filter((item): item is { name: string; x: number; y: number } => item !== null)
  const xs = points.map((point) => point.x)
  const ys = points.map((point) => point.y)
  const minX = Math.min(...xs, 0)
  const maxX = Math.max(...xs, 0)
  const minY = Math.min(...ys, 0)
  const maxY = Math.max(...ys, 0)
  const spanX = Math.max(maxX - minX, 1e-6)
  const spanY = Math.max(maxY - minY, 1e-6)
  const mapPoint = (point: { x: number; y: number }): { cx: number; cy: number } => ({
    cx: 24 + ((point.x - minX) / spanX) * 232,
    cy: 18 + ((point.y - minY) / spanY) * 124
  })
  const missing = Array.isArray(result.missing_channels)
    ? result.missing_channels.filter((item): item is string => typeof item === 'string')
    : []
  return (
    <div className="analysis-montage" aria-label="Montage 電極座標摘要">
      <p className="small">
        Montage：{String(result.montage ?? '—')} · 可用 {points.length} 通道 · SHA-256{' '}
        <span className="mono small">{String(result.coordinate_sha256 ?? '').slice(0, 16)}…</span>
      </p>
      {points.length > 0 ? (
        <svg
          className="analysis-montage-map"
          viewBox="0 0 280 160"
          role="img"
          aria-label="電極座標 2D 分布"
          data-tooltip="Montage 電極座標 2D 分布：藍點為標準 montage 對應到的 EEG 通道位置"
        >
          <rect x="2" y="2" width="276" height="156" rx="12" fill="none" stroke="#2a3a48" />
          {points.map((point) => {
            const mapped = mapPoint(point)
            return (
              <g key={point.name}>
                <circle cx={mapped.cx} cy={mapped.cy} r="5" fill="#6cc7ff" />
                <text x={mapped.cx + 7} y={mapped.cy + 3} fontSize="10" fill="currentColor">
                  {point.name}
                </text>
              </g>
            )
          })}
        </svg>
      ) : null}
      {missing.length > 0 ? (
        <p className="muted small" role="status">
          缺少座標（不自動猜測）：{missing.join('、')}
        </p>
      ) : (
        <p className="muted small">所有 EEG 通道皆對應到標準 montage 座標。</p>
      )}
    </div>
  )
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
      <canvas
        ref={canvasRef}
        className="eeg-canvas"
        role="img"
        aria-label={`${label}波形畫布`}
        data-tooltip={`${label}波形畫布：與另一側使用相同時間窗與振幅刻度，方便比較前後處理差異`}
      />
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
            data-tooltip="取消分析 Job：停止目前排隊或執行中的分析工作並清理暫存檔"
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
            data-tooltip="重試分析 Job：以相同 Recipe 與來源重新建立分析工作"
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
          data-tooltip="檢視 Manifest：顯示此 Run 的 Recipe／Input SHA-256、環境版本、通道與產物資訊"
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
          data-tooltip="載入衍生結果：將此 Run 的衍生 FIF 載入 EEG Viewer 檢視（原始檔仍保留）"
          onClick={() => onLoad(run.runId)}
        >
          載入衍生結果
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={disabled}
          data-tooltip="前後比較：並列比較原始波形與此 Run 衍生波形（相同時間窗與振幅刻度）"
          onClick={() => onCompare(run.runId)}
        >
          前後比較
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={disabled}
          data-tooltip="匯出 FIF：將此 Run 的衍生雙精度 FIF 另存到本機"
          onClick={() => onExport(run.runId, 'fif')}
        >
          匯出 FIF
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={disabled}
          data-tooltip="匯出 Manifest：將此 Run 的 Run Manifest JSON 另存到本機"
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
  const foundationTool = useEegAnalysisStore((s) => s.foundationTool)

  const refreshRuntime = useEegAnalysisStore((s) => s.refreshRuntime)
  const syncActiveSource = useEegAnalysisStore((s) => s.syncActiveSource)
  const addFilterStep = useEegAnalysisStore((s) => s.addFilterStep)
  const addAverageReferenceStep = useEegAnalysisStore((s) => s.addAverageReferenceStep)
  const addResampleStep = useEegAnalysisStore((s) => s.addResampleStep)
  const addBipolarReferenceStep = useEegAnalysisStore((s) => s.addBipolarReferenceStep)
  const addReferenceChannelsStep = useEegAnalysisStore((s) => s.addReferenceChannelsStep)
  const addInterpolateBadsStep = useEegAnalysisStore((s) => s.addInterpolateBadsStep)
  const addWaveletDenoiseStep = useEegAnalysisStore((s) => s.addWaveletDenoiseStep)
  const addRegressReferenceStep = useEegAnalysisStore((s) => s.addRegressReferenceStep)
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
  const runFoundationTool = useEegAnalysisStore((s) => s.runFoundationTool)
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

  const [confirmedBadSelection, setConfirmedBadSelection] = useState<string[]>([])

  useEffect(() => {
    setConfirmedBadSelection([])
  }, [activeMeta?.fileId, activeMeta?.path])

  const foundationToolData =
    foundationTool.result && foundationTool.result.result
      ? foundationTool.result.result
      : null
  const qualityBadChannels = useMemo(() => {
    if (foundationTool.result?.operation !== 'quality' || !foundationToolData) return []
    const raw = foundationToolData.bad_channels
    if (!Array.isArray(raw)) return []
    return raw
      .map((item) => {
        if (item && typeof item === 'object') {
          const record = item as Record<string, unknown>
          if (typeof record.name !== 'string') return null
          const reasons = Array.isArray(record.reasons)
            ? record.reasons.filter((reason): reason is string => typeof reason === 'string')
            : []
          return { name: record.name, reasons }
        }
        return typeof item === 'string' ? { name: item, reasons: [] } : null
      })
      .filter((item): item is { name: string; reasons: string[] } => item !== null)
  }, [foundationTool.result, foundationToolData])
  const foundationResult = foundationTool.result
  const qualitySummary =
    foundationToolData && typeof foundationToolData === 'object'
      ? (foundationToolData as { summary?: { bad_count?: unknown; good_count?: unknown } }).summary
      : undefined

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
              data-tooltip={`新增 ${label} 濾波步驟：${label === 'high_pass' ? '保留高於截止頻率的訊號' : label === 'low_pass' ? '保留低於截止頻率的訊號' : label === 'band_pass' ? '保留指定頻帶內的訊號' : '移除指定頻率的窄帶干擾（如 50/60 Hz）'}`}
              onClick={() => addFilterStep(preset)}
            >
              新增 {label}
            </button>
          ))}
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="新增 Average Reference：以所有未排除 EEG 通道的平均值作為共同參考"
            onClick={() => addAverageReferenceStep()}
          >
            新增 Average Reference
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="新增 Resample：將訊號重新取樣到指定取樣率（Hz）"
            onClick={() => addResampleStep()}
          >
            新增 Resample
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="新增 Bipolar Reference：以電極配對（A-B）差值作為參考"
            onClick={() => addBipolarReferenceStep()}
          >
            新增 Bipolar Reference
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="新增 Channel Reference：以指定通道作為參考電極"
            onClick={() => addReferenceChannelsStep()}
          >
            新增 Channel Reference
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="新增壞通道內插：以 regression 或 nearest mean 補償人工確認的壞通道"
            onClick={() => addInterpolateBadsStep()}
          >
            新增壞通道內插
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="新增 Wavelet 去噪：以小波閾值抑制雜訊（研究性前處理）"
            onClick={() => addWaveletDenoiseStep()}
          >
            新增 Wavelet 去噪
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="新增 Regression 去噪：以指定參考通道做線性回歸並扣除其貢獻"
            onClick={() => addRegressReferenceStep()}
          >
            新增 Regression 去噪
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
                    data-tooltip="上移：將此 Recipe 步驟往前移動，改變實際套用順序"
                    onClick={() => moveStep(step.id, -1)}
                  >
                    上移
                  </button>
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={index === recipeDraft.steps.length - 1}
                    data-tooltip="下移：將此 Recipe 步驟往後移動，改變實際套用順序"
                    onClick={() => moveStep(step.id, 1)}
                  >
                    下移
                  </button>
                  <button
                    type="button"
                    className="btn btn-small"
                    data-tooltip="移除：從 Recipe 移除此步驟（不會修改原始 EEG 檔案）"
                    onClick={() => removeStep(step.id)}
                  >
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
                ) : step.op === 'resample' ? (
                  <p className="muted small">
                    重取樣：
                    <input
                      type="number"
                      aria-label={`步驟 ${index + 1} 目標取樣率 (Hz)`}
                      value={step.targetSfreqHz ?? ''}
                      onChange={(e) => updateStep(step.id, { targetSfreqHz: e.target.value })}
                    />
                  </p>
                ) : step.op === 'reference' ? (
                  <div className="analysis-step-fields">
                    <label className="field-inline">
                      <span>Reference 模式</span>
                      <select
                        aria-label={`步驟 ${index + 1} Reference 模式`}
                        value={step.referenceType ?? 'bipolar'}
                        onChange={(e) =>
                          updateStep(step.id, {
                            referenceType: e.target.value as 'average' | 'channels' | 'bipolar'
                          })
                        }
                      >
                        <option value="bipolar">Bipolar</option>
                        <option value="channels">Channels</option>
                        <option value="average">Average</option>
                      </select>
                    </label>
                    {step.referenceType === 'channels' ? (
                      <label className="field-inline">
                        <span>參考通道（逗號分隔）</span>
                        <input
                          type="text"
                          aria-label={`步驟 ${index + 1} 參考通道`}
                          value={step.referenceChannels ?? ''}
                          onChange={(e) => updateStep(step.id, { referenceChannels: e.target.value })}
                        />
                      </label>
                    ) : step.referenceType === 'bipolar' || step.referenceType === undefined ? (
                      <label className="field-inline">
                        <span>Bipolar 配對（A-B，逗號分隔）</span>
                        <input
                          type="text"
                          aria-label={`步驟 ${index + 1} Bipolar 配對`}
                          value={step.bipolarPairs ?? ''}
                          onChange={(e) => updateStep(step.id, { bipolarPairs: e.target.value })}
                        />
                      </label>
                    ) : null}
                  </div>
                ) : step.op === 'interpolate_bads' ? (
                  <div className="analysis-step-fields">
                    <label className="field-inline">
                      <span>壞通道（逗號分隔）</span>
                      <input
                        type="text"
                        aria-label={`步驟 ${index + 1} 壞通道內插通道`}
                        value={step.badChannels ?? ''}
                        onChange={(e) => updateStep(step.id, { badChannels: e.target.value })}
                      />
                    </label>
                    <label className="field-inline">
                      <span>內插方法</span>
                      <select
                        aria-label={`步驟 ${index + 1} 內插方法`}
                        value={step.interpolationMethod ?? 'regression'}
                        onChange={(e) =>
                          updateStep(step.id, {
                            interpolationMethod: e.target.value as 'regression' | 'nearest_mean'
                          })
                        }
                      >
                        <option value="regression">Regression</option>
                        <option value="nearest_mean">Nearest mean</option>
                      </select>
                    </label>
                  </div>
                ) : step.op === 'wavelet_denoise' ? (
                  <p className="muted small">
                    Wavelet level：
                    <input
                      type="number"
                      aria-label={`步驟 ${index + 1} Wavelet level`}
                      min={1}
                      max={16}
                      value={step.waveletLevel ?? ''}
                      onChange={(e) => updateStep(step.id, { waveletLevel: e.target.value })}
                    />
                  </p>
                ) : step.op === 'regress_reference' ? (
                  <p className="muted small">
                    參考通道（逗號分隔）：
                    <input
                      type="text"
                      aria-label={`步驟 ${index + 1} Regression 參考通道`}
                      value={step.regressionRefs ?? ''}
                      onChange={(e) => updateStep(step.id, { regressionRefs: e.target.value })}
                    />
                  </p>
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
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="驗證 Recipe：由 Python worker 檢查步驟參數並計算 recipe_sha256"
            onClick={() => validateDraft()}
          >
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
                      data-tooltip={`排除通道 ${channel.name}：${eegChannelTooltip(channel.name, channel.type, channel.unit)}；排除後不參與 Filter 與 Average Reference，也不內插`}
                      onChange={() => toggleExcludedChannel(channel.name)}
                    />
                    <span data-tooltip={eegChannelTooltip(channel.name, channel.type, channel.unit)}>
                      {channel.name}
                    </span>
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

      <section className="analysis-section" aria-label="B1/B2 研究工具">
        <h3>B1/B2 研究工具</h3>
        <p className="muted small">
          唯讀預覽目前來源的通道品質、Epochs、ICA 元件檢視、ASR 與 EMD 摘要；僅供研究與分析流程檢視，非臨床診斷，不改寫原始檔。
        </p>
        <div className="analysis-add-buttons">
          <button
            type="button"
            className="btn btn-small"
            disabled={foundationTool.loading || !activeMeta}
            data-tooltip="通道品質報告：檢查各通道振幅、平坦度、雜訊等品質指標並列出建議壞通道"
            onClick={() => void runFoundationTool('quality')}
          >
            通道品質報告
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={foundationTool.loading || !activeMeta}
            data-tooltip="Epochs 摘要：依事件註記切分 0–4 秒 epochs 並回傳 trial 數與 shape"
            onClick={() => void runFoundationTool('epochs', { tminSec: 0, tmaxSec: 4 })}
          >
            Epochs 摘要
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={foundationTool.loading || !activeMeta}
            data-tooltip="ICA 元件檢視：對前 30 秒訊號執行 FastICA 並列出元件統計與偽跡候選"
            onClick={() => void runFoundationTool('ica', { maxSeconds: 30 })}
          >
            ICA 元件檢視
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={foundationTool.loading || !activeMeta}
            data-tooltip="ASR 摘要：以 ASR（Artifact Subspace Reconstruction）估計偽跡子空間摘要"
            onClick={() => void runFoundationTool('asr', { calibrationSeconds: 10 })}
          >
            ASR 摘要
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={foundationTool.loading || !activeMeta}
            data-tooltip="EMD 摘要：經驗模態分解前 256 samples，回傳 IMF 數量與能量摘要"
            onClick={() => void runFoundationTool('emd', { maxSamples: 256 })}
          >
            EMD 摘要
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={foundationTool.loading || !activeMeta}
            data-tooltip="Montage 電極座標：載入 standard_1005 電極 2D 座標並標示缺少座標的通道"
            onClick={() => void runFoundationTool('montage', { montage: 'standard_1005' })}
          >
            Montage 電極座標
          </button>
        </div>
        {foundationTool.loading ? (
          <p className="muted small" role="status">
            B1/B2 工具執行中（{foundationTool.operation}）…
          </p>
        ) : null}
        {foundationTool.error ? (
          <div className="error-box" role="alert">
            B1/B2 工具失敗：{foundationTool.error}
          </div>
        ) : null}
        {foundationResult ? (
          <div className="analysis-foundation-result" aria-label="B1/B2 工具結果">
            <p className="small">
              {foundationResult.operation} · {foundationResult.tool_version} ·{' '}
              {foundationResult.channel_count} channels @ {foundationResult.sfreq} Hz
            </p>
            <p className="muted small">{foundationResult.disclaimer}</p>
            {foundationResult.operation === 'quality' ? (
              <div aria-label="通道品質與人工壞通道確認">
                <p className="small">
                  自動品質檢查：bad {String(qualitySummary?.bad_count ?? '—')}／good{' '}
                  {String(qualitySummary?.good_count ?? '—')}。以下僅為建議，需人工勾選確認才會加入壞通道內插步驟。
                </p>
                {qualityBadChannels.length === 0 ? (
                  <p className="muted small">未偵測到自動品質警示通道。</p>
                ) : (
                  <ul className="analysis-excluded-list">
                    {qualityBadChannels.map((channel) => {
                      const checked = confirmedBadSelection.includes(channel.name)
                      return (
                        <li key={channel.name}>
                          <label className="checkbox-row">
                            <input
                              type="checkbox"
                              aria-label={`人工確認壞通道 ${channel.name}`}
                              checked={checked}
                              data-tooltip={`人工確認壞通道 ${channel.name}：${eegChannelTooltip(channel.name)}；勾選後可加入壞通道內插步驟`}
                              onChange={() =>
                                setConfirmedBadSelection((current) =>
                                  current.includes(channel.name)
                                    ? current.filter((name) => name !== channel.name)
                                    : [...current, channel.name]
                                )
                              }
                            />
                            <span data-tooltip={eegChannelTooltip(channel.name)}>{channel.name}</span>
                            <span className="muted small">
                              {channel.reasons.length > 0 ? channel.reasons.join('、') : '品質警示'}
                            </span>
                          </label>
                        </li>
                      )
                    })}
                  </ul>
                )}
                <div className="form-actions">
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={confirmedBadSelection.length === 0}
                    data-tooltip="以人工確認壞通道新增內插步驟：將勾選的壞通道加入 interpolate_bads Recipe 步驟"
                    onClick={() => {
                      addInterpolateBadsStep(confirmedBadSelection.join(','))
                      setConfirmedBadSelection([])
                    }}
                  >
                    以人工確認壞通道新增內插步驟
                  </button>
                </div>
              </div>
            ) : foundationResult.operation === 'montage' && foundationToolData ? (
              <MontageSummary result={foundationToolData} />
            ) : (
              <pre className="mono small analysis-foundation-json">
                {JSON.stringify(foundationResult.result, null, 2)}
              </pre>
            )}
          </div>
        ) : null}
      </section>

      <EegAdvancedPanel />

      <section className="analysis-section" aria-label="Preview 與正式 Run">
        <div className="analysis-run-buttons">
          <button
            type="button"
            className="btn"
            disabled={controlsDisabled || draftInvalid || preview.loading}
            data-tooltip="Preview（非正式）：先以目前 Recipe 試算波形與摘要，不寫入正式 Run 歷史或 Manifest"
            onClick={() => void runPreview()}
          >
            {preview.loading ? 'Preview 執行中…' : 'Preview（非正式）'}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={controlsDisabled || draftInvalid}
            data-tooltip="執行正式分析（Run）：建立 FIFO 分析 Job，完成後原子發布衍生 FIF 與 Run Manifest"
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
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="重新整理歷史：重新掃描本機已發布的 Run Manifest 與衍生結果"
            onClick={() => void refreshRuns()}
          >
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
            <button
              type="button"
              className="btn btn-small"
              data-tooltip="關閉比較：結束原始與衍生波形的前後比較面板"
              onClick={() => closeCompare()}
            >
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

import { useEffect, useMemo, useRef, useState } from 'react'
import type { PyTorchEvaluationReport } from '../../../shared/types'
import { formatDateTime } from '../lib/mia'
import {
  describeTrainingConfig,
  formatDurationMs,
  formatPercent,
  formatScore,
  isActiveTrainingJob,
  parseOptionalPositiveInt,
  shortSha
} from '../lib/pytorch-workbench'
import { useAppStore } from '../store/app-store'
import { usePyTorchStore } from '../store/pytorch-store'
import { useHoverTooltip } from '../components/HoverTooltip'
import { PyTorchExperimentsPanel } from './PyTorchExperimentsPanel'
import { PyTorchLifecyclePanel } from './PyTorchLifecyclePanel'
import { PyTorchRuntimePanel } from './PyTorchRuntimePanel'

function metricPercent(report: PyTorchEvaluationReport, name: string): string {
  const metric = report.metrics.find((item) => item.name === name)
  return formatScore(typeof metric?.value === 'number' ? metric.value : undefined)
}

function metricValue(report: PyTorchEvaluationReport, name: string): number | null {
  const metric = report.metrics.find((item) => item.name === name)
  return typeof metric?.value === 'number' ? metric.value : null
}

function CalibrationChart({
  calibration
}: {
  calibration: NonNullable<PyTorchEvaluationReport['calibration']>
}): React.JSX.Element {
  const width = 320
  const height = 180
  const padLeft = 38
  const padRight = 12
  const padTop = 14
  const padBottom = 30
  const plotWidth = width - padLeft - padRight
  const plotHeight = height - padTop - padBottom
  const bins = calibration.bins.filter((bin) => bin.count > 0)
  const point = (confidence: number | null, accuracy: number | null): { x: number; y: number } | null => {
    if (typeof confidence !== 'number' || typeof accuracy !== 'number') return null
    return {
      x: padLeft + Math.max(0, Math.min(1, confidence)) * plotWidth,
      y: padTop + (1 - Math.max(0, Math.min(1, accuracy))) * plotHeight
    }
  }
  const accuracyPoints = bins
    .map((bin) => point(bin.confidence, bin.accuracy))
    .filter((item): item is { x: number; y: number } => item !== null)
  const accuracyPath = accuracyPoints
    .map((item, index) => `${index === 0 ? 'M' : 'L'}${item.x.toFixed(1)},${item.y.toFixed(1)}`)
    .join(' ')
  const maxCount = Math.max(1, ...bins.map((bin) => bin.count))
  return (
    <div className="pytorch-calibration-chart">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`校準可靠度圖（ECE ${calibration.ece.toFixed(4)}）`}
        data-testid="pytorch-calibration-chart"
      >
        <rect x="0" y="0" width={width} height={height} fill="#0b1117" rx="4" />
        <line x1={padLeft} y1={padTop + plotHeight} x2={padLeft + plotWidth} y2={padTop} stroke="#3a4b5c" strokeDasharray="4 3" strokeWidth="1" />
        <line x1={padLeft} y1={padTop + plotHeight} x2={padLeft + plotWidth} y2={padTop + plotHeight} stroke="#3a4b5c" strokeWidth="1" />
        <line x1={padLeft} y1={padTop} x2={padLeft} y2={padTop + plotHeight} stroke="#3a4b5c" strokeWidth="1" />
        {accuracyPath ? <path d={accuracyPath} fill="none" stroke="#6cc7ff" strokeWidth="1.5" /> : null}
        {bins.map((bin) => {
          const observed = point(bin.confidence, bin.accuracy)
          const confidencePoint = point(bin.confidence, bin.confidence)
          if (!observed || !confidencePoint) return null
          const radius = 2.5 + 3.5 * (bin.count / maxCount)
          return (
            <g key={bin.bin}>
              <line
                x1={confidencePoint.x}
                y1={padTop + plotHeight}
                x2={confidencePoint.x}
                y2={confidencePoint.y}
                stroke="#38506a"
                strokeWidth="6"
                opacity="0.45"
              />
              <circle cx={observed.x} cy={observed.y} r={radius} fill="#ffcf6e" stroke="#0b1117" strokeWidth="1" />
              <title>
                bin {bin.bin + 1} · n={bin.count} · confidence {bin.confidence?.toFixed(3)} · accuracy{' '}
                {bin.accuracy?.toFixed(3)}
              </title>
            </g>
          )
        })}
        <text x={padLeft} y={height - 12} fill="#8aa0b5" fontSize="9">
          0
        </text>
        <text x={padLeft + plotWidth} y={height - 12} fill="#8aa0b5" fontSize="9" textAnchor="end">
          1.0 confidence
        </text>
        <text x="4" y={padTop + 8} fill="#8aa0b5" fontSize="9">
          1.0
        </text>
        <text x={padLeft + plotWidth - 4} y={padTop + 10} fill="#8aa0b5" fontSize="9" textAnchor="end">
          ECE {calibration.ece.toFixed(4)} · Brier {calibration.brierScore.toFixed(4)}
        </text>
      </svg>
      <p className="muted small">
        可靠度圖：{bins.length} 個非空 bin · {calibration.sampleCount} 樣本 · 虛線為完美校準；僅供研究模型設計參考。
      </p>
    </div>
  )
}

function TopomapCanvas({ values }: { values: number[][] }): React.JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null)
  const rows = values.length
  const cols = rows > 0 ? values[0]?.length ?? 0 : 0
  useEffect(() => {
    const canvas = ref.current
    if (!canvas || rows < 1 || cols < 1) return
    canvas.width = cols * 8
    canvas.height = rows * 8
    let ctx: CanvasRenderingContext2D | null = null
    try {
      ctx = canvas.getContext?.('2d') ?? null
    } catch {
      ctx = null
    }
    if (!ctx) return
    const flat = values.flat()
    const maxAbs = Math.max(...flat.map((v) => Math.abs(v)), 1e-9)
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const ratio = values[r]![c]! / maxAbs
        const intensity = Math.round(Math.min(1, Math.abs(ratio)) * 220)
        ctx.fillStyle = ratio >= 0 ? `rgb(${intensity},${Math.round(intensity * 0.3)},${Math.round(intensity * 0.3)})` : `rgb(${Math.round(intensity * 0.3)},${Math.round(intensity * 0.3)},${intensity})`
        ctx.fillRect(c * 8, r * 8, 8, 8)
      }
    }
  }, [rows, cols, values])
  return (
    <canvas
      ref={ref}
      className="pytorch-topomap-canvas"
      role="img"
      aria-label="Topomap 負載圖"
      data-testid="a2-topomap-canvas"
    />
  )
}

const GATE_STATUS_LABELS: Record<string, string> = {
  passed: '通過 (passed)',
  failed: '未通過 (failed)',
  inconclusive: '未定 (inconclusive)',
  not_executed: '未執行 (not_executed)'
}

function gateStatusLabel(status: string): string {
  return GATE_STATUS_LABELS[status] ?? status
}

function formatGateNumber(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return value.toFixed(4)
}

function GateCheckRow({ check }: { check: Record<string, unknown> }): React.JSX.Element {
  const checkId = typeof check.check_id === 'string' ? check.check_id : 'unknown'
  const status = typeof check.status === 'string' ? check.status : 'not_executed'
  const reason = typeof check.reason === 'string' && check.reason !== '' ? check.reason : '—'
  const metrics = check.metrics && typeof check.metrics === 'object' ? (check.metrics as Record<string, unknown>) : null
  const ci = check.ci && typeof check.ci === 'object' ? (check.ci as Record<string, unknown>) : null
  return (
    <li className="pytorch-gate-check" data-status={status}>
      <div className="pytorch-gate-check-head">
        <strong>{checkId}</strong>
        <span className={`pytorch-badge gate-status-${status}`}>{gateStatusLabel(status)}</span>
        <span className="muted small">原因：{reason}</span>
      </div>
      {metrics ? (
        <div className="muted small">
          metric：
          {Object.entries(metrics)
            .map(([key, value]) =>
              `${key}=${typeof value === 'number' ? formatGateNumber(value) : String(value)}`
            )
            .join(' · ')}
        </div>
      ) : null}
      {ci ? (
        <div className="muted small">
          CI：{formatGateNumber(ci.low)}–{formatGateNumber(ci.high)}（point {formatGateNumber(ci.point)}）
        </div>
      ) : null}
      {typeof check.threshold_status === 'string' ? (
        <div className="muted small">check threshold status：{check.threshold_status}</div>
      ) : null}
    </li>
  )
}

export function PyTorchAcceptanceView(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const setActiveModule = useAppStore((s) => s.setActiveModule)
  const setSettingsCategory = useAppStore((s) => s.setSettingsCategory)
  const mode = usePyTorchStore((s) => s.mode)
  const workbench = usePyTorchStore((s) => s.workbench)
  const workbenchLoading = usePyTorchStore((s) => s.workbenchLoading)
  const workbenchError = usePyTorchStore((s) => s.workbenchError)
  const evaluating = usePyTorchStore((s) => s.evaluating)
  const evaluationError = usePyTorchStore((s) => s.evaluationError)
  const lastEvaluationId = usePyTorchStore((s) => s.lastEvaluationId)
  const ensureWorkbench = usePyTorchStore((s) => s.ensureWorkbench)
  const loadWorkbench = usePyTorchStore((s) => s.loadWorkbench)
  const evaluateModel = usePyTorchStore((s) => s.evaluateModel)
  const interpretabilityReport = usePyTorchStore((s) => s.interpretabilityReport)
  const interpretabilityLoading = usePyTorchStore((s) => s.interpretabilityLoading)
  const interpretabilityError = usePyTorchStore((s) => s.interpretabilityError)
  const runInterpretability = usePyTorchStore((s) => s.runInterpretability)
  const trustPolicy = usePyTorchStore((s) => s.trustPolicy)
  const trustPolicyLoading = usePyTorchStore((s) => s.trustPolicyLoading)
  const trustPolicyError = usePyTorchStore((s) => s.trustPolicyError)
  const trustPolicySaving = usePyTorchStore((s) => s.trustPolicySaving)
  const trustPolicySaveError = usePyTorchStore((s) => s.trustPolicySaveError)
  const modelCards = usePyTorchStore((s) => s.modelCards)
  const modelCardsError = usePyTorchStore((s) => s.modelCardsError)
  const trustAudit = usePyTorchStore((s) => s.trustAudit)
  const trustAuditError = usePyTorchStore((s) => s.trustAuditError)
  const loadModelTrustGovernance = usePyTorchStore((s) => s.loadModelTrustGovernance)
  const confirmModelTrustPolicy = usePyTorchStore((s) => s.confirmModelTrustPolicy)
  const loadModelLifecycle = usePyTorchStore((s) => s.loadModelLifecycle)
  const setMode = usePyTorchStore((s) => s.setMode)

  const [selectedJobId, setSelectedJobId] = useState('')
  const [datasetKey, setDatasetKey] = useState('')
  const [maxEpochsInput, setMaxEpochsInput] = useState('')
  const [notes, setNotes] = useState('')
  const [detailId, setDetailId] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [trustBaselineModelId, setTrustBaselineModelId] = useState('')
  const [trustEvidenceSha, setTrustEvidenceSha] = useState('')
  const [trustConfirmedBy, setTrustConfirmedBy] = useState('')
  const [trustConfirmedAt, setTrustConfirmedAt] = useState('')
  const [trustAcknowledged, setTrustAcknowledged] = useState(false)
  const [trustSaved, setTrustSaved] = useState(false)
  const modelLabelTip = useHoverTooltip('已完成的訓練工作')
  const datasetLabelTip = useHoverTooltip('後端資料根目錄')
  const maxEpochsLabelTip = useHoverTooltip('選填')
  const notesLabelTip = useHoverTooltip('選填')

  const jobs = workbench?.jobs ?? []
  const completedJobs = useMemo(() => jobs.filter((job) => job.status === 'completed'), [jobs])
  const datasets = workbench?.datasets ?? []
  const comparison = workbench?.comparison ?? null
  const completedReports = comparison?.evaluations ?? []
  const failedEvaluations = (workbench?.evaluations ?? []).filter((item) => item.status === 'failed')
  const gateReports = workbench?.gateReports ?? []
  const gateReportsError = workbench?.gateReportsError ?? null

  useEffect(() => {
    if (activeModule !== 'pytorch' || mode !== 'acceptance') return
    void ensureWorkbench(Boolean(workbench))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeModule, mode])

  useEffect(() => {
    if (activeModule !== 'pytorch' || mode !== 'acceptance') return
    void loadModelTrustGovernance(true)
    void loadModelLifecycle(true)
  }, [activeModule, mode, loadModelTrustGovernance, loadModelLifecycle])

  const activeJobs = useMemo(() => jobs.filter(isActiveTrainingJob), [jobs])
  useEffect(() => {
    if (activeModule !== 'pytorch' || mode !== 'acceptance' || activeJobs.length === 0) return
    const timer = window.setInterval(() => {
      void loadWorkbench(true)
    }, 2000)
    return () => window.clearInterval(timer)
  }, [activeModule, mode, activeJobs.length, loadWorkbench])

  useEffect(() => {
    if (completedJobs.length === 0) {
      if (selectedJobId !== '') setSelectedJobId('')
      return
    }
    if (selectedJobId && completedJobs.some((job) => job.id === selectedJobId)) return
    setSelectedJobId(completedJobs[0]!.id)
  }, [completedJobs, selectedJobId])

  useEffect(() => {
    if (datasets.length === 0) return
    if (datasetKey && datasets.some((item) => `${item.id}@${item.version}` === datasetKey)) return
    const activeJob = completedJobs.find((job) => job.id === selectedJobId) ?? completedJobs[0]
    const matchingDataset = activeJob
      ? datasets.find((item) => item.id === activeJob.config.datasetId && item.version === activeJob.config.version)
      : undefined
    const preferred = matchingDataset ?? datasets[0]!
    setDatasetKey(`${preferred.id}@${preferred.version}`)
  }, [datasets, datasetKey, completedJobs, selectedJobId])

  useEffect(() => {
    if (lastEvaluationId) setDetailId(lastEvaluationId)
  }, [lastEvaluationId])

  useEffect(() => {
    if (detailId && completedReports.some((item) => item.id === detailId)) return
    if (completedReports.length > 0) setDetailId(completedReports[0]!.id)
  }, [completedReports, detailId])

  const selectedJob = completedJobs.find((job) => job.id === selectedJobId) ?? null
  const selectedDataset = datasets.find((item) => `${item.id}@${item.version}` === datasetKey) ?? null
  const detailReport = completedReports.find((item) => item.id === detailId) ?? completedReports[0] ?? null

  const openBackendSettings = (): void => {
    setSettingsCategory('backend')
    setActiveModule('settings')
  }

  if (!workbench && workbenchLoading) {
    return (
      <div className="pytorch-state">
        <p>正在載入後端訓練與模型驗收歷史…</p>
      </div>
    )
  }
  if (workbench && !workbench.backendConfigured) {
    return (
      <div className="pytorch-state pytorch-backend-empty">
        <h3>模型驗收需要遠端後端</h3>
        <p className="muted">{workbench.backendError ?? '尚未設定遠端後端 URL。'}</p>
        <p className="muted small">
          驗收會在後端以實際 EEG test 受試者重算推論，儲存每次驗收報告並產生跨模型比較報表。
        </p>
        <button type="button" className="btn btn-primary btn-small" onClick={openBackendSettings}>
          前往遠端後端設定
        </button>
      </div>
    )
  }
  if (workbenchError && !workbench) {
    return (
      <div className="pytorch-state">
        <div className="error-box" role="alert">
          {workbenchError}
        </div>
        <button type="button" className="btn btn-small" onClick={() => void loadWorkbench(false)}>
          重試
        </button>
      </div>
    )
  }

  const submitEvaluation = async (): Promise<void> => {
    if (!selectedJob || !selectedDataset || evaluating) return
    const maxEpochs = parseOptionalPositiveInt(maxEpochsInput)
    if (maxEpochs === null) {
      setFormError('每檔最多 epochs 必須是 1–512 的整數，或留空使用訓練設定。')
      return
    }
    setFormError(null)
    const report = await evaluateModel({
      jobId: selectedJob.id,
      datasetId: selectedDataset.id,
      version: selectedDataset.version,
      ...(maxEpochs !== undefined ? { maxEpochsPerRecording: maxEpochs } : {}),
      ...(notes.trim() !== '' ? { notes: notes.trim() } : {})
    })
    if (report) {
      setDetailId(report.id)
      setNotes('')
    }
  }

  return (
    <div className="pytorch-acceptance-view">
      <div className="pytorch-mode-toolbar">
        <div className="pytorch-mode-toolbar-info">
          <h3>模型驗收（實際 EEG 資料）</h3>
          <span className="muted small">
            使用保留的 test 受試者、訓練時 frozen preprocessing state 與 checkpoint 重新推論；非臨床診斷用途。
          </span>
          {workbench?.workerRuntime ? (
            <span
              className="pytorch-worker-runtime muted small"
              aria-label="後端 worker runtime"
              title={
                workbench.workerRuntime === 'docker' && workbench.workerImageDigest
                  ? `Docker worker 固定 digest：${workbench.workerImageDigest}`
                  : undefined
              }
            >
              後端 worker：
              {workbench.workerRuntime === 'docker'
                ? `Docker 固定 digest${workbench.workerImageDigest ? `（${shortSha(workbench.workerImageDigest)}）` : '（未設定）'}`
                : '本機受限子程序'}
            </span>
          ) : null}
        </div>
        <div className="pytorch-code-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={workbenchLoading || evaluating}
            onClick={() => void loadWorkbench(false)}
          >
            {workbenchLoading ? '重新整理中…' : '重新整理報表'}
          </button>
        </div>
      </div>

      {workbenchError ? (
        <div className="error-box" role="alert">
          {workbenchError}
        </div>
      ) : null}

      <section className="settings-section pytorch-gate-panel" aria-label="A1 Model Trust Gate 報告">
        <div className="pytorch-section-head">
          <h4>A1 Model Trust Gate</h4>
          <span className="muted small">研究用途、非臨床診斷；四態分別顯示，不隱藏未通過／未定／未執行。</span>
        </div>
        {gateReportsError ? (
          <div className="error-box" role="alert">
            {gateReportsError}
          </div>
        ) : null}
        {gateReports.length === 0 ? (
          <p className="muted small">尚無 A1 Gate 報告；正式 Gate 在門檻 confirmed 與 S011+ final holdout 上線前維持 not_executed。</p>
        ) : (
          <div className="pytorch-gate-reports">
            {gateReports.map((report) => {
              const scopeLabel = report.report_scope === 'pilot' ? 'pilot（非正式）' : '正式'
              const thresholdLabel =
                report.threshold_status === 'confirmed' ? '門檻 confirmed（已凍結）' : '門檻 provisional（未確認）'
              const finalHoldout = report.final_holdout && typeof report.final_holdout === 'object'
                ? (report.final_holdout as Record<string, unknown>)
                : null
              const selectedSubjects = Array.isArray(finalHoldout?.selected_subjects)
                ? (finalHoldout?.selected_subjects as string[])
                : []
              return (
                <article
                  key={report.report_id}
                  className="pytorch-gate-report"
                  aria-label={`A1 Gate 報告 ${report.report_id}`}
                  data-report-scope={report.report_scope}
                  data-threshold-status={report.threshold_status}
                >
                  <div className="pytorch-gate-report-head">
                    <h5 className="mono">{report.report_id}</h5>
                    <span className={`pytorch-badge gate-status-${report.overall.status}`}>
                      {gateStatusLabel(report.overall.status)}
                    </span>
                    <span className="pytorch-badge version">{scopeLabel}</span>
                    <span className="pytorch-badge api">{thresholdLabel}</span>
                    {report.overall.reason ? (
                      <span className="muted small">原因：{report.overall.reason}</span>
                    ) : null}
                  </div>
                  <p className="muted small">
                    {report.disclaimer || '研究用途、非臨床診斷'} · threshold policy {report.threshold_policy_version} ·
                    contract <span className="mono">{shortSha(report.contract_sha256 ?? null)}</span> · report{' '}
                    <span className="mono">{shortSha(report.report_sha256)}</span>
                  </p>
                  {finalHoldout?.holdout_name ? (
                    <p className="muted small">
                      Final holdout：{String(finalHoldout.holdout_name)} · 受試者 {selectedSubjects.length} 位
                      {finalHoldout.split_hash ? (
                        <>
                          {' '}
                          · split <span className="mono">{shortSha(String(finalHoldout.split_hash))}</span>
                        </>
                      ) : null}
                    </p>
                  ) : null}
                  <ul className="pytorch-gate-check-list">
                    {report.checks.map((check) => (
                      <GateCheckRow key={check.check_id} check={check} />
                    ))}
                  </ul>
                </article>
              )
            })}
          </div>
        )}
      </section>

      <section className="settings-section pytorch-trust-governance" aria-label="A1 門檻政策與模型卡">
        <div className="pytorch-section-head">
          <h4>A1 門檻政策與模型卡</h4>
          <span className="muted small">
            研究治理流程；正式門檻凍結需由人工確認，不由 AI 或 UI 自動送出。
          </span>
        </div>
        <div className="form-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={trustPolicyLoading}
            onClick={() => void loadModelTrustGovernance(false)}
          >
            {trustPolicyLoading ? '載入中…' : '重新整理治理狀態'}
          </button>
        </div>
        {trustPolicyError ? (
          <div className="error-box" role="alert">
            {trustPolicyError}
          </div>
        ) : null}
        {trustPolicy ? (
          <article
            className="pytorch-trust-policy"
            aria-label="A1 門檻政策"
            data-threshold-status={trustPolicy.threshold_status}
          >
            <div className="pytorch-gate-report-head">
              <h5 className="mono">{trustPolicy.threshold_policy_version}</h5>
              <span
                className={`pytorch-badge gate-status-${
                  trustPolicy.threshold_status === 'confirmed' ? 'passed' : 'not_executed'
                }`}
              >
                {trustPolicy.threshold_status === 'confirmed'
                  ? '門檻 confirmed（已凍結）'
                  : '門檻 provisional（未確認）'}
              </span>
              <span className="muted small">procedure {trustPolicy.procedure_version}</span>
            </div>
            <p className="muted small">
              正式 Gate：
              {trustPolicy.threshold_status === 'confirmed'
                ? '門檻已凍結，可執行正式驗收'
                : 'not_executed（thresholds_not_confirmed；pilot 數值僅供 observation）'}
              {' · '}policy hash <span className="mono">{shortSha(trustPolicy.threshold_policy_sha256)}</span>
            </p>
            {trustPolicy.confirmation ? (
              <dl className="summary-list">
                <dt>baseline model</dt>
                <dd>{trustPolicy.confirmation.baseline_model_id}</dd>
                <dt>baseline evidence SHA-256</dt>
                <dd className="mono small break-all">{trustPolicy.confirmation.baseline_evidence_sha256}</dd>
                <dt>confirmed by</dt>
                <dd>{trustPolicy.confirmation.confirmed_by}</dd>
                <dt>confirmed at</dt>
                <dd>{trustPolicy.confirmation.confirmed_at}</dd>
              </dl>
            ) : (
              <div className="pytorch-trust-confirm-form">
                <p className="muted small">
                  門檻仍為 provisional。正式凍結前需由人工填寫基準模型、baseline evidence SHA-256、確認人與確認時間，並明確勾選確認；此動作會產生不可變的 confirmed policy。
                </p>
                <label className="field">
                  <span>基準模型 id</span>
                  <input
                    type="text"
                    aria-label="基準模型 id"
                    value={trustBaselineModelId}
                    onChange={(event) => setTrustBaselineModelId(event.target.value)}
                    disabled={trustPolicySaving}
                  />
                </label>
                <label className="field">
                  <span>baseline evidence SHA-256</span>
                  <input
                    type="text"
                    aria-label="baseline evidence SHA-256"
                    className="mono"
                    value={trustEvidenceSha}
                    onChange={(event) => setTrustEvidenceSha(event.target.value)}
                    disabled={trustPolicySaving}
                  />
                </label>
                <label className="field">
                  <span>確認人</span>
                  <input
                    type="text"
                    aria-label="門檻確認人"
                    value={trustConfirmedBy}
                    onChange={(event) => setTrustConfirmedBy(event.target.value)}
                    disabled={trustPolicySaving}
                  />
                </label>
                <label className="field">
                  <span>確認時間（ISO 時間）</span>
                  <input
                    type="text"
                    aria-label="門檻確認時間"
                    className="mono"
                    placeholder="2026-12-23T00:00:00Z"
                    value={trustConfirmedAt}
                    onChange={(event) => setTrustConfirmedAt(event.target.value)}
                    disabled={trustPolicySaving}
                  />
                </label>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    aria-label="確認凍結 provisional 門檻"
                    checked={trustAcknowledged}
                    onChange={(event) => setTrustAcknowledged(event.target.checked)}
                    disabled={trustPolicySaving}
                  />
                  <span>我確認依程序凍結此 provisional 門檻，且不會事後調整門檻。</span>
                </label>
                <div className="form-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-small"
                    disabled={
                      trustPolicySaving ||
                      !trustAcknowledged ||
                      trustBaselineModelId.trim() === '' ||
                      trustConfirmedBy.trim() === '' ||
                      !/^[a-f0-9]{64}$/.test(trustEvidenceSha.trim().toLowerCase()) ||
                      Number.isNaN(Date.parse(trustConfirmedAt.trim()))
                    }
                    onClick={() => {
                      void confirmModelTrustPolicy({
                        baselineModelId: trustBaselineModelId.trim(),
                        baselineEvidenceSha256: trustEvidenceSha.trim().toLowerCase(),
                        confirmedBy: trustConfirmedBy.trim(),
                        confirmedAt: trustConfirmedAt.trim()
                      }).then((saved) => {
                        if (!saved) return
                        setTrustSaved(true)
                        setTrustAcknowledged(false)
                        setTrustEvidenceSha('')
                        setTrustConfirmedBy('')
                        setTrustConfirmedAt('')
                      })
                    }}
                  >
                    {trustPolicySaving ? '確認中…' : '人工確認並凍結門檻'}
                  </button>
                </div>
              </div>
            )}
            {trustPolicySaveError ? (
              <div className="error-box" role="alert">
                {trustPolicySaveError}
              </div>
            ) : null}
            {trustSaved ? (
              <p className="muted small" role="status">
                門檻政策已由人工確認並凍結。
              </p>
            ) : null}
          </article>
        ) : null}

        <div className="pytorch-trust-cards">
          <h5>模型卡（{modelCards.length}）</h5>
          {modelCardsError ? (
            <div className="error-box" role="alert">
              {modelCardsError}
            </div>
          ) : null}
          {modelCards.length === 0 ? (
            <p className="muted small">尚無模型卡紀錄。</p>
          ) : (
            <ul className="pytorch-gate-check-list">
              {modelCards.map((card) => (
                <li key={`${card.model_id}:${card.version}`} className="small">
                  <strong className="mono">{card.model_id}</strong> v{card.version} · Gate{' '}
                  {typeof card.a1_gate?.status === 'string' ? card.a1_gate.status : 'not_executed'}
                  {card.created_at ? ` · ${formatDateTime(card.created_at)}` : ''}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="pytorch-trust-audit">
          <h5>近期治理 audit（最近 {trustAudit.length} 筆）</h5>
          {trustAuditError ? (
            <div className="error-box" role="alert">
              {trustAuditError}
            </div>
          ) : null}
          {trustAudit.length === 0 ? (
            <p className="muted small">尚無治理 audit 紀錄。</p>
          ) : (
            <ul className="pytorch-gate-check-list">
              {trustAudit.map((event, index) => (
                <li key={`${event.timestamp ?? 'event'}-${index}`} className="small">
                  <span className="mono">{String(event.event ?? 'event')}</span>
                  {event.timestamp ? ` · ${formatDateTime(String(event.timestamp))}` : ''}
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <PyTorchExperimentsPanel workbench={workbench} selectedJob={selectedJob} />

      <PyTorchLifecyclePanel
        workbench={workbench}
        selectedJob={selectedJob}
        selectedReport={detailReport}
      />

      <section className="settings-section pytorch-interpretability-panel" aria-label="A2 可解釋性分析">
        <div className="pytorch-section-head">
          <h4>A2 可解釋性（空間濾波器／Haufe 活化模式）</h4>
          <span className="muted small">研究／模型設計參考，非臨床診斷；單一圖形不代表因果或臨床定位。</span>
        </div>
        <div className="form-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={!selectedJob || interpretabilityLoading}
            onClick={() => {
              if (selectedJob) void runInterpretability(selectedJob.id)
            }}
          >
            {interpretabilityLoading ? '正在產生可解釋性報告…' : '產生可解釋性報告'}
          </button>
          {interpretabilityReport ? (
            <button
              type="button"
              className="btn btn-small"
              onClick={() => {
                try {
                  const blob = new Blob([JSON.stringify(interpretabilityReport, null, 2)], {
                    type: 'application/json'
                  })
                  const url = URL.createObjectURL(blob)
                  const anchor = document.createElement('a')
                  anchor.href = url
                  anchor.download = `interpretability-${String(interpretabilityReport.job_id ?? 'report')}.json`
                  anchor.click()
                  URL.revokeObjectURL(url)
                } catch {
                  /* export is best-effort in restricted environments */
                }
              }}
            >
              匯出 JSON
            </button>
          ) : null}
        </div>
        {interpretabilityError ? (
          <div className="error-box" role="alert">
            {interpretabilityError}
          </div>
        ) : null}
        {interpretabilityReport ? (
          <article
            className="pytorch-interpretability-report"
            aria-label="A2 可解釋性報告"
          >
            <p className="muted small">
              {interpretabilityReport.research_disclaimer} · model{' '}
              {interpretabilityReport.model.model_id} v{interpretabilityReport.model.version} · report{' '}
              <span className="mono">{shortSha(interpretabilityReport.report_sha256)}</span>
            </p>
            {interpretabilityReport.topomap ? (
              <div>
                <strong>Topomap 空間濾波器峰值</strong>
                <ul>
                  {(interpretabilityReport.topomap.filters ?? []).map((filter) => (
                    <li key={filter.index}>
                      filter {filter.index}：峰值 {filter.peak_channel}（{formatGateNumber(filter.peak_value)}）
                      {filter.values && filter.values.length > 0 ? (
                        <TopomapCanvas values={filter.values} />
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {interpretabilityReport.haufe ? (
              <p className="muted small">
                Haufe 活化模式：{interpretabilityReport.haufe.patterns.length} 個模式 · hash{' '}
                <span className="mono">{shortSha(interpretabilityReport.haufe.pattern_sha256)}</span>
              </p>
            ) : null}
          </article>
        ) : (
          <p className="muted small">尚未產生可解釋性報告；需有已完成且可載入空間濾波器的訓練工作。</p>
        )}
      </section>

      <PyTorchRuntimePanel workbench={workbench} selectedJob={selectedJob} />

      <section className="settings-section pytorch-acceptance-form" aria-label="執行模型驗收">
        <h4>執行模型驗收</h4>
        {completedJobs.length === 0 ? (
          <div className="pytorch-inline-empty">
            <p className="muted small">
              尚無訓練完成的模型可驗收。請先到「後端訓練」交付模型並等待完成；目前後端訓練工作共 {jobs.length} 筆。
            </p>
            {activeJobs.length > 0 ? (
              <p className="muted small">有 {activeJobs.length} 筆訓練正在進行，完成後會自動出現在此清單。</p>
            ) : null}
            <button type="button" className="btn btn-small btn-primary" onClick={() => setMode('training')}>
              前往後端訓練
            </button>
          </div>
        ) : (
          <>
            <div className="pytorch-config-grid pytorch-acceptance-grid">
              <label className="field">
                <span {...modelLabelTip.triggerProps} className="pytorch-has-tooltip" tabIndex={0}>
                  驗收模型
                </span>
                {modelLabelTip.tooltip}
                <select
                  aria-label="選擇驗收模型"
                  value={selectedJobId}
                  onChange={(event) => {
                    const jobId = event.target.value
                    setSelectedJobId(jobId)
                    const job = completedJobs.find((item) => item.id === jobId)
                    if (job) {
                      const matching = datasets.find(
                        (item) => item.id === job.config.datasetId && item.version === job.config.version
                      )
                      if (matching) setDatasetKey(`${matching.id}@${matching.version}`)
                    }
                  }}
                >
                  {completedJobs.map((job) => (
                    <option key={job.id} value={job.id}>
                      {job.modelName} v{job.version} · {job.id}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span {...datasetLabelTip.triggerProps} className="pytorch-has-tooltip" tabIndex={0}>
                  實際 EEG 資料集
                </span>
                {datasetLabelTip.tooltip}
                <select
                  aria-label="驗收資料集"
                  value={datasetKey}
                  onChange={(event) => setDatasetKey(event.target.value)}
                  disabled={datasets.length === 0}
                >
                  {datasets.length === 0 ? <option value="">沒有可用的 EEG 資料集</option> : null}
                  {datasets.map((dataset) => (
                    <option key={`${dataset.id}@${dataset.version}`} value={`${dataset.id}@${dataset.version}`}>
                      {dataset.name}（{dataset.id}@{dataset.version}，test：{dataset.testSubjects.join('、') || '—'}）
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span {...maxEpochsLabelTip.triggerProps} className="pytorch-has-tooltip" tabIndex={0}>
                  每檔最多 epochs
                </span>
                {maxEpochsLabelTip.tooltip}
                <input
                  type="number"
                  aria-label="驗收每檔最多 epochs"
                  min={1}
                  max={512}
                  step={1}
                  placeholder="沿用訓練設定"
                  value={maxEpochsInput}
                  onChange={(event) => {
                    setMaxEpochsInput(event.target.value)
                    setFormError(null)
                  }}
                />
              </label>
              <label className="field">
                <span {...notesLabelTip.triggerProps} className="pytorch-has-tooltip" tabIndex={0}>
                  驗收備註
                </span>
                {notesLabelTip.tooltip}
                <input
                  type="text"
                  aria-label="驗收備註"
                  maxLength={2000}
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  placeholder="例如：dropout 0.1 對照組"
                />
              </label>
            </div>
            {selectedJob ? (
              <div className="pytorch-acceptance-summary muted small">
                <span>訓練工作 {selectedJob.id}</span>
                <span>·</span>
                <span>{describeTrainingConfig(selectedJob.config)}</span>
                <span>·</span>
                <span>checkpoint <span className="mono">{shortSha(selectedJob.checkpointSha256)}</span></span>
                {selectedJob.split ? (
                  <>
                    <span>·</span>
                    <span>訓練時保留 test：{selectedJob.split.testSubjects.join('、')}</span>
                  </>
                ) : null}
              </div>
            ) : null}
            {selectedDataset ? (
              <div className="pytorch-acceptance-summary small">
                <span>
                  本次驗收 test 受試者：<strong>{selectedDataset.testSubjects.join('、') || '—'}</strong>
                </span>
                <span className="muted">
                  {' '}· 資料集 {selectedDataset.id}@{selectedDataset.version} · {selectedDataset.fileCount} 個 EEG 檔案 · 格式 {selectedDataset.formats.join('、')}
                </span>
              </div>
            ) : datasets.length === 0 ? (
              <p className="muted small">
                後端找不到實際 EEG 資料集；請確認後端資料根目錄下有 <span className="mono">raw/&lt;dataset-id&gt;/&lt;version&gt;/*.edf</span>。
              </p>
            ) : null}
            {formError ? (
              <p className="form-error" role="alert">
                {formError}
              </p>
            ) : null}
            {evaluationError ? (
              <div className="error-box" role="alert">
                {evaluationError}
              </div>
            ) : null}
            <div className="form-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={evaluating || !selectedJob || !selectedDataset}
                onClick={() => void submitEvaluation()}
              >
                {evaluating ? '後端驗收推論中…' : '以實際 EEG 資料執行驗收'}
              </button>
              <span className="muted small">
                驗收只使用 test 受試者；不重新 fit 正規化統計，也不覆寫訓練 checkpoint。
              </span>
            </div>
          </>
        )}
      </section>

      {detailReport ? (
        <section className="settings-section pytorch-report-detail" aria-label="模型驗收報告">
          <div className="pytorch-section-head">
            <h4>
              模型驗收報告 <span className="mono">{detailReport.id}</span>
            </h4>
            <div className="pytorch-report-badges">
              {detailReport.isBest ? <span className="pytorch-badge best">目前最佳</span> : null}
              {detailReport.id === lastEvaluationId ? <span className="pytorch-badge version">本次驗收</span> : null}
              {detailReport.deltaBalancedAccuracy !== null ? (
                <span
                  className={`pytorch-badge ${detailReport.deltaBalancedAccuracy >= 0 ? 'delta-up' : 'delta-down'}`}
                >
                  較前次 {detailReport.deltaBalancedAccuracy >= 0 ? '+' : ''}
                  {detailReport.deltaBalancedAccuracy.toFixed(4)}
                </span>
              ) : null}
            </div>
          </div>
          <dl className="summary-list pytorch-report-meta">
            <dt>模型</dt>
            <dd>
              {detailReport.modelName} v{detailReport.version}（job {detailReport.jobId}）
            </dd>
            <dt>資料集／切分</dt>
            <dd>
              {detailReport.datasetId}@{detailReport.datasetVersion} · {detailReport.split} · 受試者 {detailReport.subjects.join('、')}
            </dd>
            <dt>樣本數</dt>
            <dd>
              {detailReport.epochCount} epochs · {detailReport.fileCount} 檔案 · 驗收耗時 {formatDurationMs(detailReport.durationMs)}
            </dd>
            <dt>完成時間</dt>
            <dd>{formatDateTime(detailReport.finishedAt)}</dd>
            <dt>設定</dt>
            <dd className="small">{describeTrainingConfig(detailReport.config)}</dd>
            {detailReport.notes ? (
              <>
                <dt>備註</dt>
                <dd>{detailReport.notes}</dd>
              </>
            ) : null}
          </dl>

          <div className="pytorch-metric-cards" aria-label="模型驗收指標">
            <div className="pytorch-metric-card primary">
              <span className="muted small">Balanced accuracy</span>
              <strong>{formatScore(detailReport.balancedAccuracy)}</strong>
              <span className="muted small">{formatPercent(detailReport.balancedAccuracy)}</span>
            </div>
            <div className="pytorch-metric-card">
              <span className="muted small">Accuracy</span>
              <strong>{formatScore(detailReport.accuracy)}</strong>
              <span className="muted small">{formatPercent(detailReport.accuracy)}</span>
            </div>
            <div className="pytorch-metric-card">
              <span className="muted small">Macro F1</span>
              <strong>{formatScore(detailReport.macroF1)}</strong>
              <span className="muted small">{formatPercent(detailReport.macroF1)}</span>
            </div>
            <div className="pytorch-metric-card">
              <span className="muted small">Cohen's κ</span>
              <strong>{formatScore(detailReport.cohenKappa)}</strong>
              <span className="muted small">{metricPercent(detailReport, 'cohen_kappa')}</span>
            </div>
            {metricValue(detailReport, 'auroc_macro') !== null ? (
              <div className="pytorch-metric-card">
                <span className="muted small">AUROC (macro)</span>
                <strong>{formatScore(metricValue(detailReport, 'auroc_macro') ?? undefined)}</strong>
                <span className="muted small">One-vs-rest</span>
              </div>
            ) : null}
            {metricValue(detailReport, 'auprc_macro') !== null ? (
              <div className="pytorch-metric-card">
                <span className="muted small">AUPRC (macro)</span>
                <strong>{formatScore(metricValue(detailReport, 'auprc_macro') ?? undefined)}</strong>
                <span className="muted small">Average precision</span>
              </div>
            ) : null}
            {metricValue(detailReport, 'ece') !== null ? (
              <div className="pytorch-metric-card">
                <span className="muted small">ECE</span>
                <strong>{formatScore(metricValue(detailReport, 'ece') ?? undefined)}</strong>
                <span className="muted small">10-bin calibration</span>
              </div>
            ) : null}
          </div>

          {detailReport.calibration ? (
            <div className="pytorch-calibration-block">
              <h5>校準可靠度圖（reliability diagram）</h5>
              <CalibrationChart calibration={detailReport.calibration} />
            </div>
          ) : null}

          <div className="pytorch-report-grid">
            <div>
              <h5>混淆矩陣</h5>
              <table className="pytorch-table" aria-label="混淆矩陣">
                <thead>
                  <tr>
                    <th scope="col">實際＼預測</th>
                    {detailReport.confusionMatrix.labels.map((label) => (
                      <th key={label} scope="col">
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {detailReport.confusionMatrix.matrix.map((row, rowIndex) => (
                    <tr key={detailReport.confusionMatrix.labels[rowIndex] ?? rowIndex}>
                      <th scope="row">{detailReport.confusionMatrix.labels[rowIndex] ?? rowIndex}</th>
                      {row.map((count, colIndex) => (
                        <td key={colIndex}>{count}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {detailReport.confusionMatrixNormalized ? (
                <table className="pytorch-table" aria-label="列正規化混淆矩陣">
                  <thead>
                    <tr>
                      <th scope="col">實際＼預測（列比例）</th>
                      {detailReport.confusionMatrixNormalized.labels.map((label) => (
                        <th key={label} scope="col">
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {detailReport.confusionMatrixNormalized.matrix.map((row, rowIndex) => (
                      <tr key={`norm-${detailReport.confusionMatrixNormalized?.labels[rowIndex] ?? rowIndex}`}>
                        <th scope="row">{detailReport.confusionMatrixNormalized?.labels[rowIndex] ?? rowIndex}</th>
                        {row.map((value, colIndex) => (
                          <td key={colIndex}>{(value * 100).toFixed(1)}%</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}
            </div>
            <div>
              <h5>各類別指標</h5>
              <table className="pytorch-table" aria-label="各類別指標">
                <thead>
                  <tr>
                    <th scope="col">類別</th>
                    <th scope="col">Precision</th>
                    <th scope="col">Recall</th>
                    <th scope="col">F1</th>
                    <th scope="col">Support</th>
                  </tr>
                </thead>
                <tbody>
                  {detailReport.perClass.map((item) => (
                    <tr key={item.label}>
                      <th scope="row">{item.label}</th>
                      <td>{formatScore(item.precision)}</td>
                      <td>{formatScore(item.recall)}</td>
                      <td>{formatScore(item.f1)}</td>
                      <td>{item.support}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {detailReport.insights.length > 0 ? (
            <div className="pytorch-insights" aria-label="本次驗收研判">
              <h5>本次驗收研判</h5>
              <ul>
                {detailReport.insights.map((insight, index) => (
                  <li key={`${insight}-${index}`} className="small">
                    {insight}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="settings-section pytorch-comparison" aria-label="歷次模型驗收比較報表">
        <div className="pytorch-section-head">
          <h4>歷次模型驗收比較報表</h4>
          <span className="muted small">
            已完成 {comparison?.totalEvaluations ?? 0} 次
            {failedEvaluations.length > 0 ? ` · 失敗 ${failedEvaluations.length} 次` : ''}
          </span>
        </div>
        {comparison && comparison.bestEvaluationId ? (
          <div className="pytorch-best-banner" role="status">
            <strong>目前最佳：{comparison.bestModelName}</strong>
            <span>
              balanced accuracy {formatScore(comparison.bestValue)} · 驗收 {comparison.bestEvaluationId}
            </span>
          </div>
        ) : (
          <p className="muted small">尚未有完成的模型驗收；第一次驗收會建立比較基準。</p>
        )}
        {completedReports.length > 0 ? (
          <div className="pytorch-table-scroll">
            <table className="pytorch-table pytorch-history-table" aria-label="模型驗收歷史排名">
              <thead>
                <tr>
                  <th scope="col">排名</th>
                  <th scope="col">模型／版本</th>
                  <th scope="col">驗收 ID</th>
                  <th scope="col">資料集</th>
                  <th scope="col">Balanced accuracy</th>
                  <th scope="col">Accuracy</th>
                  <th scope="col">Macro F1</th>
                  <th scope="col">完成時間</th>
                </tr>
              </thead>
              <tbody>
                {comparison?.ranking.map((row) => {
                  const active = detailReport?.id === row.evaluationId
                  return (
                    <tr key={row.evaluationId} className={active ? 'selected' : undefined}>
                      <td>{row.rank}</td>
                      <td>
                        <button
                          type="button"
                          className={`pytorch-link-button${active ? ' selected' : ''}`}
                          aria-label={`查看驗收報告 ${row.evaluationId}`}
                          aria-pressed={active}
                          onClick={() => setDetailId(row.evaluationId)}
                        >
                          {row.modelName} v{row.version}
                        </button>
                        <div className="muted small mono">{row.jobId}</div>
                      </td>
                      <td className="mono small">{row.evaluationId}</td>
                      <td className="small">{row.dataset}</td>
                      <td className="mono">{formatScore(row.balancedAccuracy)}</td>
                      <td className="mono">{formatScore(row.accuracy)}</td>
                      <td className="mono">{formatScore(row.macroF1)}</td>
                      <td className="small">
                        {formatDateTime(
                          completedReports.find((item) => item.id === row.evaluationId)?.finishedAt ?? null
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : null}

        {comparison ? (
          <div className="pytorch-comparison-insights">
            <div>
              <h5>跨模型研判：設計與設定如何影響辨識成功率</h5>
              {comparison.insights.length > 0 ? (
                <ul aria-label="歷史比較研判">
                  {comparison.insights.map((insight, index) => (
                    <li key={`${insight}-${index}`} className="small">
                      {insight}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted small">尚無足夠歷史資料可研判。</p>
              )}
            </div>
            <div>
              <h5>下一步建議</h5>
              {comparison.recommendations.length > 0 ? (
                <ul aria-label="模型設計建議">
                  {comparison.recommendations.map((item, index) => (
                    <li key={`${item}-${index}`} className="small">
                      {item}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted small">完成第一次驗收後會產生建議。</p>
              )}
            </div>
          </div>
        ) : null}

        {failedEvaluations.length > 0 ? (
          <div className="pytorch-failed-evals" aria-label="失敗的驗收紀錄">
            <h5>失敗的驗收紀錄</h5>
            <ul>
              {failedEvaluations.slice(0, 5).map((item) => (
                <li key={item.id} className="small">
                  <span className="mono">{item.id}</span> · {item.modelName} v{item.version} · {item.datasetId}@{item.datasetVersion}：
                  <span className="pytorch-inline-error">{item.error ?? '驗收失敗'}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <p className="muted small">
          比較報表依 balanced accuracy 排序，並以各設定分組平均與相鄰驗收差異產生研判；結果僅供研究與模型設計參考，不構成臨床效能宣稱。
        </p>
      </section>
    </div>
  )
}

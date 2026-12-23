import { useEffect, useState } from 'react'
import type {
  PyTorchExperimentKind,
  PyTorchExperimentReport,
  PyTorchTrainingJob,
  PyTorchWorkbenchContext
} from '../../../shared/types'
import { shortSha } from '../lib/pytorch-workbench'
import { usePyTorchStore } from '../store/pytorch-store'

const KIND_LABELS: Record<string, string> = {
  multi_seed: '多 seed',
  k_fold: '受試者 k-fold',
  ablation: '通道消融（channel ablation）',
  sweep: '單一超參數掃描（paired 顯著性）'
}

const SWEEP_PARAMETER_OPTIONS = [
  { value: 'learningRate', label: 'learningRate', integer: false },
  { value: 'dropout', label: 'dropout', integer: false },
  { value: 'epochs', label: 'epochs', integer: true },
  { value: 'batchSize', label: 'batchSize', integer: true },
  { value: 'f1', label: 'f1', integer: true },
  { value: 'd', label: 'd', integer: true },
  { value: 'f2', label: 'f2', integer: true },
  { value: 'kernelLength', label: 'kernelLength', integer: true },
  { value: 'earlyStoppingPatience', label: 'earlyStoppingPatience', integer: true }
]

function parseSweepValues(raw: string, integer: boolean): number[] | null {
  const parts = raw
    .split(/[,\s，]+/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0 || parts.length > 8) return null
  const values: number[] = []
  for (const part of parts) {
    const value = Number(part)
    if (!Number.isFinite(value)) return null
    if (integer && !Number.isInteger(value)) return null
    if (!values.includes(value)) values.push(value)
  }
  return values.length >= 2 ? values : null
}

const STATUS_LABELS: Record<string, string> = {
  queued: '排隊中',
  running: '執行中',
  completed: '完成',
  failed: '失敗'
}

function formatNumber(value: number | null | undefined, digits = 4): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return value.toFixed(digits)
}

function parseSeeds(raw: string): number[] | null {
  const parts = raw
    .split(/[,\s，]+/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0 || parts.length > 10) return null
  const seeds: number[] = []
  for (const part of parts) {
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 2147483647 || seeds.includes(value)) return null
    seeds.push(value)
  }
  return seeds
}

function parseChannels(raw: string): string[] | null {
  const parts = raw
    .split(/[,\s，]+/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0 || parts.length > 64) return null
  return parts
}

function ExperimentReportCard({ experiment }: { experiment: PyTorchExperimentReport }): React.JSX.Element {
  const summary = experiment.summary ?? null
  const primary = summary?.primary ?? null
  const ci = primary?.ci
  const ba = primary?.metrics?.balancedAccuracy
  const macroF1 = primary?.metrics?.macroF1
  const ablation = summary?.ablation
  return (
    <article
      className="pytorch-gate-report pytorch-experiment-report"
      aria-label={`研究實驗 ${experiment.id}`}
      data-experiment-kind={experiment.kind}
      data-experiment-status={experiment.status}
    >
      <div className="pytorch-gate-report-head">
        <h5 className="mono">{experiment.id}</h5>
        <span className="pytorch-badge version">{KIND_LABELS[experiment.kind] ?? experiment.kind}</span>
        <span className={`pytorch-badge gate-status-${experiment.status === 'completed' ? 'passed' : 'not_executed'}`}>
          {STATUS_LABELS[experiment.status] ?? experiment.status}
        </span>
        <span className="muted small">
          {experiment.modelName} v{experiment.version} · {experiment.datasetId}@{experiment.datasetVersion}
        </span>
      </div>
      <p className="muted small">
        seeds：{experiment.seeds.join('、')}
        {experiment.kind === 'k_fold' ? ` · folds：${experiment.folds ?? '—'}` : ''}
        {experiment.kind === 'ablation'
          ? ` · 消融通道：${(experiment.ablationChannels ?? []).join('、') || '—'}`
          : ''}
        {' · '}trials：{experiment.trials.length}/{experiment.trialPlanCount}
        {experiment.experimentSha256 ? (
          <>
            {' '}
            · report <span className="mono">{shortSha(experiment.experimentSha256)}</span>
          </>
        ) : null}
      </p>
      {experiment.error ? (
        <div className="error-box" role="alert">
          {experiment.error}
        </div>
      ) : null}
      {summary && primary ? (
        <dl className="summary-list">
          <dt>完成 trials</dt>
          <dd>
            {summary.completedTrials}/{summary.totalTrials} · seeds {summary.seedCount}
            {summary.foldCount ? ` · folds ${summary.foldCount}` : ''}
          </dd>
          <dt>Balanced accuracy 平均</dt>
          <dd>
            {formatNumber(ba?.mean)} ± {formatNumber(ba?.std)}
          </dd>
          <dt>Macro F1 平均</dt>
          <dd>{formatNumber(macroF1?.mean)}</dd>
          <dt>受試者層級 CI</dt>
          <dd>
            {ci?.available
              ? `95% CI ${formatNumber(ci.low)}–${formatNumber(ci.high)}（point ${formatNumber(ci.point)}，n=${ci.subject_count ?? primary.subjectCount}）`
              : `CI 不可用（受試者 n=${ci?.subject_count ?? primary.subjectCount}，需至少 2 位受試者）`}
          </dd>
          {ablation ? (
            <>
              <dt>Channel ablation 平均差異</dt>
              <dd>
                {formatNumber(ablation.meanDelta)} · Cohen's d {formatNumber(ablation.cohensD, 2)} · 配對受試者{' '}
                {ablation.pairedSubjectCount}
              </dd>
              <dt>Ablation CI</dt>
              <dd>
                {ablation.ci.available
                  ? `95% CI ${formatNumber(ablation.ci.low)}–${formatNumber(ablation.ci.high)}`
                  : `CI 不可用（n=${ablation.ci.subject_count ?? ablation.pairedSubjectCount}）`}
              </dd>
              <dt>解讀</dt>
              <dd className="small">{ablation.interpretation}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      {summary?.sweep ? (
        <div className="pytorch-sweep-summary" aria-label={`超參數掃描結果 ${experiment.id}`}>
          <h6>
            單一超參數掃描：{summary.sweep.parameter}（基準 {String(summary.sweep.baselineValue)}，paired t-test，
            {summary.sweep.correction} 校正，α={summary.sweep.alpha}）
          </h6>
          <table className="pytorch-table">
            <thead>
              <tr>
                <th scope="col">數值</th>
                <th scope="col">配對受試者</th>
                <th scope="col">Δ balanced accuracy</th>
                <th scope="col">95% CI</th>
                <th scope="col">p</th>
                <th scope="col">校正後 p</th>
                <th scope="col">顯著</th>
              </tr>
            </thead>
            <tbody>
              {summary.sweep.comparisons.map((row) => (
                <tr key={row.variant} data-sweep-variant={row.variant}>
                  <td>
                    {String(row.value)}
                    {row.isBaseline ? '（基準）' : ''}
                  </td>
                  <td>{row.pairedSubjectCount}</td>
                  <td>{row.isBaseline ? '—' : formatNumber(row.meanDelta)}</td>
                  <td>
                    {row.ci?.available
                      ? `${formatNumber(row.ci.low)}–${formatNumber(row.ci.high)}`
                      : 'CI 不可用'}
                  </td>
                  <td>{formatNumber(row.pValue, 6)}</td>
                  <td>{row.correctedPValue === null || row.correctedPValue === undefined ? '—' : formatNumber(row.correctedPValue, 6)}</td>
                  <td>
                    {row.isBaseline
                      ? '基準'
                      : row.available
                        ? row.significantAfterCorrection
                          ? '是'
                          : '否'
                        : '受試者不足'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small" role="note">
            {summary.sweep.interpretation}
          </p>
        </div>
      ) : null}
      {summary?.smallSampleWarning ? (
        <p className="muted small" role="note">
          {summary.smallSampleWarning}
        </p>
      ) : null}
      {summary?.disclaimer ? (
        <p className="muted small" role="note">
          {summary.disclaimer}
        </p>
      ) : null}
      {experiment.trials.length > 0 ? (
        <details className="pytorch-experiment-trials">
          <summary>Trials（{experiment.trials.length}）</summary>
          <ul className="small">
            {experiment.trials.map((trial) => (
              <li key={trial.trialId} className="mono">
                {trial.trialId} · seed {trial.seed}
                {trial.fold !== null ? ` · fold ${trial.fold}` : ''} · {trial.variant} · BA{' '}
                {formatNumber(trial.metrics.balancedAccuracy)} · test {trial.testSubjects.join('、')}
                {trial.ablatedChannels && trial.ablatedChannels.length > 0
                  ? ` · ablated ${trial.ablatedChannels.join('、')}`
                  : ''}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </article>
  )
}

export function PyTorchExperimentsPanel({
  workbench,
  selectedJob
}: {
  workbench: PyTorchWorkbenchContext | null
  selectedJob: PyTorchTrainingJob | null
}): React.JSX.Element {
  const submitExperiment = usePyTorchStore((s) => s.submitExperiment)
  const experimentSubmitting = usePyTorchStore((s) => s.experimentSubmitting)
  const experimentError = usePyTorchStore((s) => s.experimentError)
  const loadWorkbench = usePyTorchStore((s) => s.loadWorkbench)
  const [kind, setKind] = useState<PyTorchExperimentKind>('multi_seed')
  const [seedsInput, setSeedsInput] = useState('42,43,44,45,46')
  const [foldsInput, setFoldsInput] = useState('2')
  const [ablationInput, setAblationInput] = useState('Fp1,Fp2,AF3,AF4,F7,F8,T7,T8')
  const [sweepParameter, setSweepParameter] = useState('learningRate')
  const [sweepValuesInput, setSweepValuesInput] = useState('0.0005,0.001,0.002')
  const [formError, setFormError] = useState<string | null>(null)

  const seeds = parseSeeds(seedsInput)
  const folds = Number(foldsInput)
  const foldsValid = Number.isInteger(folds) && folds >= 2 && folds <= 5
  const channels = parseChannels(ablationInput)
  const sweepDef = SWEEP_PARAMETER_OPTIONS.find((item) => item.value === sweepParameter) ?? SWEEP_PARAMETER_OPTIONS[0]!
  const sweepValues = parseSweepValues(sweepValuesInput, sweepDef.integer)
  const experiments = workbench?.experiments ?? []
  const activeExperiments = experiments.some((item) => item.status === 'queued' || item.status === 'running')

  useEffect(() => {
    if (!activeExperiments) return
    const timer = window.setInterval(() => {
      void loadWorkbench(true)
    }, 2000)
    return () => window.clearInterval(timer)
  }, [activeExperiments, loadWorkbench])

  const inputValid =
    Boolean(selectedJob) &&
    seeds !== null &&
    (kind !== 'k_fold' || foldsValid) &&
    (kind !== 'ablation' || channels !== null) &&
    (kind !== 'sweep' || sweepValues !== null)

  const submit = async (): Promise<void> => {
    if (!selectedJob) return
    if (seeds === null) {
      setFormError('seeds 必須是 1–10 個不重複的非負整數（以逗號分隔）')
      return
    }
    if (kind === 'k_fold' && !foldsValid) {
      setFormError('k-fold 折數必須是 2–5 的整數')
      return
    }
    if (kind === 'ablation' && channels === null) {
      setFormError('消融通道必須是 1–64 個通道名稱')
      return
    }
    if (kind === 'sweep' && sweepValues === null) {
      setFormError('掃描數值必須是 2–8 個不重複數值（逗號分隔；整數參數不接受小數）')
      return
    }
    setFormError(null)
    await submitExperiment({
      jobId: selectedJob.id,
      kind,
      seeds,
      ...(kind === 'k_fold' ? { folds } : {}),
      ...(kind === 'ablation' ? { ablationChannels: channels ?? [] } : {}),
      ...(kind === 'sweep'
        ? { sweepParameter, sweepValues: sweepValues ?? [] }
        : {})
    })
  }

  return (
    <section className="settings-section pytorch-experiments-panel" aria-label="研究實驗與消融">
      <div className="pytorch-section-head">
        <h4>研究實驗與消融（多 seed／k-fold／channel ablation）</h4>
        <span className="muted small">研究診斷用途，非臨床診斷；不取代 A1 Gate，小樣本需保守解讀。</span>
      </div>
      {!selectedJob ? (
        <p className="muted small">請先選擇一筆已完成的後端訓練工作作為實驗基準。</p>
      ) : (
        <p className="muted small">
          以已完成訓練工作 <span className="mono">{selectedJob.id}</span>（{selectedJob.modelName} v
          {selectedJob.version}）的原始碼與設定執行；每次實驗僅改 seed／切分／輸入遮蔽。
        </p>
      )}
      <div className="pytorch-experiment-controls">
        <label className="field">
          <span>實驗類型</span>
          <select
            aria-label="研究實驗類型"
            value={kind}
            disabled={experimentSubmitting}
            onChange={(event) => {
              const next = event.target.value as PyTorchExperimentKind
              setKind(next)
              setSeedsInput(next === 'sweep' ? '42' : '42,43,44,45,46')
            }}
          >
            <option value="multi_seed">多 seed（保留 test 受試者）</option>
            <option value="k_fold">受試者 k-fold 交叉驗證</option>
            <option value="ablation">通道消融（推論遮蔽指定通道）</option>
            <option value="sweep">單一超參數掃描（自動排程＋配對顯著性檢定）</option>
          </select>
        </label>
        <label className="field">
          <span>Seeds</span>
          <input
            type="text"
            aria-label="實驗 seeds"
            value={seedsInput}
            disabled={experimentSubmitting}
            onChange={(event) => setSeedsInput(event.target.value)}
          />
        </label>
        {kind === 'k_fold' ? (
          <label className="field">
            <span>k-fold 折數（2–5）</span>
            <input
              type="number"
              aria-label="k-fold 折數"
              min={2}
              max={5}
              step={1}
              value={foldsInput}
              disabled={experimentSubmitting}
              onChange={(event) => setFoldsInput(event.target.value)}
            />
          </label>
        ) : null}
        {kind === 'ablation' ? (
          <label className="field">
            <span>消融通道（逗號分隔）</span>
            <input
              type="text"
              aria-label="消融通道"
              value={ablationInput}
              disabled={experimentSubmitting}
              onChange={(event) => setAblationInput(event.target.value)}
            />
          </label>
        ) : null}
        {kind === 'sweep' ? (
          <>
            <label className="field">
              <span>掃描超參數（一次只改一項）</span>
              <select
                aria-label="掃描超參數"
                value={sweepParameter}
                disabled={experimentSubmitting}
                onChange={(event) => setSweepParameter(event.target.value)}
              >
                {SWEEP_PARAMETER_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>掃描數值（逗號分隔，2–8 個）</span>
              <input
                type="text"
                aria-label="掃描數值"
                value={sweepValuesInput}
                disabled={experimentSubmitting}
                onChange={(event) => setSweepValuesInput(event.target.value)}
              />
            </label>
          </>
        ) : null}
      </div>
      <div className="form-actions">
        <button
          type="button"
          className="btn btn-primary btn-small"
          disabled={!inputValid || experimentSubmitting}
          onClick={() => void submit()}
        >
          {experimentSubmitting ? '實驗執行中…' : '建立研究實驗'}
        </button>
        <span className="muted small">
          多 seed／channel ablation 預設使用 5 個 seeds；單一超參數掃描自動排程各值並以共同 test 受試者做 paired t-test（Holm 校正、bootstrap CI）；完整執行可能需要數分鐘。
        </span>
      </div>
      {formError ? (
        <div className="error-box" role="alert">
          {formError}
        </div>
      ) : null}
      {experimentError ? (
        <div className="error-box" role="alert">
          {experimentError}
        </div>
      ) : null}
      {experiments.length === 0 ? (
        <p className="muted small">尚無研究實驗；選擇已完成訓練工作後可建立多 seed、k-fold 或 channel ablation 實驗。</p>
      ) : (
        <div className="pytorch-gate-reports">
          {experiments.map((experiment) => (
            <ExperimentReportCard key={experiment.id} experiment={experiment} />
          ))}
        </div>
      )}
    </section>
  )
}

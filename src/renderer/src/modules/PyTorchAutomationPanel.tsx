import { useEffect, useMemo, useState } from 'react'
import type {
  PyTorchAutomationEvaluationReport,
  PyTorchAutomationGateCheck,
  PyTorchAutomationGatePolicy,
  PyTorchTrainingJob,
  PyTorchWorkbenchContext
} from '../../../shared/types'
import { formatDateTime } from '../lib/mia'
import { shortSha } from '../lib/pytorch-workbench'
import { usePyTorchStore } from '../store/pytorch-store'

function formatScore(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return value.toFixed(4)
}

function formatMaybeNumber(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return value.toLocaleString('en-US')
}

function splitList(value: string): string[] {
  return value
    .split(/[,\s，]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function splitIntList(value: string): number[] {
  return splitList(value).map((item) => Number(item))
}

function gateLabel(status: string): string {
  if (status === 'passed') return '通過 (passed)'
  if (status === 'failed') return '未通過 (failed)'
  if (status === 'not_executed') return '未執行 (not_executed)'
  return status || '—'
}

function readGatePolicy(raw: PyTorchAutomationGatePolicy | undefined): PyTorchAutomationGatePolicy {
  return {
    minBalancedAccuracy: raw?.minBalancedAccuracy ?? 0.5,
    requireBaselineWin: raw?.requireBaselineWin ?? true,
    minMaskedBalancedAccuracy: raw?.minMaskedBalancedAccuracy ?? 0.4,
    maxNoiseBalancedAccuracy: raw?.maxNoiseBalancedAccuracy ?? 0.7,
    atol: raw?.atol ?? 1e-4,
    maxP99LatencyMs: raw?.maxP99LatencyMs ?? 250
  }
}

function GateCheckItem({ check }: { check: PyTorchAutomationGateCheck }): React.JSX.Element {
  const observed = check.observed ?? {}
  const detail =
    check.check_id === 'primary_metrics'
      ? `balancedAccuracy ${formatScore(observed.balancedAccuracy)} · logLoss ${formatScore(observed.logLoss)}`
      : check.check_id === 'channel_masking_stress'
        ? `executed ${String(observed.executed ?? false)} · masked ${formatScore(observed.balancedAccuracy)}`
        : check.check_id === 'frequency_stress'
          ? `executed ${String(observed.executed ?? false)} · noise ${formatScore(observed.balancedAccuracy)}`
          : check.check_id === 'onnx_parity'
            ? `maxAbsDiff ${formatScore(observed.maxAbsDiff)} · atol ${String(observed.atol ?? '—')}`
            : check.check_id === 'p99_latency'
              ? `P99 ${formatScore(observed.p99LatencyMs)} ms · 門檻 ${formatScore(observed.maxP99LatencyMs)} ms`
              : check.check_id === 'baseline_ladder'
                ? `requireBaselineWin ${String(observed.requireBaselineWin ?? false)}`
                : check.check_id === 'provenance_binding'
                  ? `job ${shortSha(typeof observed.jobProvenanceSha256 === 'string' ? observed.jobProvenanceSha256 : null)} · latest ${shortSha(typeof observed.latestProvenanceSha256 === 'string' ? observed.latestProvenanceSha256 : null)}`
                  : check.check_id === 'holdout_lock'
                    ? `holdout ${Array.isArray(observed.holdoutSubjects) ? observed.holdoutSubjects.join('、') : '—'}`
                    : ''
  return (
    <li className="pytorch-gate-check" data-status={check.status}>
      <div className="pytorch-gate-check-head">
        <strong>{check.check_id}</strong>
        <span className={`pytorch-badge gate-status-${check.status}`}>{gateLabel(check.status)}</span>
        {check.reason ? <span className="muted small">原因：{check.reason}</span> : null}
      </div>
      {detail ? <div className="muted small">{detail}</div> : null}
    </li>
  )
}

export function PyTorchAutomationPanel({
  workbench,
  selectedJob
}: {
  workbench: PyTorchWorkbenchContext | null
  selectedJob: PyTorchTrainingJob | null
}): React.JSX.Element {
  const automation = workbench?.automation ?? null
  const automationLoading = usePyTorchStore((s) => s.automationLoading)
  const automationError = usePyTorchStore((s) => s.automationError)
  const automationBusy = usePyTorchStore((s) => s.automationBusy)
  const automationActionError = usePyTorchStore((s) => s.automationActionError)
  const lastEvaluation = usePyTorchStore((s) => s.lastAutomationEvaluation)
  const lastHpo = usePyTorchStore((s) => s.lastAutomationHpo)
  const lastTrigger = usePyTorchStore((s) => s.lastAutomationTrigger)
  const lastPromotion = usePyTorchStore((s) => s.lastAutomationPromotion)
  const lastDeployment = usePyTorchStore((s) => s.lastAutomationDeployment)
  const lastProvenance = usePyTorchStore((s) => s.lastAutomationProvenance)
  const lastVerify = usePyTorchStore((s) => s.lastAutomationVerify)
  const lastQuality = usePyTorchStore((s) => s.lastAutomationQuality)
  const loadAutomationContext = usePyTorchStore((s) => s.loadAutomationContext)
  const recordAutomationProvenance = usePyTorchStore((s) => s.recordAutomationProvenance)
  const verifyAutomationProvenance = usePyTorchStore((s) => s.verifyAutomationProvenance)
  const checkAutomationQuality = usePyTorchStore((s) => s.checkAutomationQuality)
  const runAutomationHpo = usePyTorchStore((s) => s.runAutomationHpo)
  const evaluateAutomation = usePyTorchStore((s) => s.evaluateAutomation)
  const promoteAutomation = usePyTorchStore((s) => s.promoteAutomation)
  const reloadAutomation = usePyTorchStore((s) => s.reloadAutomation)
  const rollbackAutomation = usePyTorchStore((s) => s.rollbackAutomation)
  const checkAutomationTriggers = usePyTorchStore((s) => s.checkAutomationTriggers)

  const completed = selectedJob?.status === 'completed'
  const defaultDatasetId = selectedJob?.config.datasetId ?? workbench?.datasets[0]?.id ?? ''
  const defaultVersion = selectedJob?.config.version ?? workbench?.datasets[0]?.version ?? ''

  const [datasetId, setDatasetId] = useState(defaultDatasetId)
  const [version, setVersion] = useState(defaultVersion)
  const [holdoutSubjects, setHoldoutSubjects] = useState('S004')
  const [qualitySubjects, setQualitySubjects] = useState('')
  const [iqrK, setIqrK] = useState('3')
  const [hpoSpace, setHpoSpace] = useState('{"dropout":[0.1,0.25]}')
  const [maxTrials, setMaxTrials] = useState('2')
  const [hpoStages, setHpoStages] = useState('2')
  const [epochsPerStage, setEpochsPerStage] = useState('1,1')
  const [autoReload, setAutoReload] = useState(true)
  const [minImprovement, setMinImprovement] = useState('0')
  const [autoSubmit, setAutoSubmit] = useState(false)
  const [selectedEvaluationId, setSelectedEvaluationId] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    void loadAutomationContext(true)
  }, [loadAutomationContext])

  useEffect(() => {
    if (defaultDatasetId) setDatasetId(defaultDatasetId)
    if (defaultVersion) setVersion(defaultVersion)
  }, [defaultDatasetId, defaultVersion])

  const evaluations = automation?.evaluations ?? []
  useEffect(() => {
    if (selectedEvaluationId && evaluations.some((item) => item.id === selectedEvaluationId)) return
    const preferred =
      lastEvaluation && evaluations.some((item) => item.id === lastEvaluation.id)
        ? lastEvaluation.id
        : evaluations[0]?.id ?? ''
    setSelectedEvaluationId(preferred)
  }, [evaluations, lastEvaluation, selectedEvaluationId])

  const selectedEvaluation: PyTorchAutomationEvaluationReport | null = useMemo(() => {
    const id = selectedEvaluationId || lastEvaluation?.id || ''
    return (
      evaluations.find((item) => item.id === id) ??
      (lastEvaluation && lastEvaluation.id === id ? lastEvaluation : null) ??
      evaluations[0] ??
      null
    )
  }, [evaluations, lastEvaluation, selectedEvaluationId])

  const hpoStudy = lastHpo ?? automation?.hpoStudies?.[0] ?? null
  const triggerReport = lastTrigger ?? automation?.triggers ?? null
  const qualityReport = lastQuality ?? automation?.quality ?? null
  const policy = readGatePolicy(automation?.gatePolicy)
  const champion = automation?.champion ?? null
  const challenger = automation?.challenger ?? null
  const deployment = automation?.deployment ?? null
  const provenanceList = automation?.provenance ?? []
  const holdouts = automation?.holdouts ?? automation?.holdoutLocks ?? []
  const promotions = automation?.promotions ?? []
  const lastDeploymentEvent =
    (lastDeployment?.reload as Record<string, unknown> | undefined) ??
    (lastDeployment?.rollback as Record<string, unknown> | undefined) ??
    null

  const recordProvenance = async (): Promise<void> => {
    if (!datasetId.trim() || !version.trim()) {
      setFormError('請輸入 datasetId 與 version')
      return
    }
    setFormError(null)
    const subjects = splitList(holdoutSubjects)
    await recordAutomationProvenance({
      datasetId: datasetId.trim(),
      version: version.trim(),
      ...(subjects.length > 0 ? { holdoutSubjects: subjects } : {})
    })
  }

  const verifyProvenance = async (): Promise<void> => {
    if (!datasetId.trim() || !version.trim()) {
      setFormError('請輸入 datasetId 與 version')
      return
    }
    setFormError(null)
    await verifyAutomationProvenance({ datasetId: datasetId.trim(), version: version.trim() })
  }

  const runQuality = async (): Promise<void> => {
    if (!completed && (!datasetId.trim() || !version.trim())) {
      setFormError('請先選擇已完成工作，或輸入 datasetId／version')
      return
    }
    setFormError(null)
    const subjects = splitList(qualitySubjects)
    const parsedIqrK = Number(iqrK)
    if (!Number.isFinite(parsedIqrK) || parsedIqrK < 0.1 || parsedIqrK > 20) {
      setFormError('IQR k 必須介於 0.1–20')
      return
    }
    await checkAutomationQuality({
      ...(completed && selectedJob ? { jobId: selectedJob.id } : {}),
      ...(!completed ? { datasetId: datasetId.trim(), version: version.trim() } : {}),
      ...(subjects.length > 0 ? { subjects } : {}),
      iqrK: parsedIqrK
    })
  }

  const runHpo = async (): Promise<void> => {
    if (!selectedJob || !completed) {
      setFormError('請先選擇一筆已完成的訓練工作，才能執行 HPO')
      return
    }
    let parsedSpace: Record<string, unknown>
    try {
      const parsed = JSON.parse(hpoSpace)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object')
      parsedSpace = parsed as Record<string, unknown>
    } catch {
      setFormError('parameterSpace 必須是合法 JSON 物件，例如 {"dropout":[0.1,0.25]}')
      return
    }
    const parsedMaxTrials = Number(maxTrials)
    const parsedStages = Number(hpoStages)
    const parsedEpochs = splitIntList(epochsPerStage)
    if (!Number.isInteger(parsedMaxTrials) || parsedMaxTrials < 1 || parsedMaxTrials > 30) {
      setFormError('maxTrials 必須是 1–30 整數')
      return
    }
    if (!Number.isInteger(parsedStages) || parsedStages < 1 || parsedStages > 3) {
      setFormError('stages 必須是 1–3 整數')
      return
    }
    if (
      parsedEpochs.length !== parsedStages ||
      parsedEpochs.some((item) => !Number.isInteger(item) || item < 1 || item > 50)
    ) {
      setFormError(`epochsPerStage 必須是 ${parsedStages} 個 1–50 整數（逗號分隔）`)
      return
    }
    setFormError(null)
    await runAutomationHpo({
      jobId: selectedJob.id,
      parameterSpace: parsedSpace,
      maxTrials: parsedMaxTrials,
      stages: parsedStages,
      epochsPerStage: parsedEpochs
    })
  }

  const runEvaluation = async (): Promise<void> => {
    if (!selectedJob || !completed) {
      setFormError('請先選擇一筆已完成的訓練工作，才能執行自動化評測')
      return
    }
    setFormError(null)
    await evaluateAutomation({ jobId: selectedJob.id, operator: 'ui-reviewer' })
  }

  const promote = async (): Promise<void> => {
    if (!selectedEvaluation) {
      setFormError('尚無可晉升的自動化評測')
      return
    }
    const parsedImprovement = Number(minImprovement)
    if (!Number.isFinite(parsedImprovement) || parsedImprovement < 0 || parsedImprovement > 1) {
      setFormError('minImprovement 必須介於 0–1')
      return
    }
    setFormError(null)
    await promoteAutomation({
      evaluationId: selectedEvaluation.id,
      minImprovement: parsedImprovement,
      autoReload,
      operator: 'ui-reviewer'
    })
  }

  const reloadChampion = async (): Promise<void> => {
    setFormError(null)
    await reloadAutomation({ operator: 'ui-reviewer' })
  }

  const rollback = async (): Promise<void> => {
    setFormError(null)
    await rollbackAutomation({ operator: 'ui-reviewer' })
  }

  const checkTriggers = async (): Promise<void> => {
    if (!selectedJob || !completed) {
      setFormError('請先選擇一筆已完成的訓練工作，才能檢查重訓觸發')
      return
    }
    setFormError(null)
    await checkAutomationTriggers({ jobId: selectedJob.id, autoSubmit })
  }

  const displayError = formError ?? automationActionError ?? automationError

  return (
    <section className="pytorch-runtime-block pytorch-automation-panel" aria-label="自動化訓練與評測">
      <div className="pytorch-section-head">
        <h5>自動化資料治理、HPO、Golden Holdout 閘門與安全部署（研究）</h5>
        <span className="muted small">
          {automation?.nonClinicalDisclaimer ??
            '研究用途，非臨床診斷；正式 A1 Gate 維持 not_executed，threshold policy provisional，外部驗證 blocked；自動化流程不繞過正式 lifecycle／A1 Gate。'}
        </span>
      </div>
      <p className="muted small" aria-label="自動化治理聲明">
        研究用途（researchOnly）· formalA1Gate {automation?.formalA1Gate ?? 'not_executed'} · thresholdPolicy{' '}
        {automation?.thresholdPolicy ?? 'provisional'} · externalValidation {automation?.externalValidation ?? 'blocked'}
      </p>
      {automationLoading ? <p className="muted small">正在載入自動化治理狀態…</p> : null}
      {displayError ? (
        <div className="error-box" role="alert">
          {displayError}
        </div>
      ) : null}
      {automation?.errors && automation.errors.length > 0 ? (
        <div className="error-box" role="alert">
          {automation.errors.join('；')}
        </div>
      ) : null}

      <section className="pytorch-runtime-block" aria-label="資料 provenance 與 golden holdout">
        <h6>資料 Provenance 與 Golden Holdout 鎖定</h6>
        <div className="pytorch-experiment-controls">
          <label className="field">
            <span>datasetId</span>
            <input
              type="text"
              aria-label="provenance datasetId"
              value={datasetId}
              disabled={Boolean(automationBusy)}
              onChange={(event) => setDatasetId(event.target.value)}
            />
          </label>
          <label className="field">
            <span>version</span>
            <input
              type="text"
              aria-label="provenance version"
              value={version}
              disabled={Boolean(automationBusy)}
              onChange={(event) => setVersion(event.target.value)}
            />
          </label>
          <label className="field">
            <span>Golden holdout 受試者（逗號分隔，選填）</span>
            <input
              type="text"
              aria-label="holdout 受試者"
              value={holdoutSubjects}
              disabled={Boolean(automationBusy)}
              onChange={(event) => setHoldoutSubjects(event.target.value)}
            />
          </label>
        </div>
        <div className="form-actions">
          <button type="button" className="btn btn-small" disabled={Boolean(automationBusy)} onClick={() => void recordProvenance()}>
            {automationBusy === 'provenance' ? '記錄中…' : '記錄 provenance／鎖定 holdout'}
          </button>
          <button type="button" className="btn btn-small" disabled={Boolean(automationBusy)} onClick={() => void verifyProvenance()}>
            {automationBusy === 'verify' ? '驗證中…' : '驗證逐檔 SHA-256 provenance'}
          </button>
        </div>
        {provenanceList.length > 0 ? (
          <ul className="pytorch-gate-check-list" aria-label="Provenance 快照清單">
            {provenanceList.map((item) => (
              <li key={`${item.datasetId}@${item.version}:${item.manifestSha256}`} className="small">
                <span className="mono">{item.datasetId}@{item.version}</span> · manifest{' '}
                <span className="mono">{shortSha(item.manifestSha256)}</span> · {item.fileCount ?? 0} 檔案／
                {item.subjectCount ?? 0} 受試者 · {formatDateTime(item.createdAt)}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">尚無 provenance 快照；自動化評測前必須記錄 provenance 並鎖定 golden holdout。</p>
        )}
        {holdouts.length > 0 ? (
          <ul className="pytorch-gate-check-list" aria-label="Golden Holdout 清單">
            {holdouts.map((item) => (
              <li key={`${item.datasetId}@${item.version}`} className="small">
                <span className="mono">{item.datasetId}@{item.version}</span> · holdout{' '}
                {item.subjectIds.join('、')} · lock <span className="mono">{shortSha(item.lockSha256 ?? null)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">尚未鎖定 golden holdout。</p>
        )}
        {lastProvenance ? (
          <p className="small" aria-label="Provenance 記錄結果">
            最新記錄：<span className="mono">{lastProvenance.provenance.datasetId}@{lastProvenance.provenance.version}</span>{' '}
            · manifest <span className="mono">{shortSha(lastProvenance.manifestSha256 ?? lastProvenance.provenance.manifestSha256)}</span>
          </p>
        ) : null}
        {lastVerify ? (
          <p className="small" aria-label="Provenance 驗證結果">
            驗證結果：{lastVerify.verified ? '通過' : '未通過'} · manifest{' '}
            <span className="mono">{shortSha(lastVerify.manifestSha256 ?? null)}</span>
          </p>
        ) : null}
      </section>

      <section className="pytorch-runtime-block" aria-label="資料品質檢查">
        <h6>EEG 資料品質、IQR 髒樣本與 causal／EA 摘要</h6>
        <div className="pytorch-experiment-controls">
          <label className="field">
            <span>品質檢查受試者（選填，逗號分隔）</span>
            <input
              type="text"
              aria-label="品質檢查受試者"
              value={qualitySubjects}
              disabled={Boolean(automationBusy)}
              onChange={(event) => setQualitySubjects(event.target.value)}
            />
          </label>
          <label className="field">
            <span>IQR k（0.1–20）</span>
            <input
              type="number"
              aria-label="IQR k"
              step={0.1}
              value={iqrK}
              disabled={Boolean(automationBusy)}
              onChange={(event) => setIqrK(event.target.value)}
            />
          </label>
        </div>
        <div className="form-actions">
          <button type="button" className="btn btn-small" disabled={Boolean(automationBusy)} onClick={() => void runQuality()}>
            {automationBusy === 'quality' ? '檢查中…' : '檢查 channel 品質與 IQR 髒 epochs'}
          </button>
        </div>
        {qualityReport ? (
          <dl className="summary-list" aria-label="資料品質摘要">
            <dt>資料集</dt>
            <dd>
              {String(qualityReport.datasetId ?? '—')}@{String(qualityReport.version ?? '—')} ·{' '}
              {String(qualityReport.epochCount ?? '—')} epochs · IQR 剔除 {String(qualityReport.iqrRemovedCount ?? 0)}
            </dd>
            <dt>Flatline／非有限值</dt>
            <dd>
              flatline {Array.isArray(qualityReport.flatlineChannels) && qualityReport.flatlineChannels.length > 0
                ? qualityReport.flatlineChannels.join('、')
                : '無'}{' '}
              · 報告 <span className="mono">{shortSha(typeof qualityReport.reportSha256 === 'string' ? qualityReport.reportSha256 : null)}</span>
            </dd>
          </dl>
        ) : (
          <p className="muted small">尚無品質檢查報告。</p>
        )}
      </section>

      <section className="pytorch-runtime-block" aria-label="多階段 HPO">
        <h6>多階段 HPO（白名單參數、validation 中位數 pruning、不含 golden holdout）</h6>
        <p className="muted small">僅在 train／validation 受試者調參；golden holdout 不參與 HPO、早停或 SWA 選擇。</p>
        <div className="pytorch-experiment-controls">
          <label className="field">
            <span>parameterSpace JSON</span>
            <input
              type="text"
              aria-label="HPO parameterSpace"
              value={hpoSpace}
              disabled={Boolean(automationBusy)}
              onChange={(event) => setHpoSpace(event.target.value)}
            />
          </label>
          <label className="field">
            <span>maxTrials（1–30）</span>
            <input
              type="number"
              aria-label="HPO maxTrials"
              min={1}
              max={30}
              value={maxTrials}
              disabled={Boolean(automationBusy)}
              onChange={(event) => setMaxTrials(event.target.value)}
            />
          </label>
          <label className="field">
            <span>stages（1–3）</span>
            <input
              type="number"
              aria-label="HPO stages"
              min={1}
              max={3}
              value={hpoStages}
              disabled={Boolean(automationBusy)}
              onChange={(event) => setHpoStages(event.target.value)}
            />
          </label>
          <label className="field">
            <span>epochsPerStage（逗號分隔）</span>
            <input
              type="text"
              aria-label="HPO epochsPerStage"
              value={epochsPerStage}
              disabled={Boolean(automationBusy)}
              onChange={(event) => setEpochsPerStage(event.target.value)}
            />
          </label>
        </div>
        <div className="form-actions">
          <button type="button" className="btn btn-small" disabled={!completed || Boolean(automationBusy)} onClick={() => void runHpo()}>
            {automationBusy === 'hpo' ? 'HPO 執行中…' : '執行多階段 HPO'}
          </button>
        </div>
        {hpoStudy ? (
          <div aria-label="HPO Study 結果">
            <p className="small">
              <span className="mono">{hpoStudy.studyId}</span> · {hpoStudy.status ?? '—'} · best trial{' '}
              {hpoStudy.bestTrial ? `#${String((hpoStudy.bestTrial as Record<string, unknown>).trialIndex ?? '—')}（objective ${formatScore((hpoStudy.bestTrial as Record<string, unknown>).objective)}）` : '—'}{' '}
              · job {(hpoStudy.bestTrial as Record<string, unknown> | null)?.jobId ? String((hpoStudy.bestTrial as Record<string, unknown>).jobId) : '—'}
            </p>
            <table className="pytorch-table" aria-label="HPO 試驗清單">
              <thead>
                <tr>
                  <th>#</th>
                  <th>status</th>
                  <th>objective</th>
                  <th>jobId</th>
                  <th>params</th>
                </tr>
              </thead>
              <tbody>
                {(hpoStudy.trials ?? []).slice(0, 30).map((trial, index) => {
                  const raw = trial as Record<string, unknown>
                  return (
                    <tr key={String(raw.trialIndex ?? index)}>
                      <td>{String(raw.trialIndex ?? index + 1)}</td>
                      <td>{String(raw.status ?? '—')}</td>
                      <td>{formatScore(raw.objective)}</td>
                      <td className="mono">{String(raw.jobId ?? '—')}</td>
                      <td className="mono small">{JSON.stringify(raw.params ?? {})}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted small">尚無 HPO study；HPO 不會使用 golden holdout 受試者。</p>
        )}
      </section>

      <section className="pytorch-runtime-block" aria-label="自動化閘門與晉升">
        <h6>Golden Holdout 自動化評測、閘門、Champion／Challenger 與 reload</h6>
        <p className="muted small">
          研究部署閘門（非正式 A1 Gate）：policy minBalancedAccuracy {formatScore(policy.minBalancedAccuracy)} ·
          requireBaselineWin {String(policy.requireBaselineWin)} · minMasked {formatScore(policy.minMaskedBalancedAccuracy)} ·
          maxNoise {formatScore(policy.maxNoiseBalancedAccuracy)} · atol {String(policy.atol)} · maxP99LatencyMs{' '}
          {String(policy.maxP99LatencyMs)}
        </p>
        <div className="form-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={!completed || Boolean(automationBusy)}
            onClick={() => void runEvaluation()}
          >
            {automationBusy === 'evaluate' ? '自動化評測中…' : '執行 golden holdout 自動化評測與閘門'}
          </button>
        </div>
        {selectedEvaluation ? (
          <div aria-label="自動化評測結果">
            <dl className="summary-list">
              <dt>評測</dt>
              <dd>
                <span className="mono">{selectedEvaluation.id}</span> · job {selectedEvaluation.jobId} · split{' '}
                {selectedEvaluation.evaluationSplit ?? selectedEvaluation.split ?? '—'} · gate{' '}
                <span className={`pytorch-badge gate-status-${selectedEvaluation.gateStatus ?? selectedEvaluation.gate?.overall?.status ?? 'not_executed'}`}>
                  {gateLabel(selectedEvaluation.gateStatus ?? selectedEvaluation.gate?.overall?.status ?? 'not_executed')}
                </span>
              </dd>
              <dt>核心指標</dt>
              <dd>
                balancedAccuracy {formatScore(selectedEvaluation.balancedAccuracy)} · logLoss {formatScore(selectedEvaluation.logLoss)} ·
                macroF1 {formatScore(selectedEvaluation.macroF1)} · Cohen κ {formatScore(selectedEvaluation.cohenKappa)}
              </dd>
              <dt>P10／最差受試者</dt>
              <dd>
                P10 {formatScore(selectedEvaluation.subjectSummary?.p10)} · 最差{' '}
                {selectedEvaluation.subjectSummary?.worstSubject ?? '—'}（{formatScore(selectedEvaluation.subjectSummary?.worstBalancedAccuracy)}）·
                標準差 {formatScore(selectedEvaluation.subjectSummary?.std)} · 受試者數{' '}
                {selectedEvaluation.subjectSummary?.subjectCount ?? '—'}
              </dd>
              <dt>報告 SHA-256</dt>
              <dd className="mono small break-all">{selectedEvaluation.reportSha256 ?? '—'}</dd>
            </dl>
            <ul className="pytorch-gate-check-list" aria-label="自動化閘門檢查">
              {(selectedEvaluation.gate?.checks ?? []).map((check) => (
                <GateCheckItem key={check.check_id} check={check} />
              ))}
            </ul>
            {selectedEvaluation.baselineLadder ? (
              <div aria-label="Baseline Ladder">
                <h6>Baseline Ladder（Dummy → 傳統 baseline → Champion → Challenger）</h6>
                <table className="pytorch-table" aria-label="Baseline Ladder 清單">
                  <thead>
                    <tr>
                      <th>baseline</th>
                      <th>available</th>
                      <th>balancedAccuracy</th>
                      <th>logLoss</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(selectedEvaluation.baselineLadder.entries ?? []).map((entry) => {
                      const metrics = (entry.metrics ?? {}) as Record<string, unknown>
                      return (
                        <tr key={entry.name}>
                          <td>{entry.name}</td>
                          <td>{entry.available ? '是' : `否（${entry.reason ?? '—'}）`}</td>
                          <td>{formatScore(metrics.balancedAccuracy)}</td>
                          <td>{formatScore(metrics.logLoss)}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            ) : null}
            <p className="muted small">
              壓力測試：channel masking{' '}
              {String((selectedEvaluation.pressureTests as Record<string, unknown> | undefined)?.channelMasking
                ? ((selectedEvaluation.pressureTests as Record<string, unknown>).channelMasking as Record<string, unknown>)?.executed
                : false)}{' '}
              · frequency noise{' '}
              {String((selectedEvaluation.pressureTests as Record<string, unknown> | undefined)?.frequencyNoise
                ? ((selectedEvaluation.pressureTests as Record<string, unknown>).frequencyNoise as Record<string, unknown>)?.executed
                : false)}
            </p>
          </div>
        ) : (
          <p className="muted small">尚無自動化 golden holdout 評測；請先記錄 provenance／holdout 並完成訓練工作。</p>
        )}

        <div className="pytorch-experiment-controls">
          <label className="field">
            <span>要晉升的評測</span>
            <select
              aria-label="要晉升的自動化評測"
              value={selectedEvaluationId}
              disabled={Boolean(automationBusy) || evaluations.length === 0}
              onChange={(event) => setSelectedEvaluationId(event.target.value)}
            >
              {evaluations.length === 0 ? <option value="">尚無評測</option> : null}
              {evaluations.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.id} · {item.jobId} · {gateLabel(item.gateStatus ?? item.gate?.overall?.status ?? 'not_executed')}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>minImprovement（0–1）</span>
            <input
              type="number"
              aria-label="晉升 minImprovement"
              min={0}
              max={1}
              step={0.01}
              value={minImprovement}
              disabled={Boolean(automationBusy)}
              onChange={(event) => setMinImprovement(event.target.value)}
            />
          </label>
          <label className="field">
            <span>
              <input
                type="checkbox"
                aria-label="晉升後自動 reload"
                checked={autoReload}
                disabled={Boolean(automationBusy)}
                onChange={(event) => setAutoReload(event.target.checked)}
              />{' '}
              autoReload（warm-up 驗證後才切換 active）
            </span>
          </label>
        </div>
        <div className="form-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={!selectedEvaluation || Boolean(automationBusy)}
            onClick={() => void promote()}
          >
            {automationBusy === 'promote' ? '晉升檢查中…' : '晉升 Champion（Champion vs Challenger）'}
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={!champion || Boolean(automationBusy)}
            onClick={() => void reloadChampion()}
          >
            {automationBusy === 'reload' ? 'reload 中…' : '安全 reload 目前 Champion'}
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={!deployment?.previous || Boolean(automationBusy)}
            onClick={() => void rollback()}
          >
            {automationBusy === 'rollback' ? 'rollback 中…' : 'Rollback 至上一個 Champion'}
          </button>
        </div>
        <dl className="summary-list" aria-label="Champion 與 Challenger 狀態">
          <dt>Champion</dt>
          <dd>
            {champion
              ? `${champion.modelName ?? champion.modelId ?? '—'} v${champion.version ?? '—'} · job ${champion.jobId ?? '—'} · eval ${champion.evaluationId ?? '—'} · balancedAccuracy ${formatScore(champion.balancedAccuracy)}`
              : '尚未晉升 Champion'}
          </dd>
          <dt>Challenger</dt>
          <dd>
            {challenger
              ? `${String(challenger.modelName ?? challenger.modelId ?? '—')} v${String(challenger.version ?? '—')} · job ${String(challenger.jobId ?? '—')} · eval ${String(challenger.evaluationId ?? '—')} · balancedAccuracy ${formatScore(challenger.balancedAccuracy)}`
              : '尚無 Challenger 評測'}
          </dd>
          <dt>Active／Pending reload</dt>
          <dd>
            {deployment?.active ? `v${deployment.active.version ?? '—'} · eval ${deployment.active.evaluationId ?? '—'}` : '—'} · pendingReload{' '}
            {String(deployment?.pendingReload ?? false)} · 上一個{' '}
            {deployment?.previous ? `v${deployment.previous.version ?? '—'}` : '無'}
          </dd>
          <dt>最近晉升紀錄</dt>
          <dd>
            {lastPromotion
              ? `${lastPromotion.promotionId ?? lastPromotion.promotion.promotionId} · ${String((lastPromotion.promotion as Record<string, unknown>).reloadStatus ?? '—')} · artifact ${String((lastPromotion.artifact as Record<string, unknown> | undefined)?.artifactId ?? '—')}`
              : promotions.length > 0
                ? `${promotions[0].promotionId} · ${promotions[0].reloadStatus ?? '—'}`
                : '尚無晉升紀錄'}
          </dd>
          {lastDeploymentEvent ? (
            <>
              <dt>最近安全 reload／rollback</dt>
              <dd>
                {String(lastDeploymentEvent.event ?? '—')} · {String(lastDeploymentEvent.status ?? '—')} · operator{' '}
                {String(lastDeploymentEvent.operator ?? '—')}
              </dd>
            </>
          ) : null}
        </dl>
        <p className="muted small">
          Artifact Registry 會登錄 ONNX 與晉升報告；rollback 與 reload 都需通過 contract guard 與 warm-up。Ledger：
          {automation?.ledger?.valid === true
            ? `有效（${automation.ledger.eventCount ?? 0} events，head ${shortSha(typeof automation.ledger.headHash === 'string' ? automation.ledger.headHash : null)}）`
            : '未取得或無效'}
        </p>
      </section>

      <section className="pytorch-runtime-block" aria-label="重訓觸發">
        <h6>新資料量／通道分布漂移觸發重訓</h6>
        <div className="pytorch-experiment-controls">
          <label className="field">
            <span>
              <input
                type="checkbox"
                aria-label="觸發時自動提交重訓"
                checked={autoSubmit}
                disabled={Boolean(automationBusy)}
                onChange={(event) => setAutoSubmit(event.target.checked)}
              />{' '}
              autoSubmit（自動提交重訓工作，仍沿用鎖定 holdout）
            </span>
          </label>
        </div>
        <div className="form-actions">
          <button type="button" className="btn btn-small" disabled={!completed || Boolean(automationBusy)} onClick={() => void checkTriggers()}>
            {automationBusy === 'triggers' ? '檢查中…' : '檢查新資料／漂移並觸發重訓'}
          </button>
        </div>
        {triggerReport ? (
          <dl className="summary-list" aria-label="重訓觸發報告">
            <dt>觸發</dt>
            <dd>
              {triggerReport.triggered ? `是（${(triggerReport.triggers ?? []).join('、')}）` : '否'} · job{' '}
              {triggerReport.jobId ?? '—'} · checked {formatDateTime(triggerReport.checkedAt)}
            </dd>
            <dt>建議</dt>
            <dd className="small">{triggerReport.recommendation ?? '—'}</dd>
            <dt>新資料／漂移</dt>
            <dd className="small">
              added {formatMaybeNumber((triggerReport.newData as Record<string, unknown> | undefined)?.addedCount)} · changed{' '}
              {formatMaybeNumber((triggerReport.newData as Record<string, unknown> | undefined)?.changedCount)} · drift executed{' '}
              {String((triggerReport.dataDrift as Record<string, unknown> | undefined)?.executed ?? false)} · drift triggered{' '}
              {String((triggerReport.dataDrift as Record<string, unknown> | undefined)?.triggered ?? false)}
            </dd>
            {triggerReport.triggerJobId ? (
              <>
                <dt>自動提交重訓工作</dt>
                <dd className="mono">{triggerReport.triggerJobId}</dd>
              </>
            ) : null}
          </dl>
        ) : (
          <p className="muted small">尚無重訓觸發檢查結果。</p>
        )}
      </section>
    </section>
  )
}

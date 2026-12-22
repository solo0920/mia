import { useEffect, useMemo, useState } from 'react'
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

function metricPercent(report: PyTorchEvaluationReport, name: string): string {
  const metric = report.metrics.find((item) => item.name === name)
  return formatScore(typeof metric?.value === 'number' ? metric.value : undefined)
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
  const setMode = usePyTorchStore((s) => s.setMode)

  const [selectedJobId, setSelectedJobId] = useState('')
  const [datasetKey, setDatasetKey] = useState('')
  const [maxEpochsInput, setMaxEpochsInput] = useState('')
  const [notes, setNotes] = useState('')
  const [detailId, setDetailId] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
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

  useEffect(() => {
    if (activeModule !== 'pytorch' || mode !== 'acceptance') return
    void ensureWorkbench(Boolean(workbench))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeModule, mode])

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
          </div>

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

import { useState } from 'react'
import type { PyTorchTrainingJob, PyTorchWorkbenchContext } from '../../../shared/types'
import { formatDateTime } from '../lib/mia'
import { shortSha } from '../lib/pytorch-workbench'
import { PyTorchAutomationPanel } from './PyTorchAutomationPanel'
import { usePyTorchStore } from '../store/pytorch-store'

function formatBytes(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MiB`
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GiB`
}

function formatMs(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return `${value.toFixed(3)} ms`
}

export function PyTorchRuntimePanel({
  workbench,
  selectedJob
}: {
  workbench: PyTorchWorkbenchContext | null
  selectedJob: PyTorchTrainingJob | null
}): React.JSX.Element {
  const exportingFormat = usePyTorchStore((s) => s.exportingFormat)
  const exportError = usePyTorchStore((s) => s.exportError)
  const lastExport = usePyTorchStore((s) => s.lastExport)
  const benchmarking = usePyTorchStore((s) => s.benchmarking)
  const benchmarkError = usePyTorchStore((s) => s.benchmarkError)
  const lastBenchmark = usePyTorchStore((s) => s.lastBenchmark)
  const adapting = usePyTorchStore((s) => s.adapting)
  const adaptError = usePyTorchStore((s) => s.adaptError)
  const lastAdaptation = usePyTorchStore((s) => s.lastAdaptation)
  const loadWorkbench = usePyTorchStore((s) => s.loadWorkbench)
  const exportModel = usePyTorchStore((s) => s.exportModel)
  const benchmarkModel = usePyTorchStore((s) => s.benchmarkModel)
  const adaptModel = usePyTorchStore((s) => s.adaptModel)

  const [iterations, setIterations] = useState('8')
  const [warmup, setWarmup] = useState('2')
  const [method, setMethod] = useState<'adabn' | 'finetune'>('adabn')
  const [steps, setSteps] = useState('10')
  const [learningRate, setLearningRate] = useState('0.001')
  const [momentum, setMomentum] = useState('0.1')
  const [freezePrefixes, setFreezePrefixes] = useState('block1')
  const [calibrationSubjects, setCalibrationSubjects] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  const artifacts = workbench?.artifacts ?? []
  const deployment = workbench?.serviceDeployment ?? null
  const completed = selectedJob?.status === 'completed'

  const runBenchmark = async (): Promise<void> => {
    if (!selectedJob) return
    const parsedIterations = Number(iterations)
    const parsedWarmup = Number(warmup)
    if (!Number.isInteger(parsedIterations) || parsedIterations < 1 || parsedIterations > 200) {
      setFormError('量測 iterations 必須是 1–200 整數')
      return
    }
    if (!Number.isInteger(parsedWarmup) || parsedWarmup < 0 || parsedWarmup > 50) {
      setFormError('量測 warmup 必須是 0–50 整數')
      return
    }
    setFormError(null)
    await benchmarkModel(selectedJob.id, { iterations: parsedIterations, warmup: parsedWarmup })
  }

  const runAdapt = async (): Promise<void> => {
    if (!selectedJob) return
    const parsedSteps = Number(steps)
    const parsedLr = Number(learningRate)
    const parsedMomentum = Number(momentum)
    if (!Number.isInteger(parsedSteps) || parsedSteps < 1 || parsedSteps > 200) {
      setFormError('校準 steps 必須是 1–200 整數')
      return
    }
    if (!Number.isFinite(parsedLr) || parsedLr < 1e-6 || parsedLr > 0.1) {
      setFormError('learningRate 必須介於 1e-6–0.1')
      return
    }
    if (!Number.isFinite(parsedMomentum) || parsedMomentum < 0.01 || parsedMomentum > 1) {
      setFormError('momentum 必須介於 0.01–1')
      return
    }
    const subjects = calibrationSubjects
      .split(/[,\s，]+/)
      .map((item) => item.trim())
      .filter(Boolean)
    const prefixes = freezePrefixes
      .split(/[,\s，]+/)
      .map((item) => item.trim())
      .filter(Boolean)
    setFormError(null)
    await adaptModel(selectedJob.id, {
      method,
      steps: parsedSteps,
      learningRate: parsedLr,
      momentum: parsedMomentum,
      ...(method === 'finetune' && prefixes.length > 0 ? { freezePrefixes: prefixes } : {}),
      ...(subjects.length > 0 ? { calibrationSubjects: subjects } : {})
    })
  }

  return (
    <section className="settings-section pytorch-runtime-panel" aria-label="匯出、效能量測與部署治理">
      <div className="pytorch-section-head">
        <h4>部署治理、匯出與效能量測（研究）</h4>
        <span className="muted small">
          研究用途；匯出 parity 只確認數值一致性，量測受硬體影響，不宣稱臨床即時性或醫療器材部署。
        </span>
      </div>
      {!completed ? (
        <p className="muted small">請先在「模型驗收」選擇一筆已完成的後端訓練工作，才能匯出、量測或校準。</p>
      ) : (
        <p className="muted small">
          目前工作：<span className="mono">{selectedJob!.id}</span>（{selectedJob!.modelName} v{selectedJob!.version}）
        </p>
      )}

      <section className="pytorch-runtime-block" aria-label="ONNX 與 TorchScript 匯出">
        <h5>ONNX／TorchScript 匯出與一致性測試</h5>
        <div className="form-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={!completed || exportingFormat !== null}
            onClick={() => selectedJob && void exportModel(selectedJob.id, 'onnx')}
          >
            {exportingFormat === 'onnx' ? 'ONNX 匯出與 parity 檢查中…' : '匯出 ONNX 並驗證一致性'}
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={!completed || exportingFormat !== null}
            onClick={() => selectedJob && void exportModel(selectedJob.id, 'torchscript')}
          >
            {exportingFormat === 'torchscript' ? 'TorchScript 匯出與 parity 檢查中…' : '匯出 TorchScript 並驗證一致性'}
          </button>
          <span className="muted small">parity 容差 atol 1e-3；使用固定 dummy input 與 checkpoint 重新載入模型比對。</span>
        </div>
        {exportError ? (
          <div className="error-box" role="alert">
            {exportError}
          </div>
        ) : null}
        {lastExport ? (
          <div className="pytorch-runtime-result" aria-label="模型匯出結果">
            <dl className="summary-list">
              <dt>格式／檔案</dt>
              <dd>
                {lastExport.format} · <span className="mono">{lastExport.filename}</span> · {formatBytes(lastExport.sizeBytes)}
              </dd>
              <dt>Parity</dt>
              <dd>
                <span className={`pytorch-badge ${lastExport.parityPassed ? 'gate-status-passed' : 'gate-status-failed'}`}>
                  {lastExport.parityPassed ? '一致 (passed)' : '不一致'}
                </span>{' '}
                maxAbsDiff {lastExport.maxAbsDiff} · input {JSON.stringify(lastExport.inputShape)} → output{' '}
                {JSON.stringify(lastExport.outputShape)}
              </dd>
              <dt>SHA-256</dt>
              <dd className="mono small break-all">{lastExport.sha256}</dd>
              <dt>Artifact Registry</dt>
              <dd className="small">
                {lastExport.artifactId
                  ? `${lastExport.artifactId}（restricted／local_only，研究用途）`
                  : lastExport.artifactRegistryError
                    ? `未登錄：${lastExport.artifactRegistryError}`
                    : '未登錄'}
              </dd>
              <dt>備註</dt>
              <dd className="small">{lastExport.researchNote}</dd>
            </dl>
          </div>
        ) : null}
      </section>

      <section className="pytorch-runtime-block" aria-label="模型大小與延遲量測">
        <h5>模型大小／CPU-GPU latency／記憶體峰值量測</h5>
        <div className="pytorch-experiment-controls">
          <label className="field">
            <span>Iterations（1–200）</span>
            <input
              type="number"
              aria-label="量測 iterations"
              min={1}
              max={200}
              value={iterations}
              disabled={benchmarking}
              onChange={(event) => setIterations(event.target.value)}
            />
          </label>
          <label className="field">
            <span>Warmup（0–50）</span>
            <input
              type="number"
              aria-label="量測 warmup"
              min={0}
              max={50}
              value={warmup}
              disabled={benchmarking}
              onChange={(event) => setWarmup(event.target.value)}
            />
          </label>
        </div>
        <div className="form-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={!completed || benchmarking}
            onClick={() => void runBenchmark()}
          >
            {benchmarking ? '量測中…' : '量測模型大小、latency 與記憶體峰值'}
          </button>
        </div>
        {benchmarkError ? (
          <div className="error-box" role="alert">
            {benchmarkError}
          </div>
        ) : null}
        {lastBenchmark ? (
          <div className="pytorch-runtime-result" aria-label="效能量測結果">
            <dl className="summary-list">
              <dt>模型大小</dt>
              <dd>
                參數 {lastBenchmark.size.parameterCount.toLocaleString('en-US')}（{formatBytes(lastBenchmark.size.parameterBytes)}）·
                checkpoint {formatBytes(lastBenchmark.size.checkpointBytes)} · 原始碼 {formatBytes(lastBenchmark.size.sourceBytes)}
              </dd>
              <dt>CPU latency</dt>
              <dd>
                {lastBenchmark.latency.cpu.available
                  ? `batch ${lastBenchmark.latency.cpu.batchSize} · mean ${formatMs(lastBenchmark.latency.cpu.meanMs)} · p50 ${formatMs(lastBenchmark.latency.cpu.p50Ms)} · p95 ${formatMs(lastBenchmark.latency.cpu.p95Ms)}（n=${lastBenchmark.latency.cpu.iterations}）`
                  : `不可用：${lastBenchmark.latency.cpu.reason ?? '—'}`}
              </dd>
              <dt>GPU latency</dt>
              <dd>
                {lastBenchmark.latency.gpu.available
                  ? `batch ${lastBenchmark.latency.gpu.batchSize} · mean ${formatMs(lastBenchmark.latency.gpu.meanMs)} · p50 ${formatMs(lastBenchmark.latency.gpu.p50Ms)} · p95 ${formatMs(lastBenchmark.latency.gpu.p95Ms)}`
                  : `不可用：${lastBenchmark.latency.gpu.reason ?? 'cuda_unavailable'}`}
              </dd>
              <dt>記憶體峰值</dt>
              <dd>
                process RSS {formatBytes(lastBenchmark.memory.processPeakRssBytes)} · CUDA allocated{' '}
                {formatBytes(lastBenchmark.memory.cudaPeakAllocatedBytes)}
              </dd>
              <dt>備註</dt>
              <dd className="small">{lastBenchmark.researchNote}</dd>
            </dl>
          </div>
        ) : null}
      </section>

      <section className="pytorch-runtime-block" aria-label="D 階段跨受試者校準">
        <h5>D 階段：AdaBN／fine-tune 跨受試者校準</h5>
        <p className="muted small">
          僅使用非 test 的校準受試者（預設 job validation；可自訂但不可包含保留 test）；校準前後指標只在校準段比較，來源 checkpoint 不變。
        </p>
        <div className="pytorch-experiment-controls">
          <label className="field">
            <span>方法</span>
            <select
              aria-label="校準方法"
              value={method}
              disabled={adapting}
              onChange={(event) => setMethod(event.target.value as 'adabn' | 'finetune')}
            >
              <option value="adabn">AdaBN（更新 BatchNorm running stats）</option>
              <option value="finetune">Fine-tune（複製模型後微調）</option>
            </select>
          </label>
          <label className="field">
            <span>Steps（1–200）</span>
            <input
              type="number"
              aria-label="校準 steps"
              min={1}
              max={200}
              value={steps}
              disabled={adapting}
              onChange={(event) => setSteps(event.target.value)}
            />
          </label>
          <label className="field">
            <span>Learning rate</span>
            <input
              type="number"
              aria-label="校準 learning rate"
              step={1e-5}
              value={learningRate}
              disabled={adapting}
              onChange={(event) => setLearningRate(event.target.value)}
            />
          </label>
          <label className="field">
            <span>Momentum（AdaBN）</span>
            <input
              type="number"
              aria-label="校準 momentum"
              min={0.01}
              max={1}
              step={0.05}
              value={momentum}
              disabled={adapting}
              onChange={(event) => setMomentum(event.target.value)}
            />
          </label>
          <label className="field">
            <span>Freeze prefixes（fine-tune，逗號分隔）</span>
            <input
              type="text"
              aria-label="校準 freeze prefixes"
              value={freezePrefixes}
              disabled={adapting || method !== 'finetune'}
              onChange={(event) => setFreezePrefixes(event.target.value)}
            />
          </label>
          <label className="field">
            <span>校準受試者（選填，預設 validation）</span>
            <input
              type="text"
              aria-label="校準受試者"
              value={calibrationSubjects}
              placeholder="例如 S008"
              disabled={adapting}
              onChange={(event) => setCalibrationSubjects(event.target.value)}
            />
          </label>
        </div>
        <div className="form-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={!completed || adapting}
            onClick={() => void runAdapt()}
          >
            {adapting ? '校準中…' : '執行 AdaBN／fine-tune 校準'}
          </button>
        </div>
        {adaptError ? (
          <div className="error-box" role="alert">
            {adaptError}
          </div>
        ) : null}
        {lastAdaptation ? (
          <div className="pytorch-runtime-result" aria-label="跨受試者校準結果">
            <dl className="summary-list">
              <dt>校準</dt>
              <dd>
                {lastAdaptation.adaptationId} · {lastAdaptation.method} · 受試者{' '}
                {lastAdaptation.calibrationSubjects.join('、')} · {lastAdaptation.epochCount} epochs · steps{' '}
                {lastAdaptation.steps}
              </dd>
              <dt>校準段 Balanced accuracy</dt>
              <dd>
                {lastAdaptation.before.balancedAccuracy.toFixed(4)} →{' '}
                {lastAdaptation.after.balancedAccuracy.toFixed(4)}（Δ {lastAdaptation.deltaBalancedAccuracy >= 0 ? '+' : ''}
                {lastAdaptation.deltaBalancedAccuracy.toFixed(4)}）
              </dd>
              <dt>Checkpoint</dt>
              <dd className="mono small break-all">
                {shortSha(lastAdaptation.adaptedCheckpointSha256)} · {lastAdaptation.sourceModelUnchanged ? '來源模型未修改' : '來源模型狀態未知'}
              </dd>
              <dt>備註</dt>
              <dd className="small">{lastAdaptation.researchNote}</dd>
            </dl>
          </div>
        ) : null}
      </section>

      <section className="pytorch-runtime-block" aria-label="服務分離與 Artifact Registry">
        <h5>評估／訓練服務分離與 Artifact Registry 治理</h5>
        {deployment ? (
          <dl className="summary-list">
            <dt>服務角色</dt>
            <dd>
              {deployment.role} · training {deployment.roles?.training ? '啟用' : '停用'} · evaluation{' '}
              {deployment.roles?.evaluation ? '啟用' : '停用'}
            </dd>
            <dt>憑證</dt>
            <dd>
              global token {deployment.globalTokenConfigured ? '已設定' : '未設定'} · training token{' '}
              {deployment.trainingTokenConfigured ? '已設定' : '未設定'} · evaluation token{' '}
              {deployment.evaluationTokenConfigured ? '已設定' : '未設定'}
            </dd>
            <dt>Artifact Registry</dt>
            <dd>{artifacts.length} 個不可變 artifact 紀錄（restricted／local_only、不可遠端傳輸）</dd>
          </dl>
        ) : (
          <p className="muted small">尚未取得後端服務角色與 registry 狀態。</p>
        )}
        <div className="form-actions">
          <button type="button" className="btn btn-small" onClick={() => void loadWorkbench(true)}>
            重新整理 registry
          </button>
        </div>
        {workbench?.artifactsError ? (
          <div className="error-box" role="alert">
            Artifact registry 讀取失敗：{workbench.artifactsError}
          </div>
        ) : null}
        {artifacts.length > 0 ? (
          <ul className="pytorch-gate-check-list" aria-label="Artifact Registry 清單">
            {artifacts.slice(0, 8).map((artifact) => (
              <li key={artifact.artifact_id} className="small">
                <span className="mono">{artifact.artifact_id}</span> · {artifact.format} · {formatBytes(artifact.sizeBytes)} ·{' '}
                {artifact.modelId ?? '—'} {artifact.version ?? ''} · job {artifact.jobId ?? '—'} ·{' '}
                {artifact.registeredBy} · {formatDateTime(artifact.created_at)}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">尚無 registered artifacts；匯出模型後會自動登錄不可變紀錄。</p>
        )}
      </section>
      <PyTorchAutomationPanel workbench={workbench} selectedJob={selectedJob} />

      {formError ? (
        <div className="error-box" role="alert">
          {formError}
        </div>
      ) : null}
    </section>
  )
}

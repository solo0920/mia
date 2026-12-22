import { useEffect, useMemo, useState } from 'react'
import type { PyTorchWorkbenchConfig } from '../../../shared/types'
import {
  PYTORCH_MODE_LABELS,
  defaultTrainingConfig,
  isActiveTrainingJob,
  shortSha
} from '../lib/pytorch-workbench'
import { useAppStore } from '../store/app-store'
import { usePyTorchStore } from '../store/pytorch-store'
import { useHoverTooltip } from '../components/HoverTooltip'

type NumericField = Exclude<keyof PyTorchWorkbenchConfig, 'datasetId' | 'version'>

const CONFIG_FIELDS: Array<{
  key: NumericField
  label: string
  hint: string
  step: number
  min: number
  max: number
  integer: boolean
}> = [
  { key: 'epochs', label: '訓練 epochs', hint: '1–50', step: 1, min: 1, max: 50, integer: true },
  { key: 'batchSize', label: 'Batch size', hint: '1–512', step: 1, min: 1, max: 512, integer: true },
  { key: 'learningRate', label: '學習率', hint: '1e-6–1', step: 0.0001, min: 1e-6, max: 1, integer: false },
  { key: 'seed', label: '隨機 seed', hint: '整數', step: 1, min: 0, max: 2147483647, integer: true },
  { key: 'f1', label: 'F1 濾波器數', hint: '1–128', step: 1, min: 1, max: 128, integer: true },
  { key: 'd', label: '深度倍率 D', hint: '1–8', step: 1, min: 1, max: 8, integer: true },
  { key: 'f2', label: 'F2 特徵圖數', hint: '1–256', step: 1, min: 1, max: 256, integer: true },
  { key: 'kernelLength', label: '卷積核長度', hint: '3–513', step: 1, min: 3, max: 513, integer: true },
  { key: 'dropout', label: 'Dropout', hint: '0–0.95', step: 0.05, min: 0, max: 0.95, integer: false },
  { key: 'maxFilesPerSubject', label: '每受試者最多檔案數', hint: '1–64', step: 1, min: 1, max: 64, integer: true },
  { key: 'maxEpochsPerRecording', label: '每檔最多 epochs', hint: '1–512', step: 1, min: 1, max: 512, integer: true }
]

export function PyTorchTrainingView(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const setActiveModule = useAppStore((s) => s.setActiveModule)
  const setSettingsCategory = useAppStore((s) => s.setSettingsCategory)
  const overview = usePyTorchStore((s) => s.overview)
  const selectedModelId = usePyTorchStore((s) => s.selectedModelId)
  const source = usePyTorchStore((s) => s.source)
  const mode = usePyTorchStore((s) => s.mode)
  const draft = usePyTorchStore((s) => s.draft)
  const workbench = usePyTorchStore((s) => s.workbench)
  const workbenchLoading = usePyTorchStore((s) => s.workbenchLoading)
  const workbenchError = usePyTorchStore((s) => s.workbenchError)
  const submitting = usePyTorchStore((s) => s.submitting)
  const trainError = usePyTorchStore((s) => s.trainError)
  const ensureWorkbench = usePyTorchStore((s) => s.ensureWorkbench)
  const loadWorkbench = usePyTorchStore((s) => s.loadWorkbench)
  const submitTraining = usePyTorchStore((s) => s.submitTraining)

  const model = overview?.models.find((item) => item.id === selectedModelId) ?? null
  const datasets = workbench?.datasets ?? []
  const [config, setConfig] = useState<PyTorchWorkbenchConfig>(() => defaultTrainingConfig())
  const [notes, setNotes] = useState('')
  const datasetInfoTip = useHoverTooltip(
    '從後端資料根目錄讀取實際 EEG，依受試者排序切分；保留 test 受試者只供驗收，不進訓練 worker。',
    'hover-tooltip pytorch-dataset-tooltip'
  )
  const datasetSelectTip = useHoverTooltip(
    <span>
      <strong>資料集</strong>：選擇後端資料根目錄中的實際 EEG 資料集，決定 train／validation／保留 test 切分。
    </span>,
    'hover-tooltip pytorch-dataset-tooltip'
  )
  const configInfoTip = useHoverTooltip(
    '後端會先以 AST 白名單驗證原始碼，再於獨立 worker 程序載入模型；資料僅使用 train／validation 受試者，前處理統計只在 train 上 fit，checkpoint 與 model.py 快照一併保存。',
    'hover-tooltip pytorch-config-tooltip'
  )

  useEffect(() => {
    if (activeModule !== 'pytorch' || mode !== 'training') return
    void ensureWorkbench(Boolean(workbench))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeModule, mode])

  useEffect(() => {
    if (datasets.length === 0) return
    if (datasets.some((item) => item.id === config.datasetId && item.version === config.version)) return
    setConfig((current) => ({
      ...current,
      datasetId: datasets[0]!.id,
      version: datasets[0]!.version
    }))
  }, [datasets, config.datasetId, config.version])

  const activeJobs = useMemo(() => (workbench?.jobs ?? []).filter(isActiveTrainingJob), [workbench])
  useEffect(() => {
    if (activeModule !== 'pytorch' || mode !== 'training' || activeJobs.length === 0) return
    const timer = window.setInterval(() => {
      void loadWorkbench(true)
    }, 1500)
    return () => window.clearInterval(timer)
  }, [activeModule, mode, activeJobs.length, loadWorkbench])

  const selectedDataset = datasets.find(
    (item) => item.id === config.datasetId && item.version === config.version
  )
  const configInvalid = useMemo(() => {
    if (!selectedDataset) return '請選擇可用的後端 EEG 資料集'
    for (const field of CONFIG_FIELDS) {
      const value = config[field.key]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < field.min || value > field.max) {
        return `${field.label} 必須介於 ${field.min}–${field.max}`
      }
      if (field.integer && !Number.isInteger(value)) return `${field.label} 必須是整數`
    }
    return null
  }, [config, selectedDataset])
  const unsavedDraft = Boolean(source && mode === 'edit' && draft !== source.content)

  const openBackendSettings = (): void => {
    setSettingsCategory('backend')
    setActiveModule('settings')
  }

  if (!model) {
    return (
      <div className="pytorch-state">
        <p className="muted">請先從左側選擇模型。</p>
      </div>
    )
  }
  if (!workbench && workbenchLoading) {
    return (
      <div className="pytorch-state">
        <p>正在載入後端工作台狀態與實際 EEG 資料集…</p>
      </div>
    )
  }
  if (workbench && !workbench.backendConfigured) {
    return (
      <div className="pytorch-state pytorch-backend-empty">
        <h3>後端執行模式需要遠端後端</h3>
        <p className="muted">{workbench.backendError ?? '尚未設定遠端後端 URL。'}</p>
        <p className="muted small">
          請在「設定 → 遠端後端」輸入 x570 後端 URL 與 API Token；交付後端訓練時，模型原始碼會送至後端靜態驗證、建立快照並以隔離 worker 訓練。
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

  const submit = async (): Promise<void> => {
    if (configInvalid || submitting) return
    const job = await submitTraining(config, notes)
    if (job) setNotes('')
  }

  const nonTestSubjects = selectedDataset
    ? selectedDataset.subjects.filter((subject) => !selectedDataset.testSubjects.includes(subject))
    : []
  const validationSubjects = nonTestSubjects.slice(-1)
  const trainSubjects = nonTestSubjects.slice(0, -1)
  const testSubjects = selectedDataset?.testSubjects ?? []
  const subjectChips = (subjects: string[]): React.JSX.Element =>
    subjects.length > 0 ? (
      <>
        {subjects.map((subject) => (
          <span key={subject} className="pytorch-subject-chip">
            {subject}
          </span>
        ))}
      </>
    ) : (
      <span className="muted small">—</span>
    )

  return (
    <div className="pytorch-training-view">
      <div className="pytorch-mode-toolbar">
        <div className="pytorch-mode-toolbar-info">
          <h3>交付後端執行訓練</h3>
          <span className="muted small">
            模型 {model.name} v{model.version} · 使用已儲存原始碼（SHA-256 {shortSha(source?.sha256)}）
          </span>
        </div>
        <div className="pytorch-code-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={workbenchLoading}
            onClick={() => void loadWorkbench(false)}
          >
            {workbenchLoading ? '重新整理中…' : '重新整理歷史'}
          </button>
        </div>
      </div>

      {workbenchError ? (
        <div className="error-box" role="alert">
          {workbenchError}
        </div>
      ) : null}
      {trainError ? (
        <div className="error-box" role="alert">
          {trainError}
        </div>
      ) : null}
      {unsavedDraft ? (
        <div className="warning-banner" role="alert">
          目前有未儲存的原始碼變更；請先到「{PYTORCH_MODE_LABELS.edit}」儲存或取消，再交付訓練。
        </div>
      ) : null}

      <div className="pytorch-training-layout">
        <form
          className="pytorch-training-form"
          aria-label="後端訓練設定"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <section className="settings-section pytorch-dataset-info" aria-label="訓練資料集資訊">
            <div className="pytorch-dataset-head">
              <div>
                <h4
                  {...datasetInfoTip.triggerProps}
                  className="pytorch-has-tooltip"
                  tabIndex={0}
                >
                  訓練資料集（實際 EEG）
                </h4>
                {datasetInfoTip.tooltip}
              </div>
              {selectedDataset ? (
                <div className="pytorch-dataset-badges">
                  <span className="pytorch-badge version">{selectedDataset.subjects.length} 位受試者</span>
                  <span className="pytorch-badge api">
                    {selectedDataset.fileCount} 檔 · {selectedDataset.formats.join('／')}
                  </span>
                </div>
              ) : null}
            </div>
            {datasets.length === 0 ? (
              <div className="pytorch-inline-empty">
                <p className="muted small">
                  後端資料根目錄的 <span className="mono">raw/&lt;dataset-id&gt;/&lt;version&gt;/</span> 尚無可用的 EDF／FIF／BDF 檔案。
                </p>
              </div>
            ) : (
              <>
                <div className="field pytorch-dataset-select">
                  <select
                    aria-label="訓練資料集"
                    {...datasetSelectTip.triggerProps}
                    value={`${config.datasetId}@${config.version}`}
                    onChange={(event) => {
                      const [datasetId, version] = event.target.value.split('@')
                      if (!datasetId || !version) return
                      setConfig((current) => ({ ...current, datasetId, version }))
                    }}
                  >
                    {datasets.map((dataset) => (
                      <option key={`${dataset.id}@${dataset.version}`} value={`${dataset.id}@${dataset.version}`}>
                        {dataset.name}（{dataset.id}@{dataset.version}，{dataset.fileCount} 檔）
                      </option>
                    ))}
                  </select>
                  {datasetSelectTip.tooltip}
                </div>
                {selectedDataset ? (
                  <>
                    <div className="pytorch-dataset-splits" aria-label="受試者切分">
                      <div className="pytorch-dataset-split-card split-train" aria-label="訓練受試者 train">
                        <div className="pytorch-dataset-split-head">
                          <span className="pytorch-split-dot" aria-hidden="true" />
                          <strong>訓練 train</strong>
                          <span className="muted small">{trainSubjects.length} 位</span>
                        </div>
                        <div className="pytorch-subject-chips">{subjectChips(trainSubjects)}</div>
                      </div>
                      <div className="pytorch-dataset-split-card split-validation" aria-label="驗證受試者 validation">
                        <div className="pytorch-dataset-split-head">
                          <span className="pytorch-split-dot" aria-hidden="true" />
                          <strong>驗證 validation</strong>
                          <span className="muted small">{validationSubjects.length} 位</span>
                        </div>
                        <div className="pytorch-subject-chips">{subjectChips(validationSubjects)}</div>
                      </div>
                      <div className="pytorch-dataset-split-card split-test" aria-label="保留 test 受試者">
                        <div className="pytorch-dataset-split-head">
                          <span className="pytorch-split-dot" aria-hidden="true" />
                          <strong>保留 test（驗收）</strong>
                          <span className="muted small">{testSubjects.length} 位</span>
                        </div>
                        <div className="pytorch-subject-chips">{subjectChips(testSubjects)}</div>
                        <span className="muted small">訓練 worker 不會讀取</span>
                      </div>
                    </div>
                    <div className="pytorch-dataset-foot muted small">
                      <span>
                        格式：{selectedDataset.formats.join('、')} · 檔案總數 {selectedDataset.fileCount}
                      </span>
                      <span>{selectedDataset.notes}</span>
                    </div>
                  </>
                ) : null}
              </>
            )}
          </section>

          <section className="settings-section" aria-label="模型與訓練超參數">
            <h4 {...configInfoTip.triggerProps} className="pytorch-has-tooltip" tabIndex={0}>
              模型與訓練超參數
              <span className="pytorch-config-model-name">
                <span className="muted">模型名稱</span>
                {model.name}
              </span>
              <span className="muted small">v{model.version}</span>
            </h4>
            {configInfoTip.tooltip}
            <div className="pytorch-config-grid">
              {CONFIG_FIELDS.map((field) => (
                <label key={field.key} className="field pytorch-config-field">
                  <span>{field.label}</span>
                  <input
                    type="number"
                    aria-label={field.label}
                    min={field.min}
                    max={field.max}
                    step={field.step}
                    value={Number.isFinite(config[field.key] as number) ? (config[field.key] as number) : ''}
                    onChange={(event) => {
                      const value = event.target.value === '' ? Number.NaN : Number(event.target.value)
                      setConfig((current) => ({ ...current, [field.key]: value }))
                    }}
                  />
                  <span className="muted small">{field.hint}</span>
                </label>
              ))}
            </div>
            <label className="field">
              <span>訓練備註（選填）</span>
              <textarea
                aria-label="訓練備註"
                rows={2}
                maxLength={2000}
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                placeholder="例如：dropout 0.1、增加 epochs 測試"
              />
            </label>
          </section>

          {configInvalid ? (
            <p className="form-error" role="alert">
              {configInvalid}
            </p>
          ) : null}
          {unsavedDraft ? (
            <p className="form-error" role="alert">
              請先儲存原始碼變更。
            </p>
          ) : null}
          <div className="form-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting || Boolean(configInvalid) || unsavedDraft || datasets.length === 0}
            >
              {submitting ? '交付中…' : '交付後端訓練'}
            </button>
            <span className="muted small">交付後會建立訓練工作並保存於後端歷史，可切換至「模型驗收」以實際 EEG test 資料驗收。</span>
          </div>
        </form>
      </div>
    </div>
  )
}

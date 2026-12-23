import { create } from 'zustand'
import { getBuiltinCodeTheme, parseVsCodeTheme, type NormalizedCodeTheme } from '../../../shared/code-theme'
import type {
  PyTorchAdaptInput,
  PyTorchAdaptReport,
  PyTorchAutomationEvaluationInput,
  PyTorchAutomationEvaluationReport,
  PyTorchAutomationHpoInput,
  PyTorchAutomationPromotionInput,
  PyTorchAutomationProvenanceInput,
  PyTorchAutomationProvenanceResult,
  PyTorchAutomationProvenanceVerifyInput,
  PyTorchAutomationQualityInput,
  PyTorchAutomationQualityReport,
  PyTorchAutomationReloadInput,
  PyTorchAutomationTriggerInput,
  PyTorchAutomationVerifyResult,
  PyTorchBenchmarkReport,
  PyTorchComparisonReport,
  PyTorchDeploymentActionResult,
  PyTorchEvaluationReport,
  PyTorchExportReport,
  PyTorchEvaluationRequest,
  PyTorchExperimentReport,
  PyTorchExperimentSubmitInput,
  PyTorchHpoStudy,
  PyTorchInterpretabilityReport,
  PyTorchLifecycleCreateInput,
  PyTorchLifecycleTransitionInput,
  PyTorchLocalLlmConfig,
  PyTorchLocalLlmConfigInput,
  PyTorchLocalLlmGuide,
  PyTorchModelCard,
  PyTorchModelLifecycleVersion,
  PyTorchModelOverview,
  PyTorchModelSource,
  PyTorchModelSummary,
  PyTorchPromotionResult,
  PyTorchRetrainTriggerReport,
  PyTorchSourceAnalysis,
  PyTorchThresholdConfirmInput,
  PyTorchThresholdPolicy,
  PyTorchTrainingJob,
  PyTorchTrustAuditEvent,
  PyTorchWorkbenchConfig,
  PyTorchWorkbenchContext,
  PyTorchWorkbenchMode
} from '../../../shared/types'
import { getMia } from '../lib/mia'
import {
  clearTrainingPresetsStorage,
  loadTrainingPresets,
  persistTrainingPresets,
  type PyTorchTrainingPreset,
  type PyTorchTrainingValues
} from '../lib/pytorch-workbench'

export const DEFAULT_PYTORCH_THEME_ID = 'vscode-dark-plus'

function emptyComparison(generatedAt: string): PyTorchComparisonReport {
  return {
    generatedAt,
    totalEvaluations: 0,
    bestEvaluationId: null,
    bestModelName: null,
    bestMetric: 'balancedAccuracy',
    bestValue: null,
    evaluations: [],
    ranking: [],
    insights: [],
    recommendations: []
  }
}

function emptyWorkbenchContext(): PyTorchWorkbenchContext {
  return {
    generatedAt: new Date().toISOString(),
    backendConfigured: false,
    backendError: null,
    datasets: [],
    jobs: [],
    evaluations: [],
    comparison: emptyComparison(new Date().toISOString())
  }
}

export interface PyTorchState {
  overview: PyTorchModelOverview | null
  loading: boolean
  error: string | null
  selectedModelId: string | null
  selectedRecordId: string | null
  source: PyTorchModelSource | null
  sourceLoading: boolean
  sourceError: string | null
  analysis: PyTorchSourceAnalysis | null
  analysisLoading: boolean
  analysisError: string | null
  mode: PyTorchWorkbenchMode
  draft: string
  saving: boolean
  saveError: string | null
  savedAt: string | null
  editSelectedBlockId: string | null
  editJumpLine: number | null
  workbench: PyTorchWorkbenchContext | null
  workbenchLoading: boolean
  workbenchError: string | null
  submitting: boolean
  trainError: string | null
  evaluating: boolean
  evaluationError: string | null
  lastEvaluationId: string | null
  automationLoading: boolean
  automationError: string | null
  automationBusy: string | null
  automationActionError: string | null
  lastAutomationEvaluation: PyTorchAutomationEvaluationReport | null
  lastAutomationHpo: PyTorchHpoStudy | null
  lastAutomationTrigger: PyTorchRetrainTriggerReport | null
  lastAutomationPromotion: PyTorchPromotionResult | null
  lastAutomationDeployment: PyTorchDeploymentActionResult | null
  lastAutomationProvenance: PyTorchAutomationProvenanceResult | null
  lastAutomationVerify: PyTorchAutomationVerifyResult | null
  lastAutomationQuality: PyTorchAutomationQualityReport | null
  experimentSubmitting: boolean
  experimentError: string | null
  lifecycleVersions: PyTorchModelLifecycleVersion[]
  lifecycleLoading: boolean
  lifecycleError: string | null
  lifecycleSaving: boolean
  interpretabilityReport: PyTorchInterpretabilityReport | null
  interpretabilityLoading: boolean
  interpretabilityError: string | null
  trustPolicy: PyTorchThresholdPolicy | null
  trustPolicyLoading: boolean
  trustPolicyError: string | null
  trustPolicySaving: boolean
  trustPolicySaveError: string | null
  modelCards: PyTorchModelCard[]
  modelCardsError: string | null
  trustAudit: PyTorchTrustAuditEvent[]
  trustAuditError: string | null
  trainingPresets: PyTorchTrainingPreset[]
  exportingFormat: 'onnx' | 'torchscript' | null
  exportError: string | null
  lastExport: PyTorchExportReport | null
  benchmarking: boolean
  benchmarkError: string | null
  lastBenchmark: PyTorchBenchmarkReport | null
  adapting: boolean
  adaptError: string | null
  lastAdaptation: PyTorchAdaptReport | null
  resumingJobId: string | null
  resumeError: string | null
  llmConfig: PyTorchLocalLlmConfig | null
  llmConfigLoading: boolean
  llmConfigError: string | null
  llmConfigSaving: boolean
  llmGuide: PyTorchLocalLlmGuide | null
  llmGuideLoading: boolean
  llmGuideError: string | null
  themeId: string
  importedTheme: NormalizedCodeTheme | null
  themeError: string | null
  ensureLoaded(): Promise<void>
  load(force?: boolean): Promise<void>
  selectModel(modelId: string): Promise<void>
  selectRecord(modelId: string, recordId: string): Promise<void>
  loadSource(modelId: string, force?: boolean): Promise<void>
  analyzeCurrentSource(force?: boolean): Promise<void>
  setMode(mode: PyTorchWorkbenchMode): void
  enterEdit(): void
  cancelEdit(): void
  setDraft(content: string): void
  selectEditBlock(blockId: string, lineStart: number): void
  consumeEditJump(): void
  saveDraft(returnToView?: boolean): Promise<boolean>
  ensureWorkbench(silent?: boolean): Promise<void>
  loadWorkbench(silent?: boolean): Promise<void>
  submitTraining(config: PyTorchWorkbenchConfig, notes?: string): Promise<PyTorchTrainingJob | null>
  submitExperiment(input: PyTorchExperimentSubmitInput): Promise<PyTorchExperimentReport | null>
  saveTrainingPreset(name: string, values: PyTorchTrainingValues): void
  evaluateModel(input: PyTorchEvaluationRequest): Promise<PyTorchEvaluationReport | null>
  loadAutomationContext(silent?: boolean): Promise<void>
  recordAutomationProvenance(
    input: PyTorchAutomationProvenanceInput
  ): Promise<PyTorchAutomationProvenanceResult | null>
  verifyAutomationProvenance(
    input: PyTorchAutomationProvenanceVerifyInput
  ): Promise<PyTorchAutomationVerifyResult | null>
  checkAutomationQuality(input: PyTorchAutomationQualityInput): Promise<PyTorchAutomationQualityReport | null>
  runAutomationHpo(input: PyTorchAutomationHpoInput): Promise<PyTorchHpoStudy | null>
  evaluateAutomation(
    input: PyTorchAutomationEvaluationInput
  ): Promise<PyTorchAutomationEvaluationReport | null>
  promoteAutomation(input: PyTorchAutomationPromotionInput): Promise<PyTorchPromotionResult | null>
  reloadAutomation(input?: PyTorchAutomationReloadInput): Promise<PyTorchDeploymentActionResult | null>
  rollbackAutomation(input?: PyTorchAutomationReloadInput): Promise<PyTorchDeploymentActionResult | null>
  checkAutomationTriggers(input: PyTorchAutomationTriggerInput): Promise<PyTorchRetrainTriggerReport | null>
  runInterpretability(jobId: string): Promise<PyTorchInterpretabilityReport | null>
  loadModelTrustGovernance(silent?: boolean): Promise<void>
  confirmModelTrustPolicy(input: PyTorchThresholdConfirmInput): Promise<boolean>
  loadModelLifecycle(silent?: boolean): Promise<void>
  createModelLifecycleVersion(input: PyTorchLifecycleCreateInput): Promise<PyTorchModelLifecycleVersion | null>
  transitionModelLifecycleVersion(
    modelVersionId: string,
    input: PyTorchLifecycleTransitionInput
  ): Promise<PyTorchModelLifecycleVersion | null>
  resumeTraining(jobId: string): Promise<PyTorchTrainingJob | null>
  exportModel(jobId: string, format: 'onnx' | 'torchscript'): Promise<PyTorchExportReport | null>
  benchmarkModel(jobId: string, input?: { iterations?: number; warmup?: number; batchSize?: number }): Promise<PyTorchBenchmarkReport | null>
  adaptModel(jobId: string, input: PyTorchAdaptInput): Promise<PyTorchAdaptReport | null>
  loadLocalLlmConfig(silent?: boolean): Promise<void>
  saveLocalLlmConfig(input: PyTorchLocalLlmConfigInput): Promise<PyTorchLocalLlmConfig | null>
  explainBlock(modelId: string, blockId: string, sourceSha256?: string): Promise<PyTorchLocalLlmGuide | null>
  clearLlmGuide(): void
  setTheme(themeId: string): void
  importVsCodeTheme(): Promise<void>
}

function defaultRecordFor(model: PyTorchModelSummary | undefined): string | null {
  if (!model) return null
  if (model.latestRecordId && model.records.some((record) => record.id === model.latestRecordId)) {
    return model.latestRecordId
  }
  return model.records[0]?.id ?? null
}

export function selectedPyTorchModel(state: Pick<PyTorchState, 'overview' | 'selectedModelId'>): PyTorchModelSummary | null {
  if (!state.overview) return null
  return state.overview.models.find((model) => model.id === state.selectedModelId) ?? null
}

export function activePyTorchTheme(
  state: Pick<PyTorchState, 'themeId' | 'importedTheme'>
): NormalizedCodeTheme {
  if (state.themeId === 'custom' && state.importedTheme) return state.importedTheme
  return getBuiltinCodeTheme(state.themeId) ?? (getBuiltinCodeTheme(DEFAULT_PYTORCH_THEME_ID) as NormalizedCodeTheme)
}

export const usePyTorchStore = create<PyTorchState>((set, get) => ({
  overview: null,
  loading: false,
  error: null,
  selectedModelId: null,
  selectedRecordId: null,
  source: null,
  sourceLoading: false,
  sourceError: null,
  analysis: null,
  analysisLoading: false,
  analysisError: null,
  mode: 'view',
  draft: '',
  saving: false,
  saveError: null,
  savedAt: null,
  editSelectedBlockId: null,
  editJumpLine: null,
  workbench: null,
  workbenchLoading: false,
  workbenchError: null,
  submitting: false,
  trainError: null,
  evaluating: false,
  evaluationError: null,
  lastEvaluationId: null,
  automationLoading: false,
  automationError: null,
  automationBusy: null,
  automationActionError: null,
  lastAutomationEvaluation: null,
  lastAutomationHpo: null,
  lastAutomationTrigger: null,
  lastAutomationPromotion: null,
  lastAutomationDeployment: null,
  lastAutomationProvenance: null,
  lastAutomationVerify: null,
  lastAutomationQuality: null,
  experimentSubmitting: false,
  experimentError: null,
  lifecycleVersions: [],
  lifecycleLoading: false,
  lifecycleError: null,
  lifecycleSaving: false,
  interpretabilityReport: null,
  interpretabilityLoading: false,
  interpretabilityError: null,
  trustPolicy: null,
  trustPolicyLoading: false,
  trustPolicyError: null,
  trustPolicySaving: false,
  trustPolicySaveError: null,
  modelCards: [],
  modelCardsError: null,
  trustAudit: [],
  trustAuditError: null,
  trainingPresets: loadTrainingPresets(),
  exportingFormat: null,
  exportError: null,
  lastExport: null,
  benchmarking: false,
  benchmarkError: null,
  lastBenchmark: null,
  adapting: false,
  adaptError: null,
  lastAdaptation: null,
  resumingJobId: null,
  resumeError: null,
  llmConfig: null,
  llmConfigLoading: false,
  llmConfigError: null,
  llmConfigSaving: false,
  llmGuide: null,
  llmGuideLoading: false,
  llmGuideError: null,
  themeId: DEFAULT_PYTORCH_THEME_ID,
  importedTheme: null,
  themeError: null,

  async ensureLoaded() {
    if (get().overview || get().loading) return
    await get().load(false)
  },

  async load(force = false) {
    if (get().loading) return
    set({ loading: true, error: null })
    const mia = getMia()
    if (!mia) {
      set({ loading: false, error: 'PyTorch 模型服務尚未啟用' })
      return
    }
    try {
      const res = await mia.pytorch.overview(force)
      if (!res.ok) {
        set({ loading: false, error: res.error.message })
        return
      }
      const overview = res.data
      const current = get()
      const selectedModel =
        overview.models.find((model) => model.id === current.selectedModelId) ?? overview.models[0] ?? null
      const selectedModelId = selectedModel?.id ?? null
      const selectedRecordId =
        selectedModel && current.selectedModelId === selectedModelId
          ? selectedModel.records.some((record) => record.id === current.selectedRecordId)
            ? current.selectedRecordId
            : defaultRecordFor(selectedModel)
          : defaultRecordFor(selectedModel)
      set({
        overview,
        loading: false,
        error: null,
        selectedModelId,
        selectedRecordId
      })
      if (!selectedModelId) {
        set({
          source: null,
          sourceError: null,
          analysis: null,
          analysisError: null,
          mode: 'view',
          draft: ''
        })
        return
      }
      const keepSource =
        !force &&
        current.source?.modelId === selectedModelId &&
        current.source.path === selectedModel?.sourcePath
      if (!keepSource) await get().loadSource(selectedModelId, force)
    } catch (err) {
      set({
        loading: false,
        error: err instanceof Error && err.message ? err.message : '無法載入 PyTorch 模型目錄'
      })
    }
  },

  async selectModel(modelId) {
    const state = get()
    if (state.selectedModelId === modelId && state.source?.modelId === modelId) return
    const model = state.overview?.models.find((item) => item.id === modelId) ?? null
    set({
      selectedModelId: modelId,
      selectedRecordId: defaultRecordFor(model ?? undefined),
      analysis: null,
      analysisError: null,
      mode: 'view',
      draft: '',
      saveError: null,
      savedAt: null,
      editSelectedBlockId: null,
      editJumpLine: null
    })
    await get().loadSource(modelId)
  },

  async selectRecord(modelId, recordId) {
    const state = get()
    const modelChanged = state.selectedModelId !== modelId
    set({
      selectedModelId: modelId,
      selectedRecordId: recordId,
      ...(modelChanged
        ? {
            analysis: null,
            analysisError: null,
            mode: 'view' as PyTorchWorkbenchMode,
            draft: '',
            saveError: null,
            savedAt: null,
            editSelectedBlockId: null,
            editJumpLine: null
          }
        : {})
    })
    if (modelChanged || state.source?.modelId !== modelId) await get().loadSource(modelId)
  },

  async loadSource(modelId, force = false) {
    const current = get()
    if (!force && current.source?.modelId === modelId) return
    set({ sourceLoading: true, sourceError: null })
    const mia = getMia()
    if (!mia) {
      set({ sourceLoading: false, sourceError: 'PyTorch 模型服務尚未啟用', source: null })
      return
    }
    try {
      const res = await mia.pytorch.getSource(modelId)
      if (get().selectedModelId !== modelId) return
      if (!res.ok) {
        set({ sourceLoading: false, sourceError: res.error.message, source: null, analysis: null })
        return
      }
      set({
        source: res.data,
        sourceLoading: false,
        sourceError: null,
        draft: res.data.content,
        analysis: null,
        analysisError: null,
        saveError: null,
        savedAt: null,
        editSelectedBlockId: null,
        editJumpLine: null
      })
      await get().analyzeCurrentSource()
    } catch (err) {
      if (get().selectedModelId !== modelId) return
      set({
        sourceLoading: false,
        source: null,
        sourceError: err instanceof Error && err.message ? err.message : '無法載入模型原始碼'
      })
    }
  },

  async analyzeCurrentSource(force = false) {
    const source = get().source
    if (!source) return
    if (!force && get().analysis?.sourceSha256 === source.sha256) return
    set({ analysisLoading: true, analysisError: null })
    const mia = getMia()
    if (!mia) {
      set({ analysisLoading: false, analysisError: 'PyTorch 模型服務尚未啟用' })
      return
    }
    try {
      const res = await mia.pytorch.analyzeSource(source.modelId, source.sha256)
      if (get().source?.sha256 !== source.sha256) return
      if (!res.ok) {
        set({ analysisLoading: false, analysisError: res.error.message })
        return
      }
      set({ analysis: res.data, analysisLoading: false, analysisError: null })
    } catch (err) {
      if (get().source?.sha256 !== source.sha256) return
      set({
        analysisLoading: false,
        analysisError: err instanceof Error && err.message ? err.message : '無法分析模型原始碼'
      })
    }
  },

  setMode(mode) {
    const state = get()
    if (mode === 'edit' && !state.source) return
    if (mode === 'edit') {
      set({
        mode: 'edit',
        draft: state.draft === '' ? state.source?.content ?? '' : state.draft,
        saveError: null,
        savedAt: null,
        ...(state.mode !== 'edit' ? { editSelectedBlockId: null, editJumpLine: null } : {})
      })
      return
    }
    set({ mode, saveError: null, savedAt: null, editSelectedBlockId: null, editJumpLine: null })
  },

  enterEdit() {
    const state = get()
    if (!state.source) return
    set({
      mode: 'edit',
      draft: state.draft === '' ? state.source.content : state.draft,
      saveError: null,
      savedAt: null,
      editSelectedBlockId: null,
      editJumpLine: null
    })
  },

  cancelEdit() {
    const source = get().source
    set({
      mode: 'view',
      draft: source?.content ?? '',
      saveError: null,
      savedAt: null,
      editSelectedBlockId: null,
      editJumpLine: null
    })
  },

  setDraft(content) {
    set({ draft: content, saveError: null, savedAt: null })
  },

  selectEditBlock(blockId, lineStart) {
    set({ editSelectedBlockId: blockId, editJumpLine: lineStart })
  },

  consumeEditJump() {
    set({ editJumpLine: null })
  },

  async saveDraft(returnToView = false) {
    const state = get()
    const source = state.source
    const model = selectedPyTorchModel(state)
    if (!source || !model || state.saving) return false
    const draft = state.draft
    if (draft.trim() === '') {
      set({ saveError: '模型原始碼不可為空' })
      return false
    }
    set({ saving: true, saveError: null, savedAt: null })
    const mia = getMia()
    if (!mia) {
      set({ saving: false, saveError: 'PyTorch 模型服務尚未啟用' })
      return false
    }
    try {
      const res = await mia.pytorch.saveSource({
        modelId: model.id,
        content: draft,
        expectedSha256: source.sha256
      })
      if (!res.ok) {
        set({ saving: false, saveError: res.error.message })
        return false
      }
      if (get().selectedModelId !== model.id) {
        set({ saving: false })
        return true
      }
      set({
        source: res.data.source,
        draft: res.data.source.content,
        analysis: null,
        analysisError: null,
        saving: false,
        saveError: null,
        savedAt: res.data.savedAt,
        editJumpLine: null,
        ...(returnToView ? { editSelectedBlockId: null } : {}),
        mode: returnToView ? 'view' : 'edit'
      })
      await get().analyzeCurrentSource(true)
      return true
    } catch (err) {
      set({
        saving: false,
        saveError: err instanceof Error && err.message ? err.message : '無法儲存模型原始碼'
      })
      return false
    }
  },

  async ensureWorkbench(silent = false) {
    if (get().workbench && get().workbenchLoading) return
    await get().loadWorkbench(silent || Boolean(get().workbench))
  },

  async loadWorkbench(silent = false) {
    const current = get()
    if (current.workbenchLoading && silent) return
    set({ workbenchLoading: true, ...(silent ? {} : { workbenchError: null }) })
    const mia = getMia()
    if (!mia) {
      set({
        workbenchLoading: false,
        workbenchError: 'PyTorch 模型服務尚未啟用',
        workbench: current.workbench ?? emptyWorkbenchContext()
      })
      return
    }
    try {
      const res = await mia.pytorch.workbenchContext()
      if (!res.ok) {
        set({ workbenchLoading: false, workbenchError: res.error.message })
        return
      }
      set({
        workbench: res.data,
        workbenchLoading: false,
        workbenchError: res.data.backendError
      })
    } catch (err) {
      set({
        workbenchLoading: false,
        workbenchError: err instanceof Error && err.message ? err.message : '無法取得後端工作台狀態'
      })
    }
  },

  async submitTraining(config, notes) {
    const state = get()
    const model = selectedPyTorchModel(state)
    if (!model || !state.source || state.submitting) return null
    if (state.mode === 'edit' && state.draft !== state.source.content) {
      set({ trainError: '尚有未儲存的原始碼變更；請先儲存或取消編輯，再交付後端訓練。' })
      return null
    }
    set({ submitting: true, trainError: null })
    const mia = getMia()
    if (!mia) {
      set({ submitting: false, trainError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.submitTraining({
        modelId: model.id,
        version: model.version,
        source: state.source.content,
        ...(model.entryClass ? { entryClass: model.entryClass } : {}),
        ...(notes && notes.trim() !== '' ? { notes: notes.trim() } : {}),
        config
      })
      if (!res.ok) {
        set({ submitting: false, trainError: res.error.message })
        return null
      }
      const job = res.data
      const base = get().workbench ?? emptyWorkbenchContext()
      set({
        submitting: false,
        trainError: null,
        workbench: {
          ...base,
          jobs: [job, ...base.jobs.filter((item) => item.id !== job.id)]
        }
      })
      await get().loadWorkbench(true)
      return job
    } catch (err) {
      set({
        submitting: false,
        trainError: err instanceof Error && err.message ? err.message : '無法交付後端訓練'
      })
      return null
    }
  },

  async submitExperiment(input) {
    if (get().experimentSubmitting) return null
    set({ experimentSubmitting: true, experimentError: null })
    const mia = getMia()
    if (!mia) {
      set({ experimentSubmitting: false, experimentError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.submitExperiment(input)
      if (!res.ok) {
        set({ experimentSubmitting: false, experimentError: res.error.message })
        return null
      }
      const experiment = res.data
      const base = get().workbench
      if (base) {
        set({
          experimentSubmitting: false,
          experimentError: null,
          workbench: {
            ...base,
            experiments: [
              experiment,
              ...(base.experiments ?? []).filter((item) => item.id !== experiment.id)
            ]
          }
        })
      } else {
        set({ experimentSubmitting: false, experimentError: null })
      }
      await get().loadWorkbench(true)
      return experiment
    } catch (err) {
      set({
        experimentSubmitting: false,
        experimentError: err instanceof Error && err.message ? err.message : '無法建立研究實驗'
      })
      return null
    }
  },

  saveTrainingPreset(name, values) {
    const trimmed = name.trim()
    if (!trimmed) return
    const savedAt = new Date().toISOString()
    const current = get().trainingPresets
    const exists = current.some((item) => item.name === trimmed)
    const next = exists
      ? current.map((item) => (item.name === trimmed ? { ...item, values: { ...values }, savedAt } : item))
      : [...current, { name: trimmed, values: { ...values }, savedAt }]
    persistTrainingPresets(next)
    set({ trainingPresets: next })
  },

  async evaluateModel(input) {
    if (get().evaluating) return null
    set({ evaluating: true, evaluationError: null, lastEvaluationId: null })
    const mia = getMia()
    if (!mia) {
      set({ evaluating: false, evaluationError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.evaluateModel(input)
      if (!res.ok) {
        set({ evaluating: false, evaluationError: res.error.message })
        return null
      }
      set({ evaluating: false, evaluationError: null, lastEvaluationId: res.data.id })
      await get().loadWorkbench(true)
      return res.data
    } catch (err) {
      set({
        evaluating: false,
        evaluationError: err instanceof Error && err.message ? err.message : '無法執行模型驗收'
      })
      return null
    }
  },

  async loadAutomationContext(silent = false) {
    const current = get()
    if (current.automationLoading && silent) return
    set({
      automationLoading: !silent || !current.workbench?.automation,
      automationError: null
    })
    const mia = getMia()
    if (!mia) {
      set({ automationLoading: false, automationError: 'PyTorch 模型服務尚未啟用' })
      return
    }
    try {
      const res = await mia.pytorch.automationContext()
      if (!res.ok) {
        set({ automationLoading: false, automationError: res.error.message })
        return
      }
      const base = get().workbench
      set({
        automationLoading: false,
        automationError: null,
        ...(base ? { workbench: { ...base, automation: res.data, automationError: null } } : {})
      })
    } catch (err) {
      set({
        automationLoading: false,
        automationError: err instanceof Error && err.message ? err.message : '無法取得自動化治理狀態'
      })
    }
  },

  async recordAutomationProvenance(input) {
    if (get().automationBusy) return null
    set({ automationBusy: 'provenance', automationActionError: null })
    const mia = getMia()
    if (!mia) {
      set({ automationBusy: null, automationActionError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.recordAutomationProvenance(input)
      if (!res.ok) {
        set({ automationBusy: null, automationActionError: res.error.message })
        return null
      }
      set({
        automationBusy: null,
        automationActionError: null,
        lastAutomationProvenance: res.data
      })
      await get().loadAutomationContext(true)
      return res.data
    } catch (err) {
      set({
        automationBusy: null,
        automationActionError: err instanceof Error && err.message ? err.message : '無法記錄資料 provenance'
      })
      return null
    }
  },

  async verifyAutomationProvenance(input) {
    if (get().automationBusy) return null
    set({ automationBusy: 'verify', automationActionError: null })
    const mia = getMia()
    if (!mia) {
      set({ automationBusy: null, automationActionError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.verifyAutomationProvenance(input)
      if (!res.ok) {
        set({ automationBusy: null, automationActionError: res.error.message })
        return null
      }
      set({ automationBusy: null, automationActionError: null, lastAutomationVerify: res.data })
      return res.data
    } catch (err) {
      set({
        automationBusy: null,
        automationActionError: err instanceof Error && err.message ? err.message : '無法驗證資料 provenance'
      })
      return null
    }
  },

  async checkAutomationQuality(input) {
    if (get().automationBusy) return null
    set({ automationBusy: 'quality', automationActionError: null })
    const mia = getMia()
    if (!mia) {
      set({ automationBusy: null, automationActionError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.checkAutomationQuality(input)
      if (!res.ok) {
        set({ automationBusy: null, automationActionError: res.error.message })
        return null
      }
      set({ automationBusy: null, automationActionError: null, lastAutomationQuality: res.data })
      await get().loadAutomationContext(true)
      return res.data
    } catch (err) {
      set({
        automationBusy: null,
        automationActionError: err instanceof Error && err.message ? err.message : '無法檢查資料品質'
      })
      return null
    }
  },

  async runAutomationHpo(input) {
    if (get().automationBusy) return null
    set({ automationBusy: 'hpo', automationActionError: null })
    const mia = getMia()
    if (!mia) {
      set({ automationBusy: null, automationActionError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.runAutomationHpo(input)
      if (!res.ok) {
        set({ automationBusy: null, automationActionError: res.error.message })
        return null
      }
      set({ automationBusy: null, automationActionError: null, lastAutomationHpo: res.data })
      await get().loadAutomationContext(true)
      return res.data
    } catch (err) {
      set({
        automationBusy: null,
        automationActionError: err instanceof Error && err.message ? err.message : '無法執行 HPO'
      })
      return null
    }
  },

  async evaluateAutomation(input) {
    if (get().automationBusy) return null
    set({ automationBusy: 'evaluate', automationActionError: null })
    const mia = getMia()
    if (!mia) {
      set({ automationBusy: null, automationActionError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.evaluateAutomation(input)
      if (!res.ok) {
        set({ automationBusy: null, automationActionError: res.error.message })
        return null
      }
      set({ automationBusy: null, automationActionError: null, lastAutomationEvaluation: res.data })
      await get().loadWorkbench(true)
      return res.data
    } catch (err) {
      set({
        automationBusy: null,
        automationActionError: err instanceof Error && err.message ? err.message : '無法執行自動化評測'
      })
      return null
    }
  },

  async promoteAutomation(input) {
    if (get().automationBusy) return null
    set({ automationBusy: 'promote', automationActionError: null })
    const mia = getMia()
    if (!mia) {
      set({ automationBusy: null, automationActionError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.promoteAutomation(input)
      if (!res.ok) {
        set({ automationBusy: null, automationActionError: res.error.message })
        return null
      }
      set({ automationBusy: null, automationActionError: null, lastAutomationPromotion: res.data })
      await get().loadWorkbench(true)
      return res.data
    } catch (err) {
      set({
        automationBusy: null,
        automationActionError: err instanceof Error && err.message ? err.message : '無法執行 Champion 晉升'
      })
      return null
    }
  },

  async reloadAutomation(input) {
    if (get().automationBusy) return null
    set({ automationBusy: 'reload', automationActionError: null })
    const mia = getMia()
    if (!mia) {
      set({ automationBusy: null, automationActionError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.reloadAutomation(input)
      if (!res.ok) {
        set({ automationBusy: null, automationActionError: res.error.message })
        return null
      }
      set({ automationBusy: null, automationActionError: null, lastAutomationDeployment: res.data })
      await get().loadWorkbench(true)
      return res.data
    } catch (err) {
      set({
        automationBusy: null,
        automationActionError: err instanceof Error && err.message ? err.message : '無法安全 reload 模型'
      })
      return null
    }
  },

  async rollbackAutomation(input) {
    if (get().automationBusy) return null
    set({ automationBusy: 'rollback', automationActionError: null })
    const mia = getMia()
    if (!mia) {
      set({ automationBusy: null, automationActionError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.rollbackAutomation(input)
      if (!res.ok) {
        set({ automationBusy: null, automationActionError: res.error.message })
        return null
      }
      set({ automationBusy: null, automationActionError: null, lastAutomationDeployment: res.data })
      await get().loadWorkbench(true)
      return res.data
    } catch (err) {
      set({
        automationBusy: null,
        automationActionError: err instanceof Error && err.message ? err.message : '無法 rollback 模型'
      })
      return null
    }
  },

  async checkAutomationTriggers(input) {
    if (get().automationBusy) return null
    set({ automationBusy: 'triggers', automationActionError: null })
    const mia = getMia()
    if (!mia) {
      set({ automationBusy: null, automationActionError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.checkAutomationTriggers(input)
      if (!res.ok) {
        set({ automationBusy: null, automationActionError: res.error.message })
        return null
      }
      set({ automationBusy: null, automationActionError: null, lastAutomationTrigger: res.data })
      await get().loadAutomationContext(true)
      return res.data
    } catch (err) {
      set({
        automationBusy: null,
        automationActionError: err instanceof Error && err.message ? err.message : '無法檢查重訓觸發條件'
      })
      return null
    }
  },

  async runInterpretability(jobId) {
    if (get().interpretabilityLoading) return null
    set({ interpretabilityLoading: true, interpretabilityError: null, interpretabilityReport: null })
    const mia = getMia()
    if (!mia) {
      set({ interpretabilityLoading: false, interpretabilityError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.interpretabilityForJob(jobId)
      if (!res.ok) {
        set({ interpretabilityLoading: false, interpretabilityError: res.error.message })
        return null
      }
      set({ interpretabilityLoading: false, interpretabilityError: null, interpretabilityReport: res.data })
      return res.data
    } catch (err) {
      set({
        interpretabilityLoading: false,
        interpretabilityError: err instanceof Error && err.message ? err.message : '無法產生可解釋性報告'
      })
      return null
    }
  },

  async loadModelTrustGovernance(silent = false) {
    if (get().trustPolicyLoading) return
    const mia = getMia()
    if (!mia) {
      set({
        trustPolicyLoading: false,
        trustPolicyError: 'PyTorch 模型服務尚未啟用',
        modelCardsError: 'PyTorch 模型服務尚未啟用',
        trustAuditError: 'PyTorch 模型服務尚未啟用'
      })
      return
    }
    set({
      trustPolicyLoading: !silent || get().trustPolicy === null,
      trustPolicyError: null,
      modelCardsError: null,
      trustAuditError: null
    })
    try {
      const [policyRes, cardsRes, auditRes] = await Promise.all([
        mia.pytorch.modelTrustPolicy(),
        mia.pytorch.modelCards(),
        mia.pytorch.modelTrustAudit(20)
      ])
      set((state) => ({
        trustPolicyLoading: false,
        trustPolicy: policyRes.ok ? policyRes.data : state.trustPolicy,
        trustPolicyError: policyRes.ok ? null : policyRes.error.message,
        modelCards: cardsRes.ok ? cardsRes.data : state.modelCards,
        modelCardsError: cardsRes.ok ? null : cardsRes.error.message,
        trustAudit: auditRes.ok ? auditRes.data : state.trustAudit,
        trustAuditError: auditRes.ok ? null : auditRes.error.message
      }))
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : '無法載入 A1 治理狀態'
      set({
        trustPolicyLoading: false,
        trustPolicyError: message,
        modelCardsError: message,
        trustAuditError: message
      })
    }
  },

  async confirmModelTrustPolicy(input) {
    if (get().trustPolicySaving) return false
    const mia = getMia()
    if (!mia) {
      set({ trustPolicySaveError: 'PyTorch 模型服務尚未啟用' })
      return false
    }
    set({ trustPolicySaving: true, trustPolicySaveError: null })
    try {
      const res = await mia.pytorch.confirmModelTrustPolicy(input)
      if (!res.ok) {
        set({ trustPolicySaving: false, trustPolicySaveError: res.error.message })
        return false
      }
      set({
        trustPolicySaving: false,
        trustPolicySaveError: null,
        trustPolicy: res.data,
        trustPolicyError: null
      })
      await get().loadModelTrustGovernance(true)
      return true
    } catch (err) {
      set({
        trustPolicySaving: false,
        trustPolicySaveError: err instanceof Error && err.message ? err.message : '無法確認門檻政策'
      })
      return false
    }
  },

  async loadModelLifecycle(silent = false) {
    if (get().lifecycleLoading) return
    const mia = getMia()
    if (!mia) {
      set({
        lifecycleLoading: false,
        lifecycleError: 'PyTorch 模型服務尚未啟用'
      })
      return
    }
    set({ lifecycleLoading: !silent || get().lifecycleVersions.length === 0, lifecycleError: null })
    try {
      const res = await mia.pytorch.modelLifecycleVersions()
      if (!res.ok) {
        set({ lifecycleLoading: false, lifecycleError: res.error.message })
        return
      }
      set({ lifecycleLoading: false, lifecycleError: null, lifecycleVersions: res.data })
    } catch (err) {
      set({
        lifecycleLoading: false,
        lifecycleError: err instanceof Error && err.message ? err.message : '無法載入模型生命週期'
      })
    }
  },

  async createModelLifecycleVersion(input) {
    if (get().lifecycleSaving) return null
    set({ lifecycleSaving: true, lifecycleError: null })
    const mia = getMia()
    if (!mia) {
      set({ lifecycleSaving: false, lifecycleError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.createModelLifecycleVersion(input)
      if (!res.ok) {
        set({ lifecycleSaving: false, lifecycleError: res.error.message })
        return null
      }
      const version = res.data
      set((state) => ({
        lifecycleSaving: false,
        lifecycleError: null,
        lifecycleVersions: [
          version,
          ...state.lifecycleVersions.filter((item) => item.model_version_id !== version.model_version_id)
        ]
      }))
      void get().loadModelTrustGovernance(true)
      return version
    } catch (err) {
      set({
        lifecycleSaving: false,
        lifecycleError: err instanceof Error && err.message ? err.message : '無法建立候選模型版本'
      })
      return null
    }
  },

  async transitionModelLifecycleVersion(modelVersionId, input) {
    if (get().lifecycleSaving) return null
    set({ lifecycleSaving: true, lifecycleError: null })
    const mia = getMia()
    if (!mia) {
      set({ lifecycleSaving: false, lifecycleError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.transitionModelLifecycleVersion(modelVersionId, input)
      if (!res.ok) {
        set({ lifecycleSaving: false, lifecycleError: res.error.message })
        return null
      }
      const version = res.data
      set((state) => ({
        lifecycleSaving: false,
        lifecycleError: null,
        lifecycleVersions: state.lifecycleVersions.map((item) =>
          item.model_version_id === version.model_version_id ? version : item
        )
      }))
      void get().loadModelTrustGovernance(true)
      return version
    } catch (err) {
      set({
        lifecycleSaving: false,
        lifecycleError: err instanceof Error && err.message ? err.message : '無法轉換模型版本狀態'
      })
      return null
    }
  },

  async resumeTraining(jobId) {
    if (get().resumingJobId) return null
    set({ resumingJobId: jobId, resumeError: null })
    const mia = getMia()
    if (!mia) {
      set({ resumingJobId: null, resumeError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.resumeTraining(jobId)
      if (!res.ok) {
        set({ resumingJobId: null, resumeError: res.error.message })
        return null
      }
      set({ resumingJobId: null, resumeError: null })
      await get().loadWorkbench(true)
      return res.data
    } catch (err) {
      set({
        resumingJobId: null,
        resumeError: err instanceof Error && err.message ? err.message : '無法從 checkpoint 續訓'
      })
      return null
    }
  },

  async exportModel(jobId, format) {
    if (get().exportingFormat) return null
    set({ exportingFormat: format, exportError: null, lastExport: null })
    const mia = getMia()
    if (!mia) {
      set({ exportingFormat: null, exportError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.exportModel(jobId, { format, atol: 1e-3 })
      if (!res.ok) {
        set({ exportingFormat: null, exportError: res.error.message })
        return null
      }
      set({ exportingFormat: null, exportError: null, lastExport: res.data })
      await get().loadWorkbench(true)
      return res.data
    } catch (err) {
      set({
        exportingFormat: null,
        exportError: err instanceof Error && err.message ? err.message : '模型匯出失敗'
      })
      return null
    }
  },

  async benchmarkModel(jobId, input) {
    if (get().benchmarking) return null
    set({ benchmarking: true, benchmarkError: null, lastBenchmark: null })
    const mia = getMia()
    if (!mia) {
      set({ benchmarking: false, benchmarkError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.benchmarkModel(jobId, input)
      if (!res.ok) {
        set({ benchmarking: false, benchmarkError: res.error.message })
        return null
      }
      set({ benchmarking: false, benchmarkError: null, lastBenchmark: res.data })
      await get().loadWorkbench(true)
      return res.data
    } catch (err) {
      set({
        benchmarking: false,
        benchmarkError: err instanceof Error && err.message ? err.message : '效能量測失敗'
      })
      return null
    }
  },

  async adaptModel(jobId, input) {
    if (get().adapting) return null
    set({ adapting: true, adaptError: null, lastAdaptation: null })
    const mia = getMia()
    if (!mia) {
      set({ adapting: false, adaptError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.adaptModel(jobId, input)
      if (!res.ok) {
        set({ adapting: false, adaptError: res.error.message })
        return null
      }
      set({ adapting: false, adaptError: null, lastAdaptation: res.data })
      await get().loadWorkbench(true)
      return res.data
    } catch (err) {
      set({
        adapting: false,
        adaptError: err instanceof Error && err.message ? err.message : '跨受試者校準失敗'
      })
      return null
    }
  },

  async loadLocalLlmConfig(silent = false) {
    if (get().llmConfigLoading) return
    const mia = getMia()
    if (!mia) {
      set({ llmConfigError: 'PyTorch 模型服務尚未啟用' })
      return
    }
    set({ llmConfigLoading: !silent || get().llmConfig === null, llmConfigError: null })
    try {
      const res = await mia.pytorch.getLocalLlmConfig()
      if (!res.ok) {
        set({ llmConfigLoading: false, llmConfigError: res.error.message })
        return
      }
      set({ llmConfigLoading: false, llmConfigError: null, llmConfig: res.data })
    } catch (err) {
      set({
        llmConfigLoading: false,
        llmConfigError: err instanceof Error && err.message ? err.message : '無法載入本機 LLM 設定'
      })
    }
  },

  async saveLocalLlmConfig(input) {
    if (get().llmConfigSaving) return null
    set({ llmConfigSaving: true, llmConfigError: null })
    const mia = getMia()
    if (!mia) {
      set({ llmConfigSaving: false, llmConfigError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.saveLocalLlmConfig(input)
      if (!res.ok) {
        set({ llmConfigSaving: false, llmConfigError: res.error.message })
        return null
      }
      set({ llmConfigSaving: false, llmConfigError: null, llmConfig: res.data })
      return res.data
    } catch (err) {
      set({
        llmConfigSaving: false,
        llmConfigError: err instanceof Error && err.message ? err.message : '無法儲存本機 LLM 設定'
      })
      return null
    }
  },

  async explainBlock(modelId, blockId, sourceSha256) {
    if (get().llmGuideLoading) return null
    set({ llmGuideLoading: true, llmGuideError: null, llmGuide: null })
    const mia = getMia()
    if (!mia) {
      set({ llmGuideLoading: false, llmGuideError: 'PyTorch 模型服務尚未啟用' })
      return null
    }
    try {
      const res = await mia.pytorch.explainBlock(modelId, blockId, sourceSha256)
      if (!res.ok) {
        set({ llmGuideLoading: false, llmGuideError: res.error.message })
        return null
      }
      set({ llmGuideLoading: false, llmGuideError: null, llmGuide: res.data })
      return res.data
    } catch (err) {
      set({
        llmGuideLoading: false,
        llmGuideError: err instanceof Error && err.message ? err.message : '本機 LLM 導讀失敗'
      })
      return null
    }
  },

  clearLlmGuide() {
    set({ llmGuide: null, llmGuideError: null })
  },

  setTheme(themeId) {
    if (themeId === 'custom') {
      if (!get().importedTheme) return
      set({ themeId: 'custom', themeError: null })
      return
    }
    if (!getBuiltinCodeTheme(themeId)) return
    set({ themeId, themeError: null })
  },

  async importVsCodeTheme() {
    set({ themeError: null })
    const mia = getMia()
    if (!mia) {
      set({ themeError: 'PyTorch 模型服務尚未啟用' })
      return
    }
    try {
      const res = await mia.pytorch.importTheme()
      if (!res.ok) {
        set({ themeError: res.error.message })
        return
      }
      if (!res.data) return
      try {
        const normalized = parseVsCodeTheme(res.data.raw, {
          id: `vscode-file:${res.data.path}`,
          fallbackName: res.data.name
        })
        set({ importedTheme: normalized, themeId: 'custom', themeError: null })
      } catch (err) {
        set({
          themeError: err instanceof Error && err.message ? err.message : 'VS Code 主題格式無效'
        })
      }
    } catch (err) {
      set({
        themeError: err instanceof Error && err.message ? err.message : '無法匯入 VS Code 主題'
      })
    }
  }
}))

export function resetPyTorchStoreForTests(): void {
  clearTrainingPresetsStorage()
  usePyTorchStore.setState({
    overview: null,
    loading: false,
    error: null,
    selectedModelId: null,
    selectedRecordId: null,
    source: null,
    sourceLoading: false,
    sourceError: null,
    analysis: null,
    analysisLoading: false,
    analysisError: null,
    mode: 'view',
    draft: '',
    saving: false,
    saveError: null,
    savedAt: null,
    editSelectedBlockId: null,
    editJumpLine: null,
    workbench: null,
    workbenchLoading: false,
    workbenchError: null,
    submitting: false,
    trainError: null,
    evaluating: false,
    evaluationError: null,
    lastEvaluationId: null,
    automationLoading: false,
    automationError: null,
    automationBusy: null,
    automationActionError: null,
    lastAutomationEvaluation: null,
    lastAutomationHpo: null,
    lastAutomationTrigger: null,
    lastAutomationPromotion: null,
    lastAutomationDeployment: null,
    lastAutomationProvenance: null,
    lastAutomationVerify: null,
    lastAutomationQuality: null,
    experimentSubmitting: false,
    experimentError: null,
    lifecycleVersions: [],
    lifecycleLoading: false,
    lifecycleError: null,
    lifecycleSaving: false,
    interpretabilityReport: null,
    interpretabilityLoading: false,
    interpretabilityError: null,
    trustPolicy: null,
    trustPolicyLoading: false,
    trustPolicyError: null,
    trustPolicySaving: false,
    trustPolicySaveError: null,
    modelCards: [],
    modelCardsError: null,
    trustAudit: [],
    trustAuditError: null,
    trainingPresets: [],
    exportingFormat: null,
    exportError: null,
    lastExport: null,
    benchmarking: false,
    benchmarkError: null,
    lastBenchmark: null,
    adapting: false,
    adaptError: null,
    lastAdaptation: null,
    resumingJobId: null,
    resumeError: null,
    llmConfig: null,
    llmConfigLoading: false,
    llmConfigError: null,
    llmConfigSaving: false,
    llmGuide: null,
    llmGuideLoading: false,
    llmGuideError: null,
    themeId: DEFAULT_PYTORCH_THEME_ID,
    importedTheme: null,
    themeError: null
  })
}

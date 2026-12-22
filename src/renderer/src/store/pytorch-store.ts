import { create } from 'zustand'
import { getBuiltinCodeTheme, parseVsCodeTheme, type NormalizedCodeTheme } from '../../../shared/code-theme'
import type {
  PyTorchComparisonReport,
  PyTorchEvaluationReport,
  PyTorchEvaluationRequest,
  PyTorchModelOverview,
  PyTorchModelSource,
  PyTorchModelSummary,
  PyTorchSourceAnalysis,
  PyTorchTrainingJob,
  PyTorchWorkbenchConfig,
  PyTorchWorkbenchContext,
  PyTorchWorkbenchMode
} from '../../../shared/types'
import { getMia } from '../lib/mia'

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
  evaluateModel(input: PyTorchEvaluationRequest): Promise<PyTorchEvaluationReport | null>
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
    themeId: DEFAULT_PYTORCH_THEME_ID,
    importedTheme: null,
    themeError: null
  })
}

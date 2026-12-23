import { create } from 'zustand'
import type {
  AnalysisFoundationOperation,
  AnalysisFoundationToolResult,
  AnalysisJob,
  AnalysisJobEvent,
  AnalysisLoadedResult,
  AnalysisPreviewResult,
  AnalysisRunDetail,
  AnalysisRunSummary,
  AnalysisRuntimeStatus,
  EegAnalysisRecipe,
  AnalysisValidation,
  AnalysisFieldError
} from '../../../shared/analysis'
import { validateAnalysisJobEvent } from '../../../shared/analysis'
import type { EegChannel, EegMetadata, EegSignalResult, Result } from '../../../shared/types'
import { getMia } from '../lib/mia'
import { useEegStore } from './eeg-store'

export type FilterPreset = 'high_pass' | 'low_pass' | 'band_pass' | 'notch'

export interface RecipeDraftStep {
  id: string
  op: 'filter' | 'average_reference' | 'resample' | 'reference' | 'interpolate_bads' | 'wavelet_denoise' | 'regress_reference'
  preset?: FilterPreset
  highPassHz?: string
  lowPassHz?: string
  notchHz?: string
  targetSfreqHz?: string
  referenceType?: 'average' | 'channels' | 'bipolar'
  referenceChannels?: string
  bipolarPairs?: string
  badChannels?: string
  interpolationMethod?: 'regression' | 'nearest_mean'
  waveletLevel?: string
  regressionRefs?: string
}

export interface RecipeDraft {
  steps: RecipeDraftStep[]
  excludedChannels: string[]
}

export interface AnalysisSourceBinding {
  fileId: string
  path: string
  name: string
  format: string
  sfreq: number
  nChannels: number
  durationSec: number
  channels: EegChannel[]
  sha256: string
}

export interface PreviewState {
  loading: boolean
  result: AnalysisPreviewResult | null
  error: string | null
}

export interface ResultLoadState {
  loading: boolean
  error: string | null
  loaded: (AnalysisLoadedResult & { meta?: EegMetadata }) | null
}

export interface CompareState {
  active: boolean
  runId: string | null
  loading: boolean
  error: string | null
  originalFileId: string | null
  derivedFileId: string | null
  originalMeta: EegMetadata | null
  derivedMeta: EegMetadata | null
  originalSignal: EegSignalResult | null
  derivedSignal: EegSignalResult | null
  t0: number
  t1: number
}

export interface ExportState {
  busy: boolean
  error: string | null
  lastPath: string | null
  lastKind: 'fif' | 'manifest' | null
  canceled: boolean
}

export interface FoundationToolState {
  loading: boolean
  operation: AnalysisFoundationOperation | null
  result: AnalysisFoundationToolResult | null
  error: string | null
}

export interface EegAnalysisState {
  runtime: AnalysisRuntimeStatus | null
  runtimeLoading: boolean
  runtimeError: string | null
  source: AnalysisSourceBinding | null
  sourceLoading: boolean
  sourceError: string | null
  recipeDraft: RecipeDraft
  recipeErrors: AnalysisFieldError[]
  recipeSha256: string | null
  validatedRecipe: EegAnalysisRecipe | null
  preview: PreviewState
  jobs: AnalysisJob[]
  activeJobId: string | null
  jobError: string | null
  runs: AnalysisRunSummary[]
  runsLoading: boolean
  runsError: string | null
  selectedRunId: string | null
  selectedRunDetail: AnalysisRunDetail | null
  selectedRunLoading: boolean
  selectedRunError: string | null
  resultLoad: ResultLoadState
  compare: CompareState
  exportState: ExportState
  foundationTool: FoundationToolState
  jobEventsAttached: boolean

  refreshRuntime(force?: boolean): Promise<void>
  syncActiveSource(meta: EegMetadata | null): Promise<void>
  clearSource(): void
  addFilterStep(preset: FilterPreset): void
  addAverageReferenceStep(): void
  addResampleStep(): void
  addBipolarReferenceStep(): void
  addReferenceChannelsStep(): void
  addReferencePlanStep(plan: { type: 'average' | 'channels' | 'bipolar'; channels?: string[]; pairs?: string[][] }): void
  addInterpolateBadsStep(channels?: string): void
  addWaveletDenoiseStep(): void
  addRegressReferenceStep(): void
  updateStep(id: string, patch: Partial<RecipeDraftStep>): void
  removeStep(id: string): void
  moveStep(id: string, direction: -1 | 1): void
  setExcludedChannels(names: string[]): void
  toggleExcludedChannel(name: string): void
  validateDraft(): { recipe: EegAnalysisRecipe | null; errors: AnalysisFieldError[] }
  runPreview(): Promise<void>
  startJob(): Promise<void>
  cancelJob(jobId: string): Promise<void>
  retryJob(jobId: string): Promise<void>
  refreshJobs(): Promise<void>
  refreshRuns(): Promise<void>
  selectRun(runId: string): Promise<void>
  loadRunResult(runId: string): Promise<boolean>
  openCompare(runId: string): Promise<void>
  refreshCompare(widthPx?: number): Promise<void>
  closeCompare(): void
  exportRun(runId: string, kind: 'fif' | 'manifest'): Promise<void>
  runFoundationTool(
    operation: AnalysisFoundationOperation,
    params?: Record<string, unknown>
  ): Promise<void>
  attachJobEvents(): void
  detachJobEvents(): void
  dismissJobError(): void
  dismissLoadError(): void
}

let stepSeq = 0
let sourceRequestSeq = 0
let jobSubscription: (() => void) | null = null
let jobSubscriberCount = 0

function emptyCompare(): CompareState {
  return {
    active: false,
    runId: null,
    loading: false,
    error: null,
    originalFileId: null,
    derivedFileId: null,
    originalMeta: null,
    derivedMeta: null,
    originalSignal: null,
    derivedSignal: null,
    t0: 0,
    t1: 1
  }
}

function emptyExport(): ExportState {
  return { busy: false, error: null, lastPath: null, lastKind: null, canceled: false }
}

function emptyFoundationTool(): FoundationToolState {
  return { loading: false, operation: null, result: null, error: null }
}

function nextStepId(): string {
  stepSeq += 1
  return `step-${stepSeq}`
}

function parsePositiveNumber(raw: string | undefined): number | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value <= 0) return null
  return value
}

function parseNotchFrequencies(raw: string | undefined): { values: number[]; invalid: boolean } {
  if (typeof raw !== 'string' || raw.trim() === '') return { values: [], invalid: false }
  const pieces = raw
    .split(/[,，\s]+/)
    .map((piece) => piece.trim())
    .filter((piece) => piece !== '')
  const values: number[] = []
  for (const piece of pieces) {
    const value = Number(piece)
    if (!Number.isFinite(value) || value <= 0) return { values: [], invalid: true }
    if (values.includes(value)) return { values: [], invalid: true }
    values.push(value)
  }
  return { values, invalid: false }
}

/**
 * Build a Recipe request from the UI draft. This ONLY performs local form
 * validation and never computes recipe_sha256 (Python is the sole hasher).
 */
export function buildRecipeFromDraft(
  source: AnalysisSourceBinding | null,
  draft: RecipeDraft
): AnalysisValidation<EegAnalysisRecipe> {
  if (!source) {
    return { ok: false, errors: [{ field: 'source', message: '尚未綁定作用中 EEG 檔案' }] }
  }
  if (!/^[0-9a-f]{64}$/.test(source.sha256)) {
    return { ok: false, errors: [{ field: 'source.sha256', message: '尚未取得來源 SHA-256' }] }
  }
  const errors: AnalysisFieldError[] = []
  const nyquist = source.sfreq > 0 ? source.sfreq / 2 : null
  const eegNames = new Set(source.channels.filter((c) => c.type === 'eeg').map((c) => c.name))
  const excluded = [...new Set(draft.excludedChannels)]
  for (const name of excluded) {
    if (!eegNames.has(name)) {
      errors.push({ field: 'excluded_channels', message: `排除通道無效或不是 EEG：${name}` })
    }
  }
  if (draft.steps.length === 0) {
    errors.push({ field: 'steps', message: '至少需要新增一個分析步驟' })
  }
  const steps: EegAnalysisRecipe['steps'] = []
  for (let index = 0; index < draft.steps.length; index++) {
    const step = draft.steps[index]
    const prefix = `steps[${index}]`
    if (step.op === 'average_reference') {
      steps.push({
        id: step.id,
        op: 'average_reference',
        op_version: '1',
        params: {}
      })
      continue
    }
    if (step.op === 'resample') {
      const target = parsePositiveNumber(step.targetSfreqHz)
      if (target === null) errors.push({ field: `${prefix}.params.target_sfreq_hz`, message: 'Resample 頻率必須大於 0' })
      steps.push({ id: step.id, op: 'resample', op_version: '1', params: { target_sfreq_hz: target } })
      continue
    }
    if (step.op === 'reference') {
      const referenceType = step.referenceType ?? 'bipolar'
      const channels = (step.referenceChannels ?? '')
        .split(/[,，\s]+/)
        .map((item) => item.trim())
        .filter(Boolean)
      const pairs =
        referenceType === 'bipolar'
          ? (step.bipolarPairs ?? '')
              .split(',')
              .map((item) => item.trim())
              .filter(Boolean)
              .map((item) => item.split('-').map((part) => part.trim()))
          : []
      if (referenceType === 'channels' && channels.length === 0) {
        errors.push({ field: `${prefix}.params.channels`, message: 'Channel reference 需要至少一個參考通道' })
      }
      if (
        referenceType === 'bipolar' &&
        (pairs.length === 0 || pairs.some((pair) => pair.length !== 2 || pair.some((part) => !part)))
      ) {
        errors.push({ field: `${prefix}.params.pairs`, message: 'Bipolar reference 需要 A-B 配對' })
      }
      steps.push({
        id: step.id,
        op: 'reference',
        op_version: '1',
        params: {
          type: referenceType,
          channels: referenceType === 'channels' ? channels : [],
          pairs: referenceType === 'bipolar' ? pairs : []
        }
      })
      continue
    }
    if (step.op === 'interpolate_bads') {
      const channels = (step.badChannels ?? '')
        .split(/[,，\s]+/)
        .map((item) => item.trim())
        .filter(Boolean)
      if (channels.length === 0) {
        errors.push({ field: `${prefix}.params.channels`, message: '壞通道內插需要至少一個通道名稱' })
      }
      const method = step.interpolationMethod ?? 'regression'
      if (method !== 'regression' && method !== 'nearest_mean') {
        errors.push({ field: `${prefix}.params.method`, message: '內插方法無效' })
      }
      steps.push({
        id: step.id,
        op: 'interpolate_bads',
        op_version: '1',
        params: { channels, method }
      })
      continue
    }
    if (step.op === 'wavelet_denoise') {
      const level = Number(step.waveletLevel ?? '3')
      if (!Number.isInteger(level) || level < 1 || level > 16) {
        errors.push({ field: `${prefix}.params.level`, message: 'Wavelet level 必須是 1–16 整數' })
      }
      steps.push({
        id: step.id,
        op: 'wavelet_denoise',
        op_version: '1',
        params: { level, threshold: null }
      })
      continue
    }
    if (step.op === 'regress_reference') {
      const refs = (step.regressionRefs ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
      if (refs.length === 0) errors.push({ field: `${prefix}.params.references`, message: '需要參考通道' })
      steps.push({ id: step.id, op: 'regress_reference', op_version: '1', params: { references: refs } })
      continue
    }
    const preset = step.preset ?? 'band_pass'
    let highPass: number | null = null
    let lowPass: number | null = null
    let notch: number[] = []
    if (preset === 'high_pass' || preset === 'band_pass') {
      highPass = parsePositiveNumber(step.highPassHz)
      if (highPass === null) {
        errors.push({ field: `${prefix}.params.high_pass_hz`, message: 'High-pass 必須是大於 0 的有限數字' })
      } else if (nyquist !== null && highPass >= nyquist) {
        errors.push({ field: `${prefix}.params.high_pass_hz`, message: `High-pass 必須低於 Nyquist（${nyquist} Hz）` })
      }
    }
    if (preset === 'low_pass' || preset === 'band_pass') {
      lowPass = parsePositiveNumber(step.lowPassHz)
      if (lowPass === null) {
        errors.push({ field: `${prefix}.params.low_pass_hz`, message: 'Low-pass 必須是大於 0 的有限數字' })
      } else if (nyquist !== null && lowPass >= nyquist) {
        errors.push({ field: `${prefix}.params.low_pass_hz`, message: `Low-pass 必須低於 Nyquist（${nyquist} Hz）` })
      }
    }
    if (preset === 'band_pass' && highPass !== null && lowPass !== null && highPass >= lowPass) {
      errors.push({ field: `${prefix}.params.high_pass_hz`, message: 'High-pass 必須小於 Low-pass' })
    }
    if (preset === 'notch') {
      const parsed = parseNotchFrequencies(step.notchHz)
      if (parsed.invalid || parsed.values.length === 0) {
        errors.push({ field: `${prefix}.params.notch_hz`, message: 'Notch 必須是有效的正數頻率清單' })
      } else {
        notch = parsed.values
        for (const value of notch) {
          if (nyquist !== null && value >= nyquist) {
            errors.push({ field: `${prefix}.params.notch_hz`, message: `Notch 頻率必須低於 Nyquist（${nyquist} Hz）` })
          }
        }
      }
    }
    steps.push({
      id: step.id,
      op: 'filter',
      op_version: '1',
      params: {
        high_pass_hz: highPass,
        low_pass_hz: lowPass,
        notch_hz: notch
      }
    })
  }
  if (errors.length > 0) return { ok: false, errors }
  const usesV2 = steps.some((step) => step.op !== 'filter' && step.op !== 'average_reference')
  return {
    ok: true,
    value: {
      schema_version: 1,
      operator_catalog_version: usesV2 ? 'eeg-analysis-foundation-2' : 'eeg-analysis-foundation-1',
      input: {
        sha256: source.sha256,
        format: source.format || 'EDF',
        kind: 'local-file'
      },
      excluded_channels: excluded.sort(),
      steps
    }
  }
}

function jobBelongsToSource(job: AnalysisJob, sourcePath: string | null): boolean {
  return sourcePath !== null && job.sourcePath === sourcePath
}

function mergeJob(jobs: AnalysisJob[], incoming: AnalysisJob): AnalysisJob[] {
  const index = jobs.findIndex((job) => job.jobId === incoming.jobId)
  if (index < 0) return [...jobs, incoming]
  const copy = [...jobs]
  copy[index] = incoming
  return copy
}

export const useEegAnalysisStore = create<EegAnalysisState>((set, get) => {
  const clearRecipeDerived = (): void => {
    set({
      recipeSha256: null,
      validatedRecipe: null
    })
  }

  const refreshRunsIfCompleted = (): void => {
    void get().refreshRuns()
  }

  return {
    runtime: null,
    runtimeLoading: false,
    runtimeError: null,
    source: null,
    sourceLoading: false,
    sourceError: null,
    recipeDraft: { steps: [], excludedChannels: [] },
    recipeErrors: [],
    recipeSha256: null,
    validatedRecipe: null,
    preview: { loading: false, result: null, error: null },
    jobs: [],
    activeJobId: null,
    jobError: null,
    runs: [],
    runsLoading: false,
    runsError: null,
    selectedRunId: null,
    selectedRunDetail: null,
    selectedRunLoading: false,
    selectedRunError: null,
    resultLoad: { loading: false, error: null, loaded: null },
    compare: emptyCompare(),
    exportState: emptyExport(),
    foundationTool: emptyFoundationTool(),
    jobEventsAttached: false,

    async refreshRuntime(force = false) {
      const mia = getMia()
      if (!mia) {
        set({
          runtime: {
            available: false,
            state: 'unavailable',
            pythonPath: null,
            resolvedFrom: null,
            versions: null,
            code: 'ANALYSIS_UNAVAILABLE',
            message: '分析服務無法使用',
            guidance: null
          },
          runtimeError: '分析服務無法使用'
        })
        return
      }
      set({ runtimeLoading: true, runtimeError: null })
      try {
        const result = force
          ? await mia.eegAnalysis.getRuntimeStatus(true)
          : await mia.eegAnalysis.getRuntimeStatus()
        if (result.ok) {
          set({ runtime: result.data, runtimeLoading: false, runtimeError: null })
        } else {
          set({
            runtime: {
              available: false,
              state: 'unavailable',
              pythonPath: null,
              resolvedFrom: null,
              versions: null,
              code: result.error.code,
              message: result.error.message,
              guidance: null
            },
            runtimeLoading: false,
            runtimeError: result.error.message
          })
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        set({ runtimeLoading: false, runtimeError: message })
      }
    },

    clearSource() {
      sourceRequestSeq += 1
      set({
        source: null,
        sourceLoading: false,
        sourceError: null,
        recipeErrors: [],
        recipeSha256: null,
        validatedRecipe: null,
        preview: { loading: false, result: null, error: null },
        selectedRunId: null,
        selectedRunDetail: null,
        selectedRunError: null,
        resultLoad: { loading: false, error: null, loaded: null },
        compare: emptyCompare(),
        exportState: emptyExport(),
        foundationTool: emptyFoundationTool(),
        recipeDraft: { ...get().recipeDraft, excludedChannels: [] }
      })
    },

    async syncActiveSource(meta) {
      if (!meta) {
        get().clearSource()
        return
      }
      const previous = get().source
      const isSameSource = previous && previous.fileId === meta.fileId && previous.path === meta.path
      const isLoadedDerived =
        get().resultLoad.loaded?.path === meta.path ||
        get().compare.derivedMeta?.path === meta.path ||
        get().compare.derivedMeta?.fileId === meta.fileId
      const requestSeq = ++sourceRequestSeq
      const eegNames = new Set(meta.channels.filter((c) => c.type === 'eeg').map((c) => c.name))
      const baseBinding: AnalysisSourceBinding = {
        fileId: meta.fileId,
        path: meta.path,
        name: meta.name,
        format: meta.format,
        sfreq: meta.sfreq,
        nChannels: meta.nChannels,
        durationSec: meta.durationSec,
        channels: meta.channels,
        sha256: meta.sha256 && /^[0-9a-f]{64}$/.test(meta.sha256) ? meta.sha256 : ''
      }
      if (isSameSource && previous) {
        set({
          source: {
            ...previous,
            ...baseBinding,
            sha256: baseBinding.sha256 || previous.sha256
          }
        })
        if (baseBinding.sha256) return
      } else {
        const draft = get().recipeDraft
        set({
          source: baseBinding,
          sourceLoading: true,
          sourceError: null,
          recipeDraft: {
            steps: isLoadedDerived ? draft.steps : draft.steps,
            excludedChannels: isLoadedDerived
              ? draft.excludedChannels.filter((name) => eegNames.has(name))
              : []
          },
          recipeErrors: [],
          recipeSha256: null,
          validatedRecipe: null,
          preview: { loading: false, result: null, error: null },
          resultLoad: isLoadedDerived ? get().resultLoad : { loading: false, error: null, loaded: null },
          compare: isLoadedDerived ? get().compare : emptyCompare(),
          exportState: emptyExport(),
          foundationTool: emptyFoundationTool(),
          ...(isLoadedDerived
            ? {}
            : {
                selectedRunId: null,
                selectedRunDetail: null,
                selectedRunError: null
              })
        })
        if (baseBinding.sha256) {
          set({ sourceLoading: false })
          return
        }
      }
      const mia = getMia()
      if (!mia) {
        set({ sourceLoading: false, sourceError: '分析服務無法使用' })
        return
      }
      try {
        const result = await mia.eegAnalysis.getSourceInfo(meta.path)
        if (requestSeq !== sourceRequestSeq) return
        if (!result.ok) {
          set({ sourceLoading: false, sourceError: result.error.message })
          return
        }
        // Persist the resolved hash onto the loaded EEG metadata so later
        // comparison/run history lookups can match the original source.
        const eegState = useEegStore.getState()
        const fileIndex = eegState.files.findIndex(
          (file) => file.fileId === meta.fileId && file.path === meta.path
        )
        if (fileIndex >= 0) {
          const files = [...eegState.files]
          files[fileIndex] = { ...files[fileIndex], sha256: result.data.sha256 }
          useEegStore.setState({ files })
        }
        set((state) => {
          if (!state.source || state.source.fileId !== meta.fileId || state.source.path !== meta.path) {
            return { sourceLoading: false }
          }
          return {
            source: { ...state.source, sha256: result.data.sha256 },
            sourceLoading: false,
            sourceError: null,
            validatedRecipe: null,
            recipeSha256: null,
            preview: { loading: false, result: null, error: null }
          }
        })
      } catch (err) {
        if (requestSeq !== sourceRequestSeq) return
        set({
          sourceLoading: false,
          sourceError: err instanceof Error ? err.message : String(err)
        })
      }
    },

    addFilterStep(preset) {
      const defaults: Record<FilterPreset, Partial<RecipeDraftStep>> = {
        high_pass: { highPassHz: '1', lowPassHz: '', notchHz: '' },
        low_pass: { highPassHz: '', lowPassHz: '40', notchHz: '' },
        band_pass: { highPassHz: '1', lowPassHz: '40', notchHz: '' },
        notch: { highPassHz: '', lowPassHz: '', notchHz: '60' }
      }
      const step: RecipeDraftStep = {
        id: nextStepId(),
        op: 'filter',
        preset,
        ...defaults[preset]
      }
      set((state) => ({
        recipeDraft: { ...state.recipeDraft, steps: [...state.recipeDraft.steps, step] },
        recipeErrors: [],
        preview: { ...state.preview, result: null, error: null }
      }))
      clearRecipeDerived()
    },

    addAverageReferenceStep() {
      const step: RecipeDraftStep = {
        id: nextStepId(),
        op: 'average_reference'
      }
      set((state) => ({
        recipeDraft: { ...state.recipeDraft, steps: [...state.recipeDraft.steps, step] },
        recipeErrors: [],
        preview: { ...state.preview, result: null, error: null }
      }))
      clearRecipeDerived()
    },

    addResampleStep() {
      const step: RecipeDraftStep = { id: nextStepId(), op: 'resample', targetSfreqHz: '128' }
      set((state) => ({
        recipeDraft: { ...state.recipeDraft, steps: [...state.recipeDraft.steps, step] },
        recipeErrors: [],
        preview: { ...state.preview, result: null, error: null }
      }))
      clearRecipeDerived()
    },

    addBipolarReferenceStep() {
      const step: RecipeDraftStep = {
        id: nextStepId(),
        op: 'reference',
        referenceType: 'bipolar',
        bipolarPairs: 'Fz-Cz'
      }
      set((state) => ({
        recipeDraft: { ...state.recipeDraft, steps: [...state.recipeDraft.steps, step] },
        recipeErrors: [],
        preview: { ...state.preview, result: null, error: null }
      }))
      clearRecipeDerived()
    },

    addReferenceChannelsStep() {
      const step: RecipeDraftStep = {
        id: nextStepId(),
        op: 'reference',
        referenceType: 'channels',
        referenceChannels: 'Cz'
      }
      set((state) => ({
        recipeDraft: { ...state.recipeDraft, steps: [...state.recipeDraft.steps, step] },
        recipeErrors: [],
        preview: { ...state.preview, result: null, error: null }
      }))
      clearRecipeDerived()
    },

    addReferencePlanStep(plan) {
      const step: RecipeDraftStep = {
        id: nextStepId(),
        op: 'reference',
        referenceType: plan.type,
        referenceChannels: (plan.channels ?? []).join(','),
        bipolarPairs: (plan.pairs ?? []).map((pair) => pair.join('-')).join(',')
      }
      set((state) => ({
        recipeDraft: { ...state.recipeDraft, steps: [...state.recipeDraft.steps, step] },
        recipeErrors: [],
        preview: { ...state.preview, result: null, error: null }
      }))
      clearRecipeDerived()
    },

    addInterpolateBadsStep(channels = '') {
      const step: RecipeDraftStep = {
        id: nextStepId(),
        op: 'interpolate_bads',
        badChannels: channels,
        interpolationMethod: 'regression'
      }
      set((state) => ({
        recipeDraft: { ...state.recipeDraft, steps: [...state.recipeDraft.steps, step] },
        recipeErrors: [],
        preview: { ...state.preview, result: null, error: null }
      }))
      clearRecipeDerived()
    },

    addWaveletDenoiseStep() {
      const step: RecipeDraftStep = { id: nextStepId(), op: 'wavelet_denoise', waveletLevel: '3' }
      set((state) => ({
        recipeDraft: { ...state.recipeDraft, steps: [...state.recipeDraft.steps, step] },
        recipeErrors: [],
        preview: { ...state.preview, result: null, error: null }
      }))
      clearRecipeDerived()
    },

    addRegressReferenceStep() {
      const step: RecipeDraftStep = {
        id: nextStepId(),
        op: 'regress_reference',
        regressionRefs: 'Misc'
      }
      set((state) => ({
        recipeDraft: { ...state.recipeDraft, steps: [...state.recipeDraft.steps, step] },
        recipeErrors: [],
        preview: { ...state.preview, result: null, error: null }
      }))
      clearRecipeDerived()
    },

    updateStep(id, patch) {
      set((state) => ({
        recipeDraft: {
          ...state.recipeDraft,
          steps: state.recipeDraft.steps.map((step) =>
            step.id === id ? { ...step, ...patch, id: step.id, op: patch.op ?? step.op } : step
          )
        },
        recipeErrors: [],
        preview: { ...state.preview, result: null, error: null }
      }))
      clearRecipeDerived()
    },

    removeStep(id) {
      set((state) => ({
        recipeDraft: {
          ...state.recipeDraft,
          steps: state.recipeDraft.steps.filter((step) => step.id !== id)
        },
        recipeErrors: [],
        preview: { ...state.preview, result: null, error: null }
      }))
      clearRecipeDerived()
    },

    moveStep(id, direction) {
      set((state) => {
        const steps = [...state.recipeDraft.steps]
        const index = steps.findIndex((step) => step.id === id)
        if (index < 0) return {}
        const target = index + direction
        if (target < 0 || target >= steps.length) return {}
        const [moved] = steps.splice(index, 1)
        if (moved) steps.splice(target, 0, moved)
        return {
          recipeDraft: { ...state.recipeDraft, steps },
          recipeErrors: [],
          preview: { ...state.preview, result: null, error: null }
        }
      })
      clearRecipeDerived()
    },

    setExcludedChannels(names) {
      const source = get().source
      const eegSet = new Set(
        (source?.channels ?? []).filter((channel) => channel.type === 'eeg').map((channel) => channel.name)
      )
      const filtered = [...new Set(names.filter((name) => eegSet.has(name)))]
      set((state) => ({
        recipeDraft: { ...state.recipeDraft, excludedChannels: filtered },
        recipeErrors: [],
        preview: { ...state.preview, result: null, error: null }
      }))
      clearRecipeDerived()
    },

    toggleExcludedChannel(name) {
      const source = get().source
      const channel = source?.channels.find((item) => item.name === name)
      if (!channel || channel.type !== 'eeg') return
      const current = get().recipeDraft.excludedChannels
      const next = current.includes(name) ? current.filter((item) => item !== name) : [...current, name]
      get().setExcludedChannels(next)
    },

    validateDraft() {
      const state = get()
      const validation = buildRecipeFromDraft(state.source, state.recipeDraft)
      if (!validation.ok) {
        set({ recipeErrors: validation.errors })
        return { recipe: null, errors: validation.errors }
      }
      set({ recipeErrors: [] })
      return { recipe: validation.value, errors: [] }
    },

    async runPreview() {
      const state = get()
      const { recipe, errors } = get().validateDraft()
      if (!recipe || errors.length > 0) return
      if (!state.source) return
      let runtime = get().runtime
      if (!runtime) {
        await get().refreshRuntime()
        runtime = get().runtime
      }
      if (!runtime || !runtime.available) {
        set({
          preview: {
            loading: false,
            result: null,
            error: runtime?.message ?? get().runtimeError ?? '分析執行環境不可用'
          }
        })
        return
      }
      const mia = getMia()
      if (!mia) {
        set({ preview: { loading: false, result: null, error: '分析服務無法使用' } })
        return
      }
      const source = state.source
      const eeg = useEegStore.getState()
      const t0 = eeg.t0
      const t1 = Math.min(source.durationSec, t0 + eeg.windowSec)
      set({ preview: { loading: true, result: null, error: null } })
      try {
        const result = await mia.eegAnalysis.preview({
          sourcePath: source.path,
          recipe,
          targetRange: { t0, t1 }
        })
        const current = get()
        if (!current.source || current.source.fileId !== source.fileId || current.source.path !== source.path) {
          return
        }
        if (!result.ok) {
          set({ preview: { loading: false, result: null, error: result.error.message } })
          return
        }
        set({
          preview: { loading: false, result: result.data, error: null },
          recipeSha256: result.data.recipe_sha256,
          validatedRecipe: recipe,
          recipeErrors: []
        })
      } catch (err) {
        set({
          preview: {
            loading: false,
            result: null,
            error: err instanceof Error ? err.message : String(err)
          }
        })
      }
    },

    async startJob() {
      const state = get()
      const { recipe, errors } = get().validateDraft()
      if (!recipe || errors.length > 0) return
      if (!state.source) return
      let runtime = get().runtime
      if (!runtime) {
        await get().refreshRuntime()
        runtime = get().runtime
      }
      if (!runtime || !runtime.available) {
        set({ jobError: runtime?.message ?? get().runtimeError ?? '分析執行環境不可用' })
        return
      }
      const mia = getMia()
      if (!mia) {
        set({ jobError: '分析服務無法使用' })
        return
      }
      set({ jobError: null })
      try {
        const result = await mia.eegAnalysis.startJob({
          sourcePath: state.source.path,
          recipe
        })
        if (!result.ok) {
          set({ jobError: result.error.message })
          return
        }
        const job = result.data
        set((current) => ({
          jobs: mergeJob(current.jobs, job),
          activeJobId: job.jobId,
          jobError: null
        }))
      } catch (err) {
        set({ jobError: err instanceof Error ? err.message : String(err) })
      }
    },

    async cancelJob(jobId) {
      const mia = getMia()
      if (!mia) return
      set({ jobError: null })
      try {
        const result = await mia.eegAnalysis.cancelJob(jobId)
        if (!result.ok) {
          set({ jobError: result.error.message })
          return
        }
        const updated = result.data.job
        set((state) => ({
          jobs: updated ? mergeJob(state.jobs, updated) : state.jobs
        }))
      } catch (err) {
        set({ jobError: err instanceof Error ? err.message : String(err) })
      }
    },

    async retryJob(jobId) {
      const mia = getMia()
      if (!mia) return
      set({ jobError: null })
      try {
        const result = await mia.eegAnalysis.retryJob(jobId)
        if (!result.ok) {
          set({ jobError: result.error.message })
          return
        }
        const job = result.data
        set((state) => ({
          jobs: mergeJob(state.jobs, job),
          activeJobId: job.jobId,
          jobError: null
        }))
      } catch (err) {
        set({ jobError: err instanceof Error ? err.message : String(err) })
      }
    },

    async refreshJobs() {
      const mia = getMia()
      if (!mia) return
      try {
        const result = await mia.eegAnalysis.listJobs()
        if (result.ok) {
          set((state) => {
            const jobs = result.data.reduce((acc, job) => mergeJob(acc, job), state.jobs)
            const active = jobs.find((job) =>
              ['running', 'cancelling', 'publishing'].includes(job.status)
            )
            return { jobs, activeJobId: active?.jobId ?? state.activeJobId }
          })
        } else {
          set({ jobError: result.error.message })
        }
      } catch (err) {
        set({ jobError: err instanceof Error ? err.message : String(err) })
      }
    },

    async refreshRuns() {
      const mia = getMia()
      if (!mia) return
      set({ runsLoading: true, runsError: null })
      try {
        const result = await mia.eegAnalysis.listRuns()
        if (!result.ok) {
          set({ runsLoading: false, runsError: result.error.message })
          return
        }
        set({ runs: result.data, runsLoading: false, runsError: null })
      } catch (err) {
        set({
          runsLoading: false,
          runsError: err instanceof Error ? err.message : String(err)
        })
      }
    },

    async selectRun(runId) {
      const mia = getMia()
      if (!mia) return
      set({
        selectedRunId: runId,
        selectedRunLoading: true,
        selectedRunError: null,
        exportState: emptyExport()
      })
      try {
        const result = await mia.eegAnalysis.getRun(runId)
        if (get().selectedRunId !== runId) return
        if (!result.ok) {
          set({
            selectedRunLoading: false,
            selectedRunDetail: null,
            selectedRunError: result.error.message
          })
          return
        }
        const detail = result.data
        set({
          selectedRunLoading: false,
          selectedRunDetail: detail,
          selectedRunError: detail.loadable ? null : detail.errorMessage ?? 'Run 未通過驗證，無法載入'
        })
      } catch (err) {
        if (get().selectedRunId !== runId) return
        set({
          selectedRunLoading: false,
          selectedRunDetail: null,
          selectedRunError: err instanceof Error ? err.message : String(err)
        })
      }
    },

    async loadRunResult(runId) {
      const mia = getMia()
      if (!mia) {
        set({ resultLoad: { loading: false, error: '分析服務無法使用', loaded: null } })
        return false
      }
      set({ resultLoad: { loading: true, error: null, loaded: null } })
      try {
        const result = await mia.eegAnalysis.loadResult(runId)
        if (!result.ok) {
          set({ resultLoad: { loading: false, error: result.error.message, loaded: null } })
          return false
        }
        const loaded = {
          ...result.data,
          meta: result.data.meta as EegMetadata | undefined
        }
        const eeg = useEegStore.getState()
        if (loaded.meta) {
          eeg.registerFile(loaded.meta, true)
        } else if (loaded.path) {
          const okLoad = await eeg.loadPath(loaded.path)
          if (!okLoad) {
            const message = useEegStore.getState().openError ?? '無法載入衍生 FIF'
            set({ resultLoad: { loading: false, error: message, loaded: null } })
            return false
          }
        }
        set({ resultLoad: { loading: false, error: null, loaded } })
        return true
      } catch (err) {
        set({
          resultLoad: {
            loading: false,
            error: err instanceof Error ? err.message : String(err),
            loaded: null
          }
        })
        return false
      }
    },

    async openCompare(runId) {
      const state = get()
      const mia = getMia()
      if (!mia) {
        set({ compare: { ...emptyCompare(), active: true, runId, error: '分析服務無法使用' } })
        return
      }
      let detail = state.selectedRunDetail
      if (!detail || detail.run.runId !== runId) {
        const runResult = await mia.eegAnalysis.getRun(runId)
        if (!runResult.ok) {
          set({
            compare: {
              ...emptyCompare(),
              active: true,
              runId,
              error: runResult.error.message
            }
          })
          return
        }
        detail = runResult.data
      }
      if (!detail.loadable || !detail.manifest) {
        set({
          compare: {
            ...emptyCompare(),
            active: true,
            runId,
            error: detail.errorMessage ?? 'Run 未通過驗證，無法比較'
          }
        })
        return
      }
      const eegState = useEegStore.getState()
      const binding = state.source
      const manifest = detail.manifest
      let originalMeta: EegMetadata | null = null
      if (binding && binding.sha256 === manifest.input.sha256) {
        originalMeta =
          eegState.files.find((file) => file.fileId === binding.fileId) ??
          eegState.files.find((file) => file.path === binding.path) ??
          null
      }
      if (!originalMeta) {
        originalMeta =
          eegState.files.find(
            (file) =>
              file.sha256 === manifest.input.sha256 &&
              file.path !== get().resultLoad.loaded?.path
          ) ??
          null
      }
      if (!originalMeta) {
        // Use currently active source if its sha matches; otherwise reject.
        const active = eegState.files.find((file) => file.fileId === eegState.activeFileId) ?? null
        if (active && binding && binding.sha256 === manifest.input.sha256) {
          originalMeta = active
        }
      }
      if (!originalMeta) {
        set({
          compare: {
            ...emptyCompare(),
            active: true,
            runId,
            error: '找不到對應的原始 EEG 檔案，無法前後比較'
          }
        })
        return
      }
      const loadOk = await get().loadRunResult(runId)
      if (!loadOk) {
        set({
          compare: {
            ...emptyCompare(),
            active: true,
            runId,
            error: get().resultLoad.error ?? '無法載入衍生結果進行比較'
          }
        })
        return
      }
      const loaded = get().resultLoad.loaded
      const files = useEegStore.getState().files
      const derivedMeta =
        files.find((file) => loaded?.meta && file.fileId === loaded.meta.fileId) ??
        files.find((file) => loaded?.path && file.path === loaded.path) ??
        files.find((file) => file.fileId === useEegStore.getState().activeFileId) ??
        null
      if (!derivedMeta) {
        set({
          compare: {
            ...emptyCompare(),
            active: true,
            runId,
            error: '找不到已載入的衍生 FIF'
          }
        })
        return
      }
      const eegNow = useEegStore.getState()
      const t0 = eegNow.t0
      const t1 = Math.min(derivedMeta.durationSec, t0 + eegNow.windowSec)
      set({
        compare: {
          active: true,
          runId,
          loading: false,
          error: null,
          originalFileId: originalMeta.fileId,
          derivedFileId: derivedMeta.fileId,
          originalMeta,
          derivedMeta,
          originalSignal: null,
          derivedSignal: null,
          t0,
          t1
        }
      })
      await get().refreshCompare()
    },

    async refreshCompare(widthPx = 800) {
      const state = get()
      const compare = state.compare
      if (!compare.active || !compare.originalFileId || !compare.derivedFileId) return
      const mia = getMia()
      if (!mia) return
      const eeg = useEegStore.getState()
      const t0 = eeg.t0
      const duration = Math.min(compare.originalMeta?.durationSec ?? eeg.windowSec, compare.derivedMeta?.durationSec ?? eeg.windowSec)
      const t1 = Math.min(duration, t0 + eeg.windowSec)
      const channels = (compare.originalMeta?.channels ?? [])
        .filter((channel) => channel.type === 'eeg')
        .map((channel) => channel.name)
      const width = Math.max(1, Math.min(4096, Math.floor(Number.isFinite(widthPx) ? widthPx : 800)))
      set((current) => ({
        compare: { ...current.compare, loading: true, error: null, t0, t1 }
      }))
      try {
        const [originalRes, derivedRes] = await Promise.all([
          mia.eeg.signal({ fileId: compare.originalFileId, channels, t0, t1, widthPx: width }),
          mia.eeg.signal({ fileId: compare.derivedFileId, channels, t0, t1, widthPx: width })
        ])
        const current = get().compare
        if (!current.active || current.runId !== compare.runId) return
        if (!originalRes.ok || !derivedRes.ok) {
          const message = !originalRes.ok
            ? originalRes.error.message
            : !derivedRes.ok
              ? derivedRes.error.message
              : '比較訊號載入失敗'
          set((prev) => ({
            compare: {
              ...prev.compare,
              loading: false,
              error: message,
              originalSignal: originalRes.ok ? originalRes.data : null,
              derivedSignal: derivedRes.ok ? derivedRes.data : null
            }
          }))
          return
        }
        set((prev) => ({
          compare: {
            ...prev.compare,
            loading: false,
            error: null,
            originalSignal: originalRes.data,
            derivedSignal: derivedRes.data,
            t0,
            t1
          }
        }))
      } catch (err) {
        set((prev) => ({
          compare: {
            ...prev.compare,
            loading: false,
            error: err instanceof Error ? err.message : String(err)
          }
        }))
      }
    },

    closeCompare() {
      set({ compare: emptyCompare() })
    },

    async exportRun(runId, kind) {
      const mia = getMia()
      if (!mia) {
        set({ exportState: { ...emptyExport(), error: '分析服務無法使用' } })
        return
      }
      set({ exportState: { busy: true, error: null, lastPath: null, lastKind: kind, canceled: false } })
      try {
        const result = await mia.eegAnalysis.exportResult(runId, kind)
        if (!result.ok) {
          set({
            exportState: {
              busy: false,
              error: result.error.message,
              lastPath: null,
              lastKind: kind,
              canceled: false
            }
          })
          return
        }
        set({
          exportState: {
            busy: false,
            error: null,
            lastPath: result.data.canceled ? null : result.data.path,
            lastKind: kind,
            canceled: result.data.canceled
          }
        })
      } catch (err) {
        set({
          exportState: {
            busy: false,
            error: err instanceof Error ? err.message : String(err),
            lastPath: null,
            lastKind: kind,
            canceled: false
          }
        })
      }
    },

    async runFoundationTool(operation, params = {}) {
      const state = get()
      if (!state.source) {
        set({
          foundationTool: {
            loading: false,
            operation,
            result: null,
            error: '請先開啟 EEG 檔案'
          }
        })
        return
      }
      const mia = getMia()
      if (!mia) {
        set({
          foundationTool: {
            loading: false,
            operation,
            result: null,
            error: '分析服務無法使用'
          }
        })
        return
      }
      set({
        foundationTool: { loading: true, operation, result: null, error: null }
      })
      try {
        const result = await mia.eegAnalysis.runFoundationTool({
          sourcePath: state.source.path,
          operation,
          params
        })
        if (!result.ok) {
          set({
            foundationTool: { loading: false, operation, result: null, error: result.error.message }
          })
          return
        }
        set({
          foundationTool: { loading: false, operation, result: result.data, error: null }
        })
      } catch (err) {
        set({
          foundationTool: {
            loading: false,
            operation,
            result: null,
            error: err instanceof Error ? err.message : String(err)
          }
        })
      }
    },

    attachJobEvents() {
      jobSubscriberCount += 1
      if (jobSubscriberCount > 1 && jobSubscription) {
        set({ jobEventsAttached: true })
        return
      }
      const mia = getMia()
      if (!mia || jobSubscription) {
        set({ jobEventsAttached: Boolean(jobSubscription) })
        return
      }
      jobSubscription = mia.eegAnalysis.onJobEvent((rawEvent: unknown) => {
        const validation = validateAnalysisJobEvent(rawEvent)
        const event: AnalysisJobEvent | null = validation.ok
          ? validation.value
          : rawEvent && typeof rawEvent === 'object' && (rawEvent as { type?: unknown }).type === 'job' &&
              (rawEvent as { job?: unknown }).job
            ? (rawEvent as AnalysisJobEvent)
            : null
        if (!event) return
        const job = event.job
        set((state) => ({
          jobs: mergeJob(state.jobs, job),
          activeJobId:
            ['running', 'cancelling', 'publishing'].includes(job.status)
              ? job.jobId
              : state.activeJobId === job.jobId && job.status === 'completed'
                ? null
                : state.activeJobId
        }))
        if (job.status === 'completed' && jobBelongsToSource(job, get().source?.path ?? null)) {
          refreshRunsIfCompleted()
        }
      })
      set({ jobEventsAttached: true })
    },

    detachJobEvents() {
      if (jobSubscriberCount > 0) jobSubscriberCount -= 1
      if (jobSubscriberCount <= 0) {
        jobSubscriberCount = 0
        if (jobSubscription) {
          try {
            jobSubscription()
          } catch {
            /* ignore */
          }
          jobSubscription = null
        }
        set({ jobEventsAttached: false })
      }
    },

    dismissJobError() {
      set({ jobError: null })
    },

    dismissLoadError() {
      set({ resultLoad: { ...get().resultLoad, error: null } })
    }
  }
})

export function resetEegAnalysisStoreForTests(): void {
  if (jobSubscription) {
    try {
      jobSubscription()
    } catch {
      /* ignore */
    }
  }
  jobSubscription = null
  jobSubscriberCount = 0
  stepSeq = 0
  sourceRequestSeq = 0
  useEegAnalysisStore.setState({
    runtime: null,
    runtimeLoading: false,
    runtimeError: null,
    source: null,
    sourceLoading: false,
    sourceError: null,
    recipeDraft: { steps: [], excludedChannels: [] },
    recipeErrors: [],
    recipeSha256: null,
    validatedRecipe: null,
    preview: { loading: false, result: null, error: null },
    jobs: [],
    activeJobId: null,
    jobError: null,
    runs: [],
    runsLoading: false,
    runsError: null,
    selectedRunId: null,
    selectedRunDetail: null,
    selectedRunLoading: false,
    selectedRunError: null,
    resultLoad: { loading: false, error: null, loaded: null },
    compare: emptyCompare(),
    exportState: emptyExport(),
    foundationTool: emptyFoundationTool(),
    jobEventsAttached: false
  })
}

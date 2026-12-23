// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AnalysisJob,
  AnalysisJobEvent,
  AnalysisPreviewRequest,
  AnalysisPreviewResult,
  AnalysisRunDetail,
  AnalysisRunManifest,
  AnalysisRunSummary,
  AnalysisRuntimeStatus,
  EegAnalysisRecipe
} from '../../src/shared/analysis'
import type { EegMetadata } from '../../src/shared/types'
import { EegAnalysisWorkbench } from '../../src/renderer/src/modules/EegAnalysisWorkbench'
import { EegModule } from '../../src/renderer/src/modules/EegModule'
import { buildRecipeFromDraft, useEegAnalysisStore } from '../../src/renderer/src/store/eeg-analysis-store'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  removeMia,
  sampleEegMeta,
  sampleEegSignal,
  uninstallCanvasMock,
  type MockCanvasContext,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

const SOURCE_SHA = 'a'.repeat(64)
const DERIVED_SHA = 'd'.repeat(64)
const RECIPE_SHA = 'b'.repeat(64)

let canvasMock: MockCanvasContext

function channels() {
  return [
    { name: 'Fz', type: 'eeg', unit: 'µV' },
    { name: 'Cz', type: 'eeg', unit: 'µV' },
    { name: 'Pz', type: 'eeg', unit: 'µV' },
    { name: 'STI 014', type: 'stim', unit: 'a.u.' }
  ]
}

function originalMeta(overrides: Partial<EegMetadata> = {}): EegMetadata {
  return sampleEegMeta({
    fileId: 'f-orig',
    path: '/data/original.edf',
    name: 'original.edf',
    format: 'EDF',
    sfreq: 256,
    nChannels: 4,
    durationSec: 10,
    channels: channels(),
    sha256: SOURCE_SHA,
    ...overrides
  })
}

function derivedMeta(): EegMetadata {
  return sampleEegMeta({
    fileId: 'f-derived',
    path: '/data/runs/run-1/derived.fif',
    name: 'derived.fif',
    format: 'FIF',
    sfreq: 256,
    nChannels: 4,
    durationSec: 10,
    channels: channels(),
    sha256: DERIVED_SHA
  })
}

function sampleRuntime(overrides: Partial<AnalysisRuntimeStatus> = {}): AnalysisRuntimeStatus {
  return {
    available: true,
    state: 'available',
    pythonPath: '/fake/python',
    resolvedFrom: 'setting',
    versions: {
      python: '3.11.18',
      mne: '1.13.2',
      numpy: '2.4.6',
      scipy: '1.17.1',
      matplotlib: '3.11.2',
      platform: 'test-x64',
      app_version: '0.2.4'
    },
    code: null,
    message: null,
    guidance: null,
    ...overrides
  }
}

function sampleRecipe(): EegAnalysisRecipe {
  return {
    schema_version: 1,
    operator_catalog_version: 'eeg-analysis-foundation-1',
    input: { sha256: SOURCE_SHA, format: 'EDF', kind: 'local-file' },
    excluded_channels: ['Cz'],
    steps: [
      {
        id: 'step-1',
        op: 'filter',
        op_version: '1',
        params: { high_pass_hz: 1, low_pass_hz: 40, notch_hz: [] }
      },
      { id: 'step-2', op: 'average_reference', op_version: '1', params: {} }
    ]
  }
}

function samplePreviewResult(overrides: Partial<AnalysisPreviewResult> = {}): AnalysisPreviewResult {
  return {
    kind: 'preview',
    formal: false,
    is_formal: false,
    preview: true,
    recipe: sampleRecipe(),
    recipe_sha256: RECIPE_SHA,
    input_sha256: SOURCE_SHA,
    sfreq: 256,
    target_range: { t0: 0, t1: 4 },
    read_range: { t0: 0, t1: 4 },
    padding_before_samples: 64,
    padding_after_samples: 64,
    padding_required_samples: 128,
    boundary_limited: false,
    boundary_sides: [],
    channels: [{ name: 'Fz', type: 'eeg', unit: 'µV', samples: [0, 1, 0] }],
    ...overrides
  }
}

function sampleJob(overrides: Partial<AnalysisJob> = {}): AnalysisJob {
  return {
    jobId: 'job-1',
    runId: 'run-1',
    status: 'queued',
    retryOf: null,
    sourcePath: '/data/original.edf',
    recipe: sampleRecipe(),
    recipeSha256: null,
    inputSha256: SOURCE_SHA,
    progress: { phase: 'queued', percent: 0 },
    createdAt: '2026-12-21T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    updatedAt: '2026-12-21T00:00:00.000Z',
    durationMs: null,
    error: null,
    manifest: null,
    manifestSha256: null,
    artifacts: [],
    stagedDir: null,
    publishedRunId: null,
    ...overrides
  }
}

function sampleManifest(overrides: Partial<AnalysisRunManifest> = {}): AnalysisRunManifest {
  return {
    schema_version: 1,
    run_id: 'run-1',
    job_id: 'job-1',
    kind: 'run',
    status: 'completed',
    created_at: '2026-12-21T00:00:00.000Z',
    started_at: '2026-12-21T00:00:00.000Z',
    finished_at: '2026-12-21T00:00:02.000Z',
    recipe: sampleRecipe(),
    recipe_sha256: RECIPE_SHA,
    operator_catalog_version: 'eeg-analysis-foundation-1',
    input: {
      sha256: SOURCE_SHA,
      format: 'EDF',
      kind: 'local-file',
      source_ref: 'original.edf',
      classification: {
        source_trust: 'source_unverified',
        privacy_classification: 'source_unverified',
        distribution: 'local_only',
        remote_transfer_allowed: false,
        redistribution_allowed: false,
        approved_for: null,
        license_id: null,
        manifest_sha256: null,
        approval_sha256: null
      }
    },
    environment: {
      python: '3.11.18',
      mne: '1.13.2',
      numpy: '2.4.6',
      scipy: '1.17.1',
      matplotlib: '3.11.2',
      platform: 'test-x64',
      app_version: '0.2.4'
    },
    steps: [
      {
        id: 'step-1',
        op: 'filter',
        op_version: '1',
        params: { high_pass_hz: 1, low_pass_hz: 40, notch_hz: [] },
        resolved_params: { method: 'fir', phase: 'zero', filter_length: 845 },
        duration_ms: 12.3,
        warnings: []
      },
      {
        id: 'step-2',
        op: 'average_reference',
        op_version: '1',
        params: {},
        resolved_params: { method: 'average' },
        duration_ms: 1.2,
        warnings: [],
        participating: ['Fz', 'Pz'],
        excluded: ['Cz'],
        ignored: ['STI 014']
      }
    ],
    excluded_channels: ['Cz'],
    channels: {
      participating: ['Fz', 'Pz'],
      excluded: ['Cz'],
      ignored: ['STI 014']
    },
    annotations_summary: { count: 3, sha256: 'c'.repeat(64) },
    artifacts: [
      {
        role: 'derived_fif',
        relative_path: 'derived.fif',
        format: 'FIF',
        size_bytes: 1234,
        sha256: DERIVED_SHA
      }
    ],
    metrics: {
      samples: 2560,
      channels: 4,
      sfreq: 256,
      duration_seconds: 10,
      processing_seconds: 0.13
    },
    error: null,
    classification: {
      source_trust: 'source_unverified',
      privacy_classification: 'source_unverified',
      distribution: 'local_only',
      remote_transfer_allowed: false,
      redistribution_allowed: false,
      approved_for: null,
      license_id: null,
      manifest_sha256: null,
      approval_sha256: null
    },
    provenance: { kind: 'local-file', sha256: SOURCE_SHA, format: 'EDF' },
    ...overrides
  }
}

function sampleRunSummary(overrides: Partial<AnalysisRunSummary> = {}): AnalysisRunSummary {
  return {
    runId: 'run-1',
    jobId: 'job-1',
    valid: true,
    loadable: true,
    manifest: sampleManifest(),
    manifestSha256: 'f'.repeat(64),
    createdAt: '2026-12-21T00:00:00.000Z',
    finishedAt: '2026-12-21T00:00:02.000Z',
    artifactCount: 1,
    recipeSha256: RECIPE_SHA,
    inputSha256: SOURCE_SHA,
    ...overrides
  }
}

function sampleRunDetail(overrides: Partial<AnalysisRunDetail> = {}): AnalysisRunDetail {
  return {
    run: sampleRunSummary(),
    manifest: sampleManifest(),
    artifacts: sampleManifest().artifacts,
    loadable: true,
    ...overrides
  }
}

function setup(
  options: {
    meta?: EegMetadata
    runtime?: AnalysisRuntimeStatus
  } = {}
): { controller: MockMiaController; meta: EegMetadata } {
  resetAllStores()
  const controller = createMockMia()
  installMia(controller.api)
  canvasMock = installCanvasMock()
  const meta = options.meta ?? originalMeta()
  vi.mocked(controller.api.eegAnalysis.getRuntimeStatus).mockResolvedValue({
    ok: true,
    data: options.runtime ?? sampleRuntime()
  })
  useEegStore.setState({
    files: [meta],
    activeFileId: meta.fileId,
    visibleChannels: Object.fromEntries(meta.channels.map((channel) => [channel.name, true])),
    selectedChannel: meta.channels[0]?.name ?? null,
    t0: 0,
    windowSec: 4,
    amplitudeUv: 20,
    signal: null,
    signalLoading: false,
    signalError: null,
    psd: null,
    psdLoading: false,
    psdError: null,
    openError: null,
    opening: false
  })
  return { controller, meta }
}

async function renderWorkbench(): Promise<void> {
  render(<EegAnalysisWorkbench />)
  await waitFor(() => {
    expect(useEegAnalysisStore.getState().runtime).not.toBeNull()
  })
}

async function addBandPassAndAverage(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: '新增 Band-pass' }))
  fireEvent.click(screen.getByRole('button', { name: '新增 Average Reference' }))
}

beforeEach(() => {
  canvasMock = installCanvasMock()
})

afterEach(() => {
  cleanup()
  resetAllStores()
  removeMia()
  uninstallCanvasMock()
})

describe('EEG analysis store and cleanup', () => {
  it('binds source, builds recipe locally without hashing and clears preview/selection on source switch', async () => {
    const { controller } = setup()
    const store = useEegAnalysisStore.getState()
    await store.syncActiveSource(originalMeta())
    expect(useEegAnalysisStore.getState().source?.sha256).toBe(SOURCE_SHA)
    expect(useEegAnalysisStore.getState().source?.name).toBe('original.edf')

    const draftState = useEegAnalysisStore.getState()
    draftState.addFilterStep('band_pass')
    draftState.addAverageReferenceStep()
    draftState.toggleExcludedChannel('Cz')
    draftState.toggleExcludedChannel('STI 014') // non-EEG must be ignored
    const validation = useEegAnalysisStore.getState().validateDraft()
    expect(validation.errors).toEqual([])
    expect(validation.recipe?.excluded_channels).toEqual(['Cz'])
    expect(validation.recipe?.steps.map((step) => step.op)).toEqual(['filter', 'average_reference'])
    expect(JSON.stringify(validation.recipe)).not.toContain('recipe_sha256')
    // buildRecipeFromDraft never invents a hash
    const pure = buildRecipeFromDraft(useEegAnalysisStore.getState().source!, useEegAnalysisStore.getState().recipeDraft)
    expect(pure.ok).toBe(true)
    if (pure.ok) {
      expect((pure.value as unknown as Record<string, unknown>).recipe_sha256).toBeUndefined()
    }

    vi.mocked(controller.api.eegAnalysis.preview).mockResolvedValue({
      ok: true,
      data: samplePreviewResult()
    })
    await useEegAnalysisStore.getState().runPreview()
    expect(useEegAnalysisStore.getState().preview.result?.recipe_sha256).toBe(RECIPE_SHA)
    expect(useEegAnalysisStore.getState().preview.result?.formal).toBe(false)
    expect(useEegAnalysisStore.getState().recipeSha256).toBe(RECIPE_SHA)

    vi.mocked(controller.api.eegAnalysis.getRun).mockResolvedValue({
      ok: true,
      data: sampleRunDetail()
    })
    await useEegAnalysisStore.getState().selectRun('run-1')
    expect(useEegAnalysisStore.getState().selectedRunId).toBe('run-1')

    // Switch active EEG source: stale preview/selection must be cleared.
    const other = originalMeta({ fileId: 'f-other', path: '/data/other.edf', name: 'other.edf', sha256: 'e'.repeat(64) })
    await useEegAnalysisStore.getState().syncActiveSource(other)
    const after = useEegAnalysisStore.getState()
    expect(after.source?.path).toBe('/data/other.edf')
    expect(after.source?.sha256).toBe('e'.repeat(64))
    expect(after.preview.result).toBeNull()
    expect(after.recipeSha256).toBeNull()
    expect(after.selectedRunId).toBeNull()
    expect(after.selectedRunDetail).toBeNull()
    expect(after.recipeDraft.excludedChannels).toEqual([])
    expect(after.compare.active).toBe(false)
  })

  it('does not duplicate job listeners in StrictMode and detaches on unmount', async () => {
    const { controller } = setup()
    const active = new Set<(event: AnalysisJobEvent) => void>()
    let subscribeCalls = 0
    let unsubscribeCalls = 0
    vi.mocked(controller.api.eegAnalysis.onJobEvent).mockImplementation((callback) => {
      subscribeCalls += 1
      active.add(callback)
      return () => {
        unsubscribeCalls += 1
        active.delete(callback)
      }
    })
    const { unmount } = render(
      <StrictMode>
        <EegAnalysisWorkbench />
      </StrictMode>
    )
    await waitFor(() => expect(active.size).toBe(1))
    expect(subscribeCalls).toBeGreaterThanOrEqual(1)
    expect(unsubscribeCalls).toBeGreaterThanOrEqual(1)
    const job = sampleJob({ status: 'running', progress: { phase: 'filter', percent: 30 } })
    act(() => {
      for (const listener of [...active]) listener({ type: 'job', job })
    })
    const matches = useEegAnalysisStore.getState().jobs.filter((entry) => entry.jobId === job.jobId)
    expect(matches).toHaveLength(1)
    unmount()
    expect(active.size).toBe(0)
  })
})

describe('EegAnalysisWorkbench recipe, preview and disclaimer UI', () => {
  it('renders source info, disclaimer, filter/average editing, validation, excluded EEG-only list and preview boundary notes', async () => {
    const { controller } = setup()
    render(<EegModule />)
    fireEvent.click(screen.getByRole('tab', { name: '分析工作台' }))
    await waitFor(() => expect(useEegAnalysisStore.getState().runtime).not.toBeNull())

    expect(screen.getByText(/研究分析用途，非臨床診斷/)).toBeInTheDocument()
    expect(screen.getByText('original.edf')).toBeInTheDocument()
    expect(screen.getByText(SOURCE_SHA)).toBeInTheDocument()
    expect(screen.getByText('256 Hz')).toBeInTheDocument()
    expect(screen.getByText(/不進行自動壞通道偵測或內插/)).toBeInTheDocument()

    // Non-EEG channels are not listed for manual exclusion.
    expect(screen.getByLabelText('排除通道 Fz')).toBeInTheDocument()
    expect(screen.queryByLabelText('排除通道 STI 014')).toBeNull()
    fireEvent.click(screen.getByLabelText('排除通道 Cz'))
    expect(screen.getByText(/已排除（不內插/)).toBeInTheDocument()

    // All filter presets are available, plus Average Reference.
    fireEvent.click(screen.getByRole('button', { name: '新增 High-pass' }))
    expect(screen.getByLabelText('步驟 1 Filter 模式')).toHaveValue('high_pass')
    fireEvent.click(screen.getByRole('button', { name: '新增 Low-pass' }))
    expect(screen.getByLabelText('步驟 2 Filter 模式')).toHaveValue('low_pass')
    fireEvent.click(screen.getByRole('button', { name: '新增 Notch' }))
    expect(screen.getByLabelText('步驟 3 Filter 模式')).toHaveValue('notch')
    fireEvent.click(screen.getByRole('button', { name: '新增 Band-pass' }))
    expect(screen.getByLabelText('步驟 4 Filter 模式')).toHaveValue('band_pass')
    fireEvent.click(screen.getByRole('button', { name: '新增 Average Reference' }))
    expect(screen.getByText(/Average Reference：僅使用未排除的 EEG 通道/)).toBeInTheDocument()

    // Invalid filter frequency shows live error and disables Preview/Run.
    const bpIndex = screen.getAllByLabelText(/Filter 模式/).findIndex((el) => (el as HTMLSelectElement).value === 'band_pass') + 1
    fireEvent.change(screen.getByLabelText(`步驟 ${bpIndex} High-pass (Hz)`), { target: { value: '50' } })
    fireEvent.change(screen.getByLabelText(`步驟 ${bpIndex} Low-pass (Hz)`), { target: { value: '40' } })
    expect(screen.getByText(/High-pass 必須小於 Low-pass/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Preview/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /執行正式分析/ })).toBeDisabled()
    expect(controller.api.eegAnalysis.preview).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText(`步驟 ${bpIndex} High-pass (Hz)`), { target: { value: '1' } })
    expect(screen.queryByText(/High-pass 必須小於 Low-pass/)).toBeNull()

    // Valid preview returns Python recipe hash and boundary-limited warning.
    vi.mocked(controller.api.eegAnalysis.preview).mockResolvedValue({
      ok: true,
      data: samplePreviewResult({
        boundary_limited: true,
        boundary_sides: ['start'],
        padding_before_samples: 0,
        recipe_sha256: RECIPE_SHA
      })
    })
    const previewButton = screen.getByRole('button', { name: /Preview/ })
    await waitFor(() => expect(previewButton).not.toBeDisabled())
    fireEvent.click(previewButton)
    await waitFor(() => expect(screen.getByText(/Preview（非正式結果）/)).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText(/邊界限制/)).toBeInTheDocument())
    expect(screen.getAllByText(RECIPE_SHA).length).toBeGreaterThan(0)
    const call = vi.mocked(controller.api.eegAnalysis.preview).mock.calls.at(-1)?.[0] as AnalysisPreviewRequest
    expect(call.sourcePath).toBe('/data/original.edf')
    expect(call.recipe.excluded_channels).toEqual(['Cz'])
    expect(call.recipe.steps.map((step) => step.op)).toEqual([
      'filter',
      'filter',
      'filter',
      'filter',
      'average_reference'
    ])
    // Preview is never formal job/history.
    expect(useEegAnalysisStore.getState().jobs).toHaveLength(0)
    expect(useEegAnalysisStore.getState().runs).toHaveLength(0)

    // Source switching clears old preview in UI.
    const other = originalMeta({ fileId: 'f-other', path: '/data/other.edf', name: 'other.edf', sha256: 'e'.repeat(64) })
    act(() => {
      useEegStore.setState({ files: [other], activeFileId: other.fileId })
    })
    await waitFor(() => expect(useEegAnalysisStore.getState().source?.path).toBe('/data/other.edf'))
    expect(useEegAnalysisStore.getState().preview.result).toBeNull()
    expect(screen.queryByText(/已套用邊界限制/)).toBeNull()
  })

  it('adds an interpolate_bads Recipe V2 step and runs B1/B2 foundation tools from the workbench', async () => {
    const { controller } = setup()
    await renderWorkbench()
    await waitFor(() => expect(useEegAnalysisStore.getState().source?.sha256).toBe(SOURCE_SHA))
    fireEvent.click(screen.getByRole('button', { name: '新增壞通道內插' }))
    fireEvent.change(screen.getByLabelText('步驟 1 壞通道內插通道'), { target: { value: 'Fz, Cz' } })
    fireEvent.change(screen.getByLabelText('步驟 1 內插方法'), { target: { value: 'nearest_mean' } })
    const built = buildRecipeFromDraft(
      useEegAnalysisStore.getState().source!,
      useEegAnalysisStore.getState().recipeDraft
    )
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(built.value.operator_catalog_version).toBe('eeg-analysis-foundation-2')
      expect(built.value.steps[0]).toMatchObject({
        op: 'interpolate_bads',
        op_version: '1',
        params: { channels: ['Fz', 'Cz'], method: 'nearest_mean' }
      })
    }

    const tools = screen.getByRole('region', { name: 'B1/B2 研究工具' })
    fireEvent.click(within(tools).getByRole('button', { name: '通道品質報告' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'quality',
        params: {}
      })
    )
    const result = await within(tools).findByLabelText('B1/B2 工具結果')
    expect(result).toHaveTextContent('b1b2-workbench-tools-1')
    expect(result).toHaveTextContent('自動品質檢查：bad 0／good 4')
    expect(result).toHaveTextContent('非臨床診斷')

    fireEvent.click(within(tools).getByRole('button', { name: 'ICA 元件檢視' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'ica',
        params: { maxSeconds: 30 }
      })
    )

    fireEvent.click(within(tools).getByRole('button', { name: 'Montage 電極座標' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'montage',
        params: { montage: 'standard_1005' }
      })
    )
    const montage = await within(tools).findByLabelText('Montage 電極座標摘要')
    expect(montage).toHaveTextContent('standard_1005')
    expect(montage).toHaveTextContent('可用 4 通道')
    expect(within(montage).getByRole('img', { name: '電極座標 2D 分布' })).toBeInTheDocument()

    fireEvent.click(within(tools).getByRole('button', { name: '通道品質報告' }))
    await waitFor(() => expect(within(tools).getByLabelText('通道品質與人工壞通道確認')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '新增 Channel Reference' }))
    fireEvent.change(screen.getByLabelText('步驟 2 參考通道'), { target: { value: 'Cz, Pz' } })
    const refBuilt = buildRecipeFromDraft(
      useEegAnalysisStore.getState().source!,
      useEegAnalysisStore.getState().recipeDraft
    )
    expect(refBuilt.ok).toBe(true)
    if (refBuilt.ok) {
      expect(refBuilt.value.steps.at(-1)).toMatchObject({
        op: 'reference',
        params: { type: 'channels', channels: ['Cz', 'Pz'] }
      })
    }
  })

  it('requires manual confirmation before quality suggestions become an interpolate_bads step', async () => {
    const { controller } = setup()
    await renderWorkbench()
    await waitFor(() => expect(useEegAnalysisStore.getState().source?.sha256).toBe(SOURCE_SHA))
    vi.mocked(controller.api.eegAnalysis.runFoundationTool).mockResolvedValueOnce({
      ok: true,
      data: {
        tool_version: 'b1b2-workbench-tools-1',
        operation: 'quality',
        research_only: true,
        disclaimer: 'B1/B2 工具僅供研究與分析流程檢視，非臨床診斷。',
        sfreq: 256,
        channel_count: 4,
        result: {
          summary: { bad_count: 2, good_count: 2 },
          bad_channels: [
            { name: 'Fz', reasons: ['high_variance'] },
            { name: 'Cz', reasons: ['line_noise'] }
          ]
        }
      }
    })
    const tools = screen.getByRole('region', { name: 'B1/B2 研究工具' })
    fireEvent.click(within(tools).getByRole('button', { name: '通道品質報告' }))
    const checkbox = await within(tools).findByLabelText('人工確認壞通道 Fz')
    expect(checkbox).not.toBeChecked()
    const addButton = within(tools).getByRole('button', { name: '以人工確認壞通道新增內插步驟' })
    expect(addButton).toBeDisabled()
    fireEvent.click(checkbox)
    expect(addButton).toBeEnabled()
    fireEvent.click(addButton)
    const state = useEegAnalysisStore.getState()
    expect(state.recipeDraft.steps.at(-1)).toMatchObject({
      op: 'interpolate_bads',
      badChannels: 'Fz',
      interpolationMethod: 'regression'
    })
    const built = buildRecipeFromDraft(state.source!, state.recipeDraft)
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(built.value.operator_catalog_version).toBe('eeg-analysis-foundation-2')
      expect(built.value.steps.at(-1)).toMatchObject({
        op: 'interpolate_bads',
        params: { channels: ['Fz'], method: 'regression' }
      })
    }
  })

  it('shows runtime unavailable error and guidance with disabled analysis controls', async () => {
    setup({
      runtime: sampleRuntime({
        available: false,
        state: 'unavailable',
        code: 'RUNTIME_PACKAGES_MISSING',
        message: 'Python 環境缺少必要套件：mne、scipy',
        guidance: '請安裝 MNE 與 SciPy 後重試（pip install mne scipy）'
      })
    })
    await renderWorkbench()
    expect(screen.getByText(/分析執行環境不可用/)).toBeInTheDocument()
    expect(screen.getByText(/缺少必要套件：mne、scipy/)).toBeInTheDocument()
    expect(screen.getByText(/pip install mne scipy/)).toBeInTheDocument()
    expect(screen.getByText(/既有離線 EEG 波形與 PSD 仍可使用/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '新增 Band-pass' }))
    expect(screen.getByRole('button', { name: /Preview/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /執行正式分析/ })).toBeDisabled()
  })
})

describe('EegAnalysisWorkbench job progress, cancel, publishing, retry, history and manifest', () => {
  it('tracks queued/running/progress/cancelling/publishing/completed and disables publish cancel', async () => {
    const { controller } = setup()
    const realRunDetail = sampleRunDetail()
    vi.mocked(controller.api.eegAnalysis.listRuns).mockResolvedValue({
      ok: true,
      data: [sampleRunSummary()]
    })
    vi.mocked(controller.api.eegAnalysis.getRun).mockResolvedValue({ ok: true, data: realRunDetail })
    const queued = sampleJob({ status: 'queued', progress: { phase: 'queued', percent: 0 } })
    vi.mocked(controller.api.eegAnalysis.startJob).mockResolvedValue({ ok: true, data: queued })
    await renderWorkbench()
    await addBandPassAndAverage()
    await waitFor(() => expect(screen.getByRole('button', { name: /執行正式分析/ })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: /執行正式分析/ }))
    await waitFor(() => expect(useEegAnalysisStore.getState().jobs).toHaveLength(1))
    expect(screen.getByText(/排隊中（queued）/)).toBeInTheDocument()

    act(() => {
      controller.emitJobEvent({
        type: 'job',
        job: sampleJob({
          status: 'running',
          startedAt: '2026-12-21T00:00:00.000Z',
          progress: { phase: 'filter', percent: 40 }
        })
      })
    })
    await waitFor(() => expect(screen.getByText(/執行中（running）/)).toBeInTheDocument())
    expect(screen.getByText(/40%/)).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveValue(40)
    const cancelButton = screen.getByRole('button', { name: '取消' })
    expect(cancelButton).not.toBeDisabled()

    vi.mocked(controller.api.eegAnalysis.cancelJob).mockResolvedValue({
      ok: true,
      data: {
        accepted: true,
        job: sampleJob({
          status: 'cancelling',
          progress: { phase: 'cancelling', percent: 40 }
        })
      }
    })
    fireEvent.click(cancelButton)
    await waitFor(() => expect(screen.getByText(/取消中（cancelling）/)).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '取消中…' })).toBeDisabled()

    act(() => {
      controller.emitJobEvent({
        type: 'job',
        job: sampleJob({
          status: 'publishing',
          progress: { phase: 'publishing', percent: 100 }
        })
      })
    })
    await waitFor(() => expect(screen.getByText(/發布中…（publishing）/)).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()

    act(() => {
      controller.emitJobEvent({
        type: 'job',
        job: sampleJob({
          status: 'completed',
          progress: { phase: 'completed', percent: 100 },
          finishedAt: '2026-12-21T00:00:02.000Z',
          durationMs: 2000,
          manifest: sampleManifest(),
          manifestSha256: 'f'.repeat(64),
          artifacts: sampleManifest().artifacts,
          publishedRunId: 'run-1'
        })
      })
    })
    await waitFor(() => expect(screen.getByText(/已完成（completed）/)).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull()
    await waitFor(() => expect(screen.getByText(/run-1/)).toBeInTheDocument())
    expect(controller.api.eegAnalysis.listRuns).toHaveBeenCalled()

    // History manifest summary
    fireEvent.click(screen.getByRole('button', { name: '檢視 Manifest' }))
    await waitFor(() => expect(screen.getByText('Run Manifest 摘要')).toBeInTheDocument())
    const summary = screen.getByLabelText('Run Manifest 摘要')
    expect(within(summary).getByText(RECIPE_SHA)).toBeInTheDocument()
    expect(within(summary).getByText(SOURCE_SHA)).toBeInTheDocument()
    expect(within(summary).getByText(/MNE 1.13.2/)).toBeInTheDocument()
    expect(within(summary).getByText(/Fz、Pz/)).toBeInTheDocument()
    expect(within(summary).getAllByText(/Cz/).length).toBeGreaterThan(0)
    expect(within(summary).getByText(/數量 3/)).toBeInTheDocument()
    expect(within(summary).getByText(new RegExp(DERIVED_SHA))).toBeInTheDocument()
  })

  it('shows failed/timeout errors with retry creating a new job id and history only loads verified runs', async () => {
    const { controller } = setup()
    const invalidRun = sampleRunSummary({
      runId: 'broken-run',
      jobId: 'job-broken',
      valid: false,
      loadable: false,
      manifest: undefined,
      errorCode: 'ARTIFACT_INVALID',
      errorMessage: 'artifact SHA-256 與 manifest 不符'
    })
    vi.mocked(controller.api.eegAnalysis.listRuns).mockResolvedValue({
      ok: true,
      data: [invalidRun, sampleRunSummary()]
    })
    const retried = sampleJob({ jobId: 'job-new-2', runId: 'run-new-2', status: 'queued', retryOf: 'job-failed' })
    vi.mocked(controller.api.eegAnalysis.retryJob).mockResolvedValue({ ok: true, data: retried })
    await renderWorkbench()
    await waitFor(() => expect(screen.getByText(/broken-run/)).toBeInTheDocument())
    expect(screen.getByText(/artifact SHA-256 與 manifest 不符/)).toBeInTheDocument()
    const invalidRow = screen.getByText(/broken-run/).closest('li') as HTMLElement
    expect(within(invalidRow).queryByRole('button', { name: '載入衍生結果' })).toBeNull()
    expect(screen.getAllByRole('button', { name: '載入衍生結果' })).toHaveLength(1)

    act(() => {
      controller.emitJobEvent({
        type: 'job',
        job: sampleJob({
          jobId: 'job-failed',
          runId: 'run-failed',
          status: 'failed',
          error: { code: 'TIMEOUT', message: '分析工作逾時（timeout）' },
          finishedAt: '2026-12-21T00:00:03.000Z',
          durationMs: 3000
        })
      })
    })
    await waitFor(() => expect(screen.getByText(/TIMEOUT/)).toBeInTheDocument())
    expect(screen.getByText(/分析工作逾時/)).toBeInTheDocument()
    const failedRow = document.querySelector('[data-job-id="job-failed"]') as HTMLElement
    fireEvent.click(within(failedRow).getByRole('button', { name: '重試' }))
    await waitFor(() => expect(screen.getByText('job-new-2')).toBeInTheDocument())
    expect(controller.api.eegAnalysis.retryJob).toHaveBeenCalledWith('job-failed')
    expect(within(document.querySelector('[data-job-id="job-new-2"]') as HTMLElement).getByText(/排隊中（queued）/)).toBeInTheDocument()
  })
})

describe('EegAnalysisWorkbench result load, compare, export and failure states', () => {
  it('loads verified derived FIF into file list preserving original, compares original/derived and exports', async () => {
    const { controller } = setup()
    vi.mocked(controller.api.eegAnalysis.listRuns).mockResolvedValue({ ok: true, data: [sampleRunSummary()] })
    vi.mocked(controller.api.eegAnalysis.getRun).mockResolvedValue({ ok: true, data: sampleRunDetail() })
    vi.mocked(controller.api.eegAnalysis.loadResult).mockResolvedValue({
      ok: true,
      data: {
        runId: 'run-1',
        artifactRole: 'derived_fif',
        path: '/data/runs/run-1/derived.fif',
        meta: derivedMeta()
      }
    })
    vi.mocked(controller.api.eeg.signal).mockImplementation(async (request) =>
      ({ ok: true as const, data: sampleEegSignal(request, 12) })
    )
    vi.mocked(controller.api.eegAnalysis.exportResult).mockImplementation(async (_runId, kind) => ({
      ok: true,
      data: {
        runId: 'run-1',
        kind,
        path: kind === 'fif' ? '/exports/run-1.fif' : '/exports/run-1.json',
        canceled: false
      }
    }))
    await renderWorkbench()
    await waitFor(() => expect(screen.getByRole('button', { name: '載入衍生結果' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '載入衍生結果' }))
    await waitFor(() => expect(useEegAnalysisStore.getState().resultLoad.loaded).not.toBeNull())
    expect(screen.getByText(/已載入衍生結果/)).toBeInTheDocument()
    const files = useEegStore.getState().files
    expect(files.map((file) => file.path)).toContain('/data/original.edf')
    expect(files.map((file) => file.path)).toContain('/data/runs/run-1/derived.fif')
    expect(useEegStore.getState().activeFileId).toBe('f-derived')
    // Original remains switchable in the EEG file list.
    act(() => {
      useEegStore.getState().selectFile('f-orig')
    })
    expect(useEegStore.getState().activeFileId).toBe('f-orig')
    expect(useEegStore.getState().files).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: '前後比較' }))
    await waitFor(() => expect(screen.getByRole('region', { name: '前後波形比較' })).toBeInTheDocument())
    await waitFor(() =>
      expect(useEegAnalysisStore.getState().compare.originalSignal).not.toBeNull()
    )
    const compareRegion = screen.getByRole('region', { name: '前後波形比較' })
    expect(within(compareRegion).getByText('原始')).toBeInTheDocument()
    expect(within(compareRegion).getByText('衍生')).toBeInTheDocument()
    expect(within(compareRegion).getByText(/相同時間窗/)).toBeInTheDocument()
    const signalCalls = vi.mocked(controller.api.eeg.signal).mock.calls.map(([req]) => req)
    expect(signalCalls.length).toBeGreaterThanOrEqual(2)
    const lastTwo = signalCalls.slice(-2)
    expect(lastTwo[0].t0).toBe(lastTwo[1].t0)
    expect(lastTwo[0].t1).toBe(lastTwo[1].t1)
    expect(lastTwo[0].widthPx).toBe(lastTwo[1].widthPx)
    fireEvent.click(within(compareRegion).getByRole('button', { name: '關閉比較' }))
    expect(useEegAnalysisStore.getState().compare.active).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: '匯出 FIF' }))
    await waitFor(() => expect(screen.getByText(/已匯出（衍生 FIF）：\/exports\/run-1.fif/)).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '匯出 Manifest' }))
    await waitFor(() => expect(screen.getByText(/已匯出（Manifest）：\/exports\/run-1.json/)).toBeInTheDocument())
    expect(controller.api.eegAnalysis.exportResult).toHaveBeenCalledWith('run-1', 'fif')
    expect(controller.api.eegAnalysis.exportResult).toHaveBeenCalledWith('run-1', 'manifest')
  })

  it('shows failure reason for corrupt/unverified run and does not load derived FIF', async () => {
    const { controller } = setup()
    const broken = sampleRunSummary({
      runId: 'broken-run',
      jobId: 'job-broken',
      valid: false,
      loadable: false,
      manifest: undefined,
      errorCode: 'MANIFEST_INVALID',
      errorMessage: 'manifest 驗證失敗：缺少必要欄位'
    })
    vi.mocked(controller.api.eegAnalysis.listRuns).mockResolvedValue({ ok: true, data: [broken] })
    vi.mocked(controller.api.eegAnalysis.getRun).mockResolvedValue({
      ok: true,
      data: {
        run: broken,
        manifest: null,
        artifacts: [],
        loadable: false,
        errorCode: 'MANIFEST_INVALID',
        errorMessage: 'manifest 驗證失敗：缺少必要欄位'
      }
    })
    vi.mocked(controller.api.eegAnalysis.loadResult).mockResolvedValue({
      ok: false,
      error: { code: 'RUN_NOT_LOADABLE', message: 'Run 未通過驗證，無法載入' }
    })
    await renderWorkbench()
    await waitFor(() => expect(screen.getByText(/manifest 驗證失敗：缺少必要欄位/)).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: '載入衍生結果' })).toBeNull()
    // Direct store call still surfaces error and does not add files.
    await useEegAnalysisStore.getState().loadRunResult('broken-run')
    expect(useEegAnalysisStore.getState().resultLoad.error).toContain('無法載入')
    expect(useEegStore.getState().files).toHaveLength(1)
  })

  it('shows load failure and export failure errors readably', async () => {
    const { controller } = setup()
    vi.mocked(controller.api.eegAnalysis.listRuns).mockResolvedValue({ ok: true, data: [sampleRunSummary()] })
    vi.mocked(controller.api.eegAnalysis.getRun).mockResolvedValue({ ok: true, data: sampleRunDetail() })
    vi.mocked(controller.api.eegAnalysis.loadResult).mockResolvedValue({
      ok: false,
      error: { code: 'ARTIFACT_INVALID', message: '衍生 FIF 損毀' }
    })
    vi.mocked(controller.api.eegAnalysis.exportResult).mockResolvedValue({
      ok: false,
      error: { code: 'EXPORT_FAILED', message: '不可覆寫來源或已發布 Run' }
    })
    await renderWorkbench()
    await waitFor(() => expect(screen.getByRole('button', { name: '載入衍生結果' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '載入衍生結果' }))
    await waitFor(() => expect(screen.getByText(/載入衍生結果失敗：衍生 FIF 損毀/)).toBeInTheDocument())
    expect(useEegStore.getState().files).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '匯出 FIF' }))
    await waitFor(() => expect(screen.getByText(/匯出失敗：不可覆寫來源或已發布 Run/)).toBeInTheDocument())
  })
})

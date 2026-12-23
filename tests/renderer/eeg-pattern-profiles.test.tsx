// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, within, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  EegPatternProfileId,
  EegPatternSearchRequest,
  EegPatternSearchResult,
  Result
} from '../../src/shared/types'
import { EegViewer } from '../../src/renderer/src/modules/EegViewer'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  mockFns,
  removeMia,
  sampleEegFingerprint,
  sampleEegMeta,
  sampleEegSignal,
  samplePatternCandidate,
  samplePatternGroup,
  samplePatternResult,
  samplePsd,
  uninstallCanvasMock,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

const ok = <T,>(data: T): Promise<Result<T>> => Promise.resolve({ ok: true, data })

let controller: MockMiaController
let fns: Record<string, unknown>

function install(): void {
  controller = createMockMia()
  fns = mockFns(controller.api)
  fns.eegSignal = async (request: Parameters<typeof sampleEegSignal>[0]) =>
    ok(sampleEegSignal(request))
  fns.eegPsd = async (fileId: string, channel: string) => ok(samplePsd(fileId, channel))
  installMia(controller.api)
}

function hashFor(
  profile: EegPatternProfileId,
  sensitivity: number,
  engine: EegPatternSearchRequest['engine'] = 'heuristic'
): string {
  if (engine === 'pytorch') return 'f'.repeat(64)
  if (profile === 'high_sensitivity' && sensitivity === 1.25) return 'e'.repeat(64)
  if (profile === 'high_sensitivity') return 'b'.repeat(64)
  if (profile === 'high_specificity') return 'd'.repeat(64)
  if (profile === 'balanced' && sensitivity === 1.25) return 'c'.repeat(64)
  return 'a'.repeat(64)
}

function resultFor(
  request: EegPatternSearchRequest,
  fingerprint: NonNullable<ReturnType<typeof sampleEegMeta>['dataFingerprint']>
): EegPatternSearchResult {
  const profile = request.profile ?? 'balanced'
  const sensitivity = request.sensitivity ?? 1.0
  const engine = request.engine ?? 'heuristic'
  const results = [
    samplePatternGroup('spike_sharp', [
      samplePatternCandidate('spike_sharp', {
        id: 'spike_sharp-1',
        onsetSec: 1.25,
        durationSec: 0.4,
        peakChannel: 'Fz'
      }),
      samplePatternCandidate('spike_sharp', {
        id: 'spike_sharp-2',
        onsetSec: 2.5,
        durationSec: 0.3,
        peakChannel: 'Cz'
      })
    ]),
    samplePatternGroup('focal_delta', []),
    samplePatternGroup('generalized_slow', []),
    samplePatternGroup('low_voltage_flat', []),
    samplePatternGroup('spike_wave_3hz', []),
    samplePatternGroup('burst_suppression', [])
  ]
  return samplePatternResult({
    searchId: request.searchId,
    fileId: request.fileId,
    dataFingerprint: fingerprint,
    engine,
    modelMetadata: {
      engine,
      engineVersion: engine === 'pytorch' ? 'pattern-ranker-1.0.0' : 'heuristic-baseline-1.0.0',
      modelId: engine === 'pytorch' ? 'eeg-pattern-ranker' : null,
      modelVersion: engine === 'pytorch' ? '0.1.0' : null,
      weightsVersion: engine === 'pytorch' ? 'seeded-20261222' : null,
      weightSource: engine === 'pytorch' ? 'deterministic-seed:20261222' : null,
      featureSchemaVersion: engine === 'pytorch' ? 'pattern-ranker-features-1' : null,
      torchVersion: engine === 'pytorch' ? '2.16.0' : null,
      device: engine === 'pytorch' ? 'cpu' : null,
      fallbackToHeuristic: false,
      fallbackReason: null
    },
    parameters: {
      topN: request.topN ?? 50,
      profile,
      sensitivity,
      engine,
      thresholdScale: profile === 'high_specificity' ? 1.25 : profile === 'high_sensitivity' ? 0.8 : 1 / sensitivity
    },
    parametersHash: hashFor(profile, sensitivity, engine),
    results
  })
}

function buttonFor(scope: HTMLElement, kind: string): HTMLButtonElement {
  const button = scope.querySelector<HTMLButtonElement>(`.eeg-pattern-button[data-kind="${kind}"]`)
  if (!button) throw new Error(`pattern button not found: ${kind}`)
  return button
}

beforeEach(() => {
  resetAllStores()
  installCanvasMock()
  install()
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
  resetAllStores()
})

describe('EEG pattern sensitivity profile settings', () => {
  it('sends profile and sensitivity in requests, changes parameter hash/cache key, and reuses matching cached results', async () => {
    const meta = sampleEegMeta({
      fileId: 'f1',
      path: '/data/a.edf',
      name: 'a.edf',
      durationSec: 10,
      dataFingerprint: sampleEegFingerprint()
    })
    const requests: EegPatternSearchRequest[] = []
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) => {
      requests.push(request)
      return ok(resultFor(request, meta.dataFingerprint!))
    }
    useEegStore.getState().registerFile(meta, true)

    const { container } = render(<EegViewer meta={meta} />)
    const viewer = within(container).getByRole('region', { name: 'EEG 波形檢視器' })
    const bar = within(viewer).getByTestId('eeg-pattern-search-bar')
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-loaded-status')).toHaveTextContent('已載入')
    )

    const profileSelect = within(bar).getByLabelText('參數 profile') as HTMLSelectElement
    const sensitivityRange = within(bar).getByLabelText('搜尋敏感度') as HTMLInputElement
    expect(profileSelect).toHaveValue('balanced')
    expect(sensitivityRange).toHaveValue('1')
    expect(within(bar).getByLabelText('目前搜尋敏感度')).toHaveTextContent('1.00×')

    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      fileId: 'f1',
      profile: 'balanced',
      sensitivity: 1,
      topN: 50
    })
    expect(useEegStore.getState().activeSearch).toMatchObject({
      profile: 'balanced',
      sensitivity: 1,
      parametersHash: 'a'.repeat(64),
      status: 'completed'
    })
    expect(within(bar).getByTestId('eeg-pattern-results')).toHaveAttribute(
      'data-parameters-hash',
      'a'.repeat(64)
    )
    expect(within(viewer).getByTestId('eeg-pattern-arrow-rail')).toBeInTheDocument()

    // Switching profile cancels/drops the stale active result but preserves the old cache entry.
    fireEvent.change(profileSelect, { target: { value: 'high_sensitivity' } })
    await waitFor(() => expect(useEegStore.getState().patternProfile).toBe('high_sensitivity'))
    expect(useEegStore.getState().activeSearch).toBeNull()
    expect(useEegStore.getState().selectedPattern).toBeNull()
    expect(Object.keys(useEegStore.getState().completedByKey)).toHaveLength(1)
    expect(within(bar).queryByTestId('eeg-pattern-results')).not.toBeInTheDocument()
    expect(within(viewer).queryByTestId('eeg-pattern-arrow-rail')).not.toBeInTheDocument()
    expect(buttonFor(bar, 'spike_sharp').querySelector('.eeg-pattern-count')?.textContent).toBe('—')
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)

    // New profile misses the old cache and rebuilds through the backend with traceable parameters.
    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(within(bar).getByTestId('eeg-pattern-results')).toHaveAttribute(
      'data-profile',
      'high_sensitivity'
    ))
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({ profile: 'high_sensitivity', sensitivity: 1 })
    expect(useEegStore.getState().activeSearch).toMatchObject({
      profile: 'high_sensitivity',
      sensitivity: 1,
      parametersHash: 'b'.repeat(64)
    })
    expect(Object.keys(useEegStore.getState().completedByKey)).toHaveLength(2)

    fireEvent.change(sensitivityRange, { target: { value: '1.25' } })
    await waitFor(() => expect(useEegStore.getState().patternSensitivity).toBe(1.25))
    expect(within(bar).getByLabelText('目前搜尋敏感度')).toHaveTextContent('1.25×')
    expect(useEegStore.getState().activeSearch).toBeNull()
    expect(within(bar).queryByTestId('eeg-pattern-results')).not.toBeInTheDocument()

    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(within(bar).getByTestId('eeg-pattern-results')).toHaveAttribute(
      'data-sensitivity',
      '1.25'
    ))
    expect(requests).toHaveLength(3)
    expect(requests[2]).toMatchObject({
      profile: 'high_sensitivity',
      sensitivity: 1.25
    })
    expect(useEegStore.getState().activeSearch).toMatchObject({
      profile: 'high_sensitivity',
      sensitivity: 1.25,
      parametersHash: 'e'.repeat(64)
    })
    expect(Object.keys(useEegStore.getState().completedByKey)).toHaveLength(3)
    expect(within(bar).getByTestId('eeg-pattern-results')).toHaveAttribute(
      'data-parameters-hash',
      'e'.repeat(64)
    )

    // Switching back to balanced/1.0 surfaces and reuses the original hash-keyed cache
    // without another backend detect.
    fireEvent.change(profileSelect, { target: { value: 'balanced' } })
    fireEvent.change(sensitivityRange, { target: { value: '1' } })
    await waitFor(() => expect(useEegStore.getState().patternProfile).toBe('balanced'))
    expect(useEegStore.getState().patternSensitivity).toBe(1)
    expect(useEegStore.getState().selectedPattern).toBeNull()
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(3)
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-results')).toHaveAttribute(
        'data-parameters-hash',
        'a'.repeat(64)
      )
    )
    expect(buttonFor(bar, 'spike_sharp').querySelector('.eeg-pattern-count')?.textContent).toBe('2')

    await act(async () => {
      await useEegStore.getState().searchPatterns('spike_sharp')
    })
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(3)
    expect(requests).toHaveLength(3)
    const state = useEegStore.getState()
    expect(state.activeSearch).toMatchObject({
      profile: 'balanced',
      sensitivity: 1,
      parametersHash: 'a'.repeat(64),
      status: 'completed'
    })
    const results = within(bar).getByTestId('eeg-pattern-results')
    expect(results).toHaveAttribute('data-profile', 'balanced')
    expect(results).toHaveAttribute('data-sensitivity', '1')
    expect(results).toHaveAttribute('data-parameters-hash', 'a'.repeat(64))
    expect(state.selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'spike_sharp-1'
    })
    expect(within(viewer).getByTestId('eeg-pattern-arrow-rail')).toBeInTheDocument()
  })

  it('switches between heuristic baseline and PyTorch ranker with model metadata and separate cache', async () => {
    const meta = sampleEegMeta({
      fileId: 'f1',
      path: '/data/a.edf',
      name: 'a.edf',
      durationSec: 10,
      dataFingerprint: sampleEegFingerprint()
    })
    const requests: EegPatternSearchRequest[] = []
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) => {
      requests.push(request)
      return ok(resultFor(request, meta.dataFingerprint!))
    }
    useEegStore.getState().registerFile(meta, true)
    const { container } = render(<EegViewer meta={meta} />)
    const viewer = within(container).getByRole('region', { name: 'EEG 波形檢視器' })
    const bar = within(viewer).getByTestId('eeg-pattern-search-bar')
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-loaded-status')).toHaveTextContent('已載入')
    )
    const engineSelect = within(bar).getByLabelText('候選引擎') as HTMLSelectElement
    expect(engineSelect).toHaveValue('heuristic')

    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(within(bar).getByTestId('eeg-pattern-results')).toBeInTheDocument())
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ engine: 'heuristic' })
    expect(useEegStore.getState().activeSearch).toMatchObject({ engine: 'heuristic' })
    let results = within(bar).getByTestId('eeg-pattern-results')
    expect(results).toHaveAttribute('data-engine', 'heuristic')
    expect(within(results).getByTestId('eeg-pattern-engine-meta')).toHaveTextContent(
      'Heuristic baseline'
    )
    expect(within(results).getByTestId('eeg-pattern-engine-meta')).toHaveTextContent(
      'heuristic-baseline-1.0.0'
    )

    fireEvent.change(engineSelect, { target: { value: 'pytorch' } })
    await waitFor(() => expect(useEegStore.getState().patternEngine).toBe('pytorch'))
    expect(useEegStore.getState().activeSearch).toBeNull()
    expect(useEegStore.getState().selectedPattern).toBeNull()
    expect(Object.keys(useEegStore.getState().completedByKey)).toHaveLength(1)
    expect(within(bar).queryByTestId('eeg-pattern-results')).not.toBeInTheDocument()

    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-results')).toHaveAttribute(
        'data-engine',
        'pytorch'
      )
    )
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({ engine: 'pytorch' })
    expect(useEegStore.getState().activeSearch).toMatchObject({
      engine: 'pytorch',
      parametersHash: 'f'.repeat(64)
    })
    results = within(bar).getByTestId('eeg-pattern-results')
    expect(within(results).getByTestId('eeg-pattern-engine-meta')).toHaveTextContent(
      'PyTorch ranker'
    )
    expect(within(results).getByTestId('eeg-pattern-engine-meta')).toHaveTextContent(
      'eeg-pattern-ranker v0.1.0'
    )
    expect(results).toHaveAttribute('data-parameters-hash', 'f'.repeat(64))
    expect(Object.keys(useEegStore.getState().completedByKey)).toHaveLength(2)

    // Switching back to heuristic surfaces the cached baseline without another backend call.
    fireEvent.change(engineSelect, { target: { value: 'heuristic' } })
    await waitFor(() => expect(useEegStore.getState().patternEngine).toBe('heuristic'))
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-results')).toHaveAttribute(
        'data-engine',
        'heuristic'
      )
    )
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(2)
    expect(requests).toHaveLength(2)
    expect(within(bar).getByTestId('eeg-pattern-engine-meta')).toHaveTextContent(
      'Heuristic baseline'
    )
  })
})

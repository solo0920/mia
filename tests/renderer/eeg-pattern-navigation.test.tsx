// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EegPatternGroup, EegPatternKind, EegPatternSearchRequest, Result } from '../../src/shared/types'
import { clickNav, renderHydratedApp } from './helpers/app'
import {
  EEG_BOTTOM_PADDING,
  EEG_TOP_PADDING,
  computeEegPlotMetrics,
  eegTimeToX
} from '../../src/renderer/src/lib/eeg-draw'
import { EegViewer } from '../../src/renderer/src/modules/EegViewer'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import { useEegWorkbenchStore } from '../../src/renderer/src/store/eeg-workbench-store'
import {
  createMockMia,
  defaultAppInfo,
  defaultSnapshot,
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
  setWindowWidth,
  uninstallCanvasMock,
  type MockCanvasContext,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

const ok = <T,>(data: T): Promise<Result<T>> => Promise.resolve({ ok: true, data })

let controller: MockMiaController
let fns: Record<string, unknown>
let canvasMock: MockCanvasContext

function install(): void {
  const snapshot = defaultSnapshot()
  controller = createMockMia({ snapshot })
  fns = mockFns(controller.api)
  fns.eegSignal = async (request: Parameters<typeof sampleEegSignal>[0]) =>
    ok(sampleEegSignal(request))
  fns.eegPsd = async (fileId: string, channel: string) => ok(samplePsd(fileId, channel))
  installMia(controller.api)
  useAppStore.getState().hydrate(snapshot, defaultAppInfo())
}

function metaFor(fileId = 'f1', path = '/data/a.edf'): ReturnType<typeof sampleEegMeta> {
  return sampleEegMeta({
    fileId,
    path,
    name: path.split('/').pop() ?? path,
    durationSec: 10,
    dataFingerprint: sampleEegFingerprint()
  })
}

function buttonFor(scope: HTMLElement, kind: EegPatternKind): HTMLButtonElement {
  const button = scope.querySelector<HTMLButtonElement>(`.eeg-pattern-button[data-kind="${kind}"]`)
  if (!button) throw new Error(`pattern button not found: ${kind}`)
  return button
}

function makeResult(
  request: EegPatternSearchRequest,
  fingerprint: NonNullable<ReturnType<typeof metaFor>['dataFingerprint']>,
  candidates: ReturnType<typeof samplePatternCandidate>[],
  totalCount = candidates.length,
  truncated = false
): ReturnType<typeof samplePatternResult> {
  const spikeGroup: EegPatternGroup = {
    ...samplePatternGroup('spike_sharp', candidates),
    totalCount,
    returnedCount: candidates.length,
    truncated
  }
  const results = [
    spikeGroup,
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
    results
  })
}

function callsSinceLastClear(): MockCanvasContext['calls'] {
  const calls = canvasMock.calls
  let start = 0
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    if (calls[index]?.method === 'clearRect') {
      start = index
      break
    }
  }
  return calls.slice(start)
}

function hasSelectedLocator(x: number, height: number): boolean {
  const calls = callsSinceLastClear()
  return (
    calls.some(
      (call) =>
        call.method === 'moveTo' &&
        typeof call.args[0] === 'number' &&
        Math.abs(call.args[0] - x) < 0.05 &&
        call.args[1] === EEG_TOP_PADDING
    ) &&
    calls.some(
      (call) =>
        call.method === 'lineTo' &&
        typeof call.args[0] === 'number' &&
        Math.abs(call.args[0] - x) < 0.05 &&
        call.args[1] === height - EEG_BOTTOM_PADDING
    )
  )
}

function arrowFor(rail: HTMLElement, candidateId: string): HTMLButtonElement {
  const arrow = rail.querySelector<HTMLButtonElement>(
    `.eeg-pattern-arrow[data-candidate-id="${candidateId}"]`
  )
  if (!arrow) throw new Error(`arrow not found: ${candidateId}`)
  return arrow
}

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  canvasMock = installCanvasMock()
  install()
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
  resetAllStores()
})

describe('EEG pattern search navigation interactions', () => {
  it('selects the first candidate on first search, cycles Top-N on repeated clicks, and syncs prev/next, list and arrows', async () => {
    const meta = metaFor()
    const fingerprint = meta.dataFingerprint!
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(
        makeResult(
          request,
          fingerprint,
          [
            samplePatternCandidate('spike_sharp', {
              id: 'spike_sharp-1',
              onsetSec: 1,
              durationSec: 0.4,
              channels: ['Cz', 'Pz'],
              peakChannel: 'Cz',
              peakTimeSec: 1.1,
              score: 0.82
            }),
            samplePatternCandidate('spike_sharp', {
              id: 'spike_sharp-2',
              onsetSec: 2,
              durationSec: 0.35,
              channels: ['Pz'],
              peakChannel: 'Pz',
              peakTimeSec: 2.1,
              score: 0.71
            })
          ],
          143,
          true
        )
      )
    useEegStore.getState().registerFile(meta, true)
    useEegStore.getState().toggleChannel('Cz')
    useEegStore.getState().toggleChannel('Pz')
    const amplitudeBefore = useEegStore.getState().amplitudeUv

    const { container } = render(<EegViewer meta={meta} />)
    const viewer = within(container).getByRole('region', { name: 'EEG 波形檢視器' })
    const bar = within(viewer).getByTestId('eeg-pattern-search-bar')
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-loaded-status')).toHaveTextContent('已載入')
    )

    const clickSpike = (): void => {
      fireEvent.click(buttonFor(bar, 'spike_sharp'))
    }

    clickSpike()
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'spike_sharp-1'
    })
    // Hidden peak channel is shown and selected; event is visible in the current window.
    expect(useEegStore.getState().visibleChannels).toMatchObject({ Fz: true, Cz: true, Pz: false })
    expect(useEegStore.getState().selectedChannel).toBe('Cz')
    await waitFor(() => expect(controller.api.eeg.psd).toHaveBeenLastCalledWith('f1', 'Cz'))

    let results = within(bar).getByTestId('eeg-pattern-results')
    expect(within(results).getByTestId('eeg-pattern-results-title')).toHaveTextContent(
      '棘波／尖波 · 1/2'
    )
    expect(within(results).getByTestId('eeg-pattern-truncated')).toHaveTextContent(
      '顯示前 2／共 143 筆'
    )
    let rail = within(viewer).getByTestId('eeg-pattern-arrow-rail')
    expect(rail.querySelectorAll('.eeg-pattern-arrow')).toHaveLength(2)
    expect(arrowFor(rail, 'spike_sharp-1')).toHaveAttribute('aria-pressed', 'true')
    expect(arrowFor(rail, 'spike_sharp-2')).toHaveAttribute('aria-pressed', 'false')
    let rows = within(within(results).getByRole('list', { name: '候選清單' })).getAllByRole(
      'button'
    )
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveAttribute('aria-pressed', 'true')

    // Subsequent clicks on the same pattern cycle only within returned Top-N candidates.
    clickSpike()
    await waitFor(() =>
      expect(useEegStore.getState().selectedPattern).toEqual({
        kind: 'spike_sharp',
        candidateId: 'spike_sharp-2'
      })
    )
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)
    expect(useEegStore.getState().visibleChannels).toMatchObject({ Cz: true, Pz: true })
    expect(useEegStore.getState().selectedChannel).toBe('Pz')
    await waitFor(() => expect(controller.api.eeg.psd).toHaveBeenLastCalledWith('f1', 'Pz'))
    results = within(bar).getByTestId('eeg-pattern-results')
    expect(within(results).getByTestId('eeg-pattern-results-title')).toHaveTextContent(
      '棘波／尖波 · 2/2'
    )
    expect(within(results).getByTestId('eeg-pattern-truncated')).toHaveTextContent(
      '顯示前 2／共 143 筆'
    )
    rail = within(viewer).getByTestId('eeg-pattern-arrow-rail')
    expect(arrowFor(rail, 'spike_sharp-1')).toHaveAttribute('aria-pressed', 'false')
    expect(arrowFor(rail, 'spike_sharp-2')).toHaveAttribute('aria-pressed', 'true')
    rows = within(within(results).getByRole('list', { name: '候選清單' })).getAllByRole('button')
    expect(rows[1]).toHaveAttribute('aria-pressed', 'true')

    clickSpike()
    await waitFor(() =>
      expect(useEegStore.getState().selectedPattern).toEqual({
        kind: 'spike_sharp',
        candidateId: 'spike_sharp-1'
      })
    )
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)
    expect(within(within(bar).getByTestId('eeg-pattern-results')).getByTestId('eeg-pattern-results-title')).toHaveTextContent(
      '棘波／尖波 · 1/2'
    )

    // Previous/next buttons cycle and stay synchronized with the list and arrow rail.
    results = within(bar).getByTestId('eeg-pattern-results')
    fireEvent.click(within(results).getByRole('button', { name: '下一個' }))
    await waitFor(() =>
      expect(useEegStore.getState().selectedPattern?.candidateId).toBe('spike_sharp-2')
    )
    rail = within(viewer).getByTestId('eeg-pattern-arrow-rail')
    expect(arrowFor(rail, 'spike_sharp-2')).toHaveAttribute('aria-pressed', 'true')
    expect(useEegStore.getState().selectedChannel).toBe('Pz')
    fireEvent.click(within(results).getByRole('button', { name: '上一個' }))
    await waitFor(() =>
      expect(useEegStore.getState().selectedPattern?.candidateId).toBe('spike_sharp-1')
    )
    expect(useEegStore.getState().selectedChannel).toBe('Cz')

    // Clicking an arrow selects its candidate; clicking a list row syncs back to arrows.
    fireEvent.click(arrowFor(rail, 'spike_sharp-2'))
    await waitFor(() =>
      expect(useEegStore.getState().selectedPattern?.candidateId).toBe('spike_sharp-2')
    )
    results = within(bar).getByTestId('eeg-pattern-results')
    expect(within(results).getByTestId('eeg-pattern-results-title')).toHaveTextContent(
      '棘波／尖波 · 2/2'
    )
    expect(
      within(within(results).getByRole('list', { name: '候選清單' })).getAllByRole('button')[1]
    ).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(
      within(within(results).getByRole('list', { name: '候選清單' })).getAllByRole('button')[0]!
    )
    await waitFor(() =>
      expect(useEegStore.getState().selectedPattern?.candidateId).toBe('spike_sharp-1')
    )
    expect(arrowFor(within(viewer).getByTestId('eeg-pattern-arrow-rail'), 'spike_sharp-1')).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(useEegStore.getState().selectedChannel).toBe('Cz')
    expect(useEegStore.getState().amplitudeUv).toBe(amplitudeBefore)
  })

  it('pans t0 automatically when the selected event is outside the window while preserving windowSec and clamping boundaries', async () => {
    const meta = metaFor()
    const fingerprint = meta.dataFingerprint!
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(
        makeResult(request, fingerprint, [
          samplePatternCandidate('spike_sharp', {
            id: 'spike_sharp-1',
            onsetSec: 7.5,
            durationSec: 0.5,
            peakChannel: 'Pz',
            peakTimeSec: 7.6
          }),
          samplePatternCandidate('spike_sharp', {
            id: 'spike_sharp-2',
            onsetSec: 0.2,
            durationSec: 0.2,
            peakChannel: 'Fz',
            peakTimeSec: 0.3
          }),
          samplePatternCandidate('spike_sharp', {
            id: 'spike_sharp-3',
            onsetSec: 9.7,
            durationSec: 0.2,
            peakChannel: 'Cz',
            peakTimeSec: 9.8
          })
        ])
      )
    useEegStore.getState().registerFile(meta, true)
    useEegStore.getState().setWindowSec(4)
    useEegStore.getState().setT0(0)
    useEegStore.getState().toggleChannel('Pz')
    const amplitudeBefore = useEegStore.getState().amplitudeUv

    const { container } = render(<EegViewer meta={meta} />)
    const viewer = within(container).getByRole('region', { name: 'EEG 波形檢視器' })
    const bar = within(viewer).getByTestId('eeg-pattern-search-bar')
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-loaded-status')).toHaveTextContent('已載入')
    )

    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))
    let state = useEegStore.getState()
    expect(state.selectedPattern?.candidateId).toBe('spike_sharp-1')
    expect(state.windowSec).toBe(4)
    expect(state.t0).toBeCloseTo(5.75, 5)
    expect(state.t0 + state.windowSec).toBeLessThanOrEqual(meta.durationSec)
    expect(state.t0).toBeLessThanOrEqual(7.5)
    expect(state.t0 + state.windowSec).toBeGreaterThanOrEqual(8)
    expect(state.visibleChannels.Pz).toBe(true)
    expect(state.selectedChannel).toBe('Pz')
    expect(state.amplitudeUv).toBe(amplitudeBefore)

    // Next candidate near the start is outside the window and clamps to t0 = 0.
    const results = within(bar).getByTestId('eeg-pattern-results')
    fireEvent.click(within(results).getByRole('button', { name: '下一個' }))
    await waitFor(() =>
      expect(useEegStore.getState().selectedPattern?.candidateId).toBe('spike_sharp-2')
    )
    state = useEegStore.getState()
    expect(state.t0).toBe(0)
    expect(state.windowSec).toBe(4)
    expect(state.selectedChannel).toBe('Fz')
    expect(state.amplitudeUv).toBe(amplitudeBefore)

    // Next candidate near the end clamps to max t0 = duration - windowSec.
    fireEvent.click(within(results).getByRole('button', { name: '下一個' }))
    await waitFor(() =>
      expect(useEegStore.getState().selectedPattern?.candidateId).toBe('spike_sharp-3')
    )
    state = useEegStore.getState()
    expect(state.t0).toBe(6)
    expect(state.windowSec).toBe(4)
    expect(state.selectedChannel).toBe('Cz')
    expect(state.amplitudeUv).toBe(amplitudeBefore)

    // Selecting an already visible event does not change t0.
    const rail = within(viewer).getByTestId('eeg-pattern-arrow-rail')
    const metric = computeEegPlotMetrics(800)
    expect(
      Number(
        rail.querySelector<HTMLButtonElement>('[data-candidate-id="spike_sharp-1"]')?.dataset.x
      )
    ).toBeCloseTo(eegTimeToX(7.5, 6, 10, metric.plotLeft, metric.plotWidth), 2)
    fireEvent.click(arrowFor(rail, 'spike_sharp-1'))
    await waitFor(() =>
      expect(useEegStore.getState().selectedPattern?.candidateId).toBe('spike_sharp-1')
    )
    state = useEegStore.getState()
    expect(state.t0).toBe(6)
    expect(state.windowSec).toBe(4)
    expect(state.amplitudeUv).toBe(amplitudeBefore)
  })

  it('does not draw while the workbench file panel is hidden and redraws on reveal with the new selection', async () => {
    const meta = metaFor('f1', '/data/nav.edf')
    const fingerprint = meta.dataFingerprint!
    fns.eegLoad = async () => ok(meta)
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(
        makeResult(request, fingerprint, [
          samplePatternCandidate('spike_sharp', {
            id: 'spike_sharp-1',
            onsetSec: 1,
            durationSec: 0.4,
            peakChannel: 'Fz'
          }),
          samplePatternCandidate('spike_sharp', {
            id: 'spike_sharp-2',
            onsetSec: 3,
            durationSec: 0.4,
            peakChannel: 'Pz'
          })
        ])
      )

    await renderHydratedApp()
    await act(async () => {
      await useEegStore.getState().loadPath(meta.path)
    })
    clickNav('EEG')
    const eegSection = document.querySelector('[data-module="eeg"]') as HTMLElement
    const viewer = await within(eegSection).findByRole('region', { name: 'EEG 波形檢視器' })
    const bar = await within(viewer).findByTestId('eeg-pattern-search-bar')
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-loaded-status')).toHaveTextContent('已載入')
    )
    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))
    await waitFor(() =>
      expect(within(viewer).getByTestId('eeg-pattern-arrow-rail').querySelectorAll('.eeg-pattern-arrow'))
        .toHaveLength(2)
    )

    fireEvent.click(within(eegSection).getByRole('tab', { name: /即時串流/ }))
    await waitFor(() => expect(useEegWorkbenchStore.getState().tab).toBe('live-stream'))
    const filePanel = document.getElementById('eeg-panel-file-viewer') as HTMLElement
    expect(filePanel).toHaveAttribute('hidden')
    const callsHiddenStart = canvasMock.calls.length
    const signalCallsHiddenStart = (controller.api.eeg.signal as unknown as ReturnType<typeof vi.fn>)
      .mock.calls.length

    act(() => {
      useEegStore.getState().selectPattern('spike_sharp', 'spike_sharp-2')
      useEegStore.getState().setWindowSec(5)
      useEegStore.getState().setT0(2)
    })
    await Promise.resolve()
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'spike_sharp-2'
    })
    expect(canvasMock.calls.length).toBe(callsHiddenStart)
    expect(
      (controller.api.eeg.signal as unknown as ReturnType<typeof vi.fn>).mock.calls.length
    ).toBe(signalCallsHiddenStart)

    fireEvent.click(within(eegSection).getByRole('tab', { name: '檔案檢視' }))
    await waitFor(() => expect(useEegWorkbenchStore.getState().tab).toBe('file-viewer'))
    const height = 3 * 64 + 16
    const metric = computeEegPlotMetrics(800)
    const expectedX = eegTimeToX(3, 2, 7, metric.plotLeft, metric.plotWidth)
    await waitFor(() => expect(canvasMock.calls.length).toBeGreaterThan(callsHiddenStart))
    await waitFor(() => expect(hasSelectedLocator(expectedX, height)).toBe(true))
    const rail = within(viewer).getByTestId('eeg-pattern-arrow-rail')
    expect(arrowFor(rail, 'spike_sharp-2')).toHaveAttribute('aria-pressed', 'true')
    expect(useEegStore.getState().selectedChannel).toBe('Pz')
  })
})

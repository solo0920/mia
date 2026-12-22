// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, within, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EegPatternSearchRequest, Result } from '../../src/shared/types'
import {
  EEG_BOTTOM_PADDING,
  EEG_TOP_PADDING,
  computeEegPlotMetrics,
  computeEegPatternOverlayLayout,
  eegTimeToX
} from '../../src/renderer/src/lib/eeg-draw'
import { EegViewer } from '../../src/renderer/src/modules/EegViewer'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import { clickNav, renderHydratedApp } from './helpers/app'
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

function metaFor(fileId: string, path: string): ReturnType<typeof sampleEegMeta> {
  return sampleEegMeta({
    fileId,
    path,
    name: path.split('/').pop() ?? path,
    durationSec: 10,
    dataFingerprint: sampleEegFingerprint({ sizeBytes: path.length * 10 })
  })
}

function resultFor(
  request: EegPatternSearchRequest,
  fingerprint: NonNullable<ReturnType<typeof metaFor>['dataFingerprint']>
): ReturnType<typeof samplePatternResult> {
  const results = [
    samplePatternGroup('spike_sharp', [
      samplePatternCandidate('spike_sharp', {
        id: `${request.fileId}-spike-1`,
        onsetSec: 2.5,
        durationSec: 0.5,
        peakChannel: 'Fz',
        peakTimeSec: 2.6
      }),
      samplePatternCandidate('spike_sharp', {
        id: `${request.fileId}-spike-2`,
        onsetSec: 6,
        durationSec: 0.2,
        peakChannel: 'Cz',
        peakTimeSec: 6.1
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
    results
  })
}

function buttonFor(scope: HTMLElement, kind: string): HTMLButtonElement {
  const button = scope.querySelector<HTMLButtonElement>(`.eeg-pattern-button[data-kind="${kind}"]`)
  if (!button) throw new Error(`pattern button not found: ${kind}`)
  return button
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

function hasLocator(x: number, height: number): boolean {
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

function hasBlock(x: number, width: number): boolean {
  return callsSinceLastClear().some(
    (call) =>
      call.method === 'fillRect' &&
      typeof call.args[0] === 'number' &&
      typeof call.args[2] === 'number' &&
      Math.abs(call.args[0] - x) < 0.05 &&
      Math.abs(call.args[2] - width) < 0.05
  )
}

function drawnTextsSinceLastClear(): string[] {
  return callsSinceLastClear()
    .filter((call) => call.method === 'fillText')
    .map((call) => String(call.args[0]))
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

describe('EEG pattern search layer isolation and file switching', () => {
  it('toggles the search overlay independently while annotations remain drawn and unchanged', async () => {
    const meta = metaFor('f1', '/data/a.edf')
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(resultFor(request, meta.dataFingerprint!))
    useEegStore.getState().registerFile(meta, true)
    const initialAnnotations = meta.annotations.map((annotation) => ({ ...annotation }))
    const initialAmplitude = useEegStore.getState().amplitudeUv

    const { container } = render(<EegViewer meta={meta} />)
    const viewer = within(container).getByRole('region', { name: 'EEG 波形檢視器' })
    const bar = within(viewer).getByTestId('eeg-pattern-search-bar')
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-loaded-status')).toHaveTextContent('已載入')
    )
    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))
    const rail = await within(viewer).findByTestId('eeg-pattern-arrow-rail')
    expect(rail.querySelectorAll('.eeg-pattern-arrow')).toHaveLength(2)

    const metrics = computeEegPlotMetrics(800)
    const overlay = computeEegPatternOverlayLayout({
      width: 800,
      t0: 0,
      t1: 10,
      candidates: [
        { id: 'f1-spike-1', onsetSec: 2.5, durationSec: 0.5 },
        { id: 'f1-spike-2', onsetSec: 6, durationSec: 0.2 }
      ],
      selectedCandidateId: 'f1-spike-1'
    })
    const height = 3 * 64 + 16
    await waitFor(() => expect(hasBlock(overlay.marks[0]!.x, overlay.marks[0]!.width)).toBe(true))
    await waitFor(() => expect(hasLocator(overlay.marks[0]!.x, height)).toBe(true))
    expect(drawnTextsSinceLastClear()).toEqual(
      expect.arrayContaining(['blink', 'stim', 'marker'])
    )
    const annotationX = eegTimeToX(1, 0, 10, metrics.plotLeft, metrics.plotWidth)
    expect(
      callsSinceLastClear().some(
        (call) =>
          call.method === 'moveTo' &&
          typeof call.args[0] === 'number' &&
          Math.abs(call.args[0] - annotationX) < 0.05 &&
          call.args[1] === EEG_TOP_PADDING
      )
    ).toBe(true)
    expect(meta.annotations).toEqual(initialAnnotations)
    expect(useEegStore.getState().files[0]?.annotations).toEqual(initialAnnotations)

    fireEvent.click(within(viewer).getByRole('button', { name: '隱藏搜尋圖層' }))
    await waitFor(() =>
      expect(within(viewer).getByRole('button', { name: '顯示搜尋圖層' })).toHaveAttribute(
        'aria-pressed',
        'false'
      )
    )
    expect(useEegStore.getState().patternOverlayVisible).toBe(false)
    expect(within(viewer).queryByTestId('eeg-pattern-arrow-rail')).not.toBeInTheDocument()
    expect(within(bar).getByTestId('eeg-pattern-results')).toBeInTheDocument()
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'f1-spike-1'
    })
    await waitFor(() => expect(hasBlock(overlay.marks[0]!.x, overlay.marks[0]!.width)).toBe(false))
    await waitFor(() => expect(hasLocator(overlay.marks[0]!.x, height)).toBe(false))
    // Original annotations stay rendered and untouched when the search overlay is hidden.
    expect(drawnTextsSinceLastClear()).toEqual(
      expect.arrayContaining(['blink', 'stim', 'marker'])
    )
    expect(
      callsSinceLastClear().some(
        (call) =>
          call.method === 'moveTo' &&
          typeof call.args[0] === 'number' &&
          Math.abs(call.args[0] - annotationX) < 0.05 &&
          call.args[1] === EEG_TOP_PADDING
      )
    ).toBe(true)
    expect(meta.annotations).toEqual(initialAnnotations)
    expect(useEegStore.getState().files[0]?.annotations).toEqual(initialAnnotations)

    fireEvent.click(within(viewer).getByRole('button', { name: '顯示搜尋圖層' }))
    await waitFor(() =>
      expect(within(viewer).getByRole('button', { name: '隱藏搜尋圖層' })).toHaveAttribute(
        'aria-pressed',
        'true'
      )
    )
    expect(useEegStore.getState().patternOverlayVisible).toBe(true)
    await waitFor(() => expect(within(viewer).getByTestId('eeg-pattern-arrow-rail')).toBeInTheDocument())
    const restoredArrow = within(viewer)
      .getByTestId('eeg-pattern-arrow-rail')
      .querySelector<HTMLButtonElement>('[data-candidate-id="f1-spike-1"]')
    expect(restoredArrow).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(hasBlock(overlay.marks[0]!.x, overlay.marks[0]!.width)).toBe(true))
    await waitFor(() => expect(hasLocator(overlay.marks[0]!.x, height)).toBe(true))
    expect(meta.annotations).toEqual(initialAnnotations)
    expect(useEegStore.getState().files[0]?.annotations).toEqual(initialAnnotations)
    expect(useEegStore.getState().amplitudeUv).toBe(initialAmplitude)
  })

  it('clears the selected pattern and overlay on file switch without writing annotations or files', async () => {
    const fp1 = sampleEegFingerprint({ sizeBytes: 100 })
    const meta1 = sampleEegMeta({
      fileId: 'f1',
      path: '/data/a.edf',
      name: 'a.edf',
      durationSec: 10,
      dataFingerprint: fp1
    })
    const fp2 = sampleEegFingerprint({ sizeBytes: 200 })
    const meta2 = sampleEegMeta({
      fileId: 'f2',
      path: '/data/b.edf',
      name: 'b.edf',
      durationSec: 10,
      dataFingerprint: fp2,
      annotations: [{ onset: 3, duration: 0.1, description: 'other-marker' }],
      nAnnotations: 1
    })
    fns.eegLoad = async (path: string) => ok(path.endsWith('b.edf') ? meta2 : meta1)
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(resultFor(request, request.fileId === 'f2' ? fp2 : fp1))
    const annotations1 = meta1.annotations.map((annotation) => ({ ...annotation }))
    const annotations2 = meta2.annotations.map((annotation) => ({ ...annotation }))

    await renderHydratedApp()
    await act(async () => {
      await useEegStore.getState().loadPath(meta1.path)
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
      expect(within(viewer).getByTestId('eeg-pattern-arrow-rail')).toBeInTheDocument()
    )
    fireEvent.click(within(within(bar).getByTestId('eeg-pattern-results')).getByRole('button', { name: '下一個' }))
    await waitFor(() =>
      expect(useEegStore.getState().selectedPattern).toEqual({
        kind: 'spike_sharp',
        candidateId: 'f1-spike-2'
      })
    )
    expect(meta1.annotations).toEqual(annotations1)
    expect(useEegStore.getState().files.find((file) => file.fileId === 'f1')?.annotations).toEqual(
      annotations1
    )

    await act(async () => {
      await useEegStore.getState().loadPath(meta2.path)
    })
    await waitFor(() => expect(useEegStore.getState().activeFileId).toBe('f2'))
    const state = useEegStore.getState()
    expect(state.selectedPattern).toBeNull()
    expect(state.activeSearch).toBeNull()
    expect(state.pendingKind).toBeNull()
    expect(state.completedByKey && Object.keys(state.completedByKey)).toHaveLength(1)
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(within(viewer).queryByTestId('eeg-pattern-arrow-rail')).not.toBeInTheDocument()
    )
    expect(within(viewer).queryByRole('button', { name: /搜尋圖層/ })).not.toBeInTheDocument()
    expect(meta1.annotations).toEqual(annotations1)
    expect(meta2.annotations).toEqual(annotations2)
    expect(state.files.find((file) => file.fileId === 'f1')?.annotations).toEqual(annotations1)
    expect(state.files.find((file) => file.fileId === 'f2')?.annotations).toEqual(annotations2)
    expect(
      state.files.some((file) =>
        file.annotations.some(
          (annotation) =>
            annotation.description.includes('spike') || annotation.description.includes('候選')
        )
      )
    ).toBe(false)
    expect('saveAnnotations' in controller.api.eeg).toBe(false)
    expect('writeFile' in controller.api.eeg).toBe(false)
    expect(vi.isMockFunction(controller.api.eeg.load)).toBe(true)
  })
})

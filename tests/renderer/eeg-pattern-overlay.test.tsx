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
  type MockCanvasContext,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

const ok = <T,>(data: T): Promise<Result<T>> => Promise.resolve({ ok: true, data })

let controller: MockMiaController
let canvasMock: MockCanvasContext

function install(): void {
  controller = createMockMia()
  const fns = mockFns(controller.api)
  fns.eegSignal = async (request: Parameters<typeof sampleEegSignal>[0]) =>
    ok(sampleEegSignal(request))
  fns.eegPsd = async (fileId: string, channel: string) => ok(samplePsd(fileId, channel))
  installMia(controller.api)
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
  const move = calls.some(
    (call) =>
      call.method === 'moveTo' &&
      typeof call.args[0] === 'number' &&
      Math.abs(call.args[0] - x) < 0.05 &&
      call.args[1] === EEG_TOP_PADDING
  )
  const line = calls.some(
    (call) =>
      call.method === 'lineTo' &&
      typeof call.args[0] === 'number' &&
      Math.abs(call.args[0] - x) < 0.05 &&
      call.args[1] === height - EEG_BOTTOM_PADDING
  )
  return move && line
}

function hasDurationBlock(x: number, width: number): boolean {
  return callsSinceLastClear().some(
    (call) =>
      call.method === 'fillRect' &&
      typeof call.args[0] === 'number' &&
      typeof call.args[2] === 'number' &&
      Math.abs(call.args[0] - x) < 0.05 &&
      Math.abs(call.args[2] - width) < 0.05
  )
}

beforeEach(() => {
  resetAllStores()
  canvasMock = installCanvasMock()
  install()
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
  resetAllStores()
})

describe('EEG pattern arrow rail and canvas overlay', () => {
  it('aligns arrows, duration blocks and the selected locator with the plot x axis, DPR and time window', async () => {
    const dpr = 2
    Object.defineProperty(window, 'devicePixelRatio', { value: dpr, configurable: true, writable: true })
    const meta = sampleEegMeta({
      fileId: 'f1',
      path: '/data/a.edf',
      name: 'a.edf',
      durationSec: 10,
      dataFingerprint: sampleEegFingerprint()
    })
    const fns = mockFns(controller.api)
    const fingerprint = meta.dataFingerprint!
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) => {
      const results = [
        samplePatternGroup('spike_sharp', [
          samplePatternCandidate('spike_sharp', { id: 'spike_sharp-1', onsetSec: 2.5, durationSec: 0.5 }),
          samplePatternCandidate('spike_sharp', { id: 'spike_sharp-2', onsetSec: 2.52, durationSec: 0.1 }),
          samplePatternCandidate('spike_sharp', { id: 'spike_sharp-3', onsetSec: 7, durationSec: 0.4 })
        ]),
        samplePatternGroup('focal_delta', []),
        samplePatternGroup('generalized_slow', []),
        samplePatternGroup('low_voltage_flat', []),
        samplePatternGroup('spike_wave_3hz', []),
        samplePatternGroup('burst_suppression', [])
      ]
      return ok(
        samplePatternResult({
          searchId: request.searchId,
          fileId: request.fileId,
          dataFingerprint: fingerprint,
          results
        })
      )
    }

    useEegStore.getState().registerFile(meta, true)
    const initialAmplitude = useEegStore.getState().amplitudeUv
    const initialAnnotations = meta.annotations.map((annotation) => ({ ...annotation }))
    const { container } = render(<EegViewer meta={meta} />)
    const viewer = within(container).getByRole('region', { name: 'EEG 波形檢視器' })
    const canvas = within(viewer).getByRole('img', { name: 'EEG 波形畫布' }) as HTMLCanvasElement
    await waitFor(() => expect(canvas.style.width).toBe('800px'))
    expect(canvas.width).toBe(800 * dpr)
    expect(canvas.height).toBe((3 * 64 + 16) * dpr)

    await act(async () => {
      await useEegStore.getState().searchPatterns('spike_sharp')
    })
    const rail = await within(viewer).findByTestId('eeg-pattern-arrow-rail')
    await waitFor(() => expect(rail.querySelectorAll('.eeg-pattern-arrow')).toHaveLength(3))

    const width = 800
    const t1 = 10
    const metrics = computeEegPlotMetrics(width)
    const overlay = computeEegPatternOverlayLayout({
      width,
      t0: 0,
      t1,
      candidates: [
        { id: 'spike_sharp-1', onsetSec: 2.5, durationSec: 0.5 },
        { id: 'spike_sharp-2', onsetSec: 2.52, durationSec: 0.1 },
        { id: 'spike_sharp-3', onsetSec: 7, durationSec: 0.4 }
      ],
      selectedCandidateId: 'spike_sharp-1'
    })
    const heights = 3 * 64 + 16
    expect(rail).toHaveAttribute('data-lane-count', '2')
    expect(rail).toHaveAttribute('data-plot-left', String(metrics.plotLeft))
    expect(rail).toHaveAttribute('data-plot-width', String(metrics.plotWidth))
    const arrows = Array.from(rail.querySelectorAll<HTMLButtonElement>('.eeg-pattern-arrow'))
    expect(arrows.map((arrow) => arrow.dataset.candidateId)).toEqual([
      'spike_sharp-1',
      'spike_sharp-2',
      'spike_sharp-3'
    ])
    expect(arrows.map((arrow) => arrow.dataset.lane)).toEqual(['0', '1', '0'])
    for (let index = 0; index < arrows.length; index += 1) {
      const arrow = arrows[index]!
      const mark = overlay.marks[index]!
      expect(Number(arrow.dataset.x)).toBeCloseTo(mark.x, 2)
      expect(arrow.style.left).toBe(`${mark.x}px`)
      expect(arrow.style.top).toBe(`${overlay.railPadding + mark.lane * overlay.laneHeight}px`)
    }
    expect(arrows[0]).toHaveAttribute('aria-pressed', 'true')
    expect(arrows[0]).toHaveClass('is-selected')
    expect(arrows[1]).toHaveAttribute('aria-pressed', 'false')

    await waitFor(() => expect(hasDurationBlock(overlay.marks[0]!.x, overlay.marks[0]!.width)).toBe(true))
    await waitFor(() => expect(hasSelectedLocator(overlay.marks[0]!.x, heights)).toBe(true))

    // Clicking an arrow selects that candidate and moves the locator line, without touching amplitude.
    fireEvent.click(arrows[2]!)
    await waitFor(() =>
      expect(useEegStore.getState().selectedPattern).toEqual({
        kind: 'spike_sharp',
        candidateId: 'spike_sharp-3'
      })
    )
    await waitFor(() => expect(hasSelectedLocator(overlay.marks[2]!.x, heights)).toBe(true))
    const selectedAgain = within(viewer)
      .getByTestId('eeg-pattern-arrow-rail')
      .querySelector<HTMLButtonElement>('[data-candidate-id="spike_sharp-3"]')
    expect(selectedAgain).toHaveAttribute('aria-pressed', 'true')
    expect(
      within(viewer)
        .getByTestId('eeg-pattern-arrow-rail')
        .querySelector<HTMLButtonElement>('[data-candidate-id="spike_sharp-1"]')
    ).toHaveAttribute('aria-pressed', 'false')

    // Changing window and t0 moves arrows to the new plot x mapping; out-of-window events leave the rail.
    act(() => {
      useEegStore.getState().setWindowSec(4)
      useEegStore.getState().setT0(1)
    })
    await waitFor(() => {
      const updatedRail = within(viewer).getByTestId('eeg-pattern-arrow-rail')
      expect(updatedRail.querySelectorAll('.eeg-pattern-arrow')).toHaveLength(2)
    })
    const updatedArrows = Array.from(
      within(viewer)
        .getByTestId('eeg-pattern-arrow-rail')
        .querySelectorAll<HTMLButtonElement>('.eeg-pattern-arrow')
    )
    const shiftedX = eegTimeToX(2.5, 1, 5, metrics.plotLeft, metrics.plotWidth)
    expect(Number(updatedArrows[0]?.dataset.x)).toBeCloseTo(shiftedX, 2)
    expect(updatedArrows[0]?.style.left).toBe(`${shiftedX}px`)
    await waitFor(() => expect(hasSelectedLocator(overlay.marks[2]!.x, heights)).toBe(false))

    expect(useEegStore.getState().amplitudeUv).toBe(initialAmplitude)
    expect(meta.annotations).toEqual(initialAnnotations)
  })
})

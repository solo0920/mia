// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  DicomInstanceMeta,
  DicomWaveformEnvelopeRequest,
  DicomWaveformEnvelopeResult,
  Result
} from '../../src/shared/types'
import { DicomWaveformViewer } from '../../src/renderer/src/components/DicomWaveformViewer'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  removeMia,
  sampleDicomMeta,
  sampleDicomWaveformEnvelope,
  setWindowWidth,
  uninstallCanvasMock,
  type MockCanvasContext,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

let mia: MockMiaController
let fns: Record<string, unknown>
let canvasMock: MockCanvasContext

function waveformMeta(overrides: Partial<DicomInstanceMeta> = {}): DicomInstanceMeta {
  return sampleDicomMeta({
    instanceId: 'wf-view-1',
    modality: 'EEG',
    sopClassUid: '1.2.840.10008.5.1.4.1.1.9.7.1',
    seriesDescription: 'Routine Scalp EEG',
    rows: 0,
    columns: 0,
    hasPixelData: false,
    hasWaveformData: true,
    waveform: {
      multiplexGroups: 1,
      channels: [
        {
          index: 0,
          label: 'Fc5',
          codedSource: { codeValue: '7:1105', codingScheme: 'MDC', codeMeaning: 'FC5' },
          unit: 'uV',
          sensitivity: 1,
          correctionFactor: 1,
          baseline: 0,
          bitsStored: 16
        },
        {
          index: 1,
          label: 'Cz',
          codedSource: { codeValue: '7:1016', codingScheme: 'MDC', codeMeaning: 'Cz' },
          unit: 'uV',
          sensitivity: 1,
          correctionFactor: 1,
          baseline: 0,
          bitsStored: 16
        }
      ],
      samplingFrequency: 160,
      sampleCount: 20000,
      durationSec: 125,
      bitsAllocated: 16,
      bitsStored: 16,
      sampleInterpretation: 'SS',
      annotations: [
        { onsetSec: 0, durationSec: 4.2, text: 'T0', channelIndexes: [0] },
        { onsetSec: 50, durationSec: 0.5, text: 'Event 50', channelIndexes: [1] }
      ]
    },
    ...overrides
  })
}

function envelopeFor(
  request: DicomWaveformEnvelopeRequest,
  overrides: Partial<DicomWaveformEnvelopeResult> = {}
): Result<DicomWaveformEnvelopeResult> {
  const channels = request.channels && request.channels.length > 0 ? request.channels : [0, 1]
  return {
    ok: true,
    data: sampleDicomWaveformEnvelope({
      instanceId: request.instanceId,
      t0: request.t0,
      t1: request.t1,
      widthPx: request.widthPx,
      samplingFrequency: 160,
      durationSec: 125,
      channels: channels.map((channelIndex) => ({
        channelIndex,
        label: channelIndex === 0 ? 'Fc5' : 'Cz',
        unit: 'uV',
        points: [
          { x: 0, min: -10, max: 10 },
          { x: Math.max(0, request.widthPx - 1), min: -5, max: 5 }
        ]
      })),
      ...overrides
    })
  }
}

function envelopeSpy() {
  return mia.api.dicom.waveformEnvelope as unknown as ReturnType<typeof vi.fn>
}

function envelopeRequests(): DicomWaveformEnvelopeRequest[] {
  return envelopeSpy().mock.calls.map((call) => call[0] as DicomWaveformEnvelopeRequest)
}

function lastEnvelopeCall(): DicomWaveformEnvelopeRequest | undefined {
  return envelopeRequests().at(-1)
}

function callCount(method: string): number {
  return canvasMock.calls.filter((c) => c.method === method).length
}

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  canvasMock = installCanvasMock()
  mia = createMockMia()
  fns = (mia.api as unknown as { __renderFns: Record<string, unknown> }).__renderFns
  fns.waveformEnvelope = async (request: DicomWaveformEnvelopeRequest) => envelopeFor(request)
  installMia(mia.api)
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 })
})

describe('DicomWaveformViewer', () => {
  it('queries the envelope for visible channels, draws fixed-height rows and shows metadata', async () => {
    render(<DicomWaveformViewer meta={waveformMeta()} />)
    const viewer = screen.getByRole('region', { name: 'DICOM 波形檢視器' })
    expect(viewer).toHaveTextContent('Routine Scalp EEG')
    expect(viewer).toHaveTextContent(/病人：DOE\^JOHN/)
    expect(viewer).toHaveTextContent(/時間長度 125\.00 秒/)
    expect(screen.getByLabelText('視窗長度（秒）')).toHaveValue(10)
    expect(screen.getByLabelText('時間位置滑桿')).toHaveAttribute('max', '115')

    await waitFor(() =>
      expect(mia.api.dicom.waveformEnvelope).toHaveBeenCalledWith({
        instanceId: 'wf-view-1',
        channels: [0, 1],
        t0: 0,
        t1: 10,
        widthPx: 704
      })
    )

    const canvas = screen.getByRole('img', { name: 'DICOM Waveform 波形畫布' }) as HTMLCanvasElement
    expect(canvas.style.width).toBe('800px')
    expect(canvas.style.height).toBe('150px')
    expect(canvas.width).toBe(800)
    expect(canvas.height).toBe(150)
    await waitFor(() => {
      expect(canvasMock.fillTexts).toContain('Fc5')
      expect(canvasMock.fillTexts).toContain('Cz')
      expect(canvasMock.fillTexts).toContain('T0')
    })
    expect(canvasMock.fillTexts).not.toContain('Event 50')
    expect(canvasMock.calls.some((c) => c.method === 'moveTo')).toBe(true)

    // Channel list allows selecting a channel for per-channel metadata.
    const panel = screen.getByLabelText('Waveform 通道控制')
    expect(screen.getByRole('checkbox', { name: '顯示通道 Fc5' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: '顯示通道 Cz' })).toBeChecked()
    expect(panel).toHaveTextContent(/index 0 · µV/)
    const czButton = screen.getByRole('button', { name: /Cz/ })
    fireEvent.click(czButton)
    expect(czButton).toHaveAttribute('aria-pressed', 'true')
    expect(panel).toHaveTextContent(/index 1 · µV/)

    // The channel panel can be collapsed and reopened.
    fireEvent.click(screen.getByRole('button', { name: '通道（2/2）' }))
    expect(screen.queryByLabelText('Waveform 通道控制')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '通道（2/2）' }))
    expect(screen.getByLabelText('Waveform 通道控制')).toBeInTheDocument()
  })

  it('changes the time window, pans, zooms, jumps to annotations and redraws at a new amplitude', async () => {
    render(<DicomWaveformViewer meta={waveformMeta()} />)
    await waitFor(() => expect(envelopeRequests()).toHaveLength(1))

    const windowInput = screen.getByLabelText('視窗長度（秒）')
    fireEvent.change(windowInput, { target: { value: '20' } })
    await waitFor(() => {
      expect(lastEnvelopeCall()).toMatchObject({ t0: 0, t1: 20 })
    })
    expect(windowInput).toHaveValue(20)
    expect(screen.getByLabelText('時間位置滑桿')).toHaveAttribute('max', '105')
    expect(screen.getByText(/目前範圍：0\.00 – 20\.00 秒/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '放大' }))
    await waitFor(() => {
      expect(lastEnvelopeCall()?.t1).toBeCloseTo(16, 5)
    })
    fireEvent.click(screen.getByRole('button', { name: '縮小' }))
    await waitFor(() => {
      expect(lastEnvelopeCall()?.t1).toBeCloseTo(20, 5)
    })

    fireEvent.click(screen.getByRole('button', { name: '結尾' }))
    await waitFor(() => {
      expect(lastEnvelopeCall()).toMatchObject({ t0: 105, t1: 125 })
    })
    expect(screen.getByLabelText('時間位置滑桿')).toHaveValue('105')

    fireEvent.click(screen.getByRole('button', { name: '開頭' }))
    await waitFor(() => {
      expect(lastEnvelopeCall()).toMatchObject({ t0: 0, t1: 20 })
    })
    fireEvent.click(screen.getByRole('button', { name: '向右平移' }))
    await waitFor(() => {
      expect(lastEnvelopeCall()).toMatchObject({ t0: 2, t1: 22 })
    })
    fireEvent.click(screen.getByRole('button', { name: '向左平移' }))
    await waitFor(() => {
      expect(lastEnvelopeCall()).toMatchObject({ t0: 0, t1: 20 })
    })

    const positionSlider = screen.getByLabelText('時間位置滑桿')
    fireEvent.change(positionSlider, { target: { value: '20' } })
    await waitFor(() => {
      expect(lastEnvelopeCall()).toMatchObject({ t0: 20, t1: 40 })
    })

    const annotationSelect = screen.getByLabelText('事件跳轉')
    fireEvent.change(annotationSelect, { target: { value: '50' } })
    await waitFor(() => {
      expect(lastEnvelopeCall()).toMatchObject({ t0: 40, t1: 60 })
    })
    expect(screen.getByText(/目前範圍：40\.00 – 60\.00 秒/)).toBeInTheDocument()
    // Event markers inside the 40–60s window are drawn (Event 50); T0 is outside.
    await waitFor(() => {
      expect(canvasMock.fillTexts).toContain('Event 50')
    })

    fireEvent.change(annotationSelect, { target: { value: '0' } })
    await waitFor(() => {
      expect(lastEnvelopeCall()).toMatchObject({ t0: 0, t1: 20 })
    })

    const amplitudeSlider = screen.getByLabelText('振幅刻度')
    expect(amplitudeSlider).toHaveAttribute('type', 'range')
    expect(amplitudeSlider).toHaveAttribute('min', '10')
    expect(amplitudeSlider).toHaveAttribute('max', '1000')
    expect(amplitudeSlider).toHaveValue('200')
    expect(screen.getByLabelText('目前振幅刻度')).toHaveTextContent('200 µV')
    const clearsBefore = callCount('clearRect')
    fireEvent.change(amplitudeSlider, { target: { value: '500' } })
    expect(amplitudeSlider).toHaveValue('500')
    expect(screen.getByLabelText('目前振幅刻度')).toHaveTextContent('500 µV')
    expect(screen.getByText(/振幅 500 µV/)).toBeInTheDocument()
    await waitFor(() => expect(callCount('clearRect')).toBeGreaterThan(clearsBefore))
  })

  it('resizes every channel row together by dragging a row boundary or using the row height slider', async () => {
    render(<DicomWaveformViewer meta={waveformMeta()} />)
    await waitFor(() => expect(envelopeRequests()).toHaveLength(1))
    const canvas = screen.getByRole('img', { name: 'DICOM Waveform 波形畫布' }) as HTMLCanvasElement
    // 2 rows at 56px plus top (30) and bottom (8) padding.
    expect(canvas.style.height).toBe('150px')
    expect(screen.getByText(/每列 56px/)).toBeInTheDocument()
    const requestsBefore = envelopeRequests().length

    // Separator between the two rows sits at top padding (30) + row height (56).
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 86, pointerId: 1 })
    expect(canvas).toHaveClass('row-hover')
    fireEvent.pointerDown(canvas, { button: 0, clientX: 300, clientY: 86, pointerId: 1 })
    expect(canvas).toHaveClass('resizing')
    expect(canvas).not.toHaveClass('dragging')
    const clearsBefore = callCount('clearRect')
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 106, pointerId: 1 })
    await waitFor(() => expect(screen.getByText(/每列 76px/)).toBeInTheDocument())
    expect(canvas.style.height).toBe(`${2 * 76 + 38}px`)
    expect(screen.getByLabelText('通道列高')).toHaveValue('76')
    expect(screen.getByLabelText('目前通道列高')).toHaveTextContent('76 px')
    await waitFor(() => expect(callCount('clearRect')).toBeGreaterThan(clearsBefore))
    // Row resizing redraws without panning or re-querying the envelope.
    expect(envelopeRequests()).toHaveLength(requestsBefore)
    expect(lastEnvelopeCall()).toMatchObject({ t0: 0, t1: 10 })

    fireEvent.pointerMove(canvas, { clientX: 300, clientY: -1000, pointerId: 1 })
    await waitFor(() => expect(canvas.style.height).toBe(`${2 * 28 + 38}px`))
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 1000, pointerId: 1 })
    await waitFor(() => expect(canvas.style.height).toBe(`${2 * 180 + 38}px`))
    expect(screen.getByText(/每列 180px/)).toBeInTheDocument()
    fireEvent.pointerUp(canvas, { clientX: 300, clientY: 1000, pointerId: 1 })
    expect(canvas).not.toHaveClass('resizing')

    const slider = screen.getByLabelText('通道列高')
    expect(slider).toHaveAttribute('type', 'range')
    expect(slider).toHaveAttribute('min', '28')
    expect(slider).toHaveAttribute('max', '180')
    expect(slider).toHaveValue('180')
    fireEvent.change(slider, { target: { value: '70' } })
    await waitFor(() => expect(screen.getByText(/每列 70px/)).toBeInTheDocument())
    expect(slider).toHaveValue('70')
    expect(screen.getByLabelText('目前通道列高')).toHaveTextContent('70 px')
    expect(canvas.style.height).toBe(`${2 * 70 + 38}px`)
  })

  it('pans by dragging the canvas and responds to keyboard shortcuts', async () => {
    render(<DicomWaveformViewer meta={waveformMeta()} />)
    await waitFor(() => expect(envelopeRequests()).toHaveLength(1))

    const canvas = screen.getByRole('img', { name: 'DICOM Waveform 波形畫布' })
    fireEvent.pointerDown(canvas, { button: 0, clientX: 400, pointerId: 1 })
    expect(canvas).toHaveClass('dragging')
    fireEvent.pointerMove(canvas, { clientX: 200, pointerId: 1 })
    await waitFor(() => {
      const request = lastEnvelopeCall()
      expect(request?.t0).toBeCloseTo((200 / 704) * 10, 4)
      expect(request?.t1).toBeCloseTo((200 / 704) * 10 + 10, 4)
    })
    // Clamps at the recording start while dragging.
    fireEvent.pointerMove(canvas, { clientX: 4000, pointerId: 1 })
    await waitFor(() => expect(lastEnvelopeCall()?.t0).toBeCloseTo(0, 5))
    // Dragging 200px left on the 704px plot shifts a 10s window by ~2.84s.
    fireEvent.pointerMove(canvas, { clientX: 200, pointerId: 1 })
    await waitFor(() => {
      expect(lastEnvelopeCall()?.t0).toBeCloseTo((200 / 704) * 10, 4)
    })
    fireEvent.pointerMove(canvas, { clientX: -4000, pointerId: 1 })
    await waitFor(() => {
      expect(lastEnvelopeCall()?.t0).toBeCloseTo((4400 / 704) * 10, 4)
    })
    fireEvent.pointerMove(canvas, { clientX: -10000, pointerId: 1 })
    await waitFor(() => expect(lastEnvelopeCall()?.t0).toBeCloseTo(115, 5))
    fireEvent.pointerUp(canvas, { clientX: -10000, pointerId: 1 })
    expect(canvas).not.toHaveClass('dragging')
    const callsAfterDrag = envelopeRequests().length
    fireEvent.pointerMove(canvas, { clientX: 0, pointerId: 1 })
    await new Promise((resolve) => setTimeout(resolve, 70))
    expect(envelopeRequests().length).toBe(callsAfterDrag)

    const viewer = screen.getByRole('region', { name: 'DICOM 波形檢視器' })
    fireEvent.click(screen.getByRole('button', { name: '開頭' }))
    await waitFor(() => expect(lastEnvelopeCall()).toMatchObject({ t0: 0, t1: 10 }))

    fireEvent.keyDown(viewer, { key: 'ArrowRight' })
    await waitFor(() => {
      expect(lastEnvelopeCall()?.t0).toBeCloseTo(1, 5)
      expect(lastEnvelopeCall()?.t1).toBeCloseTo(11, 5)
    })
    fireEvent.keyDown(viewer, { key: 'ArrowLeft' })
    await waitFor(() => expect(lastEnvelopeCall()?.t0).toBeCloseTo(0, 5))
    fireEvent.keyDown(viewer, { key: '+' })
    await waitFor(() => expect(lastEnvelopeCall()?.t1).toBeCloseTo(8, 5))
    fireEvent.keyDown(viewer, { key: '-' })
    await waitFor(() => expect(lastEnvelopeCall()?.t1).toBeCloseTo(10, 5))
    fireEvent.keyDown(viewer, { key: 'End' })
    await waitFor(() => expect(lastEnvelopeCall()).toMatchObject({ t0: 115, t1: 125 }))
    fireEvent.keyDown(viewer, { key: 'Home' })
    await waitFor(() => expect(lastEnvelopeCall()).toMatchObject({ t0: 0, t1: 10 }))
  })

  it('toggles channels without ever requesting an empty channel list', async () => {
    render(<DicomWaveformViewer meta={waveformMeta()} />)
    await waitFor(() => expect(envelopeRequests()).toHaveLength(1))

    const fc5 = screen.getByRole('checkbox', { name: '顯示通道 Fc5' })
    const cz = screen.getByRole('checkbox', { name: '顯示通道 Cz' })
    fireEvent.click(fc5)
    await waitFor(() => {
      expect(lastEnvelopeCall()?.channels).toEqual([1])
    })
    expect(screen.getByText(/通道 1\/2/)).toBeInTheDocument()

    fireEvent.click(cz)
    expect(
      screen.getByText('沒有可見的通道，請在通道清單開啟至少一個通道。')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '通道（0/2）' })).toBeInTheDocument()
    const callsAfterHideAll = envelopeRequests().length
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80))
    })
    expect(envelopeRequests().length).toBe(callsAfterHideAll)
    expect(envelopeRequests().every((request) => (request.channels?.length ?? 0) > 0)).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '全部顯示' }))
    await waitFor(() => {
      expect(lastEnvelopeCall()?.channels).toEqual([0, 1])
    })
    expect(
      screen.queryByText('沒有可見的通道，請在通道清單開啟至少一個通道。')
    ).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '全部隱藏' }))
    expect(
      screen.getByText('沒有可見的通道，請在通道清單開啟至少一個通道。')
    ).toBeInTheDocument()
  })

  it('shows query errors with a retry action', async () => {
    fns.waveformEnvelope = async () => ({
      ok: false,
      error: { code: 'WAVEFORM_DECODE_FAILED', message: '波形解碼失敗' }
    })
    render(<DicomWaveformViewer meta={waveformMeta()} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('波形載入失敗：波形解碼失敗')

    fns.waveformEnvelope = async (request: DicomWaveformEnvelopeRequest) => envelopeFor(request)
    fireEvent.click(screen.getByRole('button', { name: '重試' }))
    await waitFor(() => expect(envelopeRequests()).toHaveLength(2))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('ignores stale responses that arrive after a newer range request', async () => {
    let resolveFirst: ((result: Result<DicomWaveformEnvelopeResult>) => void) | null = null
    let callIndex = 0
    const requests: DicomWaveformEnvelopeRequest[] = []
    fns.waveformEnvelope = (request: DicomWaveformEnvelopeRequest) => {
      requests.push(request)
      callIndex += 1
      if (callIndex === 1) {
        return new Promise<Result<DicomWaveformEnvelopeResult>>((resolve) => {
          resolveFirst = resolve
        })
      }
      return Promise.resolve(envelopeFor(request))
    }

    render(<DicomWaveformViewer meta={waveformMeta()} />)
    await waitFor(() => expect(requests).toHaveLength(1))
    expect(screen.getByText('Waveform 載入中…')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '向右平移' }))
    await waitFor(() => expect(requests).toHaveLength(2))
    expect(requests[1]).toMatchObject({ t0: 1, t1: 11 })
    await waitFor(() =>
      expect(screen.queryByText('Waveform 載入中…')).not.toBeInTheDocument()
    )

    await act(async () => {
      resolveFirst?.({
        ok: false,
        error: { code: 'STALE', message: '過期回應失敗' }
      })
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText(/目前範圍：1\.00 – 11\.00 秒/)).toBeInTheDocument()
  })

  it('scales the canvas backing store for high-DPR displays', async () => {
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 })
    render(<DicomWaveformViewer meta={waveformMeta()} />)
    await waitFor(() => expect(envelopeRequests()).toHaveLength(1))
    const canvas = screen.getByRole('img', { name: 'DICOM Waveform 波形畫布' }) as HTMLCanvasElement
    expect(canvas.style.width).toBe('800px')
    expect(canvas.style.height).toBe('150px')
    await waitFor(() => {
      expect(canvas.width).toBe(1600)
      expect(canvas.height).toBe(300)
    })
  })

  it('shows a fallback when the waveform sequence could not be parsed', () => {
    render(
      <DicomWaveformViewer
        meta={sampleDicomMeta({ instanceId: 'wf-missing', hasWaveformData: true, waveform: undefined })}
      />
    )
    expect(screen.getByText(/無法解析 Waveform Sequence/)).toBeInTheDocument()
    expect(mia.api.dicom.waveformEnvelope).not.toHaveBeenCalled()
  })
})

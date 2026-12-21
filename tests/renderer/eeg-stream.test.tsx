// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { drawEegStreamWaveforms } from '../../src/renderer/src/lib/eeg-draw'
import { EegStreamPanel } from '../../src/renderer/src/modules/EegStreamPanel'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import {
  attachStreamListeners,
  detachStreamListeners,
  isStreamListening,
  useStreamStore
} from '../../src/renderer/src/store/stream-store'
import type { EegStreamChunkEvent, EegStreamStatus } from '../../src/shared/types'
import { clickNav, renderHydratedApp } from './helpers/app'
import {
  createCanvasMock,
  createMockMia,
  defaultSnapshot,
  installCanvasMock,
  installMia,
  mockFns,
  removeMia,
  sampleEegMeta,
  sampleEegSignal,
  samplePsd,
  sampleStreamChunk,
  sampleStreamStatus,
  setWindowWidth,
  uninstallCanvasMock
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

let canvasMock: ReturnType<typeof installCanvasMock>

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true, writable: true })
  canvasMock = installCanvasMock()
})

afterEach(() => {
  cleanup()
  detachStreamListeners()
  removeMia()
  uninstallCanvasMock()
  resetAllStores()
})

function sessionStatus(overrides: Partial<EegStreamStatus> = {}): EegStreamStatus {
  return sampleStreamStatus({
    sessionId: 'sess-1',
    streamId: 'stream-1',
    connectionState: 'connected',
    sessionState: 'RUNNING',
    totalChunks: 80,
    totalSamples: 2560,
    ...overrides
  })
}

function chunk(sequence: number, overrides: Partial<EegStreamChunkEvent> = {}): EegStreamChunkEvent {
  const first = sequence * 32
  return sampleStreamChunk({
    session_id: 'sess-1',
    stream_id: 'stream-1',
    sequence,
    first_sample_index: first,
    samples: Array.from({ length: 4 }, (_, ch) =>
      Array.from({ length: 32 }, (_, i) => ch * 0.1 + i * 0.01)
    ),
    ...overrides
  })
}

async function renderEeg() {
  await renderHydratedApp()
  clickNav('EEG')
  const main = document.querySelector('[data-module="eeg"]') as HTMLElement
  await waitFor(() => expect(main).not.toHaveAttribute('hidden'))
  return { main, panel: within(main).getByRole('region', { name: '即時 EEG 串流面板' }) }
}

async function setupRunning(overrides: Partial<EegStreamStatus> = {}) {
  const snapshot = defaultSnapshot()
  const mia = createMockMia({ snapshot })
  const fns = mockFns(mia.api)
  const status = sessionStatus(overrides)
  fns.eegStreamStart = async () => ({ ok: true as const, data: status })
  installMia(mia.api)
  const { main, panel } = await renderEeg()
  fireEvent.click(within(panel).getByRole('button', { name: '開始' }))
  await waitFor(() => expect(within(panel).getByRole('status')).toHaveTextContent('播放中'))
  return { mia, fns, main, panel, status }
}

describe('renderer streaming store', () => {
  it('store dedupe ignores duplicate/stale/other-session events and tracks sequence gaps', () => {
    const store = useStreamStore.getState()
    store.beginStart()
    store.applyStatus(sessionStatus())
    store.applyChunkEvent(chunk(0))
    expect(useStreamStore.getState().receivedChunks).toBe(1)
    expect(useStreamStore.getState().lastSequence).toBe(0)
    // Duplicate sequence is ignored and counted.
    store.applyChunkEvent(chunk(0))
    expect(useStreamStore.getState().receivedChunks).toBe(1)
    expect(useStreamStore.getState().duplicateChunks).toBe(1)
    // Older/out-of-order sequence is ignored.
    store.applyChunkEvent(chunk(-1))
    store.applyChunkEvent(chunk(0))
    expect(useStreamStore.getState().receivedChunks).toBe(1)
    // Sequence 3 creates gap 1,2.
    store.applyChunkEvent(chunk(3))
    const afterGap = useStreamStore.getState()
    expect(afterGap.receivedChunks).toBe(2)
    expect(afterGap.lastSequence).toBe(3)
    expect(afterGap.missedChunks).toBe(2)
    expect(afterGap.gaps).toEqual([{ afterSequence: 0, beforeSequence: 3, missingCount: 2 }])
    // Other session_id/stream_id and stale session events are ignored.
    store.applyChunkEvent(chunk(1, { session_id: 'other-session' }))
    store.applyChunkEvent(chunk(1, { stream_id: 'other-stream' }))
    store.applyStatus(sessionStatus({ sessionId: 'other-session', sessionState: 'PAUSED' }))
    expect(useStreamStore.getState().receivedChunks).toBe(2)
    expect(useStreamStore.getState().lastSequence).toBe(3)
    expect(useStreamStore.getState().sessionState).toBe('RUNNING')
    // Out-of-range sequence rejected.
    store.applyChunkEvent(chunk(80))
    expect(useStreamStore.getState().receivedChunks).toBe(2)
    // Invalid frame ignored.
    store.applyChunkEvent({ ...chunk(1), samples: [[1]] })
    expect(useStreamStore.getState().receivedChunks).toBe(2)
  })

  it('store keeps at most 60 seconds of rolling chunks with bounded buffer', () => {
    const store = useStreamStore.getState()
    store.beginStart()
    store.applyStatus(sessionStatus({ totalChunks: 600, totalSamples: 600 * 32 }))
    // 520 chunks * 32 samples / 256 Hz = 65 seconds.
    for (let seq = 0; seq < 520; seq++) {
      store.applyChunkEvent(chunk(seq))
    }
    const state = useStreamStore.getState()
    expect(state.receivedChunks).toBe(520)
    expect(state.lastSequence).toBe(519)
    // 60 s * 256 Hz / 32 samples = 480 chunks max in window.
    expect(state.chunks.length).toBeLessThanOrEqual(481)
    expect(state.chunks.length).toBeGreaterThan(470)
    const oldest = state.chunks[0]!
    expect(oldest.first_sample_index).toBeGreaterThan(0)
    expect(state.chunks[state.chunks.length - 1]!.sequence).toBe(519)
    // Old gaps pruned and memory stays bounded.
    expect(state.gaps.length).toBe(0)
  })

  it('store tail reconciliation keeps incomplete state when terminal totals do not match', () => {
    const store = useStreamStore.getState()
    store.beginStart()
    store.applyStatus(sessionStatus())
    for (let seq = 0; seq <= 76; seq++) store.applyChunkEvent(chunk(seq))
    store.applyStatus(
      sessionStatus({
        connectionState: 'stopped',
        sessionState: 'STOPPED',
        reason: 'end_of_file',
        missingTailChunks: 3,
        incomplete: true
      })
    )
    const final = useStreamStore.getState()
    expect(final.receivedChunks).toBe(77)
    expect(final.missingTailChunks).toBeGreaterThanOrEqual(3)
    expect(final.incomplete).toBe(true)
    // Even if status omits missingTail/incomplete, totalChunks vs applied count
    // reconciliation still marks incomplete.
    useStreamStore.getState().reset()
    store.beginStart()
    store.applyStatus(sessionStatus())
    for (let seq = 0; seq < 3; seq++) store.applyChunkEvent(chunk(seq))
    store.applyStatus(
      sessionStatus({
        connectionState: 'stopped',
        sessionState: 'STOPPED',
        reason: 'end_of_file',
        missingTailChunks: 0,
        incomplete: false
      })
    )
    const local = useStreamStore.getState()
    expect(local.missingTailChunks).toBe(77)
    expect(local.incomplete).toBe(true)
    expect(local.receivedChunks).toBe(3)
  })

  it('store cleanup resets everything and cancels subscriptions', () => {
    const mia = createMockMia()
    installMia(mia.api)
    attachStreamListeners(mia.api)
    expect(isStreamListening()).toBe(true)
    attachStreamListeners(mia.api)
    expect(isStreamListening()).toBe(true)
    const store = useStreamStore.getState()
    store.beginStart()
    store.applyStatus(sessionStatus())
    store.applyChunkEvent(chunk(0))
    expect(useStreamStore.getState().receivedChunks).toBe(1)
    useStreamStore.getState().reset()
    const cleared = useStreamStore.getState()
    expect(cleared.sessionId).toBeNull()
    expect(cleared.receivedChunks).toBe(0)
    expect(cleared.chunks).toEqual([])
    expect(cleared.incomplete).toBe(false)
    detachStreamListeners()
    expect(isStreamListening()).toBe(false)
    // Events after detach do not mutate the store.
    mia.emitStreamChunk(chunk(1))
    expect(useStreamStore.getState().receivedChunks).toBe(0)
  })
})

describe('renderer streaming panel, canvas, metrics and controls', () => {
  it('panel shows offline content, disabled controls, unavailable reason and recovers from command failure authoritatively', async () => {
    const snapshot = defaultSnapshot()
    const mia = createMockMia({ snapshot })
    const fns = mockFns(mia.api)
    installMia(mia.api)
    const { main, panel } = await renderEeg()
    // Existing offline empty content remains available in the module.
    expect(within(main).getByRole('heading', { name: '尚未開啟 EEG 檔案' })).toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: '開始' })).toBeEnabled()
    expect(within(panel).getByRole('button', { name: '暫停' })).toBeDisabled()
    expect(within(panel).getByRole('button', { name: '繼續' })).toBeDisabled()
    expect(within(panel).getByRole('button', { name: '停止' })).toBeDisabled()
    expect(within(panel).getByLabelText('播放速度')).toBeDisabled()
    expect(within(panel).getByText('等待即時串流資料…')).toBeInTheDocument()
    // Unavailable reason is readable and never leaks token/ticket/URL.
    fns.eegStreamStart = async () => ({
      ok: false as const,
      error: { code: 'STREAM_PYTHON_MISSING', message: '缺少 Python 執行環境：找不到 .venv' }
    })
    fns.eegStreamGetStatus = async () => ({
      ok: true as const,
      data: sampleStreamStatus({
        connectionState: 'unavailable',
        sessionState: 'FAILED',
        reason: 'unavailable',
        message: '缺少 Python 執行環境：找不到 .venv'
      })
    })
    fireEvent.click(within(panel).getByRole('button', { name: '開始' }))
    await waitFor(() =>
      expect(within(panel).getAllByRole('alert').map((el) => el.textContent).join(' ')).toContain(
        '本機串流服務不可用'
      )
    )
    const unavailableAlerts = within(panel)
      .getAllByRole('alert')
      .map((el) => el.textContent)
      .join(' ')
    expect(unavailableAlerts).toContain('找不到 .venv')
    expect(unavailableAlerts).toContain('既有離線 EEG 仍可使用')
    expect(within(panel).getByRole('button', { name: '開始' })).toBeEnabled()
    expect(within(main).getByRole('heading', { name: '尚未開啟 EEG 檔案' })).toBeInTheDocument()
    const panelText = panel.textContent ?? ''
    for (const forbidden of ['token', 'ticket', '127.0.0.1', 'ws://', 'http://']) {
      expect(panelText.toLowerCase()).not.toContain(forbidden)
    }

    // Command failure uses authoritative getStatus and does not fabricate paused.
    fns.eegStreamStart = async () => ({ ok: true as const, data: sessionStatus() })
    fireEvent.click(within(panel).getByRole('button', { name: '開始' }))
    await waitFor(() => expect(within(panel).getByRole('status')).toHaveTextContent('播放中'))
    fns.eegStreamPause = async () => ({
      ok: false as const,
      error: { code: 'COMMAND_REJECTED', message: '目前狀態不可暫停' }
    })
    fns.eegStreamGetStatus = async () => ({
      ok: true as const,
      data: sessionStatus({ sessionState: 'RUNNING', connectionState: 'connected' })
    })
    fireEvent.click(within(panel).getByRole('button', { name: '暫停' }))
    await waitFor(() =>
      expect(within(panel).getAllByRole('alert').map((el) => el.textContent).join(' ')).toContain(
        '目前狀態不可暫停'
      )
    )
    expect(within(panel).getByRole('status')).toHaveTextContent('播放中')
    expect(within(panel).getByRole('status')).not.toHaveTextContent('已暫停')
    expect(useStreamStore.getState().sessionState).toBe('RUNNING')
    expect(within(panel).getByRole('button', { name: '暫停' })).toBeEnabled()
    expect(within(panel).getByRole('button', { name: '繼續' })).toBeDisabled()
  })

  it('panel canvas draws 4 non-overlapping channels, labels, DPI backing store, sample-time window and controls', async () => {
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true, writable: true })
    const { mia, fns, panel } = await setupRunning()
    canvasMock.calls.length = 0
    canvasMock.fillTexts.length = 0
    act(() => {
      mia.emitStreamChunk(chunk(0))
      mia.emitStreamChunk(chunk(1))
    })
    await waitFor(() => expect(canvasMock.fillTexts).toContain('Fz'))
    const canvas = within(panel).getByRole('img', { name: '即時串流波形畫布' }) as HTMLCanvasElement
    expect(canvas.width).toBe(1600)
    expect(canvas.height).toBe((4 * 64 + 16) * 2)
    expect(canvas.style.width).toBe('800px')
    expect(canvas.style.height).toBe(`${4 * 64 + 16}px`)
    for (const label of ['Fz', 'Cz', 'Pz', 'Oz']) {
      expect(canvasMock.fillTexts).toContain(label)
    }
    expect(canvas.dataset.drawnChunks).toBe('2')
    expect(canvas.dataset.windowEndSample).toBe('64')
    expect(Number(canvas.dataset.windowStartSample)).toBe(0)
    // Metrics region updates with totals and counters.
    const metrics = within(panel).getByLabelText('即時串流監控')
    expect(metrics).toHaveTextContent('totalChunks／totalSamples')
    expect(metrics).toHaveTextContent('80／2560')
    expect(metrics).toHaveTextContent('2／64')
    expect(metrics).toHaveTextContent('2')
    expect(within(panel).getByRole('status')).toHaveTextContent('播放中')

    // Speed control only changes speed value.
    fns.eegStreamSetSpeed = async (_speed: number) => ({
      ok: true as const,
      data: sessionStatus({ speed: 4 })
    })
    fireEvent.change(within(panel).getByLabelText('播放速度'), { target: { value: '4' } })
    await waitFor(() => expect(within(panel).getByLabelText('播放速度')).toHaveValue('4'))
    expect(within(panel).getByLabelText('即時串流監控')).toHaveTextContent('4×')
    // Canvas time window stays sample-index based at 256 Hz when speed changes.
    expect((within(panel).getByRole('img', { name: '即時串流波形畫布' }) as HTMLCanvasElement).dataset.windowEndSample).toBe('64')

    // Pause -> confirmed paused disables pause, enables resume.
    fns.eegStreamPause = async () => ({
      ok: true as const,
      data: sessionStatus({ sessionState: 'PAUSED', userPauseIntent: true, reason: 'user', speed: 4 })
    })
    fireEvent.click(within(panel).getByRole('button', { name: '暫停' }))
    await waitFor(() => expect(within(panel).getByRole('status')).toHaveTextContent('已暫停'))
    expect(within(panel).getByRole('button', { name: '暫停' })).toBeDisabled()
    expect(within(panel).getByRole('button', { name: '繼續' })).toBeEnabled()
    expect(within(panel).getByLabelText('播放速度')).toBeEnabled()

    // Resume -> running; Stop -> stopped and Start re-enabled.
    fns.eegStreamResume = async () => ({
      ok: true as const,
      data: sessionStatus({ sessionState: 'RUNNING', userPauseIntent: false, speed: 4 })
    })
    fireEvent.click(within(panel).getByRole('button', { name: '繼續' }))
    await waitFor(() => expect(within(panel).getByRole('status')).toHaveTextContent('播放中'))
    fns.eegStreamStop = async () => ({
      ok: true as const,
      data: sessionStatus({
        connectionState: 'stopped',
        sessionState: 'STOPPED',
        reason: 'user',
        speed: 4
      })
    })
    fireEvent.click(within(panel).getByRole('button', { name: '停止' }))
    await waitFor(() => expect(within(panel).getByRole('status')).toHaveTextContent('已停止'))
    expect(within(panel).getByRole('button', { name: '開始' })).toBeEnabled()
    expect(within(panel).getByRole('button', { name: '停止' })).toBeDisabled()
  })

  it('canvas gap_break breaks waveform at sequence gaps without connecting or interpolating and shows gap marker', () => {
    const mock = createCanvasMock()
    const base = chunk(9)
    const next = chunk(12)
    const zeroSamples = Array.from({ length: 4 }, () => Array.from({ length: 32 }, () => 0))
    const result = drawEegStreamWaveforms(mock.ctx, {
      width: 800,
      height: 272,
      dpr: 1,
      chunks: [
        { ...base, samples: zeroSamples },
        { ...next, samples: zeroSamples }
      ],
      channelNames: ['Fz', 'Cz', 'Pz', 'Oz'],
      samplingRate: 256,
      windowSec: 4,
      amplitudeUv: 20,
      gaps: [{ afterSequence: 9, beforeSequence: 12, missingCount: 2 }]
    })
    expect(result.gapMarkers).toHaveLength(1)
    expect(result.gapMarkers[0]).toMatchObject({
      afterSequence: 9,
      beforeSequence: 12,
      missingCount: 2
    })
    // 4 rows x 2 disconnected chunks => 8 stroked segments.
    expect(result.strokeSegments).toBe(8)
    expect(mock.fillTexts).toContain('缺口')
    // First point of seq 12 is a new subpath (moveTo), never a line connecting
    // the last sample of seq 9 to the first sample of seq 12.
    const t0 = 0
    const t1 = (12 * 32 + 32) / 256
    const expectedX = 104 + ((12 * 32) / 256 / (t1 - t0)) * (800 - 104 - 12)
    const newSubpath = mock.calls.some(
      (call) =>
        call.method === 'moveTo' &&
        Math.abs(Number(call.args[0]) - expectedX) < 0.01 &&
        Math.abs(Number(call.args[1]) - 40) < 0.01
    )
    expect(newSubpath).toBe(true)
    // No lineTo directly connecting seq 9 last sample (sample 319) to seq 12 first sample (384).
    const x9Last = 104 + ((9 * 32 + 31) / 256 / (t1 - t0)) * (800 - 104 - 12)
    const broken = mock.calls.some(
      (call) =>
        call.method === 'lineTo' &&
        Math.abs(Number(call.args[0]) - expectedX) < 0.01 &&
        Math.abs(Number(call.args[1]) - 40) < 0.01 &&
        x9Last < expectedX
    )
    expect(broken).toBe(false)
  })

  it('panel canvas marks gap and warns on dropped/proxyDropped/missed metrics', async () => {
    const { mia, panel } = await setupRunning()
    act(() => {
      mia.emitStreamStatus(
        sessionStatus({
          droppedChunks: 2,
          droppedSamples: 64,
          proxyDroppedChunks: 1,
          proxyDroppedSamples: 32,
          missedChunks: 3,
          duplicateChunks: 1
        })
      )
    })
    await waitFor(() => expect(within(panel).getByText(/資料丟棄／序列缺口/)).toBeInTheDocument())
    const metrics = within(panel).getByLabelText('即時串流監控')
    expect(metrics).toHaveTextContent('2／64')
    expect(metrics).toHaveTextContent('1／32')
    expect(metrics).toHaveTextContent('3／1')
    canvasMock.fillTexts.length = 0
    act(() => {
      mia.emitStreamChunk(chunk(9))
      mia.emitStreamChunk(chunk(12))
    })
    await waitFor(() =>
      expect(
        Number(
          (within(panel).getByRole('img', { name: '即時串流波形畫布' }) as HTMLCanvasElement).dataset
            .gapMarkers
        )
      ).toBeGreaterThanOrEqual(1)
    )
    expect(canvasMock.fillTexts).toContain('缺口')
    expect(within(panel).getByText(/波形已於缺口處中斷/)).toBeInTheDocument()
  })

  it('tail_loss terminal status warns 串流不完整／尾段遺失 and never claims complete playback', async () => {
    const { mia, panel } = await setupRunning()
    act(() => {
      mia.emitStreamChunk(chunk(0))
      mia.emitStreamChunk(chunk(1))
      mia.emitStreamChunk(chunk(2))
    })
    await waitFor(() => expect(useStreamStore.getState().receivedChunks).toBe(3))
    act(() => {
      mia.emitStreamStatus(
        sessionStatus({
          connectionState: 'stopped',
          sessionState: 'STOPPED',
          reason: 'end_of_file',
          totalChunks: 80,
          totalSamples: 2560,
          missingTailChunks: 0,
          incomplete: false
        })
      )
    })
    await waitFor(() =>
      expect(within(panel).getByText(/串流不完整／尾段遺失/)).toBeInTheDocument()
    )
    const alert = within(panel).getByText(/串流不完整／尾段遺失/)
    expect(alert.textContent).toContain('3／80')
    expect(alert.textContent).toContain('尾段遺失 77 筆')
    const panelText = panel.textContent ?? ''
    expect(panelText).not.toContain('完整播畢')
    expect(panelText).not.toContain('串流已完整結束')
    expect(within(panel).getByLabelText('即時串流監控')).toHaveTextContent('true（不完整）')
    expect(within(panel).getByLabelText('即時串流監控')).toHaveTextContent('77')
  })

  it('reconnect_pause keeps Pause/Stop available, records pause intent immediately and does not fake paused before ack', async () => {
    const { mia, fns, panel } = await setupRunning()
    act(() => {
      mia.emitStreamStatus(
        sessionStatus({
          connectionState: 'reconnecting',
          sessionState: 'PAUSED',
          reason: 'disconnected',
          userPauseIntent: false,
          pausePending: false
        })
      )
    })
    await waitFor(() => expect(within(panel).getByRole('status')).toHaveTextContent('重連中'))
    expect(within(panel).getByText(/重新連線/)).toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: '暫停' })).toBeEnabled()
    expect(within(panel).getByRole('button', { name: '停止' })).toBeEnabled()
    expect(within(panel).getByRole('button', { name: '繼續' })).toBeDisabled()
    expect(within(panel).getByLabelText('播放速度')).toBeDisabled()
    // Live region must not claim confirmed 已暫停 during reconnect.
    expect(within(panel).getByRole('status')).not.toHaveTextContent('已暫停')

    fns.eegStreamPause = async () => ({
      ok: true as const,
      data: sessionStatus({
        connectionState: 'reconnecting',
        sessionState: 'PAUSED',
        reason: 'disconnected',
        userPauseIntent: true,
        pausePending: true
      })
    })
    fireEvent.click(within(panel).getByRole('button', { name: '暫停' }))
    await waitFor(() => expect(useStreamStore.getState().userPauseIntent).toBe(true))
    expect(useStreamStore.getState().pausePending).toBe(true)
    const statusText = within(panel).getByRole('status').textContent ?? ''
    expect(statusText).toContain('重連中')
    expect(statusText).toContain('等待')
    expect(statusText).not.toContain('已暫停')
    expect(within(panel).getByRole('button', { name: '暫停' })).toBeDisabled()
    expect(within(panel).getByRole('button', { name: '停止' })).toBeEnabled()
    // Server confirms after reconnect: only now display 已暫停 and enable Resume.
    act(() => {
      mia.emitStreamStatus(
        sessionStatus({
          connectionState: 'connected',
          sessionState: 'PAUSED',
          reason: 'user',
          userPauseIntent: true,
          pausePending: false
        })
      )
    })
    await waitFor(() => expect(within(panel).getByRole('status')).toHaveTextContent('已暫停'))
    expect(within(panel).getByRole('button', { name: '繼續' })).toBeEnabled()
    fns.eegStreamResume = async () => ({
      ok: true as const,
      data: sessionStatus({ sessionState: 'RUNNING', userPauseIntent: false })
    })
    fireEvent.click(within(panel).getByRole('button', { name: '繼續' }))
    await waitFor(() => expect(within(panel).getByRole('status')).toHaveTextContent('播放中'))
    expect(useStreamStore.getState().userPauseIntent).toBe(false)
  })

  it('stale guidance requires explicit restart and keeps Stop available', async () => {
    const { mia, panel } = await setupRunning()
    act(() => {
      mia.emitStreamStatus(
        sessionStatus({
          connectionState: 'stale',
          sessionState: 'FAILED',
          reason: 'stale',
          message: '本機串流服務已重新啟動（server_instance_id 已變更），請重新開始'
        })
      )
    })
    await waitFor(() =>
      expect(within(panel).getByText(/本機串流服務已重新啟動或工作階段已失效/)).toBeInTheDocument()
    )
    expect(within(panel).getByRole('button', { name: '開始' })).toBeEnabled()
    expect(within(panel).getByRole('button', { name: '暫停' })).toBeDisabled()
    expect(within(panel).getByRole('button', { name: '繼續' })).toBeDisabled()
    expect(within(panel).getByRole('button', { name: '停止' })).toBeEnabled()
  })
})

describe('renderer streaming cleanup, StrictMode and non-regression', () => {
  it('cleanup StrictMode remount does not duplicate samples or leak IPC listeners and terminal status cancels subscriptions', async () => {
    const mia = createMockMia()
    const fns = mockFns(mia.api)
    const status = sessionStatus()
    fns.eegStreamStart = async () => ({ ok: true as const, data: status })
    installMia(mia.api)
    let activeChunk = 0
    let activeStatus = 0
    let totalSubscriptions = 0
    const originalChunk = mia.api.eegStream.onChunk
    const originalStatus = mia.api.eegStream.onStatus
    mia.api.eegStream.onChunk = vi.fn((callback) => {
      totalSubscriptions++
      activeChunk++
      const off = originalChunk(callback)
      let done = false
      return () => {
        if (done) return
        done = true
        activeChunk--
        off()
      }
    }) as typeof mia.api.eegStream.onChunk
    mia.api.eegStream.onStatus = vi.fn((callback) => {
      totalSubscriptions++
      activeStatus++
      const off = originalStatus(callback)
      let done = false
      return () => {
        if (done) return
        done = true
        activeStatus--
        off()
      }
    }) as typeof mia.api.eegStream.onStatus
    const rendered = render(
      <StrictMode>
        <EegStreamPanel />
      </StrictMode>
    )
    await waitFor(() => expect(screen.getByRole('region', { name: '即時 EEG 串流面板' })).toBeInTheDocument())
    expect(activeChunk).toBe(1)
    expect(activeStatus).toBe(1)
    expect(totalSubscriptions).toBeGreaterThanOrEqual(2)
    fireEvent.click(screen.getByRole('button', { name: '開始' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('播放中'))
    act(() => {
      mia.emitStreamChunk(chunk(0))
    })
    expect(useStreamStore.getState().receivedChunks).toBe(1)
    // StrictMode did not duplicate chunk application.
    expect(useStreamStore.getState().chunks).toHaveLength(1)
    // Terminal status cancels IPC subscriptions while keeping final state.
    act(() => {
      mia.emitStreamStatus(
        sessionStatus({
          connectionState: 'stopped',
          sessionState: 'STOPPED',
          reason: 'end_of_file',
          totalChunks: 80,
          incomplete: true,
          missingTailChunks: 79
        })
      )
    })
    expect(activeChunk).toBe(0)
    expect(activeStatus).toBe(0)
    const finalChunks = useStreamStore.getState().receivedChunks
    act(() => {
      mia.emitStreamChunk(chunk(1))
    })
    expect(useStreamStore.getState().receivedChunks).toBe(finalChunks)
    // Unmount resets store state and leaves no active listeners.
    rendered.unmount()
    expect(activeChunk).toBe(0)
    expect(activeStatus).toBe(0)
    expect(useStreamStore.getState().receivedChunks).toBe(0)
    expect(useStreamStore.getState().sessionId).toBeNull()
  })

  it('entering and stopping live stream does not clear existing offline EEG files, channels, range or PSD', async () => {
    const mia = createMockMia()
    const fns = mockFns(mia.api)
    const meta = sampleEegMeta({ fileId: 'offline-1', path: '/tmp/offline.edf', name: 'offline.edf' })
    fns.eegLoad = async () => ({ ok: true as const, data: meta })
    fns.eegStreamStart = async () => ({ ok: true as const, data: sessionStatus() })
    fns.eegStreamStop = async () => ({
      ok: true as const,
      data: sessionStatus({
        connectionState: 'stopped',
        sessionState: 'STOPPED',
        reason: 'user'
      })
    })
    installMia(mia.api)
    const { main, panel } = await renderEeg()
    fns.eegSignal = async (request: import('../../src/shared/types').EegSignalRequest) => ({
      ok: true as const,
      data: sampleEegSignal(request)
    })
    fns.eegPsd = async (fileId: string, channel: string) => ({
      ok: true as const,
      data: samplePsd(fileId, channel)
    })
    // Open offline EEG through the existing T0 button flow.
    const locations = (window as unknown as { mia?: unknown }).mia
    void locations
    const sampleButton = within(main).getByRole('button', { name: /載入 T0 合成 EEG/ })
    if (!sampleButton.hasAttribute('disabled')) {
      fireEvent.click(sampleButton)
    } else {
      fireEvent.click(within(main).getByRole('button', { name: '開啟 EEG 檔案' }))
      // pickFile returns null by default, so directly set store state through loadPath mock path.
      await act(async () => {
        await useEegStore.getState().loadPath(meta.path)
      })
    }
    await waitFor(() => expect(useEegStore.getState().files).toHaveLength(1))
    await waitFor(() => expect(useEegStore.getState().psd).not.toBeNull())
    // Adjust time range and channel selection.
    act(() => {
      useEegStore.getState().setWindowSec(4)
      useEegStore.getState().setT0(1)
      useEegStore.getState().toggleChannel('Cz')
    })
    await waitFor(() => {
      const sig = useEegStore.getState().signal
      expect(sig?.t0).toBe(1)
      expect(sig?.channels.map((c) => c.channel)).toEqual(['Fz', 'Pz'])
    })
    const before = useEegStore.getState()
    const offlineSnapshot = {
      files: before.files,
      activeFileId: before.activeFileId,
      visibleChannels: before.visibleChannels,
      t0: before.t0,
      windowSec: before.windowSec,
      psd: before.psd,
      signal: before.signal
    }
    expect(offlineSnapshot.activeFileId).toBe('offline-1')
    // Enter live stream panel and run/stop it.
    fireEvent.click(within(panel).getByRole('button', { name: '開始' }))
    await waitFor(() => expect(within(panel).getByRole('status')).toHaveTextContent('播放中'))
    act(() => {
      mia.emitStreamChunk(chunk(0))
    })
    fireEvent.click(within(panel).getByRole('button', { name: '停止' }))
    await waitFor(() => expect(within(panel).getByRole('status')).toHaveTextContent('已停止'))
    const after = useEegStore.getState()
    expect(after.files).toBe(offlineSnapshot.files)
    expect(after.activeFileId).toBe('offline-1')
    expect(after.visibleChannels).toEqual(offlineSnapshot.visibleChannels)
    expect(after.t0).toBe(offlineSnapshot.t0)
    expect(after.windowSec).toBe(offlineSnapshot.windowSec)
    expect(after.psd).toBe(offlineSnapshot.psd)
    expect(after.signal).toBe(offlineSnapshot.signal)
    expect(within(main).getByRole('region', { name: 'EEG 波形檢視器' })).toBeInTheDocument()
  })
})

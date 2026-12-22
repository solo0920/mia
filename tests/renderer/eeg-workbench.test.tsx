// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import {
  openEegForViewing,
  resetEegWorkbenchStoreForTests,
  useEegWorkbenchStore
} from '../../src/renderer/src/store/eeg-workbench-store'
import { useLibraryStore } from '../../src/renderer/src/store/library-store'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import {
  attachStreamListeners,
  deriveStreamIndicator,
  isStreamListening,
  STREAM_INDICATOR_LABELS,
  useStreamStore,
  type StreamIndicatorState,
  type StreamStoreState
} from '../../src/renderer/src/store/stream-store'
import { clickNav, renderHydratedApp } from './helpers/app'
import {
  createMockMia,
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
  uninstallCanvasMock,
  type MockCanvasContext
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

let canvasMock: MockCanvasContext

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  canvasMock = installCanvasMock()
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
  resetAllStores()
})

async function renderEegWorkbench() {
  const controller = createMockMia()
  installMia(controller.api)
  await renderHydratedApp()
  clickNav('EEG')
  const main = document.querySelector('[data-module="eeg"]') as HTMLElement
  await waitFor(() => expect(main).not.toHaveAttribute('hidden'))
  return { controller, main }
}

describe('EEG workbench store', () => {
  it('defaults to file-viewer, switches tabs, resets, and ignores persistence', () => {
    const storageSet = window.localStorage.setItem
    let storageCalls = 0
    window.localStorage.setItem = (...args: Parameters<typeof storageSet>) => {
      storageCalls += 1
      storageSet.apply(window.localStorage, args)
    }
    try {
      expect(useEegWorkbenchStore.getState().tab).toBe('file-viewer')
      expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('waveform')
      useEegWorkbenchStore.getState().setTab('live-stream')
      expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
      useEegWorkbenchStore.getState().showFileViewer()
      expect(useEegWorkbenchStore.getState().tab).toBe('file-viewer')
      useEegWorkbenchStore.getState().setFileViewerMode('analysis')
      useEegWorkbenchStore.getState().showLiveStream()
      useEegWorkbenchStore.getState().resetFileViewerToWaveform()
      expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('waveform')
      resetEegWorkbenchStoreForTests()
      expect(useEegWorkbenchStore.getState().tab).toBe('file-viewer')
      expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('waveform')
      expect(useEegWorkbenchStore.getState().openCompletionSeq).toBe(0)
      expect(storageCalls).toBe(0)
    } finally {
      window.localStorage.setItem = storageSet
    }
  })

  it('recreating the store starts from the default file-viewer tab', async () => {
    useEegWorkbenchStore.getState().setTab('live-stream')
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
    resetEegWorkbenchStoreForTests()
    const recreated = useEegWorkbenchStore.getState()
    expect(recreated.tab).toBe('file-viewer')
    // The exported action is wired to the workbench store.
    expect(typeof openEegForViewing).toBe('function')
    installMia({
      eeg: {
        pickFile: async () => ({ ok: true, data: null })
      }
    } as never)
    expect(await openEegForViewing({ kind: 'dialog' })).toBe(false)
  })
})

describe('EEG workbench root tabs', () => {
  it('defaults to file-viewer and supports click and keyboard tab switching with ARIA relationships', async () => {
    const { main } = await renderEegWorkbench()
    const tablist = within(main).getByRole('tablist', { name: 'EEG 工作台頁籤' })
    const fileTab = within(tablist).getByRole('tab', { name: '檔案檢視' })
    const liveTab = within(tablist).getByRole('tab', { name: '即時串流' })
    expect(fileTab).toHaveAttribute('aria-selected', 'true')
    expect(fileTab).toHaveAttribute('tabindex', '0')
    expect(liveTab).toHaveAttribute('aria-selected', 'false')
    expect(liveTab).toHaveAttribute('tabindex', '-1')
    const filePanel = within(main).getByRole('tabpanel', { name: '檔案檢視' })
    const livePanel = document.getElementById('eeg-panel-live-stream') as HTMLElement
    expect(fileTab).toHaveAttribute('aria-controls', filePanel.id)
    expect(liveTab).toHaveAttribute('aria-controls', livePanel.id)
    expect(filePanel).toHaveAttribute('aria-labelledby', fileTab.id)
    expect(livePanel).toHaveAttribute('aria-labelledby', liveTab.id)
    expect(filePanel).not.toHaveAttribute('hidden')
    expect(livePanel).toHaveAttribute('hidden')

    fireEvent.click(liveTab)
    expect(liveTab).toHaveAttribute('aria-selected', 'true')
    expect(liveTab).toHaveAttribute('tabindex', '0')
    expect(fileTab).toHaveAttribute('tabindex', '-1')
    expect(livePanel).not.toHaveAttribute('hidden')
    expect(filePanel).toHaveAttribute('hidden')

    fireEvent.keyDown(liveTab, { key: 'ArrowLeft' })
    expect(fileTab).toHaveAttribute('aria-selected', 'true')
    expect(document.activeElement).toBe(fileTab)
    fireEvent.keyDown(fileTab, { key: 'End' })
    expect(liveTab).toHaveAttribute('aria-selected', 'true')
    expect(document.activeElement).toBe(liveTab)
    fireEvent.keyDown(liveTab, { key: 'Home' })
    expect(fileTab).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(fileTab, { key: 'ArrowRight' })
    expect(liveTab).toHaveAttribute('aria-selected', 'true')
  })

  it('keeps the analysis foundation inner entry inside the file-viewer panel with only two root tabs', async () => {
    const { main } = await renderEegWorkbench()
    const rootTablist = within(main).getByRole('tablist', { name: 'EEG 工作台頁籤' })
    expect(within(rootTablist).getAllByRole('tab')).toHaveLength(2)
    const filePanel = within(main).getByRole('tabpanel', { name: '檔案檢視' })
    const analysisTab = within(filePanel).getByRole('tab', { name: '分析工作台' })
    expect(analysisTab).toBeInTheDocument()
    expect(within(main).getAllByRole('tab', { name: '分析工作台' })).toHaveLength(1)
    fireEvent.click(analysisTab)
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('analysis')
    expect(within(filePanel).getByRole('heading', { name: 'EEG 分析工作台' })).toBeInTheDocument()
    // Root tabs remain only file-viewer and live-stream.
    expect(within(rootTablist).queryByRole('tab', { name: '分析工作台' })).toBeNull()
    expect(useAppStore.getState().activeModule).toBe('eeg')
  })
})

describe('EEG workbench keep-alive and hidden isolation', () => {
  it('keeps both panels mounted, isolates the inactive panel, moves focus, and never remounts or resets the stream panel', async () => {
    const { controller, main } = await renderEegWorkbench()
    const filePanel = document.getElementById('eeg-panel-file-viewer') as HTMLElement
    const livePanel = document.getElementById('eeg-panel-live-stream') as HTMLElement
    const liveTab = within(main).getByRole('tab', { name: '即時串流' })
    const fileTab = within(main).getByRole('tab', { name: '檔案檢視' })

    // Both panels are mounted from the start; inactive live panel is hidden/inert/aria-hidden.
    expect(filePanel).toBeInTheDocument()
    expect(livePanel).toBeInTheDocument()
    expect(livePanel).toHaveAttribute('hidden')
    expect(livePanel).toHaveAttribute('inert')
    expect(livePanel).toHaveAttribute('aria-hidden', 'true')
    expect(filePanel).not.toHaveAttribute('hidden')
    expect(filePanel).not.toHaveAttribute('inert')
    expect(filePanel).toHaveAttribute('aria-hidden', 'false')
    expect(within(main).getAllByRole('tabpanel')).toHaveLength(1)

    const streamRegion = within(livePanel).getByRole('region', {
      name: '即時 EEG 串流面板',
      hidden: true
    })
    expect(streamRegion).toBeInTheDocument()
    const stopSpy = controller.api.eegStream.stop as unknown as ReturnType<typeof vi.fn>
    const startSpy = controller.api.eegStream.start as unknown as ReturnType<typeof vi.fn>
    const onChunkSpy = controller.api.eegStream.onChunk as unknown as ReturnType<typeof vi.fn>
    const onStatusSpy = controller.api.eegStream.onStatus as unknown as ReturnType<typeof vi.fn>
    const chunkSubscriptions = onChunkSpy.mock.calls.length
    const statusSubscriptions = onStatusSpy.mock.calls.length
    expect(isStreamListening()).toBe(true)

    // Focus inside the panel that is about to hide should move to the active tab.
    const focusable = within(filePanel).getByRole('button', { name: '開啟 EEG 檔案' })
    focusable.focus()
    expect(document.activeElement).toBe(focusable)
    fireEvent.click(liveTab)
    await waitFor(() => expect(livePanel).not.toHaveAttribute('hidden'))
    expect(document.activeElement).toBe(liveTab)
    expect(filePanel.contains(document.activeElement)).toBe(false)
    expect(filePanel).toHaveAttribute('inert')
    expect(filePanel).toHaveAttribute('aria-hidden', 'true')
    expect(livePanel).not.toHaveAttribute('inert')
    expect(livePanel).toHaveAttribute('aria-hidden', 'false')
    expect(within(main).getAllByRole('tabpanel')).toHaveLength(1)
    expect(within(livePanel).getByRole('region', { name: '即時 EEG 串流面板' })).toBeInTheDocument()

    fireEvent.click(fileTab)
    await waitFor(() => expect(filePanel).not.toHaveAttribute('hidden'))
    expect(document.activeElement).toBe(fileTab)
    expect(streamRegion).toBeInTheDocument()
    expect(livePanel).toHaveAttribute('hidden')
    expect(within(main).getAllByRole('tabpanel')).toHaveLength(1)

    // Tab switches never unmount/re-attach the stream panel or call start/stop.
    expect(stopSpy).not.toHaveBeenCalled()
    expect(startSpy).not.toHaveBeenCalled()
    expect(onChunkSpy.mock.calls.length).toBe(chunkSubscriptions)
    expect(onStatusSpy.mock.calls.length).toBe(statusSubscriptions)
    expect(useStreamStore.getState().sessionId).toBeNull()
    expect(useStreamStore.getState().receivedChunks).toBe(0)

    // Programmatic store tab changes also move focus out of the newly hidden panel.
    const fileTabFocus = fileTab
    fileTabFocus.focus()
    useEegWorkbenchStore.getState().showLiveStream()
    await waitFor(() => expect(document.activeElement).toBe(fileTabFocus))
    expect(livePanel).not.toHaveAttribute('hidden')
    expect(filePanel).toHaveAttribute('hidden')
  })

  it('does not reset or stop the stream when switching tabs and does not create extra listeners', async () => {
    const { controller, main } = await renderEegWorkbench()
    const liveTab = within(main).getByRole('tab', { name: '即時串流' })
    fireEvent.click(liveTab)
    useStreamStore.getState().beginStart()
    useStreamStore.getState().applyStatus({
      sessionId: 'sess-keep',
      streamId: 'stream-keep',
      connectionState: 'connected',
      sessionState: 'RUNNING',
      reason: null,
      speed: 1,
      lastSequence: null,
      nextSequence: 0,
      receivedChunks: 0,
      receivedSamples: 0,
      totalChunks: 80,
      totalSamples: 2560,
      missingTailChunks: 0,
      incomplete: false,
      droppedChunks: 0,
      droppedSamples: 0,
      proxyDroppedChunks: 0,
      proxyDroppedSamples: 0,
      missedChunks: 0,
      duplicateChunks: 0,
      lastLatencyMs: 0,
      userPauseIntent: false,
      reconnectAttempt: 0,
      pausePending: false,
      message: null
    })
    const stopSpy = controller.api.eegStream.stop as unknown as ReturnType<typeof vi.fn>
    const startSpy = controller.api.eegStream.start as unknown as ReturnType<typeof vi.fn>
    const onChunkSpy = controller.api.eegStream.onChunk as unknown as ReturnType<typeof vi.fn>
    const onStatusSpy = controller.api.eegStream.onStatus as unknown as ReturnType<typeof vi.fn>
    const subscriptions = onChunkSpy.mock.calls.length + onStatusSpy.mock.calls.length
    const before = useStreamStore.getState()

    for (let i = 0; i < 3; i += 1) {
      fireEvent.click(within(main).getByRole('tab', { name: '檔案檢視' }))
      fireEvent.click(within(main).getByRole('tab', { name: '即時串流' }))
    }
    const after = useStreamStore.getState()
    expect(after.sessionId).toBe('sess-keep')
    expect(after.streamId).toBe('stream-keep')
    expect(after.connectionState).toBe(before.connectionState)
    expect(after.sessionState).toBe('RUNNING')
    expect(stopSpy).not.toHaveBeenCalled()
    expect(startSpy).not.toHaveBeenCalled()
    expect(onChunkSpy.mock.calls.length + onStatusSpy.mock.calls.length).toBe(subscriptions)
    // Keep compat helper imported and available.
    expect(typeof attachStreamListeners).toBe('function')
    vi.clearAllMocks()
  })
})

describe('hidden live-stream canvas measurement and redraw', () => {
  it('does not measure or draw while hidden, keeps receiving chunks, and redraws at the actual width on reveal', async () => {
    const { controller, main } = await renderEegWorkbench()
    const livePanel = document.getElementById('eeg-panel-live-stream') as HTMLElement
    const wrapper = livePanel.querySelector('.eeg-stream-canvas-wrap') as HTMLElement
    const canvas = livePanel.querySelector('canvas') as HTMLCanvasElement
    const measureSpy = vi.spyOn(wrapper, 'getBoundingClientRect')
    expect(measureSpy).not.toHaveBeenCalled()
    expect(canvas.width).toBe(300)
    expect(canvas.style.width).toBe('')

    act(() => {
      useStreamStore.getState().beginStart()
      controller.emitStreamStatus(
        sampleStreamStatus({
          sessionId: 'sess-1',
          streamId: 'stream-1',
          connectionState: 'connected',
          sessionState: 'RUNNING',
          totalChunks: 80,
          totalSamples: 2560
        })
      )
    })
    const chunk = (sequence: number) =>
      sampleStreamChunk({
        session_id: 'sess-1',
        stream_id: 'stream-1',
        sequence,
        first_sample_index: sequence * 32
      })
    act(() => {
      controller.emitStreamChunk(chunk(0))
      controller.emitStreamChunk(chunk(3))
    })
    await waitFor(() => expect(useStreamStore.getState().receivedChunks).toBe(2))
    expect(useStreamStore.getState().lastSequence).toBe(3)
    expect(useStreamStore.getState().gaps).toHaveLength(1)
    expect(measureSpy).not.toHaveBeenCalled()
    expect(canvas.width).toBe(300)
    expect(canvas.style.width).toBe('')

    wrapper.getBoundingClientRect = () =>
      ({ width: 640, height: 272, top: 0, left: 0, right: 640, bottom: 272, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true, writable: true })
    const liveTab = within(main).getByRole('tab', { name: '即時串流' })
    fireEvent.click(liveTab)
    await waitFor(() => expect(canvas.style.width).toBe('640px'))
    expect(canvas.width).toBe(1280)
    expect(canvas.height).toBe((4 * 64 + 16) * 2)
    expect(canvas.dataset.drawnChunks).toBe('2')
    expect(canvas.dataset.gapMarkers).toBe('1')
    expect(canvas.dataset.windowEndSample).toBe('128')
    expect(canvas.dataset.channels).toBe('Fz,Cz,Pz,Oz')
  })
})

describe('canvas width measurement excludes wrapper borders and scrollbar', () => {
  it('uses clientWidth so the canvas never overflows its scroll container horizontally', async () => {
    const { main } = await renderEegWorkbench()
    fireEvent.click(within(main).getByRole('button', { name: '載入 T0 合成 EEG' }))
    await waitFor(() => expect(useEegStore.getState().activeFileId).not.toBeNull())

    const viewer = within(main).getByRole('region', { name: 'EEG 波形檢視器' })
    const canvasWrap = viewer.querySelector('.eeg-canvas-wrap') as HTMLElement
    const canvas = canvasWrap.querySelector('canvas') as HTMLCanvasElement
    Object.defineProperty(canvasWrap, 'clientWidth', { value: 480, configurable: true })
    canvasWrap.getBoundingClientRect = () =>
      ({ width: 500, height: 200, top: 0, left: 0, right: 500, bottom: 200, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    await waitFor(() => expect(canvas.style.width).toBe('480px'))

    const livePanel = document.getElementById('eeg-panel-live-stream') as HTMLElement
    const streamWrap = livePanel.querySelector('.eeg-stream-canvas-wrap') as HTMLElement
    const streamCanvas = streamWrap.querySelector('canvas') as HTMLCanvasElement
    Object.defineProperty(streamWrap, 'clientWidth', { value: 620, configurable: true })
    streamWrap.getBoundingClientRect = () =>
      ({ width: 640, height: 272, top: 0, left: 0, right: 640, bottom: 272, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    fireEvent.click(within(main).getByRole('tab', { name: '即時串流' }))
    await waitFor(() => expect(streamCanvas.style.width).toBe('620px'))
  })
})

describe('hidden file-viewer guard', () => {
  it('does not measure, draw, request signal, or react to shortcuts while hidden and redraws with current state on reveal', async () => {
    const { controller, main } = await renderEegWorkbench()
    const loadSpy = controller.api.eeg.load as unknown as ReturnType<typeof vi.fn>
    const signalSpy = controller.api.eeg.signal as unknown as ReturnType<typeof vi.fn>
    // Load an offline EEG file through the T0 sample button.
    fireEvent.click(within(main).getByRole('button', { name: '載入 T0 合成 EEG' }))
    await waitFor(() => expect(useEegStore.getState().activeFileId).not.toBeNull())
    const viewer = within(main).getByRole('region', { name: 'EEG 波形檢視器' })
    await waitFor(() => expect(signalSpy).toHaveBeenCalled())
    act(() => {
      useEegStore.getState().setWindowSec(4)
      useEegStore.getState().setT0(1)
      useEegStore.getState().toggleChannel('Cz')
    })
    await waitFor(() => {
      const last = signalSpy.mock.calls.at(-1)?.[0] as { t0: number; widthPx: number } | undefined
      expect(last?.t0).toBe(1)
    })
    expect(loadSpy).toHaveBeenCalled()

    const liveTab = within(main).getByRole('tab', { name: '即時串流' })
    fireEvent.click(liveTab)
    expect(viewer.closest('[role="tabpanel"]')).toHaveAttribute('hidden')
    const signalCallsHidden = signalSpy.mock.calls.length
    const canvas = viewer.querySelector('canvas') as HTMLCanvasElement
    const widthBeforeHidden = canvas.style.width
    const drawCallsBeforeHidden = canvasMock.calls.length

    // Programmatic state changes and shortcut keys while hidden do nothing to the hidden viewer.
    act(() => {
      useEegStore.getState().setT0(1.5)
    })
    fireEvent.keyDown(viewer, { key: 'ArrowRight' })
    fireEvent.keyDown(viewer, { key: '+' })
    fireEvent.keyDown(viewer, { key: '-' })
    expect(useEegStore.getState().t0).toBe(1.5)
    expect(useEegStore.getState().windowSec).toBe(4)
    expect(signalSpy.mock.calls.length).toBe(signalCallsHidden)
    expect(canvas.style.width).toBe(widthBeforeHidden)
    expect(canvasMock.calls.length).toBe(drawCallsBeforeHidden)

    // Reveal with a changed container width and DPR; viewer remeasures and redraws with current state.
    const canvasWrap = viewer.querySelector('.eeg-canvas-wrap') as HTMLElement
    canvasWrap.getBoundingClientRect = () =>
      ({ width: 500, height: 200, top: 0, left: 0, right: 500, bottom: 200, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true, writable: true })
    canvasMock.calls.length = 0
    canvasMock.fillTexts.length = 0
    fireEvent.click(within(main).getByRole('tab', { name: '檔案檢視' }))
    await waitFor(() => expect(canvas.style.width).toBe('500px'))
    expect(canvas.width).toBe(1000)
    await waitFor(() => {
      const last = signalSpy.mock.calls.at(-1)?.[0] as
        | { t0: number; t1: number; widthPx: number; channels: string[] }
        | undefined
      expect(last).toMatchObject({ t0: 1.5, t1: 5.5, widthPx: 500, channels: ['Fz', 'Pz'] })
    })
    await waitFor(() => expect(canvasMock.fillTexts).toContain('Fz'))
    expect(canvasMock.fillTexts).toContain('Pz')
    expect(canvasMock.fillTexts).not.toContain('Cz')
  })
})

describe('stream indicator selector and UI status dot', () => {
  const status = (
    overrides: Partial<Pick<StreamStoreState, 'connectionState' | 'sessionState' | 'pendingStart'>>
  ): Pick<StreamStoreState, 'connectionState' | 'sessionState' | 'pendingStart'> => ({
    connectionState: 'idle',
    sessionState: 'STOPPED',
    pendingStart: false,
    ...overrides
  })

  it('derives the six ordered states from store fields only', () => {
    expect(deriveStreamIndicator(status({ connectionState: 'connected', sessionState: 'RUNNING' }))).toBe('playing')
    expect(deriveStreamIndicator(status({ connectionState: 'connected', sessionState: 'PAUSED' }))).toBe('paused')
    expect(deriveStreamIndicator(status({ connectionState: 'reconnecting', sessionState: 'RUNNING' }))).toBe('reconnecting')
    expect(deriveStreamIndicator(status({ connectionState: 'reconnecting', sessionState: 'PAUSED', pendingStart: true }))).toBe('reconnecting')
    expect(deriveStreamIndicator(status({ connectionState: 'failed', sessionState: 'RUNNING' }))).toBe('failed')
    expect(deriveStreamIndicator(status({ connectionState: 'unavailable', sessionState: 'PAUSED' }))).toBe('failed')
    expect(deriveStreamIndicator(status({ connectionState: 'stale', sessionState: 'RUNNING' }))).toBe('failed')
    expect(deriveStreamIndicator(status({ connectionState: 'connected', sessionState: 'FAILED' }))).toBe('failed')
    expect(deriveStreamIndicator(status({ connectionState: 'connecting', sessionState: 'CREATED' }))).toBe('connecting')
    expect(deriveStreamIndicator(status({ connectionState: 'idle', sessionState: 'STOPPED', pendingStart: true }))).toBe('connecting')
    expect(deriveStreamIndicator(status({ connectionState: 'connected', sessionState: 'CREATED' }))).toBe('connecting')
    expect(deriveStreamIndicator(status({ connectionState: 'connected', sessionState: 'READY' }))).toBe('connecting')
    expect(deriveStreamIndicator(status({ connectionState: 'idle', sessionState: 'STOPPED' }))).toBe('stopped')
    expect(deriveStreamIndicator(status({ connectionState: 'stopped', sessionState: 'STOPPED' }))).toBe('stopped')
    expect(Object.keys(STREAM_INDICATOR_LABELS)).toEqual([
      'failed',
      'reconnecting',
      'paused',
      'playing',
      'connecting',
      'stopped'
    ])
  })

  it('renders status dot, data-state and readable labels in both the tab and panel for every state', async () => {
    const { main } = await renderEegWorkbench()
    const liveTab = within(main).getByRole('tab', { name: '即時串流' })
    const livePanel = document.getElementById('eeg-panel-live-stream') as HTMLElement
    const cases: Array<{
      state: StreamIndicatorState
      fields: Partial<Pick<StreamStoreState, 'connectionState' | 'sessionState' | 'pendingStart'>>
    }> = [
      { state: 'failed', fields: { connectionState: 'failed', sessionState: 'FAILED', pendingStart: false } },
      { state: 'reconnecting', fields: { connectionState: 'reconnecting', sessionState: 'RUNNING', pendingStart: false } },
      { state: 'paused', fields: { connectionState: 'connected', sessionState: 'PAUSED', pendingStart: false } },
      { state: 'playing', fields: { connectionState: 'connected', sessionState: 'RUNNING', pendingStart: false } },
      { state: 'connecting', fields: { connectionState: 'connecting', sessionState: 'CREATED', pendingStart: true } },
      { state: 'stopped', fields: { connectionState: 'idle', sessionState: 'STOPPED', pendingStart: false } }
    ]
    for (const entry of cases) {
      act(() => {
        useStreamStore.setState(entry.fields)
      })
      const label = STREAM_INDICATOR_LABELS[entry.state]
      await waitFor(() => {
        expect(within(liveTab).getByTestId('eeg-tab-stream-status')).toHaveAttribute(
          'data-state',
          entry.state
        )
        expect(within(livePanel).getByTestId('eeg-stream-status-indicator')).toHaveAttribute(
          'data-state',
          entry.state
        )
      })
      expect(within(liveTab).getByLabelText(`串流狀態：${label}`)).toBeInTheDocument()
      expect(within(livePanel).getByLabelText(`串流狀態：${label}`)).toBeInTheDocument()
      expect(within(liveTab).getByText(label)).toBeInTheDocument()
      expect(within(livePanel).getByText(`串流狀態：${label}`)).toBeInTheDocument()
    }
  })
})

describe('unified openEegForViewing routing', () => {
  function meta(path: string, fileId = 'f-opened') {
    return sampleEegMeta({ fileId, path, name: path.split('/').at(-1) ?? path })
  }

  function startOnLiveAnalysis() {
    useEegWorkbenchStore.setState({ tab: 'live-stream', fileViewerMode: 'analysis' })
    useAppStore.getState().setActiveModule('home')
  }

  it('opens via dialog, switches to file-viewer waveform, activates EEG only after success and calls pickFile once', async () => {
    const controller = createMockMia()
    const fns = mockFns(controller.api)
    fns.eegPickFile = async () => ({ ok: true as const, data: { path: '/data/dialog.edf' } })
    fns.eegLoad = async () => ({ ok: true as const, data: meta('/data/dialog.edf') })
    installMia(controller.api)
    startOnLiveAnalysis()
    const beforeSeq = useEegWorkbenchStore.getState().openCompletionSeq

    expect(await openEegForViewing({ kind: 'dialog' })).toBe(true)
    expect(controller.api.eeg.pickFile).toHaveBeenCalledTimes(1)
    expect(controller.api.eeg.load).toHaveBeenCalledTimes(1)
    expect(controller.api.eeg.load).toHaveBeenCalledWith('/data/dialog.edf')
    expect(useEegWorkbenchStore.getState().tab).toBe('file-viewer')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('waveform')
    expect(useEegWorkbenchStore.getState().openCompletionSeq).toBe(beforeSeq + 1)
    expect(useAppStore.getState().activeModule).toBe('eeg')
    expect(useEegStore.getState().activeFileId).toBe('f-opened')
  })

  it('keeps tab, inner mode and module unchanged when dialog is cancelled or fails', async () => {
    const controller = createMockMia()
    const fns = mockFns(controller.api)
    fns.eegPickFile = async () => ({ ok: true as const, data: null })
    installMia(controller.api)
    startOnLiveAnalysis()
    expect(await useEegWorkbenchStore.getState().openEegForViewing({ kind: 'dialog' })).toBe(false)
    expect(controller.api.eeg.load).not.toHaveBeenCalled()
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('analysis')
    expect(useAppStore.getState().activeModule).toBe('home')
    expect(useEegStore.getState().openError).toBeNull()

    fns.eegPickFile = async () => ({
      ok: false as const,
      error: { code: 'PICK_FAILED', message: '對話框失敗' }
    })
    expect(await openEegForViewing({ kind: 'dialog' })).toBe(false)
    expect(useEegStore.getState().openError).toBe('對話框失敗')
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('analysis')
    expect(useAppStore.getState().activeModule).toBe('home')
    expect(controller.api.eeg.pickFile).toHaveBeenCalledTimes(2)
  })

  it('handles path lists with all-fail and partial-success semantics', async () => {
    const controller = createMockMia()
    const fns = mockFns(controller.api)
    fns.eegLoad = async (path: string) => {
      if (path === '/data/good.edf') {
        return { ok: true as const, data: meta(path, 'f-good') }
      }
      return { ok: false as const, error: { code: 'LOAD_FAILED', message: '損毀檔案' } }
    }
    installMia(controller.api)
    startOnLiveAnalysis()
    expect(await openEegForViewing({ paths: ['/data/bad.edf', '/data/bad2.edf'] })).toBe(false)
    expect(controller.api.eeg.load).toHaveBeenCalledTimes(2)
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('analysis')
    expect(useAppStore.getState().activeModule).toBe('home')
    expect(useEegStore.getState().openError).toBe('損毀檔案')

    expect(
      await openEegForViewing({ kind: 'paths', paths: ['/data/bad.edf', '/data/good.edf'] })
    ).toBe(true)
    expect(useEegWorkbenchStore.getState().tab).toBe('file-viewer')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('waveform')
    expect(useAppStore.getState().activeModule).toBe('eeg')
    expect(useEegStore.getState().activeFileId).toBe('f-good')
    // Partial success still surfaces the failed item's error.
    expect(useEegStore.getState().openError).toBe('損毀檔案')
    expect(controller.api.eeg.pickFile).not.toHaveBeenCalled()
  })

  it('selects an already loaded file id without loading or opening a dialog, and rejects unknown ids', async () => {
    const controller = createMockMia()
    installMia(controller.api)
    const loadedMeta = meta('/data/loaded.edf', 'f-loaded')
    useEegStore.setState({
      files: [loadedMeta],
      activeFileId: null
    })
    startOnLiveAnalysis()
    expect(await openEegForViewing({ kind: 'file', fileId: 'missing' })).toBe(false)
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
    expect(useAppStore.getState().activeModule).toBe('home')

    expect(await openEegForViewing({ fileId: 'f-loaded' })).toBe(true)
    expect(useEegStore.getState().activeFileId).toBe('f-loaded')
    expect(controller.api.eeg.load).not.toHaveBeenCalled()
    expect(controller.api.eeg.pickFile).not.toHaveBeenCalled()
    expect(useEegWorkbenchStore.getState().tab).toBe('file-viewer')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('waveform')
    expect(useAppStore.getState().activeModule).toBe('eeg')
  })

  it('keeps low-level loadPath, loadPaths, registerFile and selectFile from touching workbench tab or inner mode', async () => {
    const controller = createMockMia()
    const fns = mockFns(controller.api)
    const first = meta('/data/first.edf', 'f-first')
    const second = meta('/data/second.edf', 'f-second')
    fns.eegLoad = async (path: string) => ({
      ok: true as const,
      data: path.includes('second') ? second : first
    })
    installMia(controller.api)
    startOnLiveAnalysis()
    const eeg = useEegStore.getState()
    expect(await eeg.loadPath(first.path)).toBe(true)
    await eeg.loadPaths(['/data/missing.edf', second.path])
    eeg.registerFile(meta('/data/third.edf', 'f-third'))
    eeg.selectFile('f-first')
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('analysis')
    expect(useAppStore.getState().activeModule).toBe('home')
    // Sample helpers remain wired for later integration tests.
    expect(sampleEegSignal({ fileId: 'f', t0: 0, t1: 1, widthPx: 10, channels: [] })).toBeTruthy()
    expect(samplePsd('f', 'Fz')).toBeTruthy()
    expect(useLibraryStore.getState().pickerOpen).toBe(false)
  })
})

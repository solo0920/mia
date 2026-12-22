// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EEG_DEFAULT_ROW_HEIGHT,
  EEG_MAX_ROW_HEIGHT,
  EEG_MIN_ROW_HEIGHT,
  clampT0,
  clampWindowSec,
  useEegStore,
  visibleChannelNames
} from '../../src/renderer/src/store/eeg-store'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useEngineStore } from '../../src/renderer/src/store/engine-store'
import type { EegSignalRequest, EegSignalResult, Result } from '../../src/shared/types'
import {
  createMockMia,
  defaultAppInfo,
  defaultSnapshot,
  installMia,
  removeMia,
  sampleEegMeta,
  sampleEegSignal,
  samplePsd,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

let mia: MockMiaController
let fns: Record<string, unknown>

function install(windowSec = 5): void {
  const snapshot = defaultSnapshot()
  snapshot.settings.eegDefaultWindowSec = windowSec
  mia = createMockMia({ snapshot })
  fns = (mia.api as unknown as { __renderFns: Record<string, unknown> }).__renderFns
  useAppStore.getState().hydrate(snapshot, defaultAppInfo())
  installMia(mia.api)
}

beforeEach(() => {
  resetAllStores()
  install()
})

afterEach(() => {
  removeMia()
})

describe('EEG timeline math helpers', () => {
  it('clamps window length between 0.25s and 60s/duration and clamps t0', () => {
    expect(clampWindowSec(5, 10)).toBe(5)
    expect(clampWindowSec(0.2, 10)).toBe(0.25)
    expect(clampWindowSec(99, 10)).toBe(10)
    expect(clampWindowSec(99, 120)).toBe(60)
    expect(clampWindowSec(0, 0.5)).toBe(0.25)
    expect(clampWindowSec(Number.NaN, 10)).toBe(0.25)

    expect(clampT0(4, 5, 10)).toBe(4)
    expect(clampT0(8, 5, 10)).toBe(5)
    expect(clampT0(-3, 5, 10)).toBe(0)
    expect(clampT0(Number.NaN, 5, 10)).toBe(0)
  })

  it('lists visible channels in metadata order', () => {
    const meta = sampleEegMeta()
    expect(visibleChannelNames(meta, {})).toEqual(['Fz', 'Cz', 'Pz'])
    expect(visibleChannelNames(meta, { Fz: false, Cz: true, Pz: false })).toEqual(['Cz'])
  })
})

describe('useEegStore', () => {
  it('loads a file using the configured default window, selects first channel and requests PSD', async () => {
    const meta = sampleEegMeta({ fileId: 'f1', path: '/data/a.edf', name: 'a.edf' })
    fns.eegLoad = async () => ({ ok: true, data: meta })
    const loaded = await useEegStore.getState().loadPath('/data/a.edf')
    expect(loaded).toBe(true)

    const state = useEegStore.getState()
    expect(state.files).toHaveLength(1)
    expect(state.activeFileId).toBe('f1')
    expect(state.visibleChannels).toEqual({ Fz: true, Cz: true, Pz: true })
    expect(state.selectedChannel).toBe('Fz')
    expect(state.t0).toBe(0)
    expect(state.windowSec).toBe(5)
    expect(state.openError).toBeNull()
    expect(state.signal).toBeNull()
    expect(mia.api.eeg.load).toHaveBeenCalledWith('/data/a.edf')
    expect(mia.api.eeg.psd).toHaveBeenCalledWith('f1', 'Fz')
    expect(mia.api.settings.addRecent).toHaveBeenCalledWith({ kind: 'eeg', label: 'a.edf', path: '/data/a.edf' })
  })

  it('clamps the default window to shorter recordings', async () => {
    fns.eegLoad = async () => ({ ok: true, data: sampleEegMeta({ fileId: 'short', durationSec: 3 }) })
    await useEegStore.getState().loadPath('/data/short.edf')
    expect(useEegStore.getState().windowSec).toBe(3)
    expect(useEegStore.getState().t0).toBe(0)
  })

  it('keeps the current file when opening another file fails', async () => {
    fns.eegLoad = vi.fn(async (path: string) => {
      if (path === '/data/broken.edf') {
        return { ok: false as const, error: { code: 'LOAD_FAILED', message: 'EDF 檔案損毀' } }
      }
      return { ok: true as const, data: sampleEegMeta({ fileId: 'f1', path, name: 'a.edf' }) }
    })
    await useEegStore.getState().loadPath('/data/a.edf')
    useEegStore.getState().setT0(2)
    useEegStore.getState().toggleChannel('Fz')

    const ok = await useEegStore.getState().loadPath('/data/broken.edf')
    expect(ok).toBe(false)
    const state = useEegStore.getState()
    expect(state.openError).toBe('EDF 檔案損毀')
    expect(state.files).toHaveLength(1)
    expect(state.activeFileId).toBe('f1')
    expect(state.t0).toBe(2)
    expect(state.visibleChannels.Fz).toBe(false)
    // Engine status is refreshed after a load failure without starting it.
    expect(mia.api.eeg.getStatus).toHaveBeenCalled()
  })

  it('switches between multiple loaded files, updating channels, view and PSD', async () => {
    const f1 = sampleEegMeta({ fileId: 'f1', path: '/data/a.edf', name: 'a.edf', durationSec: 10 })
    const f2 = sampleEegMeta({
      fileId: 'f2',
      path: '/data/b.bdf',
      name: 'b.bdf',
      format: 'BDF',
      durationSec: 20,
      channels: [
        { name: 'O1', type: 'eeg', unit: 'µV' },
        { name: 'O2', type: 'eeg', unit: 'µV' }
      ],
      annotations: [],
      nAnnotations: 0
    })
    fns.eegLoad = async (path: string) => ({ ok: true, data: path === '/data/b.bdf' ? f2 : f1 })
    await useEegStore.getState().loadPath('/data/a.edf')
    await useEegStore.getState().loadPath('/data/b.bdf')
    expect(useEegStore.getState().files).toHaveLength(2)
    expect(useEegStore.getState().activeFileId).toBe('f2')
    expect(useEegStore.getState().selectedChannel).toBe('O1')

    useEegStore.getState().setAmplitudeUv(50)
    useEegStore.getState().selectFile('f1')
    let state = useEegStore.getState()
    expect(state.activeFileId).toBe('f1')
    expect(state.selectedChannel).toBe('Fz')
    expect(state.amplitudeUv).toBe(50)
    expect(state.windowSec).toBe(5)
    expect(state.psd).toBeNull()
    expect(mia.api.eeg.psd).toHaveBeenLastCalledWith('f1', 'Fz')

    useEegStore.getState().selectChannel('Cz')
    expect(useEegStore.getState().selectedChannel).toBe('Cz')
    expect(mia.api.eeg.psd).toHaveBeenLastCalledWith('f1', 'Cz')

    await vi.waitFor(() => expect(useEegStore.getState().psd?.channel).toBe('Cz'))
  })

  it('toggles channels, shows/hides all, and excludes hidden channels from signal requests', async () => {
    await useEegStore.getState().loadPath('/data/a.edf')
    useEegStore.getState().toggleChannel('Cz')
    expect(useEegStore.getState().visibleChannels).toEqual({ Fz: true, Cz: false, Pz: true })

    await useEegStore.getState().requestSignal(640)
    expect(mia.api.eeg.signal).toHaveBeenLastCalledWith({
      fileId: 'f1',
      channels: ['Fz', 'Pz'],
      t0: 0,
      t1: 5,
      widthPx: 640
    })

    useEegStore.getState().hideAllChannels()
    expect(useEegStore.getState().visibleChannels).toEqual({ Fz: false, Cz: false, Pz: false })
    const callsBefore = (mia.api.eeg.signal as unknown as ReturnType<typeof vi.fn>).mock.calls.length
    await useEegStore.getState().requestSignal(640)
    expect((mia.api.eeg.signal as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBefore)
    expect(useEegStore.getState().signal).toBeNull()

    useEegStore.getState().showAllChannels()
    expect(useEegStore.getState().visibleChannels).toEqual({ Fz: true, Cz: true, Pz: true })
  })

  it('discards stale signal and PSD responses', async () => {
    await useEegStore.getState().loadPath('/data/a.edf')
    const pending: Array<{ request: EegSignalRequest; resolve: (v: Result<EegSignalResult>) => void }> = []
    fns.eegSignal = (request: EegSignalRequest) =>
      new Promise<Result<EegSignalResult>>((resolve) => pending.push({ request, resolve }))

    const first = useEegStore.getState().requestSignal(500)
    useEegStore.getState().setWindowSec(2)
    const second = useEegStore.getState().requestSignal(500)
    expect(pending).toHaveLength(2)
    expect(pending[0]?.request.t1).toBe(5)
    expect(pending[1]?.request.t1).toBe(2)

    pending[1]!.resolve({ ok: true, data: sampleEegSignal(pending[1]!.request, 20) })
    await second
    expect(useEegStore.getState().signal?.columns).toBe(20)
    expect(useEegStore.getState().signalLoading).toBe(false)

    const stale = sampleEegSignal(pending[0]!.request, 99)
    pending[0]!.resolve({ ok: true, data: stale })
    await first
    expect(useEegStore.getState().signal?.columns).toBe(20)

    const psdPending: Array<{ fileId: string; channel: string; resolve: (v: Result<ReturnType<typeof samplePsd>>) => void }> = []
    fns.eegPsd = (fileId: string, channel: string) =>
      new Promise<Result<ReturnType<typeof samplePsd>>>((resolve) =>
        psdPending.push({ fileId, channel, resolve })
      )
    useEegStore.getState().selectChannel('Cz')
    useEegStore.getState().selectChannel('Pz')
    expect(psdPending.map((p) => p.channel)).toEqual(['Cz', 'Pz'])
    psdPending[1]!.resolve({ ok: true, data: samplePsd('f1', 'Pz', 12) })
    await vi.waitFor(() => expect(useEegStore.getState().psd?.peakFrequency).toBe(12))
    expect(useEegStore.getState().psd?.channel).toBe('Pz')
    psdPending[0]!.resolve({ ok: true, data: samplePsd('f1', 'Cz', 8) })
    await Promise.resolve()
    await Promise.resolve()
    expect(useEegStore.getState().psd?.channel).toBe('Pz')
    expect(useEegStore.getState().psd?.peakFrequency).toBe(12)
  })

  it('clamps timeline changes, pans, zooms and jumps to annotation positions', async () => {
    fns.eegLoad = async () => ({ ok: true, data: sampleEegMeta({ durationSec: 20 }) })
    await useEegStore.getState().loadPath('/data/a.edf')
    expect(useEegStore.getState().windowSec).toBe(5)

    useEegStore.getState().setWindowSec(0.1)
    expect(useEegStore.getState().windowSec).toBe(0.25)
    useEegStore.getState().setWindowSec(120)
    expect(useEegStore.getState().windowSec).toBe(20)
    expect(useEegStore.getState().t0).toBe(0)

    useEegStore.getState().setWindowSec(4)
    useEegStore.getState().setT0(18)
    expect(useEegStore.getState().t0).toBe(16)
    useEegStore.getState().jumpStart()
    expect(useEegStore.getState().t0).toBe(0)
    useEegStore.getState().jumpEnd()
    expect(useEegStore.getState().t0).toBe(16)

    useEegStore.getState().pan(-3)
    expect(useEegStore.getState().t0).toBe(13)
    useEegStore.getState().pan(100)
    expect(useEegStore.getState().t0).toBe(16)

    useEegStore.getState().zoomIn()
    expect(useEegStore.getState().windowSec).toBeCloseTo(3.2, 5)
    expect(useEegStore.getState().t0).toBe(16)
    useEegStore.getState().zoomOut()
    expect(useEegStore.getState().windowSec).toBeCloseTo(4, 5)

    useEegStore.getState().jumpToAnnotation(12)
    expect(useEegStore.getState().t0).toBe(10)
    useEegStore.getState().jumpToAnnotation(1)
    expect(useEegStore.getState().t0).toBe(0)
    useEegStore.getState().jumpToAnnotation(19.9)
    expect(useEegStore.getState().t0).toBe(16)

    useEegStore.getState().setT0(10)
    useEegStore.getState().setWindowSec(1)
    expect(useEegStore.getState().t0).toBe(10)
    expect(useEegStore.getState().windowSec).toBe(1)
  })

  it('zooms and pans a one-second recording below its full length', async () => {
    fns.eegLoad = async () => ({
      ok: true,
      data: sampleEegMeta({ durationSec: 1, sfreq: 16, nChannels: 1, channels: [{ name: 'EEG1', type: 'eeg', unit: 'µV' }] })
    })
    await useEegStore.getState().loadPath('/data/t0.edf')
    expect(useEegStore.getState().windowSec).toBe(1)

    useEegStore.getState().zoomIn()
    expect(useEegStore.getState().windowSec).toBeCloseTo(0.8, 5)
    expect(useEegStore.getState().t0).toBe(0)
    useEegStore.getState().jumpEnd()
    expect(useEegStore.getState().t0).toBeCloseTo(0.2, 5)
    useEegStore.getState().jumpStart()
    expect(useEegStore.getState().t0).toBe(0)
    useEegStore.getState().pan(0.3)
    expect(useEegStore.getState().t0).toBeCloseTo(0.2, 5)
    useEegStore.getState().zoomOut()
    expect(useEegStore.getState().windowSec).toBe(1)
    expect(useEegStore.getState().t0).toBe(0)
    useEegStore.getState().setWindowSec(0.1)
    expect(useEegStore.getState().windowSec).toBe(0.25)
  })

  it('stores PSD errors without clearing signal data', async () => {
    fns.eegPsd = async () => ({ ok: false, error: { code: 'PSD_FAILED', message: '頻譜失敗' } })
    fns.eegLoad = async () => ({ ok: true, data: sampleEegMeta() })
    fns.eegSignal = async (request: EegSignalRequest) => ({ ok: true, data: sampleEegSignal(request) })
    await useEegStore.getState().loadPath('/data/a.edf')
    await vi.waitFor(() => expect(useEegStore.getState().psdError).toBe('頻譜失敗'))
    await useEegStore.getState().requestSignal(800)
    expect(useEegStore.getState().signal?.fileId).toBe('f1')
    expect(useEegStore.getState().psdError).toBe('頻譜失敗')
  })

  it('clamps and rounds the shared channel row height', () => {
    expect(useEegStore.getState().rowHeight).toBe(EEG_DEFAULT_ROW_HEIGHT)
    useEegStore.getState().setRowHeight(84)
    expect(useEegStore.getState().rowHeight).toBe(84)
    useEegStore.getState().setRowHeight(5)
    expect(useEegStore.getState().rowHeight).toBe(EEG_MIN_ROW_HEIGHT)
    useEegStore.getState().setRowHeight(999)
    expect(useEegStore.getState().rowHeight).toBe(EEG_MAX_ROW_HEIGHT)
    useEegStore.getState().setRowHeight(63.6)
    expect(useEegStore.getState().rowHeight).toBe(64)
    useEegStore.getState().setRowHeight(Number.NaN)
    expect(useEegStore.getState().rowHeight).toBe(64)
  })

  it('stores engine status from bridge events', () => {
    useEngineStore.getState().setStatus({ state: 'ready', mneVersion: '1.13.2' })
    expect(useEngineStore.getState().status.mneVersion).toBe('1.13.2')
  })
})

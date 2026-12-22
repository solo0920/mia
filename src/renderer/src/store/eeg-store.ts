import { create } from 'zustand'
import type {
  BackendEegAnalysisResult,
  EegMetadata,
  EegPsdResult,
  EegSignalResult
} from '../../../shared/types'
import { getMia } from '../lib/mia'
import { recordRecent, useAppStore } from './app-store'
import { useEngineStore } from './engine-store'

export const EEG_AMPLITUDE_OPTIONS = [10, 20, 50, 100, 200, 500]
export const EEG_AMPLITUDE_MIN = 10
export const EEG_AMPLITUDE_MAX = 500
export const EEG_AMPLITUDE_STEP = 10
export const EEG_DEFAULT_AMPLITUDE = 20
export const EEG_MIN_ROW_HEIGHT = 24
export const EEG_MAX_ROW_HEIGHT = 160
export const EEG_DEFAULT_ROW_HEIGHT = 64
export const EEG_MIN_WINDOW_SEC = 0.25
export const EEG_MAX_WINDOW_SEC = 60

export function clampWindowSec(sec: number, duration: number): number {
  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : EEG_MAX_WINDOW_SEC
  const max = Math.max(0.01, Math.min(EEG_MAX_WINDOW_SEC, safeDuration))
  const min = Math.min(EEG_MIN_WINDOW_SEC, max)
  if (!Number.isFinite(sec)) return min
  return Math.min(max, Math.max(min, sec))
}

export function clampT0(t0: number, windowSec: number, duration: number): number {
  const max = Math.max(0, duration - windowSec)
  if (!Number.isFinite(t0)) return 0
  return Math.min(max, Math.max(0, t0))
}

export function visibleChannelNames(meta: EegMetadata, visible: Record<string, boolean>): string[] {
  return meta.channels.filter((c) => visible[c.name] !== false).map((c) => c.name)
}

let signalSeq = 0
let psdSeq = 0

export interface EegState {
  files: EegMetadata[]
  activeFileId: string | null
  visibleChannels: Record<string, boolean>
  selectedChannel: string | null
  t0: number
  windowSec: number
  amplitudeUv: number
  /** Vertical height of every visible channel row in the waveform canvas. */
  rowHeight: number

  signal: EegSignalResult | null
  signalLoading: boolean
  signalError: string | null

  psd: EegPsdResult | null
  psdLoading: boolean
  psdError: string | null

  analysis: BackendEegAnalysisResult | null
  analysisLoading: boolean
  analysisError: string | null

  openError: string | null
  opening: boolean

  activeMeta(): EegMetadata | null
  defaultWindowSec(): number
  openViaDialog(): Promise<void>
  loadPath(path: string): Promise<boolean>
  loadPaths(paths: string[]): Promise<void>
  registerFile(meta: EegMetadata, activate?: boolean): void
  selectFile(fileId: string): void
  toggleChannel(name: string): void
  showAllChannels(): void
  hideAllChannels(): void
  selectChannel(name: string): void
  setAmplitudeUv(value: number): void
  setRowHeight(value: number): void
  setT0(value: number): void
  setWindowSec(value: number): void
  pan(deltaSec: number): void
  jumpStart(): void
  jumpEnd(): void
  zoomIn(): void
  zoomOut(): void
  jumpToAnnotation(onset: number): void
  requestSignal(widthPx: number): Promise<void>
  requestPsd(): Promise<void>
  runRemoteAnalysis(): Promise<void>
  dismissOpenError(): void
}

function initialViewFor(meta: EegMetadata, amplitudeUv: number): Partial<EegState> {
  const visible: Record<string, boolean> = {}
  for (const channel of meta.channels) visible[channel.name] = true
  const state = useEegStore.getState()
  const windowSec = clampWindowSec(state.defaultWindowSec(), meta.durationSec)
  return {
    activeFileId: meta.fileId,
    visibleChannels: visible,
    selectedChannel: meta.channels[0]?.name ?? null,
    t0: 0,
    windowSec,
    amplitudeUv,
    signal: null,
    signalLoading: false,
    signalError: null,
    psd: null,
    psdLoading: false,
    psdError: null,
    analysis: null,
    analysisLoading: false,
    analysisError: null
  }
}

export const useEegStore = create<EegState>((set, get) => ({
  files: [],
  activeFileId: null,
  visibleChannels: {},
  selectedChannel: null,
  t0: 0,
  windowSec: 10,
  amplitudeUv: EEG_DEFAULT_AMPLITUDE,
  rowHeight: EEG_DEFAULT_ROW_HEIGHT,
  signal: null,
  signalLoading: false,
  signalError: null,
  psd: null,
  psdLoading: false,
  psdError: null,
  analysis: null,
  analysisLoading: false,
  analysisError: null,
  openError: null,
  opening: false,

  activeMeta() {
    const id = get().activeFileId
    if (!id) return null
    return get().files.find((f) => f.fileId === id) ?? null
  },

  defaultWindowSec() {
    const snapshot = useAppStore.getState().snapshot
    const fallback = 10
    const configured = snapshot?.settings.eegDefaultWindowSec ?? fallback
    return Number.isFinite(configured) ? Math.min(60, Math.max(1, configured)) : fallback
  },

  async openViaDialog() {
    const { openEegForViewing } = await import('./eeg-workbench-store')
    await openEegForViewing({ kind: 'dialog' })
  },

  async loadPath(path) {
    const mia = getMia()
    if (!mia) return false
    const trimmed = path.trim()
    if (trimmed === '') {
      set({ openError: '檔案路徑無效' })
      return false
    }
    set({ opening: true })
    const res = await mia.eeg.load(trimmed)
    if (!res.ok) {
      set({ opening: false, openError: res.error.message })
      try {
        const status = await mia.eeg.getStatus()
        if (status.ok) useEngineStore.getState().setStatus(status.data)
      } catch {
        /* ignore status refresh failure */
      }
      return false
    }
    const meta = res.data
    const current = get()
    const existingIndex = current.files.findIndex((f) => f.path === meta.path)
    const files = [...current.files]
    if (existingIndex >= 0) files[existingIndex] = meta
    else files.push(meta)
    const view = initialViewFor(meta, current.amplitudeUv)
    set({
      files,
      ...view,
      opening: false,
      openError: null
    })
    void recordRecent('eeg', meta.name, meta.path)
    void get().requestPsd()
    return true
  },

  registerFile(meta, activate = true) {
    const current = get()
    const existingIndex = current.files.findIndex((f) => f.path === meta.path || f.fileId === meta.fileId)
    const files = [...current.files]
    if (existingIndex >= 0) files[existingIndex] = { ...files[existingIndex], ...meta }
    else files.push(meta)
    if (!activate) {
      set({ files })
      return
    }
    const view = initialViewFor(meta, current.amplitudeUv)
    set({ files, ...view, openError: null })
    void get().requestPsd()
  },

  async loadPaths(paths) {
    for (const path of paths) {
      if (path.trim() === '') continue
      await get().loadPath(path)
    }
  },

  selectFile(fileId) {
    const state = get()
    if (state.activeFileId === fileId) return
    const meta = state.files.find((f) => f.fileId === fileId)
    if (!meta) return
    const view = initialViewFor(meta, state.amplitudeUv)
    set({ ...view, openError: null })
    void get().requestPsd()
  },

  toggleChannel(name) {
    const visible = { ...get().visibleChannels }
    visible[name] = visible[name] === false
    set({ visibleChannels: visible })
  },

  showAllChannels() {
    const meta = get().activeMeta()
    const visible: Record<string, boolean> = {}
    for (const channel of meta?.channels ?? []) visible[channel.name] = true
    set({ visibleChannels: visible })
  },

  hideAllChannels() {
    const meta = get().activeMeta()
    const visible: Record<string, boolean> = {}
    for (const channel of meta?.channels ?? []) visible[channel.name] = false
    set({ visibleChannels: visible })
  },

  selectChannel(name) {
    if (get().selectedChannel === name) return
    set({ selectedChannel: name, psd: null, psdError: null })
    void get().requestPsd()
  },

  setAmplitudeUv(value) {
    if (!Number.isFinite(value) || value <= 0) return
    set({ amplitudeUv: Math.min(10000, Math.max(1, value)) })
  },

  setRowHeight(value) {
    if (!Number.isFinite(value)) return
    set({
      rowHeight: Math.min(
        EEG_MAX_ROW_HEIGHT,
        Math.max(EEG_MIN_ROW_HEIGHT, Math.round(value))
      )
    })
  },

  setT0(value) {
    const meta = get().activeMeta()
    if (!meta) return
    set({ t0: clampT0(value, get().windowSec, meta.durationSec) })
  },

  setWindowSec(value) {
    const meta = get().activeMeta()
    if (!meta) return
    const windowSec = clampWindowSec(value, meta.durationSec)
    set({ windowSec, t0: clampT0(get().t0, windowSec, meta.durationSec) })
  },

  pan(deltaSec) {
    const meta = get().activeMeta()
    if (!meta) return
    set({ t0: clampT0(get().t0 + deltaSec, get().windowSec, meta.durationSec) })
  },

  jumpStart() {
    set({ t0: 0 })
  },

  jumpEnd() {
    const meta = get().activeMeta()
    if (!meta) return
    set({ t0: Math.max(0, meta.durationSec - get().windowSec) })
  },

  zoomIn() {
    const meta = get().activeMeta()
    if (!meta) return
    const windowSec = clampWindowSec(get().windowSec * 0.8, meta.durationSec)
    set({ windowSec, t0: clampT0(get().t0, windowSec, meta.durationSec) })
  },

  zoomOut() {
    const meta = get().activeMeta()
    if (!meta) return
    const windowSec = clampWindowSec(get().windowSec * 1.25, meta.durationSec)
    set({ windowSec, t0: clampT0(get().t0, windowSec, meta.durationSec) })
  },

  jumpToAnnotation(onset) {
    const meta = get().activeMeta()
    if (!meta) return
    const windowSec = get().windowSec
    const t0 = clampT0(onset - windowSec / 2, windowSec, meta.durationSec)
    set({ t0 })
  },

  async requestSignal(widthPx) {
    const state = get()
    const meta = state.activeMeta()
    const mia = getMia()
    const mySeq = ++signalSeq
    if (!meta || !mia) {
      set({ signal: null, signalLoading: false, signalError: null })
      return
    }
    const channels = visibleChannelNames(meta, state.visibleChannels)
    if (channels.length === 0) {
      set({ signal: null, signalLoading: false, signalError: null })
      return
    }
    const width = Math.max(1, Math.min(8192, Math.floor(Number.isFinite(widthPx) ? widthPx : 800)))
    const t0 = state.t0
    const t1 = Math.min(meta.durationSec, t0 + state.windowSec)
    if (t1 <= t0) {
      set({ signal: null, signalLoading: false, signalError: null })
      return
    }
    set({ signalLoading: true, signalError: null })
    const res = await mia.eeg.signal({
      fileId: meta.fileId,
      channels,
      t0,
      t1,
      widthPx: width
    })
    if (mySeq !== signalSeq) return
    if (!res.ok) {
      set({ signalLoading: false, signalError: res.error.message })
      return
    }
    set({ signal: res.data, signalLoading: false, signalError: null })
  },

  async requestPsd() {
    const state = get()
    const meta = state.activeMeta()
    const channel = state.selectedChannel
    const mia = getMia()
    const mySeq = ++psdSeq
    if (!meta || !channel || !mia) {
      set({ psd: null, psdLoading: false, psdError: null })
      return
    }
    set({ psdLoading: true, psdError: null })
    const res = await mia.eeg.psd(meta.fileId, channel)
    if (mySeq !== psdSeq) return
    if (!res.ok) {
      set({ psd: null, psdLoading: false, psdError: res.error.message })
      return
    }
    set({ psd: res.data, psdLoading: false, psdError: null })
  },

  async runRemoteAnalysis() {
    const state = get()
    const meta = state.activeMeta()
    const mia = getMia()
    if (!meta || !mia || state.analysisLoading) return
    set({ analysisLoading: true, analysisError: null, analysis: null })
    try {
      const res = await mia.backend.analyzeEeg(meta.path)
      if (get().activeFileId !== meta.fileId) return
      if (!res.ok) {
        set({ analysisLoading: false, analysisError: res.error.message })
        return
      }
      set({ analysis: res.data, analysisLoading: false, analysisError: null })
    } catch (err) {
      if (get().activeFileId === meta.fileId) {
        set({
          analysisLoading: false,
          analysisError: err instanceof Error ? err.message : String(err)
        })
      }
    }
  },

  dismissOpenError() {
    set({ openError: null })
  }
}))

export function resetEegStoreForTests(): void {
  signalSeq = 0
  psdSeq = 0
  useEegStore.setState({
    files: [],
    activeFileId: null,
    visibleChannels: {},
    selectedChannel: null,
    t0: 0,
    windowSec: 10,
    amplitudeUv: EEG_DEFAULT_AMPLITUDE,
    rowHeight: EEG_DEFAULT_ROW_HEIGHT,
    signal: null,
    signalLoading: false,
    signalError: null,
    psd: null,
    psdLoading: false,
    psdError: null,
    analysis: null,
    analysisLoading: false,
    analysisError: null,
    openError: null,
    opening: false
  })
}

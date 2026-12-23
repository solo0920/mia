import { create } from 'zustand'
import type {
  BackendEegAnalysisResult,
  EegFileFingerprint,
  EegMetadata,
  EegPatternCandidate,
  EegPatternEngine,
  EegPatternEvent,
  EegPatternKind,
  EegPatternProfileId,
  EegPatternSearchResult,
  EegPatternStatus,
  EegPsdResult,
  EegSignalResult,
  Result
} from '../../../shared/types'
import {
  EEG_PATTERN_DEFAULT_ENGINE,
  EEG_PATTERN_DEFAULT_PROFILE,
  EEG_PATTERN_DEFAULT_TOP_N,
  EEG_PATTERN_KINDS,
  EEG_PATTERN_SENSITIVITY_DEFAULT,
  EEG_PATTERN_TOP_N_MAX,
  eegPatternCacheKey,
  eegPatternCacheKeyFromResult,
  eegPatternFingerprintKey,
  eegPatternResultMatchesSettings,
  normalizePatternEngine,
  normalizePatternProfile,
  normalizePatternSensitivity
} from '../lib/eeg-pattern'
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
let patternEpoch = 0
let patternSearchSeq = 0
let patternActivePromise: { searchId: string; promise: Promise<void> } | null = null
let patternCancelRequestedId: string | null = null
let patternEventSubscription: (() => void) | null = null
let patternEventSubscriberCount = 0

export const EEG_PATTERN_BUSY_RETRY_MS = 25
const EEG_PATTERN_BUSY_MAX_RETRIES = 120

export interface EegPatternActiveSearch {
  searchId: string
  fileId: string
  dataFingerprint: EegFileFingerprint | null
  algorithmVersion: string
  detectorVersions: Record<string, string>
  parametersHash: string
  profile: EegPatternProfileId
  sensitivity: number
  engine: EegPatternEngine
  status: EegPatternStatus
  startedAt: string
  completedAt: string | null
  error: string | null
  errorCode: string | null
  kinds: EegPatternKind[]
  topN: number
  cacheKey: string | null
}

export interface EegPatternSelected {
  kind: EegPatternKind
  candidateId: string
}

export interface EegPatternSearchOptions {
  kinds?: EegPatternKind[]
  topN?: number
  profile?: EegPatternProfileId
  sensitivity?: number
  engine?: EegPatternEngine
  /** Keep the currently selected candidate when it is still present (used by load-more). */
  preserveSelection?: boolean
}

function nowIso(): string {
  return new Date().toISOString()
}

function nextPatternSearchId(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (typeof cryptoObj?.randomUUID === 'function') {
    const id = cryptoObj.randomUUID()
    if (id.length > 0 && id.length <= 128) return id
  }
  patternSearchSeq += 1
  return `pattern-${Date.now()}-${patternSearchSeq}`
}

function normalizePatternKinds(kinds?: EegPatternKind[]): EegPatternKind[] {
  if (!kinds || kinds.length === 0) return [...EEG_PATTERN_KINDS]
  const selected: EegPatternKind[] = []
  for (const kind of kinds) {
    if (EEG_PATTERN_KINDS.includes(kind) && !selected.includes(kind)) selected.push(kind)
  }
  return selected.length > 0 ? selected : [...EEG_PATTERN_KINDS]
}

function normalizePatternTopN(topN?: number): number {
  if (topN === undefined) return EEG_PATTERN_DEFAULT_TOP_N
  if (!Number.isFinite(topN) || topN <= 0) return EEG_PATTERN_DEFAULT_TOP_N
  return Math.max(1, Math.min(EEG_PATTERN_TOP_N_MAX, Math.trunc(topN)))
}

function samePatternKinds(first: EegPatternKind[], second: EegPatternKind[]): boolean {
  return first.length === second.length && first.every((kind) => second.includes(kind))
}

function fingerprintsCompatible(
  first: EegFileFingerprint | null | undefined,
  second: EegFileFingerprint | null | undefined
): boolean {
  if (!first || !second) return true
  if (first.sizeBytes !== second.sizeBytes || first.mtimeMs !== second.mtimeMs) return false
  if (first.sha256 && second.sha256 && first.sha256 !== second.sha256) return false
  return true
}

function mergeFingerprints(
  current: EegFileFingerprint | null | undefined,
  incoming: EegFileFingerprint | null | undefined
): EegFileFingerprint | null {
  if (!current) return incoming ?? null
  if (!incoming) return current
  if (current.sizeBytes !== incoming.sizeBytes || current.mtimeMs !== incoming.mtimeMs) {
    return incoming
  }
  if (current.sha256 && incoming.sha256) {
    return current.sha256 === incoming.sha256 ? current : incoming
  }
  if (current.sha256) return current
  if (incoming.sha256) return incoming
  return incoming
}

function metaContentChanged(existing: EegMetadata, incoming: EegMetadata): boolean {
  if (existing.fileId !== incoming.fileId) return true
  return !fingerprintsCompatible(existing.dataFingerprint, incoming.dataFingerprint)
}

function updateFileFingerprint(
  files: EegMetadata[],
  fileId: string,
  fingerprint: EegFileFingerprint,
  loadGeneration?: number
): EegMetadata[] {
  return files.map((file) =>
    file.fileId === fileId
      ? {
          ...file,
          dataFingerprint: fingerprint,
          ...(loadGeneration !== undefined ? { loadGeneration } : {})
        }
      : file
  )
}

function firstPatternCandidate(
  result: EegPatternSearchResult,
  kind: EegPatternKind | null
): EegPatternSelected | null {
  if (!kind) return null
  const group = result.results.find((item) => item.kind === kind)
  const candidate = group?.candidates[0]
  return candidate ? { kind, candidateId: candidate.id } : null
}

function patternSelectionForResult(
  result: EegPatternSearchResult,
  kind: EegPatternKind | null,
  previous: EegPatternSelected | null | undefined
): EegPatternSelected | null {
  if (previous && kind && previous.kind === kind) {
    const group = result.results.find((item) => item.kind === kind)
    if (group?.candidates.some((candidate) => candidate.id === previous.candidateId)) {
      return previous
    }
  }
  return firstPatternCandidate(result, kind)
}

function focusPatternCandidateSelection(
  kind: EegPatternKind,
  candidateId: string,
  result?: EegPatternSearchResult | null
): void {
  const state = useEegStore.getState()
  const meta = state.activeMeta()
  if (!meta) return
  const source = result ?? state.patternResultForFile(meta.fileId)
  const candidate: EegPatternCandidate | undefined = source?.results
    .find((group) => group.kind === kind)
    ?.candidates.find((item) => item.id === candidateId)
  if (!candidate) return

  const peakChannel = candidate.peakChannel
  const hasPeakChannel =
    peakChannel !== '' && meta.channels.some((channel) => channel.name === peakChannel)
  if (hasPeakChannel) {
    if (state.visibleChannels[peakChannel] === false) {
      useEegStore.setState({
        visibleChannels: { ...state.visibleChannels, [peakChannel]: true }
      })
    }
    if (state.selectedChannel !== peakChannel) {
      useEegStore.getState().selectChannel(peakChannel)
    }
  }

  const current = useEegStore.getState()
  const windowSec = current.windowSec
  const start = candidate.onsetSec
  const duration =
    Number.isFinite(candidate.durationSec) && candidate.durationSec > 0
      ? candidate.durationSec
      : 0
  const end = start + duration
  if (start < current.t0 || end > current.t0 + windowSec) {
    const visibleSpan = Math.min(duration, windowSec)
    const center = start + visibleSpan / 2
    const targetT0 = clampT0(center - windowSec / 2, windowSec, meta.durationSec)
    current.setT0(targetT0)
  }
}

function cachedPatternResult(
  completedByKey: Record<string, EegPatternSearchResult>,
  fileId: string,
  fingerprint: EegFileFingerprint | null,
  kinds: EegPatternKind[],
  topN: number,
  profile: EegPatternProfileId,
  sensitivity: number,
  engine: EegPatternEngine
): { key: string; result: EegPatternSearchResult } | null {
  const entries = Object.entries(completedByKey)
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (!entry) continue
    const [key, result] = entry
    if (result.fileId !== fileId) continue
    if (!eegPatternResultMatchesSettings(result, profile, sensitivity, engine)) continue
    if (
      fingerprint &&
      (!result.dataFingerprint ||
        eegPatternFingerprintKey(fingerprint) !== eegPatternFingerprintKey(result.dataFingerprint))
    ) {
      continue
    }
    const resultTopN =
      typeof result.parameters?.topN === 'number' ? result.parameters.topN : topN
    if (resultTopN !== topN) continue
    const resultKinds = new Set(result.results.map((group) => group.kind))
    if (!kinds.every((kind) => resultKinds.has(kind))) continue
    return { key, result }
  }
  return null
}

function removePatternResults(
  completedByKey: Record<string, EegPatternSearchResult>,
  fileIds: Set<string>
): Record<string, EegPatternSearchResult> {
  const next: Record<string, EegPatternSearchResult> = {}
  for (const [key, result] of Object.entries(completedByKey)) {
    if (!fileIds.has(result.fileId)) next[key] = result
  }
  return next
}

function applyPatternResultMetadata(
  base: EegPatternActiveSearch,
  result: EegPatternSearchResult,
  overrides: {
    status: EegPatternStatus
    completedAt: string | null
    error: string | null
    errorCode: string | null
    cacheKey: string | null
  }
): EegPatternActiveSearch {
  return {
    ...base,
    searchId: typeof result.searchId === 'string' && result.searchId !== '' ? result.searchId : base.searchId,
    fileId: typeof result.fileId === 'string' && result.fileId !== '' ? result.fileId : base.fileId,
    dataFingerprint: result.dataFingerprint ?? base.dataFingerprint,
    algorithmVersion: result.algorithmVersion || base.algorithmVersion,
    detectorVersions: { ...(result.detectorVersions ?? base.detectorVersions) },
    parametersHash: result.parametersHash || base.parametersHash,
    engine: normalizePatternEngine(result.engine ?? base.engine),
    status: overrides.status,
    completedAt: overrides.completedAt,
    error: overrides.error,
    errorCode: overrides.errorCode,
    cacheKey: overrides.cacheKey
  }
}

function cancelPatternForFileSwitch(): void {
  const state = useEegStore.getState()
  cancelReplacedPatternSearch(state.activeSearch)
  patternEpoch += 1
  patternCancelRequestedId = null
  patternActivePromise = null
  if (state.activeSearch !== null || state.pendingKind !== null || state.selectedPattern !== null) {
    useEegStore.setState({
      activeSearch: null,
      pendingKind: null,
      selectedPattern: null
    })
  }
}

function cancelReplacedPatternSearch(active: EegPatternActiveSearch | null): void {
  if (!active || !['queued', 'running', 'cancelling'].includes(active.status)) return
  const mia = getMia()
  if (!mia) return
  try {
    void mia.eeg.cancelPatternSearch(active.searchId).catch(() => {})
  } catch {
    /* ignore cancel failure during replacement */
  }
}

function ensurePatternEventSubscription(): boolean {
  if (patternEventSubscription) return true
  const mia = getMia()
  if (!mia) return false
  try {
    patternEventSubscription = mia.eeg.onPatternEvent((event) => {
      applyPatternEvent(event)
    })
  } catch {
    patternEventSubscription = null
    return false
  }
  useEegStore.setState({ patternEventsAttached: true })
  return true
}

function invalidateFilePatternResults(fileIds: string[]): Partial<EegState> {
  const state = useEegStore.getState()
  const ids = new Set(fileIds.filter((id) => id !== ''))
  if (ids.size === 0) return {}
  const activeAffected = Boolean(state.activeSearch && ids.has(state.activeSearch.fileId))
  if (activeAffected) {
    cancelReplacedPatternSearch(state.activeSearch)
    patternEpoch += 1
    patternCancelRequestedId = null
    patternActivePromise = null
  }
  const activeFileAffected = state.activeFileId !== null && ids.has(state.activeFileId)
  const selectedAffected = activeAffected || activeFileAffected
  return {
    completedByKey: removePatternResults(state.completedByKey, ids),
    activeSearch: activeAffected ? null : state.activeSearch,
    pendingKind: activeAffected ? null : state.pendingKind,
    selectedPattern: selectedAffected ? null : state.selectedPattern
  }
}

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

  activeSearch: EegPatternActiveSearch | null
  completedByKey: Record<string, EegPatternSearchResult>
  selectedPattern: EegPatternSelected | null
  pendingKind: EegPatternKind | null
  patternNotice: string | null
  patternEventsAttached: boolean
  patternOverlayVisible: boolean
  patternProfile: EegPatternProfileId
  patternSensitivity: number
  patternEngine: EegPatternEngine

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
  searchPatterns(kind: EegPatternKind, options?: EegPatternSearchOptions): Promise<void>
  cancelPatternSearch(searchId?: string): Promise<void>
  selectPattern(kind: EegPatternKind, candidateId: string | null): void
  patternResultForFile(fileId?: string | null): EegPatternSearchResult | null
  setPatternOverlayVisible(visible: boolean): void
  setPatternProfile(profile: EegPatternProfileId): void
  setPatternSensitivity(value: number): void
  setPatternEngine(engine: EegPatternEngine): void
  dismissPatternNotice(): void
  attachPatternEvents(): void
  detachPatternEvents(): void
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
  activeSearch: null,
  completedByKey: {},
  selectedPattern: null,
  pendingKind: null,
  patternNotice: null,
  patternEventsAttached: false,
  patternOverlayVisible: true,
  patternProfile: EEG_PATTERN_DEFAULT_PROFILE,
  patternSensitivity: EEG_PATTERN_SENSITIVITY_DEFAULT,
  patternEngine: EEG_PATTERN_DEFAULT_ENGINE,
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
    ensurePatternEventSubscription()
    const existing = current.files.find((f) => f.path === meta.path) ?? null
    const contentChanged = Boolean(existing && metaContentChanged(existing, meta))
    cancelPatternForFileSwitch()
    const existingIndex = current.files.findIndex((f) => f.path === meta.path)
    const files = [...current.files]
    if (existingIndex >= 0) files[existingIndex] = meta
    else files.push(meta)
    const view = initialViewFor(meta, current.amplitudeUv)
    const invalidation =
      contentChanged && existing
        ? invalidateFilePatternResults([existing.fileId, meta.fileId])
        : {}
    set({
      files,
      ...view,
      opening: false,
      openError: null,
      ...invalidation,
      ...(contentChanged ? { patternNotice: '檔案已變更，已重新載入，原搜尋結果已清除' } : {})
    })
    void recordRecent('eeg', meta.name, meta.path)
    void get().requestPsd()
    return true
  },

  registerFile(meta, activate = true) {
    const current = get()
    ensurePatternEventSubscription()
    const existingIndex = current.files.findIndex((f) => f.path === meta.path || f.fileId === meta.fileId)
    const existing = existingIndex >= 0 ? current.files[existingIndex] ?? null : null
    const contentChanged = Boolean(existing && metaContentChanged(existing, meta))
    const files = [...current.files]
    if (existingIndex >= 0) files[existingIndex] = { ...files[existingIndex], ...meta }
    else files.push(meta)
    if (!activate) {
      const invalidation =
        contentChanged && existing
          ? invalidateFilePatternResults([existing.fileId, meta.fileId])
          : {}
      set({
        files,
        activeFileId:
          existing && current.activeFileId === existing.fileId
            ? meta.fileId
            : current.activeFileId,
        ...invalidation,
        ...(contentChanged ? { patternNotice: '檔案已變更，已重新載入，原搜尋結果已清除' } : {})
      })
      return
    }
    cancelPatternForFileSwitch()
    const invalidation =
      contentChanged && existing
        ? invalidateFilePatternResults([existing.fileId, meta.fileId])
        : {}
    const view = initialViewFor(meta, current.amplitudeUv)
    set({
      files,
      ...view,
      openError: null,
      ...invalidation,
      ...(contentChanged ? { patternNotice: '檔案已變更，已重新載入，原搜尋結果已清除' } : {})
    })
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
    cancelPatternForFileSwitch()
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

  searchPatterns(kind, options = {}) {
    const mia = getMia()
    const stateAtStart = get()
    const meta = stateAtStart.activeMeta()
    if (!mia || !meta) return Promise.resolve()
    ensurePatternEventSubscription()
    const kinds = normalizePatternKinds(options.kinds)
    const topN = normalizePatternTopN(options.topN)
    const profile = normalizePatternProfile(options.profile ?? stateAtStart.patternProfile)
    const sensitivity = normalizePatternSensitivity(
      options.sensitivity ?? stateAtStart.patternSensitivity
    )
    const engine = normalizePatternEngine(options.engine ?? stateAtStart.patternEngine)
    const existing = stateAtStart.activeSearch
    const metaFingerprint = meta.dataFingerprint ?? null
    const preserveSelection = options.preserveSelection === true
    const previousSelection = preserveSelection ? stateAtStart.selectedPattern : null

    if (
      existing &&
      (existing.status === 'queued' || existing.status === 'running') &&
      patternActivePromise?.searchId === existing.searchId &&
      existing.fileId === meta.fileId &&
      existing.topN === topN &&
      existing.profile === profile &&
      Math.abs(existing.sensitivity - sensitivity) < 1e-6 &&
      existing.engine === engine &&
      samePatternKinds(existing.kinds, kinds) &&
      fingerprintsCompatible(existing.dataFingerprint, metaFingerprint)
    ) {
      set({ pendingKind: kind })
      return patternActivePromise.promise
    }

    if (metaFingerprint) {
      const cached = cachedPatternResult(
        stateAtStart.completedByKey,
        meta.fileId,
        metaFingerprint,
        kinds,
        topN,
        profile,
        sensitivity,
        engine
      )
      if (cached) {
        cancelReplacedPatternSearch(existing)
        patternEpoch += 1
        patternCancelRequestedId = null
        patternActivePromise = null
        const now = nowIso()
        const cachedFingerprint =
          mergeFingerprints(metaFingerprint, cached.result.dataFingerprint) ?? metaFingerprint
        const selectedCandidate = patternSelectionForResult(
          cached.result,
          kind,
          previousSelection
        )
        set({
          activeSearch: {
            searchId: cached.result.searchId || nextPatternSearchId(),
            fileId: meta.fileId,
            dataFingerprint: cachedFingerprint,
            algorithmVersion: cached.result.algorithmVersion,
            detectorVersions: { ...cached.result.detectorVersions },
            parametersHash: cached.result.parametersHash,
            profile,
            sensitivity,
            engine,
            status: 'completed',
            startedAt: now,
            completedAt: now,
            error: null,
            errorCode: null,
            kinds,
            topN,
            cacheKey: cached.key
          },
          selectedPattern: selectedCandidate,
          pendingKind: null,
          patternNotice: null,
          files: cachedFingerprint
            ? updateFileFingerprint(
                stateAtStart.files,
                meta.fileId,
                cachedFingerprint,
                cached.result.loadGeneration ?? undefined
              )
            : stateAtStart.files
        })
        if (selectedCandidate) {
          focusPatternCandidateSelection(
            selectedCandidate.kind,
            selectedCandidate.candidateId,
            cached.result
          )
        }
        return Promise.resolve()
      }
    }

    cancelReplacedPatternSearch(existing)
    const epoch = ++patternEpoch
    patternCancelRequestedId = null
    const searchId = nextPatternSearchId()
    const startedAt = nowIso()
    set({
      activeSearch: {
        searchId,
        fileId: meta.fileId,
        dataFingerprint: metaFingerprint,
        algorithmVersion: '',
        detectorVersions: {},
        parametersHash: '',
        profile,
        sensitivity,
        engine,
        status: 'queued',
        startedAt,
        completedAt: null,
        error: null,
        errorCode: null,
        kinds,
        topN,
        cacheKey: null
      },
      pendingKind: kind,
      selectedPattern: preserveSelection ? stateAtStart.selectedPattern : null,
      patternNotice: null
    })

    const run = (async (): Promise<void> => {
      const isCurrent = (): boolean =>
        epoch === patternEpoch && get().activeSearch?.searchId === searchId

      const cancelRequestedNow = (): boolean =>
        patternCancelRequestedId === searchId ||
        (get().activeSearch?.searchId === searchId && get().activeSearch?.status === 'cancelling')

      const finishCancelledLocally = (): void => {
        if (epoch !== patternEpoch) return
        set((state) => {
          if (!state.activeSearch || state.activeSearch.searchId !== searchId) return {}
          return {
            activeSearch: {
              ...state.activeSearch,
              status: 'cancelled',
              completedAt: nowIso(),
              error: null,
              errorCode: null,
              cacheKey: null
            },
            pendingKind: null,
            selectedPattern: null
          }
        })
      }

      try {
        let fingerprint = metaFingerprint
        if (!fingerprint) {
          try {
            const fpRes = await mia.eeg.getFileFingerprint(meta.fileId)
            if (!isCurrent()) return
            if (fpRes.ok) {
              fingerprint = fpRes.data.dataFingerprint
              set((state) => ({
                files: updateFileFingerprint(
                  state.files,
                  meta.fileId,
                  fpRes.data.dataFingerprint,
                  fpRes.data.loadGeneration
                ),
                activeSearch:
                  state.activeSearch?.searchId === searchId
                    ? { ...state.activeSearch, dataFingerprint: fpRes.data.dataFingerprint }
                    : state.activeSearch
              }))
            }
          } catch {
            if (!isCurrent()) return
          }
        }
        if (!isCurrent()) return
        if (cancelRequestedNow()) {
          finishCancelledLocally()
          return
        }

        const reused = cachedPatternResult(
          get().completedByKey,
          meta.fileId,
          fingerprint,
          kinds,
          topN,
          profile,
          sensitivity,
          engine
        )
        if (reused) {
          const targetKind = get().pendingKind ?? kind
          const selectedCandidate = patternSelectionForResult(
            reused.result,
            targetKind,
            previousSelection
          )
          set((state) => {
            if (!state.activeSearch || state.activeSearch.searchId !== searchId) return {}
            return {
              activeSearch: applyPatternResultMetadata(state.activeSearch, reused.result, {
                status: 'completed',
                completedAt: nowIso(),
                error: null,
                errorCode: null,
                cacheKey: reused.key
              }),
              selectedPattern: selectedCandidate,
              pendingKind: null,
              patternNotice: null
            }
          })
          if (selectedCandidate) {
            focusPatternCandidateSelection(
              selectedCandidate.kind,
              selectedCandidate.candidateId,
              reused.result
            )
          }
          return
        }

        let busyRetries = 0
        while (isCurrent()) {
          if (cancelRequestedNow()) {
            finishCancelledLocally()
            return
          }
          set((state) =>
            state.activeSearch?.searchId === searchId
              ? {
                  activeSearch: {
                    ...state.activeSearch,
                    status: 'running',
                    error: null,
                    errorCode: null
                  }
                }
              : {}
          )
          let response: Result<EegPatternSearchResult>
          try {
            response = await mia.eeg.detectPatterns({
              searchId,
              fileId: meta.fileId,
              kinds,
              topN,
              profile,
              sensitivity,
              engine
            })
          } catch (err) {
            if (!isCurrent()) return
            if (cancelRequestedNow()) {
              finishCancelledLocally()
              return
            }
            const message = err instanceof Error ? err.message : String(err)
            set((state) => {
              if (!state.activeSearch || state.activeSearch.searchId !== searchId) return {}
              return {
                activeSearch: {
                  ...state.activeSearch,
                  status: 'failed',
                  completedAt: nowIso(),
                  error: message,
                  errorCode: 'INTERNAL_ERROR'
                },
                pendingKind: null,
                selectedPattern: null
              }
            })
            return
          }
          if (!isCurrent()) return
          const activeNow = get().activeSearch
          if (
            !activeNow ||
            activeNow.searchId !== searchId ||
            activeNow.fileId !== meta.fileId
          ) {
            return
          }
          if (response.ok) {
            const result = response.data
            if (result.searchId !== searchId || result.fileId !== meta.fileId) return
            if (!fingerprintsCompatible(activeNow.dataFingerprint, result.dataFingerprint)) {
              patternEpoch += 1
              patternActivePromise = null
              set((state) => ({
                activeSearch: null,
                pendingKind: null,
                selectedPattern: null,
                patternNotice: '檔案已變更，已重新載入，原搜尋結果已清除',
                completedByKey: removePatternResults(state.completedByKey, new Set([meta.fileId]))
              }))
              return
            }
            const cancelRequested = cancelRequestedNow()
            if (result.status === 'cancelled' || cancelRequested) {
              set((state) => {
                if (!state.activeSearch || state.activeSearch.searchId !== searchId) return {}
                return {
                  activeSearch: applyPatternResultMetadata(state.activeSearch, result, {
                    status: 'cancelled',
                    completedAt: nowIso(),
                    error: null,
                    errorCode: null,
                    cacheKey: null
                  }),
                  pendingKind: null,
                  selectedPattern: null
                }
              })
              return
            }
            if (result.status === 'completed') {
              const effectiveFingerprint =
                mergeFingerprints(activeNow.dataFingerprint, result.dataFingerprint) ??
                activeNow.dataFingerprint ??
                result.dataFingerprint
              const normalizedResult: EegPatternSearchResult =
                effectiveFingerprint &&
                (effectiveFingerprint !== result.dataFingerprint)
                  ? { ...result, dataFingerprint: effectiveFingerprint }
                  : result
              const cacheKey = eegPatternCacheKeyFromResult(normalizedResult)
              const targetKind = get().pendingKind ?? kind
              const selectedCandidate = patternSelectionForResult(
                normalizedResult,
                targetKind,
                previousSelection
              )
              set((state) => {
                if (!state.activeSearch || state.activeSearch.searchId !== searchId) return {}
                return {
                  activeSearch: applyPatternResultMetadata(state.activeSearch, normalizedResult, {
                    status: 'completed',
                    completedAt: nowIso(),
                    error: null,
                    errorCode: null,
                    cacheKey
                  }),
                  completedByKey: { ...state.completedByKey, [cacheKey]: normalizedResult },
                  selectedPattern: selectedCandidate,
                  pendingKind: null,
                  files: effectiveFingerprint
                    ? updateFileFingerprint(
                        state.files,
                        meta.fileId,
                        effectiveFingerprint,
                        result.loadGeneration ?? undefined
                      )
                    : state.files
                }
              })
              if (selectedCandidate) {
                focusPatternCandidateSelection(
                  selectedCandidate.kind,
                  selectedCandidate.candidateId,
                  normalizedResult
                )
              }
              return
            }
            set((state) => {
              if (!state.activeSearch || state.activeSearch.searchId !== searchId) return {}
              return {
                activeSearch: applyPatternResultMetadata(state.activeSearch, result, {
                  status: 'failed',
                  completedAt: nowIso(),
                  error: result.status === 'failed' ? '搜尋未完成' : '搜尋回應狀態無效',
                  errorCode: 'INTERNAL_ERROR',
                  cacheKey: null
                }),
                pendingKind: null,
                selectedPattern: null
              }
            })
            return
          }

          const error = response.error
          if (error.code === 'PATTERN_SEARCH_BUSY') {
            if (cancelRequestedNow()) {
              finishCancelledLocally()
              return
            }
            busyRetries += 1
            if (busyRetries > EEG_PATTERN_BUSY_MAX_RETRIES) {
              set((state) => {
                if (!state.activeSearch || state.activeSearch.searchId !== searchId) return {}
                return {
                  activeSearch: {
                    ...state.activeSearch,
                    status: 'failed',
                    completedAt: nowIso(),
                    error: error.message,
                    errorCode: error.code
                  },
                  pendingKind: null,
                  selectedPattern: null
                }
              })
              return
            }
            set((state) =>
              state.activeSearch?.searchId === searchId
                ? {
                    activeSearch: {
                      ...state.activeSearch,
                      status: 'queued',
                      error: null,
                      errorCode: null
                    }
                  }
                : {}
            )
            await new Promise<void>((resolve) => setTimeout(resolve, EEG_PATTERN_BUSY_RETRY_MS))
            continue
          }
          if (error.code === 'PATTERN_FILE_CHANGED') {
            patternEpoch += 1
            patternActivePromise = null
            set((state) => ({
              activeSearch:
                state.activeSearch?.searchId === searchId
                  ? {
                      ...state.activeSearch,
                      status: 'failed',
                      completedAt: nowIso(),
                      error: error.message,
                      errorCode: error.code
                    }
                  : state.activeSearch,
              pendingKind: null,
              selectedPattern: null,
              patternNotice: error.message || '檔案已變更，已重新載入，原搜尋結果已清除',
              completedByKey: removePatternResults(state.completedByKey, new Set([meta.fileId]))
            }))
            return
          }
          if (cancelRequestedNow()) {
            finishCancelledLocally()
            return
          }
          set((state) => {
            if (!state.activeSearch || state.activeSearch.searchId !== searchId) return {}
            return {
              activeSearch: {
                ...state.activeSearch,
                status: 'failed',
                completedAt: nowIso(),
                error: error.message,
                errorCode: error.code
              },
              pendingKind: null,
              selectedPattern: null
            }
          })
          return
        }
      } finally {
        if (patternActivePromise?.searchId === searchId) patternActivePromise = null
        if (patternCancelRequestedId === searchId) patternCancelRequestedId = null
      }
    })()
    patternActivePromise = { searchId, promise: run }
    const clearActive = (): void => {
      if (patternActivePromise?.searchId === searchId) patternActivePromise = null
    }
    void run.then(clearActive, clearActive)
    return run
  },

  async cancelPatternSearch(searchId) {
    const state = get()
    const active = state.activeSearch
    if (!active) return
    if (searchId !== undefined && searchId !== active.searchId) return
    if (!['queued', 'running', 'cancelling'].includes(active.status)) return
    if (active.status === 'cancelling') return
    patternCancelRequestedId = active.searchId
    set({
      activeSearch: { ...active, status: 'cancelling', error: null, errorCode: null }
    })
    const mia = getMia()
    if (!mia) return
    try {
      const res = await mia.eeg.cancelPatternSearch(active.searchId)
      if (get().activeSearch?.searchId !== active.searchId) return
      if (!res.ok) {
        set((current) =>
          current.activeSearch?.searchId === active.searchId
            ? {
                activeSearch: {
                  ...current.activeSearch,
                  error: res.error.message,
                  errorCode: res.error.code
                }
              }
            : {}
        )
      }
    } catch (err) {
      if (get().activeSearch?.searchId !== active.searchId) return
      set((current) =>
        current.activeSearch?.searchId === active.searchId
          ? {
              activeSearch: {
                ...current.activeSearch,
                error: err instanceof Error ? err.message : String(err),
                errorCode: 'INTERNAL_ERROR'
              }
            }
          : {}
      )
    }
  },

  selectPattern(kind, candidateId) {
    set({
      selectedPattern: candidateId === null ? null : { kind, candidateId }
    })
    if (candidateId !== null) {
      focusPatternCandidateSelection(kind, candidateId)
    }
  },

  patternResultForFile(fileId) {
    const state = get()
    const targetId = fileId ?? state.activeFileId
    if (!targetId) return null
    const meta = state.files.find((file) => file.fileId === targetId)
    const entries = Object.values(state.completedByKey).filter(
      (result) =>
        result.fileId === targetId &&
        eegPatternResultMatchesSettings(
          result,
          state.patternProfile,
          state.patternSensitivity,
          state.patternEngine
        )
    )
    if (entries.length === 0) return null
    if (meta?.dataFingerprint) {
      const targetKey = eegPatternFingerprintKey(meta.dataFingerprint)
      const matching = entries.filter(
        (result) =>
          result.dataFingerprint &&
          eegPatternFingerprintKey(result.dataFingerprint) === targetKey
      )
      return matching[matching.length - 1] ?? null
    }
    return entries[entries.length - 1] ?? null
  },

  setPatternOverlayVisible(visible) {
    set({ patternOverlayVisible: visible })
  },

  setPatternProfile(profile) {
    const normalized = normalizePatternProfile(profile)
    if (get().patternProfile === normalized) return
    cancelPatternForFileSwitch()
    set({ patternProfile: normalized })
  },

  setPatternSensitivity(value) {
    const normalized = normalizePatternSensitivity(value)
    if (Math.abs(get().patternSensitivity - normalized) < 1e-6) return
    cancelPatternForFileSwitch()
    set({ patternSensitivity: normalized })
  },

  setPatternEngine(engine) {
    const normalized = normalizePatternEngine(engine)
    if (get().patternEngine === normalized) return
    cancelPatternForFileSwitch()
    set({ patternEngine: normalized })
  },

  dismissPatternNotice() {
    set({ patternNotice: null })
  },

  attachPatternEvents() {
    patternEventSubscriberCount += 1
    const subscribed = ensurePatternEventSubscription()
    set({ patternEventsAttached: subscribed })
  },

  detachPatternEvents() {
    if (patternEventSubscriberCount > 0) patternEventSubscriberCount -= 1
    if (patternEventSubscriberCount > 0) return
    patternEventSubscriberCount = 0
    if (patternEventSubscription) {
      try {
        patternEventSubscription()
      } catch {
        /* ignore */
      }
      patternEventSubscription = null
    }
    set({ patternEventsAttached: false })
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

function applyPatternEvent(event: EegPatternEvent): void {
  if (!event || typeof event !== 'object' || typeof event.event !== 'string') return
  const state = useEegStore.getState()
  if (event.event === 'fingerprint_upgraded') {
    if (!event.dataFingerprint) return
    const rekeyed: Record<string, EegPatternSearchResult> = {}
    let dropped = 0
    for (const [key, result] of Object.entries(state.completedByKey)) {
      if (result.fileId !== event.fileId) {
        rekeyed[key] = result
        continue
      }
      if (
        !result.dataFingerprint ||
        !fingerprintsCompatible(result.dataFingerprint, event.dataFingerprint)
      ) {
        dropped += 1
        continue
      }
      const updated: EegPatternSearchResult = {
        ...result,
        dataFingerprint: event.dataFingerprint
      }
      rekeyed[eegPatternCacheKeyFromResult(updated)] = updated
    }
    let activeSearch = state.activeSearch
    let activeCleared = false
    if (activeSearch && activeSearch.fileId === event.fileId) {
      const compatible =
        !activeSearch.dataFingerprint ||
        fingerprintsCompatible(activeSearch.dataFingerprint, event.dataFingerprint)
      if (!compatible) {
        activeSearch = null
        activeCleared = true
      } else {
        const next: EegPatternActiveSearch = {
          ...activeSearch,
          dataFingerprint: event.dataFingerprint
        }
        if (next.cacheKey && next.algorithmVersion && next.parametersHash) {
          next.cacheKey = eegPatternCacheKey({
            fileId: next.fileId,
            fingerprint: event.dataFingerprint,
            algorithmVersion: next.algorithmVersion,
            detectorVersions: next.detectorVersions,
            parametersHash: next.parametersHash
          })
        }
        activeSearch = next
      }
    }
    const selectedCleared =
      activeCleared || (dropped > 0 && state.activeFileId === event.fileId)
    useEegStore.setState({
      completedByKey: rekeyed,
      activeSearch,
      pendingKind: activeCleared ? null : state.pendingKind,
      selectedPattern: selectedCleared ? null : state.selectedPattern,
      files: updateFileFingerprint(
        state.files,
        event.fileId,
        event.dataFingerprint,
        event.loadGeneration
      )
    })
    return
  }
  if (event.event === 'fingerprint_hash_failed') {
    if (!event.dataFingerprint) return
    const active = state.activeSearch
    const activeSearch =
      active && active.fileId === event.fileId
        ? {
            ...active,
            dataFingerprint:
              mergeFingerprints(active.dataFingerprint, event.dataFingerprint) ??
              event.dataFingerprint
          }
        : active
    const existingFile = state.files.find((file) => file.fileId === event.fileId)
    const merged =
      mergeFingerprints(existingFile?.dataFingerprint, event.dataFingerprint) ??
      event.dataFingerprint
    useEegStore.setState({
      activeSearch,
      files: updateFileFingerprint(state.files, event.fileId, merged)
    })
    return
  }
  if (event.event === 'file_changed') {
    const affected = new Set<string>()
    for (const fileId of [event.fileId, event.oldFileId, event.newFileId]) {
      if (typeof fileId === 'string' && fileId !== '') affected.add(fileId)
    }
    if (affected.size === 0) return
    const active = state.activeSearch
    const activeAffected = Boolean(active && affected.has(active.fileId))
    if (activeAffected) {
      patternEpoch += 1
      patternCancelRequestedId = null
      patternActivePromise = null
    }
    let files = state.files
    let activeFileId = state.activeFileId
    const oldId = event.oldFileId
    const newId = event.newFileId ?? event.fileId
    if (oldId && newId && oldId !== newId) {
      const target = newId
      const hasTarget = files.some((file) => file.fileId === target)
      if (hasTarget) {
        files = files.filter((file) => file.fileId !== oldId)
      } else {
        files = files.map((file) =>
          file.fileId === oldId ? { ...file, fileId: target } : file
        )
      }
      if (activeFileId === oldId) activeFileId = target
    }
    if (event.dataFingerprint && newId) {
      files = updateFileFingerprint(files, newId, event.dataFingerprint)
    }
    const relevant =
      activeAffected ||
      state.files.some((file) => affected.has(file.fileId)) ||
      Object.values(state.completedByKey).some((result) => affected.has(result.fileId))
    if (!relevant) return
    const selectedAffected = Boolean(
      activeAffected ||
        (state.activeFileId !== null && affected.has(state.activeFileId)) ||
        (activeFileId !== null && affected.has(activeFileId))
    )
    useEegStore.setState({
      completedByKey: removePatternResults(state.completedByKey, affected),
      files,
      activeFileId,
      activeSearch: activeAffected ? null : active,
      pendingKind: activeAffected ? null : state.pendingKind,
      selectedPattern: selectedAffected ? null : state.selectedPattern,
      patternNotice: event.message || '檔案已變更，已重新載入，原搜尋結果已清除'
    })
  }
}

export function resetEegStoreForTests(): void {
  if (patternEventSubscription) {
    try {
      patternEventSubscription()
    } catch {
      /* ignore */
    }
    patternEventSubscription = null
  }
  patternEventSubscriberCount = 0
  patternEpoch = 0
  patternSearchSeq = 0
  patternActivePromise = null
  patternCancelRequestedId = null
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
    activeSearch: null,
    completedByKey: {},
    selectedPattern: null,
    pendingKind: null,
    patternNotice: null,
    patternEventsAttached: false,
    patternOverlayVisible: true,
    patternProfile: EEG_PATTERN_DEFAULT_PROFILE,
    patternSensitivity: EEG_PATTERN_SENSITIVITY_DEFAULT,
    patternEngine: EEG_PATTERN_DEFAULT_ENGINE,
    openError: null,
    opening: false
  })
}

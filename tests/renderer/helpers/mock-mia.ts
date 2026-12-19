import { vi } from 'vitest'
import { DEFAULT_LAYOUT } from '../../../src/shared/layout'
import type {
  AppInfo,
  BackendBandPowers,
  BackendConfigInput,
  BackendConnectionStatus,
  BackendEegAnalysisResult,
  DevToolsState,
  DicomImportResult,
  DicomInstanceMeta,
  DicomRenderRequest,
  DicomRenderResult,
  EegMetadata,
  EegPsdResult,
  EegSignalRequest,
  EegSignalResult,
  EngineStatus,
  MenuAction,
  MiaApi,
  PacsConnectionStatus,
  PacsInstance,
  PacsInstanceRef,
  PacsProfile,
  PacsProfileInput,
  PacsProfilesState,
  PacsQuery,
  PacsRetrieveResult,
  PacsSeries,
  PacsStudy,
  PacsTransferProgress,
  RecentItem,
  Result,
  SettingsSnapshot,
  SettingsUpdate,
  UpdateFeedConfig,
  UpdateState
} from '../../../src/shared/types'

type Listener<T> = (payload: T) => void

class Emitter<T> {
  private listeners = new Set<Listener<T>>()
  subscribe(listener: Listener<T>): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  emit(payload: T): void {
    for (const listener of [...this.listeners]) listener(payload)
  }
  clear(): void {
    this.listeners.clear()
  }
}

export function defaultSnapshot(): SettingsSnapshot {
  return {
    settings: {
      version: 1,
      pythonPath: null,
      pacsTimeoutMs: 10000,
      eegDefaultWindowSec: 10,
      layout: { ...DEFAULT_LAYOUT },
      windowBounds: null,
      recentItems: [],
      ui: { lastModule: 'home' }
    },
    warning: null,
    userDataPath: '/tmp/mia-user-data',
    appVersion: '0.1.0',
    isPackaged: false,
    backend: { url: null, hasToken: false }
  }
}

export function defaultAppInfo(): AppInfo {
  return {
    name: 'MIA Workstation',
    version: '0.1.0',
    electron: '45.8.2',
    chrome: '140.0.0.0',
    node: '22.0.0',
    platform: 'linux',
    arch: 'x64',
    userDataPath: '/tmp/mia-user-data',
    isPackaged: false
  }
}

export function sampleDicomMeta(overrides: Partial<DicomInstanceMeta> = {}): DicomInstanceMeta {
  return {
    instanceId: 'inst-1',
    source: 'local',
    sopInstanceUid: '1.2.3.4.1',
    sopClassUid: '1.2.840.10008.5.1.4.1.1.2',
    studyInstanceUid: '1.2.3.4',
    seriesInstanceUid: '1.2.3.4.5',
    modality: 'CT',
    patientName: 'DOE^JOHN',
    patientId: 'P001',
    studyDate: '20260115',
    studyDescription: 'Chest CT',
    seriesNumber: '1',
    seriesDescription: 'Axial',
    instanceNumber: 1,
    rows: 64,
    columns: 64,
    transferSyntaxUid: '1.2.840.10008.1.2.1',
    bitsAllocated: 16,
    numberOfFrames: 1,
    windowPresets: [{ center: 40, width: 400, label: 'Soft tissue' }],
    rescaleSlope: 1,
    rescaleIntercept: -1024,
    hasPixelData: true,
    isColor: false,
    tags: [
      { tag: '0010,0010', vr: 'PN', name: 'PatientName', value: 'DOE^JOHN', level: 0 },
      { tag: '0010,0020', vr: 'LO', name: 'PatientID', value: 'P001', level: 0 },
      { tag: '0040,0275', vr: 'SQ', name: 'RequestAttributesSequence', value: '[序列：1 個項目]', level: 0 },
      { tag: '0040,1001', vr: 'SH', name: 'RequestedProcedureID', value: 'RP-1', level: 1 },
      { tag: '0008,1030', vr: 'LO', name: 'StudyDescription', value: 'Chest CT', level: 0 }
    ],
    ...overrides
  }
}

export function sampleDicomRender(overrides: Partial<DicomRenderResult> = {}): DicomRenderResult {
  return {
    instanceId: 'inst-1',
    width: 2,
    height: 2,
    pixels: new Uint8Array(16).fill(200),
    windowCenter: 40,
    windowWidth: 400,
    frame: 0,
    frames: 1,
    isColor: false,
    defaultCenter: 40,
    defaultWidth: 400,
    ...overrides
  }
}

export function sampleEegMeta(overrides: Partial<EegMetadata> = {}): EegMetadata {
  return {
    fileId: 'f1',
    path: '/data/sub-01_task.edf',
    name: 'sub-01_task.edf',
    format: 'EDF',
    sfreq: 256,
    nChannels: 3,
    durationSec: 10,
    startTime: '2026-01-15T08:30:00+00:00',
    highpass: 0.1,
    lowpass: 75,
    channels: [
      { name: 'Fz', type: 'eeg', unit: 'µV' },
      { name: 'Cz', type: 'eeg', unit: 'µV' },
      { name: 'Pz', type: 'eeg', unit: 'µV' }
    ],
    annotations: [
      { onset: 1, duration: 0.2, description: 'blink' },
      { onset: 5.5, duration: 0.5, description: 'stim' },
      { onset: 9, duration: 0, description: 'marker' }
    ],
    nAnnotations: 3,
    ...overrides
  }
}

export function sampleEegSignal(request: EegSignalRequest, columns = 10): EegSignalResult {
  return {
    fileId: request.fileId,
    t0: request.t0,
    t1: request.t1,
    columns,
    sfreq: 256,
    channels: request.channels.map((channel) => ({
      channel,
      minMax: Array.from({ length: columns * 2 }, (_, i) => (i % 2 === 0 ? -5 : 5))
    }))
  }
}

const DEFAULT_BANDS: BackendBandPowers = { delta: 1, theta: 2, alpha: 5, beta: 1.5, gamma: 0.5 }
const DEFAULT_RELATIVE: BackendBandPowers = { delta: 0.1, theta: 0.2, alpha: 0.5, beta: 0.15, gamma: 0.05 }

export function sampleUpdateState(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    status: 'idle',
    currentVersion: '0.1.0',
    platform: 'linux',
    arch: 'x64',
    feed: { feedUrl: null, source: 'none' },
    ...overrides
  }
}

export function sampleBackendAnalysis(
  overrides: Partial<BackendEegAnalysisResult> = {}
): BackendEegAnalysisResult {
  const channelPeaks: Array<[string, number]> = [
    ['Fz', 6],
    ['Cz', 8],
    ['Pz', 10],
    ['Oz', 12]
  ]
  return {
    file: {
      name: 'fixture.edf',
      format: 'EDF',
      sfreq: 256,
      nChannels: 4,
      analyzedChannels: 4,
      durationSec: 10,
      analyzedSeconds: 10
    },
    engine: {
      name: 'torch-welch-bandpower',
      version: '0.1.0',
      device: 'cpu',
      torchVersion: '2.14.1',
      cudaAvailable: false,
      deviceName: 'CPU',
      mneVersion: '1.13.2',
      pythonVersion: '3.12.16'
    },
    channels: channelPeaks.map(([name, peak]) => ({
      name,
      type: 'eeg',
      unit: 'µV',
      dominantFrequencyHz: peak,
      bands: { ...DEFAULT_BANDS },
      relativeBands: { ...DEFAULT_RELATIVE }
    })),
    elapsedMs: 123.4,
    analyzedAt: '2026-01-15T08:30:00+00:00',
    ...overrides
  }
}

export function samplePsd(fileId: string, channel: string, peak = 10): EegPsdResult {
  return {
    fileId,
    channel,
    freqs: [0, 2, 4, 6, 8, 10, 12, 16, 20, 32, 45, 64, 96, 128],
    psdDb: [-20, -40, -50, -30, -45, peak === 10 ? -5 : -15, -25, -35, -40, -50, -55, -60, -65, -70],
    peakFrequency: peak
  }
}

export interface MockMiaController {
  api: MiaApi
  snapshot: SettingsSnapshot
  appInfo: AppInfo
  devToolsState: DevToolsState
  profilesState: PacsProfilesState
  engineStatus: EngineStatus
  updateState: UpdateState
  recentAvailability: Record<string, boolean>
  pickFilesResult: DicomImportResult | null
  pickFolderResult: DicomImportResult | null
  eegPickPath: string | null
  emitDevTools(state: DevToolsState): void
  emitMenu(action: MenuAction): void
  emitEngineStatus(status: EngineStatus): void
  emitTransferProgress(progress: PacsTransferProgress): void
  emitUpdateState(state: UpdateState): void
  addRecentItem(item: Partial<RecentItem> & { path: string }): void
}

export interface MockMiaOptions {
  snapshot?: SettingsSnapshot
  appInfo?: AppInfo
  devToolsState?: DevToolsState
  profilesState?: PacsProfilesState
  engineStatus?: EngineStatus
  updateState?: UpdateState
  pickFilesResult?: DicomImportResult | null
  pickFolderResult?: DicomImportResult | null
  eegPickPath?: string | null
}

const ok = <T>(data: T): Promise<Result<T>> => Promise.resolve({ ok: true, data })
const fail = <T = never>(code: string, message: string): Promise<Result<T>> =>
  Promise.resolve({ ok: false, error: { code, message } })

export function createMockMia(options: MockMiaOptions = {}): MockMiaController {
  const snapshot = options.snapshot ?? defaultSnapshot()
  const appInfo = options.appInfo ?? defaultAppInfo()
  const devtoolsEmitter = new Emitter<DevToolsState>()
  const menuEmitter = new Emitter<MenuAction>()
  const engineEmitter = new Emitter<EngineStatus>()
  const progressEmitter = new Emitter<PacsTransferProgress>()
  const updateEmitter = new Emitter<UpdateState>()

  let recentSeq = snapshot.settings.recentItems.length
  let profileSeq = 0
  let transferSeq = 0

  const controller: MockMiaController = {
    api: undefined as unknown as MiaApi,
    snapshot,
    appInfo,
    devToolsState: options.devToolsState ?? { open: false },
    profilesState: options.profilesState ?? { profiles: [], activeProfileId: null },
    engineStatus: options.engineStatus ?? { state: 'not-started' },
    updateState: options.updateState ?? sampleUpdateState(),
    recentAvailability: {},
    pickFilesResult: options.pickFilesResult ?? null,
    pickFolderResult: options.pickFolderResult ?? null,
    eegPickPath: options.eegPickPath ?? null,
    emitDevTools(state) {
      controller.devToolsState = state
      devtoolsEmitter.emit(state)
    },
    emitMenu(action) {
      menuEmitter.emit(action)
    },
    emitEngineStatus(status) {
      controller.engineStatus = status
      engineEmitter.emit(status)
    },
    emitTransferProgress(progress) {
      progressEmitter.emit(progress)
    },
    emitUpdateState(state) {
      controller.updateState = state
      updateEmitter.emit(state)
    },
    addRecentItem(item) {
      const full: RecentItem = {
        id: item.id ?? `recent-${++recentSeq}`,
        kind: item.kind ?? 'dicom',
        label: item.label ?? item.path,
        path: item.path,
        openedAt: item.openedAt ?? new Date().toISOString(),
        available: item.available ?? true
      }
      controller.snapshot.settings.recentItems = [
        full,
        ...controller.snapshot.settings.recentItems.filter((r) => r.path !== full.path)
      ]
    }
  }

  const renderFns: {
    render?: (request: DicomRenderRequest) => Promise<Result<DicomRenderResult>>
    pickFiles?: () => Promise<Result<DicomImportResult | null>>
    pickFolder?: () => Promise<Result<DicomImportResult | null>>
    importPaths?: (paths: string[]) => Promise<Result<DicomImportResult>>
    listProfiles?: () => Promise<Result<PacsProfilesState>>
    saveProfile?: (input: PacsProfileInput) => Promise<Result<PacsProfilesState>>
    deleteProfile?: (id: string) => Promise<Result<PacsProfilesState>>
    setActiveProfile?: (id: string | null) => Promise<Result<PacsProfilesState>>
    testConnection?: (id: string) => Promise<Result<PacsConnectionStatus>>
    queryStudies?: (id: string, query: PacsQuery) => Promise<Result<PacsStudy[]>>
    querySeries?: (id: string, studyUid: string) => Promise<Result<PacsSeries[]>>
    queryInstances?: (id: string, studyUid: string, seriesUid: string) => Promise<Result<PacsInstance[]>>
    retrieveDicomweb?: (id: string, ref: PacsInstanceRef) => Promise<Result<DicomInstanceMeta>>
    retrieveDimse?: (
      id: string,
      level: 'study' | 'series',
      studyUid: string,
      seriesUid?: string
    ) => Promise<Result<PacsRetrieveResult>>
    eegGetStatus?: () => Promise<Result<EngineStatus>>
    eegTestEngine?: (pythonPath?: string | null) => Promise<Result<EngineStatus>>
    eegRestart?: () => Promise<Result<EngineStatus>>
    eegPickFile?: () => Promise<Result<{ path: string } | null>>
    eegLoad?: (path: string) => Promise<Result<EegMetadata>>
    eegSignal?: (request: EegSignalRequest) => Promise<Result<EegSignalResult>>
    eegPsd?: (fileId: string, channel: string) => Promise<Result<EegPsdResult>>
    eegUnload?: (fileId: string) => Promise<Result<null>>
    settingsUpdate?: (patch: SettingsUpdate) => Promise<Result<SettingsSnapshot>>
    settingsGet?: () => Promise<Result<SettingsSnapshot>>
    settingsResetDefaults?: () => Promise<Result<SettingsSnapshot>>
    backendSaveConfig?: (input: BackendConfigInput) => Promise<Result<SettingsSnapshot>>
    backendTestConnection?: () => Promise<Result<BackendConnectionStatus>>
    backendAnalyzeEeg?: (path: string) => Promise<Result<BackendEegAnalysisResult>>
    updateGetState?: () => Promise<Result<UpdateState>>
    updateCheck?: () => Promise<Result<UpdateState>>
    updateCheckStartup?: () => Promise<Result<UpdateState>>
    updateDownload?: () => Promise<Result<UpdateState>>
    updateInstall?: () => Promise<Result<UpdateState>>
    updateSetFeedUrl?: (url: string) => Promise<Result<UpdateFeedConfig>>
    updateOpenDownloaded?: () => Promise<Result<null>>
  } = {}

  const cloneSnapshot = (): SettingsSnapshot => JSON.parse(JSON.stringify(controller.snapshot)) as SettingsSnapshot

  const updateSnapshot = (patch: SettingsUpdate): Result<SettingsSnapshot> => {
    const s = controller.snapshot.settings
    if (patch.pythonPath !== undefined) s.pythonPath = patch.pythonPath === null ? null : patch.pythonPath
    if (patch.pacsTimeoutMs !== undefined) s.pacsTimeoutMs = patch.pacsTimeoutMs
    if (patch.eegDefaultWindowSec !== undefined) s.eegDefaultWindowSec = patch.eegDefaultWindowSec
    if (patch.layout) s.layout = { ...s.layout, ...patch.layout }
    if (patch.ui) s.ui = { ...s.ui, ...patch.ui }
    return { ok: true, data: cloneSnapshot() }
  }

  const currentProfile = (id: string | null): PacsProfile | undefined =>
    controller.profilesState.profiles.find((p) => p.id === id)

  const api: MiaApi = {
    app: {
      getInfo: vi.fn(async () => ({ ok: true as const, data: controller.appInfo })),
      onMenuAction: vi.fn((callback: (action: MenuAction) => void) => menuEmitter.subscribe(callback))
    },
    settings: {
      get: vi.fn(() => (renderFns.settingsGet ? renderFns.settingsGet() : ok(cloneSnapshot()))),
      update: vi.fn(async (patch: SettingsUpdate) => {
        if (renderFns.settingsUpdate) return renderFns.settingsUpdate(patch)
        return updateSnapshot(patch)
      }),
      resetDefaults: vi.fn(async () => {
        if (renderFns.settingsResetDefaults) return renderFns.settingsResetDefaults()
        const result = updateSnapshot({ pythonPath: null, pacsTimeoutMs: 10000, eegDefaultWindowSec: 10 })
        return result
      }),
      addRecent: vi.fn(async (item: { kind: 'dicom' | 'eeg'; label: string; path: string }) => {
        controller.addRecentItem(item)
        return { ok: true as const, data: controller.snapshot.settings.recentItems }
      }),
      removeRecent: vi.fn(async (id: string) => {
        controller.snapshot.settings.recentItems = controller.snapshot.settings.recentItems.filter(
          (item) => item.id !== id
        )
        return { ok: true as const, data: controller.snapshot.settings.recentItems }
      }),
      clearRecent: vi.fn(async () => {
        controller.snapshot.settings.recentItems = []
        return { ok: true as const, data: [] }
      }),
      refreshRecentAvailability: vi.fn(async () => {
        const items = controller.snapshot.settings.recentItems.map((item) => ({
          ...item,
          available: controller.recentAvailability[item.path] ?? item.available ?? true
        }))
        controller.snapshot.settings.recentItems = items
        return { ok: true as const, data: items }
      })
    },
    devtools: {
      toggle: vi.fn(async () => {
        controller.devToolsState = { open: !controller.devToolsState.open }
        devtoolsEmitter.emit(controller.devToolsState)
        return { ok: true as const, data: controller.devToolsState }
      }),
      open: vi.fn(async () => {
        controller.devToolsState = { open: true }
        devtoolsEmitter.emit(controller.devToolsState)
        return { ok: true as const, data: controller.devToolsState }
      }),
      close: vi.fn(async () => {
        controller.devToolsState = { open: false }
        devtoolsEmitter.emit(controller.devToolsState)
        return { ok: true as const, data: controller.devToolsState }
      }),
      inspect: vi.fn(async () => ({ ok: true as const, data: null })),
      getState: vi.fn(async () => ({ ok: true as const, data: controller.devToolsState })),
      onStateChanged: vi.fn((callback: (state: DevToolsState) => void) => devtoolsEmitter.subscribe(callback))
    },
    dicom: {
      pickFiles: vi.fn(() =>
        renderFns.pickFiles ? renderFns.pickFiles() : ok(controller.pickFilesResult)
      ),
      pickFolder: vi.fn(() =>
        renderFns.pickFolder ? renderFns.pickFolder() : ok(controller.pickFolderResult)
      ),
      importPaths: vi.fn((paths: string[]) => {
        if (renderFns.importPaths) return renderFns.importPaths(paths)
        const result = controller.pickFilesResult ?? { imported: [], errors: [], scanned: 0 }
        return ok(result)
      }),
      render: vi.fn((request: DicomRenderRequest) => {
        if (renderFns.render) return renderFns.render(request)
        return ok(sampleDicomRender({ instanceId: request.instanceId }))
      }),
      getPathForFile: vi.fn((file: File) => {
        const maybe = file as File & { path?: string }
        return maybe.path ?? `/drop/${file.name}`
      })
    },
    pacs: {
      listProfiles: vi.fn(() => {
        if (renderFns.listProfiles) return renderFns.listProfiles()
        return ok(controller.profilesState)
      }),
      saveProfile: vi.fn(async (input: PacsProfileInput) => {
        if (renderFns.saveProfile) return renderFns.saveProfile(input)
        const id = input.id ?? `p${++profileSeq}`
        const stored: PacsProfile = {
          id,
          name: input.name,
          protocol: input.protocol,
          baseUrl: input.baseUrl,
          authType: input.authType,
          username: input.username,
          verifyTls: input.verifyTls,
          hasSecret: Boolean(input.secret) || Boolean(currentProfile(id)?.hasSecret),
          host: input.host,
          port: input.port,
          calledAeTitle: input.calledAeTitle,
          callingAeTitle: input.callingAeTitle
        }
        const list = controller.profilesState.profiles.filter((p) => p.id !== id)
        controller.profilesState = {
          profiles: [...list, stored],
          activeProfileId: input.id ? controller.profilesState.activeProfileId : id
        }
        if (controller.profilesState.activeProfileId === null) controller.profilesState.activeProfileId = id
        return { ok: true as const, data: controller.profilesState }
      }),
      deleteProfile: vi.fn(async (id: string) => {
        if (renderFns.deleteProfile) return renderFns.deleteProfile(id)
        const profiles = controller.profilesState.profiles.filter((p) => p.id !== id)
        const active =
          controller.profilesState.activeProfileId === id
            ? (profiles[0]?.id ?? null)
            : controller.profilesState.activeProfileId
        controller.profilesState = { profiles, activeProfileId: active }
        return { ok: true as const, data: controller.profilesState }
      }),
      setActiveProfile: vi.fn(async (id: string | null) => {
        if (renderFns.setActiveProfile) return renderFns.setActiveProfile(id)
        controller.profilesState = { ...controller.profilesState, activeProfileId: id }
        return { ok: true as const, data: controller.profilesState }
      }),
      testConnection: vi.fn((id: string) => {
        if (renderFns.testConnection) return renderFns.testConnection(id)
        const status: PacsConnectionStatus = { profileId: id, state: 'success', latencyMs: 42 }
        return ok(status)
      }),
      queryStudies: vi.fn((id: string, query: PacsQuery) => {
        if (renderFns.queryStudies) return renderFns.queryStudies(id, query)
        return ok([])
      }),
      querySeries: vi.fn((_id: string, studyUid: string) => {
        if (renderFns.querySeries) return renderFns.querySeries(_id, studyUid)
        return ok([])
      }),
      queryInstances: vi.fn((_id: string, studyUid: string, seriesUid: string) => {
        if (renderFns.queryInstances) return renderFns.queryInstances(_id, studyUid, seriesUid)
        return ok([])
      }),
      retrieveDicomwebInstance: vi.fn((id: string, ref: PacsInstanceRef) => {
        if (renderFns.retrieveDicomweb) return renderFns.retrieveDicomweb(id, ref)
        return ok(sampleDicomMeta({ instanceId: `pacs-${ref.sopInstanceUid}`, source: 'pacs' }))
      }),
      retrieveDimse: vi.fn(
        (id: string, level: 'study' | 'series', studyUid: string, seriesUid?: string) => {
          if (renderFns.retrieveDimse) return renderFns.retrieveDimse(id, level, studyUid, seriesUid)
          transferSeq += 1
          return ok({
            transferId: `t${transferSeq}`,
            instances: [],
            failures: 0,
            warnings: 0
          })
        }
      ),
      onTransferProgress: vi.fn((callback: (progress: PacsTransferProgress) => void) =>
        progressEmitter.subscribe(callback)
      )
    },
    eeg: {
      getStatus: vi.fn(() => {
        if (renderFns.eegGetStatus) return renderFns.eegGetStatus()
        return ok(controller.engineStatus)
      }),
      testEngine: vi.fn((pythonPath?: string | null) => {
        if (renderFns.eegTestEngine) return renderFns.eegTestEngine(pythonPath)
        const status: EngineStatus = {
          state: 'ready',
          pythonVersion: '3.12.16',
          mneVersion: '1.13.2',
          pythonPath: '/venv/bin/python'
        }
        return ok(status)
      }),
      restart: vi.fn(() => {
        if (renderFns.eegRestart) return renderFns.eegRestart()
        return ok(controller.engineStatus)
      }),
      pickFile: vi.fn(() => {
        if (renderFns.eegPickFile) return renderFns.eegPickFile()
        return ok(controller.eegPickPath ? { path: controller.eegPickPath } : null)
      }),
      load: vi.fn((path: string) => {
        if (renderFns.eegLoad) return renderFns.eegLoad(path)
        return ok(sampleEegMeta({ path, name: path.split('/').pop() ?? path }))
      }),
      signal: vi.fn((request: EegSignalRequest) => {
        if (renderFns.eegSignal) return renderFns.eegSignal(request)
        return ok(sampleEegSignal(request))
      }),
      psd: vi.fn((fileId: string, channel: string) => {
        if (renderFns.eegPsd) return renderFns.eegPsd(fileId, channel)
        return ok(samplePsd(fileId, channel))
      }),
      unload: vi.fn((fileId: string) => {
        if (renderFns.eegUnload) return renderFns.eegUnload(fileId)
        return ok(null)
      }),
      onStatusChanged: vi.fn((callback: (status: EngineStatus) => void) =>
        engineEmitter.subscribe(callback)
      )
    },
    backend: {
      saveConfig: vi.fn(async (input: BackendConfigInput) => {
        if (renderFns.backendSaveConfig) return renderFns.backendSaveConfig(input)
        const normalizedUrl =
          typeof input?.url === 'string' ? input.url.trim().replace(/\/+$/, '') || null : null
        const current = controller.snapshot.backend ?? { url: null, hasToken: false }
        let next = { ...current, url: normalizedUrl }
        if (input?.clearToken) {
          next = { url: normalizedUrl, hasToken: false }
        } else if (typeof input?.token === 'string' && input.token.trim() !== '') {
          next = { url: normalizedUrl, hasToken: true }
        }
        controller.snapshot.backend = next
        return { ok: true as const, data: cloneSnapshot() }
      }),
      testConnection: vi.fn(() => {
        if (renderFns.backendTestConnection) return renderFns.backendTestConnection()
        const status: BackendConnectionStatus = {
          state: 'error',
          message: '尚未設定遠端後端 URL，請先於設定頁輸入 x570 後端網址。'
        }
        return ok(status)
      }),
      analyzeEeg: vi.fn((path: string) => {
        if (renderFns.backendAnalyzeEeg) return renderFns.backendAnalyzeEeg(path)
        return ok(sampleBackendAnalysis())
      })
    },
    update: {
      getState: vi.fn(() =>
        renderFns.updateGetState ? renderFns.updateGetState() : ok(JSON.parse(JSON.stringify(controller.updateState)))
      ),
      check: vi.fn(() =>
        renderFns.updateCheck
          ? renderFns.updateCheck()
          : ok(JSON.parse(JSON.stringify(controller.updateState)))
      ),
      checkOnStartup: vi.fn(() =>
        renderFns.updateCheckStartup
          ? renderFns.updateCheckStartup()
          : ok(JSON.parse(JSON.stringify(controller.updateState)))
      ),
      download: vi.fn(() =>
        renderFns.updateDownload
          ? renderFns.updateDownload()
          : ok(JSON.parse(JSON.stringify(controller.updateState)))
      ),
      install: vi.fn(() =>
        renderFns.updateInstall
          ? renderFns.updateInstall()
          : ok(JSON.parse(JSON.stringify(controller.updateState)))
      ),
      setFeedUrl: vi.fn(async (url: string) => {
        if (renderFns.updateSetFeedUrl) return renderFns.updateSetFeedUrl(url)
        const normalized = typeof url === 'string' ? url.trim().replace(/\/+$/, '') : ''
        const config: UpdateFeedConfig =
          normalized === ''
            ? { feedUrl: null, source: 'none' }
            : { feedUrl: normalized, source: 'settings' }
        controller.updateState = { ...controller.updateState, feed: config }
        return { ok: true as const, data: config }
      }),
      openDownloaded: vi.fn(() =>
        renderFns.updateOpenDownloaded ? renderFns.updateOpenDownloaded() : ok(null)
      ),
      onStateChanged: vi.fn((callback: (state: UpdateState) => void) => updateEmitter.subscribe(callback))
    },
    clipboard: {
      writeText: vi.fn(async () => ({ ok: true as const, data: null }))
    }
  }

  controller.api = api
  const attach = api as unknown as { __renderFns?: typeof renderFns; __ok?: typeof ok; __fail?: typeof fail }
  attach.__renderFns = renderFns
  attach.__ok = ok
  attach.__fail = fail
  return controller
}

/** Override individual mock behaviours after creation (keeps vi.fn call history). */
export function mockFns(mia: MiaApi): Record<string, unknown> {
  return (mia as unknown as { __renderFns: Record<string, unknown> }).__renderFns
}

export function mockHelpers(mia: MiaApi): {
  ok<T>(data: T): Promise<Result<T>>
  fail<T = never>(code: string, message: string): Promise<Result<T>>
} {
  const attach = mia as unknown as {
    __ok: <T>(data: T) => Promise<Result<T>>
    __fail: <T = never>(code: string, message: string) => Promise<Result<T>>
  }
  return { ok: attach.__ok, fail: attach.__fail }
}

export function installMia(mia: MiaApi): void {
  ;(window as unknown as { mia?: MiaApi }).mia = mia
}

export function removeMia(): void {
  delete (window as unknown as { mia?: MiaApi }).mia
}

export function setWindowWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
  window.dispatchEvent(new Event('resize'))
}

export interface MockCanvasContext {
  calls: Array<{ method: string; args: unknown[] }>
  fillTexts: string[]
  styles: Record<string, unknown>
  ctx: CanvasRenderingContext2D
}

/** Minimal 2D context mock for jsdom (canvas is not implemented there). */
export function createCanvasMock(): MockCanvasContext {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const fillTexts: string[] = []
  const styles: Record<string, unknown> = {}
  const methods = [
    'save',
    'restore',
    'clearRect',
    'fillRect',
    'beginPath',
    'moveTo',
    'lineTo',
    'stroke',
    'closePath',
    'rect',
    'clip',
    'setTransform',
    'translate',
    'scale',
    'fillText',
    'strokeText',
    'arc'
  ]
  const ctx: Record<string, unknown> = {
    canvas: null,
    calls,
    fillTexts,
    styles,
    putImageData: (...args: unknown[]) => calls.push({ method: 'putImageData', args }),
    createImageData: (w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4)
    }),
    measureText: (text: string) => ({ width: text.length * 6 })
  }
  for (const name of methods) {
    ctx[name] = (...args: unknown[]) => {
      calls.push({ method: name, args })
      if (name === 'fillText') fillTexts.push(String(args[0]))
    }
  }
  for (const prop of ['fillStyle', 'strokeStyle', 'lineWidth', 'font', 'textBaseline', 'globalAlpha']) {
    Object.defineProperty(ctx, prop, {
      get: () => styles[prop],
      set: (value: unknown) => {
        styles[prop] = value
      },
      configurable: true
    })
  }
  ctx.canvas = null
  return { calls, fillTexts, styles, ctx: ctx as unknown as CanvasRenderingContext2D }
}

export function installCanvasMock(): MockCanvasContext {
  const mock = createCanvasMock()
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    writable: true,
    value: function getContext(this: HTMLCanvasElement) {
      const c = mock.ctx as unknown as { canvas: HTMLCanvasElement | null }
      c.canvas = this
      return mock.ctx
    }
  })
  return mock
}

export function uninstallCanvasMock(): void {
  delete (HTMLCanvasElement.prototype as unknown as { getContext?: unknown }).getContext
}

// Shared types used by the main process, preload bridge and renderer.

export type ModuleId = 'home' | 'dicom' | 'pacs' | 'eeg' | 'settings'

export interface AppError {
  code: string
  message: string
  details?: string
}

export type Result<T> = { ok: true; data: T } | { ok: false; error: AppError }

export interface FieldError {
  field: string
  message: string
}

// ---------------------------------------------------------------------------
// Settings & layout
// ---------------------------------------------------------------------------

export interface LayoutSettings {
  asideWidth: number
  sidePaneWidth: number
  sidePaneCollapsed: boolean
}

export interface WindowBounds {
  x?: number
  y?: number
  width: number
  height: number
  maximized: boolean
}

export type RecentItemKind = 'dicom' | 'eeg'

export interface RecentItem {
  id: string
  kind: RecentItemKind
  label: string
  path: string
  openedAt: string
  available?: boolean
}

export interface AppSettings {
  version: 1
  pythonPath: string | null
  pacsTimeoutMs: number
  eegDefaultWindowSec: number
  layout: LayoutSettings
  windowBounds: WindowBounds | null
  recentItems: RecentItem[]
  ui: {
    lastModule: ModuleId
  }
}

export interface SettingsUpdate {
  pythonPath?: string | null
  pacsTimeoutMs?: number
  eegDefaultWindowSec?: number
  layout?: Partial<LayoutSettings>
  ui?: Partial<AppSettings['ui']>
}

export interface BackendConfigState {
  url: string | null
  hasToken: boolean
  tokenWeakStorage?: boolean
}

export interface BackendConfigInput {
  url: string
  /** New token; omit or empty to keep an existing token. */
  token?: string
  /** Remove any stored token. */
  clearToken?: boolean
}

export interface SettingsSnapshot {
  settings: AppSettings
  warning: string | null
  userDataPath: string
  appVersion: string
  isPackaged: boolean
  backend: BackendConfigState
}

export interface AppInfo {
  name: string
  version: string
  electron: string
  chrome: string
  node: string
  platform: string
  arch: string
  userDataPath: string
  isPackaged: boolean
}

// ---------------------------------------------------------------------------
// DevTools / menu
// ---------------------------------------------------------------------------

export interface DevToolsState {
  open: boolean
}

export type MenuActionType =
  | 'open-dicom-files'
  | 'open-dicom-folder'
  | 'open-eeg-file'
  | 'toggle-side-pane'
  | 'navigate'
  | 'show-about'

export interface MenuAction {
  type: MenuActionType
  payload?: string
}

// ---------------------------------------------------------------------------
// DICOM
// ---------------------------------------------------------------------------

export interface DicomTag {
  tag: string
  vr: string
  name: string
  value: string
  level: number
}

export interface DicomWindowPreset {
  center: number
  width: number
  label?: string
}

export interface DicomInstanceMeta {
  instanceId: string
  source: 'local' | 'pacs'
  sourcePath?: string
  sopInstanceUid: string
  sopClassUid: string
  studyInstanceUid: string
  seriesInstanceUid: string
  modality: string
  patientName: string
  patientId: string
  studyDate: string
  studyDescription: string
  seriesNumber: string
  seriesDescription: string
  instanceNumber: number | null
  rows: number
  columns: number
  transferSyntaxUid: string
  bitsAllocated: number
  numberOfFrames: number
  windowPresets: DicomWindowPreset[]
  rescaleSlope: number
  rescaleIntercept: number
  hasPixelData: boolean
  isColor: boolean
  tags: DicomTag[]
}

export interface DicomImportError {
  path: string
  message: string
}

export interface DicomImportResult {
  imported: DicomInstanceMeta[]
  errors: DicomImportError[]
  scanned: number
}

export interface DicomRenderRequest {
  instanceId: string
  frame?: number
  windowCenter?: number
  windowWidth?: number
}

export interface DicomRenderResult {
  instanceId: string
  width: number
  height: number
  pixels: Uint8Array
  windowCenter: number | null
  windowWidth: number | null
  frame: number
  frames: number
  isColor: boolean
  defaultCenter: number | null
  defaultWidth: number | null
}

// ---------------------------------------------------------------------------
// PACS
// ---------------------------------------------------------------------------

export type PacsProtocol = 'dicomweb' | 'dimse'
export type PacsAuthType = 'none' | 'basic' | 'bearer'

export interface PacsProfileInput {
  id?: string
  name: string
  protocol: PacsProtocol
  baseUrl?: string
  authType?: PacsAuthType
  username?: string
  /** Plain secret on save only. Never returned by the main process. */
  secret?: string
  verifyTls?: boolean
  host?: string
  port?: number
  calledAeTitle?: string
  callingAeTitle?: string
}

/** Profile DTO exposed to the renderer. Contains no secret material. */
export interface PacsProfile {
  id: string
  name: string
  protocol: PacsProtocol
  baseUrl?: string
  authType?: PacsAuthType
  username?: string
  verifyTls?: boolean
  hasSecret: boolean
  secretWeakStorage?: boolean
  host?: string
  port?: number
  calledAeTitle?: string
  callingAeTitle?: string
}

export interface PacsProfilesState {
  profiles: PacsProfile[]
  activeProfileId: string | null
}

export type PacsConnectionState = 'untested' | 'testing' | 'success' | 'error'

export interface PacsConnectionStatus {
  profileId: string
  state: PacsConnectionState
  message?: string
  latencyMs?: number
  testedAt?: string
}

export interface PacsQuery {
  patientName?: string
  patientId?: string
  studyDateFrom?: string
  studyDateTo?: string
  modality?: string
  accessionNumber?: string
  studyDescription?: string
}

export interface PacsStudy {
  studyInstanceUid: string
  patientName: string
  patientId: string
  studyDate: string
  studyDescription: string
  modalities: string
  accessionNumber: string
  numberOfSeries: number | null
  numberOfInstances: number | null
}

export interface PacsSeries {
  studyInstanceUid: string
  seriesInstanceUid: string
  modality: string
  seriesDescription: string
  seriesNumber: string
  numberOfInstances: number | null
}

export interface PacsInstance {
  studyInstanceUid: string
  seriesInstanceUid: string
  sopInstanceUid: string
  sopClassUid: string
  instanceNumber: number | null
  rows: number | null
  columns: number | null
  transferSyntaxUid: string
}

export interface PacsInstanceRef {
  studyInstanceUid: string
  seriesInstanceUid: string
  sopInstanceUid: string
}

export interface PacsTransferProgress {
  transferId: string
  profileId: string
  level: 'study' | 'series'
  completed: number
  remaining: number
  failures: number
  warnings: number
  done: boolean
  message?: string
}

export interface PacsRetrieveResult {
  transferId: string
  instances: DicomInstanceMeta[]
  failures: number
  warnings: number
  message?: string
}

// ---------------------------------------------------------------------------
// EEG
// ---------------------------------------------------------------------------

export type EngineState = 'not-started' | 'starting' | 'ready' | 'restarting' | 'unavailable'

export interface EngineStatus {
  state: EngineState
  message?: string
  pythonPath?: string
  resolvedFrom?: 'setting' | 'env' | '.venv' | 'path'
  candidate?: string
  mneVersion?: string
  pythonVersion?: string
}

export interface EegChannel {
  name: string
  type: string
  unit: string
}

export interface EegAnnotation {
  onset: number
  duration: number
  description: string
}

export interface EegMetadata {
  fileId: string
  path: string
  name: string
  format: string
  sfreq: number
  nChannels: number
  durationSec: number
  startTime: string | null
  highpass: number | null
  lowpass: number | null
  channels: EegChannel[]
  annotations: EegAnnotation[]
  nAnnotations: number
}

export interface EegSignalRequest {
  fileId: string
  channels: string[]
  t0: number
  t1: number
  widthPx: number
}

export interface EegSignalChannelData {
  channel: string
  /** Flat [min0, max0, min1, max1, ...] array with 2 values per pixel column (µV). */
  minMax: number[]
}

export interface EegSignalResult {
  fileId: string
  t0: number
  t1: number
  columns: number
  sfreq: number
  channels: EegSignalChannelData[]
}

export interface EegPsdResult {
  fileId: string
  channel: string
  freqs: number[]
  psdDb: number[]
  peakFrequency: number
}

// ---------------------------------------------------------------------------
// Remote GPU backend (x570)
// ---------------------------------------------------------------------------

export interface BackendInfo {
  service: string
  version: string
  pythonVersion: string
  mneVersion: string
  torchVersion: string
  cudaAvailable: boolean
  deviceName: string
}

export interface BackendConnectionStatus {
  state: 'success' | 'error'
  message?: string
  latencyMs?: number
  info?: BackendInfo
}

export interface BackendBandPowers {
  delta: number
  theta: number
  alpha: number
  beta: number
  gamma: number
}

export interface BackendEegChannelResult {
  name: string
  type: string
  unit: string
  dominantFrequencyHz: number
  bands: BackendBandPowers
  relativeBands: BackendBandPowers
}

export interface BackendEegAnalysisFile {
  name: string
  format: string
  sfreq: number
  nChannels: number
  analyzedChannels: number
  durationSec: number
  analyzedSeconds: number
}

export interface BackendEegAnalysisEngine {
  name: string
  version: string
  device: string
  torchVersion: string
  cudaAvailable: boolean
  deviceName: string
  mneVersion: string
  pythonVersion: string
}

export interface BackendEegAnalysisResult {
  file: BackendEegAnalysisFile
  engine: BackendEegAnalysisEngine
  channels: BackendEegChannelResult[]
  elapsedMs: number
  analyzedAt: string
}

// ---------------------------------------------------------------------------
// Application updates (electron-updater + self-hosted generic feed)
// ---------------------------------------------------------------------------

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'error'

export type UpdateFeedSource = 'env' | 'settings' | 'bundled' | 'github' | 'backend' | 'none'

export interface UpdateFeedConfig {
  feedUrl: string | null
  source: UpdateFeedSource
}

export interface UpdateProgress {
  percent: number
  transferred: number
  total: number
}

export type UpdateManualReason = 'unsigned-macos' | 'not-appimage' | 'not-packaged'

export interface UpdateErrorInfo {
  stage: 'check' | 'download' | 'install'
  message: string
}

export interface UpdateState {
  status: UpdateStatus
  currentVersion: string
  platform: string
  arch: string
  latestVersion?: string
  releaseNotes?: string
  releaseDate?: string
  progress?: UpdateProgress
  downloadedPath?: string
  manualInstall?: boolean
  manualReason?: UpdateManualReason
  error?: UpdateErrorInfo
  feed: UpdateFeedConfig
}

// ---------------------------------------------------------------------------
// Preload bridge API
// ---------------------------------------------------------------------------

export type Unsubscribe = () => void

export interface MiaApi {
  app: {
    getInfo(): Promise<Result<AppInfo>>
    onMenuAction(callback: (action: MenuAction) => void): Unsubscribe
  }
  settings: {
    get(): Promise<Result<SettingsSnapshot>>
    update(patch: SettingsUpdate): Promise<Result<SettingsSnapshot>>
    resetDefaults(): Promise<Result<SettingsSnapshot>>
    addRecent(item: { kind: RecentItemKind; label: string; path: string }): Promise<Result<RecentItem[]>>
    removeRecent(id: string): Promise<Result<RecentItem[]>>
    clearRecent(): Promise<Result<RecentItem[]>>
    refreshRecentAvailability(): Promise<Result<RecentItem[]>>
  }
  devtools: {
    toggle(): Promise<Result<DevToolsState>>
    open(): Promise<Result<DevToolsState>>
    close(): Promise<Result<DevToolsState>>
    inspect(x: number, y: number): Promise<Result<null>>
    getState(): Promise<Result<DevToolsState>>
    onStateChanged(callback: (state: DevToolsState) => void): Unsubscribe
  }
  dicom: {
    pickFiles(): Promise<Result<DicomImportResult | null>>
    pickFolder(): Promise<Result<DicomImportResult | null>>
    importPaths(paths: string[]): Promise<Result<DicomImportResult>>
    render(request: DicomRenderRequest): Promise<Result<DicomRenderResult>>
    getPathForFile(file: File): string
  }
  pacs: {
    listProfiles(): Promise<Result<PacsProfilesState>>
    saveProfile(input: PacsProfileInput): Promise<Result<PacsProfilesState>>
    deleteProfile(id: string): Promise<Result<PacsProfilesState>>
    setActiveProfile(id: string | null): Promise<Result<PacsProfilesState>>
    testConnection(profileId: string): Promise<Result<PacsConnectionStatus>>
    queryStudies(profileId: string, query: PacsQuery): Promise<Result<PacsStudy[]>>
    querySeries(profileId: string, studyInstanceUid: string): Promise<Result<PacsSeries[]>>
    queryInstances(profileId: string, studyInstanceUid: string, seriesInstanceUid: string): Promise<Result<PacsInstance[]>>
    retrieveDicomwebInstance(profileId: string, ref: PacsInstanceRef): Promise<Result<DicomInstanceMeta>>
    retrieveDimse(
      profileId: string,
      level: 'study' | 'series',
      studyInstanceUid: string,
      seriesInstanceUid?: string
    ): Promise<Result<PacsRetrieveResult>>
    onTransferProgress(callback: (progress: PacsTransferProgress) => void): Unsubscribe
  }
  eeg: {
    getStatus(): Promise<Result<EngineStatus>>
    testEngine(pythonPath?: string | null): Promise<Result<EngineStatus>>
    restart(): Promise<Result<EngineStatus>>
    pickFile(): Promise<Result<{ path: string } | null>>
    load(path: string): Promise<Result<EegMetadata>>
    signal(request: EegSignalRequest): Promise<Result<EegSignalResult>>
    psd(fileId: string, channel: string): Promise<Result<EegPsdResult>>
    unload(fileId: string): Promise<Result<null>>
    onStatusChanged(callback: (status: EngineStatus) => void): Unsubscribe
  }
  backend: {
    saveConfig(input: BackendConfigInput): Promise<Result<SettingsSnapshot>>
    testConnection(): Promise<Result<BackendConnectionStatus>>
    analyzeEeg(path: string): Promise<Result<BackendEegAnalysisResult>>
  }
  update: {
    getState(): Promise<Result<UpdateState>>
    check(): Promise<Result<UpdateState>>
    /** Silent startup check: main only emits state events when a newer version exists. */
    checkOnStartup(): Promise<Result<UpdateState>>
    download(): Promise<Result<UpdateState>>
    install(): Promise<Result<UpdateState>>
    setFeedUrl(url: string): Promise<Result<UpdateFeedConfig>>
    openDownloaded(): Promise<Result<null>>
    onStateChanged(callback: (state: UpdateState) => void): Unsubscribe
  }
  clipboard: {
    writeText(text: string): Promise<Result<null>>
  }
}

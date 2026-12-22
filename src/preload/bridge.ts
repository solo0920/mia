import { EVENT_CHANNELS, INVOKE_CHANNELS, IPC } from '../shared/channels'
import { toAppError } from '../shared/errors'
import { validateEegPatternEvent } from '../shared/validation'
import type {
  AnalysisCancelJobResult,
  AnalysisExportResult,
  AnalysisJob,
  AnalysisJobEvent,
  AnalysisLoadedResult,
  AnalysisPreviewRequest,
  AnalysisPreviewResult,
  AnalysisRunDetail,
  AnalysisRunSummary,
  AnalysisRuntimeStatus,
  AnalysisSourceInfo,
  AnalysisStartJobRequest,
  AccountState,
  AppInfo,
  AppLocations,
  GoogleAuthConfigInput,
  GoogleAuthConfigState,
  ImportedCodeTheme,
  PyTorchComparisonReport,
  PyTorchEvaluationReport,
  PyTorchEvaluationRequest,
  PyTorchModelOverview,
  PyTorchModelSource,
  PyTorchSaveSourceInput,
  PyTorchSaveSourceResult,
  PyTorchSourceAnalysis,
  PyTorchTrainingJob,
  PyTorchTrainingSubmitInput,
  PyTorchWorkbenchContext,
  BackendConfigInput,
  BackendConnectionStatus,
  BackendEegAnalysisResult,
  DatasetGateDecision,
  DatasetSummary,
  DatasetVerifyInput,
  CreateDownloadJobInput,
  DataSourceCatalog,
  DevToolsState,
  DownloadJob,
  DicomImportResult,
  DicomInstanceMeta,
  DicomRenderRequest,
  DicomRenderResult,
  DicomWaveformEnvelopeRequest,
  DicomWaveformEnvelopeResult,
  EegFileFingerprintResult,
  EegMetadata,
  EegPatternCancelResult,
  EegPatternEvent,
  EegPatternSearchRequest,
  EegPatternSearchResult,
  EegPsdResult,
  EegSignalRequest,
  EegStreamChunkEvent,
  EegStreamStatus,
  EegSignalResult,
  EngineStatus,
  LibraryCatalog,
  LibraryReadTextInput,
  LibraryTextPreview,
  MenuAction,
  MiaApi,
  OpenSpecAcceptanceOverview,
  OpenSpecApplyPreflight,
  OpenSpecApplyState,
  OpenSpecArchiveResult,
  OpenSpecDocument,
  OpenSpecOverview,
  OpenSpecSetAllTasksInput,
  OpenSpecSetDocumentAcceptanceInput,
  OpenSpecSetDocumentAcceptanceResult,
  OpenSpecTaskToggleInput,
  OpenSpecTaskToggleResult,
  PacsConnectionStatus,
  PacsInstance,
  PacsInstanceRef,
  PacsProfileInput,
  PacsProfilesState,
  PacsQuery,
  PacsRetrieveResult,
  PacsSeries,
  PacsStudy,
  PacsTransferProgress,
  ProjectDoc,
  QualityReport,
  RecentItem,
  RecentItemKind,
  Result,
  SettingsSnapshot,
  SettingsUpdate,
  SourceHealthCheckInput,
  SourceRegistryOverview,
  Unsubscribe,
  UpdateFeedConfig,
  UpdateState
} from '../shared/types'

export interface BridgeDeps {
  /** Perform an allowlisted IPC invoke. May reject; the bridge normalises errors. */
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  /** Subscribe to an allowlisted main→renderer event. Returns an unsubscribe fn. */
  on(channel: string, listener: (payload: unknown) => void): () => void
  /** Resolve a dropped File/Blob to an absolute filesystem path. */
  getPathForFile(file: File): string
}

const INVOKE_SET = new Set<string>(INVOKE_CHANNELS)
const EVENT_SET = new Set<string>(EVENT_CHANNELS)

export function isAllowedInvokeChannel(channel: string): boolean {
  return INVOKE_SET.has(channel)
}

export function isAllowedEventChannel(channel: string): boolean {
  return EVENT_SET.has(channel)
}

function deepFreeze<T extends object>(value: T): T {
  for (const key of Object.keys(value) as Array<keyof T>) {
    const child = value[key]
    if (child && typeof child === 'object' && !Object.isFrozen(child)) deepFreeze(child as object)
  }
  return Object.freeze(value)
}

/**
 * Build the frozen `window.mia` bridge API. Kept free of Electron runtime
 * imports so it can be unit-tested; `src/preload/index.ts` wires the real
 * ipcRenderer/webUtils functions in.
 */
export function createMiaBridge(deps: BridgeDeps): MiaApi {
  const invoke = async <T>(channel: string, ...args: unknown[]): Promise<Result<T>> => {
    if (!INVOKE_SET.has(channel)) {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `不允許的 IPC 通道：${channel}` } }
    }
    try {
      const result = await deps.invoke(channel, ...args)
      if (result && typeof result === 'object' && typeof (result as { ok?: unknown }).ok === 'boolean') {
        return result as Result<T>
      }
      return { ok: false, error: { code: 'INVALID_RESPONSE', message: '主程序回傳了無效的回應' } }
    } catch (err) {
      return { ok: false, error: toAppError(err) }
    }
  }

  const subscribe = <T>(channel: string, callback: (payload: T) => void): Unsubscribe => {
    if (!EVENT_SET.has(channel)) return () => {}
    if (typeof callback !== 'function') return () => {}
    let active = true
    const unsubscribe = deps.on(channel, (payload) => {
      if (!active) return
      try {
        callback(payload as T)
      } catch {
        /* listener errors must not break the bridge */
      }
    })
    return () => {
      if (!active) return
      active = false
      try {
        unsubscribe()
      } catch {
        /* ignore */
      }
    }
  }

  const api: MiaApi = {
    app: {
      getInfo: () => invoke<AppInfo>(IPC.appInfo),
      getLocations: () => invoke<AppLocations>(IPC.appGetLocations),
      revealDataRoot: () => invoke<null>(IPC.appRevealDataRoot),
      listProjectDocs: () => invoke<ProjectDoc[]>(IPC.appListProjectDocs),
      openProjectDoc: (path: string) => invoke<null>(IPC.appOpenProjectDoc, path),
      onMenuAction: (callback: (action: MenuAction) => void) => subscribe<MenuAction>(IPC.appMenuAction, callback)
    },
    settings: {
      get: () => invoke<SettingsSnapshot>(IPC.settingsGet),
      update: (patch: SettingsUpdate) => invoke<SettingsSnapshot>(IPC.settingsUpdate, patch),
      resetDefaults: () => invoke<SettingsSnapshot>(IPC.settingsResetDefaults),
      addRecent: (item: { kind: RecentItemKind; label: string; path: string }) =>
        invoke<RecentItem[]>(IPC.settingsAddRecent, item),
      removeRecent: (id: string) => invoke<RecentItem[]>(IPC.settingsRemoveRecent, id),
      clearRecent: () => invoke<RecentItem[]>(IPC.settingsClearRecent),
      refreshRecentAvailability: () => invoke<RecentItem[]>(IPC.settingsRefreshRecent)
    },
    account: {
      getState: () => invoke<AccountState>(IPC.accountGetState),
      getGoogleConfig: () => invoke<GoogleAuthConfigState>(IPC.accountGetGoogleConfig),
      saveGoogleConfig: (input: GoogleAuthConfigInput) =>
        invoke<GoogleAuthConfigState>(IPC.accountSaveGoogleConfig, input),
      signInWithGoogle: () => invoke<AccountState>(IPC.accountSignInWithGoogle),
      logout: () => invoke<AccountState>(IPC.accountLogout)
    },
    devtools: {
      toggle: () => invoke<DevToolsState>(IPC.devtoolsToggle),
      open: () => invoke<DevToolsState>(IPC.devtoolsOpen),
      close: () => invoke<DevToolsState>(IPC.devtoolsClose),
      inspect: (x: number, y: number) => invoke<null>(IPC.devtoolsInspect, x, y),
      getState: () => invoke<DevToolsState>(IPC.devtoolsGetState),
      onStateChanged: (callback: (state: DevToolsState) => void) =>
        subscribe<DevToolsState>(IPC.devtoolsStateChanged, callback)
    },
    dicom: {
      pickFiles: () => invoke<DicomImportResult | null>(IPC.dicomPickFiles),
      pickFolder: () => invoke<DicomImportResult | null>(IPC.dicomPickFolder),
      importPaths: (paths: string[]) => invoke<DicomImportResult>(IPC.dicomImportPaths, paths),
      render: (request: DicomRenderRequest) => invoke<DicomRenderResult>(IPC.dicomRender, request),
      waveformEnvelope: (request: DicomWaveformEnvelopeRequest) =>
        invoke<DicomWaveformEnvelopeResult>(IPC.dicomWaveformEnvelope, request),
      getPathForFile: (file: File): string => {
        try {
          return deps.getPathForFile(file)
        } catch {
          return ''
        }
      }
    },
    pacs: {
      listProfiles: () => invoke<PacsProfilesState>(IPC.pacsListProfiles),
      saveProfile: (input: PacsProfileInput) => invoke<PacsProfilesState>(IPC.pacsSaveProfile, input),
      deleteProfile: (id: string) => invoke<PacsProfilesState>(IPC.pacsDeleteProfile, id),
      setActiveProfile: (id: string | null) => invoke<PacsProfilesState>(IPC.pacsSetActiveProfile, id),
      testConnection: (profileId: string) => invoke<PacsConnectionStatus>(IPC.pacsTestConnection, profileId),
      queryStudies: (profileId: string, query: PacsQuery) =>
        invoke<PacsStudy[]>(IPC.pacsQueryStudies, profileId, query),
      querySeries: (profileId: string, studyInstanceUid: string) =>
        invoke<PacsSeries[]>(IPC.pacsQuerySeries, profileId, studyInstanceUid),
      queryInstances: (profileId: string, studyInstanceUid: string, seriesInstanceUid: string) =>
        invoke<PacsInstance[]>(IPC.pacsQueryInstances, profileId, studyInstanceUid, seriesInstanceUid),
      retrieveDicomwebInstance: (profileId: string, ref: PacsInstanceRef) =>
        invoke<DicomInstanceMeta>(IPC.pacsRetrieveDicomweb, profileId, ref),
      retrieveDimse: (profileId: string, level: 'study' | 'series', studyInstanceUid: string, seriesInstanceUid?: string) =>
        invoke<PacsRetrieveResult>(
          IPC.pacsRetrieveDimse,
          profileId,
          level,
          studyInstanceUid,
          seriesInstanceUid
        ),
      onTransferProgress: (callback: (progress: PacsTransferProgress) => void) =>
        subscribe<PacsTransferProgress>(IPC.pacsTransferProgress, callback)
    },
    eeg: {
      getStatus: () => invoke<EngineStatus>(IPC.eegGetStatus),
      testEngine: (pythonPath?: string | null) =>
        pythonPath === undefined
          ? invoke<EngineStatus>(IPC.eegTest)
          : invoke<EngineStatus>(IPC.eegTest, pythonPath),
      restart: () => invoke<EngineStatus>(IPC.eegRestart),
      pickFile: () => invoke<{ path: string } | null>(IPC.eegPickFile),
      load: (path: string) => invoke<EegMetadata>(IPC.eegLoad, path),
      signal: (request: EegSignalRequest) => invoke<EegSignalResult>(IPC.eegSignal, request),
      psd: (fileId: string, channel: string) => invoke<EegPsdResult>(IPC.eegPsd, fileId, channel),
      unload: (fileId: string) => invoke<null>(IPC.eegUnload, fileId),
      detectPatterns: (request: EegPatternSearchRequest) =>
        invoke<EegPatternSearchResult>(IPC.eegPatternDetect, request),
      cancelPatternSearch: (searchId: string) =>
        invoke<EegPatternCancelResult>(IPC.eegPatternCancel, searchId),
      getFileFingerprint: (fileId: string) =>
        invoke<EegFileFingerprintResult>(IPC.eegPatternFingerprint, fileId),
      onStatusChanged: (callback: (status: EngineStatus) => void) =>
        subscribe<EngineStatus>(IPC.eegStatusChanged, callback),
      onPatternEvent: (callback: (event: EegPatternEvent) => void) =>
        subscribe<EegPatternEvent>(IPC.eegPatternEvent, (event) => {
          const validation = validateEegPatternEvent(event)
          if (validation.ok) callback(validation.value)
        })
    },
    eegAnalysis: {
      getRuntimeStatus: (force?: boolean) =>
        force === true
          ? invoke<AnalysisRuntimeStatus>(IPC.eegAnalysisGetRuntimeStatus, true)
          : invoke<AnalysisRuntimeStatus>(IPC.eegAnalysisGetRuntimeStatus),
      getSourceInfo: (sourcePath: string) =>
        invoke<AnalysisSourceInfo>(IPC.eegAnalysisGetSourceInfo, sourcePath),
      preview: (request: AnalysisPreviewRequest) =>
        invoke<AnalysisPreviewResult>(IPC.eegAnalysisPreview, request),
      startJob: (request: AnalysisStartJobRequest) =>
        invoke<AnalysisJob>(IPC.eegAnalysisStartJob, request),
      cancelJob: (jobId: string) => invoke<AnalysisCancelJobResult>(IPC.eegAnalysisCancelJob, jobId),
      listJobs: () => invoke<AnalysisJob[]>(IPC.eegAnalysisGetJobs),
      getJob: (jobId: string) => invoke<AnalysisJob | null>(IPC.eegAnalysisGetJob, jobId),
      retryJob: (jobId: string) => invoke<AnalysisJob>(IPC.eegAnalysisRetryJob, jobId),
      listRuns: () => invoke<AnalysisRunSummary[]>(IPC.eegAnalysisListRuns),
      getRun: (runId: string) => invoke<AnalysisRunDetail>(IPC.eegAnalysisGetRun, runId),
      loadResult: (runId: string) => invoke<AnalysisLoadedResult>(IPC.eegAnalysisLoadResult, runId),
      exportResult: (runId: string, kind: 'fif' | 'manifest') =>
        invoke<AnalysisExportResult>(IPC.eegAnalysisExportResult, runId, kind),
      onJobEvent: (callback: (event: AnalysisJobEvent) => void) =>
        subscribe<AnalysisJobEvent>(IPC.eegAnalysisJobEvent, callback)
    },
    backend: {
      saveConfig: (input: BackendConfigInput) => invoke<SettingsSnapshot>(IPC.backendSaveConfig, input),
      testConnection: () => invoke<BackendConnectionStatus>(IPC.backendTestConnection),
      analyzeEeg: (path: string) => invoke<BackendEegAnalysisResult>(IPC.backendAnalyzeEeg, path)
    },
    pytorch: {
      overview: (refresh?: boolean) =>
        refresh === true
          ? invoke<PyTorchModelOverview>(IPC.pytorchOverview, true)
          : invoke<PyTorchModelOverview>(IPC.pytorchOverview),
      getSource: (modelId: string) => invoke<PyTorchModelSource>(IPC.pytorchGetSource, modelId),
      importTheme: () => invoke<ImportedCodeTheme | null>(IPC.pytorchImportTheme),
      analyzeSource: (modelId: string, sourceSha256?: string) =>
        sourceSha256 === undefined
          ? invoke<PyTorchSourceAnalysis>(IPC.pytorchAnalyzeSource, modelId)
          : invoke<PyTorchSourceAnalysis>(IPC.pytorchAnalyzeSource, modelId, sourceSha256),
      saveSource: (input: PyTorchSaveSourceInput) =>
        invoke<PyTorchSaveSourceResult>(IPC.pytorchSaveSource, input),
      workbenchContext: () => invoke<PyTorchWorkbenchContext>(IPC.pytorchWorkbenchContext),
      submitTraining: (input: PyTorchTrainingSubmitInput) =>
        invoke<PyTorchTrainingJob>(IPC.pytorchSubmitTraining, input),
      listTrainingJobs: () => invoke<PyTorchTrainingJob[]>(IPC.pytorchListTrainingJobs),
      evaluateModel: (input: PyTorchEvaluationRequest) =>
        invoke<PyTorchEvaluationReport>(IPC.pytorchEvaluateModel, input),
      listEvaluations: () => invoke<PyTorchEvaluationReport[]>(IPC.pytorchListEvaluations),
      comparisonReport: () => invoke<PyTorchComparisonReport>(IPC.pytorchComparisonReport)
    },
    datasets: {
      list: () => invoke<DatasetSummary[]>(IPC.datasetsList),
      verify: (input: DatasetVerifyInput) => invoke<DatasetGateDecision>(IPC.datasetsVerify, input)
    },
    library: {
      catalog: () => invoke<LibraryCatalog>(IPC.libraryCatalog),
      refresh: () => invoke<LibraryCatalog>(IPC.libraryRefresh),
      readText: (input: LibraryReadTextInput) =>
        invoke<LibraryTextPreview>(IPC.libraryReadText, input),
      inspectQuality: (sourceId: string, verifyHashes?: boolean) =>
        invoke<QualityReport>(IPC.libraryInspectQuality, {
          sourceId,
          verifyHashes: verifyHashes === true
        }),
      qualityReport: (sourceId: string) =>
        invoke<QualityReport | null>(IPC.libraryQualityReport, { sourceId })
    },
    sources: {
      overview: () => invoke<SourceRegistryOverview>(IPC.sourcesOverview),
      refresh: () => invoke<SourceRegistryOverview>(IPC.sourcesRefresh),
      checkHealth: (input?: SourceHealthCheckInput) =>
        invoke<SourceRegistryOverview>(IPC.sourcesCheckHealth, input)
    },
    downloads: {
      catalog: () => invoke<DataSourceCatalog>(IPC.downloadsCatalog),
      createJob: (input: CreateDownloadJobInput) =>
        invoke<DownloadJob>(IPC.downloadsCreateJob, input),
      listJobs: () => invoke<DownloadJob[]>(IPC.downloadsListJobs),
      getJob: (jobId: string) => invoke<DownloadJob>(IPC.downloadsGetJob, jobId),
      cancelJob: (jobId: string) => invoke<DownloadJob>(IPC.downloadsCancelJob, jobId),
      resumeJob: (jobId: string) => invoke<DownloadJob>(IPC.downloadsResumeJob, jobId)
    },
    update: {
      getState: () => invoke<UpdateState>(IPC.updateGetState),
      check: () => invoke<UpdateState>(IPC.updateCheck),
      checkOnStartup: () => invoke<UpdateState>(IPC.updateCheckStartup),
      download: () => invoke<UpdateState>(IPC.updateDownload),
      install: () => invoke<UpdateState>(IPC.updateInstall),
      setFeedUrl: (url: string) => invoke<UpdateFeedConfig>(IPC.updateSetFeedUrl, url),
      openDownloaded: () => invoke<null>(IPC.updateOpenDownloaded),
      onStateChanged: (callback: (state: UpdateState) => void) =>
        subscribe<UpdateState>(IPC.updateStateChanged, callback)
    },
    openspec: {
      overview: () => invoke<OpenSpecOverview>(IPC.openspecOverview),
      acceptanceOverview: () =>
        invoke<OpenSpecAcceptanceOverview>(IPC.openspecAcceptanceOverview),
      readDocument: (path: string) => invoke<OpenSpecDocument>(IPC.openspecReadDocument, path),
      toggleTask: (input: OpenSpecTaskToggleInput) =>
        invoke<OpenSpecTaskToggleResult>(IPC.openspecToggleTask, input),
      setAllTasks: (input: OpenSpecSetAllTasksInput) =>
        invoke<OpenSpecTaskToggleResult>(IPC.openspecSetAllTasks, input),
      preflightApply: (change: string) =>
        invoke<OpenSpecApplyPreflight>(IPC.openspecPreflightApply, change),
      apply: (change: string) => invoke<OpenSpecApplyState>(IPC.openspecApply, change),
      cancelApply: () => invoke<OpenSpecApplyState>(IPC.openspecCancelApply),
      getApplyState: () => invoke<OpenSpecApplyState>(IPC.openspecGetApplyState),
      onApplyStateChanged: (callback: (state: OpenSpecApplyState) => void) =>
        subscribe<OpenSpecApplyState>(IPC.openspecApplyStateChanged, callback),
      archive: (change: string) => invoke<OpenSpecArchiveResult>(IPC.openspecArchive, change),
      setDocumentAcceptance: (input: OpenSpecSetDocumentAcceptanceInput) =>
        invoke<OpenSpecSetDocumentAcceptanceResult>(IPC.openspecSetDocumentAcceptance, input),
      onChanged: (callback: (event: { changedAt: string }) => void) =>
        subscribe<{ changedAt: string }>(IPC.openspecChanged, callback)
    },
    eegStream: {
      getStatus: () => invoke<EegStreamStatus>(IPC.eegStreamGetStatus),
      start: () => invoke<EegStreamStatus>(IPC.eegStreamStart),
      pause: () => invoke<EegStreamStatus>(IPC.eegStreamPause),
      resume: () => invoke<EegStreamStatus>(IPC.eegStreamResume),
      stop: () => invoke<EegStreamStatus>(IPC.eegStreamStop),
      setSpeed: (speed: number) => invoke<EegStreamStatus>(IPC.eegStreamSetSpeed, speed),
      onChunk: (callback: (chunk: EegStreamChunkEvent) => void) =>
        subscribe<EegStreamChunkEvent>(IPC.eegStreamChunk, callback),
      onStatus: (callback: (status: EegStreamStatus) => void) =>
        subscribe<EegStreamStatus>(IPC.eegStreamStatus, callback)
    },
    clipboard: {
      writeText: (text: string) => invoke<null>(IPC.clipboardWriteText, text)
    }
  }

  return deepFreeze(api)
}

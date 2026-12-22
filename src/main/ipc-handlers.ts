import { IPC } from '../shared/channels'
import { validateStreamSpeed } from '../shared/streaming'
import { fail, ok, toAppError, validationFail } from '../shared/errors'
import { isSafeAnalysisSegment } from '../shared/analysis'
import type {
  AppInfo,
  AppLocations,
  DicomImportResult,
  DicomInstanceMeta,
  EngineStatus,
  FieldError,
  PacsProfilesState,
  PacsTransferProgress,
  ProjectDoc,
  Result,
  SettingsSnapshot
} from '../shared/types'
import {
  validateAnalysisCancelJobRequest,
  validateAnalysisPreviewRequest,
  validateAnalysisStartJobRequest,
  isRecord,
  validateDicomRenderRequest,
  validateDicomWaveformEnvelopeRequest,
  validateEegFileId,
  validateEegPatternSearchId,
  validateEegPatternSearchRequest,
  validateEegSignalRequest,
  validatePacsQuery
} from '../shared/validation'
import type { GoogleAuthService } from './auth/google-auth-service'
import type { BackendService } from './backend/service'
import type { DevToolsController } from './devtools'
import type { DicomService } from './dicom/service'
import type { EegService } from './eeg/service'
import type { DataSourceCatalogService } from './catalog/service'
import type { DownloadManagerService } from './downloads/service'
import type { LibraryService } from './library/service'
import type { SourceRegistryService } from './sources/service'
import type { OpenspecService } from './openspec/service'
import type { PacsService } from './pacs/service'
import type { SettingsStore } from './store/settings-store'
import type { UpdateService } from './update/update-service'
import type { EegStreamService } from './streaming/service'
import type { AnalysisService } from './analysis/service'
import { safeAnalysisError } from './analysis/service'
import type { PyTorchService } from './pytorch/service'
import { isSafePyTorchSegment } from './pytorch/service'

export type IpcHandler = (...args: unknown[]) => Promise<Result<unknown>>

export interface IpcHandlerDeps {
  settings: SettingsStore
  googleAuthService: GoogleAuthService
  dicomService: DicomService
  pacsService: PacsService
  eegService: EegService
  backendService: BackendService
  libraryService: LibraryService
  sourceRegistryService: SourceRegistryService
  downloadManagerService: DownloadManagerService
  dataCatalogService: DataSourceCatalogService
  updateService: UpdateService
  /** Current main window's DevTools controller (null when no window exists). */
  getDevTools: () => DevToolsController | null
  getAppInfo: () => AppInfo
  getLocations: () => AppLocations
  revealDataRoot: () => Promise<Result<null>>
  listProjectDocs: () => ProjectDoc[]
  openProjectDoc: (relativePath: string) => Promise<Result<null>>
  openspecService: OpenspecService
  pickDicomFiles: () => Promise<string[] | null>
  pickDicomFolder: () => Promise<string | null>
  pickEegFile: () => Promise<string | null>
  clipboardWriteText: (text: string) => void
  streamService?: EegStreamService
  analysisService?: AnalysisService
  pytorchService?: PyTorchService
}

type HandlerImpl = (...args: unknown[]) => Promise<Result<unknown>> | Result<unknown>

function safe(fn: HandlerImpl): IpcHandler {
  return async (...args: unknown[]): Promise<Result<unknown>> => {
    try {
      return await fn(...args)
    } catch (err) {
      return { ok: false, error: toAppError(err) }
    }
  }
}

export function buildSettingsSnapshot(
  settingsStore: SettingsStore,
  appInfo: AppInfo,
  backendService: BackendService
): SettingsSnapshot {
  const settings = settingsStore.getSettings()
  settings.recentItems = settingsStore.getRecentItems()
  return {
    settings,
    warning: settingsStore.getWarning(),
    userDataPath: appInfo.userDataPath,
    appVersion: appInfo.version,
    isPackaged: appInfo.isPackaged,
    backend: backendService.getConfig()
  }
}

function safeAnalysis(fn: HandlerImpl): IpcHandler {
  return async (...args: unknown[]): Promise<Result<unknown>> => {
    try {
      return await fn(...args)
    } catch (err) {
      const safe = safeAnalysisError(err)
      return fail(safe.code, safe.message)
    }
  }
}

function requireAnalysisService(deps: IpcHandlerDeps): AnalysisService {
  if (!deps.analysisService) {
    const err = new Error('本機 EEG 分析服務尚未啟用') as Error & { code?: string }
    err.code = 'ANALYSIS_UNAVAILABLE'
    throw err
  }
  return deps.analysisService
}

function requirePyTorchService(deps: IpcHandlerDeps): PyTorchService {
  if (!deps.pytorchService) {
    const err = new Error('PyTorch 模型服務尚未啟用') as Error & { code?: string }
    err.code = 'PYTORCH_UNAVAILABLE'
    throw err
  }
  return deps.pytorchService
}

function readString(
  value: unknown,
  field: string,
  label: string,
  errors: FieldError[],
  options: { maxLength?: number } = {}
): string {
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push({ field, message: `${label} 必須是非空字串` })
    return ''
  }
  const trimmed = value.trim()
  if (trimmed.length > (options.maxLength ?? 4096)) {
    errors.push({ field, message: `${label} 過長` })
    return ''
  }
  return trimmed
}

/**
 * Build the allowlisted IPC request handlers. Every handler validates its
 * arguments, never throws across IPC (always resolves a `Result`), and never
 * returns PACS secrets. Kept free of Electron runtime imports so integration
 * tests can call handlers directly.
 */
export function createIpcHandlers(deps: IpcHandlerDeps): Record<string, IpcHandler> {
  const snapshot = (): SettingsSnapshot =>
    buildSettingsSnapshot(deps.settings, deps.getAppInfo(), deps.backendService)

  const importDicomPaths = (paths: string[]): DicomImportResult => deps.dicomService.importPaths(paths)

  const requireDevTools = (): DevToolsController | null => deps.getDevTools()

  const maybeRestartEngine = async (previousPythonPath: string | null): Promise<void> => {
    const nextPythonPath = deps.settings.getSettings().pythonPath
    if (previousPythonPath !== nextPythonPath) {
      try {
        await deps.eegService.restartIfActive()
      } catch {
        /* engine status reflects failures */
      }
    }
  }

  const requireStreamService = (): EegStreamService => {
    if (!deps.streamService) {
      const err = new Error('本機串流服務尚未啟用') as Error & { code?: string }
      err.code = 'STREAM_UNAVAILABLE'
      throw err
    }
    return deps.streamService
  }

  const handlers: Record<string, IpcHandler> = {
    [IPC.eegStreamGetStatus]: safe(async () => ok(requireStreamService().getStatus())),
    [IPC.eegStreamStart]: safe(async () => ok(await requireStreamService().start())),
    [IPC.eegStreamPause]: safe(async () => ok(await requireStreamService().pause())),
    [IPC.eegStreamResume]: safe(async () => ok(await requireStreamService().resume())),
    [IPC.eegStreamStop]: safe(async () => ok(await requireStreamService().stop())),
    [IPC.eegStreamSetSpeed]: safe(async (rawSpeed) => {
      const valid = validateStreamSpeed(rawSpeed)
      if (!valid.ok) {
        return validationFail([{ field: 'speed', message: valid.error }])
      }
      return ok(await requireStreamService().setSpeed(valid.value))
    }),
    // -- EEG Analysis Foundation -------------------------------------------
    [IPC.eegAnalysisGetRuntimeStatus]: safeAnalysis(async (rawForce) => {
      if (rawForce !== undefined && typeof rawForce !== 'boolean') {
        return validationFail([{ field: 'force', message: 'force 必須是布林值' }])
      }
      const service = requireAnalysisService(deps)
      return ok(await service.getRuntimeStatus(rawForce === true))
    }),
    [IPC.eegAnalysisGetSourceInfo]: safeAnalysis(async (rawSourcePath) => {
      const errors: FieldError[] = []
      const sourcePath = readString(rawSourcePath, 'sourcePath', '來源路徑', errors, {
        maxLength: 4096
      })
      if (errors.length > 0) return validationFail(errors)
      return ok(await requireAnalysisService(deps).getSourceInfo(sourcePath))
    }),
    [IPC.eegAnalysisPreview]: safeAnalysis(async (rawRequest) => {
      const validation = validateAnalysisPreviewRequest(rawRequest)
      if (!validation.ok) return validationFail(validation.errors.map((e) => ({ field: e.field, message: e.message })))
      const service = requireAnalysisService(deps)
      return ok(await service.preview(validation.value))
    }),
    [IPC.eegAnalysisStartJob]: safeAnalysis(async (rawRequest) => {
      const validation = validateAnalysisStartJobRequest(rawRequest)
      if (!validation.ok) return validationFail(validation.errors.map((e) => ({ field: e.field, message: e.message })))
      const service = requireAnalysisService(deps)
      return ok(await service.startJob(validation.value))
    }),
    [IPC.eegAnalysisCancelJob]: safeAnalysis(async (rawJobId) => {
      const request = typeof rawJobId === 'string' ? { jobId: rawJobId } : rawJobId
      const validation = validateAnalysisCancelJobRequest(request)
      if (!validation.ok) return validationFail(validation.errors.map((e) => ({ field: e.field, message: e.message })))
      const service = requireAnalysisService(deps)
      const result = await service.cancelJob(validation.value.jobId)
      if (!result.accepted) {
        const message =
          result.reason === 'PUBLISHING'
            ? 'Job 正在發布中，無法取消'
            : result.reason === 'TERMINAL'
              ? 'Job 已結束，無法取消'
              : 'Job 目前狀態無法取消'
        return fail('JOB_NOT_CANCELLABLE', message)
      }
      return ok(result)
    }),
    [IPC.eegAnalysisGetJobs]: safeAnalysis(async () => ok(requireAnalysisService(deps).listJobs())),
    [IPC.eegAnalysisGetJob]: safeAnalysis(async (rawJobId) => {
      if (typeof rawJobId !== 'string' || !isSafeAnalysisSegment(rawJobId)) {
        return validationFail([{ field: 'jobId', message: 'jobId 無效' }])
      }
      return ok(requireAnalysisService(deps).getJob(rawJobId))
    }),
    [IPC.eegAnalysisRetryJob]: safeAnalysis(async (rawJobId) => {
      if (typeof rawJobId !== 'string' || !isSafeAnalysisSegment(rawJobId)) {
        return validationFail([{ field: 'jobId', message: 'jobId 無效' }])
      }
      return ok(await requireAnalysisService(deps).retryJob(rawJobId))
    }),
    [IPC.eegAnalysisListRuns]: safeAnalysis(async () => ok(requireAnalysisService(deps).listRuns())),
    [IPC.eegAnalysisGetRun]: safeAnalysis(async (rawRunId) => {
      if (typeof rawRunId !== 'string' || !isSafeAnalysisSegment(rawRunId)) {
        return validationFail([{ field: 'runId', message: 'runId 無效' }])
      }
      return ok(requireAnalysisService(deps).getRun(rawRunId))
    }),
    [IPC.eegAnalysisLoadResult]: safeAnalysis(async (rawRunId) => {
      if (typeof rawRunId !== 'string' || !isSafeAnalysisSegment(rawRunId)) {
        return validationFail([{ field: 'runId', message: 'runId 無效' }])
      }
      const service = requireAnalysisService(deps)
      const loaded = service.loadResult(rawRunId)
      const meta = await deps.eegService.load(loaded.path)
      return ok({ ...loaded, meta })
    }),
    [IPC.eegAnalysisExportResult]: safeAnalysis(async (rawRunId, rawKind) => {
      if (typeof rawRunId !== 'string' || !isSafeAnalysisSegment(rawRunId)) {
        return validationFail([{ field: 'runId', message: 'runId 無效' }])
      }
      if (rawKind !== 'fif' && rawKind !== 'manifest') {
        return validationFail([{ field: 'kind', message: 'kind 必須是 fif 或 manifest' }])
      }
      return ok(await requireAnalysisService(deps).exportResult(rawRunId, rawKind))
    }),

    [IPC.appInfo]: safe(() => ok(deps.getAppInfo())),
    [IPC.appGetLocations]: safe(() => ok(deps.getLocations())),
    [IPC.appRevealDataRoot]: safe(() => deps.revealDataRoot()),
    [IPC.appListProjectDocs]: safe(() => ok(deps.listProjectDocs())),
    [IPC.appOpenProjectDoc]: safe(async (rawPath) => {
      const errors: FieldError[] = []
      const path = readString(rawPath, 'path', '文件路徑', errors, { maxLength: 1024 })
      if (errors.length > 0) return validationFail(errors)
      return deps.openProjectDoc(path)
    }),

    // -- OpenSpec review workspace ------------------------------------------
    [IPC.openspecOverview]: safe(async () => ok(await deps.openspecService.overview())),
    [IPC.openspecAcceptanceOverview]: safe(async () =>
      ok(await deps.openspecService.acceptanceOverview())
    ),
    [IPC.openspecSetDocumentAcceptance]: safe(async (rawInput) => {
      if (!isRecord(rawInput)) {
        return validationFail([{ field: '', message: '驗收參數必須是物件' }])
      }
      const errors: FieldError[] = []
      const change = readString(rawInput.change, 'change', 'change 名稱', errors, {
        maxLength: 256
      })
      const docPath = readString(rawInput.path, 'path', '文件路徑', errors, { maxLength: 1024 })
      if (typeof rawInput.accepted !== 'boolean') {
        errors.push({ field: 'accepted', message: 'accepted 必須是布林值' })
      }
      const baseHash = readString(rawInput.baseHash, 'baseHash', 'baseHash', errors, {
        maxLength: 128
      })
      if (errors.length > 0) return validationFail(errors)
      return ok(
        await deps.openspecService.setDocumentAcceptance({
          change,
          path: docPath,
          accepted: rawInput.accepted as boolean,
          baseHash
        })
      )
    }),
    [IPC.openspecReadDocument]: safe(async (rawPath) => {
      const errors: FieldError[] = []
      const docPath = readString(rawPath, 'path', '文件路徑', errors, { maxLength: 1024 })
      if (errors.length > 0) return validationFail(errors)
      return ok(await deps.openspecService.readDocument(docPath))
    }),
    [IPC.openspecToggleTask]: safe(async (rawInput) => {
      if (!isRecord(rawInput)) return validationFail([{ field: '', message: '任務切換參數必須是物件' }])
      const errors: FieldError[] = []
      const change = readString(rawInput.change, 'change', 'change 名稱', errors, { maxLength: 256 })
      const line = rawInput.line
      if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) {
        errors.push({ field: 'line', message: 'line 必須是正整數' })
      }
      if (typeof rawInput.checked !== 'boolean') {
        errors.push({ field: 'checked', message: 'checked 必須是布林值' })
      }
      const baseHash = readString(rawInput.baseHash, 'baseHash', 'baseHash', errors, { maxLength: 128 })
      if (errors.length > 0) return validationFail(errors)
      return ok(
        await deps.openspecService.toggleTask({
          change,
          line: line as number,
          checked: rawInput.checked as boolean,
          baseHash
        })
      )
    }),
    [IPC.openspecSetAllTasks]: safe(async (rawInput) => {
      if (!isRecord(rawInput)) return validationFail([{ field: '', message: '任務設定參數必須是物件' }])
      const errors: FieldError[] = []
      const change = readString(rawInput.change, 'change', 'change 名稱', errors, { maxLength: 256 })
      if (typeof rawInput.checked !== 'boolean') {
        errors.push({ field: 'checked', message: 'checked 必須是布林值' })
      }
      const baseHash = readString(rawInput.baseHash, 'baseHash', 'baseHash', errors, { maxLength: 128 })
      if (errors.length > 0) return validationFail(errors)
      return ok(
        await deps.openspecService.setAllTasks({
          change,
          checked: rawInput.checked as boolean,
          baseHash
        })
      )
    }),
    [IPC.openspecPreflightApply]: safe(async (rawChange) => {
      const errors: FieldError[] = []
      const change = readString(rawChange, 'change', 'change 名稱', errors, { maxLength: 256 })
      if (errors.length > 0) return validationFail(errors)
      return ok(await deps.openspecService.preflightApply(change))
    }),
    [IPC.openspecApply]: safe(async (rawChange) => {
      const errors: FieldError[] = []
      const change = readString(rawChange, 'change', 'change 名稱', errors, { maxLength: 256 })
      if (errors.length > 0) return validationFail(errors)
      return ok(await deps.openspecService.apply(change))
    }),
    [IPC.openspecCancelApply]: safe(() => ok(deps.openspecService.cancelApply())),
    [IPC.openspecGetApplyState]: safe(() => ok(deps.openspecService.getApplyState())),
    [IPC.openspecArchive]: safe(async (rawChange) => {
      const errors: FieldError[] = []
      const change = readString(rawChange, 'change', 'change 名稱', errors, { maxLength: 256 })
      if (errors.length > 0) return validationFail(errors)
      return ok(await deps.openspecService.archive(change))
    }),

    // -- Settings -----------------------------------------------------------
    [IPC.settingsGet]: safe(() => ok(snapshot())),
    [IPC.settingsUpdate]: safe(async (rawPatch) => {
      const previous = deps.settings.getSettings().pythonPath
      const result = deps.settings.update(rawPatch)
      if (!result.ok) return validationFail(result.errors)
      await maybeRestartEngine(previous)
      return ok(snapshot())
    }),
    [IPC.settingsResetDefaults]: safe(async () => {
      const previous = deps.settings.getSettings().pythonPath
      deps.settings.resetDefaults()
      await maybeRestartEngine(previous)
      return ok(snapshot())
    }),
    [IPC.settingsAddRecent]: safe((rawItem) => {
      const errors: FieldError[] = []
      if (!isRecord(rawItem)) return validationFail([{ field: '', message: '最近項目必須是物件' }])
      const kind = rawItem.kind
      if (kind !== 'dicom' && kind !== 'eeg') {
        errors.push({ field: 'kind', message: '類型必須是 dicom 或 eeg' })
      }
      let label = ''
      if (rawItem.label !== undefined && rawItem.label !== null) {
        if (typeof rawItem.label !== 'string') errors.push({ field: 'label', message: '名稱必須是字串' })
        else label = rawItem.label.trim()
      }
      if (label.length > 200) errors.push({ field: 'label', message: '名稱過長' })
      const path = readString(rawItem.path, 'path', '路徑', errors)
      if (errors.length > 0) return validationFail(errors)
      const items = deps.settings.addRecent({ kind: kind as 'dicom' | 'eeg', label, path })
      return ok(items)
    }),
    [IPC.settingsRemoveRecent]: safe((rawId) => {
      const errors: FieldError[] = []
      const id = readString(rawId, 'id', '項目 ID', errors, { maxLength: 256 })
      if (errors.length > 0) return validationFail(errors)
      return ok(deps.settings.removeRecent(id))
    }),
    [IPC.settingsClearRecent]: safe(() => ok(deps.settings.clearRecent())),
    [IPC.settingsRefreshRecent]: safe(() => ok(deps.settings.getRecentItems())),

    // -- Google account -----------------------------------------------------
    [IPC.accountGetState]: safe(() => ok(deps.googleAuthService.getState())),
    [IPC.accountGetGoogleConfig]: safe(() => ok(deps.googleAuthService.getGoogleConfig())),
    [IPC.accountSaveGoogleConfig]: safe((rawInput) => {
      const result = deps.googleAuthService.saveGoogleConfig(rawInput)
      if (!result.ok) return validationFail(result.errors)
      return ok(result.state)
    }),
    [IPC.accountSignInWithGoogle]: safe(async () => ok(await deps.googleAuthService.signInWithGoogle())),
    [IPC.accountLogout]: safe(() => ok(deps.googleAuthService.logout())),

    // -- DevTools -----------------------------------------------------------
    [IPC.devtoolsToggle]: safe(() => {
      const controller = requireDevTools()
      if (!controller) return fail('NO_WINDOW', '沒有可用的主視窗')
      return ok(controller.toggle())
    }),
    [IPC.devtoolsOpen]: safe(() => {
      const controller = requireDevTools()
      if (!controller) return fail('NO_WINDOW', '沒有可用的主視窗')
      return ok(controller.open())
    }),
    [IPC.devtoolsClose]: safe(() => {
      const controller = requireDevTools()
      if (!controller) return fail('NO_WINDOW', '沒有可用的主視窗')
      return ok(controller.close())
    }),
    [IPC.devtoolsGetState]: safe(() => {
      const controller = requireDevTools()
      if (!controller) return fail('NO_WINDOW', '沒有可用的主視窗')
      return ok(controller.getState())
    }),
    [IPC.devtoolsInspect]: safe((rawX, rawY) => {
      const errors: FieldError[] = []
      if (typeof rawX !== 'number' || !Number.isFinite(rawX) || rawX < 0) {
        errors.push({ field: 'x', message: 'x 必須是非負數字' })
      }
      if (typeof rawY !== 'number' || !Number.isFinite(rawY) || rawY < 0) {
        errors.push({ field: 'y', message: 'y 必須是非負數字' })
      }
      if (errors.length > 0) return validationFail(errors)
      const controller = requireDevTools()
      if (!controller) return fail('NO_WINDOW', '沒有可用的主視窗')
      controller.inspect(rawX as number, rawY as number)
      return ok(null)
    }),

    // -- DICOM --------------------------------------------------------------
    [IPC.dicomPickFiles]: safe(async () => {
      const paths = await deps.pickDicomFiles()
      if (!paths || paths.length === 0) return ok(null)
      return ok(importDicomPaths(paths))
    }),
    [IPC.dicomPickFolder]: safe(async () => {
      const folder = await deps.pickDicomFolder()
      if (!folder) return ok(null)
      return ok(importDicomPaths([folder]))
    }),
    [IPC.dicomImportPaths]: safe((rawPaths) => {
      const errors: FieldError[] = []
      if (!Array.isArray(rawPaths)) {
        return validationFail([{ field: 'paths', message: 'paths 必須是路徑字串陣列' }])
      }
      if (rawPaths.length === 0) {
        return validationFail([{ field: 'paths', message: '請提供至少一個檔案或資料夾路徑' }])
      }
      if (rawPaths.length > 500) {
        return validationFail([{ field: 'paths', message: '一次最多匯入 500 個路徑' }])
      }
      const paths: string[] = []
      for (let i = 0; i < rawPaths.length; i++) {
        const entry = rawPaths[i]
        if (typeof entry !== 'string' || entry.trim() === '' || entry.length > 4096) {
          errors.push({ field: `paths[${i}]`, message: '路徑必須是非空字串' })
        } else {
          paths.push(entry)
        }
      }
      if (errors.length > 0) return validationFail(errors)
      return ok(importDicomPaths(paths))
    }),
    [IPC.dicomRender]: safe(async (rawRequest) => {
      const validation = validateDicomRenderRequest(rawRequest)
      if (!validation.ok) return validationFail(validation.errors)
      return ok(await deps.dicomService.render(validation.value))
    }),
    [IPC.dicomWaveformEnvelope]: safe((rawRequest) => {
      const validation = validateDicomWaveformEnvelopeRequest(rawRequest)
      if (!validation.ok) return validationFail(validation.errors)
      return ok(deps.dicomService.queryWaveformEnvelope(validation.value))
    }),

    // -- PACS ---------------------------------------------------------------
    [IPC.pacsListProfiles]: safe(() => ok(deps.pacsService.listProfiles())),
    [IPC.pacsSaveProfile]: safe((rawInput) => {
      const result = deps.pacsService.store.saveProfile(rawInput)
      if (!result.ok) return validationFail(result.errors)
      return ok(result.state satisfies PacsProfilesState)
    }),
    [IPC.pacsDeleteProfile]: safe((rawId) => {
      const errors: FieldError[] = []
      const id = readString(rawId, 'id', '設定檔 ID', errors, { maxLength: 256 })
      if (errors.length > 0) return validationFail(errors)
      const deleted = deps.pacsService.deleteProfile(id)
      if (!deleted) return fail('PROFILE_NOT_FOUND', '找不到指定的 PACS 設定檔')
      return ok(deps.pacsService.listProfiles())
    }),
    [IPC.pacsSetActiveProfile]: safe((rawId) => {
      if (rawId === null) {
        deps.pacsService.setActiveProfile(null)
        return ok(deps.pacsService.listProfiles())
      }
      const errors: FieldError[] = []
      const id = readString(rawId, 'id', '設定檔 ID', errors, { maxLength: 256 })
      if (errors.length > 0) return validationFail(errors)
      if (!deps.pacsService.setActiveProfile(id)) {
        return fail('PROFILE_NOT_FOUND', '找不到指定的 PACS 設定檔')
      }
      return ok(deps.pacsService.listProfiles())
    }),
    [IPC.pacsTestConnection]: safe(async (rawId) => {
      const errors: FieldError[] = []
      const id = readString(rawId, 'profileId', '設定檔 ID', errors, { maxLength: 256 })
      if (errors.length > 0) return validationFail(errors)
      return ok(await deps.pacsService.testConnection(id))
    }),
    [IPC.pacsQueryStudies]: safe(async (rawId, rawQuery) => {
      const errors: FieldError[] = []
      const id = readString(rawId, 'profileId', '設定檔 ID', errors, { maxLength: 256 })
      const queryValidation = validatePacsQuery(rawQuery ?? {})
      if (!queryValidation.ok) errors.push(...queryValidation.errors)
      if (errors.length > 0) return validationFail(errors)
      if (!queryValidation.ok) return validationFail(queryValidation.errors)
      return ok(await deps.pacsService.queryStudies(id, queryValidation.value))
    }),
    [IPC.pacsQuerySeries]: safe(async (rawId, rawStudyUid) => {
      const errors: FieldError[] = []
      const id = readString(rawId, 'profileId', '設定檔 ID', errors, { maxLength: 256 })
      const studyUid = readString(rawStudyUid, 'studyInstanceUid', 'StudyInstanceUID', errors, { maxLength: 128 })
      if (errors.length > 0) return validationFail(errors)
      return ok(await deps.pacsService.querySeries(id, studyUid))
    }),
    [IPC.pacsQueryInstances]: safe(async (rawId, rawStudyUid, rawSeriesUid) => {
      const errors: FieldError[] = []
      const id = readString(rawId, 'profileId', '設定檔 ID', errors, { maxLength: 256 })
      const studyUid = readString(rawStudyUid, 'studyInstanceUid', 'StudyInstanceUID', errors, { maxLength: 128 })
      const seriesUid = readString(rawSeriesUid, 'seriesInstanceUid', 'SeriesInstanceUID', errors, { maxLength: 128 })
      if (errors.length > 0) return validationFail(errors)
      return ok(await deps.pacsService.queryInstances(id, studyUid, seriesUid))
    }),
    [IPC.pacsRetrieveDicomweb]: safe(async (rawId, rawRef) => {
      const errors: FieldError[] = []
      const id = readString(rawId, 'profileId', '設定檔 ID', errors, { maxLength: 256 })
      if (!isRecord(rawRef)) {
        errors.push({ field: 'ref', message: '缺少 instance 參照' })
        if (errors.length > 0) return validationFail(errors)
      }
      const ref = rawRef as Record<string, unknown>
      const studyUid = readString(ref.studyInstanceUid, 'studyInstanceUid', 'StudyInstanceUID', errors, { maxLength: 128 })
      const seriesUid = readString(ref.seriesInstanceUid, 'seriesInstanceUid', 'SeriesInstanceUID', errors, { maxLength: 128 })
      const sopUid = readString(ref.sopInstanceUid, 'sopInstanceUid', 'SOPInstanceUID', errors, { maxLength: 128 })
      if (errors.length > 0) return validationFail(errors)
      const meta: DicomInstanceMeta = await deps.pacsService.retrieveDicomwebInstance(id, {
        studyInstanceUid: studyUid,
        seriesInstanceUid: seriesUid,
        sopInstanceUid: sopUid
      })
      return ok(meta)
    }),
    [IPC.pacsRetrieveDimse]: safe(async (rawId, rawLevel, rawStudyUid, rawSeriesUid) => {
      const errors: FieldError[] = []
      const id = readString(rawId, 'profileId', '設定檔 ID', errors, { maxLength: 256 })
      if (rawLevel !== 'study' && rawLevel !== 'series') {
        errors.push({ field: 'level', message: '擷取層級必須是 study 或 series' })
      }
      const studyUid = readString(rawStudyUid, 'studyInstanceUid', 'StudyInstanceUID', errors, { maxLength: 128 })
      let seriesUid: string | undefined
      if (rawLevel === 'series') {
        seriesUid = readString(rawSeriesUid, 'seriesInstanceUid', 'SeriesInstanceUID', errors, { maxLength: 128 })
      } else if (rawSeriesUid !== undefined && rawSeriesUid !== null) {
        seriesUid = readString(rawSeriesUid, 'seriesInstanceUid', 'SeriesInstanceUID', errors, { maxLength: 128 })
      }
      if (errors.length > 0) return validationFail(errors)
      const result = await deps.pacsService.retrieveDimse(
        id,
        rawLevel as 'study' | 'series',
        studyUid,
        ...(seriesUid !== undefined ? [seriesUid] : [])
      )
      return ok(result)
    }),

    // -- EEG ----------------------------------------------------------------
    [IPC.eegGetStatus]: safe(() => ok(deps.eegService.getStatus())),
    [IPC.eegTest]: safe(async (...args) => {
      let status: EngineStatus
      if (args.length === 0 || args[0] === undefined) {
        status = await deps.eegService.testEngine()
      } else if (args[0] === null) {
        status = await deps.eegService.testEngine(null)
      } else if (typeof args[0] === 'string') {
        status = await deps.eegService.testEngine(args[0])
      } else {
        return validationFail([{ field: 'pythonPath', message: 'Python 路徑必須是字串或 null' }])
      }
      return ok(status)
    }),
    [IPC.eegRestart]: safe(async () => ok(await deps.eegService.restart())),
    [IPC.eegPickFile]: safe(async () => {
      const path = await deps.pickEegFile()
      return ok(path ? { path } : null)
    }),
    [IPC.eegLoad]: safe(async (rawPath) => {
      const errors: FieldError[] = []
      const path = readString(rawPath, 'path', '檔案路徑', errors, { maxLength: 4096 })
      if (errors.length > 0) return validationFail(errors)
      return ok(await deps.eegService.load(path))
    }),
    [IPC.eegSignal]: safe(async (rawRequest) => {
      const validation = validateEegSignalRequest(rawRequest)
      if (!validation.ok) return validationFail(validation.errors)
      return ok(await deps.eegService.signal(validation.value))
    }),
    [IPC.eegPsd]: safe(async (rawFileId, rawChannel) => {
      const errors: FieldError[] = []
      const fileId = readString(rawFileId, 'fileId', '檔案 ID', errors, { maxLength: 128 })
      const channel = readString(rawChannel, 'channel', '通道名稱', errors, { maxLength: 256 })
      if (errors.length > 0) return validationFail(errors)
      return ok(await deps.eegService.psd(fileId, channel))
    }),
    [IPC.eegUnload]: safe(async (rawFileId) => {
      const errors: FieldError[] = []
      const fileId = readString(rawFileId, 'fileId', '檔案 ID', errors, { maxLength: 128 })
      if (errors.length > 0) return validationFail(errors)
      await deps.eegService.unload(fileId)
      return ok(null)
    }),
    [IPC.eegPatternDetect]: safe(async (rawRequest) => {
      const validation = validateEegPatternSearchRequest(rawRequest)
      if (!validation.ok) return validationFail(validation.errors)
      return ok(await deps.eegService.detectPatterns(validation.value))
    }),
    [IPC.eegPatternCancel]: safe(async (rawSearchId) => {
      const validation = validateEegPatternSearchId(rawSearchId)
      if (!validation.ok) return validationFail(validation.errors)
      return ok(await deps.eegService.cancelPatternSearch(validation.value))
    }),
    [IPC.eegPatternFingerprint]: safe(async (rawFileId) => {
      const validation = validateEegFileId(rawFileId)
      if (!validation.ok) return validationFail(validation.errors)
      return ok(await deps.eegService.getFileFingerprint(validation.value))
    }),

    // -- PyTorch model workbench --------------------------------------------
    [IPC.pytorchOverview]: safe(async (...args) => {
      if (args.length > 0 && args[0] !== undefined && typeof args[0] !== 'boolean') {
        return validationFail([{ field: 'refresh', message: 'refresh 必須是布林值' }])
      }
      return ok(requirePyTorchService(deps).overview())
    }),
    [IPC.pytorchGetSource]: safe(async (rawModelId) => {
      if (!isSafePyTorchSegment(rawModelId)) {
        return validationFail([{ field: 'modelId', message: 'modelId 無效' }])
      }
      return ok(requirePyTorchService(deps).getSource(rawModelId))
    }),
    [IPC.pytorchImportTheme]: safe(async () => ok(await requirePyTorchService(deps).importTheme())),
    [IPC.pytorchAnalyzeSource]: safe(async (rawModelId, rawSha) => {
      if (!isSafePyTorchSegment(rawModelId)) {
        return validationFail([{ field: 'modelId', message: 'modelId 無效' }])
      }
      if (rawSha !== undefined && (typeof rawSha !== 'string' || !/^[0-9a-f]{64}$/.test(rawSha))) {
        return validationFail([{ field: 'sourceSha256', message: 'sourceSha256 必須是 64 位 hex' }])
      }
      return ok(requirePyTorchService(deps).analyzeSource(rawModelId, rawSha))
    }),
    [IPC.pytorchSaveSource]: safe(async (rawInput) => {
      if (!isRecord(rawInput)) {
        return validationFail([{ field: '', message: '儲存參數必須是物件' }])
      }
      return ok(requirePyTorchService(deps).saveSource(rawInput as unknown as Parameters<PyTorchService['saveSource']>[0]))
    }),
    [IPC.pytorchWorkbenchContext]: safe(async () => ok(await requirePyTorchService(deps).getWorkbenchContext())),
    [IPC.pytorchSubmitTraining]: safe(async (rawInput) => {
      if (!isRecord(rawInput)) {
        return validationFail([{ field: '', message: '訓練參數必須是物件' }])
      }
      return ok(await requirePyTorchService(deps).submitTraining(rawInput as unknown as Parameters<PyTorchService['submitTraining']>[0]))
    }),
    [IPC.pytorchListTrainingJobs]: safe(async () => ok(await requirePyTorchService(deps).listTrainingJobs())),
    [IPC.pytorchEvaluateModel]: safe(async (rawInput) => {
      if (!isRecord(rawInput)) {
        return validationFail([{ field: '', message: '驗收參數必須是物件' }])
      }
      return ok(await requirePyTorchService(deps).evaluateModel(rawInput as unknown as Parameters<PyTorchService['evaluateModel']>[0]))
    }),
    [IPC.pytorchListEvaluations]: safe(async () => ok(await requirePyTorchService(deps).listEvaluations())),
    [IPC.pytorchComparisonReport]: safe(async () => ok(await requirePyTorchService(deps).comparisonReport())),

    // -- Remote GPU backend -------------------------------------------------
    [IPC.backendSaveConfig]: safe((rawInput) => {
      const result = deps.backendService.saveConfig(rawInput)
      if (!result.ok) return validationFail(result.errors)
      return ok(snapshot())
    }),
    [IPC.backendTestConnection]: safe(async () => ok(await deps.backendService.testConnection())),
    [IPC.backendAnalyzeEeg]: safe(async (rawPath) => {
      const errors: FieldError[] = []
      const path = readString(rawPath, 'path', '檔案路徑', errors, { maxLength: 4096 })
      if (errors.length > 0) return validationFail(errors)
      return ok(await deps.backendService.analyzeEeg(path))
    }),

    // -- Dataset governance (delegates to Python FastAPI gate) ---------------
    [IPC.datasetsList]: safe(async () => ok(await deps.backendService.listDatasets())),
    [IPC.datasetsVerify]: safe(async (rawInput) => {
      if (!isRecord(rawInput)) return validationFail([{ field: '', message: '驗證參數必須是物件' }])
      const errors: FieldError[] = []
      const datasetId = readString(rawInput.datasetId, 'datasetId', 'dataset_id', errors, { maxLength: 128 })
      const version = readString(rawInput.version, 'version', 'version', errors, { maxLength: 128 })
      const action = rawInput.action
      if (
        action !== 'download' &&
        action !== 'training' &&
        action !== 'demo' &&
        action !== 'redistribution' &&
        action !== 'remote_transfer'
      ) {
        errors.push({ field: 'action', message: 'action 必須是合法的資料治理 action' })
      }
      if (rawInput.commercial !== undefined && typeof rawInput.commercial !== 'boolean') {
        errors.push({ field: 'commercial', message: 'commercial 必須是布林值' })
      }
      if (rawInput.ci !== undefined && typeof rawInput.ci !== 'boolean') {
        errors.push({ field: 'ci', message: 'ci 必須是布林值' })
      }
      if (rawInput.destination !== undefined && typeof rawInput.destination !== 'string') {
        errors.push({ field: 'destination', message: 'destination 必須是字串' })
      }
      if (errors.length > 0) return validationFail(errors)
      return ok(
        await deps.backendService.verifyDataset({
          datasetId,
          version,
          action: action as 'download' | 'training' | 'demo' | 'redistribution' | 'remote_transfer',
          commercial: rawInput.commercial === true,
          ci: rawInput.ci === true,
          ...(rawInput.destination !== undefined ? { destination: rawInput.destination as string } : {})
        })
      )
    }),

    // -- Application updates ------------------------------------------------
    // -- Local data library ------------------------------------------------
    [IPC.libraryCatalog]: safe(() => ok(deps.libraryService.catalog())),
    [IPC.libraryRefresh]: safe(() => ok(deps.libraryService.catalog())),
    [IPC.libraryReadText]: safe(async (rawInput) => {
      if (!isRecord(rawInput)) {
        return validationFail([{ field: '', message: '讀取參數必須是物件' }])
      }
      const errors: FieldError[] = []
      const sourceId = readString(rawInput.sourceId, 'sourceId', '資料來源', errors, {
        maxLength: 256
      })
      const relativePath = readString(rawInput.relativePath, 'relativePath', '相對路徑', errors, {
        maxLength: 1024
      })
      if (errors.length > 0) return validationFail(errors)
      return ok(deps.libraryService.readText({ sourceId, relativePath }))
    }),
    [IPC.libraryInspectQuality]: safe(async (rawInput) => {
      if (!isRecord(rawInput)) {
        return validationFail([{ field: '', message: '品質檢查參數必須是物件' }])
      }
      const errors: FieldError[] = []
      const sourceId = readString(rawInput.sourceId, 'sourceId', '資料來源', errors, {
        maxLength: 256
      })
      let verifyHashes = false
      if (rawInput.verifyHashes !== undefined) {
        if (typeof rawInput.verifyHashes !== 'boolean') {
          errors.push({ field: 'verifyHashes', message: 'verifyHashes 必須是布林值' })
        } else {
          verifyHashes = rawInput.verifyHashes
        }
      }
      if (errors.length > 0) return validationFail(errors)
      return ok(deps.libraryService.inspectQuality(sourceId, verifyHashes))
    }),
    [IPC.libraryQualityReport]: safe(async (rawInput) => {
      if (!isRecord(rawInput)) {
        return validationFail([{ field: '', message: '品質報告參數必須是物件' }])
      }
      const errors: FieldError[] = []
      const sourceId = readString(rawInput.sourceId, 'sourceId', '資料來源', errors, {
        maxLength: 256
      })
      if (errors.length > 0) return validationFail(errors)
      return ok(deps.libraryService.qualityReport(sourceId))
    }),
    // -- Source Registry ---------------------------------------------------
    [IPC.sourcesOverview]: safe(() => ok(deps.sourceRegistryService.overview())),
    [IPC.sourcesRefresh]: safe(() => ok(deps.sourceRegistryService.overview())),
    [IPC.sourcesCheckHealth]: safe(async (rawInput) => {
      if (rawInput === undefined || rawInput === null) {
        return ok(await deps.sourceRegistryService.checkHealth())
      }
      if (!isRecord(rawInput)) {
        return validationFail([{ field: '', message: '健康檢查參數必須是物件' }])
      }
      const errors: FieldError[] = []
      let sourceKey: string | undefined
      if (rawInput.sourceKey !== undefined) {
        sourceKey = readString(rawInput.sourceKey, 'sourceKey', '來源 key', errors, {
          maxLength: 256
        })
      }
      if (errors.length > 0) return validationFail(errors)
      return ok(await deps.sourceRegistryService.checkHealth(sourceKey))
    }),
    // -- Subset download manager -------------------------------------------
    [IPC.downloadsCatalog]: safe(() => ok(deps.dataCatalogService.listCatalog())),
    [IPC.downloadsCreateJob]: safe(async (rawInput) => {
      if (!isRecord(rawInput)) {
        return validationFail([{ field: '', message: '下載參數必須是物件' }])
      }
      const errors: FieldError[] = []
      const sourceKey = readString(rawInput.sourceKey, 'sourceKey', '來源 key', errors, {
        maxLength: 256
      })
      const datasetId = readString(rawInput.datasetId, 'datasetId', 'datasetId', errors, {
        maxLength: 128
      })
      const version = readString(rawInput.version, 'version', 'version', errors, {
        maxLength: 128
      })
      const normalizeStringArray = (
        value: unknown,
        field: string
      ): string[] | undefined => {
        if (value === undefined) return undefined
        if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
          errors.push({ field, message: `${field} 必須是非空字串陣列` })
          return undefined
        }
        return (value as string[]).map((item) => item.trim())
      }
      const entryPaths = normalizeStringArray(rawInput.entryPaths, 'entryPaths')
      const recordIds = normalizeStringArray(rawInput.recordIds, 'recordIds')
      if (rawInput.selectAll !== undefined && typeof rawInput.selectAll !== 'boolean') {
        errors.push({ field: 'selectAll', message: 'selectAll 必須是布林值' })
      }
      if (errors.length > 0) return validationFail(errors)
      return ok(
        deps.downloadManagerService.createJob({
          sourceKey,
          datasetId,
          version,
          ...(entryPaths !== undefined ? { entryPaths } : {}),
          ...(recordIds !== undefined ? { recordIds } : {}),
          ...(rawInput.selectAll === true ? { selectAll: true } : {})
        })
      )
    }),
    [IPC.downloadsListJobs]: safe(() => ok(deps.downloadManagerService.listJobs())),
    [IPC.downloadsGetJob]: safe(async (rawJobId) => {
      const errors: FieldError[] = []
      const jobId = readString(rawJobId, 'jobId', 'jobId', errors, { maxLength: 128 })
      if (errors.length > 0) return validationFail(errors)
      return ok(deps.downloadManagerService.getJob(jobId))
    }),
    [IPC.downloadsCancelJob]: safe(async (rawJobId) => {
      const errors: FieldError[] = []
      const jobId = readString(rawJobId, 'jobId', 'jobId', errors, { maxLength: 128 })
      if (errors.length > 0) return validationFail(errors)
      return ok(deps.downloadManagerService.cancelJob(jobId))
    }),
    [IPC.downloadsResumeJob]: safe(async (rawJobId) => {
      const errors: FieldError[] = []
      const jobId = readString(rawJobId, 'jobId', 'jobId', errors, { maxLength: 128 })
      if (errors.length > 0) return validationFail(errors)
      return ok(deps.downloadManagerService.resumeJob(jobId))
    }),
    [IPC.updateGetState]: safe(() => ok(deps.updateService.getState())),
    [IPC.updateCheck]: safe(async () => ok(await deps.updateService.check())),
    [IPC.updateCheckStartup]: safe(async () => ok(await deps.updateService.check({ silent: true }))),
    [IPC.updateDownload]: safe(async () => ok(await deps.updateService.download())),
    [IPC.updateInstall]: safe(() => ok(deps.updateService.install())),
    [IPC.updateSetFeedUrl]: safe((rawUrl) => {
      const result = deps.updateService.setFeedUrl(rawUrl)
      if (!result.ok) return validationFail(result.errors)
      return ok(result.config)
    }),
    [IPC.updateOpenDownloaded]: safe(() => {
      deps.updateService.openDownloaded()
      return ok(null)
    }),

    // -- Clipboard ----------------------------------------------------------
    [IPC.clipboardWriteText]: safe((rawText) => {
      if (typeof rawText !== 'string') {
        return validationFail([{ field: 'text', message: '文字必須是字串' }])
      }
      if (rawText.length > 1_000_000) {
        return validationFail([{ field: 'text', message: '文字過長' }])
      }
      deps.clipboardWriteText(rawText)
      return ok(null)
    })
  }

  return handlers
}

/** Helper used by tests to build a transfer progress event shape. */
export type { PacsTransferProgress }

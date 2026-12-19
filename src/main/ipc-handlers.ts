import { IPC } from '../shared/channels'
import { fail, ok, toAppError, validationFail } from '../shared/errors'
import type {
  AppInfo,
  DicomImportResult,
  DicomInstanceMeta,
  EngineStatus,
  FieldError,
  PacsProfilesState,
  PacsTransferProgress,
  Result,
  SettingsSnapshot
} from '../shared/types'
import {
  isRecord,
  validateDicomRenderRequest,
  validateEegSignalRequest,
  validatePacsQuery
} from '../shared/validation'
import type { BackendService } from './backend/service'
import type { DevToolsController } from './devtools'
import type { DicomService } from './dicom/service'
import type { EegService } from './eeg/service'
import type { PacsService } from './pacs/service'
import type { SettingsStore } from './store/settings-store'
import type { UpdateService } from './update/update-service'

export type IpcHandler = (...args: unknown[]) => Promise<Result<unknown>>

export interface IpcHandlerDeps {
  settings: SettingsStore
  dicomService: DicomService
  pacsService: PacsService
  eegService: EegService
  backendService: BackendService
  updateService: UpdateService
  /** Current main window's DevTools controller (null when no window exists). */
  getDevTools: () => DevToolsController | null
  getAppInfo: () => AppInfo
  pickDicomFiles: () => Promise<string[] | null>
  pickDicomFolder: () => Promise<string | null>
  pickEegFile: () => Promise<string | null>
  clipboardWriteText: (text: string) => void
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

  const handlers: Record<string, IpcHandler> = {
    [IPC.appInfo]: safe(() => ok(deps.getAppInfo())),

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

    // -- Application updates ------------------------------------------------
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

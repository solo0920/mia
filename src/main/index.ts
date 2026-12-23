import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, safeStorage, screen, session, shell } from 'electron'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { IPC } from '../shared/channels'
import { buildCsp } from '../shared/csp'
import { validateEegPatternEvent } from '../shared/validation'
import type { AppInfo, AppLocations, MenuAction, Result } from '../shared/types'
import { resolveDicomDialogDefaultPath } from './dicom/dialog-default-path'
import { GoogleAuthConfigStore } from './auth/google-auth-config-store'
import { GoogleAuthService } from './auth/google-auth-service'
import { BackendConfigStore } from './backend/config-store'
import { BackendService } from './backend/service'
import { DevToolsController } from './devtools'
import { DicomService } from './dicom/service'
import { EegService, resolveEegPaths } from './eeg/service'
import { resolvePython } from './eeg/interpreter'
import { EegStreamService } from './streaming/service'
import { AnalysisService } from './analysis/service'
import { resolveAnalysisPaths } from './analysis/worker-executor'
import { createPyTorchService } from './pytorch/service'
import { DockerService } from './docker/service'
import { StreamProcessManager, resolveStreamPaths } from './streaming/process'
import { createIpcHandlers } from './ipc-handlers'
import { registerIpcHandlers } from './ipc'
import { installAppMenu } from './menu'
import { PacsProfileStore, type SecretCipher } from './pacs/profiles'
import { PacsService } from './pacs/service'
import { OpenspecService, resolveOpenspecRoot, watchOpenSpecWorkspace } from './openspec/service'
import { DownloadManagerService } from './downloads/service'
import { DataSourceCatalogService } from './catalog/service'
import { LineageService } from './lineage/service'
import { QualityService } from './quality/service'
import { LibraryService } from './library/service'
import { SourceRegistryService } from './sources/service'
import { listProjectDocs, resolveProjectDoc } from './project-docs'
import { installNavigationGuards, isAllowedAppUrl, type NavigationPolicy } from './security'
import { AccountStore } from './store/account-store'
import { SettingsStore } from './store/settings-store'
import { UpdateConfigStore } from './update/config-store'
import { createDefaultElectronUpdater, ElectronUpdaterEngine } from './update/electron-engine'
import { isMacDeveloperIdSigned, selectUpdateEngine } from './update/engine'
import { ManualFeedEngine } from './update/manual-engine'
import { UpdateService } from './update/update-service'
import { createMainWindow, focusExistingWindow, type MainWindowHandle } from './window'

const APP_NAME = 'MIA Workstation'
const APP_TITLE = 'MIA — Medical Imaging & Analytics Workstation'

function createSafeStorageCipher(): SecretCipher {
  return {
    isAvailable: () => {
      try {
        return safeStorage.isEncryptionAvailable()
      } catch {
        return false
      }
    },
    isWeak: () => {
      try {
        const backend = safeStorage.getSelectedStorageBackend?.()
        return backend === 'basic_text'
      } catch {
        return false
      }
    },
    encrypt: (plain: string) => safeStorage.encryptString(plain),
    decrypt: (encrypted: Buffer) => safeStorage.decryptString(encrypted)
  }
}

interface AppServices {
  settings: SettingsStore
  profiles: PacsProfileStore
  dicom: DicomService
  pacs: PacsService
  eeg: EegService
  stream: EegStreamService
  analysis: AnalysisService
  backend: BackendService
  update: UpdateService
  policy: NavigationPolicy
}

let mainWindow: MainWindowHandle | null = null
let services: AppServices | null = null
let rendererUrl: string | null = null
let cleanupStarted = false
let cleanedUp = false
let stopOpenspecWatcher: (() => void) | null = null
let activeOpenspecService: OpenspecService | null = null

function sendToRenderer(channel: string, payload: unknown): void {
  const win = mainWindow?.win
  if (!win || win.isDestroyed()) return
  try {
    win.webContents.send(channel, payload)
  } catch {
    /* window may be tearing down */
  }
}

function appInfo(): AppInfo {
  return {
    name: APP_NAME,
    version: app.getVersion(),
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node ?? '',
    platform: process.platform,
    arch: process.arch,
    userDataPath: app.getPath('userData'),
    isPackaged: app.isPackaged
  }
}

function dialogParent(): BrowserWindow | undefined {
  const win = mainWindow?.win
  return win && !win.isDestroyed() ? win : undefined
}

function openMainWindow(svc: AppServices): void {
  const saved = svc.settings.getSettings()
  const handle = createMainWindow(
    { BrowserWindow, screen, Menu },
    {
      preloadPath: join(__dirname, '../preload/index.js'),
      rendererUrl,
      rendererIndexPath: join(__dirname, '../renderer/index.html'),
      savedBounds: saved.windowBounds,
      isPackaged: app.isPackaged,
      env: process.env,
      onBoundsChanged: (bounds) => {
        try {
          svc.settings.setWindowBounds(bounds)
        } catch {
          /* ignore persistence errors while closing */
        }
      }
    }
  )
  mainWindow = handle
  handle.win.setTitle(APP_TITLE)
  handle.win.on('closed', () => {
    if (mainWindow === handle) mainWindow = null
  })

  installNavigationGuards(
    handle.win.webContents as unknown as Parameters<typeof installNavigationGuards>[0],
    svc.policy,
    (url) => {
      void shell.openExternal(url).catch(() => {})
    }
  )
}

function installMenu(svc: AppServices): void {
  installAppMenu(
    { Menu },
    {
      isMac: process.platform === 'darwin',
      appName: APP_NAME,
      reload: () => {
        const win = mainWindow?.win
        if (win && !win.isDestroyed()) win.webContents.reload()
      },
      toggleDevTools: () => {
        mainWindow?.devtools.toggle()
      },
      checkForUpdates: () => {
        void services?.update.check()
      },
      send: (action: MenuAction) => sendToRenderer(IPC.appMenuAction, action)
    }
  )
}

async function start(): Promise<void> {
  const userData = app.getPath('userData')
  const cipher = createSafeStorageCipher()
  const settings = new SettingsStore(join(userData, 'mia-settings.json'))
  settings.load()
  const accountStore = new AccountStore(join(userData, 'mia-account.json'))
  accountStore.load()
  const googleAuthConfig = new GoogleAuthConfigStore(join(userData, 'mia-google-auth.json'), cipher)
  googleAuthConfig.load()
  const googleAuth = new GoogleAuthService({
    configStore: googleAuthConfig,
    accountStore,
    openExternal: (url) => shell.openExternal(url)
  })
  const profiles = new PacsProfileStore(join(userData, 'mia-pacs.json'), cipher)
  profiles.load()
  const backendConfig = new BackendConfigStore(join(userData, 'mia-backend.json'), cipher)
  backendConfig.load()
  const backend = new BackendService({ store: backendConfig })

  const updateConfig = new UpdateConfigStore(
    join(userData, 'mia-update.json'),
    process.env,
    join(process.resourcesPath, 'app-update.yml'),
    () => backendConfig.getConnection().url
  )
  updateConfig.load()
  const macSigned =
    process.platform === 'darwin' && app.isPackaged ? isMacDeveloperIdSigned(app.getPath('exe')) : false
  const engineSelection = selectUpdateEngine({
    platform: process.platform,
    arch: process.arch,
    isPackaged: app.isPackaged,
    env: process.env,
    isMacDeveloperIdSigned: macSigned
  })
  const updateEngine =
    engineSelection.kind === 'electron'
      ? new ElectronUpdaterEngine({ updater: createDefaultElectronUpdater() })
      : new ManualFeedEngine({
          platform: process.platform,
          arch: process.arch,
          manualReason: engineSelection.manualReason ?? 'not-packaged',
          userDataPath: userData,
          relaunch: () => {
            app.relaunch()
            app.exit(0)
          }
        })
  const update = new UpdateService({
    engine: updateEngine,
    config: updateConfig,
    currentVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    ...(engineSelection.manualReason ? { manualReason: engineSelection.manualReason } : {}),
    showItemInFolder: (path) => shell.showItemInFolder(path)
  })
  update.onStateChange((state) => sendToRenderer(IPC.updateStateChanged, state))
  const dicom = new DicomService()
  const pacs = new PacsService({
    store: profiles,
    getTimeoutMs: () => settings.getSettings().pacsTimeoutMs,
    dicomService: dicom,
    cacheDir: join(userData, 'pacs-cache'),
    emitProgress: (progress) => sendToRenderer(IPC.pacsTransferProgress, progress)
  })
  const openspecRoot = resolveOpenspecRoot([
    process.env['MIA_OPENSPEC_ROOT'],
    !app.isPackaged ? app.getAppPath() : null,
    join(app.getPath('home'), 'projects', 'mia'),
    process.cwd()
  ])
  const envDataRoot = process.env['MIA_DATA_ROOT']?.trim()
  const locationsWorkspaceRoot = openspecRoot ?? process.cwd()
  const dataRoot = envDataRoot
    ? resolve(envDataRoot)
    : join(locationsWorkspaceRoot, 'var', 'mia-data')
  const eegPaths = resolveEegPaths({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    env: process.env,
    workspaceRoot: locationsWorkspaceRoot
  })
  const eeg = new EegService({
    getConfiguredPythonPath: () => settings.getSettings().pythonPath,
    projectRoot: eegPaths.projectRoot,
    venvRoots: eegPaths.venvRoots,
    scriptPath: eegPaths.scriptPath,
    env: process.env,
    dataRoot
  })
  eeg.onStatusChanged((status) => sendToRenderer(IPC.eegStatusChanged, status))
  eeg.onPatternEvent((event) => {
    const validation = validateEegPatternEvent(event)
    if (validation.ok) sendToRenderer(IPC.eegPatternEvent, validation.value)
  })
  const streamPaths = resolveStreamPaths({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    env: process.env,
    workspaceRoot: locationsWorkspaceRoot
  })
  const streamProcess = new StreamProcessManager({
    resolvePython: () =>
      resolvePython({
        configuredPath: settings.getSettings().pythonPath,
        env: process.env,
        projectRoot: streamPaths.projectRoot,
        venvRoots: streamPaths.venvRoots
      }),
    projectRoot: streamPaths.projectRoot,
    fixturePath: streamPaths.fixturePath,
    env: process.env,
    log: (event, meta) => {
      try {
        console.info(`[stream] ${event}`, meta ?? {})
      } catch {
        /* ignore */
      }
    }
  })
  const stream = new EegStreamService({
    process: streamProcess,
    log: (event, meta) => {
      try {
        console.info(`[stream] ${event}`, meta ?? {})
      } catch {
        /* ignore */
      }
    }
  })
  stream.onChunk((chunk) => sendToRenderer(IPC.eegStreamChunk, chunk))
  stream.onStatus((status) => sendToRenderer(IPC.eegStreamStatus, status))

  const analysisPaths = resolveAnalysisPaths({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    env: process.env,
    workspaceRoot: locationsWorkspaceRoot
  })
  const analysis = new AnalysisService({
    dataRoot,
    workspaceRoot: locationsWorkspaceRoot,
    projectRoot: analysisPaths.projectRoot,
    venvRoots: analysisPaths.venvRoots,
    getConfiguredPythonPath: () => settings.getSettings().pythonPath,
    env: process.env,
    appVersion: app.getVersion(),
    log: (event, meta) => {
      try {
        console.info(`[analysis] ${event}`, meta ?? {})
      } catch {
        /* ignore */
      }
    },
    showSaveDialog: async (options) => {
      const parent = dialogParent()
      const dialogOptions: Electron.SaveDialogOptions = {
        title: options.title,
        defaultPath: options.defaultPath,
        ...(options.filters ? { filters: options.filters } : {})
      }
      const result = parent
        ? await dialog.showSaveDialog(parent, dialogOptions)
        : await dialog.showSaveDialog(dialogOptions)
      return { canceled: result.canceled, ...(result.filePath ? { filePath: result.filePath } : {}) }
    }
  })
  const pytorchService = createPyTorchService({
    env: process.env,
    workspaceRoot: locationsWorkspaceRoot,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    cwd: process.cwd(),
    userDataPath: userData,
    pickThemeFile: async () => {
      const parent = dialogParent()
      const options: Electron.OpenDialogOptions = {
        title: '匯入 VS Code 色彩主題',
        properties: ['openFile'],
        filters: [
          { name: 'VS Code 主題', extensions: ['json', 'jsonc'] },
          { name: '所有檔案', extensions: ['*'] }
        ]
      }
      const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
      return result.canceled || result.filePaths.length === 0 ? null : (result.filePaths[0] ?? null)
    },
    backend: {
      isConfigured: () => backend.isConfigured(),
      requestJson: (method, pathname, body, requestOptions) =>
        backend.requestJson(method, pathname, body, requestOptions?.timeoutMs)
    }
  })
  analysis.onJobEvent((event) => sendToRenderer(IPC.eegAnalysisJobEvent, event))
  void analysis.ready().catch(() => {
    /* startup cleanup/reconciliation must not block app startup */
  })

  const dockerComposeCandidates = [
    process.env['MIA_EEG_DEMO_COMPOSE'],
    process.env['MIA_EEG_DEMO_DIR']
      ? join(process.env['MIA_EEG_DEMO_DIR']!, 'docker-compose.yml')
      : undefined,
    join(locationsWorkspaceRoot, 'eeg_demo', 'docker-compose.yml'),
    !app.isPackaged ? join(app.getAppPath(), 'eeg_demo', 'docker-compose.yml') : undefined,
    join(process.cwd(), 'eeg_demo', 'docker-compose.yml'),
    join(app.getPath('home'), 'projects', 'mia', 'eeg_demo', 'docker-compose.yml')
  ].filter((candidate): candidate is string => typeof candidate === 'string' && candidate.trim() !== '')
  const docker = new DockerService({
    workspaceRoot: locationsWorkspaceRoot,
    env: process.env,
    composeCandidates: dockerComposeCandidates,
    openExternal: async (url) => {
      await shell.openExternal(url)
    }
  })

  rendererUrl = process.env['ELECTRON_RENDERER_URL']?.trim() || null
  const policy: NavigationPolicy = {
    devServerUrl: rendererUrl,
    rendererIndexPath: join(__dirname, '../renderer/index.html')
  }

  // Content-Security-Policy response header (dev server and file loads).
  const csp = buildCsp({ dev: Boolean(rendererUrl), devServerUrl: rendererUrl })
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders: Record<string, string[]> = {}
    for (const [key, value] of Object.entries(details.responseHeaders ?? {})) {
      if (key.toLowerCase() === 'content-security-policy') continue
      if (value !== undefined) responseHeaders[key] = Array.isArray(value) ? value : [value]
    }
    responseHeaders['Content-Security-Policy'] = [csp]
    callback({ responseHeaders })
  })
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))

  const svc: AppServices = { settings, profiles, dicom, pacs, eeg, stream, analysis, backend, update, policy }
  services = svc

  if (activeOpenspecService) activeOpenspecService.dispose()
  const lineageService = new LineageService(locationsWorkspaceRoot, dataRoot)
  const qualityService = new QualityService(locationsWorkspaceRoot, dataRoot)
  const libraryService = new LibraryService(
    locationsWorkspaceRoot,
    dataRoot,
    lineageService,
    qualityService
  )
  const sourceRegistryService = new SourceRegistryService(locationsWorkspaceRoot, dataRoot)
  const downloadManagerService = new DownloadManagerService(locationsWorkspaceRoot, dataRoot, {
    sourceRegistry: sourceRegistryService
  })
  const dataCatalogService = new DataSourceCatalogService(
    locationsWorkspaceRoot,
    dataRoot,
    sourceRegistryService
  )
  const eegSamplePath = join(
    dataRoot,
    'raw',
    't0-synthetic-demo',
    '1.0.0',
    'eeg',
    'synthetic_t0.edf'
  )
  const getLocations = (): AppLocations => ({
    workspaceRoot: locationsWorkspaceRoot,
    dataRoot,
    datasetsRoot: join(locationsWorkspaceRoot, 'datasets'),
    eegSamplePath,
    eegSampleExists: existsSync(eegSamplePath),
    orthancWebUrl: 'http://127.0.0.1:8042/dicom-web/',
    orthancDimseHost: '127.0.0.1',
    orthancDimsePort: 4242,
    orthancAeTitle: 'MIA_DEMO'
  })
  const revealDataRoot = async (): Promise<Result<null>> => {
    try {
      const error = await shell.openPath(dataRoot)
      if (error) return { ok: false, error: { code: 'OPEN_FAILED', message: error } }
      return { ok: true, data: null }
    } catch (err) {
      return {
        ok: false,
        error: { code: 'OPEN_FAILED', message: err instanceof Error ? err.message : String(err) }
      }
    }
  }
  const openspecService = new OpenspecService(
    openspecRoot,
    join(userData, 'mia-openspec-acceptance.json'),
    join(userData, 'mia-openspec-apply-state.json')
  )
  activeOpenspecService = openspecService
  openspecService.setApplyStateListener((state) => {
    sendToRenderer(IPC.openspecApplyStateChanged, state)
  })
  if (stopOpenspecWatcher) stopOpenspecWatcher()
  stopOpenspecWatcher = watchOpenSpecWorkspace(openspecRoot, (event) => {
    sendToRenderer(IPC.openspecChanged, event)
  })

  const projectDocsRoot = app.isPackaged ? join(process.resourcesPath, 'docs') : app.getAppPath()
  const openProjectDoc = async (relativePath: string): Promise<Result<null>> => {
    const absPath = resolveProjectDoc(projectDocsRoot, relativePath)
    if (!absPath) {
      return { ok: false, error: { code: 'DOC_NOT_FOUND', message: '找不到指定的專案文件' } }
    }
    try {
      const error = await shell.openPath(absPath)
      if (error) return { ok: false, error: { code: 'OPEN_FAILED', message: error } }
      return { ok: true, data: null }
    } catch (err) {
      return {
        ok: false,
        error: { code: 'OPEN_FAILED', message: err instanceof Error ? err.message : String(err) }
      }
    }
  }

  const handlers = createIpcHandlers({
    settings,
    googleAuthService: googleAuth,
    dicomService: dicom,
    pacsService: pacs,
    eegService: eeg,
    backendService: backend,
    libraryService,
    sourceRegistryService,
    downloadManagerService,
    dataCatalogService,
    updateService: update,
    getDevTools: () =>
      mainWindow && !mainWindow.win.isDestroyed() ? mainWindow.devtools : null,
    getAppInfo: appInfo,
    getLocations,
    revealDataRoot,
    listProjectDocs: () => listProjectDocs(projectDocsRoot),
    openProjectDoc,
    openspecService,
    pickDicomFiles: async () => {
      const parent = dialogParent()
      const defaultPath = resolveDicomDialogDefaultPath(getLocations().dataRoot)
      const options: Electron.OpenDialogOptions = {
        title: '開啟 DICOM 檔案',
        ...(defaultPath ? { defaultPath } : {}),
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: 'DICOM 影像', extensions: ['dcm', 'dicom', 'ima'] },
          { name: '所有檔案', extensions: ['*'] }
        ]
      }
      const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
      return result.canceled || result.filePaths.length === 0 ? null : result.filePaths
    },
    pickDicomFolder: async () => {
      const parent = dialogParent()
      const defaultPath = resolveDicomDialogDefaultPath(getLocations().dataRoot)
      const options: Electron.OpenDialogOptions = {
        title: '開啟 DICOM 資料夾',
        ...(defaultPath ? { defaultPath } : {}),
        properties: ['openDirectory']
      }
      const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
      return result.canceled || result.filePaths.length === 0 ? null : (result.filePaths[0] ?? null)
    },
    pickEegFile: async () => {
      const parent = dialogParent()
      const locations = getLocations()
      const sampleDir = dirname(locations.eegSamplePath)
      const defaultPath = existsSync(sampleDir)
        ? sampleDir
        : existsSync(locations.dataRoot)
          ? locations.dataRoot
          : undefined
      const options: Electron.OpenDialogOptions = {
        title: '開啟 EEG 檔案',
        ...(defaultPath ? { defaultPath } : {}),
        properties: ['openFile'],
        filters: [
          { name: 'EEG 資料', extensions: ['edf', 'bdf', 'vhdr', 'set', 'fif', 'snirf'] },
          { name: '所有檔案', extensions: ['*'] }
        ]
      }
      const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
      return result.canceled || result.filePaths.length === 0 ? null : (result.filePaths[0] ?? null)
    },
    pickValidationFile: async (kind) => {
      const parent = dialogParent()
      const locations = getLocations()
      const defaultPath = existsSync(locations.dataRoot) ? locations.dataRoot : locations.workspaceRoot
      const options: Electron.OpenDialogOptions = {
        title: kind === 'input' ? '選擇外部驗證評估輸入 JSON' : '選擇外部驗證授權紀錄 JSON',
        ...(existsSync(defaultPath) ? { defaultPath } : {}),
        properties: ['openFile'],
        filters: [
          { name: 'JSON', extensions: ['json'] },
          { name: '所有檔案', extensions: ['*'] }
        ]
      }
      const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
      return result.canceled || result.filePaths.length === 0 ? null : (result.filePaths[0] ?? null)
    },
    clipboardWriteText: (text) => clipboard.writeText(text),
    streamService: stream,
    analysisService: analysis,
    pytorchService,
    dockerService: docker
  })

  registerIpcHandlers(ipcMain, handlers, {
    isTrustedSender: (event) => {
      const frame = (event as { senderFrame?: { url?: string } | null }).senderFrame
      if (!frame || typeof frame.url !== 'string' || frame.url === '') return true
      if (frame.url === 'about:blank') return true
      return isAllowedAppUrl(frame.url, policy)
    }
  })

  installMenu(svc)
  openMainWindow(svc)
}

const gotSingleInstanceLock = app.requestSingleInstanceLock()

if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    focusExistingWindow(mainWindow?.win)
  })

  app.whenReady().then(
    () => {
      void start().catch((err) => {
        dialog.showErrorBox('MIA 啟動失敗', err instanceof Error ? err.message : String(err))
        app.quit()
      })
    },
    () => app.quit()
  )

  app.on('activate', () => {
    if (!services) return
    if (BrowserWindow.getAllWindows().length === 0) openMainWindow(services)
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('will-quit', (event) => {
    if (cleanedUp) return
    // Defer the actual quit until the EEG sidecar has been shut down. Calling
    // app.quit() again from inside a prevented will-quit does not restart the
    // quit sequence reliably, so exit explicitly once cleanup has finished.
    event.preventDefault()
    if (cleanupStarted) return
    cleanupStarted = true
    if (stopOpenspecWatcher) {
      stopOpenspecWatcher()
      stopOpenspecWatcher = null
    }
    if (activeOpenspecService) {
      activeOpenspecService.dispose()
      activeOpenspecService = null
    }
    const finish = (): void => {
      cleanedUp = true
      app.exit(0)
    }
    const stream = services?.stream
    const eeg = services?.eeg
    const analysis = services?.analysis
    const cleanup = async (): Promise<void> => {
      if (analysis) {
        try {
          await analysis.dispose()
        } catch {
          /* ignore */
        }
      }
      if (stream) {
        try {
          await stream.dispose()
        } catch {
          /* ignore */
        }
      }
    }
    void cleanup()
      .then(async () => {
        if (eeg) {
          try {
            await eeg.dispose()
          } catch {
            /* ignore */
          }
        }
      })
      .finally(finish)
  })
}

// Keeps DevToolsController import type referenced for consumers/tests.
export type { DevToolsController }

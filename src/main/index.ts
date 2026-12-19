import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, safeStorage, screen, session, shell } from 'electron'
import { join } from 'node:path'
import { IPC } from '../shared/channels'
import { buildCsp } from '../shared/csp'
import type { AppInfo, MenuAction } from '../shared/types'
import { BackendConfigStore } from './backend/config-store'
import { BackendService } from './backend/service'
import { DevToolsController } from './devtools'
import { DicomService } from './dicom/service'
import { EegService, resolveEegPaths } from './eeg/service'
import { createIpcHandlers } from './ipc-handlers'
import { registerIpcHandlers } from './ipc'
import { installAppMenu } from './menu'
import { PacsProfileStore, type SecretCipher } from './pacs/profiles'
import { PacsService } from './pacs/service'
import { installNavigationGuards, isAllowedAppUrl, type NavigationPolicy } from './security'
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
  backend: BackendService
  update: UpdateService
  policy: NavigationPolicy
}

let mainWindow: MainWindowHandle | null = null
let services: AppServices | null = null
let rendererUrl: string | null = null
let cleanupStarted = false
let cleanedUp = false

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
  const eegPaths = resolveEegPaths({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    env: process.env
  })
  const eeg = new EegService({
    getConfiguredPythonPath: () => settings.getSettings().pythonPath,
    projectRoot: eegPaths.projectRoot,
    scriptPath: eegPaths.scriptPath,
    env: process.env
  })
  eeg.onStatusChanged((status) => sendToRenderer(IPC.eegStatusChanged, status))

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

  const svc: AppServices = { settings, profiles, dicom, pacs, eeg, backend, update, policy }
  services = svc

  const handlers = createIpcHandlers({
    settings,
    dicomService: dicom,
    pacsService: pacs,
    eegService: eeg,
    backendService: backend,
    updateService: update,
    getDevTools: () =>
      mainWindow && !mainWindow.win.isDestroyed() ? mainWindow.devtools : null,
    getAppInfo: appInfo,
    pickDicomFiles: async () => {
      const parent = dialogParent()
      const options: Electron.OpenDialogOptions = {
        title: '開啟 DICOM 檔案',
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
      const options: Electron.OpenDialogOptions = {
        title: '開啟 DICOM 資料夾',
        properties: ['openDirectory']
      }
      const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
      return result.canceled || result.filePaths.length === 0 ? null : (result.filePaths[0] ?? null)
    },
    pickEegFile: async () => {
      const parent = dialogParent()
      const options: Electron.OpenDialogOptions = {
        title: '開啟 EEG 檔案',
        properties: ['openFile'],
        filters: [
          { name: 'EEG 資料', extensions: ['edf', 'bdf', 'vhdr', 'set', 'fif'] },
          { name: '所有檔案', extensions: ['*'] }
        ]
      }
      const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
      return result.canceled || result.filePaths.length === 0 ? null : (result.filePaths[0] ?? null)
    },
    clipboardWriteText: (text) => clipboard.writeText(text)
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
    const finish = (): void => {
      cleanedUp = true
      app.exit(0)
    }
    const eeg = services?.eeg
    if (eeg) {
      void eeg
        .dispose()
        .catch(() => {})
        .finally(finish)
    } else {
      finish()
    }
  })
}

// Keeps DevToolsController import type referenced for consumers/tests.
export type { DevToolsController }

// IPC channel names shared by main, preload and tests. The preload script uses
// this list as a fixed allowlist; no dynamic channel names are ever accepted.

export const IPC = {
  appInfo: 'app:info',
  appMenuAction: 'app:menu-action',

  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  settingsResetDefaults: 'settings:reset-defaults',
  settingsAddRecent: 'settings:add-recent',
  settingsRemoveRecent: 'settings:remove-recent',
  settingsClearRecent: 'settings:clear-recent',
  settingsRefreshRecent: 'settings:refresh-recent',

  devtoolsToggle: 'devtools:toggle',
  devtoolsOpen: 'devtools:open',
  devtoolsClose: 'devtools:close',
  devtoolsInspect: 'devtools:inspect',
  devtoolsGetState: 'devtools:get-state',
  devtoolsStateChanged: 'devtools:state-changed',

  dicomPickFiles: 'dicom:pick-files',
  dicomPickFolder: 'dicom:pick-folder',
  dicomImportPaths: 'dicom:import-paths',
  dicomRender: 'dicom:render',

  pacsListProfiles: 'pacs:list-profiles',
  pacsSaveProfile: 'pacs:save-profile',
  pacsDeleteProfile: 'pacs:delete-profile',
  pacsSetActiveProfile: 'pacs:set-active-profile',
  pacsTestConnection: 'pacs:test-connection',
  pacsQueryStudies: 'pacs:query-studies',
  pacsQuerySeries: 'pacs:query-series',
  pacsQueryInstances: 'pacs:query-instances',
  pacsRetrieveDicomweb: 'pacs:retrieve-dicomweb',
  pacsRetrieveDimse: 'pacs:retrieve-dimse',
  pacsTransferProgress: 'pacs:transfer-progress',

  eegGetStatus: 'eeg:get-status',
  eegTest: 'eeg:test',
  eegRestart: 'eeg:restart',
  eegPickFile: 'eeg:pick-file',
  eegLoad: 'eeg:load',
  eegSignal: 'eeg:signal',
  eegPsd: 'eeg:psd',
  eegUnload: 'eeg:unload',
  eegStatusChanged: 'eeg:status-changed',

  backendSaveConfig: 'backend:save-config',
  backendTestConnection: 'backend:test-connection',
  backendAnalyzeEeg: 'backend:analyze-eeg',

  updateGetState: 'update:get-state',
  updateCheck: 'update:check',
  updateCheckStartup: 'update:check-startup',
  updateDownload: 'update:download',
  updateInstall: 'update:install',
  updateSetFeedUrl: 'update:set-feed-url',
  updateOpenDownloaded: 'update:open-downloaded',
  updateStateChanged: 'update:state-changed',

  clipboardWriteText: 'clipboard:write-text'
} as const

export type InvokeChannel = (typeof IPC)[keyof typeof IPC]

/** Channels the renderer is allowed to invoke through the preload bridge. */
export const INVOKE_CHANNELS: readonly string[] = Object.freeze([
  IPC.appInfo,
  IPC.settingsGet,
  IPC.settingsUpdate,
  IPC.settingsResetDefaults,
  IPC.settingsAddRecent,
  IPC.settingsRemoveRecent,
  IPC.settingsClearRecent,
  IPC.settingsRefreshRecent,
  IPC.devtoolsToggle,
  IPC.devtoolsOpen,
  IPC.devtoolsClose,
  IPC.devtoolsInspect,
  IPC.devtoolsGetState,
  IPC.dicomPickFiles,
  IPC.dicomPickFolder,
  IPC.dicomImportPaths,
  IPC.dicomRender,
  IPC.pacsListProfiles,
  IPC.pacsSaveProfile,
  IPC.pacsDeleteProfile,
  IPC.pacsSetActiveProfile,
  IPC.pacsTestConnection,
  IPC.pacsQueryStudies,
  IPC.pacsQuerySeries,
  IPC.pacsQueryInstances,
  IPC.pacsRetrieveDicomweb,
  IPC.pacsRetrieveDimse,
  IPC.eegGetStatus,
  IPC.eegTest,
  IPC.eegRestart,
  IPC.eegPickFile,
  IPC.eegLoad,
  IPC.eegSignal,
  IPC.eegPsd,
  IPC.eegUnload,
  IPC.backendSaveConfig,
  IPC.backendTestConnection,
  IPC.backendAnalyzeEeg,
  IPC.updateGetState,
  IPC.updateCheck,
  IPC.updateCheckStartup,
  IPC.updateDownload,
  IPC.updateInstall,
  IPC.updateSetFeedUrl,
  IPC.updateOpenDownloaded,
  IPC.clipboardWriteText
])

/** Channels the main process is allowed to push events on. */
export const EVENT_CHANNELS: readonly string[] = Object.freeze([
  IPC.appMenuAction,
  IPC.devtoolsStateChanged,
  IPC.pacsTransferProgress,
  IPC.eegStatusChanged,
  IPC.updateStateChanged
])

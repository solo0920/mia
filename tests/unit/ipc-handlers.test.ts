import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BackendConfigStore } from '../../src/main/backend/config-store'
import { BackendService } from '../../src/main/backend/service'
import { DicomService } from '../../src/main/dicom/service'
import { EegService } from '../../src/main/eeg/service'
import { registerIpcHandlers, type IpcRegistry } from '../../src/main/ipc'
import { createIpcHandlers, type IpcHandlerDeps } from '../../src/main/ipc-handlers'
import { DataSourceCatalogService } from '../../src/main/catalog/service'
import { DownloadManagerService } from '../../src/main/downloads/service'
import { LibraryService } from '../../src/main/library/service'
import { SourceRegistryService } from '../../src/main/sources/service'
import { OpenspecService } from '../../src/main/openspec/service'
import { PacsProfileStore, type SecretCipher } from '../../src/main/pacs/profiles'
import { PacsService } from '../../src/main/pacs/service'
import { GoogleAuthConfigStore } from '../../src/main/auth/google-auth-config-store'
import { GoogleAuthService } from '../../src/main/auth/google-auth-service'
import { AccountStore } from '../../src/main/store/account-store'
import { SettingsStore } from '../../src/main/store/settings-store'
import { makeTestUpdateService } from '../helpers/fake-update-service'
import { INVOKE_CHANNELS, IPC } from '../../src/shared/channels'
import { fieldErrorsFromError } from '../../src/shared/errors'
import type { DockerService } from '../../src/main/docker/service'
import type {
  AppInfo,
  DockerContainerDetail,
  DockerEegDemoService,
  DockerOverview,
  OpenSpecAcceptanceRecordDetail,
  QualityReport,
  Result
} from '../../src/shared/types'

const FIXTURE = join(__dirname, '..', 'fixtures', 'dicom', 'ct_gray_1.dcm')

function fakeCipher(): SecretCipher {
  return {
    isAvailable: () => true,
    isWeak: () => false,
    encrypt: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decrypt: (buf) => buf.toString('utf8').replace(/^enc:/, '')
  }
}

function fakeDevTools() {
  let open = false
  const inspected: Array<[number, number]> = []
  return {
    inspected,
    toggle: vi.fn(() => ({ open: (open = !open) })),
    open: vi.fn(() => ({ open: (open = true) })),
    close: vi.fn(() => ({ open: (open = false) })),
    getState: vi.fn(() => ({ open })),
    inspect: vi.fn((x: number, y: number) => {
      inspected.push([x, y])
      open = true
    })
  }
}

function makeDeps(overrides: Partial<IpcHandlerDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mia-ipc-'))
  const settings = new SettingsStore(join(dir, 'mia-settings.json'))
  settings.load()
  const accountStore = new AccountStore(join(dir, 'mia-account.json'))
  accountStore.load()
  const googleAuthConfig = new GoogleAuthConfigStore(join(dir, 'mia-google-auth.json'), fakeCipher(), {}, { clientId: '', clientSecret: '' })
  googleAuthConfig.load()
  const googleAuthService = new GoogleAuthService({
    configStore: googleAuthConfig,
    accountStore,
    openExternal: vi.fn(async () => {
      throw new Error('browser unavailable in tests')
    })
  })
  const dicomService = new DicomService()
  const pacsService = new PacsService({
    store: new PacsProfileStore(join(dir, 'mia-pacs.json'), fakeCipher()),
    getTimeoutMs: () => settings.getSettings().pacsTimeoutMs,
    dicomService,
    cacheDir: join(dir, 'cache')
  })
  const eegService = new EegService({
    getConfiguredPythonPath: () => null,
    projectRoot: join(dir, 'empty-project'),
    scriptPath: join(dir, 'missing.py'),
    env: { PATH: '' }
  })
  const backendConfig = new BackendConfigStore(join(dir, 'mia-backend.json'), fakeCipher())
  backendConfig.load()
  const backendService = new BackendService({ store: backendConfig })
  const libraryService = new LibraryService(dir, join(dir, 'var', 'mia-data'))
  const sourceRegistryService = new SourceRegistryService(dir, join(dir, 'var', 'mia-data'), {
    healthChecker: async () => ({ health: 'available', message: 'test' })
  })
  const downloadManagerService = new DownloadManagerService(dir, join(dir, 'var', 'mia-data'), {
    sourceRegistry: sourceRegistryService,
    autoStart: false
  })
  const dataCatalogService = new DataSourceCatalogService(dir, join(dir, 'var', 'mia-data'), sourceRegistryService)
  const updateService = makeTestUpdateService(dir)
  const devtools = fakeDevTools()
  const appInfo: AppInfo = {
    name: 'MIA Workstation',
    version: '0.1.0',
    electron: '45.0.0',
    chrome: '140.0.0',
    node: '22.0.0',
    platform: 'linux',
    arch: 'x64',
    userDataPath: dir,
    isPackaged: false
  }
  const deps: IpcHandlerDeps = {
    settings,
    googleAuthService,
    dicomService,
    pacsService,
    eegService,
    backendService,
    libraryService,
    sourceRegistryService,
    downloadManagerService,
    dataCatalogService,
    updateService,
    getDevTools: () => devtools as unknown as IpcHandlerDeps['getDevTools'] extends () => infer R ? R : never,
    getAppInfo: () => appInfo,
    getLocations: () => ({
      workspaceRoot: dir,
      dataRoot: join(dir, 'var', 'mia-data'),
      datasetsRoot: join(dir, 'datasets'),
      eegSamplePath: join(dir, 'var', 'mia-data', 'raw', 't0-synthetic-demo', '1.0.0', 'eeg', 'synthetic_t0.edf'),
      eegSampleExists: true,
      orthancWebUrl: 'http://127.0.0.1:8042/dicom-web/',
      orthancDimseHost: '127.0.0.1',
      orthancDimsePort: 4242,
      orthancAeTitle: 'MIA_DEMO'
    }),
    revealDataRoot: vi.fn(async () => ({ ok: true as const, data: null })),
    listProjectDocs: () => [
      { path: 'README.md', name: 'README.md' },
      { path: 'openspec/specs/workbench-layout/spec.md', name: 'spec.md' }
    ],
    openProjectDoc: vi.fn(async () => ({ ok: true as const, data: null })),
    openspecService: new OpenspecService(null),
    pickDicomFiles: vi.fn(async () => [FIXTURE]),
    pickDicomFolder: vi.fn(async () => null),
    pickEegFile: vi.fn(async () => null),
    clipboardWriteText: vi.fn(),
    ...overrides
  }
  return { deps, handlers: createIpcHandlers(deps), settings, devtools, dir, eegService, backendService }
}

async function expectFail(result: Result<unknown>, code = 'VALIDATION_ERROR') {
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe(code)
}

describe('IPC handlers', () => {
  let ctx: ReturnType<typeof makeDeps>
  beforeEach(() => {
    ctx = makeDeps()
  })

  it('rejects malformed arguments with structured field errors without throwing', async () => {
    const { handlers } = ctx
    const badInspect = await handlers[IPC.devtoolsInspect]('10', -3)
    await expectFail(badInspect)
    if (!badInspect.ok) {
      const fields = fieldErrorsFromError(badInspect.error).map((e) => e.field)
      expect(fields).toEqual(['x', 'y'])
    }
    expect(ctx.devtools.inspect).not.toHaveBeenCalled()

    await expectFail(await handlers[IPC.devtoolsInspect](Number.NaN, 2))
    await expectFail(await handlers[IPC.dicomImportPaths]('not-an-array'))
    await expectFail(await handlers[IPC.dicomImportPaths]([]))
    await expectFail(await handlers[IPC.dicomImportPaths]([123]))
    await expectFail(await handlers[IPC.dicomRender]({ instanceId: '' }))
    await expectFail(await handlers[IPC.dicomRender]({ instanceId: 'abc', windowWidth: -1 }))
    await expectFail(await handlers[IPC.settingsUpdate]({ unknownKey: true }))
    await expectFail(await handlers[IPC.settingsUpdate]({ pacsTimeoutMs: 50 }))
    await expectFail(await handlers[IPC.settingsUpdate](null))
    await expectFail(await handlers[IPC.settingsAddRecent]({ kind: 'pacs', path: '' }))
    await expectFail(await handlers[IPC.clipboardWriteText](42))
    await expectFail(await handlers[IPC.eegTest](123))
    await expectFail(await handlers[IPC.eegLoad](''))
    await expectFail(await handlers[IPC.eegPsd]('', ''))
    await expectFail(await handlers[IPC.pacsSaveProfile]({ name: '', protocol: 'dicomweb' }))
    await expectFail(await handlers[IPC.pacsDeleteProfile](''))
    await expectFail(await handlers[IPC.pacsQueryStudies]('id', { studyDateFrom: '2026-01-01' }))
    await expectFail(await handlers[IPC.pacsRetrieveDicomweb]('id', { studyInstanceUid: '1.2.3' }))
    await expectFail(await handlers[IPC.pacsRetrieveDimse]('id', 'series', '1.2.3'))
    await expectFail(await handlers[IPC.backendSaveConfig](null))
    await expectFail(await handlers[IPC.backendSaveConfig]({ url: 'ftp://x570' }))
    await expectFail(await handlers[IPC.backendAnalyzeEeg](''))
    await expectFail(await handlers[IPC.backendAnalyzeEeg](42))
    await expectFail(await handlers[IPC.updateSetFeedUrl](42))
    await expectFail(await handlers[IPC.updateSetFeedUrl]('ftp://updates.example.com'))
    await expectFail(await handlers[IPC.libraryReadText]('bad'))
    await expectFail(await handlers[IPC.libraryReadText]({ sourceId: '', relativePath: '' }))
    await expectFail(await handlers[IPC.libraryInspectQuality]('bad'))
    await expectFail(await handlers[IPC.libraryInspectQuality]({ sourceId: '' }))
    await expectFail(
      await handlers[IPC.libraryInspectQuality]({ sourceId: 'demo@1.0.0', verifyHashes: 'yes' })
    )
    await expectFail(await handlers[IPC.libraryQualityReport](null))
    await expectFail(await handlers[IPC.libraryQualityReport]({ sourceId: '' }))
    await expectFail(await handlers[IPC.sourcesCheckHealth]({ sourceKey: '' }))
    await expectFail(await handlers[IPC.sourcesCheckHealth]('bad'))
    await expectFail(await handlers[IPC.downloadsGetJob](''))
    await expectFail(await handlers[IPC.downloadsCreateJob](null))
    await expectFail(await handlers[IPC.openspecPreflightApply](''))
    await expectFail(await handlers[IPC.openspecApply](''))
    await expectFail(await handlers[IPC.openspecSetDocumentAcceptance](null))
    await expectFail(
      await handlers[IPC.openspecSetDocumentAcceptance]({
        change: '',
        path: '',
        accepted: 'yes',
        baseHash: ''
      })
    )
  })

  it('delegates quality inspection and stored report lookup with validated input', async () => {
    const { handlers, deps } = ctx
    const report = {
      reportId: 'QR-TEST',
      sourceId: 'demo-eeg@1.0.0',
      datasetId: 'demo-eeg',
      version: '1.0.0',
      generatedAt: '2026-12-21T00:00:00Z',
      status: 'ok',
      completeness: 'complete',
      verifyHashes: true,
      summary: { passed: 4, warnings: 0, failed: 0 },
      checks: [],
      files: []
    } satisfies QualityReport
    const inspectSpy = vi
      .spyOn(deps.libraryService, 'inspectQuality')
      .mockReturnValue(report)
    const lookupSpy = vi
      .spyOn(deps.libraryService, 'qualityReport')
      .mockReturnValue(report)
    try {
      const inspected = await handlers[IPC.libraryInspectQuality]({
        sourceId: 'demo-eeg@1.0.0',
        verifyHashes: true
      })
      expect(inspected).toEqual({ ok: true, data: report })
      expect(inspectSpy).toHaveBeenCalledWith('demo-eeg@1.0.0', true)

      const quick = await handlers[IPC.libraryInspectQuality]({ sourceId: 'demo-eeg@1.0.0' })
      expect(quick).toEqual({ ok: true, data: report })
      expect(inspectSpy).toHaveBeenLastCalledWith('demo-eeg@1.0.0', false)

      const stored = await handlers[IPC.libraryQualityReport]({ sourceId: 'demo-eeg@1.0.0' })
      expect(stored).toEqual({ ok: true, data: report })
      expect(lookupSpy).toHaveBeenCalledWith('demo-eeg@1.0.0')
    } finally {
      inspectSpy.mockRestore()
      lookupSpy.mockRestore()
    }
  })

  it('lists and opens project documentation through validated handlers', async () => {
    const { handlers, deps } = ctx
    expect(await handlers[IPC.appGetLocations]()).toMatchObject({
      ok: true,
      data: {
        dataRoot: expect.stringContaining('var/mia-data'),
        orthancWebUrl: 'http://127.0.0.1:8042/dicom-web/'
      }
    })
    expect(await handlers[IPC.appRevealDataRoot]()).toEqual({ ok: true, data: null })
    const listed = await handlers[IPC.appListProjectDocs]()
    expect(listed.ok).toBe(true)
    if (listed.ok) {
      expect(listed.data).toEqual([
        { path: 'README.md', name: 'README.md' },
        { path: 'openspec/specs/workbench-layout/spec.md', name: 'spec.md' }
      ])
    }
    expect(await handlers[IPC.appOpenProjectDoc]('README.md')).toEqual({ ok: true, data: null })
    expect(deps.openProjectDoc).toHaveBeenCalledWith('README.md')
    await expectFail(await handlers[IPC.appOpenProjectDoc](''))
    await expectFail(await handlers[IPC.appOpenProjectDoc](42))
  })

  it('delegates dataset governance requests to the backend client and validates input', async () => {
    const summary = {
      dataset_id: 't0-synthetic-demo',
      version: '1.0.0',
      title: 'MIA T0 Synthetic Demo',
      modality: 'synthetic',
      tier: 'T0',
      license_id: 'CC0-1.0',
      license_verified: true,
      approval_present: true,
      approved_for: { download: true, training: true, demo: true, redistribution: false, remote_transfer: false },
      commercial_use: 'allowed',
      redistribution: 'allowed',
      obligations: [],
      license_ids: ['CC0-1.0'],
      manifest_sha256: null,
      manifest_hash_matches: true,
      snapshot_hash_matches: true,
      entries_count: 3,
      materialized: false,
      issues: []
    }
    const decision = {
      dataset_id: 't0-synthetic-demo',
      version: '1.0.0',
      action: 'demo',
      allowed: true,
      reason_codes: [],
      reasons: [],
      obligations: [],
      manifest_sha256: null,
      approval_sha256: null,
      license_id: 'CC0-1.0',
      tier: 'T0',
      context: {}
    }
    const listDatasets = vi.fn(async () => [summary])
    const verifyDataset = vi.fn(async () => decision)
    const handlers = createIpcHandlers({
      ...ctx.deps,
      backendService: {
        ...ctx.deps.backendService,
        listDatasets,
        verifyDataset
      } as never
    })
    expect(await handlers[IPC.datasetsList]()).toEqual({ ok: true, data: [summary] })
    expect(
      await handlers[IPC.datasetsVerify]({
        datasetId: 't0-synthetic-demo',
        version: '1.0.0',
        action: 'demo',
        commercial: false
      })
    ).toEqual({ ok: true, data: decision })
    expect(verifyDataset).toHaveBeenCalledWith({
      datasetId: 't0-synthetic-demo',
      version: '1.0.0',
      action: 'demo',
      commercial: false,
      ci: false
    })
    await expectFail(await handlers[IPC.datasetsVerify]({ datasetId: '', version: '1', action: 'demo' }))
    await expectFail(await handlers[IPC.datasetsVerify]({ datasetId: 'demo', version: '1', action: 'bad' }))
    await expectFail(await handlers[IPC.datasetsVerify](null))
  })

  it('configures Google OAuth without exposing the client secret and reports auth state', async () => {
    const { handlers } = ctx
    expect(await handlers[IPC.accountGetState]()).toEqual({
      ok: true,
      data: { currentUser: null, googleConfigured: false }
    })
    expect(await handlers[IPC.accountGetGoogleConfig]()).toEqual({
      ok: true,
      data: { clientId: '', hasClientSecret: false, configured: false, source: 'none' }
    })
    await expectFail(await handlers[IPC.accountSaveGoogleConfig]({ clientId: '' }))
    await expectFail(await handlers[IPC.accountSaveGoogleConfig](null))
    const saved = await handlers[IPC.accountSaveGoogleConfig]({
      clientId: 'client-123.apps.googleusercontent.com',
      clientSecret: 'very-secret-value'
    })
    expect(saved).toEqual({
      ok: true,
      data: {
        clientId: 'client-123.apps.googleusercontent.com',
        hasClientSecret: true,
        configured: true,
        source: 'settings'
      }
    })
    expect(JSON.stringify(saved)).not.toContain('very-secret-value')
    expect(await handlers[IPC.accountGetState]()).toEqual({
      ok: true,
      data: { currentUser: null, googleConfigured: true }
    })
    expect(await handlers[IPC.accountLogout]()).toEqual({
      ok: true,
      data: { currentUser: null, googleConfigured: true }
    })
  })

  it('handles devtools state, toggle and inspect coordinates', async () => {
    const { handlers } = ctx
    expect(await handlers[IPC.devtoolsGetState]()).toEqual({ ok: true, data: { open: false } })
    expect(await handlers[IPC.devtoolsToggle]()).toEqual({ ok: true, data: { open: true } })
    expect(await handlers[IPC.devtoolsClose]()).toEqual({ ok: true, data: { open: false } })
    const inspected = await handlers[IPC.devtoolsInspect](120, 240)
    expect(inspected).toEqual({ ok: true, data: null })
    expect(ctx.devtools.inspected).toEqual([[120, 240]])

    const noWindow = createIpcHandlers({ ...ctx.deps, getDevTools: () => null })
    await expectFail(await noWindow[IPC.devtoolsToggle](), 'NO_WINDOW')
  })

  it('imports DICOM through the dialog handlers and returns import results', async () => {
    const { handlers } = ctx
    const picked = await handlers[IPC.dicomPickFiles]()
    expect(picked.ok).toBe(true)
    if (picked.ok) {
      const data = picked.data as { imported: Array<{ instanceId: string }>; errors: unknown[] }
      expect(data.imported).toHaveLength(1)
      expect(data.errors).toEqual([])
    }
    expect(await handlers[IPC.dicomPickFolder]()).toEqual({ ok: true, data: null })

    const rendered = await handlers[IPC.dicomRender]({ instanceId: (picked.ok ? (picked.data as { imported: Array<{ instanceId: string }> }).imported[0]!.instanceId : '') })
    expect(rendered.ok).toBe(true)

    const missing = await handlers[IPC.dicomRender]({ instanceId: 'does-not-exist' })
    await expectFail(missing, 'INSTANCE_NOT_FOUND')
  })

  it('persists settings, recents and returns the full snapshot', async () => {
    const { handlers, settings } = ctx
    const updated = await handlers[IPC.settingsUpdate]({ pacsTimeoutMs: 20000, eegDefaultWindowSec: 5 })
    expect(updated.ok).toBe(true)
    if (updated.ok) {
      const snap = updated.data as { settings: { pacsTimeoutMs: number; eegDefaultWindowSec: number }; appVersion: string }
      expect(snap.settings.pacsTimeoutMs).toBe(20000)
      expect(snap.settings.eegDefaultWindowSec).toBe(5)
      expect(snap.appVersion).toBe('0.1.0')
    }
    expect(settings.getSettings().pacsTimeoutMs).toBe(20000)

    const added = await handlers[IPC.settingsAddRecent]({ kind: 'dicom', label: 'CT', path: '/tmp/a.dcm' })
    expect(added.ok).toBe(true)
    const addedAgain = await handlers[IPC.settingsAddRecent]({ kind: 'dicom', label: 'CT again', path: '/tmp/a.dcm' })
    if (addedAgain.ok) expect(addedAgain.data).toHaveLength(1)
    const listed = await handlers[IPC.settingsRefreshRecent]()
    if (listed.ok) expect((listed.data as Array<{ available: boolean }>)[0]?.available).toBe(false)
    const removed = await handlers[IPC.settingsRemoveRecent]((listed.ok ? (listed.data as Array<{ id: string }>)[0]!.id : ''))
    if (removed.ok) expect(removed.data).toEqual([])

    const reset = await handlers[IPC.settingsResetDefaults]()
    expect(reset.ok).toBe(true)
    expect(settings.getSettings().pacsTimeoutMs).toBe(10000)
  })

  it('saves PACS profiles without ever returning secret material', async () => {
    const { handlers } = ctx
    const saved = await handlers[IPC.pacsSaveProfile]({
      name: 'Cloud PACS',
      protocol: 'dicomweb',
      baseUrl: 'https://pacs.example.com/dicomweb/',
      authType: 'bearer',
      secret: 'super-secret-token'
    })
    expect(saved.ok).toBe(true)
    const serialized = JSON.stringify(saved)
    expect(serialized).not.toContain('super-secret-token')
    expect(serialized).toContain('"hasSecret":true')

    const list = await handlers[IPC.pacsListProfiles]()
    if (list.ok) {
      const state = list.data as { profiles: Array<{ id: string; hasSecret: boolean }>; activeProfileId: string | null }
      expect(state.profiles).toHaveLength(1)
      expect(state.activeProfileId).toBe(state.profiles[0]?.id)
    }
    const id = (list.ok ? (list.data as { profiles: Array<{ id: string }> }).profiles[0]!.id : '')
    const deleted = await handlers[IPC.pacsDeleteProfile](id)
    expect(deleted.ok).toBe(true)
    if (deleted.ok) expect((deleted.data as { profiles: unknown[] }).profiles).toEqual([])
    await expectFail(await handlers[IPC.pacsDeleteProfile](id), 'PROFILE_NOT_FOUND')
    await expectFail(await handlers[IPC.pacsTestConnection]('nope'), 'PROFILE_NOT_FOUND')
  })

  it('manages remote backend config in snapshots without exposing the token', async () => {
    const { handlers } = ctx
    const initial = await handlers[IPC.settingsGet]!()
    expect(initial.ok).toBe(true)
    if (initial.ok) expect((initial.data as { backend: { url: string | null; hasToken: boolean } }).backend).toEqual({ url: null, hasToken: false })

    // No URL configured: connection test resolves an error status without network I/O.
    const untested = await handlers[IPC.backendTestConnection]!()
    expect(untested.ok).toBe(true)
    if (untested.ok) {
      const status = untested.data as { state: string; message: string }
      expect(status.state).toBe('error')
      expect(status.message).toMatch(/尚未設定/)
    }
    await expectFail(await handlers[IPC.backendAnalyzeEeg]('/tmp/some.edf'), 'BACKEND_NOT_CONFIGURED')

    // Save URL + token: snapshot exposes only hasToken, never the token.
    const saved = await handlers[IPC.backendSaveConfig]({ url: 'http://x570:8787/', token: 'backend-secret-token' })
    expect(saved.ok).toBe(true)
    if (saved.ok) {
      const snap = saved.data as { backend: { url: string | null; hasToken: boolean } }
      expect(snap.backend).toEqual({ url: 'http://x570:8787', hasToken: true })
      expect(JSON.stringify(saved)).not.toContain('backend-secret-token')
    }
    expect(ctx.backendService.getConfig()).toEqual({ url: 'http://x570:8787', hasToken: true })

    // Saving another URL without a token keeps the token.
    const updated = await handlers[IPC.backendSaveConfig]({ url: 'https://mia.example.com' })
    expect(updated.ok).toBe(true)
    if (updated.ok) {
      expect((updated.data as { backend: { url: string | null; hasToken: boolean } }).backend).toEqual({
        url: 'https://mia.example.com',
        hasToken: true
      })
    }

    // Clearing the token.
    const cleared = await handlers[IPC.backendSaveConfig]({ url: '', clearToken: true })
    expect(cleared.ok).toBe(true)
    if (cleared.ok) {
      expect((cleared.data as { backend: { url: string | null; hasToken: boolean } }).backend).toEqual({
        url: null,
        hasToken: false
      })
    }
  })

  it('exposes update state, feed URL saving and actions through allowlisted handlers', async () => {
    const { handlers } = ctx
    const initial = await handlers[IPC.updateGetState]!()
    expect(initial.ok).toBe(true)
    if (initial.ok) {
      const state = initial.data as { status: string; currentVersion: string; platform: string; feed: { source: string } }
      expect(state.status).toBe('idle')
      expect(state.currentVersion).toBe('0.1.0')
      expect(state.platform).toBe('linux')
      expect(state.feed.source).toBe('none')
    }

    // Invalid URL is rejected with field errors.
    const invalid = await handlers[IPC.updateSetFeedUrl]('ftp://updates.example.com')
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.error.code).toBe('VALIDATION_ERROR')

    const saved = await handlers[IPC.updateSetFeedUrl]('https://updates.example.com/mia/')
    expect(saved).toEqual({
      ok: true,
      data: { feedUrl: 'https://updates.example.com/mia', source: 'settings' }
    })

    // Startup check uses silent mode (fake engine reports up-to-date without errors).
    const startup = await handlers[IPC.updateCheckStartup]!()
    expect(startup.ok).toBe(true)
    if (startup.ok) expect((startup.data as { status: string }).status).toBe('up-to-date')

    const checked = await handlers[IPC.updateCheck]!()
    expect(checked.ok).toBe(true)
    if (checked.ok) expect((checked.data as { status: string }).status).toBe('up-to-date')

    // download/install are no-ops outside their valid states but still return the state.
    const downloaded = await handlers[IPC.updateDownload]!()
    expect(downloaded.ok).toBe(true)
    const installed = await handlers[IPC.updateInstall]!()
    expect(installed.ok).toBe(true)
    expect(await handlers[IPC.updateOpenDownloaded]!()).toEqual({ ok: true, data: null })
  })

  it('exposes streaming IPC handlers with validation, trusted sender checks and no network payloads', async () => {
    const baseStatus = {
      sessionId: 'sess-1',
      streamId: 'stream-1',
      connectionState: 'connected' as const,
      sessionState: 'RUNNING' as const,
      reason: null,
      speed: 1,
      lastSequence: 3,
      nextSequence: 4,
      receivedChunks: 4,
      receivedSamples: 128,
      totalChunks: 80,
      totalSamples: 2560,
      missingTailChunks: 0,
      incomplete: false,
      droppedChunks: 0,
      droppedSamples: 0,
      proxyDroppedChunks: 0,
      proxyDroppedSamples: 0,
      missedChunks: 0,
      duplicateChunks: 0,
      lastLatencyMs: 2,
      userPauseIntent: false,
      reconnectAttempt: 0,
      pausePending: false,
      message: null
    }
    const streamService = {
      getStatus: vi.fn(() => baseStatus),
      start: vi.fn(async () => baseStatus),
      pause: vi.fn(async () => ({ ...baseStatus, sessionState: 'PAUSED' as const, userPauseIntent: true })),
      resume: vi.fn(async () => baseStatus),
      stop: vi.fn(async () => ({ ...baseStatus, connectionState: 'stopped' as const, sessionState: 'STOPPED' as const })),
      setSpeed: vi.fn(async (speed: number) => ({ ...baseStatus, speed }))
    }
    const { deps, handlers } = makeDeps({ streamService: streamService as never })
    expect(await handlers[IPC.eegStreamGetStatus]!()).toEqual({ ok: true, data: baseStatus })
    expect(await handlers[IPC.eegStreamStart]!()).toEqual({ ok: true, data: baseStatus })
    expect(streamService.start).toHaveBeenCalledTimes(1)
    expect(await handlers[IPC.eegStreamPause]!()).toMatchObject({ ok: true, data: { sessionState: 'PAUSED' } })
    expect(await handlers[IPC.eegStreamResume]!()).toMatchObject({ ok: true, data: { sessionState: 'RUNNING' } })
    expect(await handlers[IPC.eegStreamSetSpeed]!(2)).toMatchObject({ ok: true, data: { speed: 2 } })
    expect(streamService.setSpeed).toHaveBeenCalledWith(2)
    for (const bad of [0, -1, 8.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null]) {
      const res = await handlers[IPC.eegStreamSetSpeed]!(bad)
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.code).toBe('VALIDATION_ERROR')
        expect(fieldErrorsFromError(res.error)[0]?.field).toBe('speed')
      }
    }
    expect(streamService.setSpeed).toHaveBeenCalledTimes(1)
    expect(await handlers[IPC.eegStreamStop]!()).toMatchObject({ ok: true, data: { connectionState: 'stopped' } })

    // Service command errors are normalised to Result with code, preserving pause/stop acceptance
    streamService.pause.mockRejectedValueOnce(
      Object.assign(new Error('命令不被允許'), { code: 'COMMAND_REJECTED' })
    )
    const failed = await handlers[IPC.eegStreamPause]!()
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.error.code).toBe('COMMAND_REJECTED')

    // Trusted-sender enforcement happens before invoking the stream service.
    const table = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
    registerIpcHandlers(
      {
        removeHandler: (channel) => table.delete(channel),
        handle: (channel, listener) => table.set(channel, listener as never)
      },
      handlers,
      { isTrustedSender: (event) => (event as { trusted?: boolean }).trusted !== false }
    )
    const before = streamService.start.mock.calls.length
    const untrusted = (await table.get(IPC.eegStreamStart)!({ trusted: false })) as Result<unknown>
    expect(untrusted.ok).toBe(false)
    if (!untrusted.ok) expect(untrusted.error.code).toBe('UNTRUSTED_SENDER')
    expect(streamService.start).toHaveBeenCalledTimes(before)
    const trusted = (await table.get(IPC.eegStreamStart)!({ trusted: true })) as Result<unknown>
    expect(trusted.ok).toBe(true)
    expect(streamService.start).toHaveBeenCalledTimes(before + 1)

    // Payload shapes never carry network addresses, tokens, tickets or headers.
    const serialized = JSON.stringify(await handlers[IPC.eegStreamGetStatus]!())
    for (const forbidden of ['127.0.0.1', 'localhost', 'http://', 'ws://', 'token', 'ticket', 'Authorization', 'Origin', 'token' as string]) {
      if (forbidden === 'token') {
        expect(serialized.toLowerCase()).not.toContain('token')
      } else {
        expect(serialized.toLowerCase()).not.toContain(forbidden.toLowerCase())
      }
    }
    expect(deps.streamService).toBe(streamService)
  })

  it('returns STREAM_UNAVAILABLE for stream channels when no service is wired', async () => {
    const { handlers } = makeDeps()
    for (const channel of [IPC.eegStreamGetStatus, IPC.eegStreamStart, IPC.eegStreamPause, IPC.eegStreamResume, IPC.eegStreamStop]) {
      const res = await handlers[channel]!()
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('STREAM_UNAVAILABLE')
    }
  })

  it('reports EEG status without starting the sidecar and copies clipboard text', async () => {
    const { handlers, deps } = ctx
    const status = await handlers[IPC.eegGetStatus]()
    expect(status.ok).toBe(true)
    if (status.ok) expect((status.data as { state: string }).state).toBe('not-started')
    expect(ctx.eegService.enginePid).toBeNull()
    expect(await handlers[IPC.clipboardWriteText]('hello')).toEqual({ ok: true, data: null })
    expect(deps.clipboardWriteText).toHaveBeenCalledWith('hello')
  })
})

describe('EEG Pattern IPC handlers', () => {
  it('validates requests, delegates to EegService and preserves structured error codes', async () => {
    const ctx = makeDeps()
    const result = {
      searchId: 's1',
      fileId: 'f1',
      status: 'completed',
      results: []
    } as unknown as Awaited<ReturnType<EegService['detectPatterns']>>
    const detectSpy = vi.spyOn(ctx.eegService, 'detectPatterns').mockResolvedValue(result)
    await expectFail(await ctx.handlers[IPC.eegPatternDetect]!({ searchId: '', fileId: 'f1' }))
    await expectFail(await ctx.handlers[IPC.eegPatternDetect]!({ searchId: 's1', fileId: 'f1', topN: 0 }))
    expect(await ctx.handlers[IPC.eegPatternDetect]!({ searchId: 's1', fileId: 'f1', topN: 20 })).toEqual({
      ok: true,
      data: result
    })
    expect(detectSpy).toHaveBeenCalledWith({ searchId: 's1', fileId: 'f1', topN: 20 })
    detectSpy.mockRejectedValueOnce(
      Object.assign(new Error('busy'), { code: 'PATTERN_SEARCH_BUSY' })
    )
    const busy = await ctx.handlers[IPC.eegPatternDetect]!({ searchId: 's2', fileId: 'f1' })
    expect(busy.ok).toBe(false)
    if (!busy.ok) expect(busy.error.code).toBe('PATTERN_SEARCH_BUSY')

    const cancelResult = { searchId: 's1', accepted: true }
    const cancelSpy = vi
      .spyOn(ctx.eegService, 'cancelPatternSearch')
      .mockResolvedValue(cancelResult)
    await expectFail(await ctx.handlers[IPC.eegPatternCancel]!('bad id'))
    expect(await ctx.handlers[IPC.eegPatternCancel]!('s1')).toEqual({
      ok: true,
      data: cancelResult
    })
    expect(cancelSpy).toHaveBeenCalledWith('s1')

    const fingerprintResult = {
      fileId: 'f1',
      path: '/tmp/a.edf',
      dataFingerprint: {
        sha256: 'a'.repeat(64),
        sizeBytes: 123,
        mtimeMs: 456,
        source: 'sha256' as const
      },
      loadGeneration: 2,
      pendingHash: false
    }
    const fingerprintSpy = vi
      .spyOn(ctx.eegService, 'getFileFingerprint')
      .mockResolvedValue(fingerprintResult)
    await expectFail(await ctx.handlers[IPC.eegPatternFingerprint]!(''))
    expect(await ctx.handlers[IPC.eegPatternFingerprint]!('f1')).toEqual({
      ok: true,
      data: fingerprintResult
    })
    expect(fingerprintSpy).toHaveBeenCalledWith('f1')
  })
})

describe('registerIpcHandlers', () => {
  function fakeRegistry() {
    const table = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
    const registry: IpcRegistry = {
      removeHandler: vi.fn((channel: string) => {
        table.delete(channel)
      }),
      handle: vi.fn((channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
        table.set(channel, listener)
      })
    }
    return { registry, table }
  }

  it('registers exactly the allowlisted invoke channels', () => {
    const { registry, table } = fakeRegistry()
    const registered = registerIpcHandlers(registry, {})
    expect(registered).toEqual([...INVOKE_CHANNELS])
    expect([...table.keys()].sort()).toEqual([...INVOKE_CHANNELS].sort())
    expect(table.has('evil:channel')).toBe(false)
  })

  it('wraps throws into Result errors and rejects untrusted senders', async () => {
    const { registry, table } = fakeRegistry()
    registerIpcHandlers(
      registry,
      {
        [IPC.appInfo]: async () => {
          throw new Error('unexpected failure')
        },
        [IPC.settingsGet]: async () => ({ ok: true, data: 'snapshot' }) as Result<unknown>
      },
      { isTrustedSender: (event) => (event as { trusted?: boolean }).trusted !== false }
    )
    const appInfoHandler = table.get(IPC.appInfo)!
    const failed = (await appInfoHandler({})) as Result<unknown>
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.error.code).toBe('INTERNAL_ERROR')
      expect(failed.error.message).toBe('unexpected failure')
    }
    const untrusted = (await table.get(IPC.settingsGet)!({ trusted: false })) as Result<unknown>
    expect(untrusted.ok).toBe(false)
    if (!untrusted.ok) expect(untrusted.error.code).toBe('UNTRUSTED_SENDER')
    expect(await table.get(IPC.settingsGet)!({ trusted: true })).toEqual({ ok: true, data: 'snapshot' })
  })

  it('returns UNKNOWN_CHANNEL when an allowlisted channel has no implementation', async () => {
    const { registry, table } = fakeRegistry()
    registerIpcHandlers(registry, {
      [IPC.settingsGet]: async () => ({ ok: true, data: null })
    })
    const res = (await table.get(IPC.appInfo)!({})) as Result<unknown>
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.code).toBe('UNKNOWN_CHANNEL')
  })
})

describe('EEG Analysis IPC handlers', () => {
  it('separates preview and formal jobs, validates requests and wraps Results', async () => {
    const ctx = makeDeps()
    const recipe = {
      schema_version: 1,
      operator_catalog_version: 'eeg-analysis-foundation-1',
      input: { sha256: 'a'.repeat(64), format: 'EDF' },
      excluded_channels: [],
      steps: [
        {
          id: 'step-1',
          op: 'filter',
          op_version: '1',
          params: { high_pass_hz: 1, low_pass_hz: 40, notch_hz: [] }
        }
      ]
    }
    const fakeService = {
      getRuntimeStatus: vi.fn(async () => ({
        available: true,
        state: 'available',
        pythonPath: '/fake/python',
        resolvedFrom: 'setting',
        versions: { python: '3.11', mne: '1.13.2', numpy: '2.4.6', scipy: '1.17.1', matplotlib: '3.11', platform: 'test', app_version: '1.0' },
        code: null,
        message: null,
        guidance: null
      })),
      preview: vi.fn(async (request: unknown) => ({
        kind: 'preview',
        formal: false,
        is_formal: false,
        preview: true,
        recipe,
        recipe_sha256: 'b'.repeat(64),
        input_sha256: 'a'.repeat(64),
        target_range: { t0: 0, t1: 1 },
        read_range: { t0: 0, t1: 1 },
        padding_before_samples: 1,
        padding_after_samples: 1,
        boundary_limited: false,
        boundary_sides: [],
        channels: [],
        ...(typeof request === 'object' ? {} : {})
      })),
      startJob: vi.fn(async () => ({ jobId: 'job-1', status: 'queued' })),
      cancelJob: vi.fn(async () => ({ accepted: true, job: { jobId: 'job-1', status: 'cancelled' } })),
      listJobs: vi.fn(() => []),
      getJob: vi.fn(() => null),
      retryJob: vi.fn(async () => ({ jobId: 'job-2', status: 'queued' })),
      listRuns: vi.fn(() => []),
      getRun: vi.fn(() => ({ run: { runId: 'run-1', valid: true, loadable: true }, loadable: true, manifest: null, artifacts: [] })),
      loadResult: vi.fn(() => ({ runId: 'run-1', artifactRole: 'derived_fif', path: '/verified/derived.fif' })),
      exportResult: vi.fn(async () => ({ runId: 'run-1', kind: 'fif', path: '/chosen/derived.fif', canceled: false }))
    }
    const handlers = createIpcHandlers({ ...ctx.deps, analysisService: fakeService as never })
    const runtime = await handlers[IPC.eegAnalysisGetRuntimeStatus]()
    expect(runtime.ok).toBe(true)
    expect(fakeService.getRuntimeStatus).toHaveBeenCalledWith(false)
    await expectFail(await handlers[IPC.eegAnalysisGetRuntimeStatus]('yes'))

    // Preview validation happens before service invocation
    await expectFail(await handlers[IPC.eegAnalysisPreview]({ sourcePath: '', recipe, targetRange: { t0: 0, t1: 1 } }))
    expect(fakeService.preview).not.toHaveBeenCalled()
    const preview = await handlers[IPC.eegAnalysisPreview]({
      sourcePath: '/data/a.edf',
      recipe,
      targetRange: { t0: 0, t1: 1 }
    })
    expect(preview.ok).toBe(true)
    expect(fakeService.preview).toHaveBeenCalledTimes(1)

    await expectFail(await handlers[IPC.eegAnalysisStartJob]({ sourcePath: '/data/a.edf', recipe: { ...recipe, extra: true } }))
    expect(fakeService.startJob).not.toHaveBeenCalled()
    const started = await handlers[IPC.eegAnalysisStartJob]({ sourcePath: '/data/a.edf', recipe })
    expect(started.ok).toBe(true)
    expect(fakeService.startJob).toHaveBeenCalledTimes(1)

    await expectFail(await handlers[IPC.eegAnalysisCancelJob](''))
    fakeService.cancelJob.mockResolvedValueOnce({
      accepted: false,
      reason: 'PUBLISHING',
      job: { jobId: 'job-1', status: 'publishing' }
    } as never)
    const lateCancel = await handlers[IPC.eegAnalysisCancelJob]('job-1')
    await expectFail(lateCancel, 'JOB_NOT_CANCELLABLE')

    // loadResult only accepts validated run ids and loads verified artifact path through EEG service
    await expectFail(await handlers[IPC.eegAnalysisLoadResult]('../escape'))
    const loadSpy = vi.spyOn(ctx.deps.eegService, 'load').mockResolvedValue({
      fileId: 'f2',
      path: '/verified/derived.fif',
      name: 'derived.fif',
      format: 'FIF',
      sfreq: 256,
      nChannels: 4,
      durationSec: 2,
      startTime: '2026-01-01T00:00:00Z',
      highpass: 1,
      lowpass: 40,
      channels: [],
      annotations: [],
      nAnnotations: 0
    })
    try {
      const loaded = await handlers[IPC.eegAnalysisLoadResult]('run-1')
      expect(loaded.ok).toBe(true)
      expect(fakeService.loadResult).toHaveBeenCalledWith('run-1')
      expect(loadSpy).toHaveBeenCalledWith('/verified/derived.fif')
    } finally {
      loadSpy.mockRestore()
    }

    await expectFail(await handlers[IPC.eegAnalysisExportResult]('run-1', 'png'))
    const exported = await handlers[IPC.eegAnalysisExportResult]('run-1', 'fif')
    expect(exported.ok).toBe(true)
    expect(fakeService.exportResult).toHaveBeenCalledWith('run-1', 'fif')

    // Structured errors never leak stack or paths
    fakeService.startJob.mockRejectedValueOnce(
      new (class extends Error {
        code = 'VERIFICATION_FAILED'
        constructor() {
          super('failed at /Users/alice/secret.edf token=SECRET')
        }
      })()
    )
    const failed = await handlers[IPC.eegAnalysisStartJob]({ sourcePath: '/data/a.edf', recipe })
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.error.code).toBe('VERIFICATION_FAILED')
      expect(failed.error.message).not.toContain('/Users/alice')
      expect(failed.error.message).not.toContain('SECRET')
      expect(JSON.stringify(failed)).not.toContain('stack')
    }
  })

  it('returns ANALYSIS_UNAVAILABLE when the analysis service is not configured', async () => {
    const ctx = makeDeps()
    const handlers = createIpcHandlers(ctx.deps)
    const result = await handlers[IPC.eegAnalysisGetRuntimeStatus]()
    await expectFail(result, 'ANALYSIS_UNAVAILABLE')
  })

  it('validates and forwards acceptance record queries', async () => {
    const { handlers, deps } = makeDeps()
    const recordsOverview = {
      workspaceRoot: '/tmp/mia',
      workspaceFound: true,
      records: [],
      generatedAt: '2026-12-20T00:00:00.000Z'
    }
    const detail: OpenSpecAcceptanceRecordDetail = {
      change: 'add-alpha',
      workspacePath: 'openspec/changes/add-alpha',
      title: 'add-alpha',
      summary: '',
      archivedPath: null,
      archivedAt: null,
      updatedAt: '2026-12-20T00:00:00.000Z',
      acceptanceTask: null,
      items: [],
      documents: [],
      acceptedItems: 0,
      totalItems: 0,
      allItemsAccepted: false,
      acceptedCount: 0,
      totalDocuments: 0,
      allDocumentsAccepted: false,
      manualAcceptancePassed: false,
      completedTasks: 0,
      totalTasks: 0,
      validateValid: true,
      validationMessage: '',
      archiveReady: false,
      archiveBlocked: false,
      archiveBlockers: [],
      history: []
    }
    const recordsSpy = vi
      .spyOn(deps.openspecService, 'acceptanceRecords')
      .mockResolvedValue(recordsOverview)
    const readSpy = vi
      .spyOn(deps.openspecService, 'readAcceptanceRecord')
      .mockResolvedValue(detail)

    expect(await handlers[IPC.openspecAcceptanceRecords]()).toEqual({
      ok: true,
      data: recordsOverview
    })
    expect(recordsSpy).toHaveBeenCalledTimes(1)

    await expectFail(await handlers[IPC.openspecReadAcceptanceRecord](null))
    await expectFail(await handlers[IPC.openspecReadAcceptanceRecord]('add-alpha'))
    await expectFail(await handlers[IPC.openspecReadAcceptanceRecord]({ change: '   ' }))
    await expectFail(await handlers[IPC.openspecReadAcceptanceRecord]({ change: 'x'.repeat(257) }))
    expect(readSpy).not.toHaveBeenCalled()

    expect(await handlers[IPC.openspecReadAcceptanceRecord]({ change: ' add-alpha ' })).toEqual({
      ok: true,
      data: detail
    })
    expect(readSpy).toHaveBeenCalledWith({ change: 'add-alpha' })
  })

  it('validates and forwards review inbox queries and decisions', async () => {
    const { handlers, deps } = makeDeps()
    const overview = {
      workspaceRoot: '/tmp/mia',
      workspaceFound: true,
      items: [],
      counts: { pendingReview: 0, pendingAcceptance: 0, totalPending: 0 },
      generatedAt: '2026-12-23T00:00:00.000Z'
    }
    const report = {
      id: 'a1-confound-check',
      path: 'docs/a1-report.md',
      title: 'A1 Report',
      content: '# A1 Report',
      hash: 'a'.repeat(64)
    }
    const overviewSpy = vi
      .spyOn(deps.openspecService, 'reviewOverview')
      .mockResolvedValue(overview)
    const readSpy = vi
      .spyOn(deps.openspecService, 'readReviewReport')
      .mockResolvedValue(report)
    const setSpy = vi
      .spyOn(deps.openspecService, 'setReviewDecision')
      .mockResolvedValue({ overview })

    expect(await handlers[IPC.openspecReviewOverview]()).toEqual({ ok: true, data: overview })
    expect(overviewSpy).toHaveBeenCalledTimes(1)

    await expectFail(await handlers[IPC.openspecReadReviewReport](null))
    await expectFail(await handlers[IPC.openspecReadReviewReport]({ id: '   ' }))
    await expectFail(await handlers[IPC.openspecReadReviewReport]({ id: 'x'.repeat(97) }))
    expect(readSpy).not.toHaveBeenCalled()
    expect(await handlers[IPC.openspecReadReviewReport]({ id: ' a1-confound-check ' })).toEqual({
      ok: true,
      data: report
    })
    expect(readSpy).toHaveBeenCalledWith({ id: 'a1-confound-check' })

    await expectFail(await handlers[IPC.openspecSetReviewDecision](null))
    await expectFail(
      await handlers[IPC.openspecSetReviewDecision]({
        id: 'a1-confound-check',
        contentHash: 'a'.repeat(64),
        decision: 'maybe',
        note: ''
      })
    )
    await expectFail(
      await handlers[IPC.openspecSetReviewDecision]({
        id: 'a1-confound-check',
        contentHash: 'a'.repeat(64),
        decision: 'approved',
        note: 'x'.repeat(2001)
      })
    )
    await expectFail(
      await handlers[IPC.openspecSetReviewDecision]({
        id: 'a1-confound-check',
        contentHash: '   ',
        decision: 'approved',
        note: ''
      })
    )
    expect(setSpy).not.toHaveBeenCalled()
    expect(
      await handlers[IPC.openspecSetReviewDecision]({
        id: ' a1-confound-check ',
        contentHash: 'a'.repeat(64),
        decision: 'deferred',
        note: '待更多資料'
      })
    ).toEqual({ ok: true, data: { overview } })
    expect(setSpy).toHaveBeenCalledWith({
      id: 'a1-confound-check',
      contentHash: 'a'.repeat(64),
      decision: 'deferred',
      note: '待更多資料'
    })
  })

  it('validates and delegates Docker container requests', async () => {
    const ctx = makeDeps()
    const { handlers } = ctx
    await expectFail(await handlers[IPC.dockerOverview](), 'DOCKER_UNAVAILABLE')

    const demo: DockerEegDemoService = {
      containerId: 'a'.repeat(64),
      containerName: 'mia-eeg-demo',
      state: 'running',
      url: 'http://127.0.0.1:8000',
      composeAvailable: true,
      composePath: '/workspace/eeg_demo/docker-compose.yml',
      imagePresent: true
    }
    const overview = {
      available: true,
      serverVersion: '29.10.1',
      error: null,
      containers: [],
      eegDemo: demo
    } satisfies DockerOverview
    const detail = {
      id: 'a'.repeat(64),
      name: 'mia-eeg-demo'
    } as DockerContainerDetail
    const fake = {
      getOverview: vi.fn(async () => overview),
      inspectContainer: vi.fn(async (containerId: string) => ({ ...detail, id: containerId })),
      getLogs: vi.fn(async (request: { containerId: string; tail: number }) => ({
        containerId: request.containerId,
        tail: request.tail,
        text: 'ok',
        truncated: false
      })),
      performAction: vi.fn(async () => overview),
      startEegDemo: vi.fn(async () => overview),
      stopEegDemo: vi.fn(async () => overview),
      rebuildEegDemo: vi.fn(async () => overview),
      openUrl: vi.fn(async () => null)
    }
    const dockerHandlers = createIpcHandlers({
      ...ctx.deps,
      dockerService: fake as unknown as DockerService
    })

    expect(await dockerHandlers[IPC.dockerOverview]()).toEqual({ ok: true, data: overview })

    await expectFail(await dockerHandlers[IPC.dockerInspect](''))
    await expectFail(await dockerHandlers[IPC.dockerInspect]('bad/id'))
    await expectFail(await dockerHandlers[IPC.dockerInspect](42))
    expect(fake.inspectContainer).not.toHaveBeenCalled()
    expect(await dockerHandlers[IPC.dockerInspect](' mia-eeg-demo ')).toEqual({
      ok: true,
      data: { ...detail, id: 'mia-eeg-demo' }
    })
    expect(fake.inspectContainer).toHaveBeenCalledWith('mia-eeg-demo')

    await expectFail(await dockerHandlers[IPC.dockerLogs](null))
    await expectFail(await dockerHandlers[IPC.dockerLogs]({ containerId: 'demo', tail: 0 }))
    await expectFail(await dockerHandlers[IPC.dockerLogs]({ containerId: 'demo', tail: 1001 }))
    expect(fake.getLogs).not.toHaveBeenCalled()
    expect(await dockerHandlers[IPC.dockerLogs]({ containerId: 'demo' })).toEqual({
      ok: true,
      data: { containerId: 'demo', tail: 200, text: 'ok', truncated: false }
    })
    expect(fake.getLogs).toHaveBeenLastCalledWith({ containerId: 'demo', tail: 200 })

    await expectFail(await dockerHandlers[IPC.dockerAction](null))
    await expectFail(await dockerHandlers[IPC.dockerAction]({ containerId: 'demo', action: 'delete' }))
    expect(fake.performAction).not.toHaveBeenCalled()
    expect(await dockerHandlers[IPC.dockerAction]({ containerId: 'demo', action: 'restart' })).toEqual({
      ok: true,
      data: overview
    })
    expect(fake.performAction).toHaveBeenCalledWith({ containerId: 'demo', action: 'restart' })

    await expectFail(await dockerHandlers[IPC.dockerEegDemo](null))
    await expectFail(await dockerHandlers[IPC.dockerEegDemo]({ action: 'restart' }))
    expect(await dockerHandlers[IPC.dockerEegDemo]({ action: 'start' })).toEqual({
      ok: true,
      data: overview
    })
    expect(fake.startEegDemo).toHaveBeenCalledTimes(1)
    expect(await dockerHandlers[IPC.dockerEegDemo]({ action: 'stop' })).toEqual({
      ok: true,
      data: overview
    })
    expect(fake.stopEegDemo).toHaveBeenCalledTimes(1)
    expect(await dockerHandlers[IPC.dockerEegDemo]({ action: 'rebuild' })).toEqual({
      ok: true,
      data: overview
    })
    expect(fake.rebuildEegDemo).toHaveBeenCalledTimes(1)

    await expectFail(await dockerHandlers[IPC.dockerOpenUrl](42))
    await expectFail(await dockerHandlers[IPC.dockerOpenUrl]('http://example.com'))
    await expectFail(await dockerHandlers[IPC.dockerOpenUrl]('file:///etc/passwd'))
    await expectFail(await dockerHandlers[IPC.dockerOpenUrl]('http://user:pass@localhost:8000'))
    expect(fake.openUrl).not.toHaveBeenCalled()
    expect(await dockerHandlers[IPC.dockerOpenUrl](' http://127.0.0.1:8000/health ')).toEqual({
      ok: true,
      data: null
    })
    expect(fake.openUrl).toHaveBeenCalledWith('http://127.0.0.1:8000/health')
  })

  it('validates and forwards accept-all acceptance requests', async () => {
    const { handlers, deps } = makeDeps()
    const overview = {
      workspaceRoot: '/tmp/mia',
      workspaceFound: true,
      changes: [],
      generatedAt: '2026-12-23T00:00:00.000Z',
      cliAvailable: true,
      cliMessage: null
    }
    const result = {
      overview,
      change: 'add-alpha',
      acceptedIndices: [0, 1],
      acceptedItems: 2,
      totalItems: 2,
      allItemsAccepted: true,
      manualAcceptancePassed: true,
      archiveReady: true
    }
    const spy = vi
      .spyOn(deps.openspecService, 'acceptAllAcceptanceItems')
      .mockResolvedValue(result)

    await expectFail(await handlers[IPC.openspecAcceptAllAcceptanceItems](null))
    await expectFail(await handlers[IPC.openspecAcceptAllAcceptanceItems]({ change: '   ' }))
    await expectFail(
      await handlers[IPC.openspecAcceptAllAcceptanceItems]({ change: 'x'.repeat(257) })
    )
    expect(spy).not.toHaveBeenCalled()
    expect(
      await handlers[IPC.openspecAcceptAllAcceptanceItems]({ change: ' add-alpha ' })
    ).toEqual({ ok: true, data: result })
    expect(spy).toHaveBeenCalledWith({ change: 'add-alpha' })
  })
})

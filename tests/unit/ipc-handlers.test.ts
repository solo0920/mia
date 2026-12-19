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
import { PacsProfileStore, type SecretCipher } from '../../src/main/pacs/profiles'
import { PacsService } from '../../src/main/pacs/service'
import { SettingsStore } from '../../src/main/store/settings-store'
import { makeTestUpdateService } from '../helpers/fake-update-service'
import { INVOKE_CHANNELS, IPC } from '../../src/shared/channels'
import { fieldErrorsFromError } from '../../src/shared/errors'
import type { AppInfo, Result } from '../../src/shared/types'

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
    dicomService,
    pacsService,
    eegService,
    backendService,
    updateService,
    getDevTools: () => devtools as unknown as IpcHandlerDeps['getDevTools'] extends () => infer R ? R : never,
    getAppInfo: () => appInfo,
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

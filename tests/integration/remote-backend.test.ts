import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BackendConfigStore } from '../../src/main/backend/config-store'
import { BackendService, BackendServiceError } from '../../src/main/backend/service'
import { createIpcHandlers } from '../../src/main/ipc-handlers'
import { httpRequest } from '../../src/main/pacs/http'
import type { SecretCipher } from '../../src/main/pacs/profiles'
import { SettingsStore } from '../../src/main/store/settings-store'
import { IPC } from '../../src/shared/channels'
import type { BackendConnectionStatus, BackendEegAnalysisResult, SettingsSnapshot } from '../../src/shared/types'
import type { DicomService } from '../../src/main/dicom/service'
import type { PacsService } from '../../src/main/pacs/service'
import { makeTestUpdateService } from '../helpers/fake-update-service'

const ROOT = join(__dirname, '..', '..')
const PYTHON = join(ROOT, '.venv', 'bin', 'python')
const EDF = join(ROOT, 'tests', 'fixtures', 'eeg', 'fixture.edf')
const VHDR = join(ROOT, 'tests', 'fixtures', 'eeg', 'fixture_brainvision.vhdr')
const TOKEN = 'integration-secret-token'

const cipher: SecretCipher = {
  isAvailable: () => true,
  isWeak: () => false,
  encrypt: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
  decrypt: (buf) => buf.toString('utf8').replace(/^enc:/, '')
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function waitForHealth(port: number, timeoutMs = 60000): Promise<void> {
  const started = Date.now()
  let lastError = ''
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await httpRequest({
        url: `http://127.0.0.1:${port}/health`,
        method: 'GET',
        timeoutMs: 2000,
        maxBytes: 64 * 1024
      })
      if (res.status === 200) return
      lastError = `HTTP ${res.status}`
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`後端未在時限內就緒：${lastError}`)
}

let port = 0
let child: ChildProcess | null = null
let stderrLog = ''
let dir = ''
let store: BackendConfigStore
let service: BackendService

function makeService(timeoutMs?: number): BackendService {
  return new BackendService({
    store,
    ...(timeoutMs !== undefined ? { healthTimeoutMs: timeoutMs, analyzeTimeoutMs: timeoutMs } : {})
  })
}

beforeAll(async () => {
  port = await freePort()
  dir = mkdtempSync(join(tmpdir(), 'mia-remote-backend-'))
  store = new BackendConfigStore(join(dir, 'mia-backend.json'), cipher)
  store.load()
  service = new BackendService({ store })
  child = spawn(
    PYTHON,
    ['-m', 'uvicorn', 'backend.server.app:app', '--host', '127.0.0.1', '--port', String(port), '--log-level', 'warning'],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        MIA_BACKEND_API_TOKEN: TOKEN,
        MIA_BACKEND_DEVICE: 'auto',
        PYTHONUNBUFFERED: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrLog += chunk.toString()
  })
  await waitForHealth(port)
}, 90000)

afterAll(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise<void>((resolve) => child?.once('exit', () => resolve()))
    child.kill('SIGTERM')
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))])
    if (child.exitCode === null) child.kill('SIGKILL')
  }
}, 30000)

describe('BackendService against the real FastAPI/PyTorch backend', () => {
  it('reports readable errors when no backend URL is configured', async () => {
    const emptyStore = new BackendConfigStore(join(dir, 'empty.json'), cipher)
    emptyStore.load()
    const empty = new BackendService({ store: emptyStore })
    const status = await empty.testConnection()
    expect(status.state).toBe('error')
    expect(status.message).toMatch(/尚未設定遠端後端 URL/)
    await expect(empty.analyzeEeg(EDF)).rejects.toMatchObject({ code: 'BACKEND_NOT_CONFIGURED' })
  })

  it('tests the connection and analyzes EDF/DICOM-safe EEG files with token auth', async () => {
    store.save({ url: `http://127.0.0.1:${port}/`, token: TOKEN })
    expect(service.getConfig()).toEqual({ url: `http://127.0.0.1:${port}`, hasToken: true })

    const status = await service.testConnection()
    expect(status.state).toBe('success')
    expect(status.latencyMs).toBeGreaterThanOrEqual(0)
    expect(status.info).toMatchObject({
      service: 'mia-backend',
      version: '0.1.0',
      deviceName: expect.any(String),
      torchVersion: expect.stringMatching(/\d+\.\d+/),
      mneVersion: expect.stringMatching(/\d+\.\d+/),
      pythonVersion: expect.stringMatching(/\d+\.\d+/)
    })
    expect(typeof status.info?.cudaAvailable).toBe('boolean')
    expect(JSON.stringify(status)).not.toContain(TOKEN)

    const result = await service.analyzeEeg(EDF)
    expect(result.file.name).toBe('fixture.edf')
    expect(result.file.format).toBe('EDF')
    expect(result.file.nChannels).toBe(4)
    expect(result.channels.map((c) => c.name)).toEqual(['Fz', 'Cz', 'Pz', 'Oz'])
    const pz = result.channels.find((c) => c.name === 'Pz')!
    expect(pz.dominantFrequencyHz).toBeGreaterThan(9)
    expect(pz.dominantFrequencyHz).toBeLessThan(11)
    expect(pz.relativeBands.alpha).toBeGreaterThan(0.5)
    expect(pz.bands.alpha).toBeGreaterThan(0)
    expect(result.engine.name).toBe('torch-welch-bandpower')
    expect(result.engine.version).toBe('0.1.0')
    expect(result.engine.device === 'cpu' || result.engine.device === 'cuda:0').toBe(true)
    expect(result.engine.torchVersion).toMatch(/\d+\.\d+/)
    expect(result.engine.mneVersion).toMatch(/\d+\.\d+/)
    expect(result.elapsedMs).toBeGreaterThan(0)
    expect(JSON.stringify(result)).not.toContain(TOKEN)

    // BrainVision uploads its sibling .eeg/.vmrk companion files automatically.
    const bv = await service.analyzeEeg(VHDR)
    expect(bv.file.format).toBe('BrainVision')
    expect(bv.channels.map((c) => c.name)).toEqual(['Fz', 'Cz', 'Pz', 'Oz'])
  })

  it('maps 401 errors without leaking the token and still allows public health checks', async () => {
    store.save({ url: `http://127.0.0.1:${port}`, clearToken: true })
    const health = await service.testConnection()
    expect(health.state).toBe('success')

    const missing = await service.analyzeEeg(EDF).catch((err: unknown) => err)
    expect(missing).toBeInstanceOf(BackendServiceError)
    expect((missing as BackendServiceError).code).toBe('BACKEND_UNAUTHORIZED')
    expect((missing as BackendServiceError).message).toContain('401')
    expect((missing as BackendServiceError).message).not.toContain(TOKEN)

    store.save({ url: `http://127.0.0.1:${port}`, token: 'wrong-token-value' })
    const wrong = await service.analyzeEeg(EDF).catch((err: unknown) => err)
    expect(wrong).toBeInstanceOf(BackendServiceError)
    expect((wrong as BackendServiceError).code).toBe('BACKEND_UNAUTHORIZED')
    expect((wrong as BackendServiceError).message).not.toContain('wrong-token-value')

    // Restore the correct token for the IPC checks below.
    store.save({ url: `http://127.0.0.1:${port}`, token: TOKEN })
  })

  it('reports missing files and unreachable hosts as readable errors', async () => {
    const missing = await service.analyzeEeg(join(dir, 'nope.edf')).catch((err: unknown) => err)
    expect(missing).toBeInstanceOf(BackendServiceError)
    expect((missing as BackendServiceError).code).toBe('FILE_NOT_FOUND')

    const closedPort = await freePort()
    const offlineStore = new BackendConfigStore(join(dir, 'offline.json'), cipher)
    offlineStore.load()
    offlineStore.save({ url: `http://127.0.0.1:${closedPort}` })
    const offline = new BackendService({ store: offlineStore, healthTimeoutMs: 800 })
    const status = await offline.testConnection()
    expect(status.state).toBe('error')
    expect((status.message ?? '').length).toBeGreaterThan(0)
  })

  it('works through the allowlisted IPC handlers with a snapshot that hides the token', async () => {
    const settings = new SettingsStore(join(dir, 'mia-settings.json'))
    settings.load()
    const handlers = createIpcHandlers({
      settings,
      googleAuthService: {} as never,
      dicomService: {} as DicomService,
      pacsService: {} as PacsService,
      eegService: {} as never,
      backendService: service,
      libraryService: {} as never,
    sourceRegistryService: {} as never,
    downloadManagerService: {} as never,
    dataCatalogService: {} as never,
      updateService: makeTestUpdateService(dir),
      getDevTools: () => null,
      getAppInfo: () => ({
        name: 'MIA Workstation',
        version: '0.1.0',
        electron: '45.8.2',
        chrome: '140.0.0.0',
        node: '22.0.0',
        platform: 'linux',
        arch: 'x64',
        userDataPath: dir,
        isPackaged: false
      }),
      getLocations: () => ({
        workspaceRoot: dir,
        dataRoot: join(dir, 'data'),
        datasetsRoot: join(dir, 'datasets'),
        eegSamplePath: join(dir, 'sample.edf'),
        eegSampleExists: false,
        orthancWebUrl: 'http://127.0.0.1:8042/dicom-web/',
        orthancDimseHost: '127.0.0.1',
        orthancDimsePort: 4242,
        orthancAeTitle: 'MIA_DEMO'
      }),
      revealDataRoot: async () => ({ ok: true, data: null }),
      listProjectDocs: () => [],
      openProjectDoc: async () => ({ ok: true, data: null }),
      openspecService: {} as never,
      pickDicomFiles: async () => null,
      pickDicomFolder: async () => null,
      pickEegFile: async () => null,
      clipboardWriteText: () => {}
    })

    const saved = await handlers[IPC.backendSaveConfig]({ url: `http://127.0.0.1:${port}`, token: TOKEN })
    expect(saved.ok).toBe(true)
    if (saved.ok) {
      const snap = saved.data as SettingsSnapshot
      expect(snap.backend).toEqual({ url: `http://127.0.0.1:${port}`, hasToken: true })
      expect(JSON.stringify(snap)).not.toContain(TOKEN)
    }

    const tested = await handlers[IPC.backendTestConnection]()
    expect(tested.ok).toBe(true)
    if (tested.ok) {
      const status = tested.data as BackendConnectionStatus
      expect(status.state).toBe('success')
      expect(status.info?.service).toBe('mia-backend')
    }

    const analyzed = await handlers[IPC.backendAnalyzeEeg](EDF)
    expect(analyzed.ok).toBe(true)
    if (analyzed.ok) {
      const result = analyzed.data as BackendEegAnalysisResult
      expect(result.channels.map((c) => c.name)).toEqual(['Fz', 'Cz', 'Pz', 'Oz'])
      expect(result.engine.name).toBe('torch-welch-bandpower')
    }

    // A wrong token surfaces as a Result error with a stable code.
    await handlers[IPC.backendSaveConfig]({ url: `http://127.0.0.1:${port}`, token: 'bad-token' })
    const unauthorized = await handlers[IPC.backendAnalyzeEeg](EDF)
    expect(unauthorized.ok).toBe(false)
    if (!unauthorized.ok) {
      expect(unauthorized.error.code).toBe('BACKEND_UNAUTHORIZED')
      expect(unauthorized.error.message).not.toContain('bad-token')
    }
  })
})

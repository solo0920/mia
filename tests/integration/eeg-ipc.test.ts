import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackendConfigStore } from '../../src/main/backend/config-store'
import { BackendService } from '../../src/main/backend/service'
import type { DicomService } from '../../src/main/dicom/service'
import { EegService } from '../../src/main/eeg/service'
import { createIpcHandlers } from '../../src/main/ipc-handlers'
import type { PacsService } from '../../src/main/pacs/service'
import { SettingsStore } from '../../src/main/store/settings-store'
import { makeTestUpdateService } from '../helpers/fake-update-service'
import { IPC } from '../../src/shared/channels'
import type {
  EegFileFingerprintResult,
  EegMetadata,
  EegPatternSearchResult,
  EegPsdResult,
  EegSignalResult,
  EngineStatus,
  Result
} from '../../src/shared/types'

const ROOT = join(__dirname, '..', '..')
const FIXTURES = join(ROOT, 'tests', 'fixtures', 'eeg')
const EDF = join(FIXTURES, 'fixture.edf')
const BDF = join(FIXTURES, 'fixture.bdf')
const BRAINVISION = join(FIXTURES, 'fixture_brainvision.vhdr')
const FIF = join(FIXTURES, 'fixture.fif')
const BROKEN = join(FIXTURES, 'broken.edf')

const services: EegService[] = []

afterEach(async () => {
  while (services.length > 0) await services.pop()?.dispose()
})

function makeHandlers() {
  const dir = mkdtempSync(join(tmpdir(), 'mia-eeg-ipc-'))
  const settings = new SettingsStore(join(dir, 'mia-settings.json'))
  settings.load()
  const eegService = new EegService({
    getConfiguredPythonPath: () => settings.getSettings().pythonPath,
    projectRoot: ROOT,
    scriptPath: join(ROOT, 'backend', 'eeg_service.py'),
    env: process.env
  })
  services.push(eegService)
  const backendConfig = new BackendConfigStore(join(dir, 'mia-backend.json'), {
    isAvailable: () => false,
    encrypt: (plain) => Buffer.from(plain, 'utf8'),
    decrypt: (buf) => buf.toString('utf8')
  })
  backendConfig.load()
  const handlers = createIpcHandlers({
    settings,
    googleAuthService: {} as never,
    dicomService: {} as DicomService,
    pacsService: {} as PacsService,
    eegService,
    backendService: new BackendService({ store: backendConfig }),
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
      platform: process.platform,
      arch: process.arch,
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
    clipboardWriteText: vi.fn()
  })
  return { handlers }
}

function unwrap<T>(result: Result<unknown>): T {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.error.message)
  return result.data as T
}

describe('EEG IPC handlers with the real Python/MNE sidecar', () => {
  it('loads EDF/BDF/BrainVision/FIF, serves signal + PSD and reports corrupt files', async () => {
    const { handlers } = makeHandlers()

    // Status does not launch the sidecar.
    const initial = unwrap<EngineStatus>(await handlers[IPC.eegGetStatus]!())
    expect(initial.state).toBe('not-started')

    // EDF load via IPC starts the engine and returns normalized metadata.
    const edf = unwrap<EegMetadata>(await handlers[IPC.eegLoad]!(EDF))
    expect(edf.format).toBe('EDF')
    expect(edf.sfreq).toBe(256)
    expect(edf.channels.map((c) => c.name)).toEqual(['Fz', 'Cz', 'Pz', 'Oz'])
    expect(edf.annotations.map((a) => a.description)).toEqual(['blink', 'stim', 'marker'])
    expect(edf.durationSec).toBeCloseTo(10, 1)

    const status = unwrap<EngineStatus>(await handlers[IPC.eegGetStatus]!())
    expect(status.state).toBe('ready')
    expect(status.mneVersion).toMatch(/^\d+\.\d+/)
    expect(status.pythonVersion).toMatch(/^\d+\.\d+/)

    // Signal envelope: at most 2 points (min/max) per pixel column.
    const signal = unwrap<EegSignalResult>(
      await handlers[IPC.eegSignal]!({
        fileId: edf.fileId,
        channels: ['Fz', 'Pz'],
        t0: 0,
        t1: 2.5,
        widthPx: 180
      })
    )
    expect(signal.fileId).toBe(edf.fileId)
    expect(signal.columns).toBe(180)
    expect(signal.sfreq).toBe(256)
    expect(signal.channels.map((c) => c.channel)).toEqual(['Fz', 'Pz'])
    for (const channel of signal.channels) {
      expect(channel.minMax).toHaveLength(180 * 2)
      expect(channel.minMax.every((v) => Number.isFinite(v))).toBe(true)
    }
    expect(signal.channels[1]!.minMax).not.toEqual(signal.channels[0]!.minMax)

    // PSD vs Nyquist (128 Hz for 256 Hz sampling) with a peak at 10 Hz for Pz.
    const psd = unwrap<EegPsdResult>(await handlers[IPC.eegPsd]!(edf.fileId, 'Pz'))
    expect(psd.freqs.length).toBe(psd.psdDb.length)
    expect(Math.max(...psd.freqs)).toBeCloseTo(128, 0)
    expect(psd.freqs[0]).toBe(0)
    expect(psd.peakFrequency).toBeGreaterThan(8)
    expect(psd.peakFrequency).toBeLessThan(12)
    expect(psd.psdDb.every((v) => Number.isFinite(v))).toBe(true)

    // Remaining supported formats load through the same IPC pipeline.
    const bdf = unwrap<EegMetadata>(await handlers[IPC.eegLoad]!(BDF))
    const brainvision = unwrap<EegMetadata>(await handlers[IPC.eegLoad]!(BRAINVISION))
    const fif = unwrap<EegMetadata>(await handlers[IPC.eegLoad]!(FIF))
    expect([bdf.format, brainvision.format, fif.format]).toEqual(['BDF', 'BrainVision', 'FIF'])
    expect(bdf.annotations).toEqual([])
    expect(fif.nAnnotations).toBe(3)

    // Corrupt file yields a readable error code without affecting loaded files.
    const broken = await handlers[IPC.eegLoad]!(BROKEN)
    expect(broken.ok).toBe(false)
    if (!broken.ok) {
      expect(broken.error.code).toBe('LOAD_FAILED')
      expect(broken.error.message.length).toBeGreaterThan(0)
    }
    const stillWorks = unwrap<EegSignalResult>(
      await handlers[IPC.eegSignal]!({
        fileId: edf.fileId,
        channels: ['Fz'],
        t0: 0,
        t1: 1,
        widthPx: 100
      })
    )
    expect(stillWorks.channels).toHaveLength(1)

    // Invalid IPC arguments are rejected with validation errors, not crashes.
    const invalid = await handlers[IPC.eegSignal]!({ fileId: edf.fileId, channels: 'Fz', t0: 0, t1: 1, widthPx: 10 })
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.error.code).toBe('VALIDATION_ERROR')

    // Unload removes the cached file; subsequent requests fail cleanly.
    expect(await handlers[IPC.eegUnload]!(edf.fileId)).toEqual({ ok: true, data: null })
    const afterUnload = await handlers[IPC.eegPsd]!(edf.fileId, 'Pz')
    expect(afterUnload.ok).toBe(false)
  })

  it('runs eegTest as a one-shot probe without touching the main engine', async () => {
    const { handlers } = makeHandlers()
    const tested = unwrap<EngineStatus>(await handlers[IPC.eegTest]!(null))
    expect(tested.state).toBe('ready')
    expect(tested.mneVersion).toMatch(/^\d+\.\d+/)

    // Main engine remains not started after a test probe.
    const status = unwrap<EngineStatus>(await handlers[IPC.eegGetStatus]!())
    expect(status.state).toBe('not-started')
  })

  it('exposes fingerprint and pattern search handlers through IPC validation', async () => {
    const { handlers } = makeHandlers()
    const edf = unwrap<EegMetadata>(await handlers[IPC.eegLoad]!(EDF))
    const fingerprint = unwrap<EegFileFingerprintResult>(
      await handlers[IPC.eegPatternFingerprint]!(edf.fileId)
    )
    expect(fingerprint.fileId).toBe(edf.fileId)
    expect(fingerprint.dataFingerprint.sizeBytes).toBeGreaterThan(0)
    const invalid = await handlers[IPC.eegPatternFingerprint]!('')
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.error.code).toBe('VALIDATION_ERROR')

    const result = unwrap<EegPatternSearchResult>(
      await handlers[IPC.eegPatternDetect]!({
        searchId: 'ipc-pattern-1',
        fileId: edf.fileId,
        topN: 10
      })
    )
    expect(result.searchId).toBe('ipc-pattern-1')
    expect(result.status).toBe('completed')
    expect(result.results).toHaveLength(6)
    expect(result.dataFingerprint).toBeTruthy()
    const badRequest = await handlers[IPC.eegPatternDetect]!({
      searchId: 'bad id',
      fileId: edf.fileId
    })
    expect(badRequest.ok).toBe(false)
    if (!badRequest.ok) expect(badRequest.error.code).toBe('VALIDATION_ERROR')
    const cancel = unwrap<{ searchId: string; accepted: boolean }>(
      await handlers[IPC.eegPatternCancel]!('ipc-pattern-1')
    )
    expect(cancel.searchId).toBe('ipc-pattern-1')
    expect(cancel.accepted).toBe(false)
  })
})

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EegService, EegServiceError, resolveEegPaths } from '../../src/main/eeg/service'
import type { EegPatternEvent, EngineStatus } from '../../src/shared/types'

const ROOT = resolve(__dirname, '../..')
const FIXTURES = resolve(__dirname, '../fixtures/eeg')
const SCRIPT = resolve(ROOT, 'backend/eeg_service.py')
const VENV_PYTHON = resolve(ROOT, '.venv/bin/python')
const EDF = join(FIXTURES, 'fixture.edf')
const BDF = join(FIXTURES, 'fixture.bdf')
const BRAINVISION = join(FIXTURES, 'fixture_brainvision.vhdr')
const FIF = join(FIXTURES, 'fixture.fif')
const EPoched_SET = join(FIXTURES, 'fixture_epoched.set')
const BROKEN = join(FIXTURES, 'broken.edf')

const active: EegService[] = []

afterEach(async () => {
  while (active.length > 0) {
    const service = active.pop()
    await service?.dispose()
  }
})

function makeService(options: {
  pythonPath?: string | null
  projectRoot?: string
  venvRoots?: string[]
  getPythonPath?: () => string | null
  env?: NodeJS.ProcessEnv
  restartDelaysMs?: number[]
  patternSearchTimeoutMs?: number
} = {}): EegService {
  const projectRoot = options.projectRoot ?? ROOT
  const service = new EegService({
    getConfiguredPythonPath:
      options.getPythonPath ?? (() => (options.pythonPath === undefined ? null : options.pythonPath ?? null)),
    projectRoot,
    ...(options.venvRoots ? { venvRoots: options.venvRoots } : {}),
    scriptPath: SCRIPT,
    env: options.env ?? { PATH: process.env.PATH ?? '' },
    ...(options.patternSearchTimeoutMs !== undefined
      ? { patternSearchTimeoutMs: options.patternSearchTimeoutMs }
      : {}),
    ...(options.restartDelaysMs
      ? { engineOptions: { restartDelaysMs: options.restartDelaysMs, handshakeTimeoutMs: 20000 } }
      : {})
  })
  active.push(service)
  return service
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await sleep(40)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('resolveEegPaths', () => {
  it('uses the app path in dev and resources path when packaged', () => {
    const dev = resolveEegPaths({
      isPackaged: false,
      appPath: '/proj/mia',
      resourcesPath: '/app/resources',
      env: {}
    })
    expect(dev.projectRoot).toBe('/proj/mia')
    expect(dev.scriptPath).toBe('/proj/mia/backend/eeg_service.py')

    const packaged = resolveEegPaths({
      isPackaged: true,
      appPath: '/app/src',
      resourcesPath: '/app/resources',
      env: {}
    })
    expect(packaged.projectRoot).toBe('/app/resources')
    expect(packaged.scriptPath).toBe('/app/resources/backend/eeg_service.py')
    expect(packaged.venvRoots).toEqual([])

    const packagedWithWorkspace = resolveEegPaths({
      isPackaged: true,
      appPath: '/app/src',
      resourcesPath: '/app/resources',
      env: {},
      workspaceRoot: '/Users/demo/projects/mia'
    })
    expect(packagedWithWorkspace.projectRoot).toBe('/app/resources')
    expect(packagedWithWorkspace.venvRoots).toEqual(['/Users/demo/projects/mia'])
  })

  it('honours MIA_EEG_SCRIPT overrides', () => {
    const paths = resolveEegPaths({
      isPackaged: false,
      appPath: '/proj/mia',
      resourcesPath: '/app/resources',
      env: { MIA_EEG_SCRIPT: '/custom/sidecar.py' }
    })
    expect(paths.scriptPath).toBe('/custom/sidecar.py')
  })
})

describe('EegService engine lifecycle', () => {
  it('starts lazily, reports not-started, then becomes ready with versions', async () => {
    const service = makeService()
    const initial = service.getStatus()
    expect(initial.state).toBe('not-started')
    expect(initial.pythonPath).toBe(VENV_PYTHON)
    expect(initial.resolvedFrom).toBe('.venv')
    expect(service.enginePid).toBeNull()

    const events: EngineStatus[] = []
    service.onStatusChanged((s) => events.push(s))

    const meta = await service.load(EDF)
    expect(meta.format).toBe('EDF')
    expect(meta.sfreq).toBe(256)
    expect(meta.nChannels).toBe(4)
    expect(meta.durationSec).toBe(10)
    expect(meta.channels.map((c) => c.name)).toEqual(['Fz', 'Cz', 'Pz', 'Oz'])
    expect(meta.channels[0]).toMatchObject({ type: 'eeg', unit: 'µV' })
    expect(meta.annotations).toEqual([
      { onset: 1, duration: 0.2, description: 'blink' },
      { onset: 5.5, duration: 0.5, description: 'stim' },
      { onset: 9, duration: 0, description: 'marker' }
    ])
    expect(meta.startTime).toContain('2026-01-15')
    expect(meta.highpass).toBeGreaterThan(0)
    expect(meta.lowpass).toBeGreaterThan(0)
    expect(meta.lowpass).toBeLessThanOrEqual(128)

    const status = service.getStatus()
    expect(status.state).toBe('ready')
    expect(status.mneVersion).toMatch(/^\d+\.\d+/)
    expect(status.pythonVersion).toMatch(/^\d+\.\d+/)
    expect(status.resolvedFrom).toBe('.venv')
    expect(events.map((e) => e.state)).toEqual(['starting', 'ready'])

    const pid = service.enginePid
    expect(pid).toBeGreaterThan(0)
    await service.dispose()
    await waitFor(() => !isAlive(pid as number), 3000, 'sidecar exit')
  })

  it('loads EDF/BDF/BrainVision/FIF, returns min/max envelopes and PSD peaks', async () => {
    const service = makeService()
    const edf = await service.load(EDF)
    const bdf = await service.load(BDF)
    const bv = await service.load(BRAINVISION)
    const fif = await service.load(FIF)

    expect([edf.format, bdf.format, bv.format, fif.format]).toEqual(['EDF', 'BDF', 'BrainVision', 'FIF'])
    expect(bdf.annotations).toEqual([])
    expect(bv.annotations.map((a) => a.description)).toEqual(['blink', 'stim', 'marker'])
    expect(fif.nAnnotations).toBe(3)
    expect(new Set([edf.fileId, bdf.fileId, bv.fileId, fif.fileId]).size).toBe(4)

    const width = 180
    const signal = await service.signal({
      fileId: edf.fileId,
      channels: ['Fz', 'Pz'],
      t0: 0,
      t1: 2.5,
      widthPx: width
    })
    expect(signal.fileId).toBe(edf.fileId)
    expect(signal.columns).toBe(width)
    expect(signal.t0).toBe(0)
    expect(signal.t1).toBe(2.5)
    expect(signal.sfreq).toBe(256)
    expect(signal.channels.map((c) => c.channel)).toEqual(['Fz', 'Pz'])
    for (const channel of signal.channels) {
      // At most 2 points (min, max) per pixel column.
      expect(channel.minMax).toHaveLength(width * 2)
      for (let i = 0; i < width; i++) {
        expect(channel.minMax[i * 2]).toBeLessThanOrEqual(channel.minMax[i * 2 + 1] as number)
      }
      expect(channel.minMax.some((v) => Math.abs(v) > 1)).toBe(true)
    }
    // Values are microvolts: a 10 µV amplitude sine has peaks around ±10 µV.
    const pz = signal.channels[1]
    const maxAbs = Math.max(...(pz?.minMax ?? []).map((v) => Math.abs(v)))
    expect(maxAbs).toBeGreaterThan(3)
    expect(maxAbs).toBeLessThan(100)

    // Envelope collapses many samples per column.
    const narrow = await service.signal({
      fileId: edf.fileId,
      channels: ['Pz'],
      t0: 0,
      t1: 1,
      widthPx: 20
    })
    expect(narrow.channels[0]?.minMax).toHaveLength(40)
    expect(narrow.channels[0]?.minMax).not.toEqual(signal.channels[1]?.minMax.slice(0, 40))

    const psd = await service.psd(edf.fileId, 'Pz')
    expect(psd.channel).toBe('Pz')
    expect(psd.freqs.length).toBeGreaterThan(10)
    expect(psd.freqs[0]).toBe(0)
    expect(Math.max(...psd.freqs)).toBeCloseTo(128, 0)
    expect(psd.psdDb).toHaveLength(psd.freqs.length)
    expect(psd.peakFrequency).toBeGreaterThan(8)
    expect(psd.peakFrequency).toBeLessThan(12)
    expect(psd.peakFrequency).toBeCloseTo(10, 0)
    // Higher frequencies are weaker than the 10 Hz peak.
    const peakIdx = psd.freqs.findIndex((f) => Math.abs(f - 10) < 0.01)
    expect(peakIdx).toBeGreaterThan(0)
    expect(psd.psdDb[peakIdx]).toBeGreaterThan(-60)

    await service.unload(edf.fileId)
    await expect(
      service.signal({ fileId: edf.fileId, channels: ['Fz'], t0: 0, t1: 1, widthPx: 50 })
    ).rejects.toMatchObject({ code: 'FILE_NOT_LOADED' })
    // Other loaded files remain usable.
    const sigBdf = await service.signal({
      fileId: fif.fileId,
      channels: ['Cz'],
      t0: 0,
      t1: 0.5,
      widthPx: 30
    })
    expect(sigBdf.channels).toHaveLength(1)
  })

  it('loads epoched EEGLAB .set files by concatenating epochs with boundary annotations', async () => {
    const service = makeService()
    const meta = await service.load(EPoched_SET)
    expect(meta.format).toBe('EEGLAB')
    expect(meta.name).toBe('fixture_epoched.set')
    expect(meta.sfreq).toBe(100)
    expect(meta.nChannels).toBe(2)
    expect(meta.durationSec).toBe(3)
    expect(meta.channels.map((channel) => channel.name)).toEqual(['Fz', 'Cz'])
    expect(meta.annotations).toEqual([
      { onset: 0, duration: 0, description: 'Epoch 1' },
      { onset: 1, duration: 0, description: 'Epoch 2' },
      { onset: 2, duration: 0, description: 'Epoch 3' }
    ])

    const signal = await service.signal({
      fileId: meta.fileId,
      channels: ['Fz'],
      t0: 0,
      t1: 3,
      widthPx: 30
    })
    expect(signal.channels).toHaveLength(1)
    expect(signal.channels[0]?.minMax).toHaveLength(60)
    expect(signal.channels[0]?.minMax.some((value) => Math.abs(value) > 0)).toBe(true)

    const psd = await service.psd(meta.fileId, 'Cz')
    expect(psd.freqs.length).toBeGreaterThan(4)
    expect(psd.psdDb).toHaveLength(psd.freqs.length)
    await service.unload(meta.fileId)
  })

  it('reports readable errors for corrupt and unsupported files without losing the engine', async () => {
    const service = makeService()
    await expect(service.load(BROKEN)).rejects.toMatchObject({ code: 'LOAD_FAILED' })
    try {
      await service.load(BROKEN)
    } catch (err) {
      expect((err as Error).message).toContain('無法讀取 EEG 檔案')
    }
    const dir = mkdtempSync(join(tmpdir(), 'mia-eeg-'))
    const txt = join(dir, 'notes.txt')
    writeFileSync(txt, 'not an eeg file')
    await expect(service.load(txt)).rejects.toBeInstanceOf(EegServiceError)
    try {
      await service.load(txt)
    } catch (err) {
      expect((err as EegServiceError).code).toBe('UNSUPPORTED_FORMAT')
    }
    await expect(service.load(join(dir, 'missing.edf'))).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' })
    // Engine is still healthy after errors.
    const meta = await service.load(EDF)
    expect(meta.format).toBe('EDF')
    expect(service.getStatus().state).toBe('ready')
  })

  it('validates signal/psd inputs defensively', async () => {
    const service = makeService()
    await expect(service.load('')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    const meta = await service.load(EDF)
    await expect(
      service.signal({ fileId: meta.fileId, channels: ['Fz'], t0: 2, t1: 1, widthPx: 10 })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(service.psd('', 'Pz')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(service.psd(meta.fileId, '')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    try {
      await service.psd(meta.fileId, 'NoSuchChannel')
    } catch (err) {
      expect((err as EegServiceError).code).toBe('INVALID_CHANNEL')
    }
  }, 60000)
})

describe('EegService EEG pattern contract', () => {
  it('returns fingerprint, runs searches, rejects concurrent searches and cancels with searchId', async () => {
    const service = makeService()
    const meta = await service.load(EDF)
    expect(meta.dataFingerprint).toMatchObject({
      sizeBytes: expect.any(Number),
      mtimeMs: expect.any(Number)
    })
    expect(meta.loadGeneration).toBeGreaterThan(0)

    const fingerprint = await service.getFileFingerprint(meta.fileId)
    expect(fingerprint.fileId).toBe(meta.fileId)
    expect(fingerprint.path).toBe(EDF)
    expect(['sha256', 'stat-fallback']).toContain(fingerprint.dataFingerprint.source)
    expect(fingerprint.loadGeneration).toBeGreaterThan(0)
    expect(typeof fingerprint.pendingHash).toBe('boolean')

    const first = service.detectPatterns({
      searchId: 'pattern-busy-1',
      fileId: meta.fileId,
      topN: 5
    })
    await expect(
      service.detectPatterns({ searchId: 'pattern-busy-2', fileId: meta.fileId })
    ).rejects.toMatchObject({ code: 'PATTERN_SEARCH_BUSY' })
    const result = await first
    expect(result.searchId).toBe('pattern-busy-1')
    expect(result.fileId).toBe(meta.fileId)
    expect(result.status).toBe('completed')
    expect(result.mode).toBe('per-job-process')
    expect(result.dataFingerprint).toBeTruthy()
    expect(result.loadGeneration).toBeGreaterThan(0)
    expect(Object.keys(result.detectorVersions)).toHaveLength(6)
    expect(result.results).toHaveLength(6)
    expect(result.timingMs.total).toBeGreaterThan(0)
    expect(result.snapshot.dtype).toBe('float32')
    expect(result.memory.workerMaxRssBytes).toBeGreaterThan(0)

    const cancelPending = service.detectPatterns({
      searchId: 'pattern-cancel-1',
      fileId: meta.fileId
    })
    await sleep(30)
    const ack = await service.cancelPatternSearch('pattern-cancel-1')
    expect(ack.searchId).toBe('pattern-cancel-1')
    expect(ack.accepted).toBe(true)
    const cancelled = await cancelPending
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.cancel?.requested).toBe(true)
    expect(await service.cancelPatternSearch('unknown-search')).toEqual({
      searchId: 'unknown-search',
      accepted: false,
      reason: 'not_found'
    })

    await expect(
      service.detectPatterns({ searchId: 'bad id', fileId: meta.fileId })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(service.cancelPatternSearch('')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    })
    await expect(service.getFileFingerprint('')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    })
  }, 90000)

  it('validates sidecar pattern events and drops unknown or malformed events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mia-eeg-pattern-events-'))
    const script = join(dir, 'event_sidecar.py')
    writeFileSync(
      script,
      [
        'import json, sys',
        'out = sys.stdout; sys.stdout = sys.stderr',
        'fp = {"sha256": "a" * 64, "sizeBytes": 10, "mtimeMs": 20, "source": "sha256"}',
        'for line in sys.stdin:',
        '    req = json.loads(line)',
        '    if req.get("command") == "ping":',
        '        out.write(json.dumps({"id": req["id"], "ok": True, "result": {"mneVersion": "0", "pythonVersion": "3"}}) + "\\n")',
        '        out.write(json.dumps({"type": "eeg_pattern_event", "event": "fingerprint_upgraded", "fileId": "f1", "path": "/tmp/a.edf", "dataFingerprint": fp, "loadGeneration": 3, "rekeyedCacheEntries": 2, "extra": "drop"}) + "\\n")',
        '        out.write(json.dumps({"type": "eeg_pattern_event", "event": "unknown_event", "fileId": "f1", "path": "/tmp/a.edf"}) + "\\n")',
        '        out.write(json.dumps({"type": "eeg_pattern_event", "event": "fingerprint_upgraded", "fileId": "f1", "path": "/tmp/a.edf", "loadGeneration": 3, "rekeyedCacheEntries": 2}) + "\\n")',
        '        out.write(json.dumps({"type": "eeg_pattern_event", "event": "file_changed", "fileId": "f2", "oldFileId": "f1", "newFileId": "f2", "path": "/tmp/b.edf", "reason": "fingerprint-changed", "message": "changed", "dataFingerprint": fp}) + "\\n")',
        '        out.flush()',
        '    elif req.get("command") == "shutdown":',
        '        break'
      ].join('\n')
    )
    const service = new EegService({
      getConfiguredPythonPath: () => VENV_PYTHON,
      projectRoot: ROOT,
      scriptPath: script,
      env: { PATH: process.env.PATH ?? '' }
    })
    active.push(service)
    const events: EegPatternEvent[] = []
    const unsubscribe = service.onPatternEvent((event) => events.push(event))
    await service.ensureStarted()
    await waitFor(() => events.length >= 2, 5000, 'pattern events')
    unsubscribe()
    expect(events).toHaveLength(2)
    expect(events[0]).toEqual({
      event: 'fingerprint_upgraded',
      fileId: 'f1',
      path: '/tmp/a.edf',
      dataFingerprint: {
        sha256: 'a'.repeat(64),
        sizeBytes: 10,
        mtimeMs: 20,
        source: 'sha256'
      },
      loadGeneration: 3,
      rekeyedCacheEntries: 2
    })
    expect(events[0]).not.toHaveProperty('type')
    expect(events[0]).not.toHaveProperty('extra')
    expect(events[1]).toMatchObject({
      event: 'file_changed',
      fileId: 'f2',
      oldFileId: 'f1',
      reason: 'fingerprint-changed',
      message: 'changed'
    })
  }, 30000)

  it('sends cancel_search when a detect_patterns request times out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mia-eeg-pattern-timeout-'))
    const script = join(dir, 'timeout_sidecar.py')
    const log = join(dir, 'commands.log')
    writeFileSync(
      script,
      [
        'import json, sys',
        'out = sys.stdout; sys.stdout = sys.stderr',
        'log = open(' + JSON.stringify(log) + ', "a")',
        'for line in sys.stdin:',
        '    req = json.loads(line)',
        '    cmd = req.get("command")',
        '    if cmd == "ping":',
        '        out.write(json.dumps({"id": req["id"], "ok": True, "result": {"mneVersion": "0", "pythonVersion": "3"}}) + "\\n"); out.flush()',
        '    elif cmd == "detect_patterns":',
        '        log.write("detect " + str(req.get("params", {}).get("searchId")) + "\\n"); log.flush()',
        '    elif cmd == "cancel_search":',
        '        sid = str(req.get("params", {}).get("searchId"))',
        '        log.write("cancel " + sid + "\\n"); log.flush()',
        '        out.write(json.dumps({"id": req["id"], "ok": True, "result": {"searchId": sid, "accepted": True}}) + "\\n"); out.flush()',
        '    elif cmd == "shutdown":',
        '        break'
      ].join('\n')
    )
    const service = new EegService({
      getConfiguredPythonPath: () => VENV_PYTHON,
      projectRoot: ROOT,
      scriptPath: script,
      env: { PATH: process.env.PATH ?? '' },
      patternSearchTimeoutMs: 150
    })
    active.push(service)
    await service.ensureStarted()
    await expect(
      service.detectPatterns({ searchId: 'timeout-search', fileId: 'f1' })
    ).rejects.toMatchObject({
      code: 'TIMEOUT'
    })
    const lines = readFileSync(log, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    expect(lines).toEqual(['detect timeout-search', 'cancel timeout-search'])
  }, 30000)

  it('reports PATTERN_WORKER_CRASHED when the sidecar exits during a search and recovers after restart', async () => {
    const service = makeService({ restartDelaysMs: [150, 400, 800] })
    const meta = await service.load(EDF)
    const pending = service.detectPatterns({ searchId: 'crash-search', fileId: meta.fileId })
    await sleep(20)
    process.kill(service.enginePid as number, 'SIGKILL')
    await expect(pending).rejects.toMatchObject({ code: 'PATTERN_WORKER_CRASHED' })
    await waitFor(
      () => service.getStatus().state === 'ready' && service.enginePid !== null,
      25000,
      'engine ready after crash'
    )
    const reloaded = await service.load(EDF)
    const recovered = await service.detectPatterns({
      searchId: 'crash-search-recovered',
      fileId: reloaded.fileId
    })
    expect(recovered.status).toBe('completed')
  }, 90000)
})

describe('EegService restart and failure handling', () => {
  it('automatically restarts the sidecar after it is killed', async () => {
    const service = makeService({ restartDelaysMs: [150, 400, 800] })
    await service.load(EDF)
    const firstPid = service.enginePid as number
    expect(firstPid).toBeGreaterThan(0)

    const states: string[] = []
    service.onStatusChanged((s) => states.push(s.state))

    process.kill(firstPid, 'SIGKILL')
    await waitFor(() => service.getStatus().state === 'restarting', 4000, 'restarting state')
    await waitFor(
      () => service.getStatus().state === 'ready' && service.enginePid !== null && service.enginePid !== firstPid,
      25000,
      'engine ready after restart'
    )
    expect(states).toContain('restarting')
    expect(states[states.length - 1]).toBe('ready')
    const secondPid = service.enginePid as number
    expect(secondPid).not.toBe(firstPid)
    expect(isAlive(secondPid)).toBe(true)
    expect(isAlive(firstPid)).toBe(false)

    // The restarted sidecar works (loads start fresh).
    const meta = await service.load(EDF)
    expect(meta.format).toBe('EDF')
    const psd = await service.psd(meta.fileId, 'Pz')
    expect(psd.peakFrequency).toBeCloseTo(10, 0)
  }, 90000)

  it('stops retrying after exceeding the restart budget in the window', async () => {
    // A sidecar script that answers ping then crashes shortly after lets us
    // test the 3-restarts-per-window limit deterministically.
    const dir = mkdtempSync(join(tmpdir(), 'mia-eeg-flaky-'))
    const script = join(dir, 'flaky_sidecar.py')
    writeFileSync(
      script,
      [
        'import json, sys, os, time, threading',
        'out = sys.stdout; sys.stdout = sys.stderr',
        'count_file = os.path.join(os.path.dirname(__file__), "count.txt")',
        'try:',
        '    n = int(open(count_file).read())',
        'except Exception:',
        '    n = 0',
        'open(count_file, "w").write(str(n + 1))',
        'for line in sys.stdin:',
        '    req = json.loads(line)',
        '    if req.get("command") == "ping":',
        '        out.write(json.dumps({"id": req["id"], "ok": True, "result": {"mneVersion": "0", "pythonVersion": "3"}}) + "\\n"); out.flush()',
        '        threading.Timer(0.15, lambda: os._exit(1)).start()',
        '    elif req.get("command") == "shutdown":',
        '        break'
      ].join('\n')
    )
    const service = new EegService({
      getConfiguredPythonPath: () => VENV_PYTHON,
      projectRoot: ROOT,
      scriptPath: script,
      env: { PATH: process.env.PATH ?? '' },
      engineOptions: { restartDelaysMs: [80, 120, 160], maxRestartsPerWindow: 3, restartWindowMs: 60000 }
    })
    active.push(service)
    const states: string[] = []
    service.onStatusChanged((s) => states.push(s.state))
    await service.ensureStarted()
    expect(service.getStatus().state).toBe('ready')
    await waitFor(() => service.getStatus().state === 'unavailable', 8000, 'unavailable after budget')
    const final = service.getStatus()
    expect(final.state).toBe('unavailable')
    expect(final.message).toContain('多次重新啟動失敗')
    expect(states.filter((s) => s === 'ready').length).toBe(4) // initial + 3 restarts
    expect(states[states.length - 1]).toBe('unavailable')
  }, 30000)

  it('reports unavailable with install guidance when no interpreter exists', async () => {
    const emptyRoot = mkdtempSync(join(tmpdir(), 'mia-no-venv-'))
    const service = makeService({ projectRoot: emptyRoot, env: { PATH: '' } })
    const before = service.getStatus()
    expect(before.state).toBe('not-started')
    expect(before.message).toContain('找不到可用的 Python 解譯器')
    await expect(service.load(EDF)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' })
    const status = service.getStatus()
    expect(status.state).toBe('unavailable')
    expect(status.message).toContain('pip install mne')
    expect(service.enginePid).toBeNull()
  })

  it('reuses workspace venvRoots when the packaged resources dir has no .venv', () => {
    const resourcesRoot = mkdtempSync(join(tmpdir(), 'mia-packaged-resources-'))
    const service = makeService({
      projectRoot: resourcesRoot,
      venvRoots: [ROOT],
      env: { PATH: '' }
    })
    const status = service.getStatus()
    expect(status.state).toBe('not-started')
    expect(status.pythonPath).toBe(VENV_PYTHON)
    expect(status.resolvedFrom).toBe('.venv')
  })

  it('testEngine checks the configured interpreter, reports missing MNE and leaves the main engine stopped', async () => {
    const service = makeService({ pythonPath: VENV_PYTHON })
    const ok = await service.testEngine()
    expect(ok.state).toBe('ready')
    expect(ok.mneVersion).toMatch(/^\d+\.\d+/)
    expect(ok.pythonVersion).toMatch(/^\d+\.\d+/)
    expect(ok.pythonPath).toBe(VENV_PYTHON)
    expect(ok.resolvedFrom).toBe('setting')
    // Testing never starts the main sidecar.
    expect(service.getStatus().state).toBe('not-started')
    expect(service.enginePid).toBeNull()

    const missing = await service.testEngine('/no/such/python')
    expect(missing.state).toBe('unavailable')
    expect(missing.message).toContain('/no/such/python')

    // System python without MNE installed.
    const sys = await service.testEngine('/usr/bin/python3')
    expect(sys.state).toBe('unavailable')
    expect(sys.message).toMatch(/MNE|mne/)

    // Invalid saved setting: strict test fails instead of silently falling back.
    const badService = makeService({ pythonPath: '/bad/saved/python' })
    const bad = await badService.testEngine()
    expect(bad.state).toBe('unavailable')
    expect(bad.message).toContain('/bad/saved/python')
  }, 90000)

  it('restartIfActive restarts only after first use and applies new pythonPath', async () => {
    let pythonPath: string | null = null
    const service = makeService({ getPythonPath: () => pythonPath })
    const untouched = await service.restartIfActive()
    expect(untouched.state).toBe('not-started')
    expect(service.enginePid).toBeNull()

    await service.load(EDF)
    expect(service.getStatus().resolvedFrom).toBe('.venv')
    const firstPid = service.enginePid
    expect(firstPid).not.toBeNull()

    pythonPath = VENV_PYTHON
    const restarted = await service.restartIfActive()
    expect(restarted.state).toBe('ready')
    expect(restarted.resolvedFrom).toBe('setting')
    expect(restarted.pythonPath).toBe(VENV_PYTHON)
    expect(service.enginePid).not.toBe(firstPid)
    expect(isAlive(firstPid as number)).toBe(false)

    // A missing configured candidate is skipped and resolution falls back to .venv.
    pythonPath = '/definitely/missing/python'
    const fallback = await service.restartIfActive()
    expect(fallback.state).toBe('ready')
    expect(fallback.resolvedFrom).toBe('.venv')
    expect(fallback.pythonPath).toBe(VENV_PYTHON)
    const meta = await service.load(EDF)
    expect(meta.format).toBe('EDF')

    // Explicit testEngine validates the configured path strictly.
    const strict = await service.testEngine()
    expect(strict.state).toBe('unavailable')
    expect(strict.message).toContain('/definitely/missing/python')

    pythonPath = VENV_PYTHON
    const recovered = await service.restart()
    expect(recovered.state).toBe('ready')
    expect(recovered.resolvedFrom).toBe('setting')
  }, 90000)
})

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AnalysisRuntimeStatus, EegAnalysisRecipe } from '../../src/shared/analysis'
import { AnalysisAuditLogger } from '../../src/main/analysis/audit'
import { AnalysisRunStore } from '../../src/main/analysis/run-store'
import { AnalysisService } from '../../src/main/analysis/service'

const ROOT = resolve(__dirname, '../..')
const FIXTURE = join(ROOT, 'tests', 'fixtures', 'eeg', 'fixture.edf')
const PYTHON = join(ROOT, '.venv', 'bin', 'python')

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function makeRecipe(inputSha: string): EegAnalysisRecipe {
  return {
    schema_version: 1,
    operator_catalog_version: 'eeg-analysis-foundation-1',
    input: { sha256: inputSha, format: 'EDF', kind: 'local-file' },
    excluded_channels: ['Cz'],
    steps: [
      {
        id: 'filter-1',
        op: 'filter',
        op_version: '1',
        params: { high_pass_hz: 1, low_pass_hz: 40, notch_hz: [] }
      },
      {
        id: 'avg-1',
        op: 'average_reference',
        op_version: '1',
        params: {}
      }
    ]
  }
}

function makeService(dataRoot: string, workspaceRoot: string, exportPaths?: string[]): AnalysisService {
  let exportIndex = 0
  return new AnalysisService({
    dataRoot,
    workspaceRoot,
    projectRoot: ROOT,
    getConfiguredPythonPath: () => null,
    env: process.env,
    appVersion: '0.2.4',
    ...(exportPaths
      ? {
          showSaveDialog: async () => {
            const path = exportPaths[Math.min(exportIndex, exportPaths.length - 1)]
            exportIndex += 1
            return { canceled: false, ...(path ? { filePath: path } : {}) }
          }
        }
      : {}),
    log: () => {}
  })
}

function auditEntries(dataRoot: string) {
  return new AnalysisAuditLogger({ dataRoot }).listEntries()
}

describe('EEG analysis integration with real Python worker and MNE', () => {
  it('runs preview and formal Run on fixture.edf, publishes manifest/derived FIF and writes audit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-eeg-analysis-int-'))
    tempDirs.push(root)
    const dataRoot = join(root, 'data')
    const workspaceRoot = join(root, 'workspace')
    const source = join(root, 'fixture.edf')
    writeFileSync(source, readFileSync(FIXTURE))
    const sourceSha = sha256File(source)
    const recipe = makeRecipe(sourceSha)
    const exportPaths = [join(root, 'export-derived.fif'), join(root, 'export-manifest.json')]
    const service = makeService(dataRoot, workspaceRoot, exportPaths)
    try {
      const maintenance = await service.ready()
      expect(maintenance.cleaned).toEqual([])
      const runtime: AnalysisRuntimeStatus = await service.getRuntimeStatus()
      expect(runtime.available).toBe(true)
      expect(runtime.versions?.mne).toMatch(/^\d+\.\d+/)

      const preview = await service.preview({
        sourcePath: source,
        recipe,
        targetRange: { t0: 4, t1: 6 }
      })
      expect(preview.formal).toBe(false)
      expect(preview.boundary_limited).toBe(false)
      expect(preview.recipe_sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(preview.padding_before_samples).toBeGreaterThan(0)
      expect(existsSync(join(dataRoot, 'eeg-analysis'))).toBe(false)
      expect(existsSync(join(dataRoot, 'audit'))).toBe(false)

      const job = await service.startJob({ sourcePath: source, recipe })
      expect(job.status).toBe('queued')
      const terminal = await service.waitForTerminal(job.jobId, 40_000)
      expect(terminal.status).toBe('completed')
      expect(terminal.manifest?.recipe_sha256).toBe(preview.recipe_sha256)
      expect(terminal.manifest?.channels.excluded).toEqual(['Cz'])
      expect(terminal.manifest?.channels.participating).toEqual(['Fz', 'Pz', 'Oz'])
      const runDir = join(dataRoot, 'eeg-analysis', 'runs', job.runId)
      expect(existsSync(join(runDir, 'manifest.json'))).toBe(true)
      expect(existsSync(join(runDir, 'derived.fif'))).toBe(true)
      expect(existsSync(join(dataRoot, 'eeg-analysis', 'staging', job.runId))).toBe(false)

      const entries = auditEntries(dataRoot)
      const created = entries.find((entry) => entry.event === 'eeg_analysis_job_created' && entry.job_id === job.jobId)
      const completed = entries.find(
        (entry) => entry.event === 'eeg_analysis_job_completed' && entry.run_id === job.runId
      )
      expect(created).toBeTruthy()
      expect(completed).toBeTruthy()
      expect(completed?.recipe_sha256).toBe(preview.recipe_sha256)
      expect(completed?.input_sha256).toBe(sourceSha)
      expect(completed?.manifest_sha256).toBe(sha256File(join(runDir, 'manifest.json')))
      const auditText = JSON.stringify(entries)
      expect(auditText).not.toContain(source)
      expect(auditText).not.toContain('blink')
      expect(auditText).not.toContain('SECRET')

      const runs = service.listRuns()
      expect(runs).toHaveLength(1)
      expect(runs[0].valid).toBe(true)
      expect(runs[0].loadable).toBe(true)
      const loaded = service.loadResult(job.runId)
      expect(loaded.path).toBe(join(runDir, 'derived.fif'))
      expect(existsSync(loaded.path)).toBe(true)
      const detail = service.getRun(job.runId)
      expect(detail.loadable).toBe(true)
      expect(detail.manifest?.annotations_summary.count).toBe(3)

      const exportedFif = await service.exportResult(job.runId, 'fif')
      expect(exportedFif.canceled).toBe(false)
      expect(readFileSync(exportedFif.path).equals(readFileSync(loaded.path))).toBe(true)
      const exportedManifest = await service.exportResult(job.runId, 'manifest')
      expect(readFileSync(exportedManifest.path).equals(readFileSync(join(runDir, 'manifest.json')))).toBe(true)
      expect(sha256File(source)).toBe(sourceSha)
    } finally {
      await service.dispose()
    }
  })

  it('recovers missing completed audit at startup idempotently without changing Run files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-eeg-analysis-recover-'))
    tempDirs.push(root)
    const dataRoot = join(root, 'data')
    const workspaceRoot = join(root, 'workspace')
    const source = join(root, 'fixture.edf')
    writeFileSync(source, readFileSync(FIXTURE))
    const recipe = makeRecipe(sha256File(source))
    const service = makeService(dataRoot, workspaceRoot)
    let runId = ''
    let manifestSha = ''
    try {
      await service.ready()
      const job = await service.startJob({ sourcePath: source, recipe })
      runId = job.runId
      const terminal = await service.waitForTerminal(job.jobId, 40_000)
      expect(terminal.status).toBe('completed')
      manifestSha = terminal.manifestSha256 as string
    } finally {
      await service.dispose()
    }
    // Simulate crash after atomic rename but before completed audit write.
    const auditDir = join(dataRoot, 'audit')
    for (const file of readdirSync(auditDir)) {
      const path = join(auditDir, file)
      const lines = readFileSync(path, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .filter((line) => {
          const parsed = JSON.parse(line) as { event?: string; run_id?: string }
          return !(parsed.event === 'eeg_analysis_job_completed' && parsed.run_id === runId)
        })
      writeFileSync(path, lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8')
    }
    const runDir = join(dataRoot, 'eeg-analysis', 'runs', runId)
    const manifestBefore = readFileSync(join(runDir, 'manifest.json'))
    const fifBefore = readFileSync(join(runDir, 'derived.fif'))
    expect(
      auditEntries(dataRoot).some(
        (entry) => entry.event === 'eeg_analysis_job_completed' && entry.run_id === runId
      )
    ).toBe(false)

    const service2 = makeService(dataRoot, workspaceRoot)
    try {
      const maintenance = await service2.ready()
      expect(maintenance.recovered).toContain(runId)
      const completed = auditEntries(dataRoot).filter(
        (entry) => entry.event === 'eeg_analysis_job_completed' && entry.run_id === runId
      )
      expect(completed).toHaveLength(1)
      expect(completed[0].recovered).toBe(true)
      expect(completed[0].manifest_sha256).toBe(manifestSha)
      expect(readFileSync(join(runDir, 'manifest.json')).equals(manifestBefore)).toBe(true)
      expect(readFileSync(join(runDir, 'derived.fif')).equals(fifBefore)).toBe(true)
      expect(service2.listRuns().filter((run) => run.runId === runId)[0]?.valid).toBe(true)
    } finally {
      await service2.dispose()
    }
    // Repeated startup must not append a duplicate recovered audit.
    const service3 = makeService(dataRoot, workspaceRoot)
    try {
      const maintenance = await service3.ready()
      expect(maintenance.recovered).not.toContain(runId)
      expect(
        auditEntries(dataRoot).filter(
          (entry) => entry.event === 'eeg_analysis_job_completed' && entry.run_id === runId
        )
      ).toHaveLength(1)
    } finally {
      await service3.dispose()
    }
  })

  it('cleans stale staging while preserving staging owned by a live worker', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-eeg-analysis-staging-'))
    tempDirs.push(root)
    const dataRoot = join(root, 'data')
    const store = new AnalysisRunStore({
      dataRoot,
      isPidAlive: (pid) => pid === process.pid || pid === 424242,
      getProcessIdentity: (pid) => (pid === process.pid ? 'live-identity' : pid === 424242 ? 'live-other' : null)
    })
    const audit = new AnalysisAuditLogger({ dataRoot })
    const storeWithAudit = new AnalysisRunStore({
      dataRoot,
      auditLogger: audit,
      isPidAlive: (pid) => pid === process.pid || pid === 424242,
      getProcessIdentity: (pid) => (pid === process.pid ? 'live-identity' : pid === 424242 ? 'live-other' : null)
    })
    const stale = storeWithAudit.createStagingDirectory('stale-run', 'job-stale', {
      pid: 999999,
      processStartId: 'dead'
    })
    writeFileSync(join(stale.stagingDir, 'partial.fif'), 'partial')
    const live = storeWithAudit.createStagingDirectory('live-run', 'job-live', {
      pid: 424242,
      processStartId: 'live-other'
    })
    writeFileSync(join(live.stagingDir, 'derived.fif'), 'working')
    const result = await storeWithAudit.cleanupStaleStaging()
    expect(result.cleaned).toContain('stale-run')
    expect(result.kept).toContain('live-run')
    expect(existsSync(stale.stagingDir)).toBe(false)
    expect(existsSync(live.stagingDir)).toBe(true)
    expect(existsSync(store.stagingDirFor('live-run'))).toBe(true)
  })

  it('worker exits within one second on stdin EOF without publishing staging output', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-eeg-analysis-eof-'))
    tempDirs.push(root)
    const source = join(root, 'fixture.edf')
    writeFileSync(source, readFileSync(FIXTURE))
    const recipe = makeRecipe(sha256File(source))
    const staging = join(root, 'data', 'eeg-analysis', 'staging', 'eof-run')
    const child = spawn(PYTHON, ['-u', '-m', 'backend.eeg_analysis.worker'], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const started = Date.now()
    child.stdin.write(
      `${JSON.stringify({
        kind: 'run',
        operation_id: 'int-eof',
        job_id: 'int-eof-job',
        run_id: 'eof-run',
        input_path: source,
        recipe,
        staging_dir: staging,
        app_version: '0.2.4'
      })}\n`
    )
    child.stdin.end()
    const exitCode = await new Promise<number | null>((resolveExit, reject) => {
      const timer = setTimeout(() => reject(new Error('worker did not exit on stdin EOF')), 3000)
      child.once('exit', (code) => {
        clearTimeout(timer)
        resolveExit(code)
      })
    })
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(1500)
    expect(exitCode).not.toBe(0)
    expect(existsSync(join(staging, 'manifest.json'))).toBe(false)
    expect(existsSync(staging)).toBe(false)
  })
})

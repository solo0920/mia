import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AnalysisEnvironment,
  AnalysisJob,
  AnalysisRunManifest,
  EegAnalysisRecipe
} from '../../src/shared/analysis'
import { AnalysisAuditLogger, type AuditEntry } from '../../src/main/analysis/audit'
import { AnalysisJobManager, AnalysisServiceError } from '../../src/main/analysis/job-manager'
import { AnalysisRunStore, LOCK_FILE, OWNER_FILE } from '../../src/main/analysis/run-store'
import { AnalysisService } from '../../src/main/analysis/service'
import { resolvePython } from '../../src/main/eeg/interpreter'
import {
  AnalysisRuntimeChecker,
  resolveAnalysisPaths,
  terminateWorkerProcess,
  type AnalysisWorkerExecutor,
  type WorkerExitInfo,
  type WorkerProcessHandle,
  type WorkerSpawnContext
} from '../../src/main/analysis/worker-executor'

const ENV = {
  python: '3.11.18',
  mne: '1.13.2',
  numpy: '2.4.6',
  scipy: '1.17.1',
  matplotlib: '3.11.2',
  platform: 'test-platform',
  app_version: '0.2.4'
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function makeRecipe(inputSha: string, excluded: string[] = []): EegAnalysisRecipe {
  return {
    schema_version: 1,
    operator_catalog_version: 'eeg-analysis-foundation-1',
    input: { sha256: inputSha, format: 'EDF' },
    excluded_channels: [...excluded],
    steps: [
      {
        id: 'step-1',
        op: 'filter',
        op_version: '1',
        params: { high_pass_hz: 1, low_pass_hz: 40, notch_hz: [] }
      },
      { id: 'step-2', op: 'average_reference', op_version: '1', params: {} }
    ]
  }
}

function makeManifest(
  runId: string,
  jobId: string,
  recipe: EegAnalysisRecipe,
  artifactSha: string,
  artifactSize: number,
  recipeSha = 'a'.repeat(64)
): AnalysisRunManifest {
  const inputSha = recipe.input.sha256
  const classification = {
    source_trust: 'source_unverified',
    privacy_classification: 'source_unverified',
    distribution: 'local_only',
    remote_transfer_allowed: false,
    redistribution_allowed: false,
    approved_for: null,
    license_id: null,
    manifest_sha256: null,
    approval_sha256: null
  }
  const now = '2026-12-21T00:00:00.000Z'
  return {
    schema_version: 1,
    run_id: runId,
    job_id: jobId,
    kind: 'run',
    status: 'completed',
    created_at: now,
    started_at: now,
    finished_at: now,
    recipe,
    recipe_sha256: recipeSha,
    operator_catalog_version: 'eeg-analysis-foundation-1',
    input: {
      sha256: inputSha,
      format: 'EDF',
      kind: 'local-file',
      source_ref: 'source.edf',
      classification
    },
    environment: { ...ENV } as AnalysisEnvironment,
    steps: recipe.steps.map((step) => ({
      id: step.id,
      op: step.op,
      op_version: step.op_version,
      params: step.params as unknown as Record<string, unknown>,
      resolved_params:
        step.op === 'filter'
          ? { method: 'fir', phase: 'zero', filter_length: 845 }
          : { method: 'average', participating_channels: ['Fz'] },
      duration_ms: 1.5,
      warnings: [],
      ...(step.op === 'average_reference'
        ? { participating: ['Fz'], excluded: recipe.excluded_channels, ignored: ['Stim'] }
        : {})
    })),
    excluded_channels: [...recipe.excluded_channels],
    channels: {
      participating: ['Fz'],
      excluded: [...recipe.excluded_channels],
      ignored: ['Stim']
    },
    annotations_summary: { count: 0, sha256: 'e'.repeat(64) },
    artifacts: [
      {
        role: 'derived_fif',
        relative_path: 'derived.fif',
        format: 'FIF',
        size_bytes: artifactSize,
        sha256: artifactSha
      }
    ],
    metrics: {
      samples: 128,
      channels: 2,
      sfreq: 128,
      duration_seconds: 1,
      processing_seconds: 0.1
    },
    error: null,
    classification,
    provenance: {
      kind: 'local-file',
      source_ref: 'source.edf',
      sha256: inputSha,
      format: 'EDF',
      classification
    }
  }
}

class FakeScheduler {
  entries: Array<{ fn: () => void; ms: number; cancelled: boolean }> = []
  schedule = (fn: () => void, ms: number): (() => void) => {
    const entry = { fn, ms, cancelled: false }
    this.entries.push(entry)
    return () => {
      entry.cancelled = true
    }
  }
  triggerFirst(): void {
    const entry = this.entries.find((item) => !item.cancelled)
    if (!entry) throw new Error('no pending timer')
    entry.cancelled = true
    entry.fn()
  }
  activeCount(): number {
    return this.entries.filter((item) => !item.cancelled).length
  }
}

class FakeWorkerHandle implements WorkerProcessHandle {
  readonly pid: number
  exited = false
  exitInfo: WorkerExitInfo = { code: null, signal: null }
  stdinClosed = false
  written: string[] = []
  stderrText: string | null = null
  killed: Array<string | undefined> = []
  messageListeners = new Set<(message: unknown) => void>()
  exitListeners = new Set<(info: WorkerExitInfo) => void>()
  stderrListeners = new Set<(line: string) => void>()
  exitWaiters: Array<(exited: boolean) => void> = []
  request: Record<string, unknown>

  constructor(
    pid: number,
    request: Record<string, unknown>
  ) {
    this.pid = pid
    this.request = request
  }

  get hasExited(): boolean {
    return this.exited
  }

  writeLine(line: string): void {
    this.written.push(line)
  }

  closeStdin(): void {
    this.stdinClosed = true
  }

  onMessage(listener: (message: unknown) => void): () => void {
    this.messageListeners.add(listener)
    return () => this.messageListeners.delete(listener)
  }

  onExit(listener: (info: WorkerExitInfo) => void): () => void {
    this.exitListeners.add(listener)
    if (this.exited) listener({ ...this.exitInfo })
    return () => this.exitListeners.delete(listener)
  }

  onStderr(listener: (line: string) => void): () => void {
    this.stderrListeners.add(listener)
    return () => this.stderrListeners.delete(listener)
  }

  waitForExit(_timeoutMs: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true)
    return new Promise((resolve) => this.exitWaiters.push(resolve))
  }

  isAlive(): boolean {
    return !this.exited
  }

  killProcess(signal?: NodeJS.Signals): void {
    this.killed.push(signal)
    this.emitExit({ code: null, signal: signal ?? 'SIGKILL' })
  }

  emitMessage(message: unknown): void {
    for (const listener of [...this.messageListeners]) listener(message)
  }

  emitExit(info: WorkerExitInfo): void {
    if (this.exited) return
    this.exited = true
    this.exitInfo = info
    for (const listener of [...this.exitListeners]) listener({ ...info })
    for (const resolve of this.exitWaiters.splice(0)) resolve(true)
  }
}

interface CompleteRunOptions {
  verification?: Record<string, unknown>
  tamperArtifact?: boolean
  mutateResult?: (result: Record<string, unknown>) => void
  progress?: Array<{ phase: string; percent: number }>
  error?: { code: string; message: string }
  exitCode?: number
  recipeSha?: string
  noResult?: boolean
}

class FakeExecutor implements AnalysisWorkerExecutor {
  handles: FakeWorkerHandle[] = []
  contexts: WorkerSpawnContext[] = []
  terminateCalls: Array<{ pid: number; graceMs: number; reason?: string }> = []
  spawnErrors: Error | null = null
  terminateError: Error | null = null
  spawnSpy = vi.fn()
  terminateSpy = vi.fn()
  private nextPid = 40_000

  spawn(context: WorkerSpawnContext): WorkerProcessHandle {
    this.spawnSpy(context)
    if (this.spawnErrors) throw this.spawnErrors
    const handle = new FakeWorkerHandle(++this.nextPid, context.request)
    this.handles.push(handle)
    this.contexts.push(context)
    return handle
  }

  async terminate(
    handle: WorkerProcessHandle,
    options: { graceMs: number }
  ): Promise<void> {
    this.terminateSpy(handle.pid, options)
    this.terminateCalls.push({ pid: handle.pid, graceMs: options.graceMs })
    if (this.terminateError) throw this.terminateError
    const fake = handle as FakeWorkerHandle
    fake.closeStdin()
    if (!fake.exited) fake.emitExit({ code: null, signal: 'SIGTERM' })
  }

  runHandles(): FakeWorkerHandle[] {
    return this.handles.filter((handle) => handle.request.kind === 'run')
  }

  completeRun(index: number, options: CompleteRunOptions = {}): void {
    const handle = this.runHandles()[index]
    if (!handle) throw new Error(`no run handle at index ${index}`)
    const request = handle.request
    const stagingDir = String(request.staging_dir)
    const jobId = String(request.job_id)
    const runId = String(request.run_id)
    const recipe = request.recipe as EegAnalysisRecipe
    const operationId = String(request.operation_id)
    for (const progress of options.progress ?? []) {
      handle.emitMessage({
        type: 'progress',
        operation_id: operationId,
        phase: progress.phase,
        percent: progress.percent
      })
    }
    if (options.error) {
      handle.emitMessage({
        type: 'error',
        operation_id: operationId,
        kind: 'run',
        job_id: jobId,
        error: options.error
      })
      handle.emitExit({ code: options.exitCode ?? 1, signal: null })
      return
    }
    if (options.noResult) {
      handle.emitExit({ code: options.exitCode ?? 0, signal: null })
      return
    }
    const fifBytes = Buffer.from(`fake-derived-fif-${runId}-${jobId}`, 'utf8')
    writeFileSync(join(stagingDir, 'derived.fif'), fifBytes)
    const recipeSha = options.recipeSha ?? 'a'.repeat(64)
    const manifest = makeManifest(
      runId,
      jobId,
      recipe,
      sha256(fifBytes),
      fifBytes.length,
      recipeSha
    )
    const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8')
    writeFileSync(join(stagingDir, 'manifest.json'), manifestBytes)
    if (options.tamperArtifact) {
      writeFileSync(join(stagingDir, 'derived.fif'), Buffer.concat([fifBytes, Buffer.from('tampered')]))
    }
    const result: Record<string, unknown> = {
      manifest,
      manifest_sha256: sha256(manifestBytes),
      recipe_sha256: recipeSha,
      input_sha256: recipe.input.sha256,
      verification: {
        fif_roundtrip: true,
        max_abs_diff_uv: 0.00001,
        tolerance_uv: 0.001,
        annotations_ok: true,
        events_ok: true,
        source_hash_start: recipe.input.sha256,
        source_hash_end: recipe.input.sha256,
        ...(options.verification ?? {})
      }
    }
    options.mutateResult?.(result)
    handle.emitMessage({
      type: 'result',
      kind: 'run',
      operation_id: operationId,
      job_id: jobId,
      run_id: runId,
      result
    })
    handle.emitExit({ code: options.exitCode ?? 0, signal: null })
  }

  emitRaw(index: number, message: unknown): void {
    const handle = this.runHandles()[index]
    if (!handle) throw new Error(`no run handle at index ${index}`)
    handle.emitMessage(message)
  }
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
}

async function waitFor(condition: () => boolean, label = 'condition'): Promise<void> {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

async function waitForRunHandle(exec: FakeExecutor, index = 0): Promise<FakeWorkerHandle> {
  await waitFor(() => exec.runHandles().length > index, 'run handle')
  const handle = exec.runHandles()[index]
  await waitFor(
    () => handle.messageListeners.size > 0 && handle.exitListeners.size > 0,
    'worker listeners attached'
  )
  return handle
}

function setup(overrides: {
  dataRoot?: string
  executor?: FakeExecutor
  scheduler?: FakeScheduler
  runtimeChecker?: AnalysisRuntimeChecker
  jobTimeoutMs?: number
  hooks?: ConstructorParameters<typeof AnalysisJobManager>[0]['hooks']
  skipStartupMaintenance?: boolean
  appVersion?: string
  isPidAlive?: (pid: number) => boolean
  auditLogger?: AnalysisAuditLogger
  runStore?: AnalysisRunStore
  env?: NodeJS.ProcessEnv
  now?: () => Date
  randomId?: () => string
  projectRoot?: string
  workspaceRoot?: string
  terminateGraceMs?: number
} = {}) {
  const root = overrides.dataRoot ?? mkdtempSync(join(tmpdir(), 'mia-analysis-test-'))
  const workspace = overrides.workspaceRoot ?? join(root, 'workspace')
  const projectRoot = overrides.projectRoot ?? join(root, 'project')
  mkdirSync(projectRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const sourcePath = join(root, 'source.edf')
  if (!existsSync(sourcePath)) writeFileSync(sourcePath, Buffer.from('fake-source-edf-bytes'))
  const inputSha = sha256(Buffer.from('fake-source-edf-bytes'))
  const executor = overrides.executor ?? new FakeExecutor()
  const scheduler = overrides.scheduler ?? new FakeScheduler()
  const runtimeChecker =
    overrides.runtimeChecker ??
    new AnalysisRuntimeChecker({
      getConfiguredPythonPath: () => null,
      projectRoot,
      env: overrides.env ?? {},
      appVersion: overrides.appVersion ?? '0.2.4',
      resolvePythonImpl: () => ({ ok: true, path: '/fake/python', source: 'setting', skipped: [] }),
      runProbe: async () => ({
        python: '3.11.18',
        mne: '1.13.2',
        numpy: '2.4.6',
        scipy: '1.17.1',
        matplotlib: '3.11.2'
      })
    })
  const manager = new AnalysisJobManager({
    dataRoot: root,
    workspaceRoot: workspace,
    projectRoot,
    getConfiguredPythonPath: () => null,
    env: overrides.env ?? {},
    appVersion: overrides.appVersion ?? '0.2.4',
    runtimeChecker,
    executor,
    jobTimeoutMs: overrides.jobTimeoutMs ?? 300_000,
    ...(overrides.terminateGraceMs !== undefined ? { terminateGraceMs: overrides.terminateGraceMs } : {}),
    ...(overrides.auditLogger ? { auditLogger: overrides.auditLogger } : {}),
    ...(overrides.runStore ? { runStore: overrides.runStore } : {}),
    ...(overrides.isPidAlive ? { runStore: overrides.runStore ?? new AnalysisRunStore({ dataRoot: root, isPidAlive: overrides.isPidAlive }) } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.randomId ? { randomId: overrides.randomId } : {}),
    ...(overrides.hooks ? { hooks: overrides.hooks } : {}),
    skipStartupMaintenance: overrides.skipStartupMaintenance ?? true,
    scheduleTimeout: scheduler.schedule
  })
  const service = new AnalysisService({
    dataRoot: root,
    workspaceRoot: workspace,
    projectRoot,
    getConfiguredPythonPath: () => null,
    env: overrides.env ?? {},
    appVersion: overrides.appVersion ?? '0.2.4',
    runtimeChecker,
    executor,
    jobTimeoutMs: overrides.jobTimeoutMs ?? 300_000,
    ...(overrides.terminateGraceMs !== undefined ? { terminateGraceMs: overrides.terminateGraceMs } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
    skipStartupMaintenance: true,
    scheduleTimeout: scheduler.schedule,
    showSaveDialog: undefined,
    ...(overrides.hooks ? { hooks: overrides.hooks } : {})
  })
  const store = new AnalysisRunStore({ dataRoot: root })
  const audit = new AnalysisAuditLogger({ dataRoot: root })
  return {
    root,
    workspace,
    projectRoot,
    sourcePath,
    inputSha,
    recipe: makeRecipe(inputSha),
    executor,
    scheduler,
    manager,
    service,
    store,
    audit,
    runtimeChecker
  }
}

const cleanupDirs: string[] = []
beforeEach(() => {
  cleanupDirs.length = 0
})
afterEach(async () => {
  for (const dir of cleanupDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks()
})

function track<T extends { root: string }>(ctx: T): T {
  cleanupDirs.push(ctx.root)
  return ctx
}

function auditEvents(root: string): AuditEntry[] {
  return new AnalysisAuditLogger({ dataRoot: root }).listEntries()
}

function auditJson(root: string): string {
  return JSON.stringify(auditEvents(root))
}

describe('AnalysisJobManager queue, progress, timeout, cancellation', () => {
  it('runs formal jobs FIFO with at most one active worker and emits progress', async () => {
    const ctx = track(setup())
    const events: Array<{ jobId: string; status: string; progress?: number }> = []
    ctx.manager.onJobEvent((event) =>
      events.push({ jobId: event.job.jobId, status: event.job.status, progress: event.job.progress.percent })
    )
    const job1 = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    const job2 = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    expect(job1.status).toBe('queued')
    expect(job2.status).toBe('queued')
    expect(job1.jobId).not.toBe(job2.jobId)
    expect(job1.runId).not.toBe(job2.runId)
    const handle1 = await waitForRunHandle(ctx.executor, 0)
    expect(ctx.executor.runHandles()).toHaveLength(1)
    expect(ctx.executor.contexts[0].request.kind).toBe('run')
    expect(ctx.executor.contexts[0].request.staging_dir).toContain(job1.runId)
    expect(ctx.manager.getJob(job1.jobId)?.status).toBe('running')
    expect(ctx.manager.getJob(job2.jobId)?.status).toBe('queued')
    handle1.emitMessage({
      type: 'progress',
      operation_id: handle1.request.operation_id,
      phase: 'filter',
      percent: 42
    })
    await tick()
    expect(ctx.manager.getJob(job1.jobId)?.progress.percent).toBe(42)
    ctx.executor.completeRun(0)
    await ctx.manager.waitForTerminal(job1.jobId)
    expect(ctx.manager.getJob(job1.jobId)?.status).toBe('completed')
    const handle2 = await waitForRunHandle(ctx.executor, 1)
    expect(ctx.manager.getJob(job2.jobId)?.status).toBe('running')
    ctx.executor.completeRun(1)
    await ctx.manager.waitForTerminal(job2.jobId)
    expect(ctx.manager.getJob(job2.jobId)?.status).toBe('completed')
    expect(handle2.request.run_id).toBe(job2.runId)
    expect(events.some((e) => e.jobId === job1.jobId && e.status === 'publishing')).toBe(true)
    expect(events.some((e) => e.jobId === job1.jobId && e.progress === 42)).toBe(true)
    const runDir1 = join(ctx.root, 'eeg-analysis', 'runs', job1.runId)
    expect(existsSync(join(runDir1, 'manifest.json'))).toBe(true)
    expect(existsSync(join(runDir1, 'derived.fif'))).toBe(true)
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'staging', job1.runId))).toBe(false)
    const statuses = ctx.manager.listJobs().map((job) => job.status)
    expect(statuses).toEqual(['completed', 'completed'])
  })

  it('cancels queued jobs immediately and running jobs after worker exit', async () => {
    const ctx = track(setup())
    const job1 = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    const job2 = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    const handle1 = await waitForRunHandle(ctx.executor, 0)
    // write a partial artifact to ensure staging gets deleted
    writeFileSync(join(String(handle1.request.staging_dir), 'partial.bin'), 'partial')
    const queuedCancel = await ctx.manager.cancelJob(job2.jobId)
    expect(queuedCancel.accepted).toBe(true)
    expect(ctx.manager.getJob(job2.jobId)?.status).toBe('cancelled')
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'staging', job2.runId))).toBe(false)
    expect(ctx.executor.runHandles()).toHaveLength(1)

    const runningCancel = await ctx.manager.cancelJob(job1.jobId)
    expect(runningCancel.accepted).toBe(true)
    expect(['cancelling', 'cancelled']).toContain(runningCancel.job.status)
    const cancelled = await ctx.manager.waitForTerminal(job1.jobId)
    expect(cancelled.status).toBe('cancelled')
    expect(ctx.executor.terminateCalls.length).toBeGreaterThan(0)
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'staging', job1.runId))).toBe(false)
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'runs', job1.runId))).toBe(false)
    const events = auditEvents(ctx.root)
    expect(events.some((entry) => entry.event === 'eeg_analysis_job_cancelled' && entry.job_id === job1.jobId)).toBe(true)
    expect(events.some((entry) => entry.event === 'eeg_analysis_job_cancelled' && entry.job_id === job2.jobId)).toBe(true)
    expect(events.some((entry) => entry.event === 'eeg_analysis_staging_cleaned')).toBe(true)
    // terminal jobs cannot be cancelled again or restarted
    const again = await ctx.manager.cancelJob(job1.jobId)
    expect(again.accepted).toBe(false)
  })

  it('cancels a job while Main is validating after worker exit', async () => {
    let cancelOutcome: { accepted: boolean } | null = null
    let jobId = ''
    const ctx = track(
      setup({
        hooks: {
          duringValidation: async () => {
            const result = await ctx.manager.cancelJob(jobId)
            cancelOutcome = { accepted: result.accepted }
            await Promise.resolve()
          }
        }
      })
    )
    const job = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    jobId = job.jobId
    await waitForRunHandle(ctx.executor, 0)
    ctx.executor.completeRun(0)
    const terminal = await ctx.manager.waitForTerminal(jobId)
    expect(cancelOutcome).toEqual({ accepted: true })
    expect(terminal.status).toBe('cancelled')
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'runs', job.runId))).toBe(false)
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'staging', job.runId))).toBe(false)
  })

  it('times out a running job using injected clock, terminates worker and audits timeout', async () => {
    const ctx = track(setup({ jobTimeoutMs: 1234 }))
    const job = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    await waitForRunHandle(ctx.executor, 0)
    expect(ctx.scheduler.entries[0].ms).toBe(1234)
    // custom timeout override
    const overrideCtx = track(setup())
    const overrideJob = await overrideCtx.manager.startJob({
      sourcePath: overrideCtx.sourcePath,
      recipe: overrideCtx.recipe,
      timeoutMs: 777
    })
    await waitForRunHandle(overrideCtx.executor, 0)
    expect(overrideCtx.scheduler.entries[0].ms).toBe(777)
    await overrideCtx.manager.cancelJob(overrideJob.jobId)
    await overrideCtx.manager.waitForTerminal(overrideJob.jobId)

    ctx.scheduler.triggerFirst()
    const failed = await ctx.manager.waitForTerminal(job.jobId)
    expect(failed.status).toBe('failed')
    expect(failed.error?.code).toBe('TIMEOUT')
    expect(ctx.executor.terminateCalls.length).toBeGreaterThan(0)
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'runs', job.runId))).toBe(false)
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'staging', job.runId))).toBe(false)
    const events = auditEvents(ctx.root)
    const timeoutEntry = events.find((entry) => entry.event === 'eeg_analysis_job_timeout')
    expect(timeoutEntry).toBeTruthy()
    expect(timeoutEntry?.status).toBe('failed')
    expect(timeoutEntry?.reason).toBe('timeout')
  })

  it('fails jobs on worker errors, malformed protocol messages and nonzero exit without publishing', async () => {
    const ctx = track(setup())
    const job = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    await waitForRunHandle(ctx.executor, 0)
    ctx.executor.completeRun(0, {
      error: { code: 'INPUT_CHANGED_DURING_RUN', message: 'changed' },
      exitCode: 1
    })
    const failed = await ctx.manager.waitForTerminal(job.jobId)
    expect(failed.status).toBe('failed')
    expect(failed.error?.code).toBe('INPUT_CHANGED_DURING_RUN')
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'runs', job.runId))).toBe(false)
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'staging', job.runId))).toBe(false)

    const ctx2 = track(setup())
    const job2 = await ctx2.manager.startJob({ sourcePath: ctx2.sourcePath, recipe: ctx2.recipe })
    const handle = await waitForRunHandle(ctx2.executor, 0)
    ctx2.executor.emitRaw(0, { type: 'unknown-message', arbitrary: true })
    // protocol error triggers terminate
    handle.emitExit({ code: 1, signal: null })
    const failed2 = await ctx2.manager.waitForTerminal(job2.jobId)
    expect(failed2.status).toBe('failed')
    expect(failed2.error?.code).toBe('WORKER_PROTOCOL_ERROR')
  })

  it('disposes active and queued jobs on shutdown without publishing', async () => {
    const ctx = track(setup())
    const job1 = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    const job2 = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    const handle1 = await waitForRunHandle(ctx.executor, 0)
    writeFileSync(join(String(handle1.request.staging_dir), 'partial.bin'), 'partial')
    await ctx.manager.dispose()
    expect(ctx.manager.getJob(job1.jobId)?.status).toBe('cancelled')
    expect(ctx.manager.getJob(job2.jobId)?.status).toBe('cancelled')
    expect(ctx.executor.terminateCalls.length).toBeGreaterThan(0)
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'runs', job1.runId))).toBe(false)
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'staging', job1.runId))).toBe(false)
    const events = auditEvents(ctx.root)
    expect(events.some((entry) => entry.event === 'eeg_analysis_job_cancelled' && entry.reason === 'shutdown')).toBe(true)
  })

  it('does not spawn worker or staging when runtime is unavailable', async () => {
    const noPython = track(
      setup({
        runtimeChecker: new AnalysisRuntimeChecker({
          getConfiguredPythonPath: () => null,
          projectRoot: '/tmp',
          env: {},
          appVersion: '0.2.4',
          resolvePythonImpl: () => ({
            ok: false,
            message: 'none',
            skipped: [],
            candidates: []
          })
        })
      })
    )
    const status = await noPython.manager.getRuntimeStatus()
    expect(status.available).toBe(false)
    expect(status.code).toBe('PYTHON_NOT_FOUND')
    expect(status.guidance).toBeTruthy()
    await expect(
      noPython.manager.startJob({ sourcePath: noPython.sourcePath, recipe: noPython.recipe })
    ).rejects.toMatchObject({ code: 'PYTHON_NOT_FOUND' })
    expect(noPython.executor.spawnSpy).not.toHaveBeenCalled()
    expect(existsSync(join(noPython.root, 'eeg-analysis', 'staging'))).toBe(false)

    const missingPkg = track(
      setup({
        runtimeChecker: new AnalysisRuntimeChecker({
          getConfiguredPythonPath: () => null,
          projectRoot: '/tmp',
          env: {},
          appVersion: '0.2.4',
          resolvePythonImpl: () => ({ ok: true, path: '/fake/python', source: 'setting', skipped: [] }),
          runProbe: async () => ({ python: '3.11.18', mne: null, numpy: '2.4.6', scipy: '1.17.1', matplotlib: '3.11.2' })
        })
      })
    )
    const missingStatus = await missingPkg.manager.getRuntimeStatus()
    expect(missingStatus.code).toBe('RUNTIME_PACKAGES_MISSING')
    expect(missingStatus.message).toContain('mne')
    await expect(
      missingPkg.manager.startJob({ sourcePath: missingPkg.sourcePath, recipe: missingPkg.recipe })
    ).rejects.toMatchObject({ code: 'RUNTIME_PACKAGES_MISSING' })
    expect(missingPkg.executor.spawnSpy).not.toHaveBeenCalled()
  })

  it('exposes runtime status states for packaged/python resource checks', async () => {
    const checker = new AnalysisRuntimeChecker({
      getConfiguredPythonPath: () => null,
      projectRoot: '/tmp',
      env: { PATH: '' },
      appVersion: '0.2.4',
      resolvePythonImpl: () => ({ ok: false, message: '找不到 Python', skipped: [], candidates: [] })
    })
    const status = await checker.check()
    expect(status.state).toBe('unavailable')
    expect(status.code).toBe('PYTHON_NOT_FOUND')
    expect(status.message).toContain('Python')
  })
})

describe('AnalysisJobManager publishing, serialization, verification, staging', () => {
  it('publishes atomically with manifest last boundary and completed audit', async () => {
    const ctx = track(setup())
    const job = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    await waitForRunHandle(ctx.executor, 0)
    ctx.executor.completeRun(0)
    const terminal = await ctx.manager.waitForTerminal(job.jobId)
    expect(terminal.status).toBe('completed')
    const runDir = join(ctx.root, 'eeg-analysis', 'runs', job.runId)
    expect(readdirSync(runDir).sort()).toEqual(['derived.fif', 'manifest.json'])
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'staging', job.runId))).toBe(false)
    expect(terminal.publishedRunId).toBe(job.runId)
    expect(terminal.manifestSha256).toBe(
      sha256(readFileSync(join(runDir, 'manifest.json')))
    )
    const events = auditEvents(ctx.root)
    const created = events.find((entry) => entry.event === 'eeg_analysis_job_created')
    const completed = events.find((entry) => entry.event === 'eeg_analysis_job_completed')
    expect(created?.job_id).toBe(job.jobId)
    expect(completed?.run_id).toBe(job.runId)
    expect(completed?.manifest_sha256).toBe(terminal.manifestSha256)
    expect(JSON.stringify(completed)).not.toContain(ctx.sourcePath)
  })

  it('creates staging owner pid/process identity/lock and updates worker owner', async () => {
    const ctx = track(setup())
    const job = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    const handle = await waitForRunHandle(ctx.executor, 0)
    const stagingDir = String(handle.request.staging_dir)
    const owner = JSON.parse(readFileSync(join(stagingDir, OWNER_FILE), 'utf8')) as Record<string, unknown>
    expect(owner.runId).toBe(job.runId)
    expect(owner.jobId).toBe(job.jobId)
    expect(owner.pid).toBe(handle.pid)
    expect(typeof owner.processStartId).toBe('string')
    expect(typeof owner.lockId).toBe('string')
    expect(existsSync(join(stagingDir, LOCK_FILE))).toBe(true)
    ctx.executor.completeRun(0)
    await ctx.manager.waitForTerminal(job.jobId)
  })

  it('rejects cancel while publishing but accepts cancel before publishing, preserving output', async () => {
    const ctx = track(setup())
    const publishCancelBox: { value: { accepted: boolean; reason?: string } | null } = { value: null }
    let publishJobId = ''
    const originalPublish = ctx.manager.runStore.publishStaging.bind(ctx.manager.runStore)
    ctx.manager.runStore.publishStaging = (runId: string) => {
      const status = publishJobId ? ctx.manager.getJob(publishJobId)?.status : null
      expect(status).toBe('publishing')
      // Reentrant synchronous cancel while lock is held / publishing state
      void ctx.manager.cancelJob(publishJobId).then((res) => {
        publishCancelBox.value = { accepted: res.accepted, ...(res.reason ? { reason: res.reason } : {}) }
      })
      return originalPublish(runId)
    }
    const job = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    publishJobId = job.jobId
    await waitForRunHandle(ctx.executor, 0)
    ctx.executor.completeRun(0)
    const terminal = await ctx.manager.waitForTerminal(job.jobId)
    await tick()
    expect(terminal.status).toBe('completed')
    expect(publishCancelBox.value?.accepted).toBe(false)
    expect(publishCancelBox.value?.reason).toBe('PUBLISHING')
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'runs', job.runId, 'derived.fif'))).toBe(true)
    const late = await ctx.manager.cancelJob(job.jobId)
    expect(late.accepted).toBe(false)
    expect(ctx.manager.getJob(job.jobId)?.status).toBe('completed')
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'runs', job.runId, 'derived.fif'))).toBe(true)
  })

  it('serializes check-to-rename with no await boundary and rejects microtask late cancel', async () => {
    const order: string[] = []
    let jobId = ''
    const ctx = track(
      setup({
        hooks: {
          beforePublishDecision: () => {
            order.push('hook')
            queueMicrotask(() => {
              order.push('microtask-cancel')
              void ctx.manager.cancelJob(jobId).then((res) => {
                order.push(`cancel-result:${res.accepted}:${ctx.manager.getJob(jobId)?.status}`)
              })
            })
          }
        }
      })
    )
    const originalPublish = ctx.manager.runStore.publishStaging.bind(ctx.manager.runStore)
    ctx.manager.runStore.publishStaging = (runId: string) => {
      order.push('rename-start')
      const target = originalPublish(runId)
      order.push('rename-done')
      return target
    }
    const job = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    jobId = job.jobId
    await waitForRunHandle(ctx.executor, 0)
    ctx.executor.completeRun(0)
    const terminal = await ctx.manager.waitForTerminal(jobId)
    await tick()
    expect(terminal.status).toBe('completed')
    expect(order.slice(0, 4)).toEqual(['hook', 'rename-start', 'rename-done', 'microtask-cancel'])
    expect(order.some((entry) => entry === 'cancel-result:false:completed')).toBe(true)
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'runs', job.runId, 'derived.fif'))).toBe(true)
  })

  it('fails verification when manifest/artifact/verification mismatch and never publishes', async () => {
    const scenarios: Array<{ mutate: (exec: FakeExecutor) => void; code: string }> = [
      {
        mutate: (exec) => exec.completeRun(0, { verification: { max_abs_diff_uv: 0.01 } }),
        code: 'VERIFICATION_FAILED'
      },
      {
        mutate: (exec) => exec.completeRun(0, { tamperArtifact: true }),
        code: 'ARTIFACT_INVALID'
      },
      {
        mutate: (exec) =>
          exec.completeRun(0, {
            mutateResult: (result) => {
              result.manifest_sha256 = '0'.repeat(64)
            }
          }),
        code: 'MANIFEST_INVALID'
      }
    ]
    for (const scenario of scenarios) {
      const ctx = track(setup())
      const job = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
      await waitForRunHandle(ctx.executor, 0)
      scenario.mutate(ctx.executor)
      const terminal = await ctx.manager.waitForTerminal(job.jobId)
      expect(terminal.status).toBe('failed')
      expect(terminal.error?.code).toBe(scenario.code)
      expect(existsSync(join(ctx.root, 'eeg-analysis', 'runs', job.runId))).toBe(false)
      expect(existsSync(join(ctx.root, 'eeg-analysis', 'staging', job.runId))).toBe(false)
      const failed = auditEvents(ctx.root).find((entry) => entry.event === 'eeg_analysis_job_failed')
      expect(failed?.error_code).toBe(scenario.code)
    }
  })

  it('fails with INPUT_CHANGED_DURING_RUN when source changes mid-run', async () => {
    const ctx = track(setup())
    const job = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    const handle = await waitForRunHandle(ctx.executor, 0)
    writeFileSync(ctx.sourcePath, Buffer.from('fake-source-edf-XXXXX')) // same length
    ctx.executor.completeRun(0)
    const terminal = await ctx.manager.waitForTerminal(job.jobId)
    expect(terminal.status).toBe('failed')
    expect(terminal.error?.code).toBe('INPUT_CHANGED_DURING_RUN')
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'runs', job.runId))).toBe(false)
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'staging', job.runId))).toBe(false)
    expect(String(handle.request.recipe && '')).not.toContain('changed')
  })

  it('cleans stale staging only when owner is gone and preserves active worker staging', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-analysis-stale-'))
    cleanupDirs.push(root)
    const alivePids = new Set<number>([process.pid])
    const store = new AnalysisRunStore({
      dataRoot: root,
      isPidAlive: (pid) => alivePids.has(pid),
      getProcessIdentity: (pid) => (alivePids.has(pid) ? `identity-${pid}` : null)
    })
    const audit = new AnalysisAuditLogger({ dataRoot: root })
    const storeWithAudit = new AnalysisRunStore({
      dataRoot: root,
      auditLogger: audit,
      isPidAlive: (pid) => alivePids.has(pid),
      getProcessIdentity: (pid) => (alivePids.has(pid) ? `identity-${pid}` : null)
    })
    // stale staging from dead pid
    const stale = storeWithAudit.createStagingDirectory('stale-run', 'job-stale', {
      pid: 999999,
      processStartId: 'dead-identity'
    })
    writeFileSync(join(stale.stagingDir, 'partial.bin'), 'partial')
    // active staging owned by a live worker
    const active = storeWithAudit.createStagingDirectory('active-run', 'job-active', {
      pid: process.pid,
      processStartId: `identity-${process.pid}`
    })
    writeFileSync(join(active.stagingDir, 'partial.bin'), 'partial')
    const result = await storeWithAudit.cleanupStaleStaging(new Set())
    expect(result.cleaned).toContain('stale-run')
    expect(result.kept).toContain('active-run')
    expect(existsSync(stale.stagingDir)).toBe(false)
    expect(existsSync(active.stagingDir)).toBe(true)
    // explicit active set also protects
    const result2 = await storeWithAudit.cleanupStaleStaging(new Set(['active-run']))
    expect(result2.kept).toContain('active-run')
    expect(audit.listEntries().some((e) => e.event === 'eeg_analysis_staging_cleaned' && e.run_id === 'stale-run')).toBe(true)
    // repeated cleanup is idempotent
    const result3 = await storeWithAudit.cleanupStaleStaging(new Set())
    expect(result3.cleaned).not.toContain('stale-run')
  })

  it('rejects existing run target without overwriting and protects traversal/symlink paths', async () => {
    const ctx = track(setup())
    ctx.store.createStagingDirectory('existing-run', 'job-1')
    const runDir = join(ctx.root, 'eeg-analysis', 'runs', 'existing-run')
    mkdirSync(runDir, { recursive: true })
    writeFileSync(join(runDir, 'keep.txt'), 'existing')
    expect(() => ctx.store.publishStaging('existing-run')).toThrowError(/已存在|不可覆寫/)
    expect(readFileSync(join(runDir, 'keep.txt'), 'utf8')).toBe('existing')
    expect(existsSync(join(ctx.root, 'eeg-analysis', 'staging', 'existing-run'))).toBe(true)
    expect(() => ctx.store.stagingDirFor('../escape')).toThrow()
    expect(() => ctx.store.runDirFor('..')).toThrow()
    expect(() => ctx.store.getVerifiedRunResult('../etc')).toThrow()
  })
})

describe('Analysis audit, recovery, reconciliation and error redaction', () => {
  it('records job lifecycle audit without PHI, secrets or paths', async () => {
    const ctx = track(setup())
    const job = await ctx.manager.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    await waitForRunHandle(ctx.executor, 0)
    ctx.executor.completeRun(0, {
      error: {
        code: 'ANALYSIS_ERROR',
        message: `failed reading ${ctx.sourcePath} token=SECRET-TOKEN annotation=blink-secret`
      },
      exitCode: 1
    })
    const failed = await ctx.manager.waitForTerminal(job.jobId)
    expect(failed.status).toBe('failed')
    expect(failed.error?.message).not.toContain(ctx.sourcePath)
    expect(failed.error?.message).not.toContain('SECRET-TOKEN')
    expect(failed.error?.message).not.toContain('blink-secret')
    const serialized = auditJson(ctx.root)
    expect(serialized).not.toContain(ctx.sourcePath)
    expect(serialized).not.toContain('SECRET-TOKEN')
    expect(serialized).not.toContain('blink-secret')
    expect(serialized).not.toContain('annotation')
    for (const entry of auditEvents(ctx.root)) {
      expect(typeof entry.timestamp).toBe('string')
      expect(typeof entry.event).toBe('string')
    }
  })

  it('reconciles a published run with missing completed audit using recovered:true idempotently', async () => {
    const ctx = track(setup())
    // Build a run by publishing staging directly, without completed audit.
    const runId = 'recovered-run-1'
    const jobId = 'recovered-job-1'
    const created = ctx.store.createStagingDirectory(runId, jobId)
    const fifBytes = Buffer.from('recovered-fif-bytes')
    writeFileSync(join(created.stagingDir, 'derived.fif'), fifBytes)
    const manifest = makeManifest(runId, jobId, ctx.recipe, sha256(fifBytes), fifBytes.length)
    const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8')
    writeFileSync(join(created.stagingDir, 'manifest.json'), manifestBytes)
    ctx.store.publishStaging(runId)
    const runManifestPath = join(ctx.root, 'eeg-analysis', 'runs', runId, 'manifest.json')
    const before = readFileSync(runManifestPath)
    const auditBefore = auditEvents(ctx.root).filter((e) => e.event === 'eeg_analysis_job_completed')
    expect(auditBefore).toHaveLength(0)

    const manager2 = new AnalysisJobManager({
      dataRoot: ctx.root,
      workspaceRoot: ctx.workspace,
      projectRoot: ctx.projectRoot,
      getConfiguredPythonPath: () => null,
      appVersion: '0.2.4',
      executor: new FakeExecutor(),
      runtimeChecker: ctx.runtimeChecker,
      skipStartupMaintenance: true
    })
    const reconcile1 = await manager2.ready()
    expect(reconcile1.recovered).toContain(runId)
    const recoveredEntries = auditEvents(ctx.root).filter(
      (e) => e.event === 'eeg_analysis_job_completed' && e.run_id === runId
    )
    expect(recoveredEntries).toHaveLength(1)
    expect(recoveredEntries[0].recovered).toBe(true)
    expect(recoveredEntries[0].manifest_sha256).toBe(sha256(manifestBytes))
    expect(Array.isArray(recoveredEntries[0].artifacts)).toBe(true)
    expect(readFileSync(runManifestPath).equals(before)).toBe(true)

    // Repeat startup reconciliation: must be idempotent by run_id/manifest_sha256.
    const manager3 = new AnalysisJobManager({
      dataRoot: ctx.root,
      workspaceRoot: ctx.workspace,
      projectRoot: ctx.projectRoot,
      getConfiguredPythonPath: () => null,
      appVersion: '0.2.4',
      executor: new FakeExecutor(),
      runtimeChecker: ctx.runtimeChecker,
      skipStartupMaintenance: true
    })
    const reconcile2 = await manager3.ready()
    expect(reconcile2.recovered).not.toContain(runId)
    expect(
      auditEvents(ctx.root).filter(
        (e) => e.event === 'eeg_analysis_job_completed' && e.run_id === runId
      )
    ).toHaveLength(1)
  })

  it('startup recovery does not backfill incomplete/invalid runs and lists loadable runs only', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-analysis-recovery-'))
    cleanupDirs.push(root)
    const audit = new AnalysisAuditLogger({ dataRoot: root })
    const store = new AnalysisRunStore({ dataRoot: root, auditLogger: audit })
    // invalid run: missing manifest / tampered artifact
    const invalidDir = join(root, 'eeg-analysis', 'runs', 'invalid-run')
    mkdirSync(invalidDir, { recursive: true })
    writeFileSync(join(invalidDir, 'manifest.json'), '{not json')
    const sourcePath = join(root, 'source.edf')
    writeFileSync(sourcePath, 'bytes')
    const recipe = makeRecipe(sha256('bytes'))
    const created = store.createStagingDirectory('tampered-run', 'job-t')
    const fif = Buffer.from('fif')
    writeFileSync(join(created.stagingDir, 'derived.fif'), fif)
    const manifest = makeManifest('tampered-run', 'job-t', recipe, sha256(fif), fif.length)
    writeFileSync(join(created.stagingDir, 'manifest.json'), JSON.stringify(manifest))
    store.publishStaging('tampered-run')
    writeFileSync(join(root, 'eeg-analysis', 'runs', 'tampered-run', 'derived.fif'), 'tampered-fif')
    const result = await store.reconcileRuns()
    expect(result.valid).not.toContain('invalid-run')
    expect(result.valid).not.toContain('tampered-run')
    expect(result.invalid.some((entry) => entry.runId === 'invalid-run')).toBe(true)
    expect(result.invalid.some((entry) => entry.runId === 'tampered-run')).toBe(true)
    expect(audit.listEntries().filter((e) => e.event === 'eeg_analysis_job_completed')).toHaveLength(0)
    const list = store.listRuns()
    expect(list.every((entry) => entry.valid === false && entry.loadable === false)).toBe(true)
    expect(() => store.getVerifiedRunResult('tampered-run')).toThrow()
    expect(() => store.getVerifiedRunResult('invalid-run')).toThrow()
  })
})

describe('Analysis worker termination contract and preview separation', () => {
  it('terminates POSIX worker process group with stdin close, SIGTERM then SIGKILL', async () => {
    const calls: string[] = []
    let exited = false
    const handle: WorkerProcessHandle = {
      pid: 12345,
      get hasExited() {
        return exited
      },
      writeLine: () => {},
      closeStdin: () => {
        calls.push('close-stdin')
      },
      onMessage: () => () => {},
      onExit: () => () => {},
      onStderr: () => () => {},
      waitForExit: async (timeoutMs: number) => {
        calls.push(`wait:${timeoutMs}`)
        return exited
      },
      isAlive: () => !exited,
      killProcess: (signal) => {
        calls.push(`kill-process:${signal ?? 'default'}`)
        exited = true
      }
    }
    const killSignals: string[] = []
    await terminateWorkerProcess(handle, {
      graceMs: 100,
      killWaitMs: 50,
      platform: 'linux',
      killProcessGroup: (pid, signal) => {
        calls.push(`group:${pid}:${signal}`)
        killSignals.push(signal)
        if (signal === 'SIGKILL') exited = true
      }
    })
    expect(calls[0]).toBe('close-stdin')
    expect(calls).toContain('wait:100')
    expect(calls).toContain('group:12345:SIGTERM')
    expect(killSignals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(exited).toBe(true)
  })

  it('terminates Windows worker tree via taskkill after stdin close grace timeout', async () => {
    const calls: string[] = []
    let exited = false
    const handle: WorkerProcessHandle = {
      pid: 54321,
      get hasExited() {
        return exited
      },
      writeLine: () => {},
      closeStdin: () => {
        calls.push('close-stdin')
      },
      onMessage: () => () => {},
      onExit: () => () => {},
      onStderr: () => () => {},
      waitForExit: async (timeoutMs: number) => {
        calls.push(`wait:${timeoutMs}`)
        return exited
      },
      isAlive: () => !exited,
      killProcess: () => {
        calls.push('kill-process')
        exited = true
      }
    }
    const groupCalls: string[] = []
    await terminateWorkerProcess(handle, {
      graceMs: 120,
      killWaitMs: 40,
      platform: 'win32',
      killProcessGroup: (pid, signal) => groupCalls.push(`${pid}:${signal}`),
      taskkillTree: async (pid) => {
        calls.push(`taskkill:${pid}`)
        exited = true
      }
    })
    expect(calls).toEqual(['close-stdin', 'wait:120', 'taskkill:54321', 'wait:40'])
    expect(groupCalls).toEqual([])
  })

  it('termination is idempotent when worker already exited', async () => {
    const calls: string[] = []
    const handle: WorkerProcessHandle = {
      pid: 77,
      hasExited: true,
      writeLine: () => {},
      closeStdin: () => calls.push('close'),
      onMessage: () => () => {},
      onExit: () => () => {},
      onStderr: () => () => {},
      waitForExit: async () => true,
      isAlive: () => false,
      killProcess: () => calls.push('kill')
    }
    await terminateWorkerProcess(handle, {
      graceMs: 10,
      platform: 'linux',
      killProcessGroup: () => calls.push('group')
    })
    await terminateWorkerProcess(handle, { graceMs: 10, platform: 'linux' })
    expect(calls).toEqual([])
  })

  it('preview is separate from formal job history and has no audit or staging output', async () => {
    const ctx = track(setup())
    const service = new AnalysisService({
      dataRoot: ctx.root,
      workspaceRoot: ctx.workspace,
      projectRoot: ctx.projectRoot,
      getConfiguredPythonPath: () => null,
      env: {},
      appVersion: '0.2.4',
      runtimeChecker: ctx.runtimeChecker,
      executor: ctx.executor,
      skipStartupMaintenance: true,
      scheduleTimeout: ctx.scheduler.schedule
    })
    const promise = service.preview({
      sourcePath: ctx.sourcePath,
      recipe: ctx.recipe,
      targetRange: { t0: 0.5, t1: 1.5 }
    })
    await waitFor(() => ctx.executor.handles.length === 1, 'preview handle')
    const handle = ctx.executor.handles[0]
    await waitFor(() => handle.messageListeners.size > 0 && handle.exitListeners.size > 0, 'preview listeners')
    expect(handle.request.kind).toBe('preview')
    expect(existsSync(join(ctx.root, 'eeg-analysis'))).toBe(false)
    const previewResult = {
      kind: 'preview',
      formal: false,
      is_formal: false,
      preview: true,
      recipe: ctx.recipe,
      recipe_sha256: 'b'.repeat(64),
      input_sha256: ctx.inputSha,
      sfreq: 128,
      target_range: { t0: 0.5, t1: 1.5 },
      read_range: { t0: 0, t1: 2 },
      padding_before_samples: 64,
      padding_after_samples: 64,
      boundary_limited: false,
      boundary_sides: [],
      channels: [{ name: 'Fz', type: 'eeg', unit: 'µV', samples: [0, 1] }]
    }
    handle.emitMessage({
      type: 'result',
      kind: 'preview',
      operation_id: String(handle.request.operation_id),
      result: previewResult
    })
    handle.emitExit({ code: 0, signal: null })
    const result = await promise
    expect(result.formal).toBe(false)
    expect(result.recipe_sha256).toBe('b'.repeat(64))
    expect(service.listJobs()).toHaveLength(0)
    expect(service.listRuns()).toHaveLength(0)
    expect(auditEvents(ctx.root).some((entry) => entry.event === 'eeg_analysis_job_completed')).toBe(false)
    expect(existsSync(join(ctx.root, 'eeg-analysis'))).toBe(false)
    await service.dispose()
  })

  it('service dispose terminates active preview and rejects pending preview', async () => {
    const ctx = track(setup())
    const service = new AnalysisService({
      dataRoot: ctx.root,
      workspaceRoot: ctx.workspace,
      projectRoot: ctx.projectRoot,
      getConfiguredPythonPath: () => null,
      env: {},
      appVersion: '0.2.4',
      runtimeChecker: ctx.runtimeChecker,
      executor: ctx.executor,
      skipStartupMaintenance: true,
      scheduleTimeout: ctx.scheduler.schedule
    })
    const promise = service.preview({
      sourcePath: ctx.sourcePath,
      recipe: ctx.recipe,
      targetRange: { t0: 0, t1: 1 }
    })
    await waitFor(() => ctx.executor.handles.length === 1, 'preview handle')
    const handle = ctx.executor.handles[0]
    await waitFor(() => handle.messageListeners.size > 0, 'preview listener')
    await service.dispose()
    await expect(promise).rejects.toMatchObject({ code: 'ANALYSIS_DISPOSED' })
    expect(ctx.executor.terminateCalls.length).toBeGreaterThan(0)
  })
})

describe('Analysis packaged runtime, python resolution and resources', () => {
  it('includes backend/eeg_analysis and bundled Python runtime in electron-builder extraResources without .venv', () => {
    const root = process.cwd()
    const builder = readFileSync(join(root, 'electron-builder.yml'), 'utf8')
    expect(builder).toContain('from: backend/eeg_analysis')
    expect(builder).toMatch(/to: backend\/eeg_analysis/)
    expect(builder).toContain('from: build/bundled-python')
    expect(builder).toMatch(/to: python/)
    expect(builder).not.toMatch(/from:\s*\.venv/)
  })

  it('adds no new runtime dependencies to package or requirements files', () => {
    const root = process.cwd()
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
    }
    expect(Object.keys(pkg.dependencies).sort()).toEqual([
      'dcmjs',
      'dcmjs-dimse',
      'dcmjs-imaging',
      'dicom-parser',
      'electron-updater',
      'lucide-react',
      'react',
      'react-dom',
      'yaml',
      'zustand'
    ])
    const lock = readFileSync(join(root, 'package-lock.json'), 'utf8')
    for (const forbidden of ['scikit-learn', 'mne-connectivity', 'pyvista']) {
      expect(JSON.stringify(pkg)).not.toContain(forbidden)
      expect(lock).not.toContain(forbidden)
      expect(readFileSync(join(root, 'backend', 'requirements.txt'), 'utf8')).not.toContain(forbidden)
      expect(readFileSync(join(root, 'backend', 'requirements-server.txt'), 'utf8')).not.toContain(forbidden)
    }
    expect(readFileSync(join(root, 'backend', 'requirements.txt'), 'utf8')).not.toContain('h5py')
    expect(JSON.stringify(pkg)).not.toContain('h5py')
    expect(readFileSync(join(root, 'backend', 'requirements.txt'), 'utf8')).not.toContain('matplotlib')
  })

  it('resolves packaged analysis resources and workspace venv fallback paths', () => {
    const paths = resolveAnalysisPaths({
      isPackaged: true,
      appPath: '/app/src',
      resourcesPath: '/app/resources',
      env: {},
      workspaceRoot: '/workspace/mia'
    })
    expect(paths.projectRoot).toBe('/app/resources')
    expect(paths.workerModule).toContain(join('backend', 'eeg_analysis', 'worker.py'))
    expect(paths.venvRoots).toEqual(['/workspace/mia'])
  })

  it('reports missing Python, missing MNE/NumPy/SciPy packages with guidance and does not spawn worker', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-analysis-packaged-'))
    cleanupDirs.push(root)
    const projectRoot = join(root, 'resources')
    mkdirSync(projectRoot, { recursive: true })
    const sourcePath = join(root, 'source.edf')
    writeFileSync(sourcePath, 'packaged-source')
    const recipe = makeRecipe(sha256('packaged-source'))
    const executor = new FakeExecutor()

    const noPythonChecker = new AnalysisRuntimeChecker({
      getConfiguredPythonPath: () => null,
      projectRoot,
      env: { PATH: '' },
      appVersion: '0.2.4',
      isExecutableFile: () => false,
      resolvePythonImpl: (options) =>
        resolvePython({
          ...options,
          isExecutableFile: () => false,
          env: { PATH: '' }
        })
    })
    const manager = new AnalysisJobManager({
      dataRoot: join(root, 'data'),
      workspaceRoot: root,
      projectRoot,
      getConfiguredPythonPath: () => null,
      env: { PATH: '' },
      appVersion: '0.2.4',
      runtimeChecker: noPythonChecker,
      executor,
      skipStartupMaintenance: true,
      scheduleTimeout: new FakeScheduler().schedule
    })
    const status = await manager.getRuntimeStatus()
    expect(status.available).toBe(false)
    expect(status.code).toBe('PYTHON_NOT_FOUND')
    expect(status.message).toContain('Python')
    expect(status.guidance).toContain('MIA_PYTHON')
    await expect(manager.startJob({ sourcePath, recipe })).rejects.toMatchObject({ code: 'PYTHON_NOT_FOUND' })
    expect(executor.spawnSpy).not.toHaveBeenCalled()
    expect(existsSync(join(root, 'data', 'eeg-analysis', 'staging'))).toBe(false)

    for (const missingPkg of ['mne', 'numpy', 'scipy'] as const) {
      const checker = new AnalysisRuntimeChecker({
        getConfiguredPythonPath: () => null,
        projectRoot,
        env: {},
        appVersion: '0.2.4',
        resolvePythonImpl: () => ({ ok: true, path: '/fake/python', source: 'setting', skipped: [] }),
        runProbe: async () => ({
          python: '3.11.18',
          mne: missingPkg === 'mne' ? null : '1.13.2',
          numpy: missingPkg === 'numpy' ? null : '2.4.6',
          scipy: missingPkg === 'scipy' ? null : '1.17.1',
          matplotlib: '3.11.2'
        })
      })
      const pkgManager = new AnalysisJobManager({
        dataRoot: join(root, `data-${missingPkg}`),
        workspaceRoot: root,
        projectRoot,
        getConfiguredPythonPath: () => null,
        env: {},
        appVersion: '0.2.4',
        runtimeChecker: checker,
        executor,
        skipStartupMaintenance: true,
        scheduleTimeout: new FakeScheduler().schedule
      })
      const pkgStatus = await pkgManager.getRuntimeStatus()
      expect(pkgStatus.code).toBe('RUNTIME_PACKAGES_MISSING')
      expect(pkgStatus.message).toContain(missingPkg)
      expect(pkgStatus.guidance).toBeTruthy()
      await expect(pkgManager.startJob({ sourcePath, recipe })).rejects.toMatchObject({
        code: 'RUNTIME_PACKAGES_MISSING'
      })
      expect(executor.spawnSpy).not.toHaveBeenCalled()
      expect(existsSync(join(root, `data-${missingPkg}`, 'eeg-analysis', 'staging'))).toBe(false)
    }
  })

  it('exposes runtime unavailable errors through IPC as structured Results without stack or paths', async () => {
    const ctx = track(setup())
    const service = new AnalysisService({
      dataRoot: ctx.root,
      workspaceRoot: ctx.workspace,
      projectRoot: ctx.projectRoot,
      getConfiguredPythonPath: () => null,
      env: {},
      appVersion: '0.2.4',
      runtimeChecker: new AnalysisRuntimeChecker({
        getConfiguredPythonPath: () => null,
        projectRoot: ctx.projectRoot,
        env: {},
        appVersion: '0.2.4',
        resolvePythonImpl: () => ({ ok: false, message: 'no python', skipped: [], candidates: [] })
      }),
      executor: ctx.executor,
      skipStartupMaintenance: true
    })
    const runtime = await service.getRuntimeStatus()
    expect(runtime.available).toBe(false)
    expect(runtime.code).toBe('PYTHON_NOT_FOUND')
    await expect(
      service.startJob({ sourcePath: ctx.sourcePath, recipe: ctx.recipe })
    ).rejects.toMatchObject({ code: 'PYTHON_NOT_FOUND' })
    await ctx.executor.spawnSpy.mock.results
    expect(ctx.executor.spawnSpy).not.toHaveBeenCalled()
  })
})

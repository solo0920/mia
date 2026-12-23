import {
  canTransitionAnalysisJob,
  isAnalysisRecord,
  isSha256Hex,
  isSafeAnalysisSegment,
  sanitizeAnalysisMessage,
  validateAnalysisStartJobRequest,
  type AnalysisArtifact,
  type AnalysisJob,
  type AnalysisJobError,
  type AnalysisJobEvent,
  type AnalysisJobStatus,
  type AnalysisRunManifest,
  type AnalysisRuntimeStatus
} from '../../shared/analysis'
import { AnalysisAuditLogger } from './audit'
import { AnalysisRunStore, RunStoreError, type StagingOwner } from './run-store'
import {
  AnalysisRuntimeChecker,
  NodeWorkerExecutor,
  type AnalysisWorkerExecutor,
  type WorkerExitInfo,
  type WorkerProcessHandle
} from './worker-executor'

export class AnalysisServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(sanitizeAnalysisMessage(message))
    this.name = 'AnalysisServiceError'
  }
}

export function normalizeAnalysisError(err: unknown): AnalysisServiceError {
  if (err instanceof AnalysisServiceError) return err
  if (err instanceof RunStoreError) return new AnalysisServiceError(err.code, err.message)
  if (err && typeof err === 'object') {
    const coded = err as { code?: unknown; message?: unknown }
    const code =
      typeof coded.code === 'string' && /^[A-Z0-9_]+$/.test(coded.code)
        ? coded.code
        : 'ANALYSIS_ERROR'
    const message =
      typeof coded.message === 'string' && coded.message.trim() !== ''
        ? coded.message
        : '分析操作失敗'
    return new AnalysisServiceError(code, message)
  }
  if (typeof err === 'string' && err.trim() !== '') {
    return new AnalysisServiceError('ANALYSIS_ERROR', err)
  }
  return new AnalysisServiceError('ANALYSIS_ERROR', '分析操作失敗')
}

export class JobDecisionLock {
  private locked = false
  private holder: string | null = null
  private lockCount = 0

  get isLocked(): boolean {
    return this.locked
  }

  get currentHolder(): string | null {
    return this.holder
  }

  runExclusive<T>(holder: string, operation: () => T): T {
    if (this.locked) {
      throw new AnalysisServiceError('DECISION_LOCKED', 'Job 決策正在進行中')
    }
    this.locked = true
    this.holder = holder
    this.lockCount += 1
    try {
      return operation()
    } finally {
      this.locked = false
      this.holder = null
    }
  }
}

export interface AnalysisJobHooks {
  afterStagingCreated?: (context: { job: AnalysisJob; stagingDir: string }) => void | Promise<void>
  afterWorkerExit?: (context: {
    job: AnalysisJob
    stagingDir: string
    workerResult: Record<string, unknown>
  }) => void | Promise<void>
  duringValidation?: (context: { job: AnalysisJob; stagingDir: string }) => void | Promise<void>
  afterManifestRead?: (context: { job: AnalysisJob; stagingDir: string }) => void | Promise<void>
  afterArtifactsVerified?: (context: { job: AnalysisJob; stagingDir: string }) => void | Promise<void>
  beforePublishDecision?: (context: { job: AnalysisJob; stagingDir: string }) => void
}

export interface AnalysisJobManagerOptions {
  dataRoot: string
  workspaceRoot: string
  projectRoot: string
  getConfiguredPythonPath: () => string | null
  env?: NodeJS.ProcessEnv
  venvRoots?: string[]
  appVersion: string
  isPackaged?: boolean
  platform?: NodeJS.Platform
  jobTimeoutMs?: number
  terminateGraceMs?: number
  runtimeChecker?: AnalysisRuntimeChecker
  executor?: AnalysisWorkerExecutor
  runStore?: AnalysisRunStore
  auditLogger?: AnalysisAuditLogger
  now?: () => Date
  randomId?: () => string
  hooks?: AnalysisJobHooks
  skipStartupMaintenance?: boolean
  hashFile?: (path: string) => Promise<string>
  scheduleTimeout?: (callback: () => void, ms: number) => () => void
  log?: (event: string, meta?: Record<string, unknown>) => void
}

interface RuntimeJobState {
  cancelRequested: boolean
  cancelReason: string | null
  timeoutTriggered: boolean
  timeoutTimer: (() => void) | null
  handle: WorkerProcessHandle | null
  operationId: string | null
  result: Record<string, unknown> | null
  errorMessage: AnalysisJobError | null
  protocolError: AnalysisJobError | null
  terminationStarted: boolean
  terminationError: unknown
  cleanupAudited: boolean
}

export type AnalysisWorkerMessage =
  | { type: 'progress'; phase: string; percent: number; message?: string; operationId?: string }
  | { type: 'result'; kind: string; result: Record<string, unknown>; jobId?: string; runId?: string }
  | { type: 'error'; error: AnalysisJobError; operationId?: string }

export function validateWorkerMessage(raw: unknown): { ok: true; message: AnalysisWorkerMessage } | { ok: false; error: AnalysisJobError } {
  if (!isAnalysisRecord(raw)) {
    return { ok: false, error: { code: 'WORKER_PROTOCOL_ERROR', message: 'worker 訊息不是 JSON 物件' } }
  }
  const allowed = new Set([
    'type',
    'operation_id',
    'kind',
    'phase',
    'percent',
    'message',
    'job_id',
    'run_id',
    'result',
    'error'
  ])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      return { ok: false, error: { code: 'WORKER_PROTOCOL_ERROR', message: 'worker 訊息含未知欄位' } }
    }
  }
  if (typeof raw.operation_id !== 'undefined' && typeof raw.operation_id !== 'string') {
    return { ok: false, error: { code: 'WORKER_PROTOCOL_ERROR', message: 'worker operation_id 無效' } }
  }
  if (raw.type === 'progress') {
    if (
      typeof raw.phase !== 'string' ||
      raw.phase.trim() === '' ||
      typeof raw.percent !== 'number' ||
      !Number.isFinite(raw.percent) ||
      raw.percent < 0 ||
      raw.percent > 100
    ) {
      return { ok: false, error: { code: 'WORKER_PROTOCOL_ERROR', message: 'worker progress 訊息無效' } }
    }
    if (raw.message !== undefined && typeof raw.message !== 'string') {
      return { ok: false, error: { code: 'WORKER_PROTOCOL_ERROR', message: 'worker progress message 無效' } }
    }
    return {
      ok: true,
      message: {
        type: 'progress',
        phase: raw.phase,
        percent: raw.percent,
        ...(typeof raw.message === 'string' ? { message: sanitizeAnalysisMessage(raw.message) } : {}),
        ...(typeof raw.operation_id === 'string' ? { operationId: raw.operation_id } : {})
      }
    }
  }
  if (raw.type === 'result') {
    if (
      (raw.kind !== 'run' &&
        raw.kind !== 'preview' &&
        raw.kind !== 'foundation' &&
        raw.kind !== 'external_validation') ||
      !isAnalysisRecord(raw.result)
    ) {
      return { ok: false, error: { code: 'WORKER_PROTOCOL_ERROR', message: 'worker result 訊息無效' } }
    }
    return {
      ok: true,
      message: {
        type: 'result',
        kind: raw.kind,
        result: raw.result,
        ...(typeof raw.job_id === 'string' ? { jobId: raw.job_id } : {}),
        ...(typeof raw.run_id === 'string' ? { runId: raw.run_id } : {}),
        ...(typeof raw.operation_id === 'string' ? { operationId: raw.operation_id } : {})
      }
    }
  }
  if (raw.type === 'error') {
    if (
      !isAnalysisRecord(raw.error) ||
      typeof raw.error.code !== 'string' ||
      raw.error.code.trim() === '' ||
      typeof raw.error.message !== 'string'
    ) {
      return { ok: false, error: { code: 'WORKER_PROTOCOL_ERROR', message: 'worker error 訊息無效' } }
    }
    return {
      ok: true,
      message: {
        type: 'error',
        error: {
          code: /^[A-Z0-9_]+$/.test(raw.error.code) ? raw.error.code : 'ANALYSIS_ERROR',
          message: sanitizeAnalysisMessage(raw.error.message)
        },
        ...(typeof raw.operation_id === 'string' ? { operationId: raw.operation_id } : {})
      }
    }
  }
  return { ok: false, error: { code: 'WORKER_PROTOCOL_ERROR', message: '未知的 worker 訊息類型' } }
}

function cloneJob(job: AnalysisJob): AnalysisJob {
  return JSON.parse(JSON.stringify(job)) as AnalysisJob
}

function defaultRandomId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function durationBetween(start: string | null, end: string | null): number | null {
  if (!start || !end) return null
  const startMs = Date.parse(start)
  const endMs = Date.parse(end)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null
  return Math.max(0, endMs - startMs)
}

export class AnalysisJobManager {
  readonly dataRoot: string
  readonly workspaceRoot: string
  readonly projectRoot: string
  readonly appVersion: string
  readonly runStore: AnalysisRunStore
  readonly auditLogger: AnalysisAuditLogger
  readonly runtimeChecker: AnalysisRuntimeChecker
  readonly executor: AnalysisWorkerExecutor
  readonly jobTimeoutMs: number
  readonly terminateGraceMs: number

  private readonly jobs = new Map<string, AnalysisJob>()
  private readonly queue: string[] = []
  private readonly listeners = new Set<(event: AnalysisJobEvent) => void>()
  private readonly runtimeStates = new Map<string, RuntimeJobState>()
  private readonly timeoutOverrides = new Map<string, number>()
  private readonly decisionLocks = new Map<string, JobDecisionLock>()
  private activeJobId: string | null = null
  private activeJobPromise: Promise<void> | null = null
  private disposed = false
  private maintenancePromise: Promise<{
    cleaned: string[]
    kept: string[]
    recovered: string[]
    invalid: Array<{ runId: string; errorCode: string; errorMessage: string }>
  }> | null = null
  private readonly now: () => Date
  private readonly randomId: () => string
  private readonly hashFile: (path: string) => Promise<string>
  private readonly hooks: AnalysisJobHooks

  constructor(private readonly options: AnalysisJobManagerOptions) {
    this.dataRoot = options.dataRoot
    this.workspaceRoot = options.workspaceRoot
    this.projectRoot = options.projectRoot
    this.appVersion = options.appVersion
    this.now = options.now ?? (() => new Date())
    this.randomId = options.randomId ?? defaultRandomId
    this.jobTimeoutMs = options.jobTimeoutMs ?? 300_000
    this.terminateGraceMs = options.terminateGraceMs ?? 2_000
    this.hooks = options.hooks ?? {}
    this.auditLogger =
      options.auditLogger ??
      new AnalysisAuditLogger({ dataRoot: options.dataRoot, now: this.now })
    this.runStore =
      options.runStore ??
      new AnalysisRunStore({
        dataRoot: options.dataRoot,
        auditLogger: this.auditLogger,
        now: this.now,
        platform: options.platform
      })
    this.runtimeChecker =
      options.runtimeChecker ??
      new AnalysisRuntimeChecker({
        getConfiguredPythonPath: options.getConfiguredPythonPath,
        projectRoot: options.projectRoot,
        venvRoots: options.venvRoots,
        env: options.env,
        appVersion: options.appVersion,
        platform: options.platform
      })
    this.executor =
      options.executor ??
      new NodeWorkerExecutor({
        env: options.env,
        platform: options.platform,
        terminateGraceMs: this.terminateGraceMs,
        log: options.log
      })
    this.hashFile = options.hashFile ?? ((path: string) => this.runStore.hashFile(path))
    if (!options.skipStartupMaintenance) {
      this.maintenancePromise = Promise.resolve().then(() => this.runStartupMaintenance())
    }
  }

  private nowIso(): string {
    return this.now().toISOString()
  }

  private log(event: string, meta: Record<string, unknown> = {}): void {
    try {
      this.options.log?.(event, meta)
    } catch {
      /* ignore */
    }
  }

  private emitJob(job: AnalysisJob): void {
    const snapshot = cloneJob(job)
    const event: AnalysisJobEvent = { type: 'job', job: snapshot }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        /* ignore listener errors */
      }
    }
  }

  onJobEvent(listener: (event: AnalysisJobEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async ready(): Promise<{
    cleaned: string[]
    kept: string[]
    recovered: string[]
    invalid: Array<{ runId: string; errorCode: string; errorMessage: string }>
  }> {
    if (!this.maintenancePromise) {
      this.maintenancePromise = Promise.resolve().then(() => this.runStartupMaintenance())
    }
    return this.maintenancePromise
  }

  async runStartupMaintenance(): Promise<{
    cleaned: string[]
    kept: string[]
    recovered: string[]
    invalid: Array<{ runId: string; errorCode: string; errorMessage: string }>
  }> {
    const active = new Set<string>()
    if (this.activeJobId) {
      const job = this.jobs.get(this.activeJobId)
      if (job) active.add(job.runId)
    }
    const stale = await this.runStore.cleanupStaleStaging(active)
    const reconcile = await this.runStore.reconcileRuns()
    return {
      cleaned: stale.cleaned,
      kept: stale.kept,
      recovered: reconcile.recovered,
      invalid: reconcile.invalid
    }
  }

  private lockFor(jobId: string): JobDecisionLock {
    let lock = this.decisionLocks.get(jobId)
    if (!lock) {
      lock = new JobDecisionLock()
      this.decisionLocks.set(jobId, lock)
    }
    return lock
  }

  private ensureRuntimeState(jobId: string): RuntimeJobState {
    let state = this.runtimeStates.get(jobId)
    if (!state) {
      state = {
        cancelRequested: false,
        cancelReason: null,
        timeoutTriggered: false,
        timeoutTimer: null,
        handle: null,
        operationId: null,
        result: null,
        errorMessage: null,
        protocolError: null,
        terminationStarted: false,
        terminationError: null,
        cleanupAudited: false
      }
      this.runtimeStates.set(jobId, state)
    }
    return state
  }

  private transition(job: AnalysisJob, next: AnalysisJobStatus): void {
    if (job.status === next) return
    if (!canTransitionAnalysisJob(job.status, next)) {
      throw new AnalysisServiceError(
        'INVALID_JOB_TRANSITION',
        `不合法的 Job 狀態轉移：${job.status} → ${next}`
      )
    }
    job.status = next
    job.updatedAt = this.nowIso()
  }

  private clearTimer(state: RuntimeJobState): void {
    if (state.timeoutTimer) {
      state.timeoutTimer()
      state.timeoutTimer = null
    }
  }

  private cleanupStagingForJob(job: AnalysisJob, state: RuntimeJobState, reason: string): void {
    if (!job.stagedDir) return
    if (state.cleanupAudited) return
    state.cleanupAudited = true
    let cleaned = false
    try {
      cleaned = this.runStore.cleanupStaging(job.stagedDir, reason, {
        runId: job.runId,
        jobId: job.jobId,
        audit: false
      })
    } catch {
      cleaned = false
    }
    this.auditLogger.record('eeg_analysis_staging_cleaned', {
      run_id: job.runId,
      job_id: job.jobId,
      status: 'cleaned',
      reason,
      staging_cleaned: true,
      cleaned
    })
  }

  private finishCancelled(job: AnalysisJob, state: RuntimeJobState, reason: string): void {
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') return
    if (job.status === 'publishing') return
    if (job.status === 'running') {
      this.transition(job, 'cancelling')
    }
    this.clearTimer(state)
    job.progress = { phase: 'cancelled', percent: job.progress?.percent ?? 0 }
    job.error = null
    job.finishedAt = this.nowIso()
    job.updatedAt = job.finishedAt
    job.durationMs = durationBetween(job.startedAt, job.finishedAt)
    try {
      this.cleanupStagingForJob(job, state, reason)
      if (job.status === 'cancelling' || job.status === 'queued') this.transition(job, 'cancelled')
    } catch {
      /* staging cleanup must not resurrect a terminal state */
    }
    this.auditLogger.record('eeg_analysis_job_cancelled', {
      job_id: job.jobId,
      run_id: job.runId,
      recipe_sha256: job.recipeSha256,
      input_sha256: job.inputSha256,
      status: 'cancelled',
      reason,
      duration_ms: job.durationMs
    })
    this.emitJob(job)
  }

  private finishFailed(
    job: AnalysisJob,
    state: RuntimeJobState,
    error: AnalysisJobError,
    options: { timeout?: boolean; reason?: string } = {}
  ): void {
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') return
    this.clearTimer(state)
    const safeError: AnalysisJobError = {
      code: error.code || 'ANALYSIS_ERROR',
      message: sanitizeAnalysisMessage(error.message || '分析失敗')
    }
    job.error = safeError
    job.progress = { phase: 'failed', percent: job.progress?.percent ?? 0 }
    job.finishedAt = this.nowIso()
    job.updatedAt = job.finishedAt
    job.durationMs = durationBetween(job.startedAt, job.finishedAt)
    const reason = options.reason ?? safeError.code.toLowerCase()
    try {
      this.transition(job, 'failed')
    } catch {
      /* should already be terminal */
    }
    this.cleanupStagingForJob(job, state, reason)
    if (state.timeoutTimer) this.clearTimer(state)
    if (options.timeout) {
      this.auditLogger.record('eeg_analysis_job_timeout', {
        job_id: job.jobId,
        run_id: job.runId,
        recipe_sha256: job.recipeSha256,
        input_sha256: job.inputSha256,
        status: 'failed',
        reason: 'timeout',
        error_code: safeError.code,
        duration_ms: job.durationMs
      })
    } else {
      this.auditLogger.record('eeg_analysis_job_failed', {
        job_id: job.jobId,
        run_id: job.runId,
        recipe_sha256: job.recipeSha256,
        input_sha256: job.inputSha256,
        status: 'failed',
        reason,
        error_code: safeError.code,
        duration_ms: job.durationMs
      })
    }
    this.log('analysis_job_failed', {
      job_id: job.jobId,
      code: safeError.code,
      timeout: Boolean(options.timeout)
    })
    this.emitJob(job)
  }

  async getRuntimeStatus(force = false): Promise<AnalysisRuntimeStatus> {
    if (!force) {
      const cached = this.runtimeChecker.getStatus()
      if (cached && cached.state !== 'unknown') return cached
    }
    return this.runtimeChecker.check()
  }

  async startJob(rawRequest: unknown): Promise<AnalysisJob> {
    if (this.disposed) {
      throw new AnalysisServiceError('ANALYSIS_DISPOSED', '分析服務已關閉')
    }
    const validation = validateAnalysisStartJobRequest(rawRequest)
    if (!validation.ok) {
      throw new AnalysisServiceError(
        'VALIDATION_ERROR',
        validation.errors.map((error) => error.message).join('；') || '分析請求無效'
      )
    }
    const request = validation.value
    const runtime = await this.getRuntimeStatus()
    if (!runtime.available) {
      throw new AnalysisServiceError(
        runtime.code ?? 'RUNTIME_UNAVAILABLE',
        `${runtime.message ?? '分析執行環境不可用'}${runtime.guidance ? ` ${runtime.guidance}` : ''}`
      )
    }
    if (this.disposed) {
      throw new AnalysisServiceError('ANALYSIS_DISPOSED', '分析服務已關閉')
    }
    let jobId: string
    do {
      jobId = `job-${Date.now().toString(36)}-${this.randomId().replace(/[^A-Za-z0-9]/g, '').slice(0, 10)}`
      if (!isSafeAnalysisSegment(jobId)) jobId = `job-${Math.random().toString(36).slice(2, 12)}`
    } while (this.jobs.has(jobId))
    const runId = this.runStore.newRunId('run')
    const nowIso = this.nowIso()
    const job: AnalysisJob = {
      jobId,
      runId,
      status: 'queued',
      retryOf: request.retryOf ?? null,
      sourcePath: request.sourcePath,
      recipe: request.recipe,
      recipeSha256: null,
      inputSha256: request.recipe.input.sha256,
      progress: { phase: 'queued', percent: 0 },
      createdAt: nowIso,
      startedAt: null,
      finishedAt: null,
      updatedAt: nowIso,
      durationMs: null,
      error: null,
      manifest: null,
      manifestSha256: null,
      artifacts: [],
      stagedDir: null,
      publishedRunId: null
    }
    const state = this.ensureRuntimeState(jobId)
    if (request.timeoutMs !== undefined) {
      // Store override on the job runtime via a hidden property map.
      this.timeoutOverrides.set(jobId, request.timeoutMs)
    }
    this.jobs.set(jobId, job)
    this.queue.push(jobId)
    this.auditLogger.record('eeg_analysis_job_created', {
      job_id: jobId,
      run_id: runId,
      input_sha256: job.inputSha256,
      status: 'queued',
      ...(request.retryOf ? { retry_of: request.retryOf } : {})
    })
    const snapshot = cloneJob(job)
    this.emitJob(job)
    queueMicrotask(() => {
      void this.processQueue()
    })
    void state
    return snapshot
  }

  async retryJob(jobId: unknown): Promise<AnalysisJob> {
    const validation = typeof jobId === 'string' && isSafeAnalysisSegment(jobId)
    if (!validation) throw new AnalysisServiceError('VALIDATION_ERROR', 'jobId 無效')
    const previous = this.jobs.get(jobId as string)
    if (!previous) throw new AnalysisServiceError('JOB_NOT_FOUND', '找不到指定的 Job')
    if (previous.status !== 'failed' && previous.status !== 'cancelled') {
      throw new AnalysisServiceError('JOB_NOT_CANCELLABLE', '只有失敗或取消的 Job 可以重試')
    }
    return this.startJob({
      sourcePath: previous.sourcePath,
      recipe: previous.recipe,
      retryOf: previous.jobId
    })
  }

  getJob(jobId: string): AnalysisJob | null {
    const job = this.jobs.get(jobId)
    return job ? cloneJob(job) : null
  }

  listJobs(): AnalysisJob[] {
    return [...this.jobs.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.jobId.localeCompare(b.jobId))
      .map(cloneJob)
  }

  async cancelJob(jobId: unknown): Promise<{ job: AnalysisJob; accepted: boolean; reason?: string }> {
    if (typeof jobId !== 'string' || !isSafeAnalysisSegment(jobId)) {
      throw new AnalysisServiceError('VALIDATION_ERROR', 'jobId 無效')
    }
    const job = this.jobs.get(jobId)
    if (!job) throw new AnalysisServiceError('JOB_NOT_FOUND', '找不到指定的 Job')
    const state = this.ensureRuntimeState(jobId)
    const lock = this.lockFor(jobId)
    if (job.status === 'publishing') {
      return { job: cloneJob(job), accepted: false, reason: 'PUBLISHING' }
    }
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      return { job: cloneJob(job), accepted: false, reason: 'TERMINAL' }
    }
    if (lock.isLocked) {
      return { job: cloneJob(job), accepted: false, reason: 'DECISION_LOCKED' }
    }
    if (state.timeoutTriggered) {
      return { job: cloneJob(job), accepted: false, reason: 'TIMEOUT' }
    }
    if (job.status === 'queued') {
      const result = lock.runExclusive('cancel-queued', () => {
        if (job.status !== 'queued') {
          return { job: cloneJob(job), accepted: false, reason: 'STATE_CHANGED' }
        }
        state.cancelRequested = true
        state.cancelReason = 'user_cancelled'
        const index = this.queue.indexOf(jobId)
        if (index >= 0) this.queue.splice(index, 1)
        this.finishCancelled(job, state, 'user_cancelled')
        return { job: cloneJob(job), accepted: true }
      })
      return result
    }
    if (job.status === 'cancelling') {
      return { job: cloneJob(job), accepted: true, reason: 'ALREADY_CANCELLING' }
    }
    if (job.status === 'running') {
      const result = lock.runExclusive('cancel-running', () => {
        if (job.status !== 'running') {
          if (job.status === 'cancelling') return { job: cloneJob(job), accepted: true }
          return { job: cloneJob(job), accepted: false, reason: 'STATE_CHANGED' }
        }
        if (state.timeoutTriggered) {
          return { job: cloneJob(job), accepted: false, reason: 'TIMEOUT' }
        }
        state.cancelRequested = true
        state.cancelReason = 'user_cancelled'
        this.clearTimer(state)
        this.transition(job, 'cancelling')
        job.progress = { phase: 'cancelling', percent: job.progress.percent }
        job.updatedAt = this.nowIso()
        this.emitJob(job)
        return { job: cloneJob(job), accepted: true }
      })
      if (result.accepted) {
        void this.terminateActiveHandle(jobId, 'user_cancelled')
      }
      return result
    }
    return { job: cloneJob(job), accepted: false, reason: 'STATE_CHANGED' }
  }

  private async terminateActiveHandle(jobId: string, reason: string): Promise<void> {
    const state = this.runtimeStates.get(jobId)
    if (!state) return
    const handle = state.handle
    if (!handle) return
    if (state.terminationStarted) return
    state.terminationStarted = true
    this.log('analysis_job_terminate_requested', { job_id: jobId, reason })
    try {
      await this.executor.terminate(handle, { graceMs: this.terminateGraceMs })
    } catch (err) {
      state.terminationError = err
      try {
        if (!handle.hasExited) handle.killProcess('SIGKILL')
      } catch {
        /* ignore */
      }
      this.log('analysis_job_terminate_failed', { job_id: jobId, reason })
    }
  }

  private processQueue(): void {
    if (this.disposed || this.activeJobId) return
    while (this.queue.length > 0) {
      const nextId = this.queue.shift() as string
      const job = this.jobs.get(nextId)
      if (!job) continue
      if (job.status !== 'queued') continue
      this.activeJobId = job.jobId
      const state = this.ensureRuntimeState(job.jobId)
      const runPromise = this.runJob(job, state)
      this.activeJobPromise = runPromise
        .catch(() => {
          /* runJob handles failures internally */
        })
        .finally(() => {
          this.clearTimer(state)
          state.handle = null
          if (this.activeJobId === job.jobId) {
            this.activeJobId = null
            this.activeJobPromise = null
          }
          if (!this.disposed) {
            queueMicrotask(() => this.processQueue())
          }
        })
      return
    }
  }

  private async ensureRuntimeForJob(): Promise<
    { ok: true; pythonPath: string } | { ok: false; error: AnalysisJobError }
  > {
    const status = await this.getRuntimeStatus()
    if (!status.available || !status.pythonPath) {
      return {
        ok: false,
        error: {
          code: status.code ?? 'RUNTIME_UNAVAILABLE',
          message: sanitizeAnalysisMessage(
            `${status.message ?? '分析執行環境不可用'}${status.guidance ? ` ${status.guidance}` : ''}`
          )
        }
      }
    }
    return { ok: true, pythonPath: status.pythonPath }
  }

  private stopReason(
    job: AnalysisJob,
    state: RuntimeJobState
  ): 'cancel' | 'timeout' | 'shutdown' | null {
    if (state.timeoutTriggered) return 'timeout'
    if (this.disposed) return 'shutdown'
    if (state.cancelRequested || job.status === 'cancelling') return 'cancel'
    return null
  }

  private handleStop(
    job: AnalysisJob,
    state: RuntimeJobState,
    stop: 'cancel' | 'timeout' | 'shutdown'
  ): void {
    if (stop === 'timeout') {
      this.finishFailed(
        job,
        state,
        { code: 'TIMEOUT', message: '分析工作逾時（timeout）' },
        { timeout: true, reason: 'timeout' }
      )
      return
    }
    const reason = stop === 'shutdown' ? 'shutdown' : state.cancelReason ?? 'user_cancelled'
    this.finishCancelled(job, state, reason)
  }

  private async runJob(job: AnalysisJob, state: RuntimeJobState): Promise<void> {
    let stagedOwner: StagingOwner | null = null
    try {
      this.transition(job, 'running')
      job.startedAt = this.nowIso()
      job.updatedAt = job.startedAt
      job.progress = { phase: 'running', percent: 0 }
      this.emitJob(job)
      const timeoutMs = this.timeoutOverrides.get(job.jobId) ?? this.jobTimeoutMs

      let runtime = await this.ensureRuntimeForJob()
      let stop = this.stopReason(job, state)
      if (stop) {
        this.handleStop(job, state, stop)
        return
      }
      if (!runtime.ok) {
        this.finishFailed(job, state, runtime.error)
        return
      }

      let inputBefore: string
      try {
        inputBefore = await this.hashFile(job.sourcePath)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'INPUT_NOT_FOUND' : 'INPUT_READ_FAILED'
        throw new AnalysisServiceError(code, code === 'INPUT_NOT_FOUND' ? '找不到來源檔案' : '無法讀取來源檔案')
      }
      stop = this.stopReason(job, state)
      if (stop) {
        this.handleStop(job, state, stop)
        return
      }
      if (inputBefore !== job.inputSha256) {
        throw new AnalysisServiceError('INPUT_SHA256_MISMATCH', '來源檔案 SHA-256 與 Recipe 不符')
      }

      const created = this.runStore.createStagingDirectory(job.runId, job.jobId)
      job.stagedDir = created.stagingDir
      // Ensure the staging dir is cleaned up on any subsequent failure.
      state.cleanupAudited = false
      stagedOwner = created.owner
      await this.hooks.afterStagingCreated?.({ job, stagingDir: created.stagingDir })
      stop = this.stopReason(job, state)
      if (stop) {
        this.handleStop(job, state, stop)
        return
      }

      runtime = await this.ensureRuntimeForJob()
      if (!runtime.ok) {
        this.finishFailed(job, state, runtime.error)
        return
      }
      stop = this.stopReason(job, state)
      if (stop) {
        this.handleStop(job, state, stop)
        return
      }

      const operationId = `op-${job.jobId}-${this.randomId().replace(/[^A-Za-z0-9]/g, '').slice(0, 10)}`
      state.operationId = operationId
      const request: Record<string, unknown> = {
        protocol_version: 1,
        kind: 'run',
        operation_id: operationId,
        job_id: job.jobId,
        run_id: job.runId,
        input_path: job.sourcePath,
        recipe: job.recipe,
        staging_dir: created.stagingDir,
        app_version: this.appVersion,
        workspace_root: this.workspaceRoot,
        data_root: this.dataRoot,
        timeout_ms: timeoutMs
      }
      const handle = await Promise.resolve(
        this.executor.spawn({
          pythonPath: runtime.pythonPath,
          projectRoot: this.projectRoot,
          env: this.options.env,
          request
        })
      )
      state.handle = handle
      if (stagedOwner) {
        try {
          stagedOwner = this.runStore.attachWorkerOwner(created.stagingDir, stagedOwner, handle.pid)
        } catch {
          /* owner metadata update failure should not publish stale ownership; keep main pid */
        }
      }
      stop = this.stopReason(job, state)
      if (stop) {
        await this.terminateActiveHandle(job.jobId, stop)
        this.handleStop(job, state, stop)
        return
      }

      let exitResolve!: (info: WorkerExitInfo) => void
      const exitPromise = new Promise<WorkerExitInfo>((resolveExit) => {
        exitResolve = resolveExit
      })
      handle.onMessage((rawMessage) => this.onWorkerMessage(job, state, rawMessage))
      handle.onStderr((line) => {
        this.log('worker_stderr', { job_id: job.jobId, length: line.length })
      })
      handle.onExit((info) => exitResolve(info))
      if (handle.hasExited) {
        exitResolve({ code: null, signal: null })
      }
      const scheduleTimeout =
        this.options.scheduleTimeout ??
        ((callback: () => void, ms: number): (() => void) => {
          const timer = setTimeout(callback, ms)
          timer.unref?.()
          return () => clearTimeout(timer)
        })
      state.timeoutTimer = scheduleTimeout(() => {
        if (this.disposed) return
        if (job.status !== 'running' || state.timeoutTriggered || state.cancelRequested) return
        state.timeoutTriggered = true
        job.progress = { phase: 'timeout', percent: job.progress.percent }
        job.updatedAt = this.nowIso()
        this.log('analysis_job_timeout', { job_id: job.jobId })
        void this.terminateActiveHandle(job.jobId, 'timeout')
      }, timeoutMs)

      const exitInfo = await exitPromise
      stop = this.stopReason(job, state)
      if (stop) {
        this.handleStop(job, state, stop)
        return
      }
      if (state.protocolError) {
        this.finishFailed(job, state, state.protocolError)
        return
      }
      if (state.errorMessage) {
        this.finishFailed(job, state, state.errorMessage)
        return
      }
      if (exitInfo.code !== 0) {
        this.finishFailed(job, state, {
          code: 'WORKER_FAILED',
          message: `分析 worker 非正常結束（exit ${exitInfo.code ?? 'null'}${exitInfo.signal ? ` signal ${exitInfo.signal}` : ''}）`
        })
        return
      }
      const workerResult = state.result
      if (!workerResult) {
        this.finishFailed(job, state, {
          code: 'WORKER_PROTOCOL_ERROR',
          message: 'worker 未回傳結果即結束'
        })
        return
      }
      if (typeof workerResult.manifest !== 'object' || workerResult.manifest === null) {
        this.finishFailed(job, state, {
          code: 'VERIFICATION_FAILED',
          message: 'worker 結果缺少 manifest'
        })
        return
      }
      if (
        typeof workerResult.manifest_sha256 !== 'string' ||
        !isSha256Hex(workerResult.manifest_sha256)
      ) {
        this.finishFailed(job, state, {
          code: 'VERIFICATION_FAILED',
          message: 'worker 結果 manifest hash 無效'
        })
        return
      }
      const recipeSha = workerResult.recipe_sha256 ?? (workerResult.manifest as Record<string, unknown>).recipe_sha256
      if (typeof recipeSha !== 'string' || !isSha256Hex(recipeSha)) {
        this.finishFailed(job, state, {
          code: 'VERIFICATION_FAILED',
          message: 'worker 結果缺少有效 Recipe hash'
        })
        return
      }
      job.recipeSha256 = recipeSha

      await this.hooks.afterWorkerExit?.({
        job,
        stagingDir: created.stagingDir,
        workerResult
      })
      stop = this.stopReason(job, state)
      if (stop) {
        this.handleStop(job, state, stop)
        return
      }

      let inputAfter: string
      try {
        inputAfter = await this.hashFile(job.sourcePath)
      } catch {
        inputAfter = ''
      }
      if (inputAfter !== inputBefore) {
        throw new AnalysisServiceError('INPUT_CHANGED_DURING_RUN', '來源檔案在執行期間被變更')
      }
      stop = this.stopReason(job, state)
      if (stop) {
        this.handleStop(job, state, stop)
        return
      }

      const verified = await this.runStore.verifyStagingForPublish({
        runId: job.runId,
        jobId: job.jobId,
        recipe: job.recipe,
        inputSha256Before: inputBefore,
        inputSha256After: inputAfter,
        workerResult,
        duringValidation: async () => {
          await this.hooks.duringValidation?.({ job, stagingDir: created.stagingDir })
        },
        afterManifestRead: async () => {
          await this.hooks.afterManifestRead?.({ job, stagingDir: created.stagingDir })
        },
        afterArtifactsVerified: async () => {
          await this.hooks.afterArtifactsVerified?.({ job, stagingDir: created.stagingDir })
        }
      })

      stop = this.stopReason(job, state)
      if (stop) {
        this.handleStop(job, state, stop)
        return
      }
      this.hooks.beforePublishDecision?.({ job, stagingDir: created.stagingDir })
      stop = this.stopReason(job, state)
      if (stop) {
        this.handleStop(job, state, stop)
        return
      }

      const decision = this.publishDecision(job, state, verified.manifest, verified.manifestSha256, created.stagingDir)
      if (!decision.published) {
        if (decision.aborted === 'timeout') {
          this.handleStop(job, state, 'timeout')
        } else if (decision.aborted === 'shutdown') {
          this.handleStop(job, state, 'shutdown')
        } else {
          this.handleStop(job, state, 'cancel')
        }
      }
    } catch (err) {
      const normalized = normalizeAnalysisError(err)
      const stateNow = state
      if (stateNow.timeoutTriggered) {
        this.finishFailed(
          job,
          stateNow,
          { code: 'TIMEOUT', message: '分析工作逾時（timeout）' },
          { timeout: true, reason: 'timeout' }
        )
      } else if (stateNow.cancelRequested || job.status === 'cancelling') {
        this.finishCancelled(job, stateNow, stateNow.cancelReason ?? 'user_cancelled')
      } else {
        this.finishFailed(job, stateNow, {
          code: normalized.code,
          message: normalized.message
        })
      }
    } finally {
      this.timeoutOverrides.delete(job.jobId)
      this.clearTimer(state)
      state.handle = null
    }
  }

  private onWorkerMessage(job: AnalysisJob, state: RuntimeJobState, rawMessage: unknown): void {
    const validated = validateWorkerMessage(rawMessage)
    if (!validated.ok) {
      state.protocolError = validated.error
      const handle = state.handle
      if (handle) {
        void this.executor.terminate(handle, { graceMs: this.terminateGraceMs }).catch(() => {})
      }
      return
    }
    const message = validated.message
    const messageOperationId = (message as { operationId?: string }).operationId
    if (messageOperationId && state.operationId && messageOperationId !== state.operationId) {
      state.protocolError = { code: 'WORKER_PROTOCOL_ERROR', message: 'worker operation_id 不符' }
      return
    }
    if (message.type === 'progress') {
      if (job.status !== 'running' || state.cancelRequested || state.timeoutTriggered) return
      const nextPercent = Math.max(0, Math.min(100, Number(message.percent.toFixed(2))))
      job.progress = {
        phase: message.phase,
        percent: nextPercent,
        ...(message.message ? { message: message.message } : {})
      }
      job.updatedAt = this.nowIso()
      this.emitJob(job)
      return
    }
    if (message.type === 'error') {
      state.errorMessage = message.error
      return
    }
    if (message.type === 'result') {
      if (message.kind !== 'run') {
        state.protocolError = { code: 'WORKER_PROTOCOL_ERROR', message: 'worker result kind 不符' }
        return
      }
      if (message.jobId && message.jobId !== job.jobId) {
        state.protocolError = { code: 'WORKER_PROTOCOL_ERROR', message: 'worker result job_id 不符' }
        return
      }
      if (message.runId && message.runId !== job.runId) {
        state.protocolError = { code: 'WORKER_PROTOCOL_ERROR', message: 'worker result run_id 不符' }
        return
      }
      state.result = message.result
    }
  }

  private publishDecision(
    job: AnalysisJob,
    state: RuntimeJobState,
    manifest: AnalysisRunManifest,
    manifestSha256: string,
    stagingDir: string
  ): { published: true; runDir: string } | { published: false; aborted: 'cancel' | 'timeout' | 'shutdown' } {
    const lock = this.lockFor(job.jobId)
    return lock.runExclusive('publish', () => {
      // Final synchronous cancellation/timeout check inside the serialized
      // critical section. There must be NO await/timer/Promise boundary from
      // here through state=publishing, atomic rename and completed.
      if (this.disposed) return { published: false, aborted: 'shutdown' } as const
      if (state.timeoutTriggered) return { published: false, aborted: 'timeout' } as const
      if (state.cancelRequested || job.status === 'cancelling') {
        return { published: false, aborted: 'cancel' } as const
      }
      if (job.status !== 'running') return { published: false, aborted: 'cancel' } as const
      this.transition(job, 'publishing')
      job.updatedAt = this.nowIso()
      job.progress = { phase: 'publishing', percent: 100 }
      this.emitJob(job)
      // Synchronous same-filesystem atomic rename. Success is the publish boundary.
      const runDir = this.runStore.publishStaging(job.runId)
      job.manifest = manifest
      job.manifestSha256 = manifestSha256
      job.artifacts = manifest.artifacts as AnalysisArtifact[]
      job.publishedRunId = job.runId
      job.progress = { phase: 'completed', percent: 100 }
      job.finishedAt = this.nowIso()
      job.updatedAt = job.finishedAt
      job.durationMs = durationBetween(job.startedAt, job.finishedAt)
      this.clearTimer(state)
      this.transition(job, 'completed')
      this.auditLogger.record('eeg_analysis_job_completed', {
        job_id: job.jobId,
        run_id: job.runId,
        recipe_sha256: manifest.recipe_sha256,
        input_sha256: manifest.input.sha256,
        status: 'completed',
        manifest_sha256: manifestSha256,
        duration_ms: job.durationMs,
        artifacts: manifest.artifacts.map((artifact) => ({
          role: artifact.role,
          size_bytes: artifact.size_bytes,
          sha256: artifact.sha256
        }))
      })
      this.log('analysis_job_completed', { job_id: job.jobId, run_id: job.runId })
      this.emitJob(job)
      return { published: true, runDir } as const
    })
  }

  /** Wait until a job reaches a terminal state (test/helper/UI convenience). */
  async waitForTerminal(jobId: string, timeoutMs = 30_000): Promise<AnalysisJob> {
    const existing = this.getJob(jobId)
    if (!existing) throw new AnalysisServiceError('JOB_NOT_FOUND', '找不到指定的 Job')
    if (existing.status === 'completed' || existing.status === 'failed' || existing.status === 'cancelled') {
      return existing
    }
    return new Promise((resolveWait, rejectWait) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        off()
        rejectWait(new AnalysisServiceError('TIMEOUT', '等待 Job 結束逾時'))
      }, timeoutMs)
      timer.unref?.()
      const off = this.onJobEvent((event) => {
        if (event.job.jobId !== jobId) return
        if (event.job.status === 'completed' || event.job.status === 'failed' || event.job.status === 'cancelled') {
          if (settled) return
          settled = true
          clearTimeout(timer)
          off()
          resolveWait(event.job)
        }
      })
    })
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      if (this.activeJobPromise) await this.activeJobPromise.catch(() => {})
      return
    }
    this.disposed = true
    for (const jobId of [...this.queue]) {
      const job = this.jobs.get(jobId)
      if (!job || job.status !== 'queued') continue
      const state = this.ensureRuntimeState(jobId)
      state.cancelRequested = true
      state.cancelReason = 'shutdown'
      this.finishCancelled(job, state, 'shutdown')
    }
    this.queue.length = 0
    const activeId = this.activeJobId
    if (activeId) {
      const state = this.ensureRuntimeState(activeId)
      state.cancelRequested = true
      state.cancelReason = 'shutdown'
      this.clearTimer(state)
      await this.terminateActiveHandle(activeId, 'shutdown')
      if (this.activeJobPromise) {
        await Promise.race([
          this.activeJobPromise.catch(() => {}),
          new Promise<void>((resolveWait) => {
            const timer = setTimeout(resolveWait, this.terminateGraceMs + 2_000)
            timer.unref?.()
          })
        ])
      }
      const job = this.jobs.get(activeId)
      if (job && job.status !== 'completed' && job.status !== 'failed' && job.status !== 'cancelled') {
        this.finishCancelled(job, state, 'shutdown')
      }
    }
    this.listeners.clear()
  }
}


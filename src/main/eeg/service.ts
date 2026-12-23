import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import type {
  EegFileFingerprintResult,
  EegMetadata,
  EegPatternArtifactRequest,
  EegPatternArtifactResult,
  EegPatternCancelResult,
  EegPatternEvent,
  EegPatternSearchResult,
  EegPsdResult,
  EegSignalRequest,
  EegSignalResult,
  EngineStatus
} from '../../shared/types'
import {
  validateEegFileId,
  validateEegPatternArtifactRequest,
  validateEegPatternSearchId,
  validateEegPatternSearchRequest,
  validateEegSignalRequest
} from '../../shared/validation'
import { EegEngine, EegEngineError } from './engine'
import { writePatternArtifact } from './pattern-artifacts'
import { resolvePython, type PythonResolution } from './interpreter'

export const EEG_PATTERN_SEARCH_TIMEOUT_MS = 120_000
const EEG_PATTERN_CANCEL_TIMEOUT_MS = 10_000
const EEG_PATTERN_AUX_TIMEOUT_MS = 10_000

export class EegServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'EegServiceError'
  }
}

export interface EegServiceOptions {
  /** Reads the saved pythonPath setting (null when unset). */
  getConfiguredPythonPath: () => string | null
  /** Project root containing `.venv` (or resources dir when packaged). */
  projectRoot: string
  /** Additional workspace roots searched for `.venv` (packaged workspace fallback). */
  venvRoots?: string[]
  /** Absolute path to backend/eeg_service.py. */
  scriptPath: string
  env?: NodeJS.ProcessEnv
  /** Engine tuning overrides (tests). */
  engineOptions?: {
    handshakeTimeoutMs?: number
    requestTimeoutMs?: number
    restartDelaysMs?: number[]
    restartWindowMs?: number
    maxRestartsPerWindow?: number
  }
  /** Dedicated timeout for detect_patterns requests (ms); timeout sends cancel_search. */
  patternSearchTimeoutMs?: number
  /** Application data root used for derived pattern annotations/exports. */
  dataRoot?: string
}

/**
 * Resolve where the EEG sidecar script lives and which directory acts as the
 * project root (for `.venv` lookup).
 */
export function resolveEegPaths(options: {
  isPackaged: boolean
  appPath: string
  resourcesPath: string
  env: NodeJS.ProcessEnv
  /** Resolved MIA workspace root; packaged builds look here for `.venv`. */
  workspaceRoot?: string
}): { projectRoot: string; scriptPath: string; venvRoots: string[] } {
  const projectRoot = options.isPackaged ? options.resourcesPath : options.appPath
  const override = options.env['MIA_EEG_SCRIPT']
  const scriptPath =
    typeof override === 'string' && override.trim() !== ''
      ? resolvePath(override)
      : resolvePath(projectRoot, 'backend', 'eeg_service.py')
  const resolvedProjectRoot = resolvePath(projectRoot)
  const workspaceRoot =
    typeof options.workspaceRoot === 'string' && options.workspaceRoot.trim() !== ''
      ? resolvePath(options.workspaceRoot)
      : null
  const venvRoots =
    workspaceRoot && workspaceRoot !== resolvedProjectRoot ? [workspaceRoot] : []
  return { projectRoot, scriptPath, venvRoots }
}

/**
 * Renderer-facing EEG service. Lazily starts the sidecar on first use,
 * resolves the Python interpreter using the configured priority order, and
 * exposes EDF/BDF/BrainVision/EEGLAB/FIF loading, waveform envelopes, PSD and
 * engine testing. The sidecar is never started by getStatus().
 */
export class EegService {
  private readonly engine: EegEngine
  private readonly listeners = new Set<(status: EngineStatus) => void>()
  private readonly patternSearchTimeoutMs: number
  private activePatternSearchId: string | null = null
  private latestStatus: EngineStatus = { state: 'not-started' }

  constructor(private readonly options: EegServiceOptions) {
    this.patternSearchTimeoutMs =
      options.patternSearchTimeoutMs ?? EEG_PATTERN_SEARCH_TIMEOUT_MS
    this.engine = this.createEngine()
  }

  private get status(): EngineStatus {
    return this.latestStatus
  }

  private resolveForEngine(): PythonResolution {
    return resolvePython({
      configuredPath: this.options.getConfiguredPythonPath(),
      env: this.options.env ?? process.env,
      projectRoot: this.options.projectRoot,
      ...(this.options.venvRoots ? { venvRoots: this.options.venvRoots } : {})
    })
  }

  private createEngine(): EegEngine {
    return new EegEngine({
      resolvePython: () => this.resolveForEngine(),
      scriptPath: this.options.scriptPath,
      cwd: this.options.projectRoot,
      ...(this.options.env ? { env: this.options.env } : {}),
      onStatusChange: (status) => {
        this.latestStatus = status
        this.emitStatus(status)
      },
      ...(this.options.engineOptions ?? {})
    })
  }

  private emitStatus(status: EngineStatus): void {
    for (const listener of this.listeners) {
      try {
        listener({ ...status })
      } catch {
        /* ignore listener failures */
      }
    }
  }

  onStatusChanged(listener: (status: EngineStatus) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  onPatternEvent(listener: (event: EegPatternEvent) => void): () => void {
    return this.engine.onPatternEvent(listener)
  }

  /** Current engine status; enriches the not-started state with a candidate. */
  getStatus(): EngineStatus {
    const status = this.engine.getStatus()
    this.latestStatus = status
    if (status.state !== 'not-started') return { ...status }
    const resolution = this.resolveForEngine()
    if (resolution.ok) {
      return { state: 'not-started', pythonPath: resolution.path, resolvedFrom: resolution.source }
    }
    return { state: 'not-started', message: resolution.message }
  }

  get enginePid(): number | null {
    return this.engine.pid
  }

  /** Lazily start the engine and wait until it is ready. */
  async ensureStarted(): Promise<void> {
    const status = this.engine.getStatus()
    if (status.state === 'ready') return
    if (status.state === 'unavailable') {
      throw new EegEngineError('ENGINE_UNAVAILABLE', status.message ?? 'EEG 引擎目前不可用')
    }
    try {
      await this.engine.start('initial')
    } catch (err) {
      if (err instanceof EegEngineError) throw err
      throw new EegEngineError('ENGINE_UNAVAILABLE', err instanceof Error ? err.message : String(err))
    }
  }

  private async ensureStartedOrThrow(): Promise<void> {
    try {
      await this.ensureStarted()
    } catch (err) {
      if (err instanceof EegEngineError) throw new EegServiceError(err.code, err.message)
      throw new EegServiceError('ENGINE_UNAVAILABLE', err instanceof Error ? err.message : String(err))
    }
  }

  /**
   * Test an interpreter (or the saved pythonPath setting) by spawning a
   * one-shot sidecar and performing a ping handshake.
   */
  async testEngine(pythonPath?: string | null): Promise<EngineStatus> {
    let resolution: PythonResolution
    if (pythonPath !== undefined) {
      const trimmed = typeof pythonPath === 'string' ? pythonPath.trim() : ''
      if (trimmed !== '') {
        resolution = resolvePython({
          configuredPath: null,
          env: this.options.env ?? process.env,
          projectRoot: this.options.projectRoot,
          ...(this.options.venvRoots ? { venvRoots: this.options.venvRoots } : {}),
          strictCandidate: trimmed
        })
      } else {
        resolution = this.resolveForEngine()
      }
    } else {
      const configured = this.options.getConfiguredPythonPath()?.trim() ?? ''
      if (configured !== '') {
        resolution = resolvePython({
          configuredPath: null,
          env: this.options.env ?? process.env,
          projectRoot: this.options.projectRoot,
          ...(this.options.venvRoots ? { venvRoots: this.options.venvRoots } : {}),
          strictCandidate: configured
        })
      } else {
        resolution = this.resolveForEngine()
      }
    }
    if (!resolution.ok) {
      return { state: 'unavailable', message: resolution.message }
    }
    const probe = new EegEngine({
      resolvePython: () => ({
        ok: true,
        path: resolution.path,
        source: resolution.source,
        skipped: []
      }),
      scriptPath: this.options.scriptPath,
      cwd: this.options.projectRoot,
      ...(this.options.env ? { env: this.options.env } : {}),
      handshakeTimeoutMs: this.options.engineOptions?.handshakeTimeoutMs ?? 20000
    })
    try {
      await probe.start('initial')
      const status = probe.getStatus()
      return status
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return {
        state: 'unavailable',
        message,
        pythonPath: resolution.path,
        resolvedFrom: resolution.source
      }
    } finally {
      await probe.dispose()
    }
  }

  /** Restart the engine using the current interpreter settings. */
  async restart(): Promise<EngineStatus> {
    try {
      await this.engine.restart()
    } catch {
      /* failure is reflected in getStatus() */
    }
    return this.getStatus()
  }

  /** Restart only when the engine has been started before. */
  async restartIfActive(): Promise<EngineStatus> {
    if (!this.engine.isActive) return this.getStatus()
    return this.restart()
  }

  async load(rawPath: unknown): Promise<EegMetadata> {
    if (typeof rawPath !== 'string' || rawPath.trim() === '') {
      throw new EegServiceError('VALIDATION_ERROR', '缺少檔案路徑')
    }
    const path = isAbsolute(rawPath) ? rawPath : resolvePath(this.options.projectRoot, rawPath)
    await this.ensureStartedOrThrow()
    try {
      const meta = await this.engine.request<EegMetadata>('load', { path }, 60000)
      if (!meta || typeof meta !== 'object' || typeof meta.fileId !== 'string') {
        throw new EegServiceError('INVALID_RESPONSE', 'EEG 引擎回傳的檔案資訊無效')
      }
      return meta
    } catch (err) {
      throw this.mapEngineError(err)
    }
  }

  async signal(rawRequest: unknown): Promise<EegSignalResult> {
    const validation = validateEegSignalRequest(rawRequest)
    if (!validation.ok) {
      throw new EegServiceError('VALIDATION_ERROR', validation.errors.map((e) => e.message).join('；'))
    }
    const request: EegSignalRequest = validation.value
    await this.ensureStartedOrThrow()
    try {
      return await this.engine.request<EegSignalResult>('signal', { ...request }, 60000)
    } catch (err) {
      throw this.mapEngineError(err)
    }
  }

  async psd(fileId: unknown, channel: unknown): Promise<EegPsdResult> {
    if (typeof fileId !== 'string' || fileId.trim() === '') {
      throw new EegServiceError('VALIDATION_ERROR', '缺少 fileId')
    }
    if (typeof channel !== 'string' || channel.trim() === '') {
      throw new EegServiceError('VALIDATION_ERROR', '缺少 channel')
    }
    await this.ensureStartedOrThrow()
    try {
      return await this.engine.request<EegPsdResult>('psd', { fileId, channel }, 60000)
    } catch (err) {
      throw this.mapEngineError(err)
    }
  }

  async unload(fileId: unknown): Promise<null> {
    if (typeof fileId !== 'string' || fileId.trim() === '') {
      throw new EegServiceError('VALIDATION_ERROR', '缺少 fileId')
    }
    if (this.engine.getStatus().state !== 'ready') return null
    try {
      await this.engine.request('unload', { fileId }, 10000)
    } catch {
      /* unloading is best-effort */
    }
    return null
  }

  async detectPatterns(rawRequest: unknown): Promise<EegPatternSearchResult> {
    const validation = validateEegPatternSearchRequest(rawRequest)
    if (!validation.ok) {
      throw new EegServiceError(
        'VALIDATION_ERROR',
        validation.errors.map((entry) => entry.message).join('；')
      )
    }
    const request = validation.value
    if (this.activePatternSearchId !== null) {
      throw new EegServiceError(
        'PATTERN_SEARCH_BUSY',
        `已有 pattern 搜尋進行中：${this.activePatternSearchId}`
      )
    }
    this.activePatternSearchId = request.searchId
    let started = false
    try {
      await this.ensureStartedOrThrow()
      started = true
      const payload: Record<string, unknown> = {
        searchId: request.searchId,
        fileId: request.fileId
      }
      if (request.kinds !== undefined) payload.kinds = request.kinds
      if (request.topN !== undefined) payload.topN = request.topN
      if (request.profile !== undefined) payload.profile = request.profile
      if (request.sensitivity !== undefined) payload.sensitivity = request.sensitivity
      if (request.engine !== undefined) payload.engine = request.engine
      return await this.engine.request<EegPatternSearchResult>(
        'detect_patterns',
        payload,
        this.patternSearchTimeoutMs
      )
    } catch (err) {
      if (started && err instanceof EegEngineError && err.code === 'TIMEOUT') {
        try {
          await this.engine.request(
            'cancel_search',
            { searchId: request.searchId },
            EEG_PATTERN_AUX_TIMEOUT_MS
          )
        } catch {
          /* best effort: timeout must still surface the failure to the caller */
        }
        throw new EegServiceError(
          'TIMEOUT',
          `pattern 搜尋逾時（${this.patternSearchTimeoutMs} ms），已送出取消請求`
        )
      }
      if (err instanceof EegEngineError && err.code === 'ENGINE_EXITED') {
        throw new EegServiceError('PATTERN_WORKER_CRASHED', err.message)
      }
      if (err instanceof EegServiceError && err.code === 'ENGINE_EXITED') {
        throw new EegServiceError('PATTERN_WORKER_CRASHED', err.message)
      }
      throw this.mapEngineError(err)
    } finally {
      if (this.activePatternSearchId === request.searchId) {
        this.activePatternSearchId = null
      }
    }
  }

  async cancelPatternSearch(rawSearchId: unknown): Promise<EegPatternCancelResult> {
    const validation = validateEegPatternSearchId(rawSearchId)
    if (!validation.ok) {
      throw new EegServiceError(
        'VALIDATION_ERROR',
        validation.errors.map((entry) => entry.message).join('；')
      )
    }
    const searchId = validation.value
    if (this.activePatternSearchId === null || this.activePatternSearchId !== searchId) {
      return { searchId, accepted: false, reason: 'not_found' }
    }
    if (this.engine.getStatus().state !== 'ready') {
      return { searchId, accepted: false, reason: 'not_found' }
    }
    try {
      return await this.engine.request<EegPatternCancelResult>(
        'cancel_search',
        { searchId },
        EEG_PATTERN_CANCEL_TIMEOUT_MS
      )
    } catch (err) {
      throw this.mapEngineError(err)
    }
  }

  async savePatternArtifact(rawRequest: unknown): Promise<EegPatternArtifactResult> {
    const validation = validateEegPatternArtifactRequest(rawRequest)
    if (!validation.ok) {
      throw new EegServiceError(
        'VALIDATION_ERROR',
        validation.errors.map((entry) => entry.message).join('；')
      )
    }
    if (!this.options.dataRoot) {
      throw new EegServiceError('ARTIFACT_SAVE_FAILED', '尚未設定資料根目錄，無法儲存衍生檔案')
    }
    try {
      return writePatternArtifact(this.options.dataRoot, validation.value as EegPatternArtifactRequest)
    } catch (err) {
      throw new EegServiceError(
        'ARTIFACT_SAVE_FAILED',
        err instanceof Error ? err.message : '無法儲存衍生檔案'
      )
    }
  }

  async getFileFingerprint(rawFileId: unknown): Promise<EegFileFingerprintResult> {
    const validation = validateEegFileId(rawFileId)
    if (!validation.ok) {
      throw new EegServiceError(
        'VALIDATION_ERROR',
        validation.errors.map((entry) => entry.message).join('；')
      )
    }
    await this.ensureStartedOrThrow()
    try {
      return await this.engine.request<EegFileFingerprintResult>(
        'get_file_fingerprint',
        { fileId: validation.value },
        EEG_PATTERN_AUX_TIMEOUT_MS
      )
    } catch (err) {
      throw this.mapEngineError(err)
    }
  }

  private mapEngineError(err: unknown): Error {
    if (err instanceof EegEngineError) return new EegServiceError(err.code, err.message)
    if (err instanceof EegServiceError) return err
    return new EegServiceError('EEG_ERROR', err instanceof Error ? err.message : String(err))
  }

  /** Permanently stop the sidecar (application quit). */
  async dispose(): Promise<void> {
    await this.engine.dispose()
  }
}

// Kept for tests that need a unique temp directory name.
export function newEegTransferId(): string {
  return randomUUID()
}

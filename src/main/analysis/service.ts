import { existsSync, mkdirSync, statSync, copyFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, resolve as resolvePathForSave } from 'node:path'
import { resolve as resolvePath } from 'node:path'
import {
  sanitizeAnalysisMessage,
  validateAnalysisFoundationRequest,
  validateAnalysisPreviewRequest,
  validateAnalysisPreviewResult,
  isAnalysisRecord,
  isSafeAnalysisSegment,
  type AnalysisExportResult,
  type AnalysisFoundationToolResult,
  type AnalysisLoadedResult,
  type AnalysisPreviewRequest,
  type AnalysisPreviewResult,
  type AnalysisRunDetail,
  type AnalysisRunSummary,
  type AnalysisRuntimeStatus,
  type AnalysisSourceInfo,
  type AnalysisSaveReportInput,
  type AnalysisSaveReportResult,
  type ExternalValidationReport
} from '../../shared/analysis'
import { AnalysisJobManager, AnalysisServiceError, type AnalysisJobManagerOptions, validateWorkerMessage } from './job-manager'
import type { WorkerProcessHandle, WorkerExitInfo } from './worker-executor'

export interface AnalysisSaveDialogOptions {
  title: string
  defaultPath: string
  filters?: Array<{ name: string; extensions: string[] }>
}

export interface AnalysisServiceOptions extends AnalysisJobManagerOptions {
  showSaveDialog?: (
    options: AnalysisSaveDialogOptions
  ) => Promise<{ canceled: boolean; filePath?: string } | null>
  previewTimeoutMs?: number
}

interface ActivePreview {
  operationId: string
  handle: WorkerProcessHandle | null
  reject: (error: AnalysisServiceError) => void
  settled: boolean
  timer: ReturnType<typeof setTimeout> | null
}

export class AnalysisService {
  readonly manager: AnalysisJobManager
  readonly runStore: AnalysisJobManager['runStore']
  readonly auditLogger: AnalysisJobManager['auditLogger']
  private readonly activePreviews = new Map<string, ActivePreview>()
  private disposed = false
  private readonly previewTimeoutMs: number
  private readonly showSaveDialog: AnalysisServiceOptions['showSaveDialog']

  constructor(private readonly options: AnalysisServiceOptions) {
    this.manager = new AnalysisJobManager(options)
    this.runStore = this.manager.runStore
    this.auditLogger = this.manager.auditLogger
    this.previewTimeoutMs = options.previewTimeoutMs ?? options.jobTimeoutMs ?? 300_000
    this.showSaveDialog = options.showSaveDialog
  }

  ready(): ReturnType<AnalysisJobManager['ready']> {
    return this.manager.ready()
  }

  getRuntimeStatus(force = false): Promise<AnalysisRuntimeStatus> {
    return this.manager.getRuntimeStatus(force)
  }

  async getSourceInfo(sourcePath: unknown): Promise<AnalysisSourceInfo> {
    if (
      typeof sourcePath !== 'string' ||
      sourcePath.trim() === '' ||
      sourcePath.length > 4096 ||
      sourcePath.includes('\0')
    ) {
      throw new AnalysisServiceError('VALIDATION_ERROR', '來源路徑無效')
    }
    if (!existsSync(sourcePath)) {
      throw new AnalysisServiceError('INPUT_NOT_FOUND', '找不到來源檔案')
    }
    let stat
    try {
      stat = statSync(sourcePath)
    } catch {
      throw new AnalysisServiceError('INPUT_READ_FAILED', '無法讀取來源檔案資訊')
    }
    if (!stat.isFile()) {
      throw new AnalysisServiceError('INPUT_NOT_FOUND', '來源不是檔案')
    }
    let sha256: string
    try {
      sha256 = await this.runStore.hashFile(sourcePath)
    } catch {
      throw new AnalysisServiceError('INPUT_READ_FAILED', '無法計算來源檔案 SHA-256')
    }
    const ext = extname(sourcePath).toLowerCase()
    const formatMap: Record<string, string> = {
      '.edf': 'EDF',
      '.bdf': 'BDF',
      '.vhdr': 'BrainVision',
      '.fif': 'FIF',
      '.set': 'EEGLAB'
    }
    return {
      sha256,
      format: formatMap[ext] ?? ext.replace('.', '').toUpperCase(),
      name: basename(sourcePath),
      size_bytes: stat.size
    }
  }

  async preview(rawRequest: unknown): Promise<AnalysisPreviewResult> {
    if (this.disposed) {
      throw new AnalysisServiceError('ANALYSIS_DISPOSED', '分析服務已關閉')
    }
    const validation = validateAnalysisPreviewRequest(rawRequest)
    if (!validation.ok) {
      throw new AnalysisServiceError(
        'VALIDATION_ERROR',
        validation.errors.map((error) => error.message).join('；') || 'Preview 請求無效'
      )
    }
    const request: AnalysisPreviewRequest = validation.value
    if (!existsSync(request.sourcePath) || !statSync(request.sourcePath).isFile()) {
      throw new AnalysisServiceError('INPUT_NOT_FOUND', '找不到來源檔案')
    }
    const runtime = await this.getRuntimeStatus()
    if (!runtime.available || !runtime.pythonPath) {
      throw new AnalysisServiceError(
        runtime.code ?? 'RUNTIME_UNAVAILABLE',
        `${runtime.message ?? '分析執行環境不可用'}${runtime.guidance ? ` ${runtime.guidance}` : ''}`
      )
    }
    if (this.disposed) {
      throw new AnalysisServiceError('ANALYSIS_DISPOSED', '分析服務已關閉')
    }
    const operationId = `preview-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    const workerRequest: Record<string, unknown> = {
      protocol_version: 1,
      kind: 'preview',
      operation_id: operationId,
      input_path: request.sourcePath,
      recipe: request.recipe,
      target_range: { t0: request.targetRange.t0, t1: request.targetRange.t1 },
      app_version: this.options.appVersion,
      workspace_root: this.options.workspaceRoot,
      data_root: this.options.dataRoot
    }
    return new Promise<AnalysisPreviewResult>((resolvePreview, rejectPreview) => {
      const active: ActivePreview = {
        operationId,
        handle: null,
        reject: rejectPreview,
        settled: false,
        timer: null
      }
      const finish = (fn: () => void): void => {
        if (active.settled) return
        active.settled = true
        if (active.timer) clearTimeout(active.timer)
        active.timer = null
        fn()
      }
      this.activePreviews.set(operationId, active)
      const cleanupOnExit = (): void => {
        if (active.timer) clearTimeout(active.timer)
        this.activePreviews.delete(operationId)
      }
      void Promise.resolve()
        .then(() =>
          this.manager.executor.spawn({
            pythonPath: runtime.pythonPath as string,
            projectRoot: this.manager.projectRoot,
            env: this.options.env,
            request: workerRequest
          })
        )
        .then((handle) => {
          active.handle = handle
          let resultReceived = false
          handle.onMessage((rawMessage) => {
            const validated = validateWorkerMessage(rawMessage)
            if (!validated.ok) {
              finish(() =>
                rejectPreview(new AnalysisServiceError(validated.error.code, validated.error.message))
              )
              void this.manager.executor
                .terminate(handle, { graceMs: this.manager.terminateGraceMs })
                .catch(() => {})
              return
            }
            const message = validated.message
            const messageOperationId = (message as { operationId?: string }).operationId
            if (messageOperationId && messageOperationId !== operationId) {
              finish(() => rejectPreview(new AnalysisServiceError('WORKER_PROTOCOL_ERROR', 'worker operation_id 不符')))
              return
            }
            if (message.type === 'progress') return
            if (message.type === 'error') {
              finish(() => rejectPreview(new AnalysisServiceError(message.error.code, message.error.message)))
              return
            }
            if (message.type === 'result') {
              if (message.kind !== 'preview') {
                finish(() => rejectPreview(new AnalysisServiceError('WORKER_PROTOCOL_ERROR', 'worker result kind 不符')))
                return
              }
              const checked = validateAnalysisPreviewResult(message.result)
              if (!checked.ok) {
                finish(() =>
                  rejectPreview(
                    new AnalysisServiceError(
                      'WORKER_PROTOCOL_ERROR',
                      checked.errors.map((error) => error.message).join('；')
                    )
                  )
                )
                return
              }
              resultReceived = true
              finish(() => resolvePreview(checked.value))
              return
            }
          })
          handle.onExit((info: WorkerExitInfo) => {
            if (!resultReceived && !active.settled) {
              finish(() =>
                rejectPreview(
                  new AnalysisServiceError(
                    'WORKER_FAILED',
                    `Preview worker 未回傳結果即結束（exit ${info.code ?? 'null'}）`
                  )
                )
              )
            }
            cleanupOnExit()
          })
          active.timer = setTimeout(() => {
            if (active.settled) return
            finish(() => rejectPreview(new AnalysisServiceError('TIMEOUT', 'Preview 執行逾時')))
            void this.manager.executor
              .terminate(handle, { graceMs: this.manager.terminateGraceMs })
              .catch(() => {})
          }, this.previewTimeoutMs)
          active.timer.unref?.()
          if (handle.hasExited && !resultReceived) {
            finish(() => rejectPreview(new AnalysisServiceError('WORKER_FAILED', 'Preview worker 已結束')))
          }
        })
        .catch((err) => {
          const normalized = err instanceof AnalysisServiceError ? err : null
          if (normalized) {
            finish(() => rejectPreview(normalized))
          } else {
            const message = sanitizeAnalysisMessage(err instanceof Error ? err.message : String(err))
            finish(() => rejectPreview(new AnalysisServiceError('RUNTIME_UNAVAILABLE', message)))
          }
          this.activePreviews.delete(operationId)
        })
    })
  }

  async runFoundation(rawRequest: unknown): Promise<AnalysisFoundationToolResult> {
    if (this.disposed) {
      throw new AnalysisServiceError('ANALYSIS_DISPOSED', '分析服務已關閉')
    }
    const validation = validateAnalysisFoundationRequest(rawRequest)
    if (!validation.ok) {
      throw new AnalysisServiceError(
        'VALIDATION_ERROR',
        validation.errors.map((error) => error.message).join('；') || 'B1/B2 工具請求無效'
      )
    }
    const request = validation.value
    if (!existsSync(request.sourcePath) || !statSync(request.sourcePath).isFile()) {
      throw new AnalysisServiceError('INPUT_NOT_FOUND', '找不到來源檔案')
    }
    const runtime = await this.getRuntimeStatus()
    if (!runtime.available || !runtime.pythonPath) {
      throw new AnalysisServiceError(
        runtime.code ?? 'RUNTIME_UNAVAILABLE',
        `${runtime.message ?? '分析執行環境不可用'}${runtime.guidance ? ` ${runtime.guidance}` : ''}`
      )
    }
    if (this.disposed) {
      throw new AnalysisServiceError('ANALYSIS_DISPOSED', '分析服務已關閉')
    }
    const operationId = `foundation-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    const workerRequest: Record<string, unknown> = {
      protocol_version: 1,
      kind: 'foundation',
      operation_id: operationId,
      input_path: request.sourcePath,
      operation: request.operation,
      params: request.params,
      app_version: this.options.appVersion,
      workspace_root: this.options.workspaceRoot,
      data_root: this.options.dataRoot
    }
    return new Promise<AnalysisFoundationToolResult>((resolveTool, rejectTool) => {
      const active: ActivePreview = {
        operationId,
        handle: null,
        reject: rejectTool,
        settled: false,
        timer: null
      }
      const finish = (fn: () => void): void => {
        if (active.settled) return
        active.settled = true
        if (active.timer) clearTimeout(active.timer)
        active.timer = null
        fn()
      }
      this.activePreviews.set(operationId, active)
      void Promise.resolve()
        .then(() =>
          this.manager.executor.spawn({
            pythonPath: runtime.pythonPath as string,
            projectRoot: this.manager.projectRoot,
            env: this.options.env,
            request: workerRequest
          })
        )
        .then((handle) => {
          active.handle = handle
          let resultReceived = false
          handle.onMessage((rawMessage) => {
            const validated = validateWorkerMessage(rawMessage)
            if (!validated.ok) {
              finish(() =>
                rejectTool(new AnalysisServiceError(validated.error.code, validated.error.message))
              )
              void this.manager.executor
                .terminate(handle, { graceMs: this.manager.terminateGraceMs })
                .catch(() => {})
              return
            }
            const message = validated.message
            if (message.type === 'progress') return
            if (message.type === 'error') {
              finish(() => rejectTool(new AnalysisServiceError(message.error.code, message.error.message)))
              return
            }
            if (message.type === 'result') {
              if (message.kind !== 'foundation' || !isAnalysisRecord(message.result)) {
                finish(() =>
                  rejectTool(new AnalysisServiceError('WORKER_PROTOCOL_ERROR', 'B1/B2 工具回應格式無效'))
                )
                return
              }
              const result = message.result
              if (
                typeof result.tool_version !== 'string' ||
                typeof result.operation !== 'string' ||
                result.operation !== request.operation ||
                result.research_only !== true ||
                typeof result.disclaimer !== 'string' ||
                typeof result.sfreq !== 'number' ||
                typeof result.channel_count !== 'number' ||
                !isAnalysisRecord(result.result)
              ) {
                finish(() =>
                  rejectTool(new AnalysisServiceError('WORKER_PROTOCOL_ERROR', 'B1/B2 工具結果欄位不完整'))
                )
                return
              }
              resultReceived = true
              finish(() => resolveTool(result as unknown as AnalysisFoundationToolResult))
              return
            }
          })
          handle.onExit((info: WorkerExitInfo) => {
            if (!resultReceived && !active.settled) {
              finish(() =>
                rejectTool(
                  new AnalysisServiceError(
                    'WORKER_FAILED',
                    `B1/B2 工具 worker 未回傳結果即結束（exit ${info.code ?? 'null'}）`
                  )
                )
              )
            }
            this.activePreviews.delete(operationId)
          })
          active.timer = setTimeout(() => {
            if (active.settled) return
            finish(() => rejectTool(new AnalysisServiceError('TIMEOUT', 'B1/B2 工具執行逾時')))
            void this.manager.executor
              .terminate(handle, { graceMs: this.manager.terminateGraceMs })
              .catch(() => {})
          }, Math.min(this.previewTimeoutMs, 120_000))
          active.timer.unref?.()
        })
        .catch((err) => {
          const normalized = err instanceof AnalysisServiceError ? err : null
          if (normalized) {
            finish(() => rejectTool(normalized))
          } else {
            const message = sanitizeAnalysisMessage(err instanceof Error ? err.message : String(err))
            finish(() => rejectTool(new AnalysisServiceError('RUNTIME_UNAVAILABLE', message)))
          }
          this.activePreviews.delete(operationId)
        })
    })
  }

  async runExternalValidation(
    inputPath: unknown,
    approvalPath: unknown,
    toleranceSec: unknown = 0.5
  ): Promise<ExternalValidationReport> {
    if (this.disposed) {
      throw new AnalysisServiceError('ANALYSIS_DISPOSED', '分析服務已關閉')
    }
    const validatePath = (value: unknown, field: string): string => {
      if (
        typeof value !== 'string' ||
        value.trim() === '' ||
        value.length > 4096 ||
        value.includes('\0')
      ) {
        throw new AnalysisServiceError('VALIDATION_ERROR', `${field} 路徑無效`)
      }
      if (!existsSync(value) || !statSync(value).isFile()) {
        throw new AnalysisServiceError('INPUT_NOT_FOUND', `找不到 ${field} 檔案`)
      }
      return value
    }
    const input = validatePath(inputPath, '外部驗證輸入')
    const approval = validatePath(approvalPath, '授權紀錄')
    if (
      typeof toleranceSec !== 'number' ||
      !Number.isFinite(toleranceSec) ||
      toleranceSec < 0.01 ||
      toleranceSec > 60
    ) {
      throw new AnalysisServiceError('VALIDATION_ERROR', 'toleranceSec 必須介於 0.01–60')
    }
    const runtime = await this.getRuntimeStatus()
    if (!runtime.available || !runtime.pythonPath) {
      throw new AnalysisServiceError(
        runtime.code ?? 'RUNTIME_UNAVAILABLE',
        `${runtime.message ?? '分析執行環境不可用'}${runtime.guidance ? ` ${runtime.guidance}` : ''}`
      )
    }
    if (this.disposed) {
      throw new AnalysisServiceError('ANALYSIS_DISPOSED', '分析服務已關閉')
    }
    const operationId = `extval-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    const workerRequest: Record<string, unknown> = {
      protocol_version: 1,
      kind: 'external_validation',
      operation_id: operationId,
      input_path: input,
      approval_path: approval,
      tolerance_sec: toleranceSec,
      app_version: this.options.appVersion,
      workspace_root: this.options.workspaceRoot,
      data_root: this.options.dataRoot
    }
    return new Promise<ExternalValidationReport>((resolveReport, rejectReport) => {
      const active: ActivePreview = {
        operationId,
        handle: null,
        reject: rejectReport,
        settled: false,
        timer: null
      }
      const finish = (fn: () => void): void => {
        if (active.settled) return
        active.settled = true
        if (active.timer) clearTimeout(active.timer)
        active.timer = null
        fn()
      }
      this.activePreviews.set(operationId, active)
      void Promise.resolve()
        .then(() =>
          this.manager.executor.spawn({
            pythonPath: runtime.pythonPath as string,
            projectRoot: this.manager.projectRoot,
            env: this.options.env,
            request: workerRequest
          })
        )
        .then((handle) => {
          active.handle = handle
          let resultReceived = false
          handle.onMessage((rawMessage) => {
            const validated = validateWorkerMessage(rawMessage)
            if (!validated.ok) {
              finish(() =>
                rejectReport(new AnalysisServiceError(validated.error.code, validated.error.message))
              )
              void this.manager.executor
                .terminate(handle, { graceMs: this.manager.terminateGraceMs })
                .catch(() => {})
              return
            }
            const message = validated.message
            if (message.type === 'progress') return
            if (message.type === 'error') {
              finish(() => rejectReport(new AnalysisServiceError(message.error.code, message.error.message)))
              return
            }
            if (message.type === 'result') {
              if (message.kind !== 'external_validation' || !isAnalysisRecord(message.result)) {
                finish(() =>
                  rejectReport(new AnalysisServiceError('WORKER_PROTOCOL_ERROR', '外部驗證回應格式無效'))
                )
                return
              }
              const report = message.result
              if (
                typeof report.method_version !== 'string' ||
                typeof report.report_sha256 !== 'string' ||
                typeof report.input_sha256 !== 'string' ||
                typeof report.total_hours !== 'number' ||
                !isAnalysisRecord(report.authorization) ||
                !isAnalysisRecord(report.by_kind) ||
                !isAnalysisRecord(report.dataset) ||
                typeof report.disclaimer !== 'string'
              ) {
                finish(() =>
                  rejectReport(new AnalysisServiceError('WORKER_PROTOCOL_ERROR', '外部驗證報告欄位不完整'))
                )
                return
              }
              resultReceived = true
              finish(() => resolveReport(report as unknown as ExternalValidationReport))
              return
            }
          })
          handle.onExit((info: WorkerExitInfo) => {
            if (!resultReceived && !active.settled) {
              finish(() =>
                rejectReport(
                  new AnalysisServiceError(
                    'WORKER_FAILED',
                    `外部驗證 worker 未回傳結果即結束（exit ${info.code ?? 'null'}）`
                  )
                )
              )
            }
            this.activePreviews.delete(operationId)
          })
          active.timer = setTimeout(() => {
            if (active.settled) return
            finish(() => rejectReport(new AnalysisServiceError('TIMEOUT', '外部驗證執行逾時')))
            void this.manager.executor
              .terminate(handle, { graceMs: this.manager.terminateGraceMs })
              .catch(() => {})
          }, Math.min(this.previewTimeoutMs, 120_000))
          active.timer.unref?.()
        })
        .catch((err) => {
          const normalized = err instanceof AnalysisServiceError ? err : null
          if (normalized) {
            finish(() => rejectReport(normalized))
          } else {
            const message = sanitizeAnalysisMessage(err instanceof Error ? err.message : String(err))
            finish(() => rejectReport(new AnalysisServiceError('RUNTIME_UNAVAILABLE', message)))
          }
          this.activePreviews.delete(operationId)
        })
    })
  }

  async startJob(rawRequest: unknown): ReturnType<AnalysisJobManager['startJob']> {
    return this.manager.startJob(rawRequest)
  }

  async retryJob(jobId: unknown): ReturnType<AnalysisJobManager['retryJob']> {
    return this.manager.retryJob(jobId)
  }

  async cancelJob(jobId: unknown): ReturnType<AnalysisJobManager['cancelJob']> {
    return this.manager.cancelJob(jobId)
  }

  waitForTerminal(jobId: string, timeoutMs = 30_000): ReturnType<AnalysisJobManager['waitForTerminal']> {
    return this.manager.waitForTerminal(jobId, timeoutMs)
  }

  getJob(jobId: string): ReturnType<AnalysisJobManager['getJob']> {
    return this.manager.getJob(jobId)
  }

  listJobs(): ReturnType<AnalysisJobManager['listJobs']> {
    return this.manager.listJobs()
  }

  onJobEvent(listener: Parameters<AnalysisJobManager['onJobEvent']>[0]): () => void {
    return this.manager.onJobEvent(listener)
  }

  listRuns(): AnalysisRunSummary[] {
    return this.runStore.listRuns()
  }

  getRun(runId: unknown): AnalysisRunDetail {
    if (typeof runId !== 'string' || !isSafeAnalysisSegment(runId)) {
      throw new AnalysisServiceError('VALIDATION_ERROR', 'run id 無效')
    }
    return this.runStore.getRun(runId)
  }

  loadResult(runId: unknown): AnalysisLoadedResult {
    if (typeof runId !== 'string' || !isSafeAnalysisSegment(runId)) {
      throw new AnalysisServiceError('VALIDATION_ERROR', 'run id 無效')
    }
    const verified = this.runStore.getVerifiedRunResult(runId, 'derived_fif')
    return { runId, artifactRole: verified.artifact.role, path: verified.path }
  }

  async exportResult(runId: unknown, kind: unknown): Promise<AnalysisExportResult> {
    if (typeof runId !== 'string' || !isSafeAnalysisSegment(runId)) {
      throw new AnalysisServiceError('VALIDATION_ERROR', 'run id 無效')
    }
    if (kind !== 'fif' && kind !== 'manifest') {
      throw new AnalysisServiceError('VALIDATION_ERROR', '匯出類型必須是 fif 或 manifest')
    }
    const source = this.runStore.resolveExportSource(runId, kind)
    if (!this.showSaveDialog) {
      throw new AnalysisServiceError('EXPORT_FAILED', '目前環境不支援另存對話框')
    }
    const dialogResult = await this.showSaveDialog({
      title: kind === 'fif' ? '匯出衍生 FIF' : '匯出 Run Manifest',
      defaultPath: source.suggestedName,
      filters:
        kind === 'fif'
          ? [{ name: 'FIF 腦電訊號', extensions: ['fif'] }]
          : [{ name: 'JSON Manifest', extensions: ['json'] }]
    })
    if (!dialogResult || dialogResult.canceled || !dialogResult.filePath) {
      return { runId, kind, path: '', canceled: true }
    }
    const target = resolvePath(dialogResult.filePath)
    const sourceResolved = resolvePath(source.path)
    const protectedDirs = [resolvePath(this.runStore.runsRoot), resolvePath(this.runStore.stagingRoot)]
    const isProtected = protectedDirs.some(
      (dir) => target === dir || target.startsWith(`${dir}/`) || target.startsWith(`${dir}\\`)
    )
    if (target === sourceResolved || isProtected) {
      throw new AnalysisServiceError('EXPORT_FAILED', '不可覆寫來源或已發布 Run')
    }
    try {
      if (target === resolvePath(this.options.workspaceRoot)) {
        throw new Error('invalid target')
      }
      copyFileSync(source.path, target)
    } catch {
      throw new AnalysisServiceError('EXPORT_FAILED', '匯出檔案失敗')
    }
    return { runId, kind, path: target, canceled: false }
  }

  async saveReport(rawInput: unknown): Promise<AnalysisSaveReportResult> {
    if (this.disposed) throw new AnalysisServiceError('ANALYSIS_DISPOSED', '分析服務已關閉')
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new AnalysisServiceError('VALIDATION_ERROR', '匯出報告參數必須是物件')
    }
    const input = rawInput as Partial<AnalysisSaveReportInput>
    const suggestedRaw = typeof input.suggestedName === 'string' ? input.suggestedName.trim() : ''
    if (suggestedRaw === '' || suggestedRaw.length > 200 || suggestedRaw.includes('/') || suggestedRaw.includes('\\') || suggestedRaw.includes('..')) {
      throw new AnalysisServiceError('VALIDATION_ERROR', 'suggestedName 無效')
    }
    if (input.mimeType !== undefined && (typeof input.mimeType !== 'string' || input.mimeType.length > 128)) {
      throw new AnalysisServiceError('VALIDATION_ERROR', 'mimeType 無效')
    }
    let bytes: Buffer
    try {
      if (typeof input.contentText === 'string') {
        if (typeof input.contentBase64 === 'string') {
          throw new AnalysisServiceError('VALIDATION_ERROR', 'contentText 與 contentBase64 不可同時提供')
        }
        bytes = Buffer.from(input.contentText, 'utf8')
      } else if (typeof input.contentBase64 === 'string') {
        if (input.contentBase64.trim() === '' || !/^[A-Za-z0-9+/=\s]+$/.test(input.contentBase64)) {
          throw new AnalysisServiceError('VALIDATION_ERROR', 'contentBase64 無效')
        }
        bytes = Buffer.from(input.contentBase64.replace(/\s+/g, ''), 'base64')
      } else {
        throw new AnalysisServiceError('VALIDATION_ERROR', '需要 contentText 或 contentBase64')
      }
    } catch (err) {
      if (err instanceof AnalysisServiceError) throw err
      throw new AnalysisServiceError('VALIDATION_ERROR', '匯出內容無效')
    }
    if (bytes.length === 0 || bytes.length > 20 * 1024 * 1024) {
      throw new AnalysisServiceError('VALIDATION_ERROR', '匯出內容大小必須介於 1 byte–20 MiB')
    }
    if (!this.showSaveDialog) {
      throw new AnalysisServiceError('EXPORT_FAILED', '目前環境不支援另存對話框')
    }
    const extension = extname(suggestedRaw).replace('.', '')
    const dialogResult = await this.showSaveDialog({
      title: '匯出 EEG 研究報告／衍生檔',
      defaultPath: suggestedRaw,
      filters: extension
        ? [{ name: `${extension.toUpperCase()} 檔案`, extensions: [extension] }]
        : undefined
    })
    if (!dialogResult || dialogResult.canceled || !dialogResult.filePath) {
      return { saved: false, path: '', canceled: true, sizeBytes: 0 }
    }
    const target = resolvePathForSave(dialogResult.filePath)
    try {
      mkdirSync(dirname(target), { recursive: true })
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, bytes, { mode: 0o600 })
      const { renameSync, unlinkSync } = require('node:fs') as typeof import('node:fs')
      try {
        renameSync(tmp, target)
      } catch (err) {
        try {
          unlinkSync(tmp)
        } catch {
          /* ignore */
        }
        throw err
      }
    } catch {
      throw new AnalysisServiceError('EXPORT_FAILED', '匯出檔案寫入失敗')
    }
    return { saved: true, path: target, canceled: false, sizeBytes: bytes.length }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const previews = [...this.activePreviews.values()]
    for (const active of previews) {
      if (active.timer) clearTimeout(active.timer)
      active.timer = null
      if (!active.settled) {
        active.settled = true
        active.reject(new AnalysisServiceError('ANALYSIS_DISPOSED', '分析服務已關閉'))
      }
      if (active.handle) {
        try {
          await this.manager.executor.terminate(active.handle, {
            graceMs: this.manager.terminateGraceMs
          })
        } catch {
          /* ignore */
        }
      }
    }
    this.activePreviews.clear()
    await this.manager.dispose()
  }
}

export function isAnalysisServiceError(err: unknown): err is AnalysisServiceError {
  return err instanceof AnalysisServiceError
}

export function safeAnalysisError(
  err: unknown,
  fallbackCode = 'ANALYSIS_ERROR'
): { code: string; message: string } {
  if (err instanceof AnalysisServiceError) {
    return { code: err.code, message: sanitizeAnalysisMessage(err.message) }
  }
  if (isAnalysisRecord(err)) {
    const code = typeof err.code === 'string' ? err.code : fallbackCode
    const message = typeof err.message === 'string' ? err.message : '分析操作失敗'
    return { code, message: sanitizeAnalysisMessage(message) }
  }
  return { code: fallbackCode, message: sanitizeAnalysisMessage(String(err ?? '分析操作失敗')) }
}

export { AnalysisServiceError }

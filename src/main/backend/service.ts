import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { isRecord } from '../../shared/validation'
import type {
  BackendConfigState,
  BackendConnectionStatus,
  BackendEegAnalysisResult,
  BackendInfo,
  DatasetGateDecision,
  DatasetSummary,
  DatasetVerifyInput,
  DeploymentParquetRecordRequest,
  DeploymentParquetRecordResult
} from '../../shared/types'
import { httpRequest, PacsHttpError } from '../pacs/http'
import type { BackendConfigStore, SaveBackendConfigResult } from './config-store'

export const BACKEND_HEALTH_TIMEOUT_MS = 5000
export const BACKEND_ANALYZE_TIMEOUT_MS = 120000
export const BACKEND_MAX_UPLOAD_BYTES = 200 * 1024 * 1024
const BACKEND_MAX_RESPONSE_BYTES = 16 * 1024 * 1024

export class BackendServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'BackendServiceError'
  }
}

export interface BackendServiceOptions {
  store: BackendConfigStore
  now?: () => number
  healthTimeoutMs?: number
  analyzeTimeoutMs?: number
}

interface UploadPart {
  field: 'file' | 'companions'
  path: string
  name: string
}

function sizeText(bytes: number): string {
  const mb = bytes / (1024 * 1024)
  return `${Math.round(mb * 10) / 10} MB`
}

function describeHttpError(err: unknown, timeoutMs: number): string {
  if (err instanceof PacsHttpError) {
    if (err.code === 'TIMEOUT') return `連線逾時（${Math.round(timeoutMs / 1000)} 秒內未回應）`
    if (err.code === 'TLS_ERROR') return `TLS 憑證驗證失敗：${err.message}`
    return err.message
  }
  if (err instanceof Error && err.message !== '') return err.message
  return '網路請求失敗'
}

function sanitizeHeaderFilename(name: string): string {
  return name.replace(/["\r\n\\]/g, '_')
}

function buildMultipart(parts: Array<{ field: string; name: string; data: Buffer }>, boundary: string): Buffer {
  const chunks: Buffer[] = []
  for (const part of parts) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${part.field}"; filename="${sanitizeHeaderFilename(part.name)}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
        'utf8'
      )
    )
    chunks.push(part.data)
    chunks.push(Buffer.from('\r\n', 'utf8'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'))
  return Buffer.concat(chunks)
}

function parseErrorDetail(body: Buffer): string {
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'))
    if (isRecord(parsed)) {
      if (typeof parsed.message === 'string' && parsed.message.trim() !== '') return parsed.message.trim()
      const detail = parsed.detail
      if (typeof detail === 'string' && detail.trim() !== '') return detail.trim()
      if (isRecord(detail) && typeof detail.message === 'string' && detail.message.trim() !== '') {
        return detail.message.trim()
      }
      if (Array.isArray(detail)) {
        const messages = detail
          .map((entry) => (isRecord(entry) && typeof entry.msg === 'string' ? entry.msg : ''))
          .filter((msg) => msg !== '')
        if (messages.length > 0) return messages.join('；')
      }
    }
  } catch {
    /* not JSON */
  }
  return ''
}

function toBackendInfo(raw: unknown): BackendInfo | null {
  if (!isRecord(raw)) return null
  if (raw.status !== 'ok') return null
  const str = (value: unknown, fallback: string): string =>
    typeof value === 'string' && value.trim() !== '' ? value : fallback
  return {
    service: str(raw.service, 'mia-backend'),
    version: str(raw.version, ''),
    pythonVersion: str(raw.pythonVersion, ''),
    mneVersion: str(raw.mneVersion, ''),
    torchVersion: str(raw.torchVersion, ''),
    cudaAvailable: raw.cudaAvailable === true,
    deviceName: str(raw.deviceName, 'CPU')
  }
}

function toAnalysisResult(raw: unknown): BackendEegAnalysisResult | null {
  if (!isRecord(raw)) return null
  const file = raw.file
  const engine = raw.engine
  if (!isRecord(file) || !isRecord(engine) || !Array.isArray(raw.channels)) return null
  if (typeof file.name !== 'string' || typeof engine.device !== 'string') return null
  const channels = raw.channels.filter(
    (ch): ch is Record<string, unknown> =>
      isRecord(ch) &&
      typeof ch.name === 'string' &&
      typeof ch.dominantFrequencyHz === 'number' &&
      isRecord(ch.bands) &&
      isRecord(ch.relativeBands)
  )
  if (channels.length !== raw.channels.length) return null
  return raw as unknown as BackendEegAnalysisResult
}

/**
 * Main-process client for the remote FastAPI GPU backend on x570. All
 * requests originate here so the renderer never sees the API token and the
 * renderer CSP can stay `connect-src 'self'`.
 */
export class BackendService {
  private readonly now: () => number

  constructor(private readonly options: BackendServiceOptions) {
    this.now = options.now ?? (() => Date.now())
  }

  getConfig(): BackendConfigState {
    return this.options.store.getState()
  }

  saveConfig(raw: unknown): SaveBackendConfigResult {
    return this.options.store.save(raw)
  }

  /** True when a remote backend URL has been configured. */
  isConfigured(): boolean {
    return Boolean(this.options.store.getConnection().url)
  }

  /**
   * Generic authenticated JSON request for main-process services (PyTorch
   * workbench runtime). Errors keep backend codes for structured UI messages.
   */
  async requestJson(
    method: 'GET' | 'POST' | 'DELETE',
    pathname: string,
    body?: unknown,
    timeoutMs = 30000
  ): Promise<unknown> {
    const { url, token } = this.options.store.getConnection()
    if (!url) {
      throw new BackendServiceError('BACKEND_NOT_CONFIGURED', '尚未設定遠端後端 URL，請先於設定頁設定。')
    }
    if (pathname !== '' && !pathname.startsWith('/')) {
      throw new BackendServiceError('VALIDATION_ERROR', '後端路徑格式無效')
    }
    let response
    try {
      response = await httpRequest({
        url: `${url}${pathname}`,
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8'),
        timeoutMs,
        maxBytes: BACKEND_MAX_RESPONSE_BYTES,
        ...(token ? { auth: { type: 'bearer' as const, token } } : {})
      })
    } catch (err) {
      throw new BackendServiceError('NETWORK_ERROR', describeHttpError(err, timeoutMs))
    }
    if (response.status < 200 || response.status >= 300) {
      const detail = parseErrorDetail(response.body)
      let backendCode = ''
      try {
        const parsed: unknown = JSON.parse(response.body.toString('utf8'))
        if (isRecord(parsed) && typeof parsed.code === 'string') backendCode = parsed.code
      } catch {
        /* non-JSON error body */
      }
      if (response.status === 401) {
        throw new BackendServiceError(
          backendCode || 'BACKEND_UNAUTHORIZED',
          detail !== '' ? `後端驗證失敗（HTTP 401）：${detail}` : '後端驗證失敗（HTTP 401）：請檢查 API Token'
        )
      }
      throw new BackendServiceError(
        backendCode || 'HTTP_ERROR',
        detail !== '' ? `後端回應 HTTP ${response.status}：${detail}` : `後端回應 HTTP ${response.status}`
      )
    }
    try {
      return JSON.parse(response.body.toString('utf8')) as unknown
    } catch {
      throw new BackendServiceError('INVALID_RESPONSE', '後端回應不是有效的 JSON')
    }
  }

  /**
   * Record a bounded in-memory batch using the backend Parquet runtime
   * (create session -> append -> finalize). Returns only the immutable summary.
   */
  async recordParquet(rawRequest: DeploymentParquetRecordRequest): Promise<DeploymentParquetRecordResult> {
    if (!rawRequest || typeof rawRequest !== 'object') {
      throw new BackendServiceError('VALIDATION_ERROR', 'Parquet 錄製參數必須是物件')
    }
    const channelCount = rawRequest.channelCount
    const samplingRateHz = rawRequest.samplingRateHz
    if (!Number.isInteger(channelCount) || channelCount < 1 || channelCount > 256) {
      throw new BackendServiceError('VALIDATION_ERROR', 'channelCount 必須是 1–256 整數')
    }
    if (!Number.isFinite(samplingRateHz) || samplingRateHz <= 0) {
      throw new BackendServiceError('VALIDATION_ERROR', 'samplingRateHz 必須是正有限數')
    }
    const timestamps = rawRequest.timestamps
    const raw = rawRequest.raw
    const filtered = rawRequest.filtered
    if (
      !Array.isArray(timestamps) ||
      timestamps.length < 1 ||
      timestamps.length > 8192 ||
      timestamps.some((value) => !Number.isFinite(value))
    ) {
      throw new BackendServiceError('VALIDATION_ERROR', 'timestamps 必須是最多 8192 個有限數字')
    }
    const validMatrix = (matrix: unknown, label: string): matrix is number[][] => {
      if (!Array.isArray(matrix) || matrix.length !== channelCount) return false
      return matrix.every(
        (row) =>
          Array.isArray(row) &&
          row.length === timestamps.length &&
          row.every((value) => typeof value === 'number' && Number.isFinite(value))
      )
    }
    if (!validMatrix(raw, 'raw') || !validMatrix(filtered, 'filtered')) {
      throw new BackendServiceError('VALIDATION_ERROR', 'raw／filtered 形狀必須是 (channels, samples)')
    }
    if (
      rawRequest.marker !== undefined &&
      (!Array.isArray(rawRequest.marker) ||
        rawRequest.marker.length !== timestamps.length ||
        rawRequest.marker.some((value) => !Number.isInteger(value)))
    ) {
      throw new BackendServiceError('VALIDATION_ERROR', 'marker 必須是與 timestamps 等長的整數陣列')
    }
    const compression = rawRequest.compression ?? 'zstd'
    if (!['zstd', 'snappy', 'gzip', 'none'].includes(compression)) {
      throw new BackendServiceError('VALIDATION_ERROR', 'compression 無效')
    }
    const created = await this.requestJson('POST', '/api/v1/deployment/parquet/sessions', {
      channelCount,
      samplingRateHz,
      batchSamples: Math.min(timestamps.length, 1600),
      ...(compression !== 'zstd' ? { compression } : {})
    })
    if (!isRecord(created) || typeof created.recording_id !== 'string') {
      throw new BackendServiceError('INVALID_RESPONSE', '後端未回傳 Parquet 工作階段')
    }
    const recordingId = created.recording_id
    try {
      const appended = await this.requestJson(
        'POST',
        `/api/v1/deployment/parquet/sessions/${encodeURIComponent(recordingId)}/batches`,
        {
          timestamps,
          raw,
          filtered,
          ...(rawRequest.marker !== undefined ? { marker: rawRequest.marker } : {})
        },
        30000
      )
      if (!isRecord(appended)) {
        throw new BackendServiceError('INVALID_RESPONSE', '後端未回傳 Parquet batch 回應')
      }
      const finalized = await this.requestJson(
        'POST',
        `/api/v1/deployment/parquet/sessions/${encodeURIComponent(recordingId)}/finalize`,
        undefined,
        30000
      )
      if (
        !isRecord(finalized) ||
        typeof finalized.sha256 !== 'string' ||
        typeof finalized.samples !== 'number'
      ) {
        throw new BackendServiceError('INVALID_RESPONSE', '後端未回傳 Parquet 完成摘要')
      }
      return {
        recordingId,
        sha256: finalized.sha256,
        samples: finalized.samples,
        rows: typeof finalized.rows === 'number' ? finalized.rows : 0,
        rowGroups: typeof finalized.row_groups === 'number' ? finalized.row_groups : 0,
        droppedSamples: typeof finalized.dropped_samples === 'number' ? finalized.dropped_samples : 0,
        compression: typeof finalized.compression === 'string' ? finalized.compression : compression
      }
    } catch (err) {
      await this.requestJson(
        'DELETE',
        `/api/v1/deployment/parquet/sessions/${encodeURIComponent(recordingId)}`,
        undefined,
        1000
      ).catch(() => {})
      throw err
    }
  }

  async testConnection(): Promise<BackendConnectionStatus> {
    const { url } = this.options.store.getConnection()
    if (!url) {
      return { state: 'error', message: '尚未設定遠端後端 URL，請先於設定頁輸入 x570 後端網址。' }
    }
    const timeoutMs = this.options.healthTimeoutMs ?? BACKEND_HEALTH_TIMEOUT_MS
    const started = this.now()
    try {
      const response = await httpRequest({
        url: `${url}/health`,
        method: 'GET',
        timeoutMs,
        maxBytes: 1024 * 1024
      })
      const latencyMs = Math.max(0, Math.round(this.now() - started))
      const info = toBackendInfo(JSON.parse(response.body.toString('utf8')))
      if (response.status < 200 || response.status >= 300) {
        const detail = parseErrorDetail(response.body)
        return {
          state: 'error',
          latencyMs,
          message: detail !== '' ? `HTTP ${response.status}：${detail}` : `後端回應 HTTP ${response.status}`
        }
      }
      if (!info) return { state: 'error', latencyMs, message: '後端健康檢查回應格式無效' }
      return { state: 'success', latencyMs, info }
    } catch (err) {
      return { state: 'error', message: describeHttpError(err, timeoutMs) }
    }
  }

  private async governanceRequest(
    method: 'GET' | 'POST',
    pathname: string,
    body?: unknown
  ): Promise<unknown> {
    const { url, token } = this.options.store.getConnection()
    if (!url) {
      throw new BackendServiceError('BACKEND_NOT_CONFIGURED', '尚未設定遠端後端 URL，請先於設定頁設定。')
    }
    const timeoutMs = this.options.healthTimeoutMs ?? BACKEND_HEALTH_TIMEOUT_MS
    let response
    try {
      response = await httpRequest({
        url: `${url}${pathname}`,
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8'),
        timeoutMs,
        maxBytes: BACKEND_MAX_RESPONSE_BYTES,
        ...(token ? { auth: { type: 'bearer' as const, token } } : {})
      })
    } catch (err) {
      throw new BackendServiceError('NETWORK_ERROR', describeHttpError(err, timeoutMs))
    }
    if (response.status < 200 || response.status >= 300) {
      const detail = parseErrorDetail(response.body)
      if (response.status === 401) {
        throw new BackendServiceError(
          'BACKEND_UNAUTHORIZED',
          detail !== '' ? `後端驗證失敗（HTTP 401）：${detail}` : '後端驗證失敗（HTTP 401）：請檢查 API Token'
        )
      }
      throw new BackendServiceError(
        'HTTP_ERROR',
        detail !== '' ? `後端回應 HTTP ${response.status}：${detail}` : `後端回應 HTTP ${response.status}`
      )
    }
    try {
      return JSON.parse(response.body.toString('utf8')) as unknown
    } catch {
      throw new BackendServiceError('INVALID_RESPONSE', '後端回應不是有效的 JSON')
    }
  }

  async listDatasets(): Promise<DatasetSummary[]> {
    const parsed = await this.governanceRequest('GET', '/api/v1/datasets')
    if (!isRecord(parsed) || !Array.isArray(parsed.datasets)) {
      throw new BackendServiceError('INVALID_RESPONSE', '後端資料集清單格式無效')
    }
    return parsed.datasets.filter(isRecord).map((item) => item as unknown as DatasetSummary)
  }

  async verifyDataset(input: DatasetVerifyInput): Promise<DatasetGateDecision> {
    const datasetId = input.datasetId.trim()
    const version = input.version.trim()
    if (!datasetId || !version) {
      throw new BackendServiceError('VALIDATION_ERROR', '缺少 dataset_id 或 version')
    }
    const body: Record<string, unknown> = { action: input.action }
    if (input.commercial) body.commercial = true
    if (input.ci) body.ci = true
    if (input.destination !== undefined) body.destination = input.destination
    const parsed = await this.governanceRequest(
      'POST',
      `/api/v1/datasets/${encodeURIComponent(datasetId)}/${encodeURIComponent(version)}/verify`,
      body
    )
    if (!isRecord(parsed) || typeof parsed.allowed !== 'boolean') {
      throw new BackendServiceError('INVALID_RESPONSE', '後端 gate 回應格式無效')
    }
    return parsed as unknown as DatasetGateDecision
  }

  async analyzeEeg(path: string): Promise<BackendEegAnalysisResult> {
    const { url, token } = this.options.store.getConnection()
    if (!url) {
      throw new BackendServiceError('BACKEND_NOT_CONFIGURED', '尚未設定遠端後端 URL，請先於設定頁設定。')
    }
    const trimmed = path.trim()
    if (trimmed === '') throw new BackendServiceError('VALIDATION_ERROR', '缺少 EEG 檔案路徑')
    let stat
    try {
      stat = statSync(trimmed)
    } catch {
      throw new BackendServiceError('FILE_NOT_FOUND', `找不到 EEG 檔案：${trimmed}`)
    }
    if (!stat.isFile()) throw new BackendServiceError('FILE_NOT_FOUND', `路徑不是檔案：${trimmed}`)
    if (stat.size > BACKEND_MAX_UPLOAD_BYTES) {
      throw new BackendServiceError('BACKEND_FILE_TOO_LARGE', `檔案超過遠端上傳上限（${sizeText(BACKEND_MAX_UPLOAD_BYTES)}）`)
    }

    const parts: UploadPart[] = [{ field: 'file', path: trimmed, name: basename(trimmed) }]
    const ext = extname(trimmed).toLowerCase()
    const companionExts = ext === '.vhdr' ? ['.eeg', '.vmrk'] : ext === '.set' ? ['.fdt'] : []
    const base = trimmed.slice(0, trimmed.length - ext.length)
    for (const companionExt of companionExts) {
      const companionPath = `${base}${companionExt}`
      if (existsSync(companionPath)) {
        try {
          if (statSync(companionPath).isFile()) {
            parts.push({ field: 'companions', path: companionPath, name: basename(companionPath) })
          }
        } catch {
          /* ignore unreadable companion */
        }
      }
    }
    const totalBytes = parts.reduce((sum, part) => sum + statSync(part.path).size, 0)
    if (totalBytes > BACKEND_MAX_UPLOAD_BYTES) {
      throw new BackendServiceError('BACKEND_FILE_TOO_LARGE', `上傳檔案總大小超過上限（${sizeText(BACKEND_MAX_UPLOAD_BYTES)}）`)
    }
    const multipartParts = parts.map((part) => ({
      field: part.field,
      name: part.name,
      data: readFileSync(part.path)
    }))
    const boundary = `----miaBoundary${randomUUID().replace(/-/g, '')}`
    const body = buildMultipart(multipartParts, boundary)
    const timeoutMs = this.options.analyzeTimeoutMs ?? BACKEND_ANALYZE_TIMEOUT_MS

    let response
    try {
      response = await httpRequest({
        url: `${url}/api/v1/eeg/analyze`,
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body,
        timeoutMs,
        maxBytes: BACKEND_MAX_RESPONSE_BYTES,
        ...(token ? { auth: { type: 'bearer' as const, token } } : {})
      })
    } catch (err) {
      const code = err instanceof PacsHttpError && err.code === 'TIMEOUT' ? 'TIMEOUT' : 'NETWORK_ERROR'
      throw new BackendServiceError(code, describeHttpError(err, timeoutMs))
    }

    if (response.status < 200 || response.status >= 300) {
      const detail = parseErrorDetail(response.body)
      if (response.status === 401) {
        throw new BackendServiceError('BACKEND_UNAUTHORIZED', detail !== '' ? `後端驗證失敗（HTTP 401）：${detail}` : '後端驗證失敗（HTTP 401）：請檢查 API Token')
      }
      if (response.status === 413) {
        throw new BackendServiceError('BACKEND_FILE_TOO_LARGE', detail !== '' ? detail : '上傳檔案超過後端大小上限')
      }
      if (response.status === 422) {
        throw new BackendServiceError('BACKEND_ANALYSIS_FAILED', detail !== '' ? `分析失敗：${detail}` : '分析失敗：檔案無法解析')
      }
      throw new BackendServiceError('HTTP_ERROR', detail !== '' ? `後端回應 HTTP ${response.status}：${detail}` : `後端回應 HTTP ${response.status}`)
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(response.body.toString('utf8'))
    } catch {
      throw new BackendServiceError('INVALID_RESPONSE', '後端回應不是有效的 JSON')
    }
    const result = toAnalysisResult(parsed)
    if (!result) throw new BackendServiceError('INVALID_RESPONSE', '後端分析結果格式無效')
    return result
  }
}

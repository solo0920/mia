import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, relative, resolve } from 'node:path'
import { parseJsonc, parseVsCodeTheme } from '../../shared/code-theme'
import { LocalLlmError, LocalLlmStore } from './local-llm'
import {
  PYTORCH_ANALYZER_VERSION,
  analyzePyTorchSource
} from '../../shared/pytorch-analysis'
import type {
  ImportedCodeTheme,
  PyTorchAcceptanceDataset,
  PyTorchAutomationContext,
  PyTorchAutomationEvaluationInput,
  PyTorchAutomationEvaluationReport,
  PyTorchAutomationHpoInput,
  PyTorchAutomationPromotionInput,
  PyTorchAutomationProvenanceInput,
  PyTorchAutomationProvenanceResult,
  PyTorchAutomationProvenanceVerifyInput,
  PyTorchAutomationQualityInput,
  PyTorchAutomationQualityReport,
  PyTorchAutomationReloadInput,
  PyTorchAutomationTriggerInput,
  PyTorchAutomationVerifyResult,
  PyTorchComparisonReport,
  PyTorchAdaptInput,
  PyTorchAdaptReport,
  PyTorchBenchmarkReport,
  PyTorchDeploymentActionResult,
  PyTorchEvaluationReport,
  PyTorchEvaluationRequest,
  PyTorchExperimentReport,
  PyTorchExportReport,
  PyTorchHpoStudy,
  PyTorchPromotionResult,
  PyTorchRetrainTriggerReport,
  PyTorchExperimentSubmitInput,
  PyTorchGateReport,
  PyTorchInterpretabilityReport,
  PyTorchLifecycleCreateInput,
  PyTorchLocalLlmConfig,
  PyTorchLocalLlmConfigInput,
  PyTorchLocalLlmGuide,
  PyTorchLifecycleTransitionInput,
  PyTorchMetric,
  PyTorchModelLifecycleVersion,
  PyTorchModelIO,
  PyTorchModelOverview,
  PyTorchModelCard,
  PyTorchModelRecord,
  PyTorchModelSource,
  PyTorchModelSummary,
  PyTorchRecordArtifact,
  PyTorchRecordStatus,
  PyTorchSaveSourceInput,
  PyTorchSaveSourceResult,
  PyTorchSourceAnalysis,
  PyTorchTrainingJob,
  PyTorchTrainingSubmitInput,
  PyTorchThresholdConfirmInput,
  PyTorchThresholdPolicy,
  PyTorchTrustAuditEvent,
  PyTorchWorkbenchConfig,
  PyTorchWorkbenchContext
} from '../../shared/types'

const SCHEMA_VERSION = 1
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_SOURCE_BYTES = 2 * 1024 * 1024
const MAX_RECORDS_BYTES = 2 * 1024 * 1024
const MAX_THEME_BYTES = 1024 * 1024
const MAX_THEME_INCLUDE_DEPTH = 5
const MAX_ANALYSIS_CACHE_ENTRIES = 64
const SHA256_RE = /^[0-9a-f]{64}$/
const RECORD_STATUSES = new Set<PyTorchRecordStatus>([
  'draft',
  'training',
  'completed',
  'evaluated',
  'failed'
])
const SOURCE_LANGUAGES: Record<string, string> = {
  '.py': 'python',
  '.json': 'json',
  '.jsonc': 'json',
  '.md': 'markdown',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml'
}

export class PyTorchServiceError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'PyTorchServiceError'
    this.code = code
  }
}

export interface PyTorchBackendTransport {
  isConfigured?: () => boolean
  requestJson(
    method: 'GET' | 'POST',
    pathname: string,
    body?: unknown,
    options?: { timeoutMs?: number }
  ): Promise<unknown>
}

export interface PyTorchServiceOptions {
  modelsRoot: string
  workspaceRoot?: string
  /** Additional roots searched when resolving workspace-relative source paths. */
  sourceRoots?: string[]
  pickThemeFile?: () => Promise<string | null>
  /** Directory for persisted tooltip analysis cache (per source SHA-256). */
  cacheDir?: string
  /** Main-process transport to the remote FastAPI workbench runtime. */
  backend?: PyTorchBackendTransport
  /** Optional local LLM guide store (loopback OpenAI-compatible endpoint). */
  localLlm?: LocalLlmStore
  now?: () => Date
}

export function isSafePyTorchSegment(value: unknown): value is string {
  return typeof value === 'string' && MODEL_ID_RE.test(value) && value !== '.' && value !== '..'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function pick(mapping: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (key in mapping && mapping[key] !== null && mapping[key] !== undefined) return mapping[key]
  }
  return undefined
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function toPosix(value: string): string {
  return value.split('\\').join('/')
}

function readJsonFile(filePath: string, code: string, maxBytes: number): unknown {
  let stat
  try {
    stat = statSync(filePath)
  } catch {
    throw new PyTorchServiceError(code, `無法讀取檔案：${basename(filePath)}`)
  }
  if (!stat.isFile()) throw new PyTorchServiceError(code, `不是檔案：${basename(filePath)}`)
  if (stat.size > maxBytes) {
    throw new PyTorchServiceError(code, `檔案過大（上限 ${maxBytes} bytes）：${basename(filePath)}`)
  }
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    throw new PyTorchServiceError(code, `無法讀取檔案：${basename(filePath)}`)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new PyTorchServiceError(code, `JSON 格式無效：${basename(filePath)}`)
  }
}

function normalizeScalar(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((part) => String(part)).join(', ')
  if (isRecord(value)) return JSON.stringify(value)
  return String(value)
}

function normalizeIo(raw: unknown): PyTorchModelIO[] {
  if (!Array.isArray(raw)) return []
  const result: PyTorchModelIO[] = []
  raw.forEach((item, index) => {
    if (typeof item === 'string') {
      result.push({ name: item, shape: '' })
      return
    }
    if (!isRecord(item)) return
    const shapeRaw = pick(item, 'shape', 'dims')
    const shape = Array.isArray(shapeRaw)
      ? `[${shapeRaw.map((part) => String(part)).join(', ')}]`
      : shapeRaw === undefined || shapeRaw === null
        ? ''
        : String(shapeRaw)
    const entry: PyTorchModelIO = {
      name: cleanString(pick(item, 'name', 'label')) ?? `input-${index + 1}`,
      shape
    }
    const dtype = cleanString(pick(item, 'dtype', 'type'))
    if (dtype) entry.dtype = dtype
    const description = cleanString(pick(item, 'description', 'desc'))
    if (description) entry.description = description
    result.push(entry)
  })
  return result
}

function normalizeMetrics(raw: unknown): PyTorchMetric[] {
  const metrics: PyTorchMetric[] = []
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'number' || typeof value === 'string') {
        metrics.push({ name: key, value })
      }
    }
    return metrics
  }
  if (!Array.isArray(raw)) return []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const name = cleanString(pick(item, 'name', 'key', 'id'))
    const value = pick(item, 'value', 'score')
    if (!name || !(typeof value === 'number' || typeof value === 'string')) continue
    const metric: PyTorchMetric = { name, value }
    const label = cleanString(item.label)
    if (label) metric.label = label
    const split = cleanString(item.split)
    if (split) metric.split = split
    if (typeof item.higherIsBetter === 'boolean') metric.higherIsBetter = item.higherIsBetter
    else if (typeof item.higher_is_better === 'boolean') metric.higherIsBetter = item.higher_is_better
    metrics.push(metric)
  }
  return metrics
}

function normalizeEnvironment(raw: unknown): Record<string, string | number | boolean | null> {
  if (!isRecord(raw)) return {}
  const result: Record<string, string | number | boolean | null> = {}
  for (const [key, value] of Object.entries(raw)) {
    result[key] = normalizeScalar(value)
  }
  return result
}

function normalizeArtifacts(raw: unknown): PyTorchRecordArtifact[] {
  if (!Array.isArray(raw)) return []
  const result: PyTorchRecordArtifact[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      result.push({ name: item })
      continue
    }
    if (!isRecord(item)) continue
    const name = cleanString(pick(item, 'name', 'path', 'file'))
    if (!name) continue
    const artifact: PyTorchRecordArtifact = { name }
    const pathValue = cleanString(item.path)
    if (pathValue) artifact.path = pathValue
    const sha = cleanString(pick(item, 'sha256', 'sha'))
    if (sha) artifact.sha256 = sha.toLowerCase()
    const size = pick(item, 'sizeBytes', 'size_bytes', 'size')
    if (typeof size === 'number' && Number.isFinite(size) && size >= 0) {
      artifact.sizeBytes = Math.floor(size)
    }
    result.push(artifact)
  }
  return result
}

function normalizeRecord(
  raw: unknown,
  index: number,
  modelVersion: string,
  warnings: string[]
): PyTorchModelRecord | null {
  if (!isRecord(raw)) return null
  const recordId = cleanString(pick(raw, 'id', 'recordId', 'record_id')) ?? `record-${index + 1}`
  if (!isSafePyTorchSegment(recordId)) {
    warnings.push(`記錄 id 不安全，已略過：${recordId}`)
    return null
  }
  const statusRaw = cleanString(raw.status) ?? 'completed'
  let status = statusRaw.toLowerCase() as PyTorchRecordStatus
  if (!RECORD_STATUSES.has(status)) {
    warnings.push(`記錄 ${recordId} 狀態無效（${statusRaw}），以 draft 表示`)
    status = 'draft'
  }
  const createdRaw = pick(raw, 'createdAt', 'created_at', 'timestamp', 'finishedAt', 'finished_at')
  const created = cleanString(createdRaw) ?? ''
  const started = cleanString(pick(raw, 'startedAt', 'started_at'))
  const finished = cleanString(pick(raw, 'finishedAt', 'finished_at'))
  const seedRaw = pick(raw, 'seed')
  const seed = typeof seedRaw === 'number' && Number.isInteger(seedRaw) ? seedRaw : null
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map((tag) => String(tag).trim()).filter((tag) => tag !== '')
    : []
  return {
    id: recordId,
    title: cleanString(pick(raw, 'title', 'name')) ?? recordId,
    version: cleanString(raw.version) ?? modelVersion,
    status,
    createdAt: created || started || finished || '',
    startedAt: started,
    finishedAt: finished,
    dataset: cleanString(pick(raw, 'dataset', 'datasetId', 'dataset_id')),
    seed,
    notes: cleanString(pick(raw, 'notes', 'note', 'description')),
    tags,
    metrics: normalizeMetrics(raw.metrics),
    environment: normalizeEnvironment(pick(raw, 'environment', 'env')),
    artifacts: normalizeArtifacts(raw.artifacts)
  }
}

function sortRecords(records: PyTorchModelRecord[]): PyTorchModelRecord[] {
  return [...records].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
}

export class PyTorchService {
  private readonly modelsRoot: string
  private readonly sourceRoots: string[]
  private readonly pickThemeFile?: () => Promise<string | null>
  private readonly cacheDir: string
  private readonly backend?: PyTorchBackendTransport
  private readonly localLlm?: LocalLlmStore
  private readonly now: () => Date

  constructor(options: PyTorchServiceOptions) {
    this.modelsRoot = resolve(options.modelsRoot)
    const workspaceRoot = options.workspaceRoot ? resolve(options.workspaceRoot) : dirname(this.modelsRoot)
    const roots = [workspaceRoot, ...(options.sourceRoots ?? []).map((root) => resolve(root)), this.modelsRoot]
    this.sourceRoots = [...new Set(roots)]
    this.pickThemeFile = options.pickThemeFile
    this.cacheDir = resolve(options.cacheDir ?? resolve(workspaceRoot, 'var', 'mia-cache', 'pytorch-analysis'))
    this.backend = options.backend
    this.localLlm = options.localLlm
    this.now = options.now ?? (() => new Date())
  }

  getModelsRoot(): string {
    return this.modelsRoot
  }

  overview(): PyTorchModelOverview {
    const generatedAt = new Date().toISOString()
    const warnings: string[] = []
    const models: PyTorchModelSummary[] = []
    if (!existsSync(this.modelsRoot)) {
      warnings.push(`找不到模型目錄：${this.modelsRoot}`)
      return { modelsRoot: this.modelsRoot, models, generatedAt, warnings }
    }
    let entries: string[]
    try {
      entries = readdirSync(this.modelsRoot).sort((a, b) => a.localeCompare(b))
    } catch {
      warnings.push(`無法讀取模型目錄：${this.modelsRoot}`)
      return { modelsRoot: this.modelsRoot, models, generatedAt, warnings }
    }
    const seenIds = new Set<string>()
    for (const name of entries) {
      if (name.startsWith('.')) continue
      const modelDir = resolve(this.modelsRoot, name)
      let directory = false
      try {
        directory = lstatSync(modelDir).isDirectory()
      } catch {
        directory = false
      }
      if (!directory) continue
      if (!existsSync(resolve(modelDir, 'model.json'))) continue
      try {
        const { model } = this.loadModel(modelDir, name)
        if (seenIds.has(model.id)) {
          warnings.push(`${name}: 重複的模型 id ${model.id}`)
          continue
        }
        seenIds.add(model.id)
        for (const warning of model.warnings) warnings.push(`${model.id}: ${warning}`)
        models.push(model)
      } catch (err) {
        if (err instanceof PyTorchServiceError) warnings.push(`${name}: ${err.message}`)
        else warnings.push(`${name}: 無法載入模型`)
      }
    }
    return { modelsRoot: this.modelsRoot, models, generatedAt, warnings }
  }

  private resolveSource(rawSource: string, modelDir: string): { path: string; displayPath: string } {
    if (
      rawSource.startsWith('/') ||
      rawSource.startsWith('\\') ||
      /^[A-Za-z]:[\\/]/.test(rawSource) ||
      isAbsolute(rawSource)
    ) {
      throw new PyTorchServiceError('UNSAFE_SOURCE_PATH', `模型來源不可為絕對路徑：${rawSource}`)
    }
    // Manifest sources may be model-relative (model.py) or workspace-relative
    // (backend/training/eegnet.py). Every candidate must stay inside an allowed
    // source root after symlink resolution.
    const searchRoots = [...new Set([...this.sourceRoots, modelDir])]
    let firstAllowed: string | null = null
    for (const root of searchRoots) {
      const rootReal = this.safeRealpath(root)
      if (!rootReal) continue
      const candidate = resolve(rootReal, rawSource)
      if (!isInside(rootReal, candidate)) continue
      if (firstAllowed === null) firstAllowed = candidate
      if (!existsSync(candidate)) continue
      let candidateReal: string
      try {
        candidateReal = realpathSync(candidate)
      } catch {
        continue
      }
      if (!isInside(rootReal, candidateReal)) {
        throw new PyTorchServiceError('UNSAFE_SOURCE_PATH', `模型來源超出允許目錄：${rawSource}`)
      }
      let stat
      try {
        stat = statSync(candidateReal)
      } catch {
        continue
      }
      if (!stat.isFile()) continue
      return { path: candidateReal, displayPath: this.displayPath(candidateReal) }
    }
    if (firstAllowed === null) {
      throw new PyTorchServiceError('UNSAFE_SOURCE_PATH', `模型來源超出允許目錄：${rawSource}`)
    }
    throw new PyTorchServiceError('SOURCE_NOT_FOUND', `找不到模型原始碼：${rawSource}`)
  }

  private safeRealpath(path: string): string | null {
    try {
      return realpathSync(path)
    } catch {
      try {
        return resolve(path)
      } catch {
        return null
      }
    }
  }

  private displayPath(absPath: string): string {
    for (const root of this.sourceRoots) {
      const rootReal = this.safeRealpath(root)
      if (!rootReal) continue
      if (isInside(rootReal, absPath)) return toPosix(relative(rootReal, absPath))
    }
    return basename(absPath)
  }

  private loadModel(modelDir: string, dirName: string): { model: PyTorchModelSummary; sourcePath: string } {
    const manifestPath = resolve(modelDir, 'model.json')
    const raw = readJsonFile(manifestPath, 'MANIFEST_INVALID', MAX_MANIFEST_BYTES)
    if (!isRecord(raw)) throw new PyTorchServiceError('MANIFEST_INVALID', 'model.json 必須是 JSON 物件')
    const schemaVersion = pick(raw, 'schemaVersion', 'schema_version') ?? SCHEMA_VERSION
    if (schemaVersion !== SCHEMA_VERSION) {
      throw new PyTorchServiceError('MANIFEST_INVALID', `不支援的 model.json schemaVersion：${String(schemaVersion)}`)
    }
    const warnings: string[] = []
    const modelId = cleanString(raw.id) ?? dirName
    if (!isSafePyTorchSegment(modelId)) {
      throw new PyTorchServiceError('MANIFEST_INVALID', `不合法的模型 id：${modelId}`)
    }
    if (modelId !== dirName) {
      warnings.push(`model.json 的 id（${modelId}）與資料夾名稱（${dirName}）不同`)
    }
    const frameworkRaw = (cleanString(raw.framework) ?? 'pytorch').toLowerCase()
    if (frameworkRaw !== 'pytorch' && frameworkRaw !== 'torch') {
      throw new PyTorchServiceError('MANIFEST_INVALID', `framework 必須是 pytorch（目前為 ${frameworkRaw}）`)
    }
    const name = cleanString(pick(raw, 'name', 'displayName', 'display_name')) ?? modelId
    const version = cleanString(raw.version) ?? '0.1.0'
    const sourceRaw =
      cleanString(pick(raw, 'source', 'sourceFile', 'source_file', 'entryFile', 'entry_file')) ?? 'model.py'
    const { path: sourcePath, displayPath } = this.resolveSource(sourceRaw, modelDir)
    const language =
      (cleanString(raw.language) ?? SOURCE_LANGUAGES[extname(sourcePath).toLowerCase()] ?? 'text').toLowerCase()
    const architectureRaw = pick(raw, 'architecture', 'params', 'config')
    const architecture: Record<string, string | number | boolean | null> = {}
    if (isRecord(architectureRaw)) {
      for (const [key, value] of Object.entries(architectureRaw)) {
        architecture[key] = normalizeScalar(value)
      }
    }
    const parameterCountRaw = pick(raw, 'parameterCount', 'parameter_count')
    const parameterCount =
      typeof parameterCountRaw === 'number' && Number.isInteger(parameterCountRaw) && parameterCountRaw >= 0
        ? parameterCountRaw
        : null
    const tags = Array.isArray(raw.tags)
      ? raw.tags.map((tag) => String(tag).trim()).filter((tag) => tag !== '')
      : []

    const rawRecords: unknown[] = []
    const recordsFile = cleanString(pick(raw, 'recordsFile', 'records_file'))
    if (recordsFile) {
      const recordsPath = resolve(modelDir, recordsFile)
      if (!isInside(resolve(modelDir), recordsPath)) {
        throw new PyTorchServiceError('UNSAFE_RECORDS_PATH', 'recordsFile 不可超出模型目錄')
      }
      if (existsSync(recordsPath)) {
        try {
          const payload = readJsonFile(recordsPath, 'RECORDS_INVALID', MAX_RECORDS_BYTES)
          if (Array.isArray(payload)) rawRecords.push(...payload)
          else if (isRecord(payload) && Array.isArray(payload.records)) rawRecords.push(...payload.records)
          else warnings.push(`recordsFile 格式無效：${recordsFile}`)
        } catch (err) {
          warnings.push(err instanceof Error ? err.message : `recordsFile 格式無效：${recordsFile}`)
        }
      } else {
        warnings.push(`找不到 recordsFile：${recordsFile}`)
      }
    } else if (existsSync(resolve(modelDir, 'records.json'))) {
      try {
        const payload = readJsonFile(resolve(modelDir, 'records.json'), 'RECORDS_INVALID', MAX_RECORDS_BYTES)
        if (isRecord(payload) && Array.isArray(payload.records)) rawRecords.push(...payload.records)
        else if (Array.isArray(payload)) rawRecords.push(...payload)
        else warnings.push('records.json 格式無效')
      } catch (err) {
        warnings.push(err instanceof Error ? err.message : 'records.json 格式無效')
      }
    }
    if (Array.isArray(raw.records)) rawRecords.push(...raw.records)
    const records: PyTorchModelRecord[] = []
    const seenRecordIds = new Set<string>()
    rawRecords.forEach((item, index) => {
      const record = normalizeRecord(item, index, version, warnings)
      if (!record || seenRecordIds.has(record.id)) return
      seenRecordIds.add(record.id)
      records.push(record)
    })
    const sortedRecords = sortRecords(records)
    const latestRecordId = sortedRecords[0]?.id ?? null
    const updatedAt =
      cleanString(pick(raw, 'updatedAt', 'updated_at')) ??
      (sortedRecords[0] ? sortedRecords[0].finishedAt ?? sortedRecords[0].createdAt ?? null : null) ??
      null
    return {
      model: {
        id: modelId,
        name,
        version,
        framework: 'pytorch',
        task: cleanString(pick(raw, 'task', 'category')),
        summary: cleanString(pick(raw, 'summary', 'description')) ?? '',
        description: cleanString(raw.description),
        entryClass: cleanString(pick(raw, 'entryClass', 'entry_class', 'className', 'class_name')),
        sourcePath: displayPath,
        sourceName: basename(sourcePath),
        language,
        tags,
        parameterCount,
        inputs: normalizeIo(raw.inputs),
        outputs: normalizeIo(raw.outputs),
        architecture,
        metrics: normalizeMetrics(raw.metrics),
        records: sortedRecords,
        latestRecordId,
        updatedAt,
        warnings
      },
      sourcePath
    }
  }

  private findModel(modelId: string): { modelDir: string; dirName: string } {
    if (!isSafePyTorchSegment(modelId)) {
      throw new PyTorchServiceError('INVALID_MODEL_ID', `不合法的模型 id：${modelId}`)
    }
    const modelDir = resolve(this.modelsRoot, modelId)
    if (!isInside(this.modelsRoot, modelDir) || !existsSync(resolve(modelDir, 'model.json'))) {
      throw new PyTorchServiceError('MODEL_NOT_FOUND', `找不到模型：${modelId}`)
    }
    return { modelDir, dirName: modelId }
  }

  getSource(modelId: string): PyTorchModelSource {
    const { modelDir, dirName } = this.findModel(modelId)
    const { model, sourcePath } = this.loadModel(modelDir, dirName)
    let stat
    try {
      stat = statSync(sourcePath)
    } catch {
      throw new PyTorchServiceError('SOURCE_NOT_FOUND', `找不到模型原始碼：${model.sourcePath}`)
    }
    if (stat.size > MAX_SOURCE_BYTES) {
      throw new PyTorchServiceError('SOURCE_TOO_LARGE', `模型原始碼超過 ${MAX_SOURCE_BYTES} bytes 上限`)
    }
    const data = readFileSync(sourcePath)
    let content: string
    try {
      content = data.toString('utf8')
    } catch {
      throw new PyTorchServiceError('SOURCE_NOT_UTF8', '模型原始碼必須是 UTF-8 文字')
    }
    const lineCount = content === '' ? 0 : content.split('\n').length - (content.endsWith('\n') ? 1 : 0)
    return {
      modelId: model.id,
      path: model.sourcePath,
      name: basename(sourcePath),
      language: model.language,
      content,
      lineCount,
      sizeBytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
      truncated: false
    }
  }

  async importTheme(): Promise<ImportedCodeTheme | null> {
    if (!this.pickThemeFile) {
      throw new PyTorchServiceError('THEME_PICKER_UNAVAILABLE', '無法開啟主題選擇對話框')
    }
    const filePath = await this.pickThemeFile()
    if (!filePath) return null
    return loadVsCodeThemeFile(filePath)
  }

  // -- Code analysis & tooltip cache ------------------------------------

  getCacheDir(): string {
    return this.cacheDir
  }

  private analysisCachePath(sourceSha256: string): string {
    return resolve(this.cacheDir, `${sourceSha256}.json`)
  }

  private readCachedAnalysis(sourceSha256: string): PyTorchSourceAnalysis | null {
    const path = this.analysisCachePath(sourceSha256)
    if (!existsSync(path)) return null
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<PyTorchSourceAnalysis>
      if (
        !isRecord(parsed) ||
        parsed.schemaVersion !== 1 ||
        parsed.analyzerVersion !== PYTORCH_ANALYZER_VERSION ||
        parsed.sourceSha256 !== sourceSha256 ||
        !Array.isArray(parsed.blocks) ||
        !Array.isArray(parsed.lineToBlockId) ||
        !Array.isArray(parsed.apiUsage) ||
        !Array.isArray(parsed.warnings)
      ) {
        return null
      }
      return parsed as PyTorchSourceAnalysis
    } catch {
      return null
    }
  }

  private writeCachedAnalysis(analysis: PyTorchSourceAnalysis): void {
    try {
      mkdirSync(this.cacheDir, { recursive: true })
      const target = this.analysisCachePath(analysis.sourceSha256)
      const tmp = `${target}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(analysis, null, 2), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, target)
      this.pruneAnalysisCache()
    } catch {
      /* cache persistence must never block viewing source */
    }
  }

  private pruneAnalysisCache(): void {
    try {
      const files = readdirSync(this.cacheDir)
        .filter((name) => /^[0-9a-f]{64}\.json$/.test(name))
        .map((name) => {
          const full = resolve(this.cacheDir, name)
          let mtimeMs = 0
          try {
            mtimeMs = statSync(full).mtimeMs
          } catch {
            mtimeMs = 0
          }
          return { full, mtimeMs }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
      for (const stale of files.slice(MAX_ANALYSIS_CACHE_ENTRIES)) {
        try {
          unlinkSync(stale.full)
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * Analyze a model source file into per-block tooltips. Results are persisted
   * by source SHA-256, so reopening an unchanged file reuses the tooltip cache.
   */
  analyzeSource(modelId: string, sourceSha256?: string): PyTorchSourceAnalysis {
    const source = this.getSource(modelId)
    if (sourceSha256 !== undefined) {
      if (typeof sourceSha256 !== 'string' || !SHA256_RE.test(sourceSha256)) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'sourceSha256 必須是 64 位 hex')
      }
      if (sourceSha256 !== source.sha256) {
        throw new PyTorchServiceError('SOURCE_CHANGED', '模型原始碼已變更，請重新載入後再分析')
      }
    }
    const cached = this.readCachedAnalysis(source.sha256)
    if (cached) {
      return {
        ...cached,
        modelId: source.modelId,
        path: source.path,
        language: source.language,
        lineCount: source.lineCount,
        cacheHit: true
      }
    }
    const generatedAt = this.now().toISOString()
    const result = analyzePyTorchSource(source.content)
    const analysis: PyTorchSourceAnalysis = {
      schemaVersion: 1,
      analyzerVersion: result.analyzerVersion,
      sourceSha256: source.sha256,
      modelId: source.modelId,
      path: source.path,
      language: source.language,
      lineCount: source.lineCount,
      blockCount: result.blocks.length,
      blocks: result.blocks,
      lineToBlockId: result.lineToBlockId,
      apiUsage: result.apiUsage,
      warnings: result.warnings,
      generatedAt,
      cacheHit: false
    }
    this.writeCachedAnalysis(analysis)
    return analysis
  }

  // -- Editing source ---------------------------------------------------

  saveSource(rawInput: PyTorchSaveSourceInput): PyTorchSaveSourceResult {
    if (!isRecord(rawInput)) throw new PyTorchServiceError('VALIDATION_ERROR', '儲存參數必須是物件')
    const { modelId, content, expectedSha256 } = rawInput
    if (!isSafePyTorchSegment(modelId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', `不合法的模型 id：${String(modelId)}`)
    }
    if (typeof content !== 'string' || content.trim() === '') {
      throw new PyTorchServiceError('VALIDATION_ERROR', '模型原始碼不可為空')
    }
    if (typeof expectedSha256 !== 'string' || !SHA256_RE.test(expectedSha256)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'expectedSha256 必須是 64 位 hex')
    }
    const bytes = Buffer.from(content, 'utf8')
    if (bytes.length > MAX_SOURCE_BYTES) {
      throw new PyTorchServiceError('SOURCE_TOO_LARGE', `模型原始碼超過 ${MAX_SOURCE_BYTES} bytes 上限`)
    }
    const { modelDir, dirName } = this.findModel(modelId)
    const { sourcePath } = this.loadModel(modelDir, dirName)
    const current = this.getSource(modelId)
    if (current.sha256 !== expectedSha256) {
      throw new PyTorchServiceError('SOURCE_CONFLICT', '本機原始碼已被其他程式修改，請重新載入後再儲存')
    }
    const sourceReal = this.safeRealpath(sourcePath)
    const allowedRoot = this.safeRealpath(modelDir)
    if (!sourceReal || !allowedRoot) {
      throw new PyTorchServiceError('SOURCE_NOT_FOUND', '找不到模型原始碼')
    }
    // Source may live in backend/training (workspace root); ensure it remains
    // inside an allowed root and is a regular file, not a symlink.
    if (!this.sourceRoots.some((root) => {
      const rootReal = this.safeRealpath(root)
      return rootReal !== null && isInside(rootReal, sourceReal)
    })) {
      throw new PyTorchServiceError('UNSAFE_SOURCE_PATH', '模型來源超出允許目錄')
    }
    let stat
    try {
      stat = lstatSync(sourceReal)
    } catch {
      throw new PyTorchServiceError('SOURCE_NOT_FOUND', '找不到模型原始碼')
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new PyTorchServiceError('UNSAFE_SOURCE_PATH', '模型來源必須是一般檔案，不可為 symlink')
    }
    // Re-check immediately before the atomic replace.
    if (createHash('sha256').update(readFileSync(sourceReal)).digest('hex') !== expectedSha256) {
      throw new PyTorchServiceError('SOURCE_CONFLICT', '本機原始碼已被其他程式修改，請重新載入後再儲存')
    }
    const tmp = `${sourceReal}.mia-${process.pid}-${Date.now()}.tmp`
    try {
      writeFileSync(tmp, bytes, { encoding: 'utf8', mode: stat.mode & 0o777 })
      renameSync(tmp, sourceReal)
    } catch (err) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp)
      } catch {
        /* ignore */
      }
      throw new PyTorchServiceError(
        'SOURCE_SAVE_FAILED',
        err instanceof Error ? `無法儲存模型原始碼：${err.message}` : '無法儲存模型原始碼'
      )
    }
    const savedAt = this.now().toISOString()
    return { source: this.getSource(modelId), savedAt }
  }

  // -- Remote backend workbench runtime ---------------------------------

  private isBackendConfigured(): boolean {
    if (!this.backend) return false
    return this.backend.isConfigured ? this.backend.isConfigured() : true
  }

  private async backendJson(
    method: 'GET' | 'POST',
    pathname: string,
    body?: unknown,
    timeoutMs = 30000
  ): Promise<Record<string, unknown>> {
    if (!this.backend) {
      throw new PyTorchServiceError('BACKEND_NOT_CONFIGURED', '尚未設定遠端後端 URL，請先於設定頁設定。')
    }
    try {
      const payload = await this.backend.requestJson(method, pathname, body, { timeoutMs })
      if (!isRecord(payload)) {
        throw new PyTorchServiceError('INVALID_RESPONSE', '後端工作台回應格式無效')
      }
      return payload
    } catch (err) {
      if (err instanceof PyTorchServiceError) throw err
      const record = isRecord(err) ? err : {}
      const code = typeof record.code === 'string' && record.code !== '' ? record.code : 'BACKEND_REQUEST_FAILED'
      const message =
        err instanceof Error && err.message
          ? err.message
          : '後端工作台請求失敗，請檢查後端設定與連線。'
      throw new PyTorchServiceError(code, message)
    }
  }

  async getWorkbenchContext(): Promise<PyTorchWorkbenchContext> {
    const generatedAt = this.now().toISOString()
    if (!this.isBackendConfigured()) {
      return {
        generatedAt,
        backendConfigured: false,
        backendError: '尚未設定遠端後端 URL；請先到「設定 > 遠端 GPU 後端」完成連線設定。',
        datasets: [],
        jobs: [],
        evaluations: [],
        comparison: emptyComparisonReport(generatedAt),
        gateReports: [],
        gateReportsError: null,
        experiments: []
      }
    }
    try {
      const payload = await this.backendJson('GET', '/api/v1/pytorch/workbench/context', undefined, 30000)
      return {
        generatedAt: typeof payload.generatedAt === 'string' ? payload.generatedAt : generatedAt,
        backendConfigured: true,
        backendError: null,
        datasets: Array.isArray(payload.datasets) ? (payload.datasets as PyTorchAcceptanceDataset[]) : [],
        jobs: Array.isArray(payload.jobs) ? (payload.jobs as PyTorchTrainingJob[]) : [],
        evaluations: Array.isArray(payload.evaluations) ? (payload.evaluations as PyTorchEvaluationReport[]) : [],
        comparison: isRecord(payload.comparison)
          ? (payload.comparison as unknown as PyTorchComparisonReport)
          : emptyComparisonReport(generatedAt),
        gateReports: Array.isArray(payload.gateReports) ? (payload.gateReports as PyTorchGateReport[]) : [],
        gateReportsError: typeof payload.gateReportsError === 'string' ? payload.gateReportsError : null,
        workerRuntime: payload.workerRuntime === 'docker' ? 'docker' : 'local',
        workerImageDigest: typeof payload.workerImageDigest === 'string' ? payload.workerImageDigest : null,
        experiments: Array.isArray(payload.experiments)
          ? (payload.experiments as PyTorchExperimentReport[])
          : [],
        artifacts: Array.isArray(payload.artifacts) ? (payload.artifacts as import('../../shared/types').PyTorchArtifactRecord[]) : [],
        artifactsError: typeof payload.artifactsError === 'string' ? payload.artifactsError : null,
        serviceDeployment: isRecord(payload.serviceDeployment)
          ? (payload.serviceDeployment as unknown as import('../../shared/types').PyTorchServiceDeploymentStatus)
          : null,
        automation: isRecord(payload.automation)
          ? (payload.automation as unknown as PyTorchAutomationContext)
          : null,
        automationError: typeof payload.automationError === 'string' ? payload.automationError : null
      }
    } catch (err) {
      return {
        generatedAt,
        backendConfigured: true,
        backendError: err instanceof Error && err.message ? err.message : '無法取得後端工作台狀態',
        datasets: [],
        jobs: [],
        evaluations: [],
        comparison: emptyComparisonReport(generatedAt),
        gateReports: [],
        gateReportsError: null,
        experiments: []
      }
    }
  }

  async automationContext(): Promise<PyTorchAutomationContext> {
    const payload = await this.backendJson(
      'GET',
      '/api/v1/pytorch/workbench/automation/context',
      undefined,
      30000
    )
    const context = isRecord(payload.automation) ? payload.automation : isRecord(payload.context) ? payload.context : null
    if (!isRecord(context)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳自動化狀態')
    }
    return context as unknown as PyTorchAutomationContext
  }

  async recordAutomationProvenance(
    rawInput: PyTorchAutomationProvenanceInput
  ): Promise<PyTorchAutomationProvenanceResult> {
    const datasetId = cleanString(rawInput?.datasetId)
    const version = cleanString(rawInput?.version)
    if (!datasetId || !isSafePyTorchSegment(datasetId) || !version || !isSafePyTorchSegment(version)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'datasetId 與 version 必須是有效字串')
    }
    const body: Record<string, unknown> = { datasetId, version }
    if (rawInput.holdoutSubjects !== undefined) {
      if (
        !Array.isArray(rawInput.holdoutSubjects) ||
        rawInput.holdoutSubjects.some((item) => typeof item !== 'string' || item.trim() === '')
      ) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'holdoutSubjects 必須是受試者字串陣列')
      }
      body.holdoutSubjects = rawInput.holdoutSubjects
    }
    const payload = await this.backendJson(
      'POST',
      '/api/v1/pytorch/workbench/automation/provenance',
      body,
      120000
    )
    if (!isRecord(payload.provenance)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳 provenance 快照')
    }
    return payload as unknown as PyTorchAutomationProvenanceResult
  }

  async verifyAutomationProvenance(
    rawInput: PyTorchAutomationProvenanceVerifyInput
  ): Promise<PyTorchAutomationVerifyResult> {
    const datasetId = cleanString(rawInput?.datasetId)
    const version = cleanString(rawInput?.version)
    if (!datasetId || !version) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'datasetId 與 version 必須是非空字串')
    }
    const body: Record<string, unknown> = { datasetId, version }
    if (rawInput.manifestSha256 !== undefined) {
      if (typeof rawInput.manifestSha256 !== 'string' || !SHA256_RE.test(rawInput.manifestSha256)) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'manifestSha256 必須是 64 位 hex')
      }
      body.manifestSha256 = rawInput.manifestSha256
    }
    const payload = await this.backendJson(
      'POST',
      '/api/v1/pytorch/workbench/automation/provenance/verify',
      body,
      120000
    )
    return payload as unknown as PyTorchAutomationVerifyResult
  }

  async checkAutomationQuality(
    rawInput: PyTorchAutomationQualityInput
  ): Promise<PyTorchAutomationQualityReport> {
    const body: Record<string, unknown> = {}
    if (rawInput?.jobId !== undefined) {
      if (typeof rawInput.jobId !== 'string' || !/^PTJOB-[0-9]{4,}$/.test(rawInput.jobId)) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'jobId 格式無效')
      }
      body.jobId = rawInput.jobId
    }
    const datasetId = cleanString(rawInput?.datasetId)
    const version = cleanString(rawInput?.version)
    if (datasetId) body.datasetId = datasetId
    if (version) body.version = version
    if (rawInput?.subjects !== undefined) {
      if (!Array.isArray(rawInput.subjects) || rawInput.subjects.some((item) => typeof item !== 'string')) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'subjects 必須是字串陣列')
      }
      body.subjects = rawInput.subjects
    }
    if (rawInput?.split !== undefined) body.split = rawInput.split
    for (const key of ['maxFilesPerSubject', 'maxEpochsPerRecording'] as const) {
      const value = rawInput?.[key]
      if (value !== undefined) {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 512) {
          throw new PyTorchServiceError('VALIDATION_ERROR', `${key} 必須是正整數`)
        }
        body[key] = value
      }
    }
    for (const key of ['flatlineStdUv', 'iqrK'] as const) {
      const value = rawInput?.[key]
      if (value !== undefined) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          throw new PyTorchServiceError('VALIDATION_ERROR', `${key} 必須是非負有限數`)
        }
        body[key] = value
      }
    }
    const payload = await this.backendJson(
      'POST',
      '/api/v1/pytorch/workbench/automation/quality',
      body,
      300000
    )
    const report = isRecord(payload.quality) ? payload.quality : isRecord(payload.report) ? payload.report : null
    if (!isRecord(report)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳資料品質報告')
    }
    return report as unknown as PyTorchAutomationQualityReport
  }

  async runAutomationHpo(rawInput: PyTorchAutomationHpoInput): Promise<PyTorchHpoStudy> {
    if (typeof rawInput?.jobId !== 'string' || !/^PTJOB-[0-9]{4,}$/.test(rawInput.jobId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'jobId 格式無效')
    }
    const body: Record<string, unknown> = { jobId: rawInput.jobId }
    if (rawInput.parameterSpace !== undefined) body.parameterSpace = rawInput.parameterSpace
    for (const key of ['maxTrials', 'stages', 'epochs'] as const) {
      const value = rawInput[key]
      if (value === undefined) continue
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        throw new PyTorchServiceError('VALIDATION_ERROR', `${key} 必須是正整數`)
      }
      body[key] = value
    }
    if (rawInput.epochsPerStage !== undefined) {
      if (
        !Array.isArray(rawInput.epochsPerStage) ||
        rawInput.epochsPerStage.some((item) => typeof item !== 'number' || !Number.isInteger(item) || item < 1)
      ) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'epochsPerStage 必須是正整數陣列')
      }
      body.epochsPerStage = rawInput.epochsPerStage
    }
    const payload = await this.backendJson('POST', '/api/v1/pytorch/workbench/automation/hpo', body, 600000)
    const study = isRecord(payload.study) ? payload.study : isRecord(payload.hpo) ? payload.hpo : null
    if (!isRecord(study)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳 HPO study')
    }
    return study as unknown as PyTorchHpoStudy
  }

  async evaluateAutomation(
    rawInput: PyTorchAutomationEvaluationInput
  ): Promise<PyTorchAutomationEvaluationReport> {
    if (typeof rawInput?.jobId !== 'string' || !/^PTJOB-[0-9]{4,}$/.test(rawInput.jobId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'jobId 格式無效')
    }
    const body: Record<string, unknown> = { jobId: rawInput.jobId }
    for (const key of ['datasetId', 'version', 'operator', 'notes'] as const) {
      const value = rawInput[key]
      if (typeof value === 'string' && value.trim() !== '') body[key] = value.trim()
    }
    if (rawInput.gatePolicy !== undefined) body.gatePolicy = rawInput.gatePolicy
    for (const key of ['atol', 'latencyWarmup', 'latencyIterations', 'maxEpochsPerRecording'] as const) {
      const value = rawInput[key]
      if (value === undefined) continue
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new PyTorchServiceError('VALIDATION_ERROR', `${key} 必須是數值`)
      }
      body[key] = value
    }
    const payload = await this.backendJson(
      'POST',
      '/api/v1/pytorch/workbench/automation/evaluations',
      body,
      600000
    )
    const report = isRecord(payload.evaluation) ? payload.evaluation : isRecord(payload.report) ? payload.report : null
    if (!isRecord(report)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳自動化評測報告')
    }
    return report as unknown as PyTorchAutomationEvaluationReport
  }

  async promoteAutomation(rawInput: PyTorchAutomationPromotionInput): Promise<PyTorchPromotionResult> {
    if (typeof rawInput?.evaluationId !== 'string' || !/^PTEVAL-[0-9]{4,}$/.test(rawInput.evaluationId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'evaluationId 格式無效')
    }
    const body: Record<string, unknown> = { evaluationId: rawInput.evaluationId }
    if (rawInput.minImprovement !== undefined) {
      if (typeof rawInput.minImprovement !== 'number' || !Number.isFinite(rawInput.minImprovement)) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'minImprovement 必須是數值')
      }
      body.minImprovement = rawInput.minImprovement
    }
    if (rawInput.autoReload !== undefined) body.autoReload = rawInput.autoReload
    if (rawInput.operator !== undefined) body.operator = rawInput.operator
    if (rawInput.notes !== undefined) body.notes = rawInput.notes
    const payload = await this.backendJson(
      'POST',
      '/api/v1/pytorch/workbench/automation/promotions',
      body,
      300000
    )
    if (!isRecord(payload.promotion)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳晉升紀錄')
    }
    return payload as unknown as PyTorchPromotionResult
  }

  async reloadAutomation(input?: PyTorchAutomationReloadInput): Promise<PyTorchDeploymentActionResult> {
    const body: Record<string, unknown> = {}
    if (input?.evaluationId !== undefined) {
      if (typeof input.evaluationId !== 'string' || !/^PTEVAL-[0-9]{4,}$/.test(input.evaluationId)) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'evaluationId 格式無效')
      }
      body.evaluationId = input.evaluationId
    }
    if (input?.operator !== undefined) body.operator = input.operator
    const payload = await this.backendJson(
      'POST',
      '/api/v1/pytorch/workbench/automation/deploy/reload',
      body,
      300000
    )
    if (!isRecord(payload.reload)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳 reload 結果')
    }
    return payload as unknown as PyTorchDeploymentActionResult
  }

  async rollbackAutomation(input?: PyTorchAutomationReloadInput): Promise<PyTorchDeploymentActionResult> {
    const body: Record<string, unknown> = {}
    if (input?.operator !== undefined) body.operator = input.operator
    const payload = await this.backendJson(
      'POST',
      '/api/v1/pytorch/workbench/automation/deploy/rollback',
      body,
      300000
    )
    if (!isRecord(payload.rollback) && !isRecord(payload.reload)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳 rollback 結果')
    }
    return payload as unknown as PyTorchDeploymentActionResult
  }

  async checkAutomationTriggers(
    rawInput: PyTorchAutomationTriggerInput
  ): Promise<PyTorchRetrainTriggerReport> {
    if (typeof rawInput?.jobId !== 'string' || !/^PTJOB-[0-9]{4,}$/.test(rawInput.jobId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'jobId 格式無效')
    }
    const body: Record<string, unknown> = { jobId: rawInput.jobId }
    for (const key of ['driftThreshold', 'driftChannelFraction'] as const) {
      const value = rawInput[key]
      if (value === undefined) continue
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new PyTorchServiceError('VALIDATION_ERROR', `${key} 必須是非負數值`)
      }
      body[key] = value
    }
    if (rawInput.autoSubmit !== undefined) body.autoSubmit = rawInput.autoSubmit
    const payload = await this.backendJson(
      'POST',
      '/api/v1/pytorch/workbench/automation/triggers/check',
      body,
      300000
    )
    const report = isRecord(payload.report) ? payload.report : isRecord(payload.triggers) ? payload.triggers : null
    if (!isRecord(report)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳重訓觸發報告')
    }
    return report as unknown as PyTorchRetrainTriggerReport
  }

  async submitExperiment(rawInput: PyTorchExperimentSubmitInput): Promise<PyTorchExperimentReport> {
    const input = validateExperimentSubmitInput(rawInput)
    const payload = await this.backendJson(
      'POST',
      '/api/v1/pytorch/workbench/experiments',
      input,
      60000
    )
    if (!isRecord(payload.experiment)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳研究實驗報告')
    }
    return payload.experiment as unknown as PyTorchExperimentReport
  }

  async submitTraining(rawInput: PyTorchTrainingSubmitInput): Promise<PyTorchTrainingJob> {
    const input = validateTrainingSubmitInput(rawInput)
    const payload = await this.backendJson(
      'POST',
      '/api/v1/pytorch/workbench/training-jobs',
      input,
      30000
    )
    if (!isRecord(payload.job)) throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳訓練工作')
    return payload.job as unknown as PyTorchTrainingJob
  }

  async listTrainingJobs(): Promise<PyTorchTrainingJob[]> {
    const payload = await this.backendJson('GET', '/api/v1/pytorch/workbench/training-jobs', undefined, 30000)
    if (!Array.isArray(payload.jobs)) throw new PyTorchServiceError('INVALID_RESPONSE', '後端訓練工作清單格式無效')
    return payload.jobs as PyTorchTrainingJob[]
  }

  async evaluateModel(rawInput: PyTorchEvaluationRequest): Promise<PyTorchEvaluationReport> {
    const input = validateEvaluationRequest(rawInput)
    const payload = await this.backendJson(
      'POST',
      '/api/v1/pytorch/workbench/evaluations',
      input,
      300000
    )
    if (!isRecord(payload.report)) throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳模型驗收報告')
    return payload.report as unknown as PyTorchEvaluationReport
  }

  async listEvaluations(): Promise<PyTorchEvaluationReport[]> {
    const payload = await this.backendJson('GET', '/api/v1/pytorch/workbench/evaluations', undefined, 30000)
    if (!Array.isArray(payload.evaluations)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端模型驗收清單格式無效')
    }
    return payload.evaluations as PyTorchEvaluationReport[]
  }

  async comparisonReport(): Promise<PyTorchComparisonReport> {
    const payload = await this.backendJson('GET', '/api/v1/pytorch/workbench/comparison', undefined, 30000)
    if (!isRecord(payload.comparison)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端比較報表格式無效')
    }
    return payload.comparison as unknown as PyTorchComparisonReport
  }

  async interpretabilityForJob(jobId: string): Promise<PyTorchInterpretabilityReport> {
    if (!/^PTJOB-[0-9]{4,}$/.test(jobId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'jobId 格式無效')
    }
    const payload = await this.backendJson(
      'POST',
      `/api/v1/interpretability/workbench/${encodeURIComponent(jobId)}`,
      undefined,
      60000
    )
    if (!isRecord(payload.report)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳可解釋性報告')
    }
    return payload.report as unknown as PyTorchInterpretabilityReport
  }

  async getModelTrustPolicy(): Promise<PyTorchThresholdPolicy> {
    const payload = await this.backendJson('GET', '/api/v1/model-trust/policy', undefined, 30000)
    if (!isRecord(payload.policy)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳門檻政策')
    }
    return payload.policy as unknown as PyTorchThresholdPolicy
  }

  async confirmModelTrustPolicy(rawInput: PyTorchThresholdConfirmInput): Promise<PyTorchThresholdPolicy> {
    const input = validateThresholdConfirmInput(rawInput)
    const payload = await this.backendJson(
      'POST',
      '/api/v1/model-trust/policy/confirm',
      input,
      30000
    )
    if (!isRecord(payload.policy)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳確認後的門檻政策')
    }
    return payload.policy as unknown as PyTorchThresholdPolicy
  }

  async listModelCards(): Promise<PyTorchModelCard[]> {
    const payload = await this.backendJson('GET', '/api/v1/model-trust/model-cards', undefined, 30000)
    if (!Array.isArray(payload.modelCards)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端模型卡清單格式無效')
    }
    return payload.modelCards as PyTorchModelCard[]
  }

  async listModelTrustAudit(limit = 20): Promise<PyTorchTrustAuditEvent[]> {
    const safeLimit = Number.isInteger(limit) && limit >= 1 && limit <= 200 ? limit : 20
    const payload = await this.backendJson(
      'GET',
      `/api/v1/model-trust/audit?limit=${safeLimit}`,
      undefined,
      30000
    )
    if (!Array.isArray(payload.events)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端 audit 清單格式無效')
    }
    return payload.events as PyTorchTrustAuditEvent[]
  }

  async listModelLifecycleVersions(): Promise<PyTorchModelLifecycleVersion[]> {
    const payload = await this.backendJson(
      'GET',
      '/api/v1/model-trust/lifecycle/versions',
      undefined,
      30000
    )
    if (!Array.isArray(payload.versions)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端模型生命週期清單格式無效')
    }
    return payload.versions as PyTorchModelLifecycleVersion[]
  }

  async createModelLifecycleVersion(
    rawInput: PyTorchLifecycleCreateInput
  ): Promise<PyTorchModelLifecycleVersion> {
    const input = validateLifecycleCreateInput(rawInput)
    const payload = await this.backendJson(
      'POST',
      '/api/v1/model-trust/lifecycle/versions',
      input,
      30000
    )
    if (!isRecord(payload.version)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳模型版本')
    }
    return payload.version as unknown as PyTorchModelLifecycleVersion
  }

  async transitionModelLifecycleVersion(
    modelVersionId: string,
    rawInput: PyTorchLifecycleTransitionInput
  ): Promise<PyTorchModelLifecycleVersion> {
    if (!/^PTMVER-[0-9]{4,}$/.test(modelVersionId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'modelVersionId 無效')
    }
    const input = validateLifecycleTransitionInput(rawInput)
    const payload = await this.backendJson(
      'POST',
      `/api/v1/model-trust/lifecycle/versions/${modelVersionId}/transition`,
      input,
      30000
    )
    if (!isRecord(payload.version)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳模型版本')
    }
    return payload.version as unknown as PyTorchModelLifecycleVersion
  }

  async resumeTraining(jobId: string): Promise<PyTorchTrainingJob> {
    if (typeof jobId !== 'string' || !/^PTJOB-[0-9]{4,}$/.test(jobId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'jobId 無效')
    }
    const payload = await this.backendJson(
      'POST',
      `/api/v1/pytorch/workbench/training-jobs/${jobId}/resume`,
      undefined,
      300000
    )
    if (!isRecord(payload.job)) throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳續訓工作')
    return payload.job as unknown as PyTorchTrainingJob
  }

  async exportModel(
    jobId: string,
    rawInput: { format: 'onnx' | 'torchscript'; atol?: number }
  ): Promise<PyTorchExportReport> {
    if (typeof jobId !== 'string' || !/^PTJOB-[0-9]{4,}$/.test(jobId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'jobId 無效')
    }
    if (!rawInput || (rawInput.format !== 'onnx' && rawInput.format !== 'torchscript')) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'format 必須是 onnx 或 torchscript')
    }
    const body: Record<string, unknown> = { format: rawInput.format }
    if (rawInput.atol !== undefined) {
      if (typeof rawInput.atol !== 'number' || !Number.isFinite(rawInput.atol) || rawInput.atol <= 0 || rawInput.atol > 1) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'atol 必須介於 0 與 1 之間')
      }
      body.atol = rawInput.atol
    }
    const payload = await this.backendJson(
      'POST',
      `/api/v1/pytorch/workbench/training-jobs/${jobId}/export`,
      body,
      300000
    )
    if (!isRecord(payload.export)) throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳模型匯出報告')
    return payload.export as unknown as PyTorchExportReport
  }

  async benchmarkModel(
    jobId: string,
    rawInput?: { iterations?: number; warmup?: number; batchSize?: number }
  ): Promise<PyTorchBenchmarkReport> {
    if (typeof jobId !== 'string' || !/^PTJOB-[0-9]{4,}$/.test(jobId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'jobId 無效')
    }
    const body: Record<string, unknown> = {}
    const input = rawInput ?? {}
    for (const [key, min, max] of [
      ['iterations', 1, 200],
      ['warmup', 0, 50],
      ['batchSize', 1, 512]
    ] as const) {
      const value = input[key]
      if (value === undefined) continue
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        throw new PyTorchServiceError('VALIDATION_ERROR', `${key} 必須是 ${min}–${max} 整數`)
      }
      body[key] = value
    }
    const payload = await this.backendJson(
      'POST',
      `/api/v1/pytorch/workbench/training-jobs/${jobId}/benchmark`,
      body,
      300000
    )
    if (!isRecord(payload.benchmark)) throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳量測報告')
    return payload.benchmark as unknown as PyTorchBenchmarkReport
  }

  async adaptModel(jobId: string, rawInput: PyTorchAdaptInput): Promise<PyTorchAdaptReport> {
    if (typeof jobId !== 'string' || !/^PTJOB-[0-9]{4,}$/.test(jobId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'jobId 無效')
    }
    if (!rawInput || (rawInput.method !== 'adabn' && rawInput.method !== 'finetune')) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'method 必須是 adabn 或 finetune')
    }
    const body: Record<string, unknown> = { method: rawInput.method }
    if (rawInput.steps !== undefined) {
      if (typeof rawInput.steps !== 'number' || !Number.isInteger(rawInput.steps) || rawInput.steps < 1 || rawInput.steps > 200) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'steps 必須是 1–200 整數')
      }
      body.steps = rawInput.steps
    }
    if (rawInput.learningRate !== undefined) {
      if (typeof rawInput.learningRate !== 'number' || !Number.isFinite(rawInput.learningRate) || rawInput.learningRate < 1e-6 || rawInput.learningRate > 0.1) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'learningRate 必須介於 1e-6–0.1')
      }
      body.learningRate = rawInput.learningRate
    }
    if (rawInput.momentum !== undefined) {
      if (typeof rawInput.momentum !== 'number' || !Number.isFinite(rawInput.momentum) || rawInput.momentum < 0.01 || rawInput.momentum > 1) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'momentum 必須介於 0.01–1')
      }
      body.momentum = rawInput.momentum
    }
    if (rawInput.freezePrefixes !== undefined) {
      if (!Array.isArray(rawInput.freezePrefixes) || rawInput.freezePrefixes.length > 32 || rawInput.freezePrefixes.some((item) => typeof item !== 'string' || item.trim() === '' || item.trim().length > 128)) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'freezePrefixes 必須是最多 32 個非空字串')
      }
      body.freezePrefixes = rawInput.freezePrefixes.map((item) => item.trim())
    }
    if (rawInput.datasetId !== undefined) {
      if (!isSafePyTorchSegment(rawInput.datasetId)) throw new PyTorchServiceError('VALIDATION_ERROR', 'datasetId 無效')
      body.datasetId = rawInput.datasetId
    }
    if (rawInput.version !== undefined) {
      if (!isSafePyTorchSegment(rawInput.version)) throw new PyTorchServiceError('VALIDATION_ERROR', 'version 無效')
      body.version = rawInput.version
    }
    if (rawInput.calibrationSubjects !== undefined) {
      if (!Array.isArray(rawInput.calibrationSubjects) || rawInput.calibrationSubjects.length === 0 || rawInput.calibrationSubjects.length > 64 || rawInput.calibrationSubjects.some((item) => typeof item !== 'string' || !isSafePyTorchSegment(item))) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'calibrationSubjects 必須是 1–64 個有效受試者')
      }
      body.calibrationSubjects = rawInput.calibrationSubjects
    }
    for (const [key, min, max] of [
      ['maxFilesPerSubject', 1, 64],
      ['maxEpochsPerRecording', 1, 512]
    ] as const) {
      const value = rawInput[key]
      if (value === undefined) continue
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        throw new PyTorchServiceError('VALIDATION_ERROR', `${key} 必須是 ${min}–${max} 整數`)
      }
      body[key] = value
    }
    const payload = await this.backendJson(
      'POST',
      `/api/v1/pytorch/workbench/training-jobs/${jobId}/adapt`,
      body,
      300000
    )
    if (!isRecord(payload.adaptation)) throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳校準報告')
    return payload.adaptation as unknown as PyTorchAdaptReport
  }

  async getInferenceBundle(jobId: string): Promise<Record<string, unknown>> {
    if (typeof jobId !== 'string' || !/^PTJOB-[0-9]{4,}$/.test(jobId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'jobId 無效')
    }
    const payload = await this.backendJson(
      'GET',
      `/api/v1/pytorch/workbench/training-jobs/${jobId}/inference-bundle`,
      undefined,
      120000
    )
    if (!isRecord(payload.bundle) || typeof payload.bundle.base64 !== 'string' || !isRecord(payload.bundle.contract)) {
      throw new PyTorchServiceError('INVALID_RESPONSE', '後端未回傳有效推論模型 bundle')
    }
    return payload.bundle
  }

  getLocalLlmConfig(): PyTorchLocalLlmConfig {
    if (!this.localLlm) {
      throw new PyTorchServiceError('LOCAL_LLM_UNAVAILABLE', '本機 LLM 設定服務尚未啟用')
    }
    return this.localLlm.getConfig()
  }

  saveLocalLlmConfig(rawInput: PyTorchLocalLlmConfigInput): PyTorchLocalLlmConfig {
    if (!this.localLlm) {
      throw new PyTorchServiceError('LOCAL_LLM_UNAVAILABLE', '本機 LLM 設定服務尚未啟用')
    }
    if (!isRecord(rawInput)) throw new PyTorchServiceError('VALIDATION_ERROR', 'LLM 設定必須是物件')
    try {
      return this.localLlm.saveConfig({
        ...(rawInput.enabled !== undefined ? { enabled: rawInput.enabled === true } : {}),
        ...(rawInput.endpoint !== undefined ? { endpoint: rawInput.endpoint as string | null } : {}),
        ...(rawInput.model !== undefined ? { model: rawInput.model as string | null } : {})
      })
    } catch (err) {
      if (err instanceof LocalLlmError) throw new PyTorchServiceError(err.code, err.message)
      throw err
    }
  }

  async explainBlock(
    modelId: string,
    blockId: string,
    sourceSha256?: string
  ): Promise<PyTorchLocalLlmGuide> {
    if (!isSafePyTorchSegment(modelId)) throw new PyTorchServiceError('VALIDATION_ERROR', 'modelId 無效')
    if (typeof blockId !== 'string' || !/^block-[A-Za-z0-9._-]{1,160}$/.test(blockId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'blockId 無效')
    }
    if (sourceSha256 !== undefined && !SHA256_RE.test(sourceSha256)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'sourceSha256 必須是 64 位 hex')
    }
    if (!this.localLlm) throw new PyTorchServiceError('LOCAL_LLM_UNAVAILABLE', '本機 LLM 導讀服務尚未啟用')
    const source = this.getSource(modelId)
    if (sourceSha256 !== undefined && sourceSha256 !== source.sha256) {
      throw new PyTorchServiceError('SOURCE_CHANGED', '模型原始碼已變更，請重新載入後再要求 LLM 導讀')
    }
    const analysis = this.analyzeSource(modelId, source.sha256)
    const block = analysis.blocks.find((item) => item.id === blockId)
    if (!block) throw new PyTorchServiceError('BLOCK_NOT_FOUND', `找不到程式碼區塊：${blockId}`)
    try {
      return await this.localLlm.guide({
        block,
        modelId,
        sourcePath: source.path,
        sourceSha256: source.sha256
      })
    } catch (err) {
      if (err instanceof LocalLlmError) throw new PyTorchServiceError(err.code, err.message)
      throw new PyTorchServiceError('LOCAL_LLM_FAILED', err instanceof Error ? err.message : '本機 LLM 導讀失敗')
    }
  }
}

function emptyComparisonReport(generatedAt: string): PyTorchComparisonReport {
  return {
    generatedAt,
    totalEvaluations: 0,
    bestEvaluationId: null,
    bestModelName: null,
    bestMetric: 'balancedAccuracy',
    bestValue: null,
    evaluations: [],
    ranking: [],
    insights: [],
    recommendations: []
  }
}

function validateThresholdConfirmInput(raw: unknown): PyTorchThresholdConfirmInput {
  if (!isRecord(raw)) throw new PyTorchServiceError('VALIDATION_ERROR', '門檻確認參數必須是物件')
  const baselineModelId = cleanString(raw.baselineModelId)
  const baselineEvidenceSha256 = cleanString(raw.baselineEvidenceSha256)
  const confirmedBy = cleanString(raw.confirmedBy)
  const confirmedAt = cleanString(raw.confirmedAt)
  if (!baselineModelId || baselineModelId.length > 256) {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'baselineModelId 必須是非空字串')
  }
  if (!baselineEvidenceSha256 || !SHA256_RE.test(baselineEvidenceSha256)) {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'baselineEvidenceSha256 必須是 64 位 hex')
  }
  if (!confirmedBy || confirmedBy.length > 256) {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'confirmedBy 必須是非空字串')
  }
  if (!confirmedAt || confirmedAt.length > 128 || Number.isNaN(Date.parse(confirmedAt))) {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'confirmedAt 必須是有效時間字串')
  }
  return { baselineModelId, baselineEvidenceSha256, confirmedBy, confirmedAt }
}

function validateTrainingSubmitInput(raw: unknown): PyTorchTrainingSubmitInput {
  if (!isRecord(raw)) throw new PyTorchServiceError('VALIDATION_ERROR', '訓練參數必須是物件')
  if (!isSafePyTorchSegment(raw.modelId)) {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'modelId 無效')
  }
  const version = cleanString(raw.version)
  if (!version || version.length > 64) throw new PyTorchServiceError('VALIDATION_ERROR', 'version 無效')
  if (typeof raw.source !== 'string' || raw.source.trim() === '') {
    throw new PyTorchServiceError('VALIDATION_ERROR', '需要模型原始碼才能交付訓練')
  }
  if (Buffer.byteLength(raw.source, 'utf8') > MAX_SOURCE_BYTES) {
    throw new PyTorchServiceError('SOURCE_TOO_LARGE', `模型原始碼超過 ${MAX_SOURCE_BYTES} bytes 上限`)
  }
  if (raw.entryClass !== undefined && raw.entryClass !== null && typeof raw.entryClass !== 'string') {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'entryClass 必須是字串')
  }
  if (raw.notes !== undefined && typeof raw.notes !== 'string') {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'notes 必須是字串')
  }
  const config = validateWorkbenchConfig(raw.config)
  const result: PyTorchTrainingSubmitInput = {
    modelId: raw.modelId,
    version,
    source: raw.source,
    config
  }
  if (typeof raw.entryClass === 'string' && raw.entryClass.trim() !== '') result.entryClass = raw.entryClass.trim()
  if (typeof raw.notes === 'string' && raw.notes.trim() !== '') result.notes = raw.notes.trim().slice(0, 2000)
  return result
}

function validateExperimentSubmitInput(raw: unknown): PyTorchExperimentSubmitInput {
  if (!isRecord(raw)) throw new PyTorchServiceError('VALIDATION_ERROR', '實驗參數必須是物件')
  if (raw.kind !== 'multi_seed' && raw.kind !== 'k_fold' && raw.kind !== 'ablation' && raw.kind !== 'sweep') {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'kind 必須是 multi_seed、k_fold、ablation 或 sweep')
  }
  let result: PyTorchExperimentSubmitInput
  if (raw.jobId !== undefined && raw.jobId !== null) {
    if (typeof raw.jobId !== 'string' || !/^PTJOB-[0-9]{4,}$/.test(raw.jobId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'jobId 無效')
    }
    result = { jobId: raw.jobId, kind: raw.kind }
    if (raw.notes !== undefined && raw.notes !== null) {
      if (typeof raw.notes !== 'string') {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'notes 必須是字串')
      }
      if (raw.notes.trim() !== '') result.notes = raw.notes.trim().slice(0, 2000)
    }
  } else {
    const base = validateTrainingSubmitInput(raw)
    result = {
      modelId: base.modelId,
      version: base.version,
      source: base.source,
      config: base.config,
      kind: raw.kind,
      ...(typeof base.entryClass === 'string' ? { entryClass: base.entryClass } : {}),
      ...(typeof base.notes === 'string' ? { notes: base.notes } : {})
    }
  }
  if (raw.seeds !== undefined && raw.seeds !== null) {
    if (!Array.isArray(raw.seeds) || raw.seeds.length === 0 || raw.seeds.length > 10) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'seeds 必須是 1–10 個整數')
    }
    const seeds: number[] = []
    for (const value of raw.seeds) {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 2147483647) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'seeds 每個值必須是 0–2147483647 整數')
      }
      if (seeds.includes(value)) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'seeds 不可重複')
      }
      seeds.push(value)
    }
    result.seeds = seeds
  }
  if (raw.folds !== undefined && raw.folds !== null) {
    result.folds = requireBoundedNumber(raw.folds, 'folds', 2, 5, true)
  }
  if (raw.ablationChannels !== undefined && raw.ablationChannels !== null) {
    if (
      !Array.isArray(raw.ablationChannels) ||
      raw.ablationChannels.length === 0 ||
      raw.ablationChannels.length > 64
    ) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'ablationChannels 必須是 1–64 個通道名稱')
    }
    const channels: string[] = []
    for (const value of raw.ablationChannels) {
      if (typeof value !== 'string' || value.trim() === '' || value.trim().length > 64) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'ablationChannels 通道名稱無效')
      }
      channels.push(value.trim())
    }
    result.ablationChannels = channels
  }
  if (raw.sweepParameter !== undefined && raw.sweepParameter !== null) {
    if (typeof raw.sweepParameter !== 'string' || raw.sweepParameter.trim() === '' || raw.sweepParameter.length > 64) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'sweepParameter 必須是非空字串')
    }
    result.sweepParameter = raw.sweepParameter.trim()
  }
  if (raw.sweepValues !== undefined && raw.sweepValues !== null) {
    if (!Array.isArray(raw.sweepValues) || raw.sweepValues.length === 0 || raw.sweepValues.length > 8) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'sweepValues 必須是 1–8 個數值')
    }
    const values: number[] = []
    for (const value of raw.sweepValues) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new PyTorchServiceError('VALIDATION_ERROR', 'sweepValues 含無效數值')
      }
      if (!values.includes(value)) values.push(value)
    }
    result.sweepValues = values
  }
  return result
}

function optionalStringArray(
  raw: unknown,
  field: string,
  maxItems: number,
  maxLength: number
): string[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.length > maxItems) {
    throw new PyTorchServiceError('VALIDATION_ERROR', `${field} 必須是最多 ${maxItems} 個字串的陣列`)
  }
  const values: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '' || item.trim().length > maxLength) {
      throw new PyTorchServiceError('VALIDATION_ERROR', `${field} 含有無效字串`)
    }
    values.push(item.trim())
  }
  return values
}

function validateLifecycleCreateInput(raw: unknown): PyTorchLifecycleCreateInput {
  if (!isRecord(raw)) throw new PyTorchServiceError('VALIDATION_ERROR', '模型版本參數必須是物件')
  if (typeof raw.jobId !== 'string' || !/^PTJOB-[0-9]{4,}$/.test(raw.jobId)) {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'jobId 無效')
  }
  if (typeof raw.evaluationId !== 'string' || !/^PTEVAL-[0-9]{4,}$/.test(raw.evaluationId)) {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'evaluationId 無效')
  }
  if (
    typeof raw.intendedUse !== 'string' ||
    raw.intendedUse.trim() === '' ||
    raw.intendedUse.trim().length > 2000
  ) {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'intendedUse 必須是非空字串（最多 2000 字元）')
  }
  const result: PyTorchLifecycleCreateInput = {
    jobId: raw.jobId,
    evaluationId: raw.evaluationId,
    intendedUse: raw.intendedUse.trim()
  }
  if (raw.gateReportId !== undefined && raw.gateReportId !== null) {
    if (typeof raw.gateReportId !== 'string' || !/^A1REPORT-[0-9]{4,}$/.test(raw.gateReportId)) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'gateReportId 無效')
    }
    result.gateReportId = raw.gateReportId
  }
  const limitations = optionalStringArray(raw.limitations, 'limitations', 32, 500)
  if (limitations) result.limitations = limitations
  const authors = optionalStringArray(raw.authors, 'authors', 32, 128)
  if (authors) result.authors = authors
  if (raw.actor !== undefined && raw.actor !== null) {
    if (typeof raw.actor !== 'string' || raw.actor.trim() === '' || raw.actor.trim().length > 256) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'actor 必須是非空字串（最多 256 字元）')
    }
    result.actor = raw.actor.trim()
  }
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string' || raw.reason.trim() === '' || raw.reason.trim().length > 2000) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'reason 必須是非空字串（最多 2000 字元）')
    }
    result.reason = raw.reason.trim()
  }
  return result
}

function validateLifecycleTransitionInput(raw: unknown): PyTorchLifecycleTransitionInput {
  if (!isRecord(raw)) throw new PyTorchServiceError('VALIDATION_ERROR', '生命週期轉換參數必須是物件')
  if (
    raw.toStatus !== 'candidate' &&
    raw.toStatus !== 'reviewed' &&
    raw.toStatus !== 'promoted' &&
    raw.toStatus !== 'retired'
  ) {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'toStatus 必須是 candidate、reviewed、promoted 或 retired')
  }
  if (typeof raw.actor !== 'string' || raw.actor.trim() === '' || raw.actor.trim().length > 256) {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'actor 必須是非空字串（最多 256 字元）')
  }
  if (typeof raw.reason !== 'string' || raw.reason.trim() === '' || raw.reason.trim().length > 2000) {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'reason 必須是非空字串（最多 2000 字元）')
  }
  const result: PyTorchLifecycleTransitionInput = {
    toStatus: raw.toStatus,
    actor: raw.actor.trim(),
    reason: raw.reason.trim()
  }
  if (raw.timestamp !== undefined && raw.timestamp !== null) {
    if (
      typeof raw.timestamp !== 'string' ||
      raw.timestamp.trim() === '' ||
      raw.timestamp.trim().length > 64 ||
      Number.isNaN(Date.parse(raw.timestamp.trim()))
    ) {
      throw new PyTorchServiceError('VALIDATION_ERROR', 'timestamp 必須是有效時間字串')
    }
    result.timestamp = raw.timestamp.trim()
  }
  return result
}

function requireBoundedNumber(value: unknown, field: string, min: number, max: number, integer: boolean): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
    throw new PyTorchServiceError('VALIDATION_ERROR', `${field} 必須介於 ${min}–${max}`)
  }
  return value
}

function validateWorkbenchConfig(raw: unknown): PyTorchWorkbenchConfig {
  if (!isRecord(raw)) throw new PyTorchServiceError('VALIDATION_ERROR', 'config 必須是物件')
  if (!isSafePyTorchSegment(raw.datasetId)) throw new PyTorchServiceError('VALIDATION_ERROR', 'datasetId 無效')
  if (!isSafePyTorchSegment(raw.version)) throw new PyTorchServiceError('VALIDATION_ERROR', 'version 無效')
  return {
    datasetId: raw.datasetId,
    version: raw.version,
    epochs: requireBoundedNumber(raw.epochs, 'epochs', 1, 50, true),
    batchSize: requireBoundedNumber(raw.batchSize, 'batchSize', 1, 512, true),
    learningRate: requireBoundedNumber(raw.learningRate, 'learningRate', 1e-6, 1, false),
    seed: requireBoundedNumber(raw.seed, 'seed', 0, 2147483647, true),
    maxFilesPerSubject: requireBoundedNumber(raw.maxFilesPerSubject, 'maxFilesPerSubject', 1, 64, true),
    maxEpochsPerRecording: requireBoundedNumber(raw.maxEpochsPerRecording, 'maxEpochsPerRecording', 1, 512, true),
    f1: requireBoundedNumber(raw.f1, 'f1', 1, 128, true),
    d: requireBoundedNumber(raw.d, 'd', 1, 8, true),
    f2: requireBoundedNumber(raw.f2, 'f2', 1, 256, true),
    kernelLength: requireBoundedNumber(raw.kernelLength, 'kernelLength', 3, 513, true),
    dropout: requireBoundedNumber(raw.dropout, 'dropout', 0, 0.95, false),
    ...(raw.lrScheduler !== undefined
      ? {
          lrScheduler: (() => {
            if (
              raw.lrScheduler !== 'none' &&
              raw.lrScheduler !== 'step' &&
              raw.lrScheduler !== 'cosine' &&
              raw.lrScheduler !== 'plateau'
            ) {
              throw new PyTorchServiceError('VALIDATION_ERROR', 'lrScheduler 必須是 none、step、cosine 或 plateau')
            }
            return raw.lrScheduler
          })()
        }
      : {}),
    ...(raw.lrSchedulerStepSize !== undefined
      ? { lrSchedulerStepSize: requireBoundedNumber(raw.lrSchedulerStepSize, 'lrSchedulerStepSize', 1, 50, true) }
      : {}),
    ...(raw.lrSchedulerGamma !== undefined
      ? { lrSchedulerGamma: requireBoundedNumber(raw.lrSchedulerGamma, 'lrSchedulerGamma', 0.01, 0.99, false) }
      : {}),
    ...(raw.earlyStoppingPatience !== undefined
      ? { earlyStoppingPatience: requireBoundedNumber(raw.earlyStoppingPatience, 'earlyStoppingPatience', 0, 20, true) }
      : {}),
    ...(raw.earlyStoppingMinDelta !== undefined
      ? { earlyStoppingMinDelta: requireBoundedNumber(raw.earlyStoppingMinDelta, 'earlyStoppingMinDelta', 0, 0.5, false) }
      : {}),
    ...(raw.classWeight !== undefined
      ? {
          classWeight: (() => {
            if (raw.classWeight !== 'none' && raw.classWeight !== 'balanced') {
              throw new PyTorchServiceError('VALIDATION_ERROR', 'classWeight 必須是 none 或 balanced')
            }
            return raw.classWeight
          })()
        }
      : {}),
    ...(raw.amp !== undefined
      ? {
          amp: (() => {
            if (typeof raw.amp !== 'boolean') throw new PyTorchServiceError('VALIDATION_ERROR', 'amp 必須是布林值')
            return raw.amp
          })()
        }
      : {}),
    ...(raw.gradientAccumulationSteps !== undefined
      ? { gradientAccumulationSteps: requireBoundedNumber(raw.gradientAccumulationSteps, 'gradientAccumulationSteps', 1, 16, true) }
      : {}),
    ...(raw.gradientClipNorm !== undefined
      ? { gradientClipNorm: requireBoundedNumber(raw.gradientClipNorm, 'gradientClipNorm', 0, 100, false) }
      : {}),
    ...(raw.torchCompile !== undefined
      ? {
          torchCompile: (() => {
            if (typeof raw.torchCompile !== 'boolean') throw new PyTorchServiceError('VALIDATION_ERROR', 'torchCompile 必須是布林值')
            return raw.torchCompile
          })()
        }
      : {})
  }
}

function validateEvaluationRequest(raw: unknown): PyTorchEvaluationRequest {
  if (!isRecord(raw)) throw new PyTorchServiceError('VALIDATION_ERROR', '驗收參數必須是物件')
  const jobId = cleanString(raw.jobId)
  if (!jobId || !/^PTJOB-[0-9]{4,}$/.test(jobId)) {
    throw new PyTorchServiceError('VALIDATION_ERROR', 'jobId 無效')
  }
  if (!isSafePyTorchSegment(raw.datasetId)) throw new PyTorchServiceError('VALIDATION_ERROR', 'datasetId 無效')
  if (!isSafePyTorchSegment(raw.version)) throw new PyTorchServiceError('VALIDATION_ERROR', 'version 無效')
  const input: PyTorchEvaluationRequest = { jobId, datasetId: raw.datasetId, version: raw.version }
  if (raw.maxEpochsPerRecording !== undefined && raw.maxEpochsPerRecording !== null) {
    input.maxEpochsPerRecording = requireBoundedNumber(raw.maxEpochsPerRecording, 'maxEpochsPerRecording', 1, 512, true)
  }
  if (raw.notes !== undefined) {
    if (typeof raw.notes !== 'string') throw new PyTorchServiceError('VALIDATION_ERROR', 'notes 必須是字串')
    if (raw.notes.trim() !== '') input.notes = raw.notes.trim().slice(0, 2000)
  }
  return input
}

function readThemeJson(filePath: string, visited: Set<string>, depth: number): Record<string, unknown> {
  if (depth > MAX_THEME_INCLUDE_DEPTH) {
    throw new PyTorchServiceError('THEME_INCLUDE_DEPTH', 'VS Code 主題 include 巢狀過深')
  }
  const resolved = resolve(filePath)
  let realPath: string
  try {
    realPath = realpathSync(resolved)
  } catch {
    throw new PyTorchServiceError('THEME_NOT_FOUND', `找不到主題檔案：${basename(filePath)}`)
  }
  if (visited.has(realPath)) {
    throw new PyTorchServiceError('THEME_INCLUDE_CYCLE', 'VS Code 主題 include 發生循環參照')
  }
  visited.add(realPath)
  let stat
  try {
    stat = statSync(realPath)
  } catch {
    throw new PyTorchServiceError('THEME_NOT_FOUND', `找不到主題檔案：${basename(filePath)}`)
  }
  if (!stat.isFile()) throw new PyTorchServiceError('THEME_INVALID', '主題路徑不是檔案')
  if (stat.size > MAX_THEME_BYTES) {
    throw new PyTorchServiceError('THEME_TOO_LARGE', `主題檔案超過 ${MAX_THEME_BYTES} bytes 上限`)
  }
  let parsed: unknown
  try {
    parsed = parseJsonc(readFileSync(realPath, 'utf8'))
  } catch (err) {
    throw new PyTorchServiceError(
      'THEME_INVALID',
      `VS Code 主題 JSON 格式無效：${err instanceof Error ? err.message : basename(filePath)}`
    )
  }
  if (!isRecord(parsed)) throw new PyTorchServiceError('THEME_INVALID', 'VS Code 主題必須是 JSON 物件')
  let merged: Record<string, unknown> = parsed
  const include = cleanString(parsed.include)
  if (include) {
    if (isAbsolute(include) || /^[A-Za-z]:[\\/]/.test(include)) {
      throw new PyTorchServiceError('THEME_INVALID', 'VS Code 主題 include 必須是相對路徑')
    }
    const base = readThemeJson(resolve(dirname(realPath), include), visited, depth + 1)
    const colors = {
      ...(isRecord(base.colors) ? base.colors : {}),
      ...(isRecord(parsed.colors) ? parsed.colors : {})
    }
    merged = {
      ...base,
      ...parsed,
      ...(Object.keys(colors).length > 0 ? { colors } : {}),
      ...(parsed.tokenColors !== undefined
        ? { tokenColors: parsed.tokenColors }
        : base.tokenColors !== undefined
          ? { tokenColors: base.tokenColors }
          : {}),
      name: cleanString(parsed.name) ?? cleanString(base.name) ?? undefined
    }
  }
  return merged
}

/** Read a VS Code color theme JSON/JSONC file and merge relative `include`s. */
export function loadVsCodeThemeFile(filePath: string): ImportedCodeTheme {
  const raw = readThemeJson(filePath, new Set<string>(), 0)
  let parsed
  try {
    parsed = parseVsCodeTheme(raw, {
      id: `vscode-file:${resolve(filePath)}`,
      fallbackName: basename(filePath)
    })
  } catch (err) {
    throw new PyTorchServiceError(
      'THEME_INVALID',
      err instanceof Error ? err.message : 'VS Code 主題格式無效'
    )
  }
  const normalizedRaw: Record<string, unknown> = { ...raw, name: parsed.name, type: parsed.type }
  return {
    path: resolve(filePath),
    name: parsed.name,
    type: parsed.type,
    raw: normalizedRaw
  }
}

export const PYTORCH_SERVICE_LIMITS = {
  maxSourceBytes: MAX_SOURCE_BYTES,
  maxManifestBytes: MAX_MANIFEST_BYTES,
  maxThemeBytes: MAX_THEME_BYTES
}

export interface PyTorchPaths {
  modelsRoot: string
  workspaceRoot: string
  sourceRoots: string[]
}

/** Resolve the models root in dev and packaged builds without network access. */
export function resolvePyTorchPaths(options: {
  env?: Record<string, string | undefined>
  workspaceRoot: string
  resourcesPath?: string | null
  appPath?: string | null
  cwd?: string
}): PyTorchPaths {
  const env = options.env ?? process.env
  const configured = env.MIA_PYTORCH_MODELS_ROOT?.trim()
  const workspaceRoot = resolve(options.workspaceRoot)
  const extraRoots = [options.resourcesPath, options.appPath, options.cwd]
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    .map((value) => resolve(value))
  const candidates = configured
    ? [resolve(configured)]
    : [resolve(workspaceRoot, 'models'), ...extraRoots.map((root) => resolve(root, 'models'))]
  let modelsRoot = candidates.find((candidate) => existsSync(candidate)) ?? candidates[0] ?? resolve(workspaceRoot, 'models')
  if (configured) modelsRoot = resolve(configured)
  return {
    modelsRoot,
    workspaceRoot,
    sourceRoots: [workspaceRoot, ...extraRoots]
  }
}

export function createPyTorchService(options: {
  env?: Record<string, string | undefined>
  workspaceRoot: string
  resourcesPath?: string | null
  appPath?: string | null
  cwd?: string
  userDataPath?: string | null
  cacheDir?: string | null
  pickThemeFile?: () => Promise<string | null>
  backend?: PyTorchBackendTransport
}): PyTorchService {
  const env = options.env ?? process.env
  const paths = resolvePyTorchPaths({ ...options, env })
  const configuredCache = options.cacheDir?.trim() || env.MIA_PYTORCH_CACHE_DIR?.trim()
  const cacheDir = configuredCache
    ? resolve(configuredCache)
    : options.userDataPath
      ? resolve(options.userDataPath, 'pytorch-analysis-cache')
      : resolve(paths.workspaceRoot, 'var', 'mia-cache', 'pytorch-analysis')
  const localLlm = new LocalLlmStore({
    configPath: options.userDataPath
      ? resolve(options.userDataPath, 'mia-pytorch-local-llm.json')
      : resolve(paths.workspaceRoot, 'var', 'mia-cache', 'mia-pytorch-local-llm.json'),
    cacheDir: options.userDataPath
      ? resolve(options.userDataPath, 'pytorch-llm-cache')
      : resolve(paths.workspaceRoot, 'var', 'mia-cache', 'pytorch-llm-cache'),
    env
  })
  return new PyTorchService({
    modelsRoot: paths.modelsRoot,
    workspaceRoot: paths.workspaceRoot,
    sourceRoots: paths.sourceRoots,
    cacheDir,
    localLlm,
    ...(options.pickThemeFile ? { pickThemeFile: options.pickThemeFile } : {}),
    ...(options.backend ? { backend: options.backend } : {})
  })
}

// Keep these imports referenced for consumers that only need type helpers.
export type { PyTorchModelOverview, PyTorchModelSource }

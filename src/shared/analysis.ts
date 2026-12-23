// Shared EEG Analysis Foundation contracts: recipe, job, manifest, preview and
// IPC request/response schemas. Canonical recipe JSON and recipe_sha256 are
// computed exclusively by the Python worker; this module never hashes recipes.

export const ANALYSIS_PROTOCOL_VERSION = 1
export const ANALYSIS_RECIPE_SCHEMA_VERSION = 1
export const ANALYSIS_OPERATOR_CATALOG_VERSION = 'eeg-analysis-foundation-1'
export const ANALYSIS_OPERATOR_CATALOG_VERSION_V2 = 'eeg-analysis-foundation-2'
export const ANALYSIS_OPERATOR_CATALOG_VERSIONS = [
  ANALYSIS_OPERATOR_CATALOG_VERSION,
  ANALYSIS_OPERATOR_CATALOG_VERSION_V2
] as const
export const ANALYSIS_DEFAULT_JOB_TIMEOUT_MS = 300_000
export const ANALYSIS_MIN_JOB_TIMEOUT_MS = 100
export const ANALYSIS_MAX_JOB_TIMEOUT_MS = 3_600_000
export const ANALYSIS_MAX_RECIPE_BYTES = 65_536
export const ANALYSIS_MAX_PATH_LENGTH = 4096
export const ANALYSIS_MAX_MESSAGE_LENGTH = 300

export type AnalysisJobStatus =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'publishing'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type AnalysisTerminalStatus = 'completed' | 'failed' | 'cancelled'

export const ANALYSIS_JOB_STATUSES: AnalysisJobStatus[] = [
  'queued',
  'running',
  'cancelling',
  'publishing',
  'completed',
  'failed',
  'cancelled'
]

export const ANALYSIS_TERMINAL_STATUSES: AnalysisTerminalStatus[] = [
  'completed',
  'failed',
  'cancelled'
]

export interface AnalysisFieldError {
  field: string
  message: string
}

export type AnalysisValidation<T> =
  | { ok: true; value: T }
  | { ok: false; errors: AnalysisFieldError[] }

export interface AnalysisRecipeInput {
  sha256: string
  format: string
  kind?: 'local-file' | 'governance-dataset'
  dataset_id?: string
  dataset_version?: string
  relative_path?: string
}

export interface AnalysisFilterParams {
  high_pass_hz: number | null
  low_pass_hz: number | null
  notch_hz: number[]
}

export type AnalysisOperatorName =
  | 'filter'
  | 'average_reference'
  | 'resample'
  | 'reference'
  | 'interpolate_bads'
  | 'wavelet_denoise'
  | 'regress_reference'

export interface AnalysisRecipeStep {
  id: string
  op: AnalysisOperatorName
  op_version: string
  params: AnalysisFilterParams | Record<string, unknown>
}

export interface EegAnalysisRecipe {
  schema_version: 1
  operator_catalog_version: string
  input: AnalysisRecipeInput
  excluded_channels: string[]
  steps: AnalysisRecipeStep[]
}

export interface AnalysisTargetRange {
  t0: number
  t1: number
}

export interface AnalysisPreviewRequest {
  sourcePath: string
  recipe: EegAnalysisRecipe
  targetRange: AnalysisTargetRange
}

export interface AnalysisPreviewChannel {
  name: string
  type: string
  unit: string
  samples: number[]
}

export interface AnalysisPreviewResult {
  kind: 'preview'
  formal: false
  is_formal: false
  preview: true
  recipe: EegAnalysisRecipe
  recipe_sha256: string
  input_sha256: string
  sfreq: number
  target_range: AnalysisTargetRange
  read_range: { t0: number; t1: number; start_sample?: number; end_sample?: number }
  target_sample_range?: { start: number; end: number }
  padding_before_samples: number
  padding_after_samples: number
  padding_required_samples?: number
  boundary_limited: boolean
  boundary_sides: string[]
  channels: AnalysisPreviewChannel[]
  annotations_summary?: { count: number; sha256: string }
}

export interface AnalysisPreviewResponse {
  operationId: string
  preview: AnalysisPreviewResult
}

export interface AnalysisStartJobRequest {
  sourcePath: string
  recipe: EegAnalysisRecipe
  /** Optional previous failed/cancelled job id for a retry. */
  retryOf?: string
  /** Optional timeout override in milliseconds. */
  timeoutMs?: number
}

export interface AnalysisCancelJobRequest {
  jobId: string
}

export const ANALYSIS_FOUNDATION_OPERATIONS = [
  'quality',
  'epochs',
  'ica',
  'asr',
  'emd',
  'montage',
  'erp',
  'tfr',
  'topomap',
  'ica_apply',
  'source_localization',
  'causal',
  'snirf',
  'fnirs'
] as const
export const EXTERNAL_VALIDATION_TOLERANCE_MIN = 0.01
export const EXTERNAL_VALIDATION_TOLERANCE_MAX = 60
export type AnalysisFoundationOperation = (typeof ANALYSIS_FOUNDATION_OPERATIONS)[number]

export interface AnalysisFoundationRequest {
  sourcePath: string
  operation: AnalysisFoundationOperation
  params: Record<string, unknown>
}

export interface AnalysisFoundationToolResult {
  tool_version: string
  operation: AnalysisFoundationOperation
  research_only: true
  disclaimer: string
  sfreq: number
  channel_count: number
  result: Record<string, unknown>
}

export interface ExternalValidationAuthorization {
  authorization_id: string
  dataset_id: string
  version: string
  license: string
  terms_version: string
  terms_sha256: string
  manifest_sha256: string
  label_definition: string
  approved_by: string
  approved_at: string
}

export interface ExternalValidationKindMetrics {
  ground_truth_count: number
  candidate_count: number
  true_positive: number
  false_positive: number
  false_negative: number
  sensitivity: number | null
  precision: number | null
  fp_per_hour: number
  duration_abs_error_mean_sec: number | null
  interval_overlap_mean: number | null
}

export interface ExternalValidationReport {
  method_version: string
  synthetic_fixture_only: boolean
  input_sha256: string
  authorization: ExternalValidationAuthorization
  dataset: { id: string; version: string }
  recordings_total: number
  subjects: string[]
  total_hours: number
  matching_tolerance_sec: number
  by_kind: Record<string, ExternalValidationKindMetrics>
  quality_groups: Record<string, { ground_truth_count: number; candidate_count: number }>
  disclaimer: string
  report_sha256: string
}

export interface ExternalValidationSelection {
  kind: 'input' | 'approval'
  name: string
}

export interface AnalysisCancelJobResult {
  job: AnalysisJob
  accepted: boolean
  reason?: string
}

export interface AnalysisArtifact {
  role: string
  relative_path: string
  format: string
  size_bytes: number
  sha256: string
}

export interface AnalysisClassification {
  source_trust: string
  privacy_classification: string
  distribution: string
  remote_transfer_allowed: boolean
  redistribution_allowed: boolean
  approved_for: Record<string, boolean> | null
  license_id: string | null
  manifest_sha256: string | null
  approval_sha256: string | null
  dataset_id?: string
  dataset_version?: string
}

export interface AnalysisEnvironment {
  python: string
  mne: string
  numpy: string
  scipy: string
  matplotlib: string
  platform: string
  app_version: string
}

export interface AnalysisManifestStep {
  id: string
  op: string
  op_version: string
  params: Record<string, unknown>
  resolved_params: Record<string, unknown>
  duration_ms: number
  warnings: string[]
  participating?: string[]
  excluded?: string[]
  ignored?: string[]
}

export interface AnalysisRunManifest {
  schema_version: 1
  run_id: string
  job_id: string
  kind: 'run'
  status: 'completed' | 'failed'
  created_at: string
  started_at: string
  finished_at: string
  recipe: EegAnalysisRecipe
  recipe_sha256: string
  operator_catalog_version: string
  input: {
    sha256: string
    format: string
    kind?: string
    source_ref?: string | null
    dataset_id?: string
    dataset_version?: string
    relative_path?: string
    manifest_sha256?: string
    approval_sha256?: string
    license_id?: string | null
    classification: AnalysisClassification
  }
  environment: AnalysisEnvironment
  steps: AnalysisManifestStep[]
  excluded_channels: string[]
  channels: { participating: string[]; excluded: string[]; ignored: string[] }
  annotations_summary: { count: number; sha256: string }
  artifacts: AnalysisArtifact[]
  metrics: {
    samples: number
    channels: number
    sfreq: number
    duration_seconds: number
    processing_seconds: number
  }
  error: { code: string; message: string } | null
  classification: AnalysisClassification
  provenance: Record<string, unknown>
}

export interface AnalysisRunSummary {
  runId: string
  jobId: string
  valid: boolean
  loadable: boolean
  errorCode?: string
  errorMessage?: string
  manifest?: AnalysisRunManifest
  manifestSha256?: string
  createdAt?: string
  finishedAt?: string
  artifactCount?: number
  recipeSha256?: string
  inputSha256?: string
}

export interface AnalysisRunLegacyError {
  runId: string
  valid: false
  errorCode: string
  errorMessage: string
}

export interface AnalysisJobProgress {
  phase: string
  percent: number
  message?: string
}

export interface AnalysisJobError {
  code: string
  message: string
}

export interface AnalysisJob {
  jobId: string
  runId: string
  status: AnalysisJobStatus
  retryOf: string | null
  sourcePath: string
  recipe: EegAnalysisRecipe
  recipeSha256: string | null
  inputSha256: string
  progress: AnalysisJobProgress
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  updatedAt: string
  durationMs: number | null
  error: AnalysisJobError | null
  manifest: AnalysisRunManifest | null
  manifestSha256: string | null
  artifacts: AnalysisArtifact[]
  stagedDir: string | null
  publishedRunId: string | null
}

export interface AnalysisJobEvent {
  type: 'job'
  job: AnalysisJob
}

export interface AnalysisRuntimeStatus {
  available: boolean
  state: 'unknown' | 'checking' | 'available' | 'unavailable'
  pythonPath: string | null
  resolvedFrom: string | null
  versions: AnalysisEnvironment | null
  code: string | null
  message: string | null
  guidance: string | null
}

export interface AnalysisRuntimeStatusResult {
  status: AnalysisRuntimeStatus
}

export interface AnalysisExportResult {
  runId: string
  kind: 'fif' | 'manifest'
  path: string
  canceled: boolean
}

export interface AnalysisSaveReportInput {
  suggestedName: string
  mimeType?: string
  contentText?: string
  contentBase64?: string
}

export interface AnalysisSaveReportResult {
  saved: boolean
  path: string
  canceled: boolean
  sizeBytes: number
}

export interface AnalysisSourceInfo {
  sha256: string
  format: string
  name: string
  size_bytes: number
}

export interface AnalysisLoadedResult {
  runId: string
  artifactRole: string
  path: string
  meta?: unknown
}

export interface AnalysisRunDetail {
  run: AnalysisRunSummary
  manifest: AnalysisRunManifest | null
  artifacts: AnalysisArtifact[]
  loadable: boolean
  errorCode?: string
  errorMessage?: string
}

export const ANALYSIS_ERROR_CODES = [
  'VALIDATION_ERROR',
  'UNSUPPORTED_RECIPE_VERSION',
  'UNSUPPORTED_OPERATOR_CATALOG_VERSION',
  'UNSUPPORTED_OPERATOR',
  'UNSUPPORTED_OPERATOR_VERSION',
  'UNKNOWN_FIELD',
  'INVALID_FILTER_PARAMS',
  'INVALID_EXCLUDED_CHANNEL',
  'NO_EEG_CHANNELS',
  'DUPLICATE_KEY',
  'NON_FINITE_NUMBER',
  'INPUT_SHA256_MISMATCH',
  'INPUT_CHANGED_DURING_RUN',
  'INPUT_NOT_FOUND',
  'INPUT_READ_FAILED',
  'GATE_DENIED',
  'PROVENANCE_MISMATCH',
  'CHECKSUM_MISMATCH',
  'RUNTIME_UNAVAILABLE',
  'PYTHON_NOT_FOUND',
  'RUNTIME_PACKAGES_MISSING',
  'UNSUPPORTED_ENVIRONMENT',
  'JOB_NOT_FOUND',
  'JOB_NOT_CANCELLABLE',
  'JOB_ALREADY_TERMINAL',
  'PUBLISH_FAILED',
  'VERIFICATION_FAILED',
  'MANIFEST_INVALID',
  'ARTIFACT_INVALID',
  'RUN_NOT_FOUND',
  'RUN_NOT_LOADABLE',
  'RUN_ALREADY_EXISTS',
  'STAGING_INVALID',
  'EXPORT_FAILED',
  'RESPONSE_TOO_LARGE',
  'ANALYSIS_ERROR'
] as const

export type AnalysisErrorCode = (typeof ANALYSIS_ERROR_CODES)[number]

const SHA256_RE = /^[0-9a-f]{64}$/
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function isAnalysisRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_RE.test(value)
}

export function isSafeAnalysisSegment(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    SAFE_SEGMENT_RE.test(value) &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('..')
  )
}

export function isSafeRelativeAnalysisPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '' || value.startsWith('/')) return false
  if (value.includes('\\') || value.includes('\0')) return false
  const parts = value.split('/')
  return parts.every((part) => part !== '' && part !== '.' && part !== '..')
}

function pushUnknownFields(
  raw: Record<string, unknown>,
  allowed: Set<string>,
  prefix: string,
  errors: AnalysisFieldError[]
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) errors.push({ field: prefix ? `${prefix}.${key}` : key, message: `不支援的欄位：${key}` })
  }
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function validateAnalysisRecipeShape(raw: unknown): AnalysisValidation<EegAnalysisRecipe> {
  if (!isAnalysisRecord(raw)) {
    return { ok: false, errors: [{ field: '', message: 'Recipe 必須是物件' }] }
  }
  const errors: AnalysisFieldError[] = []
  pushUnknownFields(
    raw,
    new Set(['schema_version', 'operator_catalog_version', 'input', 'excluded_channels', 'steps']),
    '',
    errors
  )
  if (raw.schema_version !== 1) {
    errors.push({ field: 'schema_version', message: '不支援的 Recipe schema 版本' })
  }
  const catalogVersion = raw.operator_catalog_version
  const isV2 = catalogVersion === ANALYSIS_OPERATOR_CATALOG_VERSION_V2
  if (typeof catalogVersion !== 'string' || !(ANALYSIS_OPERATOR_CATALOG_VERSIONS as readonly string[]).includes(catalogVersion)) {
    errors.push({ field: 'operator_catalog_version', message: '不支援的 operator catalog 版本' })
  }
  let input: AnalysisRecipeInput | null = null
  if (!isAnalysisRecord(raw.input)) {
    errors.push({ field: 'input', message: 'input 必須是物件' })
  } else {
    const inputRaw = raw.input
    pushUnknownFields(
      inputRaw,
      new Set(['sha256', 'format', 'kind', 'dataset_id', 'dataset_version', 'relative_path']),
      'input',
      errors
    )
    if (!isSha256Hex(inputRaw.sha256)) {
      errors.push({ field: 'input.sha256', message: 'input.sha256 必須是 64 位小寫十六進位' })
    }
    if (typeof inputRaw.format !== 'string' || inputRaw.format.trim() === '') {
      errors.push({ field: 'input.format', message: 'input.format 必須是非空字串' })
    }
    if (inputRaw.kind !== undefined && inputRaw.kind !== 'local-file' && inputRaw.kind !== 'governance-dataset') {
      errors.push({ field: 'input.kind', message: 'input.kind 無效' })
    }
    for (const key of ['dataset_id', 'dataset_version', 'relative_path'] as const) {
      if (inputRaw[key] !== undefined && (typeof inputRaw[key] !== 'string' || (inputRaw[key] as string).trim() === '')) {
        errors.push({ field: `input.${key}`, message: `input.${key} 必須是非空字串` })
      }
    }
    if (errors.length === 0) {
      input = inputRaw as unknown as AnalysisRecipeInput
    }
  }
  const excluded: string[] = []
  if (raw.excluded_channels !== undefined) {
    if (!Array.isArray(raw.excluded_channels)) {
      errors.push({ field: 'excluded_channels', message: 'excluded_channels 必須是字串陣列' })
    } else {
      for (let index = 0; index < raw.excluded_channels.length; index++) {
        const item = raw.excluded_channels[index]
        if (typeof item !== 'string' || item.trim() === '' || item.length > 512) {
          errors.push({ field: `excluded_channels[${index}]`, message: '排除通道名稱無效' })
        } else {
          excluded.push(item)
        }
      }
    }
  }
  const steps: AnalysisRecipeStep[] = []
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
    errors.push({ field: 'steps', message: 'steps 必須是非空陣列' })
  } else {
    const seenIds = new Set<string>()
    for (let index = 0; index < raw.steps.length; index++) {
      const stepRaw = raw.steps[index]
      const prefix = `steps[${index}]`
      if (!isAnalysisRecord(stepRaw)) {
        errors.push({ field: prefix, message: 'step 必須是物件' })
        continue
      }
      pushUnknownFields(stepRaw, new Set(['id', 'op', 'op_version', 'params']), prefix, errors)
      if (typeof stepRaw.id !== 'string' || stepRaw.id.trim() === '' || stepRaw.id.length > 256) {
        errors.push({ field: `${prefix}.id`, message: 'step id 必須是非空字串' })
      } else if (seenIds.has(stepRaw.id)) {
        errors.push({ field: `${prefix}.id`, message: `step id 重複：${stepRaw.id}` })
      } else {
        seenIds.add(stepRaw.id)
      }
      const op = stepRaw.op
      const allowedOps = isV2
        ? ['filter', 'average_reference', 'resample', 'reference', 'interpolate_bads', 'wavelet_denoise', 'regress_reference']
        : ['filter', 'average_reference']
      if (typeof op !== 'string' || !allowedOps.includes(op)) {
        errors.push({ field: `${prefix}.op`, message: `不支援的 operator：${String(op)}` })
      }
      if (stepRaw.op_version !== '1') {
        errors.push({ field: `${prefix}.op_version`, message: '不支援的 operator 版本' })
      }
      const params = stepRaw.params ?? {}
      if (!isAnalysisRecord(params)) {
        errors.push({ field: `${prefix}.params`, message: 'params 必須是物件' })
        continue
      }
      if (op === 'filter') {
        pushUnknownFields(params, new Set(['high_pass_hz', 'low_pass_hz', 'notch_hz']), `${prefix}.params`, errors)
        const hp = params.high_pass_hz
        const lp = params.low_pass_hz
        const notch = params.notch_hz ?? []
        if (hp !== undefined && hp !== null && !finiteNumber(hp)) {
          errors.push({ field: `${prefix}.params.high_pass_hz`, message: 'high_pass_hz 必須是有限數字' })
        }
        if (lp !== undefined && lp !== null && !finiteNumber(lp)) {
          errors.push({ field: `${prefix}.params.low_pass_hz`, message: 'low_pass_hz 必須是有限數字' })
        }
        const hpValid = hp === undefined || hp === null || finiteNumber(hp)
        const lpValid = lp === undefined || lp === null || finiteNumber(lp)
        if (hpValid && finiteNumber(hp) && hp <= 0) {
          errors.push({ field: `${prefix}.params.high_pass_hz`, message: 'high_pass_hz 必須大於 0' })
        }
        if (lpValid && finiteNumber(lp) && lp <= 0) {
          errors.push({ field: `${prefix}.params.low_pass_hz`, message: 'low_pass_hz 必須大於 0' })
        }
        if (finiteNumber(hp) && finiteNumber(lp) && hp >= lp) {
          errors.push({ field: `${prefix}.params.high_pass_hz`, message: 'high_pass_hz 必須小於 low_pass_hz' })
        }
        const normalizedNotch: number[] = []
        if (!Array.isArray(notch)) {
          errors.push({ field: `${prefix}.params.notch_hz`, message: 'notch_hz 必須是數字陣列' })
        } else {
          const seen = new Set<number>()
          for (let notchIndex = 0; notchIndex < notch.length; notchIndex++) {
            const freq = notch[notchIndex]
            if (!finiteNumber(freq) || freq <= 0) {
              errors.push({
                field: `${prefix}.params.notch_hz[${notchIndex}]`,
                message: 'notch_hz 必須是大於 0 的有限數字'
              })
            } else if (seen.has(freq)) {
              errors.push({ field: `${prefix}.params.notch_hz[${notchIndex}]`, message: 'notch_hz 不可重複' })
            } else {
              seen.add(freq)
              normalizedNotch.push(freq)
            }
          }
        }
        if (
          (hp === undefined || hp === null) &&
          (lp === undefined || lp === null) &&
          normalizedNotch.length === 0 &&
          Array.isArray(notch)
        ) {
          errors.push({ field: `${prefix}.params`, message: '至少需要一個有效頻率參數' })
        }
        steps.push({
          id: String(stepRaw.id ?? ''),
          op: 'filter',
          op_version: String(stepRaw.op_version ?? ''),
          params: {
            high_pass_hz: hp === undefined ? null : (hp as number | null),
            low_pass_hz: lp === undefined ? null : (lp as number | null),
            notch_hz: normalizedNotch
          }
        })
      } else if (op === 'average_reference') {
        pushUnknownFields(params, new Set(), `${prefix}.params`, errors)
        steps.push({
          id: String(stepRaw.id ?? ''),
          op: 'average_reference',
          op_version: String(stepRaw.op_version ?? ''),
          params: {}
        })
      } else if (
        isV2 &&
        typeof op === 'string' &&
        ['resample', 'reference', 'interpolate_bads', 'wavelet_denoise', 'regress_reference'].includes(op)
      ) {
        steps.push({
          id: String(stepRaw.id ?? ''),
          op: op as AnalysisRecipeStep['op'],
          op_version: String(stepRaw.op_version ?? ''),
          params: { ...params }
        })
      }
    }
  }
  if (errors.length > 0 || !input) return { ok: false, errors }
  return {
    ok: true,
    value: {
      schema_version: 1,
      operator_catalog_version: String(raw.operator_catalog_version),
      input,
      excluded_channels: excluded,
      steps
    }
  }
}

function validateSourcePath(value: unknown, field: string, errors: AnalysisFieldError[]): string | null {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.length > ANALYSIS_MAX_PATH_LENGTH ||
    value.includes('\0')
  ) {
    errors.push({ field, message: '來源路徑無效' })
    return null
  }
  return value
}

export function validateAnalysisPreviewRequest(raw: unknown): AnalysisValidation<AnalysisPreviewRequest> {
  if (!isAnalysisRecord(raw)) return { ok: false, errors: [{ field: '', message: 'Preview 請求必須是物件' }] }
  const errors: AnalysisFieldError[] = []
  pushUnknownFields(raw, new Set(['sourcePath', 'recipe', 'targetRange']), '', errors)
  const sourcePath = validateSourcePath(raw.sourcePath, 'sourcePath', errors)
  const recipeCheck = validateAnalysisRecipeShape(raw.recipe)
  if (!recipeCheck.ok) errors.push(...recipeCheck.errors.map((e) => ({ ...e, field: e.field ? `recipe.${e.field}` : 'recipe' })))
  if (JSON.stringify(raw.recipe ?? {}).length > ANALYSIS_MAX_RECIPE_BYTES) {
    errors.push({ field: 'recipe', message: 'Recipe 過大' })
  }
  let range: AnalysisTargetRange | null = null
  if (!isAnalysisRecord(raw.targetRange)) {
    errors.push({ field: 'targetRange', message: 'targetRange 必須是物件' })
  } else {
    const t0 = raw.targetRange.t0
    const t1 = raw.targetRange.t1
    if (!finiteNumber(t0) || !finiteNumber(t1) || t0 < 0 || t1 <= t0) {
      errors.push({ field: 'targetRange', message: 'targetRange 必須滿足 0 <= t0 < t1' })
    } else {
      range = { t0, t1 }
    }
  }
  if (errors.length > 0 || !sourcePath || !recipeCheck.ok || !range) return { ok: false, errors }
  return { ok: true, value: { sourcePath, recipe: recipeCheck.value, targetRange: range } }
}

export function validateAnalysisStartJobRequest(raw: unknown): AnalysisValidation<AnalysisStartJobRequest> {
  if (!isAnalysisRecord(raw)) return { ok: false, errors: [{ field: '', message: '正式分析請求必須是物件' }] }
  const errors: AnalysisFieldError[] = []
  pushUnknownFields(raw, new Set(['sourcePath', 'recipe', 'retryOf', 'timeoutMs']), '', errors)
  const sourcePath = validateSourcePath(raw.sourcePath, 'sourcePath', errors)
  const recipeCheck = validateAnalysisRecipeShape(raw.recipe)
  if (!recipeCheck.ok) errors.push(...recipeCheck.errors.map((e) => ({ ...e, field: e.field ? `recipe.${e.field}` : 'recipe' })))
  if (JSON.stringify(raw.recipe ?? {}).length > ANALYSIS_MAX_RECIPE_BYTES) {
    errors.push({ field: 'recipe', message: 'Recipe 過大' })
  }
  let retryOf: string | undefined
  if (raw.retryOf !== undefined && raw.retryOf !== null) {
    if (!isSafeAnalysisSegment(raw.retryOf)) errors.push({ field: 'retryOf', message: 'retryOf 無效' })
    else retryOf = raw.retryOf as string
  }
  let timeoutMs: number | undefined
  if (raw.timeoutMs !== undefined) {
    if (
      !finiteNumber(raw.timeoutMs) ||
      !Number.isInteger(raw.timeoutMs) ||
      raw.timeoutMs < ANALYSIS_MIN_JOB_TIMEOUT_MS ||
      raw.timeoutMs > ANALYSIS_MAX_JOB_TIMEOUT_MS
    ) {
      errors.push({ field: 'timeoutMs', message: 'timeoutMs 超出允許範圍' })
    } else {
      timeoutMs = raw.timeoutMs
    }
  }
  if (errors.length > 0 || !sourcePath || !recipeCheck.ok) return { ok: false, errors }
  return {
    ok: true,
    value: {
      sourcePath,
      recipe: recipeCheck.value,
      ...(retryOf ? { retryOf } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    }
  }
}

export function validateAnalysisCancelJobRequest(raw: unknown): AnalysisValidation<AnalysisCancelJobRequest> {
  if (!isAnalysisRecord(raw)) return { ok: false, errors: [{ field: '', message: '取消請求必須是物件' }] }
  const errors: AnalysisFieldError[] = []
  pushUnknownFields(raw, new Set(['jobId']), '', errors)
  if (!isSafeAnalysisSegment(raw.jobId)) errors.push({ field: 'jobId', message: 'jobId 無效' })
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: { jobId: raw.jobId as string } }
}

const FOUNDATION_TOOL_PARAM_KEYS: Record<AnalysisFoundationOperation, Set<string>> = {
  quality: new Set(),
  epochs: new Set(['tminSec', 'tmaxSec', 'baseline', 'maxEvents']),
  ica: new Set(['maxSeconds', 'nComponents', 'seed']),
  asr: new Set(['calibrationSeconds', 'cutoff', 'windowSec', 'maxSeconds']),
  emd: new Set(['channel', 'maxSamples', 'maxImfs']),
  montage: new Set(['montage', 'mode', 'referenceChannels', 'pairs']),
  erp: new Set(['tminSec', 'tmaxSec', 'baseline', 'maxEvents', 'labels', 'maxChannels', 'maxPoints']),
  tfr: new Set(['channel', 'tminSec', 'tmaxSec', 'fminHz', 'fmaxHz', 'windowSec', 'stepSec', 'maxPoints', 'maxFreqs']),
  topomap: new Set(['band', 'fminHz', 'fmaxHz', 'montage', 'gridResolution', 'maxSeconds']),
  ica_apply: new Set(['maxSeconds', 'nComponents', 'seed', 'exclude', 'maxPoints', 'maxChannels']),
  source_localization: new Set(['band', 'fminHz', 'fmaxHz', 'montage', 'lambdaReg', 'gridResolution', 'maxSeconds', 'tminSec', 'tmaxSec', 'maxSources']),
  causal: new Set(['lowHz', 'highHz', 'notchHz', 'order', 'chunkSamples', 'maxSeconds', 'resetAtSec', 'maxPoints', 'maxChannels']),
  snirf: new Set(['maxSeconds']),
  fnirs: new Set(['maxSeconds'])
}

function isFoundationParamValue(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (depth >= 2) return false
  if (Array.isArray(value)) {
    return value.length <= 16 && value.every((item) => isFoundationParamValue(item, depth + 1))
  }
  if (isAnalysisRecord(value)) {
    const entries = Object.entries(value)
    return entries.length <= 16 && entries.every(([, item]) => isFoundationParamValue(item, depth + 1))
  }
  return false
}

export function validateAnalysisFoundationRequest(raw: unknown): AnalysisValidation<AnalysisFoundationRequest> {
  if (!isAnalysisRecord(raw)) {
    return { ok: false, errors: [{ field: '', message: 'B1/B2 工具請求必須是物件' }] }
  }
  const errors: AnalysisFieldError[] = []
  pushUnknownFields(raw, new Set(['sourcePath', 'operation', 'params']), '', errors)
  const sourcePath = validateSourcePath(raw.sourcePath, 'sourcePath', errors)
  const operation = raw.operation
  if (
    typeof operation !== 'string' ||
    !(ANALYSIS_FOUNDATION_OPERATIONS as readonly string[]).includes(operation)
  ) {
    errors.push({ field: 'operation', message: 'operation 無效' })
  }
  const paramsRaw = raw.params === undefined ? {} : raw.params
  if (!isAnalysisRecord(paramsRaw)) {
    errors.push({ field: 'params', message: 'params 必須是物件' })
  } else if (
    typeof operation === 'string' &&
    (ANALYSIS_FOUNDATION_OPERATIONS as readonly string[]).includes(operation)
  ) {
    const allowed = FOUNDATION_TOOL_PARAM_KEYS[operation as AnalysisFoundationOperation]
    for (const key of Object.keys(paramsRaw)) {
      if (!allowed.has(key)) errors.push({ field: `params.${key}`, message: `不支援的參數：${key}` })
    }
    for (const [key, value] of Object.entries(paramsRaw)) {
      if (allowed.has(key) && !isFoundationParamValue(value)) {
        errors.push({ field: `params.${key}`, message: `參數 ${key} 格式無效` })
      }
    }
    if (
      operation === 'epochs' &&
      paramsRaw.baseline !== undefined &&
      paramsRaw.baseline !== null &&
      (!Array.isArray(paramsRaw.baseline) ||
        paramsRaw.baseline.length !== 2 ||
        paramsRaw.baseline.some((item) => !finiteNumber(item)))
    ) {
      errors.push({ field: 'params.baseline', message: 'baseline 必須是兩個數字' })
    }
    if (operation === 'emd' && paramsRaw.channel !== undefined && typeof paramsRaw.channel !== 'string') {
      errors.push({ field: 'params.channel', message: 'channel 必須是字串' })
    }
    if (operation === 'montage' && paramsRaw.montage !== undefined && typeof paramsRaw.montage !== 'string') {
      errors.push({ field: 'params.montage', message: 'montage 必須是字串' })
    }
    if (operation === 'montage' && paramsRaw.mode !== undefined) {
      if (paramsRaw.mode !== 'average' && paramsRaw.mode !== 'channels' && paramsRaw.mode !== 'bipolar') {
        errors.push({ field: 'params.mode', message: 'mode 必須是 average、channels 或 bipolar' })
      }
    }
    if (
      operation === 'montage' &&
      paramsRaw.referenceChannels !== undefined &&
      (!Array.isArray(paramsRaw.referenceChannels) ||
        paramsRaw.referenceChannels.length > 64 ||
        paramsRaw.referenceChannels.some((item) => typeof item !== 'string'))
    ) {
      errors.push({ field: 'params.referenceChannels', message: 'referenceChannels 必須是通道名稱陣列' })
    }
    if (operation === 'ica_apply' && paramsRaw.exclude !== undefined) {
      if (
        !Array.isArray(paramsRaw.exclude) ||
        paramsRaw.exclude.length > 32 ||
        paramsRaw.exclude.some((item) => typeof item !== 'number' || !Number.isInteger(item) || item < 0)
      ) {
        errors.push({ field: 'params.exclude', message: 'exclude 必須是非負整數陣列' })
      }
    }
    if (
      operation === 'erp' &&
      paramsRaw.labels !== undefined &&
      (!Array.isArray(paramsRaw.labels) ||
        paramsRaw.labels.length > 32 ||
        paramsRaw.labels.some((item) => typeof item !== 'string'))
    ) {
      errors.push({ field: 'params.labels', message: 'labels 必須是字串陣列' })
    }
    if (
      typeof operation === 'string' &&
      JSON.stringify(paramsRaw).length > 16_000
    ) {
      errors.push({ field: 'params', message: 'params 過大' })
    }
  }
  if (errors.length > 0 || !sourcePath) return { ok: false, errors }
  return {
    ok: true,
    value: {
      sourcePath,
      operation: operation as AnalysisFoundationOperation,
      params: { ...(paramsRaw as Record<string, unknown>) }
    }
  }
}

export function validateAnalysisRunManifest(raw: unknown): AnalysisValidation<AnalysisRunManifest> {
  if (!isAnalysisRecord(raw)) return { ok: false, errors: [{ field: '', message: 'Manifest 必須是物件' }] }
  const errors: AnalysisFieldError[] = []
  const required = [
    'schema_version',
    'run_id',
    'job_id',
    'kind',
    'status',
    'created_at',
    'started_at',
    'finished_at',
    'recipe',
    'recipe_sha256',
    'operator_catalog_version',
    'input',
    'environment',
    'steps',
    'excluded_channels',
    'channels',
    'annotations_summary',
    'artifacts',
    'metrics',
    'error',
    'classification',
    'provenance'
  ]
  for (const key of required) {
    if (!(key in raw)) errors.push({ field: key, message: `Manifest 缺少必要欄位：${key}` })
  }
  pushUnknownFields(raw, new Set(required), '', errors)
  if (raw.schema_version !== 1) errors.push({ field: 'schema_version', message: 'Manifest schema_version 必須是 1' })
  if (!isSafeAnalysisSegment(raw.run_id)) errors.push({ field: 'run_id', message: 'run_id 無效' })
  if (typeof raw.job_id !== 'string' || raw.job_id.trim() === '') {
    errors.push({ field: 'job_id', message: 'job_id 無效' })
  }
  if (raw.kind !== 'run') errors.push({ field: 'kind', message: 'Manifest kind 必須是 run' })
  if (raw.status !== 'completed' && raw.status !== 'failed') {
    errors.push({ field: 'status', message: 'Manifest status 無效' })
  }
  for (const key of ['created_at', 'started_at', 'finished_at']) {
    if (typeof raw[key] !== 'string' || (raw[key] as string).trim() === '') {
      errors.push({ field: key, message: `${key} 無效` })
    }
  }
  if (!isSha256Hex(raw.recipe_sha256)) errors.push({ field: 'recipe_sha256', message: 'recipe_sha256 無效' })
  if (raw.operator_catalog_version !== ANALYSIS_OPERATOR_CATALOG_VERSION && raw.operator_catalog_version !== ANALYSIS_OPERATOR_CATALOG_VERSION_V2) {
    errors.push({ field: 'operator_catalog_version', message: 'operator_catalog_version 不符' })
  }
  const recipeCheck = validateAnalysisRecipeShape(raw.recipe)
  if (!recipeCheck.ok) {
    errors.push(...recipeCheck.errors.map((e) => ({ ...e, field: e.field ? `recipe.${e.field}` : 'recipe' })))
  }
  if (isAnalysisRecord(raw.input)) {
    if (!isSha256Hex(raw.input.sha256)) errors.push({ field: 'input.sha256', message: 'input.sha256 無效' })
    if (typeof raw.input.format !== 'string' || raw.input.format.trim() === '') {
      errors.push({ field: 'input.format', message: 'input.format 無效' })
    }
    if (!isAnalysisRecord(raw.input.classification)) {
      errors.push({ field: 'input.classification', message: 'input.classification 無效' })
    }
  } else {
    errors.push({ field: 'input', message: 'input 必須是物件' })
  }
  if (!isAnalysisRecord(raw.environment)) {
    errors.push({ field: 'environment', message: 'environment 必須是物件' })
  } else {
    for (const key of ['python', 'mne', 'numpy', 'scipy', 'matplotlib', 'platform', 'app_version']) {
      const value = raw.environment[key]
      if (typeof value !== 'string' || value.trim() === '') {
        errors.push({ field: `environment.${key}`, message: `缺少環境版本資訊：${key}` })
      }
    }
  }
  if (!Array.isArray(raw.steps)) {
    errors.push({ field: 'steps', message: 'steps 必須是陣列' })
  } else {
    for (let index = 0; index < raw.steps.length; index++) {
      const step = raw.steps[index]
      if (!isAnalysisRecord(step)) {
        errors.push({ field: `steps[${index}]`, message: 'step 必須是物件' })
        continue
      }
      if (
        typeof step.id !== 'string' ||
        typeof step.op !== 'string' ||
        typeof step.op_version !== 'string' ||
        !isAnalysisRecord(step.params) ||
        !isAnalysisRecord(step.resolved_params) ||
        !finiteNumber(step.duration_ms) ||
        !Array.isArray(step.warnings)
      ) {
        errors.push({ field: `steps[${index}]`, message: 'step 欄位不完整' })
      }
    }
  }
  if (!Array.isArray(raw.excluded_channels)) {
    errors.push({ field: 'excluded_channels', message: 'excluded_channels 必須是陣列' })
  }
  if (isAnalysisRecord(raw.channels)) {
    for (const key of ['participating', 'excluded', 'ignored']) {
      const list = raw.channels[key]
      if (!Array.isArray(list) || !list.every((item) => typeof item === 'string')) {
        errors.push({ field: `channels.${key}`, message: `channels.${key} 無效` })
      }
    }
  } else {
    errors.push({ field: 'channels', message: 'channels 必須是物件' })
  }
  if (isAnalysisRecord(raw.annotations_summary)) {
    if (
      typeof raw.annotations_summary.count !== 'number' ||
      !Number.isInteger(raw.annotations_summary.count) ||
      raw.annotations_summary.count < 0 ||
      !isSha256Hex(raw.annotations_summary.sha256)
    ) {
      errors.push({ field: 'annotations_summary', message: 'annotations_summary 無效' })
    }
  } else {
    errors.push({ field: 'annotations_summary', message: 'annotations_summary 必須是物件' })
  }
  if (!Array.isArray(raw.artifacts)) {
    errors.push({ field: 'artifacts', message: 'artifacts 必須是陣列' })
  } else {
    if (raw.status === 'completed' && raw.artifacts.length === 0) {
      errors.push({ field: 'artifacts', message: 'completed manifest 需要 artifacts' })
    }
    for (let index = 0; index < raw.artifacts.length; index++) {
      const artifact = raw.artifacts[index]
      if (
        !isAnalysisRecord(artifact) ||
        typeof artifact.role !== 'string' ||
        artifact.role === '' ||
        !isSafeRelativeAnalysisPath(artifact.relative_path) ||
        typeof artifact.format !== 'string' ||
        artifact.format === '' ||
        typeof artifact.size_bytes !== 'number' ||
        !Number.isInteger(artifact.size_bytes) ||
        artifact.size_bytes < 0 ||
        !isSha256Hex(artifact.sha256)
      ) {
        errors.push({ field: `artifacts[${index}]`, message: 'artifact 欄位無效' })
      }
    }
  }
  if (isAnalysisRecord(raw.metrics)) {
    for (const key of ['samples', 'channels', 'sfreq', 'duration_seconds', 'processing_seconds']) {
      if (!finiteNumber(raw.metrics[key])) {
        errors.push({ field: `metrics.${key}`, message: `metrics.${key} 無效` })
      }
    }
  } else {
    errors.push({ field: 'metrics', message: 'metrics 必須是物件' })
  }
  if (raw.status === 'completed' && raw.error !== null) {
    errors.push({ field: 'error', message: 'completed manifest error 必須為 null' })
  }
  if (raw.error !== null) {
    if (
      !isAnalysisRecord(raw.error) ||
      typeof raw.error.code !== 'string' ||
      typeof raw.error.message !== 'string'
    ) {
      errors.push({ field: 'error', message: 'error 必須包含 code／message' })
    }
  }
  if (isAnalysisRecord(raw.classification)) {
    const cls = raw.classification
    for (const key of [
      'source_trust',
      'privacy_classification',
      'distribution',
      'remote_transfer_allowed',
      'redistribution_allowed'
    ]) {
      if (!(key in cls)) errors.push({ field: `classification.${key}`, message: `classification 缺少 ${key}` })
    }
    if (cls.distribution === 'local_only' && (cls.remote_transfer_allowed !== false || cls.redistribution_allowed !== false)) {
      errors.push({ field: 'classification', message: 'local_only 不可允許遠端傳輸或再散布' })
    }
  } else {
    errors.push({ field: 'classification', message: 'classification 必須是物件' })
  }
  if (!isAnalysisRecord(raw.provenance)) {
    errors.push({ field: 'provenance', message: 'provenance 必須是物件' })
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: raw as unknown as AnalysisRunManifest }
}

export function validateAnalysisPreviewResult(raw: unknown): AnalysisValidation<AnalysisPreviewResult> {
  if (!isAnalysisRecord(raw)) return { ok: false, errors: [{ field: '', message: 'Preview 結果必須是物件' }] }
  const errors: AnalysisFieldError[] = []
  if (raw.kind !== 'preview' || raw.formal !== false || raw.is_formal !== false) {
    errors.push({ field: 'kind', message: 'Preview 結果必須標示為非正式' })
  }
  if (!isSha256Hex(raw.recipe_sha256)) errors.push({ field: 'recipe_sha256', message: 'recipe_sha256 無效' })
  if (!isSha256Hex(raw.input_sha256)) errors.push({ field: 'input_sha256', message: 'input_sha256 無效' })
  for (const key of ['padding_before_samples', 'padding_after_samples']) {
    if (typeof raw[key] !== 'number' || !Number.isInteger(raw[key]) || (raw[key] as number) < 0) {
      errors.push({ field: key, message: `${key} 無效` })
    }
  }
  if (typeof raw.boundary_limited !== 'boolean') {
    errors.push({ field: 'boundary_limited', message: 'boundary_limited 必須是布林值' })
  }
  for (const key of ['target_range', 'read_range']) {
    if (!isAnalysisRecord(raw[key])) errors.push({ field: key, message: `${key} 無效` })
  }
  if (!Array.isArray(raw.channels)) {
    errors.push({ field: 'channels', message: 'channels 必須是陣列' })
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: raw as unknown as AnalysisPreviewResult }
}

export function sanitizeAnalysisMessage(message: unknown, fallback = '分析操作失敗'): string {
  let text = typeof message === 'string' ? message : String(message ?? '')
  text = text.replace(/(?:[A-Za-z]:\\[^\s'"]+|\/(?:Users|home|private|tmp|var|opt|Volumes)\/[^\s'"]+)/g, '<path>')
  text = text.replace(/(token|password|secret|authorization)\s*[:=]\s*\S+/gi, '$1=<redacted>')
  text = text.replace(/(annotations?)\s*[:=]\s*\S+/gi, '$1=<redacted>')
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '') ?? fallback
  return firstLine.length > ANALYSIS_MAX_MESSAGE_LENGTH
    ? `${firstLine.slice(0, ANALYSIS_MAX_MESSAGE_LENGTH - 1)}…`
    : firstLine
}

export function isTerminalAnalysisStatus(status: AnalysisJobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

export const ANALYSIS_JOB_TRANSITIONS: Readonly<Record<AnalysisJobStatus, readonly AnalysisJobStatus[]>> = Object.freeze({
  queued: Object.freeze(['running', 'cancelled', 'failed'] as const),
  running: Object.freeze(['publishing', 'cancelling', 'failed'] as const),
  cancelling: Object.freeze(['cancelled', 'failed'] as const),
  publishing: Object.freeze(['completed', 'failed'] as const),
  completed: Object.freeze([] as const),
  failed: Object.freeze([] as const),
  cancelled: Object.freeze([] as const)
})

export function canTransitionAnalysisJob(from: AnalysisJobStatus, to: AnalysisJobStatus): boolean {
  return (ANALYSIS_JOB_TRANSITIONS[from] as readonly string[]).includes(to)
}

export function validateAnalysisJob(raw: unknown): AnalysisValidation<AnalysisJob> {
  if (!isAnalysisRecord(raw)) return { ok: false, errors: [{ field: '', message: 'Job 必須是物件' }] }
  const errors: AnalysisFieldError[] = []
  if (!isSafeAnalysisSegment(raw.jobId)) errors.push({ field: 'jobId', message: 'jobId 無效' })
  if (!isSafeAnalysisSegment(raw.runId)) errors.push({ field: 'runId', message: 'runId 無效' })
  if (!ANALYSIS_JOB_STATUSES.includes(raw.status as AnalysisJobStatus)) {
    errors.push({ field: 'status', message: 'Job 狀態無效' })
  }
  if (raw.retryOf !== null && raw.retryOf !== undefined && !isSafeAnalysisSegment(raw.retryOf)) {
    errors.push({ field: 'retryOf', message: 'retryOf 無效' })
  }
  if (!isSha256Hex(raw.inputSha256)) errors.push({ field: 'inputSha256', message: 'inputSha256 無效' })
  if (raw.recipeSha256 !== null && raw.recipeSha256 !== undefined && !isSha256Hex(raw.recipeSha256)) {
    errors.push({ field: 'recipeSha256', message: 'recipeSha256 無效' })
  }
  if (!isAnalysisRecord(raw.progress) || typeof raw.progress.phase !== 'string' || !finiteNumber(raw.progress.percent)) {
    errors.push({ field: 'progress', message: 'progress 無效' })
  }
  if (raw.error !== null && raw.error !== undefined) {
    if (!isAnalysisRecord(raw.error) || typeof raw.error.code !== 'string' || typeof raw.error.message !== 'string') {
      errors.push({ field: 'error', message: 'error 無效' })
    }
  }
  if (raw.manifest !== null && raw.manifest !== undefined) {
    const manifestCheck = validateAnalysisRunManifest(raw.manifest)
    if (!manifestCheck.ok) {
      errors.push(...manifestCheck.errors.map((e) => ({ ...e, field: `manifest.${e.field}` })))
    }
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: raw as unknown as AnalysisJob }
}

export function validateAnalysisJobEvent(raw: unknown): AnalysisValidation<AnalysisJobEvent> {
  if (!isAnalysisRecord(raw)) return { ok: false, errors: [{ field: '', message: 'Job 事件必須是物件' }] }
  if (raw.type !== 'job') return { ok: false, errors: [{ field: 'type', message: 'Job 事件類型無效' }] }
  const jobCheck = validateAnalysisJob(raw.job)
  if (!jobCheck.ok) {
    return { ok: false, errors: jobCheck.errors.map((e) => ({ ...e, field: `job.${e.field}` })) }
  }
  return { ok: true, value: { type: 'job', job: jobCheck.value } }
}

export function validateAnalysisErrorPayload(raw: unknown): AnalysisValidation<{ code: string; message: string }> {
  if (!isAnalysisRecord(raw)) return { ok: false, errors: [{ field: '', message: '錯誤必須是物件' }] }
  const errors: AnalysisFieldError[] = []
  if (typeof raw.code !== 'string' || raw.code.trim() === '') errors.push({ field: 'code', message: '錯誤碼無效' })
  if (typeof raw.message !== 'string' || raw.message.trim() === '') errors.push({ field: 'message', message: '錯誤訊息無效' })
  if (raw.details !== undefined && typeof raw.details !== 'string') errors.push({ field: 'details', message: '錯誤 details 必須是字串' })
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    value: {
      code: String(raw.code),
      message: sanitizeAnalysisMessage(raw.message),
      ...(typeof raw.details === 'string' ? { details: raw.details } : {})
    }
  }
}

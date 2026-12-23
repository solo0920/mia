import type {
  AnalysisCancelJobResult,
  AnalysisExportResult,
  AnalysisFoundationRequest,
  AnalysisFoundationToolResult,
  AnalysisJob,
  AnalysisJobEvent,
  AnalysisLoadedResult,
  AnalysisPreviewRequest,
  AnalysisPreviewResult,
  AnalysisRunDetail,
  AnalysisRunSummary,
  AnalysisRuntimeStatus,
  AnalysisSaveReportInput,
  AnalysisSaveReportResult,
  AnalysisSourceInfo,
  AnalysisStartJobRequest,
  ExternalValidationReport,
  ExternalValidationSelection
} from './analysis'


// Shared types used by the main process, preload bridge and renderer.

export type {
  AnalysisCancelJobResult,
  AnalysisExportResult,
  AnalysisFoundationRequest,
  AnalysisFoundationToolResult,
  AnalysisJob,
  AnalysisJobEvent,
  AnalysisLoadedResult,
  AnalysisPreviewRequest,
  AnalysisPreviewResult,
  AnalysisRunDetail,
  AnalysisRunSummary,
  AnalysisRuntimeStatus,
  AnalysisSaveReportInput,
  AnalysisSaveReportResult,
  AnalysisSourceInfo,
  AnalysisStartJobRequest,
  ExternalValidationReport,
  ExternalValidationSelection
} from './analysis'

export type ModuleId = 'home' | 'dicom' | 'pacs' | 'eeg' | 'pytorch' | 'downloads' | 'library' | 'openspec' | 'acceptance' | 'acceptance-records' | 'docker' | 'settings'

export interface AppError {
  code: string
  message: string
  details?: string
}

export type Result<T> = { ok: true; data: T } | { ok: false; error: AppError }

export interface FieldError {
  field: string
  message: string
}

// ---------------------------------------------------------------------------
// Settings & layout
// ---------------------------------------------------------------------------

export interface LayoutSettings {
  asideWidth: number
  sidePaneWidth: number
  sidePaneCollapsed: boolean
}

export interface WindowBounds {
  x?: number
  y?: number
  width: number
  height: number
  maximized: boolean
}

export type RecentItemKind = 'dicom' | 'eeg'

export interface RecentItem {
  id: string
  kind: RecentItemKind
  label: string
  path: string
  openedAt: string
  available?: boolean
}

export interface AppSettings {
  version: 1
  pythonPath: string | null
  pacsTimeoutMs: number
  eegDefaultWindowSec: number
  layout: LayoutSettings
  windowBounds: WindowBounds | null
  recentItems: RecentItem[]
  ui: {
    lastModule: ModuleId
    navOrder: ModuleId[]
  }
}

export interface SettingsUpdate {
  pythonPath?: string | null
  pacsTimeoutMs?: number
  eegDefaultWindowSec?: number
  layout?: Partial<LayoutSettings>
  ui?: Partial<AppSettings['ui']>
}

export interface AccountUser {
  sub: string
  email: string
  name: string
  picture?: string
}

export interface AccountState {
  currentUser: AccountUser | null
  googleConfigured: boolean
}

export interface GoogleAuthConfigState {
  clientId: string
  hasClientSecret: boolean
  configured: boolean
  source: 'env' | 'bundled' | 'settings' | 'none'
}

export interface GoogleAuthConfigInput {
  clientId: string
  clientSecret?: string
  clearClientSecret?: boolean
}

export interface BackendConfigState {
  url: string | null
  hasToken: boolean
  tokenWeakStorage?: boolean
}

export interface BackendConfigInput {
  url: string
  /** New token; omit or empty to keep an existing token. */
  token?: string
  /** Remove any stored token. */
  clearToken?: boolean
}

export interface SettingsSnapshot {
  settings: AppSettings
  warning: string | null
  userDataPath: string
  appVersion: string
  isPackaged: boolean
  backend: BackendConfigState
}

export interface AppInfo {
  name: string
  version: string
  electron: string
  chrome: string
  node: string
  platform: string
  arch: string
  userDataPath: string
  isPackaged: boolean
}

export interface ProjectDoc {
  /** POSIX-style path relative to the documentation root. */
  path: string
  name: string
}

export interface AppLocations {
  workspaceRoot: string
  dataRoot: string
  datasetsRoot: string
  eegSamplePath: string
  eegSampleExists: boolean
  orthancWebUrl: string
  orthancDimseHost: string
  orthancDimsePort: number
  orthancAeTitle: string
}

// ---------------------------------------------------------------------------
// OpenSpec review workspace
// ---------------------------------------------------------------------------

export type OpenSpecDocumentKind = 'proposal' | 'design' | 'tasks' | 'spec' | 'other'

export interface OpenSpecAcceptanceLocation {
  label: string
  path: string
  symbol?: string
  line?: number
  note?: string
  accepted?: boolean
  acceptedAt?: string | null
  /** User-written acceptance note (註記), separate from the sidecar check hint. */
  acceptanceNote?: string
  acceptanceNoteUpdatedAt?: string | null
}

export interface OpenSpecAcceptanceItemRequest {
  change: string
  path: string
}

export interface OpenSpecAcceptanceItemContent {
  path: string
  name: string
  kind: 'markdown' | 'source' | 'text'
  content: string
  sizeBytes: number
  lineCount: number
}

export type AcceptanceCodeBlockKind =
  | 'module'
  | 'import'
  | 'interface'
  | 'type'
  | 'class'
  | 'function'
  | 'method'
  | 'variable'
  | 'control'
  | 'statement'

export interface AcceptanceCodeBlock {
  id: string
  parentId: string | null
  kind: AcceptanceCodeBlockKind
  name: string
  title: string
  lineStart: number
  lineEnd: number
  depth: number
  /** 區塊功能說明。 */
  summary: string
  /** 區塊在檔案中的用途。 */
  purpose: string
  /** 區塊內容與結構解析。 */
  design: string
  /** 閱讀或修改時需留意的事項。 */
  watches: string[]
}

export interface AcceptanceCodeAnalysis {
  language: string
  lineCount: number
  blocks: AcceptanceCodeBlock[]
  /** Deepest explanatory block for each 1-based line (index 0 is unused). */
  lineToBlockId: Array<string | null>
  warnings: string[]
}

export interface OpenSpecTask {
  line: number
  checked: boolean
  text: string
  acceptance: boolean
  /** Optional location hints for manual acceptance tasks. */
  locations?: OpenSpecAcceptanceLocation[]
}

export interface OpenSpecDocumentInfo {
  /** Workspace-relative POSIX path. */
  path: string
  name: string
  kind: OpenSpecDocumentKind
  title: string
}

export interface OpenSpecSpecDeltaInfo {
  capability: string
  path: string
  added: number
  modified: number
  removed: number
  renamed: number
}

export interface OpenSpecChangeSummary {
  name: string
  archived: boolean
  archiveDate: string | null
  /** Workspace-relative POSIX path to the change directory. */
  workspacePath: string
  title: string
  summary: string
  documents: OpenSpecDocumentInfo[]
  specDeltas: OpenSpecSpecDeltaInfo[]
  completedTasks: number
  totalTasks: number
  remainingTasks: string[]
  status: 'complete' | 'in-progress' | 'no-tasks' | 'archived'
  validateValid: boolean | null
  validationMessage: string
  archiveBlocked: boolean
  archiveBlockers: string[]
}

export interface OpenSpecOverview {
  workspaceRoot: string | null
  workspaceFound: boolean
  changes: OpenSpecChangeSummary[]
  archived: OpenSpecChangeSummary[]
  specs: string[]
  generatedAt: string
  cliAvailable: boolean
  cliMessage: string | null
}

export interface OpenSpecDocument {
  path: string
  name: string
  kind: OpenSpecDocumentKind
  title: string
  content: string
  hash: string
  tasks: OpenSpecTask[]
}

export interface OpenSpecTaskToggleInput {
  change: string
  line: number
  checked: boolean
  baseHash: string
}

export interface OpenSpecTaskToggleResult {
  change: string
  content: string
  hash: string
  tasks: OpenSpecTask[]
}

export interface OpenSpecSetAllTasksInput {
  change: string
  checked: boolean
  baseHash: string
}

export type OpenSpecApplyStatus = 'idle' | 'running' | 'completed' | 'failed' | 'cancelled'

export type OpenSpecApplySpanKind =
  | 'session'
  | 'step'
  | 'tool-read'
  | 'tool-search'
  | 'tool-edit'
  | 'tool-command'
  | 'tool-task'
  | 'tool-other'
  | 'output'
  | 'verify'

export type OpenSpecApplySpanStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export interface OpenSpecApplySpan {
  id: string
  kind: OpenSpecApplySpanKind
  /** Tool name or stage label, e.g. `read` or `Agent 步驟`. */
  label: string
  detail: string
  status: OpenSpecApplySpanStatus
  /** Offset from Apply start, in milliseconds. */
  startMs: number
  durationMs: number
  tokensIn?: number
  tokensOut?: number
}

export interface OpenSpecApplyTrace {
  sessionId: string | null
  model: string | null
  spans: OpenSpecApplySpan[]
  steps: number
  toolCalls: number
  tokensIn: number
  tokensOut: number
  elapsedMs: number
}

export interface OpenSpecApplyRemainingTask {
  id: string | null
  text: string
  error?: string
}

export type OpenSpecApplyCheckStatus = 'passed' | 'failed'

export interface OpenSpecApplyCheckRecord {
  /** ISO timestamp when this check was run. */
  checkedAt: string
  status: OpenSpecApplyCheckStatus
  message: string
  remainingTaskCount?: number
}

export interface OpenSpecApplyState {
  change: string | null
  status: OpenSpecApplyStatus
  startedAt: string | null
  finishedAt: string | null
  message: string
  outputTail: string
  cancelling: boolean
  trace: OpenSpecApplyTrace
  /** Remaining implementation tasks captured when Apply fails. */
  remainingTasks?: OpenSpecApplyRemainingTask[]
  /** Full final assistant response (bounded) captured for failure diagnosis. */
  agentReport?: string
  /** Chronological check records (oldest first), including rechecks after failures. */
  checks?: OpenSpecApplyCheckRecord[]
}

export interface OpenSpecApplyBlocker {
  change: string
  reason: string
}

export interface OpenSpecApplyPreflight {
  change: string
  canApply: boolean
  blockers: OpenSpecApplyBlocker[]
  remainingTasks: string[]
}

// ---------------------------------------------------------------------------
// Data source download catalog (資料下載)
// ---------------------------------------------------------------------------

export type DownloadLocalStatus = 'not_downloaded' | 'partial' | 'complete'

export interface DownloadCatalogEntry {
  path: string
  sizeBytes: number
  sourceSha256: string | null
  recordKey: string
  recordLabel: string
  runLabel: string | null
  format: string
  localPresent: boolean
  localSizeMatches: boolean
}

export interface DownloadCatalogRecord {
  key: string
  label: string
  entries: DownloadCatalogEntry[]
  totalBytes: number
  downloadedCount: number
}

export interface DownloadCatalogDataset {
  id: string
  sourceKey: string
  providerId: string
  sourceId: string
  sourceName: string
  datasetId: string
  version: string
  title: string
  description: string
  modality: string
  tier: string | null
  licenseId: string
  licenseUrl: string
  citation: string | null
  attribution: string | null
  sourceUrl: string
  sourceDoi: string | null
  totalFiles: number
  totalBytes: number
  recordCount: number
  localFiles: number
  localStatus: DownloadLocalStatus
  runColumns: string[]
  records: DownloadCatalogRecord[]
  downloadable: boolean
  disabledReason: string | null
  sourceEnabled: boolean
  sourceAccessMode: SourceAccessMode
  sourceHealth: SourceHealthStatus
  sourceTermsStatus: SourceTermsSnapshot['reviewStatus']
}

export interface DataSourceCatalog {
  generatedAt: string
  datasets: DownloadCatalogDataset[]
  warnings: string[]
}

// ---------------------------------------------------------------------------
// Subset download manager
// ---------------------------------------------------------------------------

export type DownloadJobStatus =
  | 'queued'
  | 'preflight'
  | 'downloading'
  | 'verifying'
  | 'inspecting'
  | 'committing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'paused'
  | 'recovery_required'

export interface DownloadJobItem {
  path: string
  sizeBytes: number
  sourceSha256: string | null
  status: 'pending' | 'downloading' | 'verifying' | 'committed' | 'failed' | 'skipped'
  downloadedBytes: number
  actualSha256: string | null
  error: string | null
}

export interface DownloadJob {
  jobId: string
  sourceKey: string
  datasetId: string
  version: string
  status: DownloadJobStatus
  selection: string[]
  addedCompanionPaths: string[]
  totalFiles: number
  totalBytes: number
  completedFiles: number
  downloadedBytes: number
  stagingDir: string
  materializationId: string
  error: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  updatedAt: string
  items: DownloadJobItem[]
}

export interface CreateDownloadJobInput {
  sourceKey: string
  datasetId: string
  version: string
  /** Entry paths from the dataset manifest. */
  entryPaths?: string[]
  /** Select whole records (subject/study groups) by record key/label. */
  recordIds?: string[]
  /** Select every entry in the manifest. */
  selectAll?: boolean
}

// ---------------------------------------------------------------------------
// Source Registry (external data sources, MVP public-only)
// ---------------------------------------------------------------------------

export type SourceAccessMode = 'public' | 'credentialed' | 'controlled' | 'local'
export type SourceHealthStatus = 'unknown' | 'available' | 'degraded' | 'unavailable'
export type SourceOperation =
  | 'search'
  | 'browse'
  | 'download'
  | 'remote_transfer'
  | 'external_ai'

export interface SourceCapabilities {
  search: boolean
  browse: boolean
  subsetDownload: boolean
  recordSelection: boolean
  runSelection: boolean
  resumable: boolean
  remoteChecksum: boolean
  pagination: boolean
}

export interface SourcePolicyConfig {
  rateLimitPerMinute: number | null
  maxConcurrency: number
  maxFileBytes: number | null
  maxDatasetBytes: number | null
  resumePolicy: string
  checksumPolicy: string
  subsetPolicy: string
  transferPolicy: string
}

export interface SourceTermsSnapshot {
  id: number | null
  termsVersion: string | null
  termsUrl: string | null
  contentHash: string | null
  retrievedAt: string | null
  effectiveAt: string | null
  checkedAt: string | null
  checkedBy: string | null
  nextReviewAt: string | null
  reviewStatus: 'unverified' | 'pending-review' | 'reviewed' | 'overdue'
  note: string | null
}

export interface SourceActivity {
  id: number
  timestamp: string
  kind: string
  message: string
}

export interface SourceRegistryEntry {
  providerId: string
  sourceId: string
  key: string
  name: string
  description: string
  adapterId: string
  adapterVersion: string
  baseUrl: string
  protocol: string
  apiVersion: string
  accessMode: SourceAccessMode
  enabled: boolean
  disabledReason: string | null
  credentialRef: string | null
  credentialConfigured: boolean
  capabilities: SourceCapabilities
  policy: SourcePolicyConfig
  health: SourceHealthStatus
  healthMessage: string | null
  lastCheckedAt: string | null
  lastError: string | null
  terms: SourceTermsSnapshot
  notes: string | null
  activity: SourceActivity[]
}

export interface SourceRegistryOverview {
  generatedAt: string
  registryPath: string
  sources: SourceRegistryEntry[]
  counts: {
    total: number
    enabled: number
    needsAuthentication: number
    issues: number
  }
  warnings: string[]
}

export interface SourcePolicyDecision {
  sourceKey: string
  operation: SourceOperation
  allowed: boolean
  reasons: string[]
}

export interface SourceHealthCheckInput {
  sourceKey?: string
}

// ---------------------------------------------------------------------------
// Local data library (legacy v1 Registry migration)
// ---------------------------------------------------------------------------

export type LibraryCategory = 'eeg' | 'dicom' | 'table' | 'document' | 'other'
export type LibraryPreviewKind = 'eeg' | 'dicom' | 'json' | 'table' | 'markdown' | 'text' | 'unsupported'
export type LibraryFileRole = 'primary' | 'companion' | 'sidecar' | 'document' | 'other'
export type LibraryHealth = 'unverified' | 'ok' | 'mismatch'
export type LibraryMaterializationStatus = 'available' | 'partial' | 'verify_failed' | 'corrupt' | 'unavailable'

export interface LibraryFile {
  id: string
  relativePath: string
  name: string
  category: LibraryCategory
  previewKind: LibraryPreviewKind
  role: LibraryFileRole
  format: string
  sizeBytes: number
  actualSha256: string | null
  sourceSha256: string | null
  present: boolean
  sizeMatches: boolean
  localPath: string | null
  createdAt: string | null
  modifiedAt: string | null
}

export interface LibraryRecord {
  id: string
  label: string
  secondaryLabel: string
  category: LibraryCategory
  derived: boolean
  files: LibraryFile[]
}

export interface LibraryActivity {
  id: string
  timestamp: string | null
  kind: string
  message: string
  detail?: string
}

export interface LibraryApproval {
  present: boolean
  manifestSha256: string | null
  approvalSha256: string | null
  reviewedAt: string | null
  reviewNote: string | null
  approvedFor: Record<string, boolean>
}

export interface LibraryMaterialization {
  id: string
  status: LibraryMaterializationStatus
  health: LibraryHealth
  rawPath: string
  lockfilePath: string
  lockfileModifiedAt: string | null
  fileCount: number
  totalBytes: number
  migratedAt: string
}

export interface LineageEndpoint {
  datasetId: string
  version: string
  path: string | null
  sha256: string | null
}

export interface LineageTarget {
  datasetId: string
  version: string
  path: string
  sha256: string | null
  kind: 'dataset-output' | 'derivative-artifact'
  derivativeId: string | null
}

export interface LineageConverter {
  name: string
  version: string
  options: Record<string, unknown> | null
}

export interface LineageEdge {
  edgeId: string
  origin: 'manifest-derivation' | 'registered-derivative'
  source: LineageEndpoint
  target: LineageTarget
  converter: LineageConverter
  createdAt: string | null
}

export interface LibraryLineage {
  upstream: LineageEdge[]
  downstream: LineageEdge[]
}

export interface RegisterDerivativeInput {
  derivativeId: string
  source: {
    datasetId: string
    version: string
    path: string
  }
  converter: {
    name: string
    version: string
    options?: Record<string, unknown> | null
  }
  outputs: Array<{
    path: string
    role?: string | null
    text: string
  }>
}

export interface RegisteredDerivative {
  derivativeId: string
  manifestPath: string
  source: LineageEndpoint & { licenseId: string | null }
  converter: LineageConverter
  outputs: Array<{ path: string; sha256: string; sizeBytes: number; role: string | null }>
  createdAt: string
}

export type QualityStatus = 'pass' | 'warning' | 'fail' | 'skipped'
export type QualityOverallStatus = 'ok' | 'warnings' | 'failed'

export interface QualityCheck {
  id: string
  category: 'integrity' | 'format' | 'metadata' | 'companions' | 'governance'
  name: string
  status: QualityStatus
  message: string
}

export interface QualityFileReport {
  path: string
  format: string
  sizeBytes: number
  status: QualityStatus
  checks: QualityCheck[]
}

export interface QualityReport {
  reportId: string
  sourceId: string
  datasetId: string
  version: string
  generatedAt: string
  status: QualityOverallStatus
  completeness: 'partial' | 'complete' | 'unknown'
  verifyHashes: boolean
  summary: {
    passed: number
    warnings: number
    failed: number
  }
  checks: QualityCheck[]
  files: QualityFileReport[]
}

export interface QualityReportSummary {
  reportId: string
  sourceId: string
  datasetId: string
  version: string
  generatedAt: string
  status: QualityOverallStatus
  completeness: 'partial' | 'complete' | 'unknown'
  verifyHashes: boolean
  passed: number
  warnings: number
  failed: number
}

export interface LibrarySourceFolder {
  id: string
  datasetId: string
  version: string
  title: string
  provider: string
  sourceUrl: string
  sourceDoi: string | null
  licenseId: string
  licenseUrl: string
  licenseAttribution: string | null
  licenseCitation: string | null
  tier: string | null
  modality: string | null
  derived: boolean
  origin: 'legacy-v1'
  sourceRegistryStatus: 'legacy_unregistered'
  approval: LibraryApproval
  materialization: LibraryMaterialization
  records: LibraryRecord[]
  activity: LibraryActivity[]
  lineage: LibraryLineage
  quality?: QualityReportSummary | null
}

export interface LibraryCatalog {
  generatedAt: string
  workspaceRoot: string
  dataRoot: string
  registryPath: string
  sources: LibrarySourceFolder[]
  warnings: string[]
}

export interface LibraryReadTextInput {
  sourceId: string
  relativePath: string
}

export interface LibraryTextPreview {
  sourceId: string
  relativePath: string
  name: string
  sizeBytes: number
  truncated: boolean
  content: string
}

export interface OpenSpecArchiveResult {
  ok: true
  change: string
  archivedPath: string | null
}

export interface OpenSpecAcceptanceDocument {
  path: string
  name: string
  kind: OpenSpecDocumentKind
  title: string
  hash: string
  accepted: boolean
  acceptedAt: string | null
}

export interface OpenSpecAcceptanceTask {
  line: number
  checked: boolean
  text: string
  locations?: OpenSpecAcceptanceLocation[]
}

export interface OpenSpecAcceptanceRecord {
  kind: 'item' | 'document'
  change: string
  path: string
  label: string
  accepted: boolean
  /** Timestamp of the acceptance action. */
  at: string
  index?: number
  taskKey?: string
  /** Acceptance note (註記) captured with this record. */
  note?: string
}

export interface OpenSpecAcceptanceChange {
  name: string
  workspacePath: string
  title: string
  summary: string
  documents: OpenSpecAcceptanceDocument[]
  acceptedCount: number
  totalDocuments: number
  allDocumentsAccepted: boolean
  acceptedItems: number
  totalItems: number
  allItemsAccepted: boolean
  /** Non-null when the change has a [使用者驗收] task but no usable acceptance item sidecar. */
  acceptanceSetupError: string | null
  acceptanceTask: OpenSpecAcceptanceTask | null
  /** Acceptance records for this change, newest first. */
  history: OpenSpecAcceptanceRecord[]
  manualAcceptancePassed: boolean
  completedTasks: number
  totalTasks: number
  validateValid: boolean | null
  validationMessage: string
  archiveReady: boolean
  archiveBlocked: boolean
  archiveBlockers: string[]
}

export interface OpenSpecAcceptanceOverview {
  workspaceRoot: string | null
  workspaceFound: boolean
  changes: OpenSpecAcceptanceChange[]
  generatedAt: string
  cliAvailable: boolean
  cliMessage: string | null
}

export interface OpenSpecSetDocumentAcceptanceInput {
  change: string
  path: string
  accepted: boolean
  baseHash: string
}

export interface OpenSpecSetDocumentAcceptanceResult {
  overview: OpenSpecAcceptanceOverview
  change: string
  path: string
  accepted: boolean
  manualAcceptancePassed: boolean
  archiveReady: boolean
}

export interface OpenSpecSetAcceptanceItemInput {
  change: string
  index: number
  path: string
  accepted: boolean
}

export interface OpenSpecSetAcceptanceItemResult {
  overview: OpenSpecAcceptanceOverview
  change: string
  index: number
  path: string
  accepted: boolean
  acceptedItems: number
  totalItems: number
  allItemsAccepted: boolean
  manualAcceptancePassed: boolean
  archiveReady: boolean
}

export interface OpenSpecAcceptAllAcceptanceItemsInput {
  change: string
}

export interface OpenSpecAcceptAllAcceptanceItemsResult {
  overview: OpenSpecAcceptanceOverview
  change: string
  /** Indices of items newly accepted by this call. */
  acceptedIndices: number[]
  acceptedItems: number
  totalItems: number
  allItemsAccepted: boolean
  manualAcceptancePassed: boolean
  archiveReady: boolean
}

export interface OpenSpecSetAcceptanceItemNoteInput {
  change: string
  index: number
  path: string
  note: string
}

export interface OpenSpecSetAcceptanceItemNoteResult {
  overview: OpenSpecAcceptanceOverview
  change: string
  index: number
  path: string
  note: string
}

export interface OpenSpecAcceptanceRecordItem extends OpenSpecAcceptanceLocation {
  content?: OpenSpecAcceptanceItemContent
}

export interface OpenSpecAcceptanceRecordSummary {
  change: string
  workspacePath: string
  title: string
  summary: string
  archivedPath: string | null
  archivedAt: string | null
  updatedAt: string
  acceptedItems: number
  totalItems: number
  allItemsAccepted: boolean
  acceptedCount: number
  totalDocuments: number
  allDocumentsAccepted: boolean
  manualAcceptancePassed: boolean
  completedTasks: number
  totalTasks: number
  recordCount: number
}

export interface OpenSpecAcceptanceRecordDetail {
  change: string
  workspacePath: string
  title: string
  summary: string
  archivedPath: string | null
  archivedAt: string | null
  updatedAt: string
  acceptanceTask: { line: number; checked: boolean; text: string } | null
  items: OpenSpecAcceptanceRecordItem[]
  documents: OpenSpecAcceptanceDocument[]
  acceptedItems: number
  totalItems: number
  allItemsAccepted: boolean
  acceptedCount: number
  totalDocuments: number
  allDocumentsAccepted: boolean
  manualAcceptancePassed: boolean
  completedTasks: number
  totalTasks: number
  validateValid: boolean | null
  validationMessage: string
  archiveReady: boolean
  archiveBlocked: boolean
  archiveBlockers: string[]
  history: OpenSpecAcceptanceRecord[]
}

export interface OpenSpecAcceptanceRecordsOverview {
  workspaceRoot: string | null
  workspaceFound: boolean
  records: OpenSpecAcceptanceRecordSummary[]
  generatedAt: string
}

export interface OpenSpecReadAcceptanceRecordInput {
  change: string
}

export type OpenSpecReviewKind = 'report' | 'spec'
export type OpenSpecReviewRisk = 'none' | 'info' | 'warning' | 'high'
export type OpenSpecReviewDecision = 'approved' | 'changes_requested' | 'deferred'
export type OpenSpecReviewStatus = 'pending' | OpenSpecReviewDecision | 'invalid'

export interface OpenSpecReviewHistoryEntry {
  decision: OpenSpecReviewDecision
  note: string
  decidedAt: string
  contentHash: string
}

export interface OpenSpecReviewItem {
  id: string
  kind: OpenSpecReviewKind
  title: string
  summary: string
  risk: OpenSpecReviewRisk
  requiresDecision: boolean
  status: OpenSpecReviewStatus
  /** Workspace-relative POSIX path to the report document. */
  reportPath: string
  reportName: string
  contentHash: string | null
  /** Workspace-relative POSIX path to the review sidecar. */
  sidecarPath: string
  branch: string | null
  commit: string | null
  worktree: string | null
  decisionNote: string | null
  decidedAt: string | null
  history: OpenSpecReviewHistoryEntry[]
  error?: string
}

export interface OpenSpecReviewCounts {
  pendingReview: number
  pendingAcceptance: number
  totalPending: number
}

export interface OpenSpecReviewOverview {
  workspaceRoot: string | null
  workspaceFound: boolean
  items: OpenSpecReviewItem[]
  counts: OpenSpecReviewCounts
  generatedAt: string
}

export interface OpenSpecReviewReportRequest {
  id: string
}

export interface OpenSpecReviewReport {
  id: string
  path: string
  title: string
  content: string
  hash: string
}

export interface OpenSpecSetReviewDecisionInput {
  id: string
  contentHash: string
  decision: OpenSpecReviewDecision
  note: string
}

export interface OpenSpecSetReviewDecisionResult {
  overview: OpenSpecReviewOverview
}

// ---------------------------------------------------------------------------
// Dataset governance (backend gate client)
// ---------------------------------------------------------------------------

export type DatasetAction = 'download' | 'training' | 'demo' | 'redistribution' | 'remote_transfer'

export interface DatasetUsageRecord {
  timestamp: string | null
  event: string | null
  action: string | null
  allowed: boolean | null
  reason_codes: string[]
  manifest_sha256: string | null
}

export interface DatasetSummary {
  dataset_id: string
  version: string
  title: string
  modality: string | null
  tier: string | null
  license_id: string | null
  license_url: string | null
  license_snapshot_path: string | null
  license_snapshot_sha256: string | null
  license_verified: boolean
  source_name: string | null
  source_url: string | null
  source_doi: string | null
  citation: string | null
  attribution: string | null
  non_clinical_notice: string
  usage_records: DatasetUsageRecord[]
  approval_present: boolean
  approved_for: Record<DatasetAction, boolean>
  commercial_use: string
  redistribution: string
  obligations: string[]
  license_ids: string[]
  manifest_sha256: string | null
  manifest_hash_matches: boolean
  snapshot_hash_matches: boolean
  entries_count: number
  materialized: boolean
  issues: string[]
  privacy_notice: string
  privacy_reviews_count: number
}

export interface DatasetVerifyInput {
  datasetId: string
  version: string
  action: DatasetAction
  commercial?: boolean
  ci?: boolean
  destination?: string
}

export interface DatasetGateDecision {
  dataset_id: string
  version: string
  action: string
  allowed: boolean
  reason_codes: string[]
  reasons: string[]
  obligations: string[]
  manifest_sha256: string | null
  approval_sha256: string | null
  license_id: string | null
  tier: string | null
  context: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// DevTools / menu
// ---------------------------------------------------------------------------

export interface DevToolsState {
  open: boolean
}

export type MenuActionType =
  | 'open-dicom-files'
  | 'open-dicom-folder'
  | 'open-eeg-file'
  | 'toggle-side-pane'
  | 'navigate'
  | 'show-about'

export interface MenuAction {
  type: MenuActionType
  payload?: string
}

// ---------------------------------------------------------------------------
// DICOM
// ---------------------------------------------------------------------------

export interface DicomTag {
  tag: string
  vr: string
  name: string
  value: string
  level: number
}

export interface DicomWindowPreset {
  center: number
  width: number
  label?: string
}

export interface DicomWaveformCodedSource {
  codeValue: string
  codingScheme: string
  codeMeaning: string
}

export interface DicomWaveformChannel {
  index: number
  label: string
  codedSource?: DicomWaveformCodedSource
  unit: string
  sensitivity: number
  correctionFactor: number
  baseline: number
  bitsStored: number
}

export interface DicomWaveformAnnotation {
  onsetSec: number
  durationSec: number
  text?: string
  code?: string
  channelIndexes?: number[]
}

export interface DicomWaveformSummary {
  multiplexGroups: number
  channels: DicomWaveformChannel[]
  samplingFrequency: number
  sampleCount: number
  durationSec: number
  bitsAllocated: number
  bitsStored: number
  sampleInterpretation: string
  annotations: DicomWaveformAnnotation[]
}

export interface DicomWaveformEnvelopeRequest {
  instanceId: string
  channels?: number[]
  t0: number
  t1: number
  widthPx: number
}

export interface DicomWaveformEnvelopePoint {
  x: number
  min: number
  max: number
}

export interface DicomWaveformChannelEnvelope {
  channelIndex: number
  label: string
  unit: string
  points: DicomWaveformEnvelopePoint[]
}

export interface DicomWaveformEnvelopeResult {
  instanceId: string
  t0: number
  t1: number
  widthPx: number
  samplingFrequency: number
  durationSec: number
  channels: DicomWaveformChannelEnvelope[]
}

export interface DicomInstanceMeta {
  instanceId: string
  source: 'local' | 'pacs'
  sourcePath?: string
  contentSha256?: string
  sopInstanceUid: string
  sopClassUid: string
  studyInstanceUid: string
  seriesInstanceUid: string
  modality: string
  patientName: string
  patientId: string
  studyDate: string
  studyDescription: string
  seriesNumber: string
  seriesDescription: string
  instanceNumber: number | null
  rows: number
  columns: number
  transferSyntaxUid: string
  bitsAllocated: number
  numberOfFrames: number
  windowPresets: DicomWindowPreset[]
  rescaleSlope: number
  rescaleIntercept: number
  hasPixelData: boolean
  hasWaveformData: boolean
  waveform?: DicomWaveformSummary
  isColor: boolean
  tags: DicomTag[]
}

export interface DicomImportError {
  path: string
  message: string
}

export interface DicomImportResult {
  imported: DicomInstanceMeta[]
  errors: DicomImportError[]
  scanned: number
}

export interface DicomRenderRequest {
  instanceId: string
  frame?: number
  windowCenter?: number
  windowWidth?: number
}

export interface DicomRenderResult {
  instanceId: string
  width: number
  height: number
  pixels: Uint8Array
  windowCenter: number | null
  windowWidth: number | null
  frame: number
  frames: number
  isColor: boolean
  defaultCenter: number | null
  defaultWidth: number | null
}

// ---------------------------------------------------------------------------
// PACS
// ---------------------------------------------------------------------------

export type PacsProtocol = 'dicomweb' | 'dimse'
export type PacsAuthType = 'none' | 'basic' | 'bearer'

export interface PacsProfileInput {
  id?: string
  name: string
  protocol: PacsProtocol
  baseUrl?: string
  authType?: PacsAuthType
  username?: string
  /** Plain secret on save only. Never returned by the main process. */
  secret?: string
  verifyTls?: boolean
  host?: string
  port?: number
  calledAeTitle?: string
  callingAeTitle?: string
}

/** Profile DTO exposed to the renderer. Contains no secret material. */
export interface PacsProfile {
  id: string
  name: string
  protocol: PacsProtocol
  baseUrl?: string
  authType?: PacsAuthType
  username?: string
  verifyTls?: boolean
  hasSecret: boolean
  secretWeakStorage?: boolean
  host?: string
  port?: number
  calledAeTitle?: string
  callingAeTitle?: string
}

export interface PacsProfilesState {
  profiles: PacsProfile[]
  activeProfileId: string | null
}

export type PacsConnectionState = 'untested' | 'testing' | 'success' | 'error'

export interface PacsConnectionStatus {
  profileId: string
  state: PacsConnectionState
  message?: string
  latencyMs?: number
  testedAt?: string
}

export interface PacsQuery {
  patientName?: string
  patientId?: string
  studyDateFrom?: string
  studyDateTo?: string
  modality?: string
  accessionNumber?: string
  studyDescription?: string
}

export interface PacsStudy {
  studyInstanceUid: string
  patientName: string
  patientId: string
  studyDate: string
  studyDescription: string
  modalities: string
  accessionNumber: string
  numberOfSeries: number | null
  numberOfInstances: number | null
}

export interface PacsSeries {
  studyInstanceUid: string
  seriesInstanceUid: string
  modality: string
  seriesDescription: string
  seriesNumber: string
  numberOfInstances: number | null
}

export interface PacsInstance {
  studyInstanceUid: string
  seriesInstanceUid: string
  sopInstanceUid: string
  sopClassUid: string
  instanceNumber: number | null
  rows: number | null
  columns: number | null
  transferSyntaxUid: string
}

export interface PacsInstanceRef {
  studyInstanceUid: string
  seriesInstanceUid: string
  sopInstanceUid: string
}

export interface PacsTransferProgress {
  transferId: string
  profileId: string
  level: 'study' | 'series'
  completed: number
  remaining: number
  failures: number
  warnings: number
  done: boolean
  message?: string
}

export interface PacsRetrieveResult {
  transferId: string
  instances: DicomInstanceMeta[]
  failures: number
  warnings: number
  message?: string
}

// ---------------------------------------------------------------------------
// EEG
// ---------------------------------------------------------------------------

export type EngineState = 'not-started' | 'starting' | 'ready' | 'restarting' | 'unavailable'

export interface EngineStatus {
  state: EngineState
  message?: string
  pythonPath?: string
  resolvedFrom?: 'setting' | 'env' | 'bundled' | '.venv' | 'path'
  candidate?: string
  mneVersion?: string
  pythonVersion?: string
}

export interface EegChannel {
  name: string
  type: string
  unit: string
}

export interface EegAnnotation {
  onset: number
  duration: number
  description: string
}

export interface EegMetadata {
  fileId: string
  path: string
  name: string
  format: string
  sfreq: number
  nChannels: number
  durationSec: number
  startTime: string | null
  highpass: number | null
  lowpass: number | null
  channels: EegChannel[]
  annotations: EegAnnotation[]
  nAnnotations: number
  /** Optional SHA-256 supplied by analysis source info. */
  sha256?: string
  /** Sidecar fingerprint for the loaded source file (Phase 1A 2.5). */
  dataFingerprint?: EegFileFingerprint
  /** Sidecar load generation used to guard fingerprint updates. */
  loadGeneration?: number
}

export interface EegSignalRequest {
  fileId: string
  channels: string[]
  t0: number
  t1: number
  widthPx: number
}

export interface EegSignalChannelData {
  channel: string
  /** Flat [min0, max0, min1, max1, ...] array with 2 values per pixel column (µV). */
  minMax: number[]
}

export interface EegSignalResult {
  fileId: string
  t0: number
  t1: number
  columns: number
  sfreq: number
  channels: EegSignalChannelData[]
}

export interface EegPsdResult {
  fileId: string
  channel: string
  freqs: number[]
  psdDb: number[]
  peakFrequency: number
}

// ---------------------------------------------------------------------------
// EEG pattern search contracts (Phase 1A 2.6, backend-only shared contract)
// ---------------------------------------------------------------------------

export type EegFileFingerprintSource = 'sha256' | 'stat-fallback'

export interface EegFileFingerprint {
  sha256: string | null
  sizeBytes: number
  mtimeMs: number
  source: EegFileFingerprintSource
}

export interface EegFileFingerprintResult {
  fileId: string
  path: string
  dataFingerprint: EegFileFingerprint
  loadGeneration: number
  pendingHash: boolean
}

export type EegPatternProfileId = 'high_specificity' | 'balanced' | 'high_sensitivity'

export type EegPatternEngine = 'heuristic' | 'pytorch'

export interface EegPatternModelMetadata {
  engine: EegPatternEngine
  engineVersion: string
  modelId: string | null
  modelVersion: string | null
  weightsVersion: string | null
  weightSource: string | null
  featureSchemaVersion: string | null
  torchVersion?: string | null
  device?: string | null
  fallbackToHeuristic?: boolean
  fallbackReason?: string | null
}

export type EegPatternKind =
  | 'spike_sharp'
  | 'focal_delta'
  | 'generalized_slow'
  | 'low_voltage_flat'
  | 'spike_wave_3hz'
  | 'burst_suppression'

export type EegPatternMaturity = 'priority' | 'experimental'

export type EegPatternStatus =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'cancelled'
  | 'failed'

export interface EegPatternSearchRequest {
  searchId: string
  fileId: string
  kinds?: EegPatternKind[]
  topN?: number
  profile?: EegPatternProfileId
  sensitivity?: number
  engine?: EegPatternEngine
}

export interface EegPatternCancelRequest {
  searchId: string
}

export interface EegPatternCancelResult {
  searchId: string
  accepted: boolean
  alreadyRequested?: boolean
  reason?: string
}

export type EegPatternChannelStatus = 'good' | 'warning' | 'bad'

export interface EegPatternChannelFeatures {
  channel: string
  type: string
  unit: string
  scale: number | null
  gainVerified: boolean | null
  rawUnitCode: number | null
  calibration: number | null
  range: number | null
  samples: number
  sfreq: number
  meanUv: number
  stdUv: number
  rmsUv: number
  minUv: number
  maxUv: number
  peakToPeakUv: number
  absMaxUv: number
  maxSlopeUvPerSample: number
  zeroFraction: number
  extremeFraction: number
  lowFrequencyRatio: number
  highFrequencyRatio: number
  lineNoiseRatio: number
  lineNoiseFrequencyHz: number | null
  [key: string]: unknown
}

export interface EegPatternChannelQuality {
  channel: string
  status: EegPatternChannelStatus
  reasons: string[]
  features?: EegPatternChannelFeatures
}

export interface EegPatternQualitySettings {
  sfreq: number
  highpassHz: number | null
  lowpassHz: number | null
  notchHz: number[] | null
  reference: string
  unit: string
}

export interface EegPatternArtifactEvidence {
  tag: string
  channels: string[]
  evidence: Record<string, unknown>
  note: string
}

export interface EegPatternQualityReport {
  channels: EegPatternChannelQuality[]
  warnings: string[]
  settings?: EegPatternQualitySettings
  artifactEvidence?: EegPatternArtifactEvidence[]
}

export interface EegPatternCandidate {
  id: string
  kind: EegPatternKind
  maturity: EegPatternMaturity
  onsetSec: number
  durationSec: number
  channels: string[]
  peakChannel: string
  peakTimeSec: number
  peakAmplitudeUv: number
  score: number
  features: Record<string, unknown>
  qualityWarnings: string[]
  artifactEvidence: string[]
}

export interface EegPatternGroup {
  kind: EegPatternKind
  maturity: EegPatternMaturity
  totalCount: number
  returnedCount: number
  truncated: boolean
  candidates: EegPatternCandidate[]
}

export interface EegPatternSnapshotInfo {
  dtype: string
  channels: number | null
  samples: number | null
  bytes: number
  maxBytes: number | null
  blockChannels: number | null
  blockChannelsRequested: number | null
  estimatedTransientBytes: number | null
  transientBudgetBytes: number | null
  segmented?: boolean
  fullSamples?: number
  fullBytes?: number
  segmentSamples?: number
  overlapSamples?: number
  overlapSeconds?: number
  segmentCount?: number
  processedSegments?: number
}

export interface EegPatternMemoryEstimate {
  snapshotBytes: number
  transientBudgetBytes: number
  estimatedTransientBytes: number
  loadedCacheEstimateBytes: number
  workerBaseEstimateBytes: number
  parentBaseEstimateBytes: number
  safetyMarginBytes: number
  estimatedRequiredBytes: number
}

export interface EegPatternMemoryAdmission {
  checked: boolean
  availableBytes: number | null
  estimatedRequiredBytes: number
  reason?: string
}

export interface EegPatternMemoryInfo {
  maxRssBytes: number
  workerMaxRssBytes: number
  parentMaxRssBytes?: number
  admission?: EegPatternMemoryAdmission
  estimate?: EegPatternMemoryEstimate
}

export interface EegPatternTiming {
  total: number
  snapshotAcquire: number
  workload: number
}

export interface EegPatternCancelInfo {
  requested: boolean
  observedStage: string | null
  stopMs: number | null
}

export interface EegPatternSearchResult {
  spike?: boolean
  protocol?: number
  searchId: string
  fileId: string
  dataFingerprint: EegFileFingerprint | null
  loadGeneration: number | null
  mode: string
  status: EegPatternStatus
  cacheHit: boolean
  cachedSearchId?: string
  engine?: EegPatternEngine
  modelMetadata?: EegPatternModelMetadata
  algorithmVersion: string
  detectorVersions: Record<string, string>
  parametersHash: string
  parameters: Record<string, unknown>
  searchedAt: string
  quality: EegPatternQualityReport
  results: EegPatternGroup[]
  timingMs: EegPatternTiming
  snapshot: EegPatternSnapshotInfo
  memory: EegPatternMemoryInfo
  environment?: { platform: string; python: string }
  cancel?: EegPatternCancelInfo
}

export type EegPatternArtifactAction = 'annotations' | 'export'

export interface EegPatternArtifactRequest {
  action: EegPatternArtifactAction
  fileId: string
  sourcePath?: string
  result: EegPatternSearchResult
}

export interface EegPatternArtifactResult {
  action: EegPatternArtifactAction
  path: string
  sha256: string
  entryCount: number
  annotationCount: number
  candidateCount: number
}

export interface EegPatternFingerprintUpgradedEvent {
  event: 'fingerprint_upgraded'
  fileId: string
  path: string
  dataFingerprint: EegFileFingerprint
  loadGeneration: number
  rekeyedCacheEntries: number
}

export interface EegPatternFingerprintHashFailedEvent {
  event: 'fingerprint_hash_failed'
  fileId: string
  path: string
  dataFingerprint: EegFileFingerprint
}

export interface EegPatternFileChangedEvent {
  event: 'file_changed'
  fileId: string
  path: string
  reason: string
  message: string
  oldFileId?: string
  newFileId?: string
  dataFingerprint?: EegFileFingerprint
}

export type EegPatternEvent =
  | EegPatternFingerprintUpgradedEvent
  | EegPatternFingerprintHashFailedEvent
  | EegPatternFileChangedEvent

export type EegPatternErrorCode =
  | 'PATTERN_MEMORY_INSUFFICIENT'
  | 'PATTERN_INPUT_TOO_LARGE'
  | 'PATTERN_RESPONSE_TOO_LARGE'
  | 'PATTERN_SEARCH_BUSY'
  | 'PATTERN_FILE_CHANGED'
  | 'PATTERN_WORKER_CRASHED'
  | 'SNAPSHOT_FAILED'
  | 'ENGINE_SHUTDOWN'
  | 'TIMEOUT'
  | 'VALIDATION_ERROR'

// ---------------------------------------------------------------------------
// Local EEG streaming foundation
// ---------------------------------------------------------------------------

export type EegStreamSessionState =
  | 'CREATED'
  | 'READY'
  | 'RUNNING'
  | 'PAUSED'
  | 'STOPPED'
  | 'FAILED'

export type EegStreamConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'stopped'
  | 'stale'
  | 'unavailable'
  | 'failed'

export interface EegStreamStatus {
  sessionId: string | null
  streamId: string | null
  connectionState: EegStreamConnectionState
  sessionState: EegStreamSessionState
  reason: string | null
  speed: number
  lastSequence: number | null
  nextSequence: number
  receivedChunks: number
  receivedSamples: number
  totalChunks: number
  totalSamples: number
  missingTailChunks: number
  incomplete: boolean
  droppedChunks: number
  droppedSamples: number
  proxyDroppedChunks: number
  proxyDroppedSamples: number
  missedChunks: number
  duplicateChunks: number
  lastLatencyMs: number
  userPauseIntent: boolean
  reconnectAttempt: number
  pausePending: boolean
  message: string | null
}

export interface EegStreamChunkEvent {
  type: 'chunk'
  session_id: string
  stream_id: string
  request_id: string
  dataset_id: string
  dataset_version: string
  sequence: number
  first_sample_index: number
  signal_timestamp: string
  received_timestamp: string
  sampling_rate: number
  sample_period_ns: number
  channels: string[]
  sample_count: number
  unit: string
  source_node_id: string
  quality_flags: string[]
  processing_version: string
  samples: number[][]
}

export interface DspCreateRequest {
  contract: Record<string, unknown>
  normalizationStats?: Record<string, unknown>
  eaMatrix?: number[][]
}

export interface DspSessionResult {
  dspSessionId: string
}

export interface DspBinaryPacket {
  timestamp: number
  ready: boolean
  numChannels: number
  nSamples: number
  numClasses: number
  probs: number[]
  wave: number[][]
}

export interface DspPacketResult extends DspBinaryPacket {
  headerReady: boolean
  totalSamples: number
  resetForGap: boolean
}

export interface DspChunkRequest {
  dspSessionId: string
  samples: number[][]
  timestamp: number
  probs?: number[]
}

export interface DspDeleteResult {
  deleted: boolean
  dspSessionId: string
}

export type EegInferenceLabelSource = 'manual' | 'simulated' | 'none'

export interface EegStreamInferenceCreateInput {
  jobId: string
  labelSource?: EegInferenceLabelSource
  historySize?: number
}

export interface EegStreamInferenceSession {
  inferenceSessionId: string
  dspSessionId?: string
  modelSha256: string
  contractSha256: string
  modelInputShape: number[]
  classNames: string[]
  labelSource: EegInferenceLabelSource
  processingMode?: 'causal_iir' | 'offline_window_emulation'
  preprocessingWarning?: string | null
  windowCount: number
  researchOnly?: boolean
  note?: string
}

export interface EegStreamInferenceChunkRequest {
  inferenceSessionId: string
  samples: number[][]
  timestamp?: number
  samplingRate?: number
  truth?: number | string
}

export interface EegStreamInferencePrediction {
  index: number
  prediction: number
  predictedLabel: string
  probs: number[]
  label: number | null
  labelSimulated: boolean
  correct: boolean
}

export interface EegStreamInferenceChunkResult {
  ready: boolean
  prediction?: number
  predictedLabel?: string
  probs?: number[]
  label?: number | null
  labelSimulated?: boolean
  correct?: boolean
  windowCount: number
  labeledWindowCount: number
  totalSamples: number
  resetForGap: boolean
  resetCount: number
  modelSha256: string
  labelSource: EegInferenceLabelSource
  processingMode?: 'causal_iir' | 'offline_window_emulation'
  preprocessingWarning?: string | null
  classNames: string[]
  recentPredictions: EegStreamInferencePrediction[]
  slidingBalancedAccuracy: number | null
  slidingAccuracy: number | null
  perClassRecall: Record<string, number | null>
  insufficientMetrics: boolean
}

export interface EegStreamInferenceDeleteResult {
  deleted: boolean
  inferenceSessionId: string
}

// ---------------------------------------------------------------------------
// Remote GPU backend (x570)
// ---------------------------------------------------------------------------

export interface BackendInfo {
  service: string
  version: string
  pythonVersion: string
  mneVersion: string
  torchVersion: string
  cudaAvailable: boolean
  deviceName: string
}

export interface BackendConnectionStatus {
  state: 'success' | 'error'
  message?: string
  latencyMs?: number
  info?: BackendInfo
}

export interface DeploymentParquetRecordRequest {
  channelCount: number
  samplingRateHz: number
  timestamps: number[]
  raw: number[][]
  filtered: number[][]
  marker?: number[]
  compression?: string
}

export interface DeploymentParquetRecordResult {
  recordingId: string
  sha256: string
  samples: number
  rows: number
  rowGroups: number
  droppedSamples: number
  compression: string
}

export interface BackendBandPowers {
  delta: number
  theta: number
  alpha: number
  beta: number
  gamma: number
}

export interface BackendEegChannelResult {
  name: string
  type: string
  unit: string
  dominantFrequencyHz: number
  bands: BackendBandPowers
  relativeBands: BackendBandPowers
}

export interface BackendEegAnalysisFile {
  name: string
  format: string
  sfreq: number
  nChannels: number
  analyzedChannels: number
  durationSec: number
  analyzedSeconds: number
}

export interface BackendEegAnalysisEngine {
  name: string
  version: string
  device: string
  torchVersion: string
  cudaAvailable: boolean
  deviceName: string
  mneVersion: string
  pythonVersion: string
}

export interface BackendEegAnalysisResult {
  file: BackendEegAnalysisFile
  engine: BackendEegAnalysisEngine
  channels: BackendEegChannelResult[]
  elapsedMs: number
  analyzedAt: string
}

// ---------------------------------------------------------------------------
// PyTorch model development workbench
// ---------------------------------------------------------------------------

export type PyTorchRecordStatus = 'draft' | 'training' | 'completed' | 'evaluated' | 'failed'

export interface PyTorchMetric {
  name: string
  label?: string
  value: number | string
  split?: string
  higherIsBetter?: boolean
}

export interface PyTorchRecordArtifact {
  name: string
  path?: string
  sha256?: string
  sizeBytes?: number
}

export interface PyTorchModelRecord {
  id: string
  title: string
  version: string
  status: PyTorchRecordStatus
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  dataset: string | null
  seed: number | null
  notes: string | null
  tags: string[]
  metrics: PyTorchMetric[]
  environment: Record<string, string | number | boolean | null>
  artifacts: PyTorchRecordArtifact[]
}

export interface PyTorchModelIO {
  name: string
  shape: string
  dtype?: string
  description?: string
}

export interface PyTorchModelSummary {
  id: string
  name: string
  version: string
  framework: string
  task: string | null
  summary: string
  description: string | null
  entryClass: string | null
  /** Workspace-relative or model-relative display path of the source file. */
  sourcePath: string
  sourceName: string
  language: string
  tags: string[]
  parameterCount: number | null
  inputs: PyTorchModelIO[]
  outputs: PyTorchModelIO[]
  architecture: Record<string, string | number | boolean | null>
  metrics: PyTorchMetric[]
  records: PyTorchModelRecord[]
  latestRecordId: string | null
  updatedAt: string | null
  warnings: string[]
}

export interface PyTorchModelOverview {
  modelsRoot: string
  models: PyTorchModelSummary[]
  generatedAt: string
  warnings: string[]
}

export interface PyTorchModelSource {
  modelId: string
  path: string
  name: string
  language: string
  content: string
  lineCount: number
  sizeBytes: number
  sha256: string
  truncated: boolean
}

export interface ImportedCodeTheme {
  path: string
  name: string
  type: 'dark' | 'light'
  raw: Record<string, unknown>
}

export type PyTorchWorkbenchMode = 'view' | 'edit' | 'training' | 'acceptance'

export interface PyTorchDocLink {
  name: string
  url: string
}

export interface PyTorchCodeBlock {
  id: string
  parentId: string | null
  kind: 'module' | 'import' | 'class' | 'method' | 'function' | 'control' | 'statement' | 'expression'
  name: string
  title: string
  lineStart: number
  lineEnd: number
  depth: number
  category: 'model' | 'forward' | 'feature' | 'classifier' | 'builder' | 'data' | 'utility' | 'other'
  summary: string
  purpose: string
  design: string
  apis: string[]
  docs?: PyTorchDocLink[]
  watches: string[]
  snippet: string
}

export interface PyTorchApiUsage {
  name: string
  count: number
  note: string
}

export interface PyTorchSourceAnalysis {
  schemaVersion: 1
  analyzerVersion: string
  sourceSha256: string
  modelId: string | null
  path: string | null
  language: string
  lineCount: number
  blockCount: number
  blocks: PyTorchCodeBlock[]
  /** Deepest explanatory block for each 1-based line (index 0 is unused). */
  lineToBlockId: Array<string | null>
  apiUsage: PyTorchApiUsage[]
  warnings: string[]
  generatedAt: string
  cacheHit: boolean
}

export interface PyTorchSaveSourceInput {
  modelId: string
  content: string
  expectedSha256: string
}

export interface PyTorchSaveSourceResult {
  source: PyTorchModelSource
  savedAt: string
}

export type PyTorchLrScheduler = 'none' | 'step' | 'cosine' | 'plateau'
export type PyTorchClassWeightMode = 'none' | 'balanced'

export interface PyTorchWorkbenchConfig {
  datasetId: string
  version: string
  epochs: number
  batchSize: number
  learningRate: number
  seed: number
  maxFilesPerSubject: number
  maxEpochsPerRecording: number
  f1: number
  d: number
  f2: number
  kernelLength: number
  dropout: number
  lrScheduler?: PyTorchLrScheduler
  lrSchedulerStepSize?: number
  lrSchedulerGamma?: number
  earlyStoppingPatience?: number
  earlyStoppingMinDelta?: number
  classWeight?: PyTorchClassWeightMode
  amp?: boolean
  gradientAccumulationSteps?: number
  gradientClipNorm?: number
  torchCompile?: boolean
}

export interface PyTorchEffectiveTrainingOptions {
  lrScheduler?: string
  lrSchedulerStepSize?: number
  lrSchedulerGamma?: number
  lrSchedulerReason?: string | null
  earlyStoppingPatience?: number
  earlyStoppingMinDelta?: number
  stoppedEarlyEpoch?: number | null
  classWeight?: string
  classWeights?: number[] | null
  ampRequested?: boolean
  ampEffective?: boolean
  ampReason?: string | null
  gradientAccumulationSteps?: number
  gradientClipNorm?: number
  torchCompileRequested?: boolean
  torchCompileEffective?: boolean
  torchCompileReason?: string | null
  resumedFromEpoch?: number | null
  epochsCompleted?: number
  device?: string
  [key: string]: unknown
}

export interface PyTorchExportReport {
  ok?: boolean
  status?: string
  jobId?: string
  modelId?: string
  modelName?: string
  version?: string
  format: 'onnx' | 'torchscript' | string
  filename: string
  relativePath?: string
  sha256: string
  sizeBytes: number
  inputShape: number[]
  outputShape: number[]
  maxAbsDiff: number
  parityPassed: boolean
  atol: number
  opsetVersion?: number
  torchScriptMethod?: string
  contractStatus?: string | null
  contractSha256?: string | null
  checkpointSha256?: string | null
  artifactId?: string
  artifactRecordSha256?: string
  artifactRegistryError?: string
  durationMs?: number
  researchNote?: string
  exportedAt?: string
  [key: string]: unknown
}

export interface PyTorchLatencySummary {
  available: boolean
  device?: string
  batchSize?: number
  warmup?: number
  iterations?: number
  count?: number
  meanMs?: number | null
  p50Ms?: number | null
  p95Ms?: number | null
  minMs?: number | null
  maxMs?: number | null
  reason?: string
}

export interface PyTorchBenchmarkReport {
  jobId?: string
  modelId?: string
  modelName?: string
  version?: string
  size: {
    parameterCount: number
    parameterBytes: number
    checkpointBytes: number | null
    sourceBytes: number | null
    inputShape: number[]
  }
  latency: {
    cpu: PyTorchLatencySummary
    gpu: PyTorchLatencySummary
  }
  memory: {
    processPeakRssBytes: number | null
    cudaPeakAllocatedBytes: number | null
    cudaAvailable: boolean
  }
  environment?: Record<string, string | number | boolean | null>
  researchNote?: string
  measuredAt?: string
  [key: string]: unknown
}

export interface PyTorchAdaptInput {
  method: 'adabn' | 'finetune'
  steps?: number
  learningRate?: number
  momentum?: number
  freezePrefixes?: string[]
  datasetId?: string
  version?: string
  calibrationSubjects?: string[]
  maxFilesPerSubject?: number
  maxEpochsPerRecording?: number
}

export interface PyTorchAdaptReport {
  adaptationId: string
  jobId: string
  method: 'adabn' | 'finetune' | string
  calibrationSubjects: string[]
  calibrationSplit?: string
  epochCount: number
  fileCount: number
  steps: number
  momentum: number
  learningRate: number
  freezePrefixes: string[]
  before: {
    balancedAccuracy: number
    accuracy: number
    macroF1: number
    ece?: number | null
    brierScore?: number | null
  }
  after: {
    balancedAccuracy: number
    accuracy: number
    macroF1: number
    ece?: number | null
    brierScore?: number | null
  }
  deltaBalancedAccuracy: number
  losses?: number[] | null
  sourceModelUnchanged: boolean
  adaptedCheckpointSha256: string
  outputDirName: string
  researchNote?: string
  createdAt?: string
  [key: string]: unknown
}

export interface PyTorchLocalLlmConfig {
  enabled: boolean
  endpoint: string | null
  model: string | null
  configured: boolean
  envOverride?: boolean
  guidance: string
}

export interface PyTorchLocalLlmConfigInput {
  enabled?: boolean
  endpoint?: string | null
  model?: string | null
}

export interface PyTorchLocalLlmGuide {
  schemaVersion: 1
  aiGenerated: true
  cached: boolean
  model: string
  blockId: string
  blockTitle: string
  sourceSha256: string
  guide: string
  generatedAt: string
  disclaimer: string
}

export interface PyTorchArtifactRecord {
  artifact_id: string
  artifact_type: string
  format: string
  sha256: string
  sizeBytes: number
  jobId?: string | null
  modelId?: string | null
  version?: string | null
  contractSha256?: string | null
  checkpointSha256?: string | null
  registeredBy: string
  note?: string | null
  classification: Record<string, unknown>
  created_at: string
  record_sha256: string
  [key: string]: unknown
}

export interface PyTorchServiceDeploymentStatus {
  role: string
  availableRoles: string[]
  roles: { training: boolean; evaluation: boolean }
  trainingTokenConfigured: boolean
  evaluationTokenConfigured: boolean
  globalTokenConfigured: boolean
  artifactCount?: number
  workerRuntime?: string
  [key: string]: unknown
}

export interface PyTorchTrainingSubmitInput {
  modelId: string
  version: string
  source: string
  entryClass?: string | null
  notes?: string
  config: PyTorchWorkbenchConfig
}

export type PyTorchTrainingJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export interface PyTorchTrainingJob {
  id: string
  modelId: string
  modelName: string
  version: string
  status: PyTorchTrainingJobStatus
  sourceSha256: string
  entryClass: string | null
  config: PyTorchWorkbenchConfig
  notes: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  metrics: PyTorchMetric[]
  error: string | null
  checkpointSha256: string | null
  split: {
    trainSubjects: string[]
    validationSubjects: string[]
    testSubjects: string[]
  } | null
  environment: Record<string, string | number | boolean | null>
  contractStatus?: string | null
  contractSha256?: string | null
  contract_sha256?: string | null
  statsSha256?: string | null
  stats_sha256?: string | null
  effectiveTrainingOptions?: PyTorchEffectiveTrainingOptions | null
  trainingOptions?: Record<string, unknown> | null
  resumedFromJobId?: string | null
  resumeStateSaved?: boolean
  trainingHistoryCount?: number
  exports?: PyTorchExportReport[]
  benchmarks?: PyTorchBenchmarkReport[]
  adaptations?: PyTorchAdaptReport[]
}

export interface PyTorchCalibrationBin {
  bin: number
  lower: number
  upper: number
  count: number
  confidence: number | null
  accuracy: number | null
  gap: number | null
}

export interface PyTorchCalibrationReport {
  binCount: number
  bins: PyTorchCalibrationBin[]
  ece: number
  brierScore: number
  sampleCount: number
}

export interface PyTorchRocClass {
  label: string
  auc: number | null
  points: Array<{ fpr: number; tpr: number; threshold?: number }>
}

export interface PyTorchRocReport {
  classes: PyTorchRocClass[]
}

export interface PyTorchAcceptanceDataset {
  id: string
  version: string
  name: string
  sourceLabel: string
  fileCount: number
  subjects: string[]
  testSubjects: string[]
  formats: string[]
  notes: string
}

export interface PyTorchEvaluationRequest {
  jobId: string
  datasetId: string
  version: string
  maxEpochsPerRecording?: number
  notes?: string
}

export interface PyTorchClassMetric {
  label: string
  precision: number
  recall: number
  f1: number
  support: number
}

export interface PyTorchEvaluationReport {
  id: string
  jobId: string
  modelId: string
  modelName: string
  version: string
  sourceSha256: string
  datasetId: string
  datasetVersion: string
  split: string
  subjects: string[]
  fileCount: number
  epochCount: number
  status: 'completed' | 'failed'
  metrics: PyTorchMetric[]
  accuracy: number
  balancedAccuracy: number
  macroF1: number
  cohenKappa: number
  confusionMatrix: {
    labels: string[]
    matrix: number[][]
  }
  confusionMatrixNormalized?: {
    labels: string[]
    matrix: number[][]
  } | null
  calibration?: PyTorchCalibrationReport | null
  roc?: PyTorchRocReport | null
  perClass: PyTorchClassMetric[]
  config: PyTorchWorkbenchConfig
  environment: Record<string, string | number | boolean | null>
  createdAt: string
  finishedAt: string | null
  durationMs: number
  error: string | null
  insights: string[]
  comparedToEvaluationId: string | null
  deltaBalancedAccuracy: number | null
  isBest: boolean
  checkpointSha256: string | null
  notes: string | null
  contractStatus?: string | null
  contractSha256?: string | null
  contract_sha256?: string | null
  statsSha256?: string | null
  stats_sha256?: string | null
  a1Eligible?: boolean
}

export type PyTorchGateStatus = 'passed' | 'failed' | 'inconclusive' | 'not_executed'

export interface PyTorchGateCheck {
  check_id: string
  status: PyTorchGateStatus
  reason: string | null
  metric?: string | null
  metrics?: Record<string, unknown>
  ci?: Record<string, unknown> | null
  threshold?: Record<string, unknown> | null
  threshold_status?: string | null
  details?: Record<string, unknown>
  band?: string
  checks?: Record<string, PyTorchGateCheck>
  observed_status?: string | null
  [key: string]: unknown
}

export interface PyTorchGateReport {
  report_id: string
  report_sha256: string
  report_version: string
  generated_at: string
  report_scope: 'pilot' | 'formal'
  disclaimer: string
  overall: {
    status: PyTorchGateStatus
    reason: string | null
  }
  checks: PyTorchGateCheck[]
  threshold_status: 'provisional' | 'confirmed'
  threshold_policy_version: string
  threshold_policy_sha256: string
  contract_sha256?: string | null
  stats_sha256?: string | null
  seeds?: number[]
  environment?: Record<string, unknown>
  dataset?: Record<string, unknown> | null
  split?: Record<string, unknown> | null
  final_holdout?: Record<string, unknown> | null
  pilot_observations?: Record<string, PyTorchGateCheck>
  model?: Record<string, unknown>
  [key: string]: unknown
}

export interface PyTorchComparisonReport {
  generatedAt: string
  totalEvaluations: number
  bestEvaluationId: string | null
  bestModelName: string | null
  bestMetric: string
  bestValue: number | null
  evaluations: PyTorchEvaluationReport[]
  ranking: Array<{
    rank: number
    evaluationId: string
    jobId: string
    modelId: string
    modelName: string
    version: string
    dataset: string
    balancedAccuracy: number
    accuracy: number
    macroF1: number
  }>
  insights: string[]
  recommendations: string[]
}

export interface PyTorchThresholdConfirmInput {
  baselineModelId: string
  baselineEvidenceSha256: string
  confirmedBy: string
  confirmedAt: string
}

export interface PyTorchThresholdPolicy {
  schema_version: number
  threshold_policy_version: string
  procedure_version: string
  threshold_status: 'provisional' | 'confirmed'
  thresholds: Record<string, Record<string, number>>
  procedure: Record<string, unknown>
  confirmation: {
    baseline_model_id: string
    baseline_evidence_sha256: string
    confirmed_by: string
    confirmed_at: string
  } | null
  threshold_policy_sha256: string
}

export interface PyTorchModelCard {
  model_id: string
  version: string
  created_at?: string
  intended_use?: string
  a1_gate?: {
    status?: string
    report?: Record<string, unknown> | null
    [key: string]: unknown
  }
  lineage?: Record<string, unknown>
  [key: string]: unknown
}

export interface PyTorchTrustAuditEvent {
  event?: string
  timestamp?: string
  [key: string]: unknown
}

export type PyTorchExperimentKind = 'multi_seed' | 'k_fold' | 'ablation' | 'sweep'

export interface PyTorchExperimentCI {
  available: boolean
  reason?: string
  subject_count?: number
  point?: number
  low?: number
  high?: number
  confidence?: number
  resamples?: number
  seed?: number
  method?: string
  statistic?: string
}

export interface PyTorchExperimentMetricSummary {
  mean?: number | null
  std?: number | null
  min?: number | null
  max?: number | null
  count?: number
  ci?: PyTorchExperimentCI
}

export interface PyTorchExperimentSubjectSummary {
  subject: string
  balancedAccuracy?: number | null
  macroF1?: number | null
  trialCount?: number
}

export interface PyTorchExperimentVariantSummary {
  trialCount: number
  completedTrials: number
  seedCount: number
  subjectCount: number
  metrics: Record<string, PyTorchExperimentMetricSummary>
  subjects?: PyTorchExperimentSubjectSummary[]
  ci: PyTorchExperimentCI
}

export interface PyTorchExperimentAblationSummary {
  pairedBySubject: Array<{ subject: string; full: number; ablated: number; delta: number }>
  pairedSubjectCount: number
  meanDelta: number | null
  medianDelta: number | null
  ci: PyTorchExperimentCI
  cohensD: number | null
  interpretation: string
}

export interface PyTorchSweepComparison {
  variant: string
  value: number
  isBaseline: boolean
  trialCount: number
  completedTrials: number
  subjectCount: number
  pairedSubjectCount: number
  meanBalancedAccuracy: number | null
  pairedBySubject: Array<{ subject: string; baseline: number; variant: number; delta: number }>
  available: boolean
  reason?: string
  meanDelta?: number
  medianDelta?: number
  deltaStd?: number
  tStatistic?: number
  pValue?: number
  alpha?: number
  significant?: boolean
  correctedPValue?: number | null
  significantAfterCorrection?: boolean
  ci?: PyTorchExperimentCI
  cohensD?: number | null
  deltas?: number[]
  test?: string
  note?: string
}

export interface PyTorchExperimentSweepSummary {
  parameter: string
  baselineVariant: string
  baselineValue: number
  values: number[]
  alpha: number
  correction: string
  comparisons: PyTorchSweepComparison[]
  interpretation: string
}

export interface PyTorchExperimentSummary {
  totalTrials: number
  completedTrials: number
  seedCount: number
  variants: Record<string, PyTorchExperimentVariantSummary>
  primary: PyTorchExperimentVariantSummary | null
  disclaimer: string
  smallSampleWarning: string | null
  foldCount?: number
  ablation?: PyTorchExperimentAblationSummary
  sweep?: PyTorchExperimentSweepSummary
}

export interface PyTorchExperimentTrial {
  trialId: string
  variant: string
  seed: number
  fold: number | null
  status: string
  trainSubjects: string[]
  validationSubjects: string[]
  testSubjects: string[]
  metrics: Record<string, number>
  perSubject: Array<Record<string, unknown> & { subject: string; balancedAccuracy?: number; macroF1?: number }>
  epochCount?: number | null
  fileCount?: number | null
  durationMs?: number | null
  checkpointSha256?: string | null
  ablatedChannels?: string[]
  error?: string | null
}

export interface PyTorchExperimentReport {
  id: string
  kind: PyTorchExperimentKind
  modelId: string
  modelName: string
  version: string
  sourceSha256: string
  entryClass?: string | null
  datasetId: string
  datasetVersion: string
  config: PyTorchWorkbenchConfig
  seeds: number[]
  folds?: number | null
  ablationChannels?: string[] | null
  sweep?: { parameter: string; baselineValue: number; values: number[]; variants: Array<{ variant: string; value: number }> } | null
  sweepParameter?: string | null
  sweepValues?: number[] | null
  notes?: string | null
  status: string
  trialPlanCount: number
  trials: PyTorchExperimentTrial[]
  summary?: PyTorchExperimentSummary | null
  error?: string | null
  experimentSha256?: string | null
  createdAt: string
  startedAt?: string | null
  finishedAt?: string | null
}

export interface PyTorchExperimentSubmitInput {
  jobId?: string
  modelId?: string
  version?: string
  source?: string
  entryClass?: string
  notes?: string
  config?: PyTorchWorkbenchConfig
  kind: PyTorchExperimentKind
  seeds?: number[]
  folds?: number
  ablationChannels?: string[]
  sweepParameter?: string
  sweepValues?: number[]
}

export type PyTorchLifecycleStatus = 'candidate' | 'reviewed' | 'promoted' | 'retired'

export interface PyTorchLifecycleHistoryEntry {
  revision: number
  from_status: string | null
  status: PyTorchLifecycleStatus | string
  actor: string
  reason: string
  timestamp: string
  gate_status?: string | null
}

export interface PyTorchModelLifecycleVersion {
  schema_version: number
  lifecycle_version: string
  model_version_id: string
  revision: number
  status: PyTorchLifecycleStatus | string
  human_review_status?: string
  model_id: string
  version: string
  training_job_id: string
  evaluation_id: string
  source_sha256?: string | null
  checkpoint_sha256?: string | null
  contract_sha256?: string | null
  stats_sha256?: string | null
  dataset?: Record<string, unknown> | null
  split?: Record<string, unknown> | null
  metrics?: Record<string, unknown> | null
  gate_report_id?: string | null
  gate_report_sha256?: string | null
  gate_status?: string | null
  model_card_sha256?: string | null
  lineage?: Record<string, unknown> | null
  created_at: string
  updated_at: string
  history: PyTorchLifecycleHistoryEntry[]
  non_clinical_disclaimer?: string
  research_only?: boolean
  snapshot_sha256?: string
}

export interface PyTorchLifecycleCreateInput {
  jobId: string
  evaluationId: string
  gateReportId?: string
  intendedUse: string
  limitations?: string[]
  authors?: string[]
  actor?: string
  reason?: string
}

export interface PyTorchLifecycleTransitionInput {
  toStatus: PyTorchLifecycleStatus
  actor: string
  reason: string
  timestamp?: string
}

export interface PyTorchAutomationGatePolicy {
  minBalancedAccuracy?: number
  requireBaselineWin?: boolean
  minMaskedBalancedAccuracy?: number
  maxNoiseBalancedAccuracy?: number
  atol?: number
  maxP99LatencyMs?: number
  [key: string]: unknown
}

export interface PyTorchAutomationGateCheck {
  check_id: string
  id?: string
  status: 'passed' | 'failed' | 'not_executed' | string
  reason?: string | null
  observed?: Record<string, unknown>
}

export interface PyTorchAutomationGateOverall {
  status: string
  passed?: boolean
  checkCount?: number
  passedCount?: number
  failedCount?: number
  notExecutedCount?: number
}

export interface PyTorchAutomationGate {
  policy?: PyTorchAutomationGatePolicy
  checks: PyTorchAutomationGateCheck[]
  overall: PyTorchAutomationGateOverall
  gateReportSha256?: string
  policyOverridden?: boolean
  [key: string]: unknown
}

export interface PyTorchHpoTrial {
  trialId?: string
  jobId?: string | null
  params?: Record<string, unknown>
  stages?: Array<Record<string, unknown>>
  status?: string
  objective?: number | null
  rank?: number | null
  reason?: string | null
  [key: string]: unknown
}

export interface PyTorchHpoStudy {
  studyId: string
  jobId?: string
  status?: string
  baseConfig?: PyTorchWorkbenchConfig
  parameterSpace?: Record<string, unknown>
  maxTrials?: number
  stages?: number
  epochsPerStage?: number[]
  trials: PyTorchHpoTrial[]
  bestTrial?: PyTorchHpoTrial | null
  createdAt?: string
  finishedAt?: string
  researchOnly?: boolean
  formalA1Gate?: string
  thresholdPolicy?: string
  externalValidation?: string
  nonClinicalDisclaimer?: string
  [key: string]: unknown
}

export interface PyTorchSubjectSummary {
  subjectCount?: number
  mean?: number | null
  std?: number | null
  p10?: number | null
  min?: number | null
  max?: number | null
  worstSubject?: string | null
  worstBalancedAccuracy?: number | null
  [key: string]: unknown
}

export interface PyTorchBaselineLadderEntry {
  name: string
  available?: boolean
  reason?: string | null
  metrics?: Record<string, unknown> | null
  [key: string]: unknown
}

export interface PyTorchBaselineLadder {
  entries?: PyTorchBaselineLadderEntry[]
  comparisons?: Record<string, unknown>
  fitSplit?: string
  reason?: string | null
  [key: string]: unknown
}

export interface PyTorchAutomationEvaluationReport {
  id: string
  evaluationId?: string
  jobId: string
  modelId?: string | null
  modelName?: string
  version?: string
  datasetId?: string
  datasetVersion?: string
  evaluationSplit?: string
  split?: string
  status?: string
  balancedAccuracy?: number | null
  accuracy?: number | null
  macroF1?: number | null
  cohenKappa?: number | null
  logLoss?: number | null
  aurocMacro?: number | null
  auprcMacro?: number | null
  ece?: number | null
  brierScore?: number | null
  perSubject?: Array<Record<string, unknown>>
  subjectSummary?: PyTorchSubjectSummary
  baselineLadder?: PyTorchBaselineLadder
  pressureTests?: Record<string, unknown>
  onnx?: Record<string, unknown>
  dataQuality?: Record<string, unknown>
  gate: PyTorchAutomationGate
  gateStatus?: string
  gatePolicy?: PyTorchAutomationGatePolicy
  gatePolicyOverridden?: boolean
  gateReportSha256?: string
  reportSha256?: string
  artifact?: Record<string, unknown>
  createdAt?: string
  finishedAt?: string
  notes?: string | null
  researchOnly?: boolean
  formalA1Gate?: string
  thresholdPolicy?: string
  externalValidation?: string
  nonClinicalDisclaimer?: string
  [key: string]: unknown
}

export interface PyTorchAutomationProvenanceSnapshot {
  datasetId: string
  version: string
  manifestSha256: string
  fileCount?: number
  subjectCount?: number
  subjects?: string[]
  files?: Array<Record<string, unknown>>
  createdAt?: string
  [key: string]: unknown
}

export interface PyTorchAutomationHoldoutLock {
  datasetId?: string
  version?: string
  subjectIds: string[]
  lockSha256?: string
  provenanceSha256?: string
  createdAt?: string
  [key: string]: unknown
}

export interface PyTorchAutomationQualityReport {
  datasetId?: string
  version?: string
  channelQuality?: Record<string, unknown>
  iqr?: Record<string, unknown>
  iqrRemovedCount?: number
  flatlineChannels?: string[]
  thresholds?: Record<string, unknown>
  reportSha256?: string
  checkedAt?: string
  [key: string]: unknown
}

export interface PyTorchDeploymentRecord {
  jobId?: string
  evaluationId?: string
  modelId?: string | null
  modelName?: string
  version?: string
  onnxSha256?: string
  contractSha256?: string
  checkpointSha256?: string
  balancedAccuracy?: number | null
  macroF1?: number | null
  promotedAt?: string
  [key: string]: unknown
}

export interface PyTorchDeploymentSummary {
  champion?: PyTorchDeploymentRecord | null
  active?: PyTorchDeploymentRecord | null
  previous?: PyTorchDeploymentRecord | null
  pendingReload?: boolean
  reloadHistory?: Array<Record<string, unknown>>
  updatedAt?: string
  [key: string]: unknown
}

export interface PyTorchPromotionRecord {
  promotionId: string
  evaluationId?: string
  evaluationReportSha256?: string
  jobId?: string
  version?: string
  autoReload?: boolean
  reloadStatus?: string
  promotionSha256?: string
  championBefore?: Record<string, unknown> | null
  reloadEvent?: Record<string, unknown> | null
  [key: string]: unknown
}

export interface PyTorchRetrainTriggerReport {
  jobId?: string
  datasetId?: string
  version?: string
  triggered?: boolean
  triggers?: string[]
  newData?: Record<string, unknown>
  dataDrift?: Record<string, unknown>
  thresholds?: Record<string, unknown>
  autoSubmit?: boolean
  triggerJobId?: string | null
  recommendation?: string
  reportSha256?: string
  checkedAt?: string
  researchOnly?: boolean
  formalA1Gate?: string
  thresholdPolicy?: string
  externalValidation?: string
  nonClinicalDisclaimer?: string
  [key: string]: unknown
}

export interface PyTorchAutomationContext {
  generatedAt: string
  provenance: PyTorchAutomationProvenanceSnapshot[]
  provenanceErrors?: string[]
  holdouts: PyTorchAutomationHoldoutLock[]
  holdoutLocks?: PyTorchAutomationHoldoutLock[]
  quality: PyTorchAutomationQualityReport | null
  hpoStudies: PyTorchHpoStudy[]
  evaluations: PyTorchAutomationEvaluationReport[]
  gateEvaluations?: PyTorchAutomationEvaluationReport[]
  promotions: PyTorchPromotionRecord[]
  champion: PyTorchDeploymentRecord | null
  challenger: Record<string, unknown> | null
  deployment: PyTorchDeploymentSummary | null
  triggers: PyTorchRetrainTriggerReport | null
  ledger: { valid?: boolean; eventCount?: number; headHash?: string; [key: string]: unknown } | null
  gatePolicy: PyTorchAutomationGatePolicy
  errors?: string[]
  researchOnly?: boolean
  formalA1Gate?: string
  thresholdPolicy?: string
  externalValidation?: string
  nonClinicalDisclaimer?: string
}

export interface PyTorchAutomationProvenanceInput {
  datasetId: string
  version: string
  holdoutSubjects?: string[]
}

export interface PyTorchAutomationProvenanceVerifyInput {
  datasetId: string
  version: string
  manifestSha256?: string
}

export interface PyTorchAutomationProvenanceResult {
  provenance: PyTorchAutomationProvenanceSnapshot
  manifestSha256?: string
  holdout?: PyTorchAutomationHoldoutLock | null
  [key: string]: unknown
}

export interface PyTorchAutomationVerifyResult {
  verified?: boolean
  verification?: Record<string, unknown>
  provenance?: Record<string, unknown>
  manifestSha256?: string
  [key: string]: unknown
}

export interface PyTorchAutomationQualityInput {
  jobId?: string
  datasetId?: string
  version?: string
  subjects?: string[]
  split?: string
  maxFilesPerSubject?: number
  maxEpochsPerRecording?: number
  flatlineStdUv?: number
  iqrK?: number
}

export interface PyTorchAutomationHpoInput {
  jobId: string
  parameterSpace?: Record<string, unknown>
  maxTrials?: number
  stages?: number
  epochsPerStage?: number[]
  epochs?: number
  [key: string]: unknown
}

export interface PyTorchAutomationEvaluationInput {
  jobId: string
  datasetId?: string
  version?: string
  gatePolicy?: PyTorchAutomationGatePolicy
  atol?: number
  latencyWarmup?: number
  latencyIterations?: number
  maxEpochsPerRecording?: number
  operator?: string
  notes?: string
  [key: string]: unknown
}

export interface PyTorchAutomationPromotionInput {
  evaluationId: string
  minImprovement?: number
  autoReload?: boolean
  operator?: string
  notes?: string
}

export interface PyTorchAutomationReloadInput {
  evaluationId?: string
  operator?: string
}

export interface PyTorchAutomationTriggerInput {
  jobId: string
  driftThreshold?: number
  driftChannelFraction?: number
  autoSubmit?: boolean
}

export interface PyTorchPromotionResult {
  promotion: PyTorchPromotionRecord
  promotionId?: string
  champion?: Record<string, unknown> | null
  active?: Record<string, unknown> | null
  previous?: Record<string, unknown> | null
  deployment?: PyTorchDeploymentSummary
  reload?: Record<string, unknown> | null
  artifact?: Record<string, unknown>
  [key: string]: unknown
}

export interface PyTorchDeploymentActionResult {
  reload?: Record<string, unknown>
  rollback?: Record<string, unknown>
  deployment?: PyTorchDeploymentSummary
  active?: Record<string, unknown> | null
  champion?: Record<string, unknown> | null
  previous?: Record<string, unknown> | null
  [key: string]: unknown
}

export interface PyTorchWorkbenchContext {
  generatedAt: string
  backendConfigured: boolean
  backendError: string | null
  datasets: PyTorchAcceptanceDataset[]
  jobs: PyTorchTrainingJob[]
  evaluations: PyTorchEvaluationReport[]
  comparison: PyTorchComparisonReport
  gateReports?: PyTorchGateReport[]
  gateReportsError?: string | null
  workerRuntime?: 'local' | 'docker'
  workerImageDigest?: string | null
  experiments?: PyTorchExperimentReport[]
  artifacts?: PyTorchArtifactRecord[]
  artifactsError?: string | null
  serviceDeployment?: PyTorchServiceDeploymentStatus | null
  automation?: PyTorchAutomationContext | null
  automationError?: string | null
}

export interface PyTorchInterpretabilityReport {
  report_version: string
  generated_at: string
  report_sha256: string
  model: {
    model_id: string
    version: string
    checkpoint_sha256: string
    contract_sha256: string
  }
  channel_names: string[]
  positions_2d: number[][]
  coordinate_sha256: string
  research_disclaimer: string
  read_only: boolean
  topomap?: {
    grid_x: number[]
    grid_y: number[]
    filters: Array<{
      index: number
      min: number
      max: number
      peak_channel: string
      peak_value: number
      values?: number[][]
    }>
    research_note: string
  }
  haufe?: {
    patterns: number[][]
    pattern_sha256: string
    research_note: string
  }
  [key: string]: unknown
}

// ---------------------------------------------------------------------------
// Application updates (electron-updater + self-hosted generic feed)
// ---------------------------------------------------------------------------

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'error'

export type UpdateFeedSource = 'env' | 'settings' | 'bundled' | 'github' | 'backend' | 'none'

export interface UpdateFeedConfig {
  feedUrl: string | null
  source: UpdateFeedSource
}

export interface UpdateProgress {
  percent: number
  transferred: number
  total: number
}

export type UpdateManualReason = 'unsigned-macos' | 'not-appimage' | 'not-packaged'

export interface UpdateErrorInfo {
  stage: 'check' | 'download' | 'install'
  message: string
}

export interface UpdateState {
  status: UpdateStatus
  currentVersion: string
  platform: string
  arch: string
  latestVersion?: string
  releaseNotes?: string
  releaseDate?: string
  progress?: UpdateProgress
  downloadedPath?: string
  manualInstall?: boolean
  manualReason?: UpdateManualReason
  error?: UpdateErrorInfo
  feed: UpdateFeedConfig
}

// ---------------------------------------------------------------------------
// Preload bridge API
// ---------------------------------------------------------------------------

export type Unsubscribe = () => void

// ---------------------------------------------------------------------------
// Docker containers & EEG demo service
// ---------------------------------------------------------------------------

export type DockerContainerState =
  | 'running'
  | 'exited'
  | 'created'
  | 'paused'
  | 'restarting'
  | 'dead'
  | 'removing'
  | 'unknown'

export type DockerAction = 'start' | 'stop' | 'restart'

export interface DockerPortMapping {
  hostIp: string
  hostPort: number | null
  containerPort: number
  protocol: string
}

export interface DockerContainerSummary {
  id: string
  shortId: string
  name: string
  image: string
  state: DockerContainerState
  status: string
  createdAt: string
  runningFor: string | null
  ports: DockerPortMapping[]
  composeProject: string | null
  composeService: string | null
  isEegDemo: boolean
}

export interface DockerEegDemoService {
  containerId: string | null
  containerName: string | null
  state: 'running' | 'stopped' | 'not_created'
  url: string
  composeAvailable: boolean
  composePath: string | null
  imagePresent: boolean
}

export interface DockerOverview {
  available: boolean
  serverVersion: string | null
  error: AppError | null
  containers: DockerContainerSummary[]
  eegDemo: DockerEegDemoService
}

export interface DockerEnvEntry {
  key: string
  value: string
  redacted: boolean
}

export interface DockerMountInfo {
  type: string
  source: string
  destination: string
  mode: string
  rw: boolean
}

export interface DockerContainerDetail {
  id: string
  name: string
  image: string
  imageId: string
  command: string
  entrypoint: string
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  state: DockerContainerState
  status: string
  running: boolean
  paused: boolean
  restarting: boolean
  exitCode: number | null
  health: string | null
  restartPolicy: string
  networkMode: string
  networks: string[]
  ipAddresses: string[]
  ports: DockerPortMapping[]
  mounts: DockerMountInfo[]
  env: DockerEnvEntry[]
  labels: Record<string, string>
  workingDir: string
  user: string
  composeProject: string | null
  composeService: string | null
  isEegDemo: boolean
}

export interface DockerLogsResult {
  containerId: string
  tail: number
  text: string
  truncated: boolean
}

export interface DockerLogsRequest {
  containerId: string
  tail?: number
}

export interface DockerActionRequest {
  containerId: string
  action: DockerAction
}

export interface DockerEegDemoRequest {
  action: 'start' | 'stop' | 'rebuild'
}

export interface MiaApi {
  app: {
    getInfo(): Promise<Result<AppInfo>>
    getLocations(): Promise<Result<AppLocations>>
    revealDataRoot(): Promise<Result<null>>
    listProjectDocs(): Promise<Result<ProjectDoc[]>>
    openProjectDoc(path: string): Promise<Result<null>>
    onMenuAction(callback: (action: MenuAction) => void): Unsubscribe
  }
  settings: {
    get(): Promise<Result<SettingsSnapshot>>
    update(patch: SettingsUpdate): Promise<Result<SettingsSnapshot>>
    resetDefaults(): Promise<Result<SettingsSnapshot>>
    addRecent(item: { kind: RecentItemKind; label: string; path: string }): Promise<Result<RecentItem[]>>
    removeRecent(id: string): Promise<Result<RecentItem[]>>
    clearRecent(): Promise<Result<RecentItem[]>>
    refreshRecentAvailability(): Promise<Result<RecentItem[]>>
  }
  account: {
    getState(): Promise<Result<AccountState>>
    getGoogleConfig(): Promise<Result<GoogleAuthConfigState>>
    saveGoogleConfig(input: GoogleAuthConfigInput): Promise<Result<GoogleAuthConfigState>>
    signInWithGoogle(): Promise<Result<AccountState>>
    logout(): Promise<Result<AccountState>>
  }
  devtools: {
    toggle(): Promise<Result<DevToolsState>>
    open(): Promise<Result<DevToolsState>>
    close(): Promise<Result<DevToolsState>>
    inspect(x: number, y: number): Promise<Result<null>>
    getState(): Promise<Result<DevToolsState>>
    onStateChanged(callback: (state: DevToolsState) => void): Unsubscribe
  }
  dicom: {
    pickFiles(): Promise<Result<DicomImportResult | null>>
    pickFolder(): Promise<Result<DicomImportResult | null>>
    importPaths(paths: string[]): Promise<Result<DicomImportResult>>
    render(request: DicomRenderRequest): Promise<Result<DicomRenderResult>>
    waveformEnvelope(request: DicomWaveformEnvelopeRequest): Promise<Result<DicomWaveformEnvelopeResult>>
    getPathForFile(file: File): string
  }
  pacs: {
    listProfiles(): Promise<Result<PacsProfilesState>>
    saveProfile(input: PacsProfileInput): Promise<Result<PacsProfilesState>>
    deleteProfile(id: string): Promise<Result<PacsProfilesState>>
    setActiveProfile(id: string | null): Promise<Result<PacsProfilesState>>
    testConnection(profileId: string): Promise<Result<PacsConnectionStatus>>
    queryStudies(profileId: string, query: PacsQuery): Promise<Result<PacsStudy[]>>
    querySeries(profileId: string, studyInstanceUid: string): Promise<Result<PacsSeries[]>>
    queryInstances(profileId: string, studyInstanceUid: string, seriesInstanceUid: string): Promise<Result<PacsInstance[]>>
    retrieveDicomwebInstance(profileId: string, ref: PacsInstanceRef): Promise<Result<DicomInstanceMeta>>
    retrieveDimse(
      profileId: string,
      level: 'study' | 'series',
      studyInstanceUid: string,
      seriesInstanceUid?: string
    ): Promise<Result<PacsRetrieveResult>>
    onTransferProgress(callback: (progress: PacsTransferProgress) => void): Unsubscribe
  }
  eeg: {
    getStatus(): Promise<Result<EngineStatus>>
    testEngine(pythonPath?: string | null): Promise<Result<EngineStatus>>
    restart(): Promise<Result<EngineStatus>>
    pickFile(): Promise<Result<{ path: string } | null>>
    load(path: string): Promise<Result<EegMetadata>>
    signal(request: EegSignalRequest): Promise<Result<EegSignalResult>>
    psd(fileId: string, channel: string): Promise<Result<EegPsdResult>>
    unload(fileId: string): Promise<Result<null>>
    detectPatterns(request: EegPatternSearchRequest): Promise<Result<EegPatternSearchResult>>
    cancelPatternSearch(searchId: string): Promise<Result<EegPatternCancelResult>>
    getFileFingerprint(fileId: string): Promise<Result<EegFileFingerprintResult>>
    savePatternArtifact(request: EegPatternArtifactRequest): Promise<Result<EegPatternArtifactResult>>
    onStatusChanged(callback: (status: EngineStatus) => void): Unsubscribe
    onPatternEvent(callback: (event: EegPatternEvent) => void): Unsubscribe
  }
  backend: {
    saveConfig(input: BackendConfigInput): Promise<Result<SettingsSnapshot>>
    testConnection(): Promise<Result<BackendConnectionStatus>>
    analyzeEeg(path: string): Promise<Result<BackendEegAnalysisResult>>
  }
  docker: {
    overview(): Promise<Result<DockerOverview>>
    inspect(containerId: string): Promise<Result<DockerContainerDetail>>
    logs(request: DockerLogsRequest): Promise<Result<DockerLogsResult>>
    action(request: DockerActionRequest): Promise<Result<DockerOverview>>
    eegDemo(request: DockerEegDemoRequest): Promise<Result<DockerOverview>>
    openUrl(url: string): Promise<Result<null>>
  }
  pytorch: {
    overview(refresh?: boolean): Promise<Result<PyTorchModelOverview>>
    getSource(modelId: string): Promise<Result<PyTorchModelSource>>
    importTheme(): Promise<Result<ImportedCodeTheme | null>>
    analyzeSource(modelId: string, sourceSha256?: string): Promise<Result<PyTorchSourceAnalysis>>
    saveSource(input: PyTorchSaveSourceInput): Promise<Result<PyTorchSaveSourceResult>>
    workbenchContext(): Promise<Result<PyTorchWorkbenchContext>>
    automationContext(): Promise<Result<PyTorchAutomationContext>>
    recordAutomationProvenance(
      input: PyTorchAutomationProvenanceInput
    ): Promise<Result<PyTorchAutomationProvenanceResult>>
    verifyAutomationProvenance(
      input: PyTorchAutomationProvenanceVerifyInput
    ): Promise<Result<PyTorchAutomationVerifyResult>>
    checkAutomationQuality(
      input: PyTorchAutomationQualityInput
    ): Promise<Result<PyTorchAutomationQualityReport>>
    runAutomationHpo(input: PyTorchAutomationHpoInput): Promise<Result<PyTorchHpoStudy>>
    evaluateAutomation(
      input: PyTorchAutomationEvaluationInput
    ): Promise<Result<PyTorchAutomationEvaluationReport>>
    promoteAutomation(input: PyTorchAutomationPromotionInput): Promise<Result<PyTorchPromotionResult>>
    reloadAutomation(
      input?: PyTorchAutomationReloadInput
    ): Promise<Result<PyTorchDeploymentActionResult>>
    rollbackAutomation(
      input?: PyTorchAutomationReloadInput
    ): Promise<Result<PyTorchDeploymentActionResult>>
    checkAutomationTriggers(
      input: PyTorchAutomationTriggerInput
    ): Promise<Result<PyTorchRetrainTriggerReport>>
    submitTraining(input: PyTorchTrainingSubmitInput): Promise<Result<PyTorchTrainingJob>>
    submitExperiment(input: PyTorchExperimentSubmitInput): Promise<Result<PyTorchExperimentReport>>
    listTrainingJobs(): Promise<Result<PyTorchTrainingJob[]>>
    evaluateModel(input: PyTorchEvaluationRequest): Promise<Result<PyTorchEvaluationReport>>
    listEvaluations(): Promise<Result<PyTorchEvaluationReport[]>>
    comparisonReport(): Promise<Result<PyTorchComparisonReport>>
    interpretabilityForJob(jobId: string): Promise<Result<PyTorchInterpretabilityReport>>
    modelTrustPolicy(): Promise<Result<PyTorchThresholdPolicy>>
    confirmModelTrustPolicy(input: PyTorchThresholdConfirmInput): Promise<Result<PyTorchThresholdPolicy>>
    modelCards(): Promise<Result<PyTorchModelCard[]>>
    modelTrustAudit(limit?: number): Promise<Result<PyTorchTrustAuditEvent[]>>
    modelLifecycleVersions(): Promise<Result<PyTorchModelLifecycleVersion[]>>
    createModelLifecycleVersion(input: PyTorchLifecycleCreateInput): Promise<Result<PyTorchModelLifecycleVersion>>
    transitionModelLifecycleVersion(
      modelVersionId: string,
      input: PyTorchLifecycleTransitionInput
    ): Promise<Result<PyTorchModelLifecycleVersion>>
    resumeTraining(jobId: string): Promise<Result<PyTorchTrainingJob>>
    exportModel(
      jobId: string,
      input: { format: 'onnx' | 'torchscript'; atol?: number }
    ): Promise<Result<PyTorchExportReport>>
    benchmarkModel(
      jobId: string,
      input?: { iterations?: number; warmup?: number; batchSize?: number }
    ): Promise<Result<PyTorchBenchmarkReport>>
    adaptModel(jobId: string, input: PyTorchAdaptInput): Promise<Result<PyTorchAdaptReport>>
    getLocalLlmConfig(): Promise<Result<PyTorchLocalLlmConfig>>
    saveLocalLlmConfig(input: PyTorchLocalLlmConfigInput): Promise<Result<PyTorchLocalLlmConfig>>
    explainBlock(
      modelId: string,
      blockId: string,
      sourceSha256?: string
    ): Promise<Result<PyTorchLocalLlmGuide>>
  }
  datasets: {
    list(): Promise<Result<DatasetSummary[]>>
    verify(input: DatasetVerifyInput): Promise<Result<DatasetGateDecision>>
  }
  externalValidation: {
    pick(kind: 'input' | 'approval'): Promise<Result<ExternalValidationSelection | null>>
    run(toleranceSec?: number): Promise<Result<ExternalValidationReport>>
    reset(): Promise<Result<null>>
  }
  deployment: {
    recordParquet(request: DeploymentParquetRecordRequest): Promise<Result<DeploymentParquetRecordResult>>
  }
  library: {
    catalog(): Promise<Result<LibraryCatalog>>
    refresh(): Promise<Result<LibraryCatalog>>
    readText(input: LibraryReadTextInput): Promise<Result<LibraryTextPreview>>
    inspectQuality(sourceId: string, verifyHashes?: boolean): Promise<Result<QualityReport>>
    qualityReport(sourceId: string): Promise<Result<QualityReport | null>>
  }
  downloads: {
    catalog(): Promise<Result<DataSourceCatalog>>
    createJob(input: CreateDownloadJobInput): Promise<Result<DownloadJob>>
    listJobs(): Promise<Result<DownloadJob[]>>
    getJob(jobId: string): Promise<Result<DownloadJob>>
    cancelJob(jobId: string): Promise<Result<DownloadJob>>
    resumeJob(jobId: string): Promise<Result<DownloadJob>>
  }
  sources: {
    overview(): Promise<Result<SourceRegistryOverview>>
    refresh(): Promise<Result<SourceRegistryOverview>>
    checkHealth(input?: SourceHealthCheckInput): Promise<Result<SourceRegistryOverview>>
  }
  update: {
    getState(): Promise<Result<UpdateState>>
    check(): Promise<Result<UpdateState>>
    /** Silent startup check: main only emits state events when a newer version exists. */
    checkOnStartup(): Promise<Result<UpdateState>>
    download(): Promise<Result<UpdateState>>
    install(): Promise<Result<UpdateState>>
    setFeedUrl(url: string): Promise<Result<UpdateFeedConfig>>
    openDownloaded(): Promise<Result<null>>
    onStateChanged(callback: (state: UpdateState) => void): Unsubscribe
  }
  openspec: {
    overview(): Promise<Result<OpenSpecOverview>>
    acceptanceOverview(): Promise<Result<OpenSpecAcceptanceOverview>>
    acceptanceRecords(): Promise<Result<OpenSpecAcceptanceRecordsOverview>>
    readAcceptanceRecord(
      input: OpenSpecReadAcceptanceRecordInput
    ): Promise<Result<OpenSpecAcceptanceRecordDetail>>
    reviewOverview(): Promise<Result<OpenSpecReviewOverview>>
    readReviewReport(input: OpenSpecReviewReportRequest): Promise<Result<OpenSpecReviewReport>>
    setReviewDecision(
      input: OpenSpecSetReviewDecisionInput
    ): Promise<Result<OpenSpecSetReviewDecisionResult>>
    readDocument(path: string): Promise<Result<OpenSpecDocument>>
    readAcceptanceItem(
      input: OpenSpecAcceptanceItemRequest
    ): Promise<Result<OpenSpecAcceptanceItemContent>>
    toggleTask(input: OpenSpecTaskToggleInput): Promise<Result<OpenSpecTaskToggleResult>>
    setAllTasks(input: OpenSpecSetAllTasksInput): Promise<Result<OpenSpecTaskToggleResult>>
    preflightApply(change: string): Promise<Result<OpenSpecApplyPreflight>>
    apply(change: string): Promise<Result<OpenSpecApplyState>>
    cancelApply(): Promise<Result<OpenSpecApplyState>>
    getApplyState(): Promise<Result<OpenSpecApplyState>>
    onApplyStateChanged(callback: (state: OpenSpecApplyState) => void): Unsubscribe
    archive(change: string): Promise<Result<OpenSpecArchiveResult>>
    setDocumentAcceptance(
      input: OpenSpecSetDocumentAcceptanceInput
    ): Promise<Result<OpenSpecSetDocumentAcceptanceResult>>
    setAcceptanceItem(
      input: OpenSpecSetAcceptanceItemInput
    ): Promise<Result<OpenSpecSetAcceptanceItemResult>>
    acceptAllAcceptanceItems(
      input: OpenSpecAcceptAllAcceptanceItemsInput
    ): Promise<Result<OpenSpecAcceptAllAcceptanceItemsResult>>
    setAcceptanceItemNote(
      input: OpenSpecSetAcceptanceItemNoteInput
    ): Promise<Result<OpenSpecSetAcceptanceItemNoteResult>>
    onChanged(callback: (event: { changedAt: string }) => void): Unsubscribe
  }
  eegStream: {
    getStatus(): Promise<Result<EegStreamStatus>>
    start(): Promise<Result<EegStreamStatus>>
    pause(): Promise<Result<EegStreamStatus>>
    resume(): Promise<Result<EegStreamStatus>>
    stop(): Promise<Result<EegStreamStatus>>
    setSpeed(speed: number): Promise<Result<EegStreamStatus>>
    dspCreate(request: DspCreateRequest): Promise<Result<DspSessionResult>>
    dspChunk(request: DspChunkRequest): Promise<Result<DspPacketResult>>
    dspDelete(dspSessionId: string): Promise<Result<DspDeleteResult>>
    inferenceCreateFromJob(input: EegStreamInferenceCreateInput): Promise<Result<EegStreamInferenceSession>>
    inferenceChunk(request: EegStreamInferenceChunkRequest): Promise<Result<EegStreamInferenceChunkResult>>
    inferenceDelete(inferenceSessionId: string): Promise<Result<EegStreamInferenceDeleteResult>>
    onChunk(callback: (chunk: EegStreamChunkEvent) => void): Unsubscribe
    onStatus(callback: (status: EegStreamStatus) => void): Unsubscribe
  }
  eegAnalysis: {
    getRuntimeStatus(force?: boolean): Promise<Result<AnalysisRuntimeStatus>>
    getSourceInfo(sourcePath: string): Promise<Result<AnalysisSourceInfo>>
    preview(request: AnalysisPreviewRequest): Promise<Result<AnalysisPreviewResult>>
    startJob(request: AnalysisStartJobRequest): Promise<Result<AnalysisJob>>
    cancelJob(jobId: string): Promise<Result<AnalysisCancelJobResult>>
    listJobs(): Promise<Result<AnalysisJob[]>>
    getJob(jobId: string): Promise<Result<AnalysisJob | null>>
    retryJob(jobId: string): Promise<Result<AnalysisJob>>
    listRuns(): Promise<Result<AnalysisRunSummary[]>>
    getRun(runId: string): Promise<Result<AnalysisRunDetail>>
    loadResult(runId: string): Promise<Result<AnalysisLoadedResult>>
    exportResult(runId: string, kind: 'fif' | 'manifest'): Promise<Result<AnalysisExportResult>>
    saveReport(input: AnalysisSaveReportInput): Promise<Result<AnalysisSaveReportResult>>
    runFoundationTool(request: AnalysisFoundationRequest): Promise<Result<AnalysisFoundationToolResult>>
    onJobEvent(callback: (event: AnalysisJobEvent) => void): Unsubscribe
  }
  clipboard: {
    writeText(text: string): Promise<Result<null>>
  }
}

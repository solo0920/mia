import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  CreateDownloadJobInput,
  DownloadJob,
  DownloadJobItem,
  DownloadJobStatus
} from '../../shared/types'
import type { SourceRegistryService } from '../sources/service'

const ACTIVE_STATUSES: DownloadJobStatus[] = [
  'preflight',
  'downloading',
  'verifying',
  'inspecting',
  'committing'
]

const KNOWN_LICENSE_IDS = new Set([
  'CC0-1.0',
  'PDDL-1.0',
  'CC-BY-3.0',
  'CC-BY-4.0',
  'ODC-By-1.0',
  'CC-BY-SA-4.0',
  'CC-BY-NC-4.0',
  'CC-BY-NC-SA-4.0',
  'GPL-3.0',
  'ALL-RIGHTS-RESERVED'
])

interface ManifestEntry {
  path?: string
  size_bytes?: number
  source_sha256?: string | null
  license_id?: string
}

interface DownloadManifest {
  schema_version?: number
  dataset_id?: string
  version?: string
  title?: string
  source?: { url?: string; name?: string }
  license?: { id?: string; snapshot_path?: string; snapshot_sha256?: string }
  license_verified?: boolean
  derivation?: unknown
  entries?: ManifestEntry[]
}

interface DownloadApproval {
  manifest_sha256?: string
  license_snapshot_sha256?: string
  approved_for?: Record<string, boolean>
}

interface JobRow {
  job_id: string
  source_key: string
  dataset_id: string
  version: string
  status: DownloadJobStatus
  selection_json: string
  added_companions_json: string
  total_files: number
  total_bytes: number
  completed_files: number
  downloaded_bytes: number
  staging_dir: string
  materialization_id: string
  error: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
  updated_at: string
}

interface ItemRow {
  path: string
  size_bytes: number
  source_sha256: string | null
  status: DownloadJobItem['status']
  downloaded_bytes: number
  actual_sha256: string | null
  error: string | null
}

export class DownloadManagerError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'DownloadManagerError'
    this.code = code
  }
}

export interface DownloadFileRequest {
  url: string
  stagingPath: string
  expectedSize: number
  expectedSha256: string | null
  signal?: AbortSignal
  /** Same-origin authorization headers resolved in main; never persisted. */
  headers?: Record<string, string>
  onProgress?: (downloadedBytes: number, totalBytes: number | null) => void
}

export interface DownloadFileResult {
  sizeBytes: number
  actualSha256: string
}

export type DownloadFileFn = (request: DownloadFileRequest) => Promise<DownloadFileResult>

export interface DownloadManagerOptions {
  sourceRegistry: SourceRegistryService
  downloadFile?: DownloadFileFn
  gateChecker?: (input: {
    datasetId: string
    version: string
    manifestPath: string
  }) => { allowed: boolean; reasons: string[] }
  freeBytesProvider?: (dir: string) => number | null
  maxConcurrency?: number
  autoStart?: boolean
}

function sha256File(filePath: string): string {
  const hash = createHash('sha256')
  const fd = openSync(filePath, 'r')
  try {
    const buffer = Buffer.alloc(1024 * 1024)
    for (;;) {
      const bytes = requireRead(fd, buffer)
      if (bytes <= 0) break
      hash.update(buffer.subarray(0, bytes))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function requireRead(fd: number, buffer: Buffer): number {
  return readSync(fd, buffer, 0, buffer.length, null)
}

function defaultFreeBytesProvider(dir: string): number | null {
  try {
    const stats = statfsSync(dir, { bigint: true }) as unknown as {
      bavail?: bigint
      bsize?: bigint
    }
    if (typeof stats.bavail === 'bigint' && typeof stats.bsize === 'bigint') {
      return Number(stats.bavail * stats.bsize)
    }
    return null
  } catch {
    return null
  }
}

async function defaultDownloadFile(request: DownloadFileRequest): Promise<DownloadFileResult> {
  mkdirSync(path.dirname(request.stagingPath), { recursive: true })
  let existing = 0
  if (existsSync(request.stagingPath)) {
    const stat = statSync(request.stagingPath)
    if (stat.isFile()) {
      existing = stat.size
      if (existing === request.expectedSize && existing > 0) {
        const existingHash = sha256File(request.stagingPath)
        if (!request.expectedSha256 || existingHash === request.expectedSha256) {
          request.onProgress?.(request.expectedSize, request.expectedSize)
          return { sizeBytes: existing, actualSha256: existingHash }
        }
        rmSync(request.stagingPath, { force: true })
        existing = 0
      } else if (existing > request.expectedSize) {
        rmSync(request.stagingPath, { force: true })
        existing = 0
      }
    }
  }
  const headers: Record<string, string> = { ...(request.headers ?? {}) }
  if (existing > 0) headers.Range = `bytes=${existing}-`
  const response = await fetch(request.url, {
    method: 'GET',
    redirect: 'follow',
    headers,
    ...(request.signal ? { signal: request.signal } : {})
  })
  if (!response.ok && response.status !== 206) {
    throw new Error(`HTTP ${response.status}`)
  }
  const append = existing > 0 && response.status === 206
  if (!append) existing = 0
  if (!response.body) throw new Error('回應沒有內容')
  const fd = openSync(request.stagingPath, append ? 'a' : 'w')
  const reader = response.body.getReader()
  let written = existing
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        const buffer = Buffer.from(value)
        writeSync(fd, buffer)
        written += buffer.length
        request.onProgress?.(written, request.expectedSize || null)
      }
    }
  } finally {
    closeSync(fd)
  }
  return { sizeBytes: written, actualSha256: sha256File(request.stagingPath) }
}

function isSafeRelativePath(value: string): boolean {
  if (typeof value !== 'string' || value.trim() === '' || value.startsWith('/')) return false
  const normalized = value.replace(/\\/g, '/')
  if (normalized !== value) return false
  return normalized.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

function recordKeyForPath(relativePath: string, manifest: DownloadManifest, datasetId: string): string {
  const parts = relativePath.split('/').filter(Boolean)
  if (manifest.derivation) return '__derived__'
  if (parts.length > 1 && /^S\d+$/i.test(parts[0] ?? '')) return parts[0] as string
  const sub = relativePath.match(/(^|\/)(sub-[A-Za-z0-9]+)(\/|$)/)
  if (sub) return sub[2] as string
  if (parts[0] === 'dicom' && parts.length > 2) return parts.slice(0, -1).join('/')
  if (parts.length > 1) return parts[0] as string
  return '_root'
}

function recordLabelForPath(relativePath: string, manifest: DownloadManifest, datasetId: string): string {
  if (manifest.derivation) return manifest.title?.trim() || datasetId
  const key = recordKeyForPath(relativePath, manifest, datasetId)
  return key
}

function resolveCompanions(manifest: ManifestEntry[], selectedPaths: string[]): string[] {
  const allPaths = manifest
    .map((entry) => entry.path)
    .filter((entry): entry is string => typeof entry === 'string')
  const allSet = new Set(allPaths)
  const result = new Set(selectedPaths)
  for (const selected of selectedPaths) {
    const lower = selected.toLowerCase()
    const dir = path.posix.dirname(selected)
    const base = selected.slice(0, selected.length - path.posix.extname(selected).length)
    if (lower.endsWith('.vhdr')) {
      for (const ext of ['.eeg', '.vmrk']) {
        const candidate = `${base}${ext}`
        if (allSet.has(candidate)) result.add(candidate)
      }
    } else if (lower.endsWith('.set')) {
      const candidate = `${base}.fdt`
      if (allSet.has(candidate)) result.add(candidate)
    }
    if (
      lower.endsWith('.edf') ||
      lower.endsWith('.bdf') ||
      lower.endsWith('.vhdr') ||
      lower.endsWith('.fif') ||
      lower.endsWith('.fif.gz') ||
      lower.endsWith('.set')
    ) {
      const dirEntries = allPaths.filter((entry) => path.posix.dirname(entry) === dir)
      const looksBids = dirEntries.some((entry) => /\/(sub-[^/]+\/)?eeg\//i.test(`/${entry}`))
      if (looksBids) {
        for (const entry of dirEntries) {
          const entryLower = entry.toLowerCase()
          if (
            entry !== selected &&
            (entryLower.endsWith('.tsv') ||
              entryLower.endsWith('.json') ||
              entryLower.endsWith('.pos') ||
              entryLower.endsWith('.eeg'))
          ) {
            result.add(entry)
          }
        }
      }
    }
  }
  return [...result].filter((entry) => allSet.has(entry)).sort((a, b) => a.localeCompare(b))
}

export class DownloadManagerService {
  readonly workspaceRoot: string
  readonly dataRoot: string
  readonly registryPath: string
  private readonly sourceRegistry: SourceRegistryService
  private readonly downloadFile: DownloadFileFn
  private readonly gateChecker: DownloadManagerOptions['gateChecker']
  private readonly freeBytesProvider: (dir: string) => number | null
  private readonly maxConcurrency: number
  private readonly autoStart: boolean
  private readonly db: DatabaseSync
  private readonly active = new Set<string>()
  private readonly abortControllers = new Map<string, AbortController>()
  private readonly cancelled = new Set<string>()

  constructor(workspaceRoot: string, dataRoot: string, options: DownloadManagerOptions) {
    this.workspaceRoot = path.resolve(workspaceRoot)
    this.dataRoot = path.resolve(dataRoot)
    this.sourceRegistry = options.sourceRegistry
    this.downloadFile = options.downloadFile ?? defaultDownloadFile
    this.gateChecker = options.gateChecker
    this.freeBytesProvider = options.freeBytesProvider ?? defaultFreeBytesProvider
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? 1)
    this.autoStart = options.autoStart !== false
    const registryDir = path.join(this.dataRoot, 'registry')
    mkdirSync(registryDir, { recursive: true })
    this.registryPath = path.join(registryDir, 'registry.sqlite3')
    this.db = new DatabaseSync(this.registryPath)
    this.initSchema()
    this.recoverInterruptedJobs()
    if (this.autoStart) this.schedule()
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS download_jobs (
        job_id TEXT PRIMARY KEY,
        source_key TEXT NOT NULL,
        dataset_id TEXT NOT NULL,
        version TEXT NOT NULL,
        status TEXT NOT NULL,
        selection_json TEXT NOT NULL,
        added_companions_json TEXT NOT NULL,
        total_files INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        completed_files INTEGER NOT NULL DEFAULT 0,
        downloaded_bytes INTEGER NOT NULL DEFAULT 0,
        staging_dir TEXT NOT NULL,
        materialization_id TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS download_job_items (
        job_id TEXT NOT NULL,
        path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        source_sha256 TEXT,
        status TEXT NOT NULL,
        downloaded_bytes INTEGER NOT NULL DEFAULT 0,
        actual_sha256 TEXT,
        error TEXT,
        PRIMARY KEY (job_id, path)
      );
      CREATE TABLE IF NOT EXISTS download_commit_journal (
        job_id TEXT NOT NULL,
        record_key TEXT NOT NULL,
        entry_path TEXT NOT NULL,
        staging_path TEXT NOT NULL,
        target_path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        actual_sha256 TEXT NOT NULL,
        state TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (job_id, entry_path)
      );
    `)
  }

  private recoverInterruptedJobs(): void {
    const now = new Date().toISOString()
    const placeholders = ACTIVE_STATUSES.map(() => '?').join(', ')
    this.db
      .prepare(
        `UPDATE download_jobs
         SET status = 'recovery_required', error = COALESCE(error, 'INTERRUPTED'), updated_at = ?
         WHERE status IN (${placeholders})`
      )
      .run(now, ...ACTIVE_STATUSES)
  }

  private nextJobId(): string {
    const rows = this.db.prepare('SELECT job_id FROM download_jobs').all() as Array<{ job_id: string }>
    let max = 0
    for (const row of rows) {
      const match = /^DL-(\d+)$/.exec(row.job_id)
      if (match) max = Math.max(max, Number(match[1]))
    }
    return `DL-${String(max + 1).padStart(4, '0')}`
  }

  private manifestPath(datasetId: string, version: string): string {
    return path.join(
      this.workspaceRoot,
      'datasets',
      'manifests',
      datasetId,
      `${version}.json`
    )
  }

  private approvalPath(datasetId: string, version: string): string {
    return path.join(
      this.workspaceRoot,
      'datasets',
      'approvals',
      datasetId,
      `${version}.json`
    )
  }

  private loadManifest(datasetId: string, version: string): DownloadManifest {
    const file = this.manifestPath(datasetId, version)
    if (!existsSync(file)) {
      throw new DownloadManagerError('MANIFEST_MISSING', `找不到 manifest：${datasetId}@${version}`)
    }
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as DownloadManifest
    } catch (err) {
      throw new DownloadManagerError(
        'INVALID_MANIFEST',
        err instanceof Error ? err.message : 'manifest 無法解析'
      )
    }
  }

  private checkLocalGate(
    datasetId: string,
    version: string,
    manifestPath: string
  ): { allowed: boolean; reasons: string[] } {
    if (this.gateChecker) {
      return this.gateChecker({ datasetId, version, manifestPath })
    }
    const reasons: string[] = []
    const manifest = this.loadManifest(datasetId, version)
    const approvalPath = this.approvalPath(datasetId, version)
    if (!existsSync(approvalPath)) {
      return { allowed: false, reasons: ['APPROVAL_MISSING'] }
    }
    const manifestSha = sha256File(manifestPath)
    let approval: DownloadApproval
    try {
      approval = JSON.parse(readFileSync(approvalPath, 'utf8')) as DownloadApproval
    } catch {
      return { allowed: false, reasons: ['INVALID_APPROVAL'] }
    }
    if (approval.manifest_sha256 !== manifestSha) reasons.push('MANIFEST_HASH_MISMATCH')
    if (approval.approved_for?.download !== true) reasons.push('NOT_APPROVED:download')
    if (manifest.license_verified !== true) reasons.push('LICENSE_NOT_VERIFIED')
    const licenseId = manifest.license?.id
    if (!licenseId || !KNOWN_LICENSE_IDS.has(licenseId)) {
      reasons.push(`UNKNOWN_LICENSE:${licenseId ?? 'missing'}`)
    }
    for (const entry of manifest.entries ?? []) {
      if (entry.license_id && !KNOWN_LICENSE_IDS.has(entry.license_id)) {
        reasons.push(`UNKNOWN_LICENSE:${entry.license_id}`)
      }
    }
    const snapshotPath = manifest.license?.snapshot_path
    if (typeof snapshotPath === 'string') {
      if (!isSafeRelativePath(snapshotPath)) {
        reasons.push('UNSAFE_PATH')
        return { allowed: false, reasons: [...new Set(reasons)] }
      }
      const abs = path.join(this.workspaceRoot, ...snapshotPath.split('/'))
      if (!existsSync(abs)) {
        reasons.push('LICENSE_SNAPSHOT_MISSING')
      } else {
        const snapshotSha = sha256File(abs)
        if (
          snapshotSha !== manifest.license?.snapshot_sha256 ||
          snapshotSha !== approval.license_snapshot_sha256
        ) {
          reasons.push('LICENSE_SNAPSHOT_MISMATCH')
        }
      }
    }
    return { allowed: reasons.length === 0, reasons: [...new Set(reasons)] }
  }

  private selectionEntries(
    manifest: DownloadManifest,
    input: CreateDownloadJobInput
  ): { selected: ManifestEntry[]; addedCompanions: string[] } {
    const entries = (manifest.entries ?? []).filter(
      (entry): entry is ManifestEntry & { path: string } => typeof entry.path === 'string'
    )
    for (const entry of entries) {
      if (!isSafeRelativePath(entry.path)) {
        throw new DownloadManagerError('UNSAFE_PATH', `manifest entry 路徑不安全：${entry.path}`)
      }
    }
    const byPath = new Map(entries.map((entry) => [entry.path as string, entry]))
    const selectedPaths = new Set<string>()
    if (input.selectAll) {
      for (const entry of entries) selectedPaths.add(entry.path as string)
    }
    if (input.entryPaths) {
      for (const entryPath of input.entryPaths) {
        if (!byPath.has(entryPath)) {
          throw new DownloadManagerError('ENTRY_NOT_FOUND', `manifest 沒有 entry：${entryPath}`)
        }
        selectedPaths.add(entryPath)
      }
    }
    if (input.recordIds) {
      const wanted = new Set(input.recordIds)
      for (const entry of entries) {
        const key = recordKeyForPath(entry.path as string, manifest, input.datasetId)
        const label = recordLabelForPath(entry.path as string, manifest, input.datasetId)
        if (wanted.has(key) || wanted.has(label)) selectedPaths.add(entry.path as string)
      }
    }
    if (selectedPaths.size === 0) {
      throw new DownloadManagerError('EMPTY_SELECTION', '請至少選取一個 entry 或 record')
    }
    const originalSelection = new Set(selectedPaths)
    const allSelected = resolveCompanions(entries, [...selectedPaths])
    const addedCompanions = allSelected.filter((entryPath) => !originalSelection.has(entryPath))
    return {
      selected: allSelected
        .map((entryPath) => byPath.get(entryPath))
        .filter((entry): entry is ManifestEntry & { path: string } => Boolean(entry)),
      addedCompanions
    }
  }

  createJob(input: CreateDownloadJobInput): DownloadJob {
    if (!input || typeof input !== 'object') {
      throw new DownloadManagerError('VALIDATION_ERROR', '下載參數無效')
    }
    const sourceKey = String(input.sourceKey ?? '').trim()
    const datasetId = String(input.datasetId ?? '').trim()
    const version = String(input.version ?? '').trim()
    if (!sourceKey || !datasetId || !version) {
      throw new DownloadManagerError('VALIDATION_ERROR', '缺少 sourceKey、datasetId 或 version')
    }
    const decision = this.sourceRegistry.evaluatePolicy(sourceKey, 'download')
    if (!decision.allowed) {
      throw new DownloadManagerError(
        'SOURCE_POLICY_DENIED',
        `來源政策不允許下載：${decision.reasons.join('、')}`
      )
    }
    const manifest = this.loadManifest(datasetId, version)
    const { selected, addedCompanions } = this.selectionEntries(manifest, {
      ...input,
      sourceKey,
      datasetId,
      version
    })
    const now = new Date().toISOString()
    const jobId = this.nextJobId()
    const stagingDir = path.join(this.dataRoot, 'staging', 'downloads', jobId)
    const materializationId = `download:${datasetId}@${version}`
    const totalBytes = selected.reduce(
      (sum, entry) => sum + (typeof entry.size_bytes === 'number' ? entry.size_bytes : 0),
      0
    )
    const selectionPaths = selected
      .map((entry) => entry.path as string)
      .sort((a, b) => a.localeCompare(b))
    const addedSorted = [...addedCompanions].sort((a, b) => a.localeCompare(b))
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `INSERT INTO download_jobs (
            job_id, source_key, dataset_id, version, status, selection_json,
            added_companions_json, total_files, total_bytes, completed_files,
            downloaded_bytes, staging_dir, materialization_id, error, created_at,
            started_at, finished_at, updated_at
          ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, 0, 0, ?, ?, NULL, ?, NULL, NULL, ?)`
        )
        .run(
          jobId,
          sourceKey,
          datasetId,
          version,
          JSON.stringify(selectionPaths),
          JSON.stringify(addedSorted),
          selected.length,
          totalBytes,
          stagingDir,
          materializationId,
          now,
          now
        )
      const insertItem = this.db.prepare(
        `INSERT INTO download_job_items (
          job_id, path, size_bytes, source_sha256, status, downloaded_bytes, actual_sha256, error
        ) VALUES (?, ?, ?, ?, 'pending', 0, NULL, NULL)`
      )
      for (const entry of selected) {
        insertItem.run(
          jobId,
          entry.path as string,
          typeof entry.size_bytes === 'number' ? entry.size_bytes : 0,
          entry.source_sha256 ?? null
        )
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw err
    }
    if (this.autoStart) this.schedule()
    return this.getJob(jobId)
  }

  private rowToItem(row: ItemRow): DownloadJobItem {
    return {
      path: row.path,
      sizeBytes: row.size_bytes,
      sourceSha256: row.source_sha256,
      status: row.status,
      downloadedBytes: row.downloaded_bytes,
      actualSha256: row.actual_sha256,
      error: row.error
    }
  }

  getJob(jobId: string): DownloadJob {
    const row = this.db
      .prepare('SELECT * FROM download_jobs WHERE job_id = ?')
      .get(jobId) as JobRow | undefined
    if (!row) throw new DownloadManagerError('JOB_NOT_FOUND', `找不到下載工作：${jobId}`)
    const items = this.db
      .prepare(
        'SELECT path, size_bytes, source_sha256, status, downloaded_bytes, actual_sha256, error FROM download_job_items WHERE job_id = ? ORDER BY path'
      )
      .all(jobId) as unknown as ItemRow[]
    return {
      jobId: row.job_id,
      sourceKey: row.source_key,
      datasetId: row.dataset_id,
      version: row.version,
      status: row.status,
      selection: JSON.parse(row.selection_json) as string[],
      addedCompanionPaths: JSON.parse(row.added_companions_json) as string[],
      totalFiles: row.total_files,
      totalBytes: row.total_bytes,
      completedFiles: row.completed_files,
      downloadedBytes: row.downloaded_bytes,
      stagingDir: row.staging_dir,
      materializationId: row.materialization_id,
      error: row.error,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      updatedAt: row.updated_at,
      items: items.map((item) => this.rowToItem(item))
    }
  }

  listJobs(): DownloadJob[] {
    const rows = this.db
      .prepare('SELECT job_id FROM download_jobs ORDER BY created_at DESC, job_id DESC')
      .all() as Array<{ job_id: string }>
    return rows.map((row) => this.getJob(row.job_id))
  }

  cancelJob(jobId: string): DownloadJob {
    const job = this.getJob(jobId)
    if (['completed', 'failed', 'cancelled'].includes(job.status)) return job
    this.cancelled.add(jobId)
    const controller = this.abortControllers.get(jobId)
    if (controller) controller.abort()
    if (!ACTIVE_STATUSES.includes(job.status)) {
      const now = new Date().toISOString()
      this.db
        .prepare(
          `UPDATE download_jobs SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE job_id = ?`
        )
        .run(now, now, jobId)
    }
    return this.getJob(jobId)
  }

  resumeJob(jobId: string): DownloadJob {
    const job = this.getJob(jobId)
    if (!['failed', 'cancelled', 'paused', 'recovery_required'].includes(job.status)) {
      throw new DownloadManagerError(
        'JOB_NOT_RESUMABLE',
        `工作狀態 ${job.status} 不可續傳`
      )
    }
    this.cancelled.delete(jobId)
    const now = new Date().toISOString()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `UPDATE download_jobs
           SET status = 'queued', error = NULL, finished_at = NULL, updated_at = ?
           WHERE job_id = ?`
        )
        .run(now, jobId)
      this.db
        .prepare(
          `UPDATE download_job_items SET status = 'pending', error = NULL
           WHERE job_id = ? AND status NOT IN ('committed', 'skipped')`
        )
        .run(jobId)
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw err
    }
    if (this.autoStart) this.schedule()
    return this.getJob(jobId)
  }

  private schedule(): void {
    if (!this.autoStart) return
    while (this.active.size < this.maxConcurrency) {
      const rows = this.db
        .prepare(
          "SELECT job_id FROM download_jobs WHERE status = 'queued' ORDER BY created_at ASC, job_id ASC"
        )
        .all() as Array<{ job_id: string }>
      const next = rows.find((row) => !this.active.has(row.job_id))
      if (!next) break
      this.active.add(next.job_id)
      void this.runJob(next.job_id).finally(() => {
        this.active.delete(next.job_id)
        this.schedule()
      })
    }
  }

  private setJobStatus(jobId: string, status: DownloadJobStatus, extra?: {
    error?: string | null
    startedAt?: string | null
    finishedAt?: string | null
  }): void {
    const now = new Date().toISOString()
    const current = this.getJob(jobId)
    this.db
      .prepare(
        `UPDATE download_jobs
         SET status = ?, error = ?, started_at = ?, finished_at = ?, updated_at = ?
         WHERE job_id = ?`
      )
      .run(
        status,
        extra && 'error' in extra ? (extra.error ?? null) : current.error,
        extra && 'startedAt' in extra ? (extra.startedAt ?? null) : current.startedAt,
        extra && 'finishedAt' in extra ? (extra.finishedAt ?? null) : current.finishedAt,
        now,
        jobId
      )
  }

  private updateProgress(jobId: string, downloadedBytes: number, completedFiles: number): void {
    const now = new Date().toISOString()
    this.db
      .prepare(
        'UPDATE download_jobs SET downloaded_bytes = ?, completed_files = ?, updated_at = ? WHERE job_id = ?'
      )
      .run(downloadedBytes, completedFiles, now, jobId)
  }

  private updateItem(
    jobId: string,
    itemPath: string,
    patch: {
      status?: DownloadJobItem['status']
      downloadedBytes?: number
      actualSha256?: string | null
      error?: string | null
    }
  ): void {
    const current = this.db
      .prepare(
        'SELECT status, downloaded_bytes, actual_sha256, error FROM download_job_items WHERE job_id = ? AND path = ?'
      )
      .get(jobId, itemPath) as
      | { status: string; downloaded_bytes: number; actual_sha256: string | null; error: string | null }
      | undefined
    if (!current) return
    this.db
      .prepare(
        `UPDATE download_job_items
         SET status = ?, downloaded_bytes = ?, actual_sha256 = ?, error = ?
         WHERE job_id = ? AND path = ?`
      )
      .run(
        patch.status ?? current.status,
        patch.downloadedBytes ?? current.downloaded_bytes,
        patch.actualSha256 !== undefined ? patch.actualSha256 : current.actual_sha256,
        patch.error !== undefined ? patch.error : current.error,
        jobId,
        itemPath
      )
  }

  private resolveUrl(manifest: DownloadManifest, entryPath: string): string {
    const base = manifest.source?.url?.trim() ?? ''
    if (!/^https?:\/\//i.test(base)) {
      throw new DownloadManagerError(
        'UNSUPPORTED_SOURCE_URL',
        `不支援的來源 URL：${base || '缺少 source.url'}`
      )
    }
    const normalizedBase = base.endsWith('/') ? base : `${base}/`
    const encoded = entryPath
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/')
    return new URL(encoded, normalizedBase).toString()
  }

  private existingLockfile(datasetId: string, version: string): {
    path: string
    value: Record<string, unknown> | null
  } {
    const lockPath = path.join(this.dataRoot, 'lockfiles', datasetId, `${version}.json`)
    if (!existsSync(lockPath)) return { path: lockPath, value: null }
    try {
      return { path: lockPath, value: JSON.parse(readFileSync(lockPath, 'utf8')) as Record<string, unknown> }
    } catch {
      return { path: lockPath, value: null }
    }
  }

  private checkLegacyV1Conflict(job: DownloadJob): boolean {
    const lockfile = this.existingLockfile(job.datasetId, job.version)
    if (!lockfile.value) return false
    const version = lockfile.value.schema_version
    if (version === 2) return false
    if (version !== 1) {
      throw new DownloadManagerError('LOCKFILE_SCHEMA_UNSUPPORTED', '未知的 lockfile schema version')
    }
    const files = Array.isArray(lockfile.value.files)
      ? (lockfile.value.files as Array<Record<string, unknown>>)
      : []
    const byPath = new Map(files.map((file) => [String(file.path), file]))
    const rawRoot = path.join(this.dataRoot, 'raw', job.datasetId, job.version)
    for (const item of job.items) {
      const locked = byPath.get(item.path)
      const rawPath = path.join(rawRoot, ...item.path.split('/'))
      if (!locked || !existsSync(rawPath)) {
        throw new DownloadManagerError(
          'LEGACY_LOCKFILE_READ_ONLY',
          '既有 v1 lockfile 為唯讀 historical contract，不能新增下載；請使用新的 materialization 流程'
        )
      }
      const stat = statSync(rawPath)
      if (stat.size !== item.sizeBytes) {
        throw new DownloadManagerError(
          'LEGACY_LOCKFILE_READ_ONLY',
          '既有 v1 materialization 與目前選取內容不一致，不能修改 v1 lockfile'
        )
      }
    }
    return true
  }

  private async runJob(jobId: string): Promise<void> {
    const controller = new AbortController()
    this.abortControllers.set(jobId, controller)
    let job: DownloadJob | null = null
    try {
      if (this.cancelled.has(jobId)) {
        this.finishCancelled(jobId)
        return
      }
      job = this.getJob(jobId)
      const manifestPath = this.manifestPath(job.datasetId, job.version)
      const manifest = this.loadManifest(job.datasetId, job.version)
      const startedAt = new Date().toISOString()
      this.setJobStatus(jobId, 'preflight', { startedAt, error: null })
      const policy = this.sourceRegistry.evaluatePolicy(job.sourceKey, 'download')
      if (!policy.allowed) {
        throw new DownloadManagerError(
          'SOURCE_POLICY_DENIED',
          `來源政策不允許下載：${policy.reasons.join('、')}`
        )
      }
      const gate = this.checkLocalGate(job.datasetId, job.version, manifestPath)
      if (!gate.allowed) {
        throw new DownloadManagerError(
          'GOVERNANCE_DENIED',
          `治理閘門拒絕下載：${gate.reasons.join('、')}`
        )
      }
      const stagingDir = job.stagingDir
      mkdirSync(stagingDir, { recursive: true })
      const freeBytes = this.freeBytesProvider(this.dataRoot)
      if (freeBytes !== null && Number.isFinite(freeBytes) && freeBytes < job.totalBytes) {
        throw new DownloadManagerError(
          'INSUFFICIENT_DISK_SPACE',
          `磁碟空間不足：需要 ${job.totalBytes} bytes，剩餘 ${freeBytes} bytes`
        )
      }

      const legacyNoop = this.checkLegacyV1Conflict(job)
      if (legacyNoop) {
        for (const item of job.items) {
          this.updateItem(jobId, item.path, { status: 'skipped' })
        }
        this.updateProgress(jobId, job.totalBytes, job.totalFiles)
        rmSync(stagingDir, { recursive: true, force: true })
        this.setJobStatus(jobId, 'completed', {
          finishedAt: new Date().toISOString(),
          error: null
        })
        return
      }

      // Start downloading.
      this.setJobStatus(jobId, 'downloading')
      const manifestEntries = (manifest.entries ?? []).filter(
        (entry): entry is ManifestEntry & { path: string } => typeof entry.path === 'string'
      )
      const byPath = new Map(manifestEntries.map((entry) => [entry.path, entry]))
      const jobSourceKey = job.sourceKey
      let completedFiles = 0
      let downloadedBytes = 0
      for (const item of job.items) {
        if (this.cancelled.has(jobId)) {
          this.finishCancelled(jobId)
          return
        }
        const stagingPath = path.join(stagingDir, ...item.path.split('/'))
        const url = this.resolveUrl(manifest, item.path)
        const source = this.sourceRegistry.overview().sources.find((entry) => entry.key === jobSourceKey)
        const authHeaders =
          source?.accessMode === 'credentialed'
            ? this.sourceRegistry.authorizationHeadersForUrl(jobSourceKey, url)
            : {}
        if (source?.accessMode === 'credentialed' && Object.keys(authHeaders).length === 0) {
          throw new DownloadManagerError(
            'CREDENTIAL_REQUIRED',
            '受限來源需要已設定的憑證，且下載 URL 必須與來源 baseUrl 同源'
          )
        }
        this.updateItem(jobId, item.path, { status: 'downloading', error: null })
        const result = await this.downloadFile({
          url,
          stagingPath,
          expectedSize: item.sizeBytes,
          expectedSha256: item.sourceSha256,
          signal: controller.signal,
          ...(Object.keys(authHeaders).length > 0 ? { headers: authHeaders } : {}),
          onProgress: (bytes) => {
            this.updateItem(jobId, item.path, {
              status: 'downloading',
              downloadedBytes: bytes
            })
            this.updateProgress(jobId, downloadedBytes + bytes, completedFiles)
          }
        })
        if (this.cancelled.has(jobId)) {
          this.finishCancelled(jobId)
          return
        }
        if (result.sizeBytes !== item.sizeBytes) {
          throw new DownloadManagerError(
            'SIZE_MISMATCH',
            `檔案大小不符：${item.path}（預期 ${item.sizeBytes}，實際 ${result.sizeBytes}）`
          )
        }
        if (item.sourceSha256 && result.actualSha256 !== item.sourceSha256) {
          throw new DownloadManagerError(
            'CHECKSUM_MISMATCH',
            `SHA-256 不符：${item.path}`
          )
        }
        const actualSha = existsSync(stagingPath) ? sha256File(stagingPath) : result.actualSha256
        if (item.sourceSha256 && actualSha !== item.sourceSha256) {
          throw new DownloadManagerError('CHECKSUM_MISMATCH', `SHA-256 不符：${item.path}`)
        }
        this.updateItem(jobId, item.path, {
          status: 'verifying',
          downloadedBytes: item.sizeBytes,
          actualSha256: actualSha,
          error: null
        })
        completedFiles += 1
        downloadedBytes += item.sizeBytes
        this.updateProgress(jobId, downloadedBytes, completedFiles)
        // keep manifest entries variable used for dependencies below
        if (!byPath.has(item.path)) {
          throw new DownloadManagerError('ENTRY_NOT_FOUND', `manifest 缺少 ${item.path}`)
        }
      }

      // Inspect headers and required companions.
      this.setJobStatus(jobId, 'inspecting')
      const selectedSet = new Set(job.items.map((item) => item.path))
      for (const item of job.items) {
        const lower = item.path.toLowerCase()
        const ext = path.posix.extname(lower)
        const dir = path.posix.dirname(item.path)
        const base = item.path.slice(0, item.path.length - path.posix.extname(item.path).length)
        if (ext === '.vhdr') {
          for (const companionExt of ['.eeg', '.vmrk']) {
            const candidate = `${base}${companionExt}`
            if (byPath.has(candidate) && !selectedSet.has(candidate)) {
              throw new DownloadManagerError('MISSING_COMPANION', `缺少 BrainVision 配套檔：${candidate}`)
            }
          }
        }
        if (ext === '.set') {
          const candidate = `${base}.fdt`
          if (byPath.has(candidate) && !selectedSet.has(candidate)) {
            throw new DownloadManagerError('MISSING_COMPANION', `缺少 EEGLAB 配套檔：${candidate}`)
          }
        }
        void dir
        const stagingPath = path.join(stagingDir, ...item.path.split('/'))
        if (!existsSync(stagingPath)) {
          throw new DownloadManagerError('MISSING_STAGED_FILE', `staging 缺少檔案：${item.path}`)
        }
        const stat = statSync(stagingPath)
        if (stat.size === 0 && item.sizeBytes > 0) {
          throw new DownloadManagerError('INSPECTION_FAILED', `檔案為空：${item.path}`)
        }
      }

      // Commit per record group with a recovery journal.
      this.setJobStatus(jobId, 'committing')
      const rawRoot = path.join(this.dataRoot, 'raw', job.datasetId, job.version)
      const now = new Date().toISOString()
      const groups = new Map<string, DownloadJobItem[]>()
      for (const item of job.items) {
        const recordKey = recordKeyForPath(item.path, manifest, job.datasetId)
        const list = groups.get(recordKey)
        if (list) list.push(item)
        else groups.set(recordKey, [item])
      }
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.db.prepare('DELETE FROM download_commit_journal WHERE job_id = ?').run(jobId)
        const insertJournal = this.db.prepare(
          `INSERT INTO download_commit_journal (
            job_id, record_key, entry_path, staging_path, target_path, size_bytes,
            actual_sha256, state, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
        )
        for (const [recordKey, items] of groups) {
          for (const item of items) {
            const stagingPath = path.join(stagingDir, ...item.path.split('/'))
            const targetPath = path.join(rawRoot, ...item.path.split('/'))
            if (existsSync(targetPath)) {
              const existingHash = sha256File(targetPath)
              const stagedHash = sha256File(stagingPath)
              if (existingHash !== stagedHash) {
                throw new DownloadManagerError(
                  'EXISTING_FILE_CONFLICT',
                  `RAW 已存在不同內容檔案：${item.path}`
                )
              }
            }
            insertJournal.run(
              jobId,
              recordKey,
              item.path,
              stagingPath,
              targetPath,
              item.sizeBytes,
              item.actualSha256 ?? '',
              now
            )
          }
        }
        this.db.exec('COMMIT')
      } catch (err) {
        try {
          this.db.exec('COMMIT')
        } catch {
          /* ignore */
        }
        throw err
      }

      const journalRows = this.db
        .prepare(
          `SELECT record_key, entry_path, staging_path, target_path, state
           FROM download_commit_journal WHERE job_id = ? ORDER BY record_key, entry_path`
        )
        .all(jobId) as Array<{
        record_key: string
        entry_path: string
        staging_path: string
        target_path: string
        state: string
      }>
      let committedNow = 0
      for (const journal of journalRows) {
        if (this.cancelled.has(jobId)) {
          this.finishCancelled(jobId)
          return
        }
        const existingItem = job.items.find((item) => item.path === journal.entry_path)
        if (journal.state === 'committed' && existsSync(journal.target_path)) {
          this.updateItem(jobId, journal.entry_path, { status: 'committed' })
          continue
        }
        if (!existsSync(journal.staging_path)) {
          if (existsSync(journal.target_path)) {
            this.updateItem(jobId, journal.entry_path, { status: 'committed' })
            continue
          }
          throw new DownloadManagerError(
            'STAGING_FILE_MISSING',
            `找不到暫存檔案：${journal.entry_path}`
          )
        }
        const targetDir = path.dirname(journal.target_path)
        mkdirSync(targetDir, { recursive: true })
        const tmpPath = path.join(
          targetDir,
          `.${path.basename(journal.target_path)}.tmp-${jobId}-${randomUUID().slice(0, 8)}`
        )
        copyFileSync(journal.staging_path, tmpPath)
        renameSync(tmpPath, journal.target_path)
        rmSync(journal.staging_path, { force: true })
        const now = new Date().toISOString()
        this.db
          .prepare(
            `UPDATE download_commit_journal SET state = 'committed', updated_at = ?
             WHERE job_id = ? AND entry_path = ?`
          )
          .run(now, jobId, journal.entry_path)
        if (existingItem) {
          this.updateItem(jobId, journal.entry_path, {
            status: 'committed',
            actualSha256:
              existingItem.actualSha256 ?? sha256File(journal.target_path),
            error: null
          })
        }
        committedNow += 1
      }

      // Write lockfile v2 atomically.
      const lockfile = this.existingLockfile(job.datasetId, job.version)
      const existingFiles =
        lockfile.value && lockfile.value.schema_version === 2 && Array.isArray(lockfile.value.files)
          ? (lockfile.value.files as Array<Record<string, unknown>>)
          : []
      const existingSelection =
        lockfile.value && lockfile.value.schema_version === 2 && Array.isArray(lockfile.value.selection)
          ? (lockfile.value.selection as string[])
          : []
      const fileMap = new Map(existingFiles.map((file) => [String(file.path), file]))
      const committedAt = new Date().toISOString()
      for (const item of job.items) {
        const targetPath = path.join(rawRoot, ...item.path.split('/'))
        const actualSha = existsSync(targetPath)
          ? sha256File(targetPath)
          : (item.actualSha256 ?? '')
        const entry = byPath.get(item.path)
        fileMap.set(item.path, {
          path: item.path,
          size_bytes: item.sizeBytes,
          source_sha256: item.sourceSha256,
          source_hash_provided: item.sourceSha256 !== null,
          actual_sha256: actualSha,
          license_id: entry?.license_id ?? manifest.license?.id ?? null,
          group_id: `record:${recordKeyForPath(item.path, manifest, job.datasetId)}`,
          role: item.path.toLowerCase().endsWith('.dcm') ? 'primary' : undefined,
          committed_at: committedAt
        })
      }
      const selectionSet = new Set<string>([...existingSelection, ...job.selection])
      const lockPayload = {
        schema_version: 2,
        dataset_id: job.datasetId,
        version: job.version,
        manifest_sha256: sha256File(manifestPath),
        approval_sha256: (() => {
          const approvalPath = this.approvalPath(job.datasetId, job.version)
          return existsSync(approvalPath) ? sha256File(approvalPath) : null
        })(),
        selection: [...selectionSet].sort((a, b) => a.localeCompare(b)),
        completeness: fileMap.size >= manifestEntries.length ? 'complete' : 'partial',
        files: [...fileMap.values()].sort((a, b) =>
          String(a.path).localeCompare(String(b.path))
        ),
        created_at:
          lockfile.value && lockfile.value.schema_version === 2 && typeof lockfile.value.created_at === 'string'
            ? (lockfile.value.created_at as string)
            : committedAt,
        updated_at: committedAt
      }
      mkdirSync(path.dirname(lockfile.path), { recursive: true })
      const lockTmp = `${lockfile.path}.tmp-${jobId}-${randomUUID().slice(0, 8)}`
      writeFileSync(lockTmp, JSON.stringify(lockPayload, null, 2) + '\n', 'utf8')
      renameSync(lockTmp, lockfile.path)
      this.db.prepare('DELETE FROM download_commit_journal WHERE job_id = ?').run(jobId)
      rmSync(stagingDir, { recursive: true, force: true })

      const finalCompleted = job.items.length
      this.updateProgress(jobId, job.totalBytes, finalCompleted)
      this.setJobStatus(jobId, 'completed', {
        finishedAt: new Date().toISOString(),
        error: null
      })
      void committedNow
    } catch (err) {
      if (this.cancelled.has(jobId) || controller.signal.aborted) {
        this.finishCancelled(jobId)
        return
      }
      const message =
        err instanceof DownloadManagerError
          ? `${err.code}: ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err)
      if (job) {
        const failedItem = job.items.find((item) => item.status === 'downloading')
        if (failedItem) {
          this.updateItem(jobId, failedItem.path, { status: 'failed', error: message })
        }
      }
      this.setJobStatus(jobId, 'failed', {
        error: message,
        finishedAt: new Date().toISOString()
      })
    } finally {
      this.abortControllers.delete(jobId)
      if (this.cancelled.has(jobId)) this.cancelled.delete(jobId)
    }
  }

  private finishCancelled(jobId: string): void {
    this.setJobStatus(jobId, 'cancelled', {
      finishedAt: new Date().toISOString(),
      error: null
    })
  }

  async waitForJob(jobId: string, timeoutMs = 30000): Promise<DownloadJob> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const job = this.getJob(jobId)
      if (['completed', 'failed', 'cancelled', 'paused', 'recovery_required'].includes(job.status)) {
        return job
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new DownloadManagerError('TIMEOUT', `等待下載工作逾時：${jobId}`)
  }
}

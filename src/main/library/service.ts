import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { openSync, readSync, closeSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LineageService } from '../lineage/service'
import { QualityService } from '../quality/service'
import type {
  LibraryActivity,
  LibraryApproval,
  LibraryCatalog,
  LibraryCategory,
  LibraryFile,
  LibraryFileRole,
  LibraryHealth,
  LibraryPreviewKind,
  LibraryRecord,
  LibrarySourceFolder,
  LibraryTextPreview,
  QualityReport
} from '../../shared/types'

const SCHEMA_VERSION = 1
const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024

interface ManifestEntry {
  path?: string
  series_instance_uid?: string
  size_bytes?: number
  source_sha256?: string | null
  license_id?: string
}

interface LegacyManifest {
  schema_version?: number
  dataset_id?: string
  version?: string
  title?: string
  modality?: string
  tier?: string
  source?: { name?: string; url?: string; doi?: string | null }
  license?: { id?: string; url?: string; snapshot_path?: string; snapshot_sha256?: string; captured_at?: string }
  attribution?: string | null
  citation?: string | null
  notes?: string | null
  derivation?: unknown
  entries?: ManifestEntry[]
}

interface LegacyLockfile {
  schema_version?: number
  dataset_id?: string
  version?: string
  manifest_sha256?: string
  approval_sha256?: string
  files?: Array<{
    path?: string
    size_bytes?: number
    source_sha256?: string | null
    actual_sha256?: string | null
  }>
}

interface RegistryRow {
  migrated_at: string
}

function sha256File(filePath: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex')
  } catch {
    return null
  }
}

function readJson<T>(filePath: string): T | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

function formatOf(relativePath: string): string {
  const lower = relativePath.toLowerCase()
  if (lower.endsWith('.fif.gz')) return 'fif.gz'
  const idx = lower.lastIndexOf('.')
  return idx >= 0 ? lower.slice(idx + 1) : ''
}

function hasDicomMagic(filePath: string): boolean {
  try {
    const stat = statSync(filePath)
    if (!stat.isFile() || stat.size < 132) return false
    const fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(4)
    try {
      readSync(fd, buf, 0, 4, 128)
    } finally {
      closeSync(fd)
    }
    return buf.toString('latin1') === 'DICM'
  } catch {
    return false
  }
}

function classifyFile(relativePath: string, localPath: string | null): {
  category: LibraryCategory
  previewKind: LibraryPreviewKind
  role: LibraryFileRole
  format: string
} {
  const normalized = relativePath.replace(/\\/g, '/')
  const lower = normalized.toLowerCase()
  const ext = formatOf(normalized)
  const inEegDir = /(^|\/)eeg(\/|$)/i.test(normalized)
  const format = ext === 'edf' ? 'EDF' : ext === 'bdf' ? 'BDF' : ext === 'vhdr' ? 'BrainVision' : ext === 'set' ? 'EEGLAB' : ext === 'fif' || ext === 'fif.gz' ? 'FIF' : ext === 'dcm' ? 'DICOM' : ext.toUpperCase() || '未知'

  if (ext === 'edf' || ext === 'bdf' || ext === 'vhdr' || ext === 'fif' || ext === 'fif.gz' || ext === 'set') {
    return { category: 'eeg', previewKind: 'eeg', role: 'primary', format }
  }
  if (ext === 'eeg' || ext === 'vmrk' || ext === 'fdt' || ext === 'trg') {
    return { category: 'eeg', previewKind: 'unsupported', role: 'companion', format }
  }
  if (ext === 'dcm' || (localPath && hasDicomMagic(localPath))) {
    return { category: 'dicom', previewKind: 'dicom', role: 'primary', format: 'DICOM' }
  }
  if (inEegDir && (ext === 'tsv' || ext === 'csv' || ext === 'json')) {
    return {
      category: 'eeg',
      previewKind: ext === 'json' ? 'json' : 'table',
      role: 'sidecar',
      format
    }
  }
  if (ext === 'tsv' || ext === 'csv') {
    return { category: 'table', previewKind: 'table', role: 'document', format }
  }
  if (ext === 'json') {
    return { category: 'table', previewKind: 'json', role: 'document', format }
  }
  if (ext === 'md') {
    return { category: 'document', previewKind: 'markdown', role: 'document', format }
  }
  if (ext === 'txt' || ext === 'log' || ext === 'jsonl') {
    if (inEegDir) {
      return { category: 'eeg', previewKind: 'text', role: 'sidecar', format }
    }
    return { category: 'document', previewKind: 'text', role: 'document', format }
  }
  if (ext === 'pdf') {
    return { category: 'document', previewKind: 'unsupported', role: 'document', format }
  }
  if (
    lower === 'readme' ||
    lower.endsWith('/readme') ||
    lower === 'changes' ||
    lower.endsWith('/changes')
  ) {
    return { category: 'document', previewKind: 'text', role: 'document', format }
  }
  if (lower === '.gitattributes' || lower.endsWith('/.gitattributes')) {
    return { category: 'other', previewKind: 'text', role: 'other', format }
  }
  return { category: 'other', previewKind: 'unsupported', role: 'other', format }
}

function categoryPriority(category: LibraryCategory): number {
  switch (category) {
    case 'eeg':
      return 5
    case 'dicom':
      return 4
    case 'table':
      return 3
    case 'document':
      return 2
    default:
      return 1
  }
}

function recordKeyFor(
  relativePath: string,
  manifest: LegacyManifest,
  datasetId: string
): { key: string; label: string; secondaryLabel: string } {
  const parts = relativePath.split('/').filter(Boolean)
  if (manifest.derivation) {
    const source = manifest.derivation as { source?: { path?: string } } | null
    const sourcePath = typeof source?.source?.path === 'string' ? source.source.path : ''
    return {
      key: '__derived__',
      label: manifest.title?.trim() || datasetId,
      secondaryLabel: sourcePath || datasetId
    }
  }
  if (parts.length > 1 && /^S\d+$/i.test(parts[0] ?? '')) {
    return { key: parts[0] as string, label: parts[0] as string, secondaryLabel: '' }
  }
  const sub = relativePath.match(/(^|\/)(sub-[A-Za-z0-9]+)(\/|$)/)
  if (sub) {
    const id = sub[2] as string
    return { key: id, label: id, secondaryLabel: '' }
  }
  if (parts[0] === 'dicom' && parts.length > 2) {
    const dir = parts.slice(0, -1).join('/')
    return { key: dir, label: dir.replace(/^dicom\//, ''), secondaryLabel: '' }
  }
  if (parts.length > 1) {
    const top = parts[0] as string
    return { key: top, label: top, secondaryLabel: '' }
  }
  return { key: '_root', label: '資料集中繼資料', secondaryLabel: '' }
}

function mapAuditActivity(dataRoot: string, datasetId: string, version: string): LibraryActivity[] {
  const auditDir = path.join(dataRoot, 'audit')
  if (!existsSync(auditDir)) return []
  const entries: LibraryActivity[] = []
  let files: string[] = []
  try {
    files = readdirSync(auditDir).filter((name) => name.endsWith('.jsonl')).sort()
  } catch {
    return []
  }
  let seq = 0
  for (const file of files) {
    let lines: string[] = []
    try {
      lines = readFileSync(path.join(auditDir, file), 'utf8').split(/\r?\n/).filter(Boolean)
    } catch {
      continue
    }
    for (const line of lines) {
      let event: Record<string, unknown>
      try {
        event = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (event.dataset_id !== datasetId || event.version !== version) continue
      const kind = typeof event.event === 'string' ? event.event : 'event'
      const timestamp = typeof event.timestamp === 'string' ? event.timestamp : null
      let message = kind
      if (kind === 'gate_decision') {
        const action = typeof event.action === 'string' ? event.action : ''
        message = `Gate 檢查（${action}）：${event.allowed === true ? '允許' : '拒絕'}`
      } else if (kind === 'download_started') {
        message = '下載開始'
      } else if (kind === 'download_completed') {
        message = '下載完成'
      } else if (kind === 'materialize_failed') {
        message = '下載／物化失敗'
      } else if (kind === 'download_failed') {
        message = '下載失敗'
      }
      entries.push({
        id: `${datasetId}@${version}:audit:${seq++}`,
        timestamp,
        kind,
        message,
        ...(Array.isArray(event.reason_codes) && event.reason_codes.length > 0
          ? { detail: event.reason_codes.join('、') }
          : {})
      })
    }
  }
  entries.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''))
  return entries
}

export class LibraryService {
  readonly workspaceRoot: string
  readonly dataRoot: string
  readonly registryPath: string
  private readonly db: DatabaseSync
  private readonly lineageService: LineageService
  private readonly qualityService: QualityService

  constructor(
    workspaceRoot: string,
    dataRoot: string,
    lineageService?: LineageService,
    qualityService?: QualityService
  ) {
    this.workspaceRoot = path.resolve(workspaceRoot)
    this.dataRoot = path.resolve(dataRoot)
    const registryDir = path.join(this.dataRoot, 'registry')
    mkdirSync(registryDir, { recursive: true })
    this.registryPath = path.join(registryDir, 'registry.sqlite3')
    this.lineageService = lineageService ?? new LineageService(this.workspaceRoot, this.dataRoot)
    this.qualityService = qualityService ?? new QualityService(this.workspaceRoot, this.dataRoot)
    this.db = new DatabaseSync(this.registryPath)
    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS registry_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dataset_versions (
        dataset_id TEXT NOT NULL,
        version TEXT NOT NULL,
        manifest_sha256 TEXT,
        approval_sha256 TEXT,
        title TEXT NOT NULL,
        provider TEXT NOT NULL,
        source_url TEXT NOT NULL,
        source_doi TEXT,
        license_id TEXT NOT NULL,
        modality TEXT,
        tier TEXT,
        derived INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (dataset_id, version)
      );
      CREATE TABLE IF NOT EXISTS materializations (
        materialization_id TEXT PRIMARY KEY,
        dataset_id TEXT NOT NULL,
        version TEXT NOT NULL,
        origin TEXT NOT NULL,
        status TEXT NOT NULL,
        health TEXT NOT NULL,
        raw_path TEXT NOT NULL,
        lockfile_path TEXT NOT NULL,
        file_count INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        migrated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS records (
        record_id TEXT PRIMARY KEY,
        materialization_id TEXT NOT NULL,
        label TEXT NOT NULL,
        secondary_label TEXT NOT NULL,
        category TEXT NOT NULL,
        derived INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS files (
        file_id TEXT PRIMARY KEY,
        record_id TEXT NOT NULL,
        materialization_id TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        preview_kind TEXT NOT NULL,
        role TEXT NOT NULL,
        format TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        actual_sha256 TEXT,
        source_sha256 TEXT,
        present INTEGER NOT NULL,
        size_matches INTEGER NOT NULL,
        local_path TEXT,
        created_at TEXT,
        modified_at TEXT
      );
    `)
    const row = this.db
      .prepare('SELECT value FROM registry_meta WHERE key = ?')
      .get('schema_version') as { value?: string } | undefined
    if (!row) {
      this.db
        .prepare('INSERT INTO registry_meta (key, value) VALUES (?, ?)')
        .run('schema_version', String(SCHEMA_VERSION))
    }
  }

  private listActiveDatasets(): Array<{ datasetId: string; version: string }> {
    const root = path.join(this.workspaceRoot, 'datasets', 'manifests')
    if (!existsSync(root)) return []
    const result: Array<{ datasetId: string; version: string }> = []
    for (const datasetId of readdirSync(root).sort()) {
      const datasetDir = path.join(root, datasetId)
      try {
        if (!statSync(datasetDir).isDirectory()) continue
      } catch {
        continue
      }
      for (const file of readdirSync(datasetDir).sort()) {
        if (!file.endsWith('.json')) continue
        result.push({ datasetId, version: file.slice(0, -'.json'.length) })
      }
    }
    return result
  }

  private readApproval(datasetId: string, version: string): LibraryApproval {
    const approvalPath = path.join(
      this.workspaceRoot,
      'datasets',
      'approvals',
      datasetId,
      `${version}.json`
    )
    if (!existsSync(approvalPath)) {
      return {
        present: false,
        manifestSha256: null,
        approvalSha256: null,
        reviewedAt: null,
        reviewNote: null,
        approvedFor: {}
      }
    }
    const approval = readJson<Record<string, unknown>>(approvalPath)
    if (!approval) {
      return {
        present: false,
        manifestSha256: null,
        approvalSha256: null,
        reviewedAt: null,
        reviewNote: null,
        approvedFor: {}
      }
    }
    const approvedFor: Record<string, boolean> = {}
    if (approval.approved_for && typeof approval.approved_for === 'object') {
      for (const [key, value] of Object.entries(approval.approved_for as Record<string, unknown>)) {
        if (typeof value === 'boolean') approvedFor[key] = value
      }
    }
    return {
      present: true,
      manifestSha256: typeof approval.manifest_sha256 === 'string' ? approval.manifest_sha256 : null,
      approvalSha256: sha256File(approvalPath),
      reviewedAt: typeof approval.reviewed_at === 'string' ? approval.reviewed_at : null,
      reviewNote: typeof approval.review_note === 'string' ? approval.review_note : null,
      approvedFor
    }
  }

  private buildSource(datasetId: string, version: string): {
    source: LibrarySourceFolder | null
    warning: string | null
  } {
    const manifestPath = path.join(
      this.workspaceRoot,
      'datasets',
      'manifests',
      datasetId,
      `${version}.json`
    )
    const lockfilePath = path.join(
      this.dataRoot,
      'lockfiles',
      datasetId,
      `${version}.json`
    )
    const rawPath = path.join(this.dataRoot, 'raw', datasetId, version)
    if (!existsSync(manifestPath)) {
      return { source: null, warning: `找不到 manifest：${datasetId}@${version}` }
    }
    if (!existsSync(lockfilePath) && !existsSync(rawPath)) {
      return { source: null, warning: null }
    }
    const manifest = readJson<LegacyManifest>(manifestPath)
    if (!manifest) {
      return { source: null, warning: `manifest 無法解析：${datasetId}@${version}` }
    }
    const lockfile = existsSync(lockfilePath) ? readJson<LegacyLockfile>(lockfilePath) : null
    const approval = this.readApproval(datasetId, version)
    const manifestSha = sha256File(manifestPath)
    const lockStats = existsSync(lockfilePath) ? statSync(lockfilePath) : null
    const lockfileModifiedAt = lockStats ? lockStats.mtime.toISOString() : null

    const rawFiles: Array<{ relativePath: string; sizeBytes: number; sourceSha: string | null; actualSha: string | null }> = []
    let warning: string | null = null
    if (lockfile && Array.isArray(lockfile.files)) {
      for (const item of lockfile.files) {
        if (typeof item.path !== 'string') continue
        rawFiles.push({
          relativePath: item.path.replace(/\\/g, '/'),
          sizeBytes: typeof item.size_bytes === 'number' ? item.size_bytes : 0,
          sourceSha: typeof item.source_sha256 === 'string' ? item.source_sha256 : null,
          actualSha: typeof item.actual_sha256 === 'string' ? item.actual_sha256 : null
        })
      }
    } else if (existsSync(rawPath)) {
      warning = `${datasetId}@${version} 缺少 v1 lockfile，僅檢視磁碟檔案`
      const walk = (dir: string): void => {
        for (const name of readdirSync(dir).sort()) {
          const abs = path.join(dir, name)
          const stat = statSync(abs)
          if (stat.isDirectory()) walk(abs)
          else if (stat.isFile()) {
            rawFiles.push({
              relativePath: path.relative(rawPath, abs).split(path.sep).join('/'),
              sizeBytes: stat.size,
              sourceSha: null,
              actualSha: null
            })
          }
        }
      }
      walk(rawPath)
    }

    let anyMissing = false
    let anySizeMismatch = false
    const fileIdsByRecord = new Map<
      string,
      { label: string; secondaryLabel: string; files: LibraryFile[] }
    >()

    for (const item of rawFiles) {
      const absPath = path.join(rawPath, ...item.relativePath.split('/'))
      let present = false
      let sizeMatches = false
      let stat: ReturnType<typeof statSync> | null = null
      try {
        stat = statSync(absPath)
        present = stat.isFile()
        sizeMatches = present && stat.size === item.sizeBytes
      } catch {
        present = false
      }
      if (!present) anyMissing = true
      if (present && !sizeMatches) anySizeMismatch = true
      const localPath = present ? absPath : null
      const classified = classifyFile(item.relativePath, localPath)
      const key = recordKeyFor(item.relativePath, manifest, datasetId)
      const recordId = `${datasetId}@${version}:${key.key}`
      const file: LibraryFile = {
        id: `${datasetId}@${version}:${item.relativePath}`,
        relativePath: item.relativePath,
        name: path.posix.basename(item.relativePath),
        category: classified.category,
        previewKind: classified.previewKind,
        role: classified.role,
        format: classified.format,
        sizeBytes: item.sizeBytes,
        actualSha256: item.actualSha,
        sourceSha256: item.sourceSha,
        present,
        sizeMatches,
        localPath,
        createdAt: stat && stat.birthtimeMs > 0 ? stat.birthtime.toISOString() : null,
        modifiedAt: stat ? stat.mtime.toISOString() : null
      }
      const group = fileIdsByRecord.get(recordId)
      if (group) group.files.push(file)
      else {
        fileIdsByRecord.set(recordId, {
          label: key.label,
          secondaryLabel: key.secondaryLabel,
          files: [file]
        })
      }
    }

    const derived = Boolean(manifest.derivation)
    const records: LibraryRecord[] = [...fileIdsByRecord.entries()].map(([recordId, group]) => {
      const sortedFiles = [...group.files].sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      let category: LibraryCategory = 'other'
      let best = -1
      for (const file of sortedFiles) {
        const priority = categoryPriority(file.category)
        if (priority > best) {
          best = priority
          category = file.category
        }
      }
      return {
        id: recordId,
        label: group.label,
        secondaryLabel: group.secondaryLabel,
        category,
        derived,
        files: sortedFiles
      }
    })
    records.sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true, sensitivity: 'base' }))

    const health: LibraryHealth = anyMissing || anySizeMismatch ? 'mismatch' : 'unverified'
    const lockfileVersion =
      lockfile && typeof (lockfile as { schema_version?: unknown }).schema_version === 'number'
        ? (lockfile as { schema_version: number }).schema_version
        : null
    const lockfileCompleteness =
      lockfile && typeof (lockfile as { completeness?: unknown }).completeness === 'string'
        ? (lockfile as { completeness: string }).completeness
        : null
    const status =
      records.length === 0
        ? 'unavailable'
        : anyMissing || anySizeMismatch
          ? 'verify_failed'
          : lockfile
            ? lockfileVersion === 2 && lockfileCompleteness === 'partial'
              ? 'partial'
              : 'available'
            : 'partial'

    const materializationId = `legacy:${datasetId}@${version}`
    const existingRow = this.db
      .prepare('SELECT migrated_at FROM materializations WHERE materialization_id = ?')
      .get(materializationId) as RegistryRow | undefined
    const migratedAt = existingRow?.migrated_at ?? new Date().toISOString()
    const totalBytes = rawFiles.reduce((sum, file) => sum + file.sizeBytes, 0)
    const source: LibrarySourceFolder = {
      id: `${datasetId}@${version}`,
      datasetId,
      version,
      title: manifest.title?.trim() || `${datasetId}@${version}`,
      provider: manifest.source?.name?.trim() || '未知來源',
      sourceUrl: manifest.source?.url?.trim() || '',
      sourceDoi: manifest.source?.doi ?? null,
      licenseId: manifest.license?.id?.trim() || '未知',
      licenseUrl: manifest.license?.url?.trim() || '',
      licenseAttribution: manifest.attribution ?? null,
      licenseCitation: manifest.citation ?? null,
      tier: manifest.tier ?? null,
      modality: manifest.modality ?? null,
      derived,
      origin: 'legacy-v1',
      sourceRegistryStatus: 'legacy_unregistered',
      approval,
      materialization: {
        id: materializationId,
        status,
        health,
        rawPath,
        lockfilePath,
        lockfileModifiedAt,
        fileCount: rawFiles.length,
        totalBytes,
        migratedAt
      },
      records,
      activity: [
        {
          id: `${datasetId}@${version}:migration`,
          timestamp: migratedAt,
          kind: 'legacy_migrated',
          message: '既有 v1 資料登錄至本機 Registry（未重新下載）'
        },
        ...mapAuditActivity(this.dataRoot, datasetId, version)
      ],
      lineage: this.lineageService.query(datasetId, version),
      quality: this.qualityService.latestSummary(`${datasetId}@${version}`)
    }
    return { source, warning }
  }

  private persistSources(sources: LibrarySourceFolder[]): void {
    const now = new Date().toISOString()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec('DELETE FROM files; DELETE FROM records; DELETE FROM materializations;')
      const upsertVersion = this.db.prepare(`
        INSERT INTO dataset_versions (
          dataset_id, version, manifest_sha256, approval_sha256, title, provider, source_url,
          source_doi, license_id, modality, tier, derived, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dataset_id, version) DO UPDATE SET
          manifest_sha256 = excluded.manifest_sha256,
          approval_sha256 = excluded.approval_sha256,
          title = excluded.title,
          provider = excluded.provider,
          source_url = excluded.source_url,
          source_doi = excluded.source_doi,
          license_id = excluded.license_id,
          modality = excluded.modality,
          tier = excluded.tier,
          derived = excluded.derived,
          updated_at = excluded.updated_at
      `)
      const insertMaterialization = this.db.prepare(`
        INSERT INTO materializations (
          materialization_id, dataset_id, version, origin, status, health,
          raw_path, lockfile_path, file_count, total_bytes, migrated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const insertRecord = this.db.prepare(`
        INSERT INTO records (
          record_id, materialization_id, label, secondary_label, category, derived
        ) VALUES (?, ?, ?, ?, ?, ?)
      `)
      const insertFile = this.db.prepare(`
        INSERT INTO files (
          file_id, record_id, materialization_id, relative_path, name, category, preview_kind,
          role, format, size_bytes, actual_sha256, source_sha256, present, size_matches,
          local_path, created_at, modified_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const source of sources) {
        upsertVersion.run(
          source.datasetId,
          source.version,
          source.approval.manifestSha256,
          source.approval.approvalSha256,
          source.title,
          source.provider,
          source.sourceUrl,
          source.sourceDoi,
          source.licenseId,
          source.modality,
          source.tier,
          source.derived ? 1 : 0,
          now
        )
        const m = source.materialization
        insertMaterialization.run(
          m.id,
          source.datasetId,
          source.version,
          source.origin,
          m.status,
          m.health,
          m.rawPath,
          m.lockfilePath,
          m.fileCount,
          m.totalBytes,
          m.migratedAt
        )
        for (const record of source.records) {
          insertRecord.run(
            record.id,
            m.id,
            record.label,
            record.secondaryLabel,
            record.category,
            record.derived ? 1 : 0
          )
          for (const file of record.files) {
            insertFile.run(
              file.id,
              record.id,
              m.id,
              file.relativePath,
              file.name,
              file.category,
              file.previewKind,
              file.role,
              file.format,
              file.sizeBytes,
              file.actualSha256,
              file.sourceSha256,
              file.present ? 1 : 0,
              file.sizeMatches ? 1 : 0,
              file.localPath,
              file.createdAt,
              file.modifiedAt
            )
          }
        }
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure */
      }
      throw err
    }
  }

  catalog(): LibraryCatalog {
    const warnings: string[] = []
    const sources: LibrarySourceFolder[] = []
    for (const { datasetId, version } of this.listActiveDatasets()) {
      const built = this.buildSource(datasetId, version)
      if (built.warning) warnings.push(built.warning)
      if (built.source) sources.push(built.source)
    }
    sources.sort((a, b) => a.id.localeCompare(b.id))
    this.persistSources(sources)
    return {
      generatedAt: new Date().toISOString(),
      workspaceRoot: this.workspaceRoot,
      dataRoot: this.dataRoot,
      registryPath: this.registryPath,
      sources,
      warnings
    }
  }

  readText(input: { sourceId: string; relativePath: string }): LibraryTextPreview {
    const catalog = this.catalog()
    const source = catalog.sources.find((item) => item.id === input.sourceId)
    if (!source) throw new Error(`找不到資料來源：${input.sourceId}`)
    const normalized = input.relativePath.replace(/\\/g, '/')
    let target: LibraryFile | null = null
    for (const record of source.records) {
      const found = record.files.find((file) => file.relativePath === normalized)
      if (found) {
        target = found
        break
      }
    }
    if (!target) throw new Error(`找不到檔案：${normalized}`)
    if (!target.present || !target.localPath) throw new Error('本機檔案不存在或尚未下載')
    const resolved = path.resolve(target.localPath)
    const rawRoot = path.resolve(source.materialization.rawPath)
    if (!resolved.startsWith(`${rawRoot}${path.sep}`)) {
      throw new Error('檔案路徑超出資料目錄')
    }
    const stat = statSync(resolved)
    const toRead = Math.min(stat.size, MAX_TEXT_PREVIEW_BYTES)
    const buffer = Buffer.alloc(toRead)
    const fd = openSync(resolved, 'r')
    try {
      readSync(fd, buffer, 0, toRead, 0)
    } finally {
      closeSync(fd)
    }
    return {
      sourceId: source.id,
      relativePath: target.relativePath,
      name: target.name,
      sizeBytes: stat.size,
      truncated: stat.size > toRead,
      content: buffer.toString('utf8')
    }
  }

  inspectQuality(sourceId: string, verifyHashes = false): QualityReport {
    return this.qualityService.inspect(sourceId, { verifyHashes })
  }

  qualityReport(sourceId: string): QualityReport | null {
    return this.qualityService.latestReport(sourceId)
  }
}

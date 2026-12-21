import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  QualityCheck,
  QualityFileReport,
  QualityOverallStatus,
  QualityReport,
  QualityReportSummary,
  QualityStatus
} from '../../shared/types'

interface ManifestEntry {
  path?: string
  size_bytes?: number
  source_sha256?: string | null
  license_id?: string | null
}

interface QualityManifest {
  schema_version?: number
  dataset_id?: string
  version?: string
  title?: string
  modality?: string
  tier?: string
  source?: { name?: string; url?: string; doi?: string | null }
  license?: {
    id?: string
    url?: string
    snapshot_path?: string
    snapshot_sha256?: string
    captured_at?: string
  }
  license_verified?: boolean
  attribution?: string | null
  citation?: string | null
  derivation?: {
    source?: { dataset_id?: string; version?: string; path?: string; sha256?: string }
    converter?: { name?: string; version?: string; options?: Record<string, unknown> | null }
    outputs?: Array<{ path?: string; sha256?: string }>
  } | null
  entries?: ManifestEntry[]
}

interface QualityApproval {
  manifest_sha256?: string | null
  license_snapshot_sha256?: string | null
  approved_for?: Record<string, boolean>
  reviewed_at?: string | null
}

interface LockfileFile {
  path?: string
  size_bytes?: number
  source_sha256?: string | null
  actual_sha256?: string | null
}

interface QualityLockfile {
  schema_version?: number
  dataset_id?: string
  version?: string
  manifest_sha256?: string | null
  approval_sha256?: string | null
  completeness?: string
  files?: LockfileFile[]
}

interface ExpectedFile {
  path: string
  format: string
  expectedSizeBytes: number | null
  manifestSha256: string | null
  lockedActualSha256: string | null
  licenseId: string | null
  inManifest: boolean
  inLockfile: boolean
}

interface FileState {
  expected: ExpectedFile
  absPath: string
  exists: boolean
  sizeBytes: number
  actualShaCache: string | null | undefined
}

interface StoredReportRow {
  report_json: string
}

interface SummaryRow {
  report_id: string
  source_id: string
  dataset_id: string
  version: string
  generated_at: string
  status: QualityOverallStatus
  completeness: QualityReport['completeness']
  verify_hashes: number
  passed: number
  warnings: number
  failed: number
}

function sha256Bytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function sha256File(filePath: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex')
  } catch {
    return null
  }
}

function readJson<T>(filePath: string): { ok: true; value: T } | { ok: false; reason: string } {
  try {
    return { ok: true, value: JSON.parse(readFileSync(filePath, 'utf8')) as T }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'JSON 無法解析' }
  }
}

function readHead(filePath: string, maxBytes: number): Buffer | null {
  try {
    const fd = openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(maxBytes)
      const read = readSync(fd, buf, 0, maxBytes, 0)
      return buf.subarray(0, read)
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

function isSafeRelativePath(value: string): boolean {
  if (typeof value !== 'string' || value.trim() === '') return false
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) return false
  const normalized = value.replace(/\\/g, '/')
  return normalized.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

function formatOf(relativePath: string): string {
  const lower = relativePath.toLowerCase()
  if (lower.endsWith('.fif.gz')) return 'FIF.GZ'
  const base = lower.split('/').pop() ?? lower
  const idx = base.lastIndexOf('.')
  if (idx < 0) return 'TEXT'
  const ext = base.slice(idx + 1)
  switch (ext) {
    case 'edf':
      return 'EDF'
    case 'bdf':
      return 'BDF'
    case 'vhdr':
      return 'BrainVision Header'
    case 'vmrk':
      return 'BrainVision Marker'
    case 'eeg':
      return 'BrainVision EEG'
    case 'set':
      return 'EEGLAB SET'
    case 'fdt':
      return 'EEGLAB FDT'
    case 'fif':
    case 'gz':
      return 'FIF'
    case 'dcm':
    case 'dicom':
      return 'DICOM'
    case 'json':
    case 'jsonl':
      return 'JSON'
    case 'tsv':
      return 'TSV'
    case 'csv':
      return 'CSV'
    case 'md':
      return 'Markdown'
    case 'txt':
    case 'log':
    case 'readme':
    case 'changes':
      return 'TEXT'
    case 'pdf':
      return 'PDF'
    default:
      return ext.toUpperCase()
  }
}

function worstCheckStatus(checks: QualityCheck[]): QualityStatus {
  if (checks.some((check) => check.status === 'fail')) return 'fail'
  if (checks.some((check) => check.status === 'warning')) return 'warning'
  if (checks.some((check) => check.status === 'pass')) return 'pass'
  if (checks.length > 0) return 'skipped'
  return 'skipped'
}

function overallStatus(checks: QualityCheck[]): QualityOverallStatus {
  if (checks.some((check) => check.status === 'fail')) return 'failed'
  if (checks.some((check) => check.status === 'warning')) return 'warnings'
  return 'ok'
}

function check(
  id: string,
  category: QualityCheck['category'],
  name: string,
  status: QualityStatus,
  message: string
): QualityCheck {
  return { id, category, name, status, message }
}

function isBidsPrimaryEeg(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  if (!/(^|\/)sub-[^/]+\//.test(normalized)) return false
  const base = normalized.split('/').pop()?.toLowerCase() ?? ''
  return /_(eeg|ieeg)\.(edf|set|vhdr|fif|fif\.gz)$/.test(base)
}

function bidsSidecarPath(filePath: string): string {
  const idx = filePath.lastIndexOf('.')
  // Keep `.fif.gz` composite extension.
  const base = filePath.toLowerCase().endsWith('.fif.gz')
    ? filePath.slice(0, -'.fif.gz'.length)
    : idx >= 0
      ? filePath.slice(0, idx)
      : filePath
  return `${base}.json`
}

export class QualityService {
  readonly workspaceRoot: string
  readonly dataRoot: string
  readonly registryPath: string
  private readonly db: DatabaseSync

  constructor(workspaceRoot: string, dataRoot: string) {
    this.workspaceRoot = path.resolve(workspaceRoot)
    this.dataRoot = path.resolve(dataRoot)
    const registryDir = path.join(this.dataRoot, 'registry')
    mkdirSync(registryDir, { recursive: true })
    this.registryPath = path.join(registryDir, 'registry.sqlite3')
    this.db = new DatabaseSync(this.registryPath)
    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS quality_reports (
        report_id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        dataset_id TEXT NOT NULL,
        version TEXT NOT NULL,
        generated_at TEXT NOT NULL,
        status TEXT NOT NULL,
        completeness TEXT NOT NULL,
        verify_hashes INTEGER NOT NULL,
        passed INTEGER NOT NULL,
        warnings INTEGER NOT NULL,
        failed INTEGER NOT NULL,
        report_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS quality_reports_source_idx
        ON quality_reports(source_id, generated_at DESC);
    `)
  }

  private parseSourceId(sourceId: string): { datasetId: string; version: string } {
    const separator = sourceId.lastIndexOf('@')
    if (separator <= 0 || separator === sourceId.length - 1) {
      throw new Error(`無效的資料來源 ID：${sourceId}`)
    }
    return {
      datasetId: sourceId.slice(0, separator),
      version: sourceId.slice(separator + 1)
    }
  }

  private getExpectedHash(state: FileState): string | null {
    return state.expected.manifestSha256 ?? state.expected.lockedActualSha256
  }

  private computeHash(state: FileState): string | null {
    if (state.actualShaCache !== undefined) return state.actualShaCache
    state.actualShaCache = state.exists ? sha256File(state.absPath) : null
    return state.actualShaCache
  }

  private inspectFileFormat(state: FileState): QualityCheck {
    const { path: relativePath, format } = state.expected
    const lower = relativePath.toLowerCase()
    const base = check('file-format', 'format', '檔案格式', 'pass', `${format} 格式有效`)
    if (!state.exists) {
      return { ...base, status: 'skipped', message: '檔案不存在，略過格式檢查' }
    }
    if (state.sizeBytes === 0) {
      return { ...base, status: 'warning', message: '檔案為空（0 bytes）' }
    }
    if (lower.endsWith('.edf') || lower.endsWith('.bdf')) {
      if (state.sizeBytes < 256) {
        return { ...base, status: 'fail', message: `${format} 檔案小於 256 bytes 標頭` }
      }
      const head = readHead(state.absPath, 256)
      if (!head || head.length < 256) {
        return { ...base, status: 'fail', message: `無法讀取 ${format} 標頭` }
      }
      const signalText = head.subarray(252, 256).toString('latin1').trim()
      const signals = /^\d+$/.test(signalText) ? Number.parseInt(signalText, 10) : Number.NaN
      if (!Number.isFinite(signals) || signals <= 0) {
        return { ...base, status: 'fail', message: `${format} 訊號數欄位無效` }
      }
      const headerBytes = 256 + 256 * signals
      if (state.sizeBytes < headerBytes) {
        return {
          ...base,
          status: 'fail',
          message: `${format} 標頭長度 ${headerBytes} bytes 超過檔案大小 ${state.sizeBytes} bytes`
        }
      }
      return { ...base, message: `${format} 標頭有效（${signals} 個訊號）` }
    }
    if (lower.endsWith('.dcm') || lower.endsWith('.dicom')) {
      if (state.sizeBytes < 132) {
        return { ...base, status: 'fail', message: 'DICOM 檔案小於 132 bytes 前導標頭' }
      }
      const head = readHead(state.absPath, 132)
      const magic = head ? head.subarray(128, 132).toString('latin1') : ''
      if (magic !== 'DICM') {
        return { ...base, status: 'fail', message: 'DICOM 檔案缺少 DICM 標記' }
      }
      return { ...base, message: 'DICOM 前導與 DICM 標記有效' }
    }
    if (lower.endsWith('.json')) {
      if (state.sizeBytes > 10 * 1024 * 1024) {
        return { ...base, status: 'skipped', message: 'JSON 檔案過大，略過解析檢查' }
      }
      const parsed = readJson<unknown>(state.absPath)
      if (!parsed.ok) {
        return { ...base, status: 'fail', message: 'JSON 無法解析' }
      }
      return { ...base, message: 'JSON 格式有效' }
    }
    if (lower.endsWith('.jsonl')) {
      const text = readFileSync(state.absPath, 'utf8')
      const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
      if (lines.length === 0) {
        return { ...base, status: 'warning', message: 'JSONL 檔案沒有資料列' }
      }
      try {
        for (const line of lines) JSON.parse(line)
      } catch {
        return { ...base, status: 'fail', message: 'JSONL 含有無法解析的資料列' }
      }
      return { ...base, message: 'JSONL 格式有效' }
    }
    if (lower.endsWith('.vhdr')) {
      const head = readHead(state.absPath, 512)?.toString('utf8') ?? ''
      if (!head.includes('Brain Vision Data Exchange Header File')) {
        return { ...base, status: 'warning', message: 'BrainVision header 標記不符' }
      }
      return { ...base, message: 'BrainVision header 標記有效' }
    }
    if (lower.endsWith('.vmrk')) {
      const head = readHead(state.absPath, 512)?.toString('utf8') ?? ''
      if (!head.includes('Brain Vision Data Exchange Marker File')) {
        return { ...base, status: 'warning', message: 'BrainVision marker 標記不符' }
      }
      return { ...base, message: 'BrainVision marker 標記有效' }
    }
    if (lower.endsWith('.set')) {
      const head = readHead(state.absPath, 64)
      if (!head) {
        return { ...base, status: 'fail', message: '無法讀取 EEGLAB .set 檔案' }
      }
      const matlab = head.toString('latin1').startsWith('MATLAB')
      const hdf5 = head.subarray(0, 8).equals(Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]))
      if (!matlab && !hdf5) {
        return { ...base, status: 'warning', message: '無法辨識 EEGLAB .set 檔頭' }
      }
      return { ...base, message: 'EEGLAB .set 檔頭可辨識' }
    }
    if (lower.endsWith('.eeg') || lower.endsWith('.fdt')) {
      return { ...base, status: 'skipped', message: '二進位配套檔，格式由主檔描述' }
    }
    if (lower.endsWith('.tsv')) {
      const head = readHead(state.absPath, 4096)?.toString('utf8') ?? ''
      const firstLine = head.split(/\r?\n/)[0] ?? ''
      if (firstLine.trim() === '') {
        return { ...base, status: 'warning', message: 'TSV 檔案沒有標題列' }
      }
      if (!firstLine.includes('\t')) {
        return { ...base, status: 'warning', message: 'TSV 首行未含 tab 分隔' }
      }
      return { ...base, message: 'TSV 分隔格式有效' }
    }
    if (lower.endsWith('.csv')) {
      const head = readHead(state.absPath, 4096)?.toString('utf8') ?? ''
      const firstLine = head.split(/\r?\n/)[0] ?? ''
      if (!firstLine.includes(',')) {
        return { ...base, status: 'warning', message: 'CSV 首行未含逗號分隔' }
      }
      return { ...base, message: 'CSV 分隔格式有效' }
    }
    if (lower.endsWith('.pdf')) {
      const head = readHead(state.absPath, 5)?.toString('latin1') ?? ''
      if (head !== '%PDF-') {
        return { ...base, status: 'warning', message: 'PDF 檔頭標記不符' }
      }
      return { ...base, message: 'PDF 檔頭有效' }
    }
    // Plain text, README, CHANGES, .gitattributes and unknown text-like files.
    const head = readHead(state.absPath, 8192)
    if (!head) {
      return { ...base, status: 'fail', message: '無法讀取檔案內容' }
    }
    if (head.includes(0)) {
      return { ...base, status: 'fail', message: '文字檔含有 NUL byte' }
    }
    return { ...base, message: '文字內容可讀' }
  }

  private inspectFileCompanions(
    state: FileState,
    expectedByLowerPath: Map<string, ExpectedFile>,
    stateByLowerPath: Map<string, FileState>
  ): QualityCheck | null {
    const lower = state.expected.path.toLowerCase()
    const isVhdr = lower.endsWith('.vhdr')
    const isVmrk = lower.endsWith('.vmrk')
    const isEeg = lower.endsWith('.eeg')
    const isSet = lower.endsWith('.set')
    const isFdt = lower.endsWith('.fdt')
    if (!isVhdr && !isVmrk && !isEeg && !isSet && !isFdt) return null

    if (isSet || isFdt) {
      const basePath = state.expected.path.replace(/\.(set|fdt)$/i, '')
      const setPath = `${basePath}${state.expected.path.slice(basePath.length)}`
      const lowerSet = setPath.toLowerCase()
      const setBase = lowerSet.endsWith('.set') ? lowerSet.slice(0, -4) : lowerSet.slice(0, -4)
      const setCandidate = `${setBase}.set`
      const fdtCandidate = `${setBase}.fdt`
      const hasSet = expectedByLowerPath.has(setCandidate)
      const hasFdt = expectedByLowerPath.has(fdtCandidate)
      if (!hasSet && !hasFdt) {
        return check(
          'file-companions',
          'companions',
          '配套檔',
          'skipped',
          '無同目錄 EEGLAB .set/.fdt 配套需求'
        )
      }
      const missing: string[] = []
      if (hasSet && !expectedByLowerPath.get(setCandidate)?.inManifest) missing.push('manifest 未列 .set')
      if (hasFdt && !expectedByLowerPath.get(fdtCandidate)?.inManifest) missing.push('manifest 未列 .fdt')
      const setState = stateByLowerPath.get(setCandidate)
      const fdtState = stateByLowerPath.get(fdtCandidate)
      if (hasFdt && fdtState && !fdtState.exists) missing.push('本機缺少 .fdt')
      if (hasSet && setState && !setState.exists) missing.push('本機缺少 .set')
      if (missing.length > 0) {
        return check(
          'file-companions',
          'companions',
          '配套檔',
          'fail',
          `EEGLAB 配套檔不完整：${missing.join('、')}`
        )
      }
      return check(
        'file-companions',
        'companions',
        '配套檔',
        'pass',
        hasFdt ? 'EEGLAB .set/.fdt 配套檔完整' : '使用內嵌資料的 EEGLAB .set（無外部 .fdt）'
      )
    }

    const basePath = state.expected.path.replace(/\.(vhdr|vmrk|eeg)$/i, '')
    const vhdrLower = `${basePath}.vhdr`.toLowerCase()
    const vmrkLower = `${basePath}.vmrk`.toLowerCase()
    const eegLower = `${basePath}.eeg`.toLowerCase()
    const hasTrio = expectedByLowerPath.has(vhdrLower) || expectedByLowerPath.has(vmrkLower) || expectedByLowerPath.has(eegLower)
    if (!hasTrio) {
      return check(
        'file-companions',
        'companions',
        '配套檔',
        'skipped',
        '無同目錄 BrainVision 配套需求'
      )
    }
    const missing: string[] = []
    const vhdrState = stateByLowerPath.get(vhdrLower)
    const vmrkState = stateByLowerPath.get(vmrkLower)
    const eegState = stateByLowerPath.get(eegLower)
    if (!vhdrState) missing.push('缺少 .vhdr')
    else {
      if (!vhdrState.expected.inManifest) missing.push('manifest 未列 .vhdr')
      if (!vhdrState.exists) missing.push('本機缺少 .vhdr')
    }
    if (!vmrkState) missing.push('缺少 .vmrk')
    else {
      if (!vmrkState.expected.inManifest) missing.push('manifest 未列 .vmrk')
      if (!vmrkState.exists) missing.push('本機缺少 .vmrk')
    }
    if (!eegState) missing.push('缺少 .eeg')
    else {
      if (!eegState.expected.inManifest) missing.push('manifest 未列 .eeg')
      if (!eegState.exists) missing.push('本機缺少 .eeg')
    }
    if (missing.length > 0) {
      return check(
        'file-companions',
        'companions',
        '配套檔',
        'fail',
        `BrainVision 配套檔不完整：${missing.join('、')}`
      )
    }
    return check('file-companions', 'companions', '配套檔', 'pass', 'BrainVision .vhdr/.vmrk/.eeg 配套檔完整')
  }

  inspect(sourceId: string, options: { verifyHashes?: boolean } = {}): QualityReport {
    const verifyHashes = options.verifyHashes === true
    const { datasetId, version } = this.parseSourceId(sourceId)
    const manifestPath = path.join(
      this.workspaceRoot,
      'datasets',
      'manifests',
      datasetId,
      `${version}.json`
    )
    const rawRoot = path.join(this.dataRoot, 'raw', datasetId, version)
    const lockfilePath = path.join(this.dataRoot, 'lockfiles', datasetId, `${version}.json`)
    if (!existsSync(manifestPath) || (!existsSync(rawRoot) && !existsSync(lockfilePath))) {
      throw new Error(`找不到資料來源：${sourceId}`)
    }

    const manifestResult = readJson<QualityManifest>(manifestPath)
    if (!manifestResult.ok) {
      throw new Error(`manifest 無法解析：${sourceId}`)
    }
    const manifest = manifestResult.value
    const manifestSha = sha256File(manifestPath)
    const rawEntries = Array.isArray(manifest.entries) ? manifest.entries : []
    const manifestEntries = rawEntries.filter(
      (entry): entry is ManifestEntry & { path: string } =>
        typeof entry === 'object' && entry !== null && typeof entry.path === 'string'
    )

    let lockfile: QualityLockfile | null = null
    let lockfileParseError: string | null = null
    if (existsSync(lockfilePath)) {
      const parsed = readJson<QualityLockfile>(lockfilePath)
      if (parsed.ok && parsed.value && typeof parsed.value === 'object') {
        lockfile = parsed.value
      } else {
        lockfileParseError = parsed.ok ? 'lockfile 內容不是物件' : parsed.reason
      }
    }
    const lockfileFiles = Array.isArray(lockfile?.files)
      ? lockfile.files.filter(
          (entry): entry is LockfileFile & { path: string } =>
            typeof entry === 'object' && entry !== null && typeof entry.path === 'string'
        )
      : []
    const lockfileSchema = typeof lockfile?.schema_version === 'number' ? lockfile.schema_version : null
    const lockfileCompleteness =
      typeof lockfile?.completeness === 'string' ? lockfile.completeness : null
    const isPartialLockfile = lockfileSchema === 2 && lockfileCompleteness === 'partial'

    const manifestByPath = new Map(manifestEntries.map((entry) => [entry.path.replace(/\\/g, '/'), entry]))
    const lockByPath = new Map(
      lockfileFiles.map((entry) => [entry.path.replace(/\\/g, '/'), entry])
    )

    let expectedPaths: string[]
    if (isPartialLockfile) {
      expectedPaths = [...new Set([...lockByPath.keys()])]
    } else if (manifestByPath.size > 0) {
      expectedPaths = [...manifestByPath.keys()]
      for (const lockPath of lockByPath.keys()) {
        if (!manifestByPath.has(lockPath)) expectedPaths.push(lockPath)
      }
    } else {
      expectedPaths = [...lockByPath.keys()]
    }
    expectedPaths = [...new Set(expectedPaths)].sort((a, b) => a.localeCompare(b))

    const fileStates: FileState[] = expectedPaths.map((relativePath) => {
      const manifestEntry = manifestByPath.get(relativePath)
      const lockEntry = lockByPath.get(relativePath)
      const expected: ExpectedFile = {
        path: relativePath,
        format: formatOf(relativePath),
        expectedSizeBytes:
          typeof manifestEntry?.size_bytes === 'number'
            ? manifestEntry.size_bytes
            : typeof lockEntry?.size_bytes === 'number'
              ? lockEntry.size_bytes
              : null,
        manifestSha256:
          typeof manifestEntry?.source_sha256 === 'string' ? manifestEntry.source_sha256 : null,
        lockedActualSha256:
          typeof lockEntry?.actual_sha256 === 'string' ? lockEntry.actual_sha256 : null,
        licenseId:
          typeof manifestEntry?.license_id === 'string'
            ? manifestEntry.license_id
            : manifest.license?.id ?? null,
        inManifest: Boolean(manifestEntry),
        inLockfile: Boolean(lockEntry)
      }
      const safePath = isSafeRelativePath(relativePath)
      const absPath = safePath ? path.join(rawRoot, ...relativePath.split('/')) : rawRoot
      let exists = false
      let sizeBytes = 0
      if (safePath) {
        try {
          const stat = statSync(absPath)
          exists = stat.isFile()
          sizeBytes = exists ? stat.size : 0
        } catch {
          exists = false
        }
      }
      return {
        expected,
        absPath,
        exists,
        sizeBytes,
        actualShaCache: undefined
      }
    })

    const stateByLowerPath = new Map(
      fileStates.map((state) => [state.expected.path.toLowerCase(), state])
    )
    const expectedByLowerPath = new Map(
      fileStates.map((state) => [state.expected.path.toLowerCase(), state.expected])
    )

    const datasetChecks: QualityCheck[] = []

    // -- Integrity --------------------------------------------------------
    datasetChecks.push(
      check(
        'integrity-manifest',
        'integrity',
        'Manifest 與預期檔案',
        rawEntries.length > 0 ? 'pass' : 'fail',
        rawEntries.length > 0
          ? `manifest 列出 ${rawEntries.length} 個檔案`
          : 'manifest 未列出任何檔案項目'
      )
    )
    const invalidPaths = manifestEntries
      .map((entry) => entry.path)
      .filter((entryPath) => !isSafeRelativePath(entryPath))
    const duplicatePaths =
      manifestEntries.length - new Set(manifestEntries.map((entry) => entry.path)).size
    if (invalidPaths.length > 0 || duplicatePaths > 0) {
      datasetChecks.push(
        check(
          'integrity-paths',
          'integrity',
          '檔案路徑安全性',
          'fail',
          [
            invalidPaths.length > 0 ? `${invalidPaths.length} 個不安全或無效路徑` : null,
            duplicatePaths > 0 ? `${duplicatePaths} 個重複路徑` : null
          ]
            .filter(Boolean)
            .join('；')
        )
      )
    } else {
      datasetChecks.push(
        check('integrity-paths', 'integrity', '檔案路徑安全性', 'pass', '所有 manifest 路徑皆為安全相對路徑')
      )
    }

    if (lockfileParseError) {
      datasetChecks.push(
        check(
          'integrity-lockfile',
          'integrity',
          'Lockfile 狀態',
          'fail',
          `lockfile 無法解析：${lockfileParseError}`
        )
      )
    } else if (!lockfile) {
      datasetChecks.push(
        check(
          'integrity-lockfile',
          'integrity',
          'Lockfile 狀態',
          'warning',
          '缺少 lockfile，僅依 manifest 與磁碟檔案進行檢查'
        )
      )
    } else if (lockfileSchema !== 1 && lockfileSchema !== 2) {
      datasetChecks.push(
        check(
          'integrity-lockfile',
          'integrity',
          'Lockfile 狀態',
          'warning',
          `未知的 lockfile schema：${String(lockfileSchema)}`
        )
      )
    } else {
      const partialLabel =
        lockfileSchema === 2 && lockfileCompleteness
          ? `，完整性 ${lockfileCompleteness}`
          : ''
      datasetChecks.push(
        check(
          'integrity-lockfile',
          'integrity',
          'Lockfile 狀態',
          'pass',
          `lockfile schema v${lockfileSchema}（${lockfileFiles.length} 檔${partialLabel}）`
        )
      )
    }

    if (lockfile) {
      if (typeof lockfile.manifest_sha256 === 'string' && lockfile.manifest_sha256.length > 0) {
        const matches = manifestSha !== null && lockfile.manifest_sha256 === manifestSha
        datasetChecks.push(
          check(
            'integrity-lockfile-manifest-hash',
            'integrity',
            'Lockfile manifest hash',
            matches ? 'pass' : 'fail',
            matches ? 'lockfile manifest_sha256 與目前 manifest 相符' : 'lockfile manifest_sha256 與目前 manifest 不符'
          )
        )
      } else {
        datasetChecks.push(
          check(
            'integrity-lockfile-manifest-hash',
            'integrity',
            'Lockfile manifest hash',
            'skipped',
            'lockfile 未記錄 manifest_sha256'
          )
        )
      }
      if (typeof lockfile.approval_sha256 === 'string' && lockfile.approval_sha256.length > 0) {
        const approvalPathForHash = path.join(
          this.workspaceRoot,
          'datasets',
          'approvals',
          datasetId,
          `${version}.json`
        )
        const approvalSha = existsSync(approvalPathForHash) ? sha256File(approvalPathForHash) : null
        if (!approvalSha) {
          datasetChecks.push(
            check(
              'integrity-lockfile-approval-hash',
              'integrity',
              'Lockfile approval hash',
              'warning',
              'lockfile 記錄了 approval hash，但找不到 approval 檔案'
            )
          )
        } else {
          const matches = lockfile.approval_sha256 === approvalSha
          datasetChecks.push(
            check(
              'integrity-lockfile-approval-hash',
              'integrity',
              'Lockfile approval hash',
              matches ? 'pass' : 'fail',
              matches ? 'lockfile approval_sha256 與目前 approval 相符' : 'lockfile approval_sha256 與目前 approval 不符'
            )
          )
        }
      }
    }

    const missingFiles = fileStates.filter((state) => !state.exists)
    datasetChecks.push(
      check(
        'integrity-presence',
        'integrity',
        '檔案存在性',
        missingFiles.length > 0 ? 'fail' : fileStates.length > 0 ? 'pass' : 'fail',
        fileStates.length === 0
          ? '找不到任何可檢查的檔案'
          : missingFiles.length > 0
            ? `${missingFiles.length} 個檔案缺少：${missingFiles
                .slice(0, 5)
                .map((state) => state.expected.path)
                .join('、')}${missingFiles.length > 5 ? '…' : ''}`
            : `全部 ${fileStates.length} 個檔案存在`
      )
    )

    const sizeMismatches = fileStates.filter(
      (state) =>
        state.exists &&
        state.expected.expectedSizeBytes !== null &&
        state.sizeBytes !== state.expected.expectedSizeBytes
    )
    datasetChecks.push(
      check(
        'integrity-sizes',
        'integrity',
        '檔案大小',
        sizeMismatches.length > 0 ? 'fail' : 'pass',
        sizeMismatches.length > 0
          ? `${sizeMismatches.length} 個檔案大小不符：${sizeMismatches
              .slice(0, 5)
              .map((state) => state.expected.path)
              .join('、')}${sizeMismatches.length > 5 ? '…' : ''}`
          : '所有可檢查檔案大小符合 manifest 期望'
      )
    )

    const sizeOrPresenceMismatch =
      missingFiles.length > 0 || sizeMismatches.length > 0 || !lockfile
    const completeness: QualityReport['completeness'] =
      fileStates.length === 0 || rawEntries.length === 0 && lockfileFiles.length === 0
        ? 'unknown'
        : isPartialLockfile
          ? 'partial'
          : !lockfile
            ? 'unknown'
            : sizeOrPresenceMismatch
              ? 'partial'
              : manifestEntries.length > lockfileFiles.length && lockfileSchema !== 2
                ? 'partial'
                : 'complete'

    if (lockfile) {
      const lockfilePaths = new Set(lockByPath.keys())
      const missingFromLockfile = manifestEntries.filter(
        (entry) => !lockfilePaths.has(entry.path.replace(/\\/g, '/'))
      )
      if (isPartialLockfile) {
        datasetChecks.push(
          check(
            'integrity-coverage',
            'integrity',
            'Lockfile 覆蓋範圍',
            'pass',
            `部分下載：lockfile 已提交 ${lockfileFiles.length}/${manifestEntries.length} 檔`
          )
        )
      } else if (missingFromLockfile.length > 0 && lockfileSchema === 1) {
        datasetChecks.push(
          check(
            'integrity-coverage',
            'integrity',
            'Lockfile 覆蓋範圍',
            'warning',
            `lockfile 涵蓋 ${lockfileFiles.length}/${manifestEntries.length} 個 manifest 檔案`
          )
        )
      } else {
        datasetChecks.push(
          check(
            'integrity-coverage',
            'integrity',
            'Lockfile 覆蓋範圍',
            'pass',
            `lockfile 涵蓋 ${lockfileFiles.length}/${manifestEntries.length} 個 manifest 檔案`
          )
        )
      }
    }

    if (verifyHashes) {
      const hashCandidates = fileStates.filter((state) => state.exists)
      const mismatches: FileState[] = []
      const unverified: FileState[] = []
      const alreadyChecked = new Set<string>()
      for (const state of hashCandidates) {
        const expectedHash = this.getExpectedHash(state)
        if (!expectedHash) {
          unverified.push(state)
          continue
        }
        const actual = this.computeHash(state)
        alreadyChecked.add(state.expected.path)
        if (actual !== expectedHash) mismatches.push(state)
      }
      if (hashCandidates.length === 0) {
        datasetChecks.push(
          check(
            'integrity-hashes',
            'integrity',
            'SHA-256 驗證',
            'skipped',
            '沒有存在的檔案可重算 SHA-256'
          )
        )
      } else if (mismatches.length > 0) {
        datasetChecks.push(
          check(
            'integrity-hashes',
            'integrity',
            'SHA-256 驗證',
            'fail',
            `${mismatches.length} 個檔案 SHA-256 不符：${mismatches
              .slice(0, 5)
              .map((state) => state.expected.path)
              .join('、')}${mismatches.length > 5 ? '…' : ''}`
          )
        )
      } else if (unverified.length > 0) {
        datasetChecks.push(
          check(
            'integrity-hashes',
            'integrity',
            'SHA-256 驗證',
            'warning',
            `${alreadyChecked.size} 個檔案相符，${unverified.length} 個檔案沒有可比對的預期 SHA-256`
          )
        )
      } else {
        datasetChecks.push(
          check(
            'integrity-hashes',
            'integrity',
            'SHA-256 驗證',
            'pass',
            `全部 ${alreadyChecked.size} 個檔案 SHA-256 相符`
          )
        )
      }
    } else {
      datasetChecks.push(
        check(
          'integrity-hashes',
          'integrity',
          'SHA-256 驗證',
          'skipped',
          '快速檢查未重算 SHA-256'
        )
      )
    }

    // -- Metadata ---------------------------------------------------------
    const identityOk =
      manifest.dataset_id === datasetId && manifest.version === version
    datasetChecks.push(
      check(
        'metadata-identity',
        'metadata',
        '資料集識別',
        identityOk ? 'pass' : 'fail',
        identityOk
          ? `${datasetId}@${version} 與 manifest 一致`
          : `manifest 標示 ${String(manifest.dataset_id)}@${String(manifest.version)}，與來源 ${datasetId}@${version} 不符`
      )
    )
    const missingFields: string[] = []
    if (typeof manifest.title !== 'string' || manifest.title.trim() === '') missingFields.push('title')
    if (typeof manifest.source?.name !== 'string' || manifest.source.name.trim() === '') missingFields.push('source.name')
    if (typeof manifest.license?.id !== 'string' || manifest.license.id.trim() === '') missingFields.push('license.id')
    datasetChecks.push(
      check(
        'metadata-required',
        'metadata',
        '必要中繼資料',
        missingFields.length > 0 ? 'fail' : 'pass',
        missingFields.length > 0
          ? `缺少必要欄位：${missingFields.join('、')}`
          : 'title、source.name、license.id 皆已填寫'
      )
    )
    if (manifest.derivation) {
      const derivation = manifest.derivation
      const sourceOk =
        typeof derivation.source?.dataset_id === 'string' &&
        derivation.source.dataset_id.length > 0 &&
        typeof derivation.source?.version === 'string' &&
        derivation.source.version.length > 0 &&
        typeof derivation.source?.path === 'string' &&
        isSafeRelativePath(derivation.source.path)
      const converterOk =
        typeof derivation.converter?.name === 'string' &&
        derivation.converter.name.length > 0 &&
        typeof derivation.converter?.version === 'string' &&
        derivation.converter.version.length > 0
      if (!sourceOk || !converterOk) {
        datasetChecks.push(
          check(
            'metadata-derivation',
            'metadata',
            '衍生 Provenance',
            'fail',
            `衍生 provenance 不完整（source ${sourceOk ? '完整' : '無效'}、converter ${converterOk ? '完整' : '無效'}）`
          )
        )
      } else {
        datasetChecks.push(
          check(
            'metadata-derivation',
            'metadata',
            '衍生 Provenance',
            'pass',
            `來源 ${derivation.source?.dataset_id}@${derivation.source?.version} → ${derivation.converter?.name}@${derivation.converter?.version}`
          )
        )
      }
    } else {
      datasetChecks.push(
        check('metadata-derivation', 'metadata', '衍生 Provenance', 'skipped', '原始資料集，無衍生 provenance')
      )
    }

    // -- Companions -------------------------------------------------------
    const brainVisionBroken: string[] = []
    const seenBrainVision = new Set<string>()
    for (const state of fileStates) {
      const lower = state.expected.path.toLowerCase()
      if (!lower.endsWith('.vhdr') && !lower.endsWith('.vmrk') && !lower.endsWith('.eeg')) continue
      const base = lower.replace(/\.(vhdr|vmrk|eeg)$/, '')
      if (seenBrainVision.has(base)) continue
      seenBrainVision.add(base)
      const trio = ['.vhdr', '.vmrk', '.eeg'].map((ext) => stateByLowerPath.get(`${base}${ext}`))
      if (trio.some((item) => !item || !item.expected.inManifest || !item.exists)) {
        brainVisionBroken.push(state.expected.path)
      }
    }
    datasetChecks.push(
      check(
        'companions-brainvision',
        'companions',
        'BrainVision 配套檔',
        seenBrainVision.size === 0
          ? 'skipped'
          : brainVisionBroken.length > 0
            ? 'fail'
            : 'pass',
        seenBrainVision.size === 0
          ? '沒有 BrainVision 檔案'
          : brainVisionBroken.length > 0
            ? `${brainVisionBroken.length} 組 BrainVision 檔案缺少 .vhdr/.vmrk/.eeg`
            : '所有 BrainVision 檔案皆具備 .vhdr/.vmrk/.eeg'
      )
    )

    const eeglabBroken: string[] = []
    let eeglabWithExternalFdt = 0
    for (const state of fileStates) {
      const lower = state.expected.path.toLowerCase()
      if (!lower.endsWith('.set')) continue
      const fdtPath = `${state.expected.path.slice(0, -4)}.fdt`
      const fdtState = stateByLowerPath.get(fdtPath.toLowerCase())
      if (!fdtState) continue
      eeglabWithExternalFdt += 1
      if (!fdtState.exists) eeglabBroken.push(fdtState.expected.path)
    }
    datasetChecks.push(
      check(
        'companions-eeglab',
        'companions',
        'EEGLAB 配套檔',
        eeglabWithExternalFdt === 0
          ? 'skipped'
          : eeglabBroken.length > 0
            ? 'fail'
            : 'pass',
        eeglabWithExternalFdt === 0
          ? '沒有外部 .fdt 配套需求'
          : eeglabBroken.length > 0
            ? `${eeglabBroken.length} 個 EEGLAB .fdt 配套檔缺少`
            : `${eeglabWithExternalFdt} 組 EEGLAB .set/.fdt 配套完整`
      )
    )

    const bidsPrimaries = fileStates.filter((state) => isBidsPrimaryEeg(state.expected.path))
    const bidsMissingSidecars = bidsPrimaries.filter((state) => {
      const sidecar = bidsSidecarPath(state.expected.path).toLowerCase()
      return !expectedByLowerPath.has(sidecar)
    })
    datasetChecks.push(
      check(
        'companions-bids',
        'companions',
        'BIDS 側車檔',
        bidsPrimaries.length === 0
          ? 'skipped'
          : bidsMissingSidecars.length > 0
            ? 'warning'
            : 'pass',
        bidsPrimaries.length === 0
          ? '沒有 BIDS 路徑的 EEG 主檔'
          : bidsMissingSidecars.length > 0
            ? `${bidsMissingSidecars.length} 個 BIDS EEG 主檔缺少同名 .json 側車檔`
            : '所有 BIDS EEG 主檔皆有同名 .json 側車檔'
      )
    )

    // -- Governance -------------------------------------------------------
    const approvalPath = path.join(
      this.workspaceRoot,
      'datasets',
      'approvals',
      datasetId,
      `${version}.json`
    )
    let approval: QualityApproval | null = null
    let approvalParseError: string | null = null
    if (existsSync(approvalPath)) {
      const parsed = readJson<QualityApproval>(approvalPath)
      if (parsed.ok && parsed.value && typeof parsed.value === 'object') {
        approval = parsed.value
      } else {
        approvalParseError = parsed.ok ? 'approval 內容不是物件' : parsed.reason
      }
    }
    if (!existsSync(approvalPath)) {
      datasetChecks.push(
        check(
          'governance-approval',
          'governance',
          'Approval 狀態',
          'warning',
          '未建立 approval 檔案'
        )
      )
    } else if (approvalParseError || !approval) {
      datasetChecks.push(
        check(
          'governance-approval',
          'governance',
          'Approval 狀態',
          'fail',
          `approval 無法解析：${approvalParseError ?? '內容無效'}`
        )
      )
    } else {
      datasetChecks.push(
        check(
          'governance-approval',
          'governance',
          'Approval 狀態',
          'pass',
          approval.reviewed_at ? `approval 已建立（${approval.reviewed_at}）` : 'approval 已建立'
        )
      )
    }
    if (approval) {
      if (typeof approval.manifest_sha256 === 'string' && approval.manifest_sha256.length > 0) {
        const matches = manifestSha !== null && approval.manifest_sha256 === manifestSha
        datasetChecks.push(
          check(
            'governance-approval-manifest-hash',
            'governance',
            'Approval manifest hash',
            matches ? 'pass' : 'fail',
            matches ? 'approval manifest_sha256 與目前 manifest 相符' : 'approval manifest_sha256 與目前 manifest 不符'
          )
        )
      } else {
        datasetChecks.push(
          check(
            'governance-approval-manifest-hash',
            'governance',
            'Approval manifest hash',
            'warning',
            'approval 未記錄 manifest_sha256'
          )
        )
      }
      const approvedActions = Object.entries(approval.approved_for ?? {})
        .filter(([, allowed]) => allowed === true)
        .map(([action]) => action)
      datasetChecks.push(
        check(
          'governance-approval-purposes',
          'governance',
          'Approval 核准用途',
          approvedActions.length > 0 ? 'pass' : 'warning',
          approvedActions.length > 0
            ? `已核准：${approvedActions.join('、')}`
            : 'approval 未核准任何用途'
        )
      )
    }
    const licenseId = typeof manifest.license?.id === 'string' ? manifest.license.id.trim() : ''
    const snapshotPath =
      typeof manifest.license?.snapshot_path === 'string' ? manifest.license.snapshot_path : ''
    if (!licenseId) {
      datasetChecks.push(
        check('governance-license', 'governance', '授權資訊', 'fail', 'manifest 缺少 license.id')
      )
    } else if (!snapshotPath || !isSafeRelativePath(snapshotPath)) {
      datasetChecks.push(
        check('governance-license', 'governance', '授權資訊', 'fail', 'license.snapshot_path 無效或不存在')
      )
    } else {
      const snapshotAbs = path.resolve(this.workspaceRoot, snapshotPath)
      const workspaceAbs = path.resolve(this.workspaceRoot)
      const insideWorkspace = snapshotAbs === workspaceAbs || snapshotAbs.startsWith(`${workspaceAbs}${path.sep}`)
      if (!insideWorkspace || !existsSync(snapshotAbs)) {
        datasetChecks.push(
          check(
            'governance-license',
            'governance',
            '授權資訊',
            'fail',
            `找不到授權快照：${snapshotPath}`
          )
        )
      } else {
        const snapshotSha = sha256File(snapshotAbs)
        const expectedSnapshotSha =
          typeof manifest.license?.snapshot_sha256 === 'string' && manifest.license.snapshot_sha256.length > 0
            ? manifest.license.snapshot_sha256
            : null
        if (expectedSnapshotSha && snapshotSha !== expectedSnapshotSha) {
          datasetChecks.push(
            check(
              'governance-license',
              'governance',
              '授權資訊',
              'fail',
              '授權快照 SHA-256 與 manifest 不符'
            )
          )
        } else if (
          approval &&
          typeof approval.license_snapshot_sha256 === 'string' &&
          approval.license_snapshot_sha256.length > 0 &&
          snapshotSha !== approval.license_snapshot_sha256
        ) {
          datasetChecks.push(
            check(
              'governance-license',
              'governance',
              '授權資訊',
              'fail',
              '授權快照 SHA-256 與 approval 不符'
            )
          )
        } else {
          datasetChecks.push(
            check(
              'governance-license',
              'governance',
              '授權資訊',
              'pass',
              expectedSnapshotSha
                ? `授權 ${licenseId} 快照存在且 SHA-256 相符`
                : `授權 ${licenseId} 快照存在`
            )
          )
        }
      }
    }
    datasetChecks.push(
      check(
        'governance-license-verified',
        'governance',
        '授權查核標記',
        manifest.license_verified === true ? 'pass' : 'warning',
        manifest.license_verified === true
          ? 'manifest 標記 license_verified=true'
          : 'manifest 未標記 license_verified=true'
      )
    )

    // -- Per-file reports -------------------------------------------------
    const fileReports: QualityFileReport[] = fileStates.map((state) => {
      const fileChecks: QualityCheck[] = []
      fileChecks.push(
        check(
          'file-present',
          'integrity',
          '檔案存在',
          state.exists ? 'pass' : 'fail',
          state.exists ? '檔案存在' : '缺少檔案'
        )
      )
      if (!state.exists) {
        fileChecks.push(check('file-size', 'integrity', '檔案大小', 'skipped', '檔案不存在，略過大小檢查'))
      } else if (state.expected.expectedSizeBytes === null) {
        fileChecks.push(
          check('file-size', 'integrity', '檔案大小', 'skipped', 'manifest 未記錄預期大小')
        )
      } else if (state.sizeBytes === state.expected.expectedSizeBytes) {
        fileChecks.push(
          check(
            'file-size',
            'integrity',
            '檔案大小',
            'pass',
            `檔案大小 ${state.sizeBytes} bytes 相符`
          )
        )
      } else {
        fileChecks.push(
          check(
            'file-size',
            'integrity',
            '檔案大小',
            'fail',
            `預期 ${state.expected.expectedSizeBytes} bytes，實際 ${state.sizeBytes} bytes`
          )
        )
      }
      if (!verifyHashes) {
        fileChecks.push(
          check('file-hash', 'integrity', 'SHA-256', 'skipped', '快速檢查未重算 SHA-256')
        )
      } else if (!state.exists) {
        fileChecks.push(
          check('file-hash', 'integrity', 'SHA-256', 'skipped', '檔案不存在，略過 SHA-256')
        )
      } else {
        const expectedHash = this.getExpectedHash(state)
        if (!expectedHash) {
          fileChecks.push(
            check('file-hash', 'integrity', 'SHA-256', 'skipped', '沒有預期的 SHA-256')
          )
        } else {
          const actual = this.computeHash(state)
          fileChecks.push(
            check(
              'file-hash',
              'integrity',
              'SHA-256',
              actual === expectedHash ? 'pass' : 'fail',
              actual === expectedHash
                ? 'SHA-256 相符'
                : `SHA-256 不符（預期 ${expectedHash.slice(0, 16)}…，實際 ${String(actual).slice(0, 16)}…）`
            )
          )
        }
      }
      fileChecks.push(this.inspectFileFormat(state))
      const companionCheck = this.inspectFileCompanions(
        state,
        expectedByLowerPath,
        stateByLowerPath
      )
      if (companionCheck) fileChecks.push(companionCheck)
      return {
        path: state.expected.path,
        format: state.expected.format,
        sizeBytes: state.exists ? state.sizeBytes : state.expected.expectedSizeBytes ?? 0,
        status: worstCheckStatus(fileChecks),
        checks: fileChecks
      }
    })

    const allChecks: QualityCheck[] = [
      ...datasetChecks,
      ...fileReports.flatMap((file) => file.checks)
    ]
    const passed = allChecks.filter((item) => item.status === 'pass').length
    const warnings = allChecks.filter((item) => item.status === 'warning').length
    const failed = allChecks.filter((item) => item.status === 'fail').length
    const generatedAt = new Date().toISOString()
    const reportId = `QR-${sha256Text(`${sourceId}\u0000${generatedAt}\u0000${randomUUID()}`).slice(0, 12)}`
    const report: QualityReport = {
      reportId,
      sourceId,
      datasetId,
      version,
      generatedAt,
      status: overallStatus(allChecks),
      completeness,
      verifyHashes,
      summary: { passed, warnings, failed },
      checks: datasetChecks,
      files: fileReports
    }
    this.db
      .prepare(
        `INSERT INTO quality_reports (
          report_id, source_id, dataset_id, version, generated_at, status, completeness,
          verify_hashes, passed, warnings, failed, report_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        report.reportId,
        report.sourceId,
        report.datasetId,
        report.version,
        report.generatedAt,
        report.status,
        report.completeness,
        report.verifyHashes ? 1 : 0,
        passed,
        warnings,
        failed,
        JSON.stringify(report)
      )
    return report
  }

  latestReport(sourceId: string): QualityReport | null {
    const row = this.db
      .prepare(
        `SELECT report_json FROM quality_reports
         WHERE source_id = ?
         ORDER BY generated_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(sourceId) as StoredReportRow | undefined
    if (!row) return null
    try {
      return JSON.parse(row.report_json) as QualityReport
    } catch {
      return null
    }
  }

  latestSummary(sourceId: string): QualityReportSummary | null {
    const row = this.db
      .prepare(
        `SELECT report_id, source_id, dataset_id, version, generated_at, status, completeness,
                verify_hashes, passed, warnings, failed
         FROM quality_reports
         WHERE source_id = ?
         ORDER BY generated_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(sourceId) as SummaryRow | undefined
    if (!row) return null
    return {
      reportId: row.report_id,
      sourceId: row.source_id,
      datasetId: row.dataset_id,
      version: row.version,
      generatedAt: row.generated_at,
      status: row.status,
      completeness: row.completeness,
      verifyHashes: row.verify_hashes === 1,
      passed: row.passed,
      warnings: row.warnings,
      failed: row.failed
    }
  }
}

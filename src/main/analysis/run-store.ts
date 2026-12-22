import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  isAnalysisRecord,
  isSafeAnalysisSegment,
  isSafeRelativeAnalysisPath,
  isSha256Hex,
  sanitizeAnalysisMessage,
  validateAnalysisRunManifest,
  validateAnalysisRecipeShape,
  type AnalysisArtifact,
  type AnalysisRunDetail,
  type AnalysisRunManifest,
  type AnalysisRunSummary
} from '../../shared/analysis'
import type { AnalysisAuditLogger } from './audit'

export const OWNER_FILE = '.owner.json'
export const LOCK_FILE = '.lock'

export class RunStoreError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'RunStoreError'
  }
}

export interface StagingOwner {
  runId: string
  jobId: string
  pid: number | null
  mainPid: number
  processStartId: string | null
  lockId: string
  createdAt: string
  updatedAt: string
}

export interface AnalysisRunStoreOptions {
  dataRoot: string
  auditLogger?: AnalysisAuditLogger
  now?: () => Date
  platform?: NodeJS.Platform
  isPidAlive?: (pid: number) => boolean
  getProcessIdentity?: (pid: number) => string | null
  randomId?: () => string
  /** Override for tests (default uses sync fs hashing). */
  hashFileSyncImpl?: (path: string) => string
  /** Async hash override used for tests or alternative hashing. */
  hashFileAsyncImpl?: (path: string) => Promise<string>
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

export function defaultGetProcessIdentity(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const closing = stat.lastIndexOf(')')
      const fields = stat.slice(closing + 2).split(' ')
      // field 22 (starttime) => index 19 after comm
      return fields[19] ? `linux:${fields[19]}` : null
    }
    if (process.platform === 'darwin') {
      const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
        timeout: 1000
      }).trim()
      return out ? `darwin:${out}` : null
    }
    const out = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).StartTime.ToString('o')`], {
      encoding: 'utf8',
      timeout: 1500
    }).trim()
    return out ? `win32:${out}` : null
  } catch {
    return null
  }
}

export function defaultHashFileSync(path: string): string {
  const hash = createHash('sha256')
  const data = readFileSync(path)
  hash.update(data)
  return hash.digest('hex')
}

export function defaultHashFileAsync(path: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', (err) => rejectHash(err))
    stream.on('end', () => resolveHash(hash.digest('hex')))
  })
}

function pathStartsWith(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}${sep}`)
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

export class AnalysisRunStore {
  readonly dataRoot: string
  readonly rootDir: string
  readonly stagingRoot: string
  readonly runsRoot: string
  private readonly auditLogger: AnalysisAuditLogger | null
  private readonly now: () => Date
  private readonly isPidAlive: (pid: number) => boolean
  private readonly getProcessIdentity: (pid: number) => string | null
  private readonly hashSync: (path: string) => string
  private readonly hashAsync: (path: string) => Promise<string>
  private readonly randomId: () => string

  constructor(private readonly options: AnalysisRunStoreOptions) {
    this.dataRoot = resolve(options.dataRoot)
    this.rootDir = join(this.dataRoot, 'eeg-analysis')
    this.stagingRoot = join(this.rootDir, 'staging')
    this.runsRoot = join(this.rootDir, 'runs')
    this.auditLogger = options.auditLogger ?? null
    this.now = options.now ?? (() => new Date())
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive
    this.getProcessIdentity = options.getProcessIdentity ?? defaultGetProcessIdentity
    this.hashSync = options.hashFileSyncImpl ?? defaultHashFileSync
    this.hashAsync = options.hashFileAsyncImpl ?? defaultHashFileAsync
    this.randomId = options.randomId ?? (() => randomUUID())
  }

  newRunId(prefix = 'run'): string {
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = `${prefix}-${Date.now().toString(36)}-${this.randomId().replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || randomUUID().replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`
      const stagingPath = join(this.stagingRoot, candidate)
      const runPath = join(this.runsRoot, candidate)
      if (!existsSync(stagingPath) && !existsSync(runPath)) return candidate
    }
    throw new RunStoreError('STAGING_INVALID', '無法產生唯一 run_id')
  }

  private resolveSafe(base: string, relative: string): string {
    if (!isSafeRelativeAnalysisPath(relative)) {
      throw new RunStoreError('INVALID_PATH', '路徑無效')
    }
    const baseResolved = resolve(base)
    const candidate = resolve(baseResolved, relative)
    if (!pathStartsWith(baseResolved, candidate) || candidate === baseResolved) {
      throw new RunStoreError('INVALID_PATH', '路徑超出允許目錄')
    }
    return candidate
  }

  private ensureDirNoSymlink(path: string, root: string): void {
    const resolvedRoot = resolve(root)
    const resolvedPath = resolve(path)
    if (!pathStartsWith(resolvedRoot, resolvedPath) && resolvedPath !== resolvedRoot) {
      throw new RunStoreError('INVALID_PATH', '路徑超出允許目錄')
    }
    const segments = resolvedPath.slice(resolvedRoot.length).split(sep).filter(Boolean)
    let current = resolvedRoot
    if (existsSync(resolvedRoot) && isSymlink(resolvedRoot)) {
      throw new RunStoreError('INVALID_PATH', '不允許 symlink 逃逸')
    }
    for (const segment of segments) {
      current = join(current, segment)
      if (existsSync(current) && isSymlink(current)) {
        throw new RunStoreError('INVALID_PATH', '不允許 symlink 逃逸')
      }
    }
  }

  stagingDirFor(runId: string): string {
    if (!isSafeAnalysisSegment(runId)) throw new RunStoreError('INVALID_PATH', 'run_id 無效')
    return this.resolveSafe(this.rootDir, join('staging', runId))
  }

  runDirFor(runId: string): string {
    if (!isSafeAnalysisSegment(runId)) throw new RunStoreError('INVALID_PATH', 'run_id 無效')
    return this.resolveSafe(this.rootDir, join('runs', runId))
  }

  ensureRootDirs(): void {
    if (existsSync(this.rootDir) && isSymlink(this.rootDir)) {
      throw new RunStoreError('INVALID_PATH', '不允許 symlink 逃逸')
    }
    mkdirSync(this.stagingRoot, { recursive: true })
    mkdirSync(this.runsRoot, { recursive: true })
    this.ensureDirNoSymlink(this.stagingRoot, this.rootDir)
    this.ensureDirNoSymlink(this.runsRoot, this.rootDir)
  }

  createStagingDirectory(
    runId: string,
    jobId: string,
    options: { pid?: number | null; processStartId?: string | null } = {}
  ): { stagingDir: string; owner: StagingOwner } {
    if (!isSafeAnalysisSegment(runId)) throw new RunStoreError('INVALID_PATH', 'run_id 無效')
    this.ensureRootDirs()
    const stagingDir = this.stagingDirFor(runId)
    const runDir = this.runDirFor(runId)
    if (existsSync(stagingDir) || existsSync(runDir)) {
      throw new RunStoreError('RUN_ALREADY_EXISTS', 'Run 或 staging 目錄已存在，不覆寫')
    }
    try {
      mkdirSync(stagingDir, { recursive: false })
    } catch {
      throw new RunStoreError('RUN_ALREADY_EXISTS', '無法建立新的 staging 目錄')
    }
    const pid = options.pid ?? process.pid
    const processStartId =
      options.processStartId !== undefined
        ? options.processStartId
        : pid === process.pid
          ? `main:${process.pid}`
          : this.getProcessIdentity(pid)
    const nowIso = this.now().toISOString()
    const owner: StagingOwner = {
      runId,
      jobId,
      pid,
      mainPid: process.pid,
      processStartId,
      lockId: this.randomId(),
      createdAt: nowIso,
      updatedAt: nowIso
    }
    writeFileSync(join(stagingDir, OWNER_FILE), JSON.stringify(owner), { encoding: 'utf8', flag: 'wx' })
    writeFileSync(
      join(stagingDir, LOCK_FILE),
      JSON.stringify({ runId, jobId, lockId: owner.lockId, pid, createdAt: nowIso }),
      { encoding: 'utf8', flag: 'wx' }
    )
    return { stagingDir, owner }
  }

  writeOwnerMetadata(stagingDir: string, owner: StagingOwner): void {
    if (!existsSync(stagingDir)) return
    const updated: StagingOwner = { ...owner, updatedAt: this.now().toISOString() }
    const tmp = join(stagingDir, `${OWNER_FILE}.tmp`)
    writeFileSync(tmp, JSON.stringify(updated), 'utf8')
    renameSync(tmp, join(stagingDir, OWNER_FILE))
    writeFileSync(
      join(stagingDir, LOCK_FILE),
      JSON.stringify({
        runId: owner.runId,
        jobId: owner.jobId,
        lockId: owner.lockId,
        pid: owner.pid,
        createdAt: owner.createdAt
      }),
      'utf8'
    )
  }

  hashFile(path: string): Promise<string> {
    return this.hashAsync(path)
  }

  hashFileSyncPublic(path: string): string {
    return this.hashSync(path)
  }

  attachWorkerOwner(stagingDir: string, owner: StagingOwner, workerPid: number): StagingOwner {
    const processStartId = this.getProcessIdentity(workerPid)
    const updated: StagingOwner = {
      ...owner,
      pid: workerPid,
      processStartId: processStartId ?? owner.processStartId,
      updatedAt: this.now().toISOString()
    }
    this.writeOwnerMetadata(stagingDir, updated)
    return updated
  }

  readOwnerMetadata(stagingDir: string): StagingOwner | null {
    const ownerPath = join(stagingDir, OWNER_FILE)
    if (!existsSync(ownerPath) || isSymlink(ownerPath)) return null
    try {
      const parsed = JSON.parse(readFileSync(ownerPath, 'utf8')) as StagingOwner
      if (!isAnalysisRecord(parsed)) return null
      if (
        typeof parsed.runId !== 'string' ||
        typeof parsed.jobId !== 'string' ||
        typeof parsed.lockId !== 'string'
      ) {
        return null
      }
      return parsed
    } catch {
      return null
    }
  }

  cleanupStaging(
    stagingDir: string,
    reason: string,
    meta: { runId?: string; jobId?: string; audit?: boolean } = {}
  ): boolean {
    const resolvedStaging = resolve(stagingDir)
    const root = resolve(this.stagingRoot)
    if (!pathStartsWith(root, resolvedStaging) || resolvedStaging === root) {
      throw new RunStoreError('INVALID_PATH', 'staging 路徑無效')
    }
    if (isSymlink(resolvedStaging)) {
      throw new RunStoreError('INVALID_PATH', '不允許 symlink staging')
    }
    let removed = false
    if (existsSync(resolvedStaging)) {
      const owner = this.readOwnerMetadata(resolvedStaging)
      rmSync(resolvedStaging, { recursive: true, force: true })
      removed = true
      if (meta.audit !== false) {
        this.auditLogger?.record('eeg_analysis_staging_cleaned', {
          run_id: meta.runId ?? owner?.runId,
          job_id: meta.jobId ?? owner?.jobId,
          status: 'cleaned',
          reason,
          cleaned: true
        })
      }
    }
    return removed
  }

  async cleanupStaleStaging(
    activeRunIds: ReadonlySet<string> = new Set()
  ): Promise<{ cleaned: string[]; kept: string[] }> {
    if (!existsSync(this.stagingRoot)) return { cleaned: [], kept: [] }
    if (isSymlink(this.stagingRoot)) {
      throw new RunStoreError('INVALID_PATH', '不允許 symlink staging 目錄')
    }
    const cleaned: string[] = []
    const kept: string[] = []
    let entries: string[] = []
    try {
      entries = readdirSync(this.stagingRoot)
    } catch {
      return { cleaned, kept }
    }
    for (const name of entries) {
      if (!isSafeAnalysisSegment(name)) continue
      const stagingDir = join(this.stagingRoot, name)
      if (isSymlink(stagingDir) || !statSync(stagingDir).isDirectory()) continue
      if (activeRunIds.has(name)) {
        kept.push(name)
        continue
      }
      const owner = this.readOwnerMetadata(stagingDir)
      if (owner) {
        const pid = owner.pid
        let live = typeof pid === 'number' && pid > 0 && this.isPidAlive(pid)
        if (live && owner.processStartId && typeof pid === 'number' && pid > 0) {
          const currentIdentity = this.getProcessIdentity(pid)
          if (currentIdentity && currentIdentity !== owner.processStartId) live = false
        }
        if (live) {
          // Never delete staging belonging to a live worker, even if this Main
          // instance did not spawn it.
          kept.push(name)
          continue
        }
      }
      try {
        rmSync(stagingDir, { recursive: true, force: true })
      } catch {
        kept.push(name)
        continue
      }
      cleaned.push(name)
      this.auditLogger?.record('eeg_analysis_staging_cleaned', {
        run_id: owner?.runId ?? name,
        job_id: owner?.jobId,
        status: 'cleaned',
        reason: 'stale_owner',
        cleaned: true
      })
    }
    return { cleaned, kept }
  }

  private readManifestFile(
    runDir: string
  ): { manifest: AnalysisRunManifest; manifestSha256: string; raw: Buffer } {
    const manifestPath = join(runDir, 'manifest.json')
    if (!existsSync(manifestPath)) {
      throw new RunStoreError('MANIFEST_INVALID', '缺少 manifest.json')
    }
    if (isSymlink(runDir) || isSymlink(manifestPath)) {
      throw new RunStoreError('MANIFEST_INVALID', 'manifest 不可為 symlink')
    }
    const raw = readFileSync(manifestPath)
    let parsed: unknown
    try {
      parsed = JSON.parse(raw.toString('utf8'))
    } catch {
      throw new RunStoreError('MANIFEST_INVALID', 'manifest.json 不是有效 JSON')
    }
    const validation = validateAnalysisRunManifest(parsed)
    if (!validation.ok) {
      throw new RunStoreError(
        'MANIFEST_INVALID',
        `manifest 驗證失敗：${validation.errors.map((e) => e.message).join('；')}`
      )
    }
    const manifest = validation.value
    if (manifest.status !== 'completed') {
      throw new RunStoreError('MANIFEST_INVALID', 'Run manifest 不是 completed 狀態')
    }
    const manifestSha256 = createHash('sha256').update(raw).digest('hex')
    return { manifest, manifestSha256, raw }
  }

  private verifyArtifactsSync(
    manifest: AnalysisRunManifest,
    baseDir: string
  ): { ok: true } | { ok: false; code: string; message: string } {
    let hasFif = false
    for (const artifact of manifest.artifacts) {
      if (!isSafeRelativeAnalysisPath(artifact.relative_path)) {
        return { ok: false, code: 'ARTIFACT_INVALID', message: 'artifact 路徑無效' }
      }
      const artifactPath = resolve(baseDir, artifact.relative_path)
      if (!pathStartsWith(resolve(baseDir), artifactPath)) {
        return { ok: false, code: 'ARTIFACT_INVALID', message: 'artifact 路徑逃逸' }
      }
      if (!existsSync(artifactPath) || isSymlink(artifactPath)) {
        return { ok: false, code: 'ARTIFACT_INVALID', message: 'artifact 檔案不存在或為 symlink' }
      }
      const stat = statSync(artifactPath)
      if (!stat.isFile()) {
        return { ok: false, code: 'ARTIFACT_INVALID', message: 'artifact 不是檔案' }
      }
      if (stat.size !== artifact.size_bytes) {
        return { ok: false, code: 'ARTIFACT_INVALID', message: 'artifact 大小與 manifest 不符' }
      }
      const actualSha = this.hashSync(artifactPath)
      if (actualSha !== artifact.sha256) {
        return { ok: false, code: 'ARTIFACT_INVALID', message: 'artifact SHA-256 與 manifest 不符' }
      }
      if (artifact.role === 'derived_fif') {
        if (artifact.format !== 'FIF') {
          return { ok: false, code: 'ARTIFACT_INVALID', message: 'derived_fif 格式必須是 FIF' }
        }
        hasFif = true
      }
    }
    if (!hasFif) {
      return { ok: false, code: 'ARTIFACT_INVALID', message: 'manifest 缺少 derived_fif artifact' }
    }
    return { ok: true }
  }

  private async verifyArtifactsAsync(
    manifest: AnalysisRunManifest,
    baseDir: string
  ): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
    let hasFif = false
    for (const artifact of manifest.artifacts) {
      if (!isSafeRelativeAnalysisPath(artifact.relative_path)) {
        return { ok: false, code: 'ARTIFACT_INVALID', message: 'artifact 路徑無效' }
      }
      const artifactPath = resolve(baseDir, artifact.relative_path)
      if (!pathStartsWith(resolve(baseDir), artifactPath)) {
        return { ok: false, code: 'ARTIFACT_INVALID', message: 'artifact 路徑逃逸' }
      }
      if (!existsSync(artifactPath) || isSymlink(artifactPath)) {
        return { ok: false, code: 'ARTIFACT_INVALID', message: 'artifact 檔案不存在或為 symlink' }
      }
      const stat = statSync(artifactPath)
      if (!stat.isFile()) {
        return { ok: false, code: 'ARTIFACT_INVALID', message: 'artifact 不是檔案' }
      }
      if (stat.size !== artifact.size_bytes) {
        return { ok: false, code: 'ARTIFACT_INVALID', message: 'artifact 大小與 manifest 不符' }
      }
      const actualSha = await this.hashAsync(artifactPath)
      if (actualSha !== artifact.sha256) {
        return { ok: false, code: 'ARTIFACT_INVALID', message: 'artifact SHA-256 與 manifest 不符' }
      }
      if (artifact.role === 'derived_fif') {
        if (artifact.format !== 'FIF') {
          return { ok: false, code: 'ARTIFACT_INVALID', message: 'derived_fif 格式必須是 FIF' }
        }
        hasFif = true
      }
    }
    if (!hasFif) {
      return { ok: false, code: 'ARTIFACT_INVALID', message: 'manifest 缺少 derived_fif artifact' }
    }
    return { ok: true }
  }

  summarizeRun(runId: string): AnalysisRunSummary {
    const runDir = this.runDirFor(runId)
    if (!existsSync(runDir) || isSymlink(runDir)) {
      return {
        runId,
        jobId: '',
        valid: false,
        loadable: false,
        errorCode: 'RUN_NOT_FOUND',
        errorMessage: '找不到 Run'
      }
    }
    try {
      const { manifest, manifestSha256 } = this.readManifestFile(runDir)
      if (manifest.run_id !== runId) {
        return {
          runId,
          jobId: manifest.job_id,
          valid: false,
          loadable: false,
          errorCode: 'MANIFEST_INVALID',
          errorMessage: 'manifest run_id 與目錄不符'
        }
      }
      const artifactCheck = this.verifyArtifactsSync(manifest, runDir)
      if (!artifactCheck.ok) {
        return {
          runId,
          jobId: manifest.job_id,
          valid: false,
          loadable: false,
          errorCode: artifactCheck.code,
          errorMessage: artifactCheck.message
        }
      }
      return {
        runId,
        jobId: manifest.job_id,
        valid: true,
        loadable: true,
        manifest,
        manifestSha256,
        createdAt: manifest.created_at,
        finishedAt: manifest.finished_at,
        artifactCount: manifest.artifacts.length,
        recipeSha256: manifest.recipe_sha256,
        inputSha256: manifest.input.sha256
      }
    } catch (err) {
      const code = err instanceof RunStoreError ? err.code : 'MANIFEST_INVALID'
      const message = sanitizeAnalysisMessage(err instanceof Error ? err.message : String(err))
      return {
        runId,
        jobId: '',
        valid: false,
        loadable: false,
        errorCode: code,
        errorMessage: message
      }
    }
  }

  listRuns(): AnalysisRunSummary[] {
    if (!existsSync(this.runsRoot) || isSymlink(this.runsRoot)) return []
    let names: string[] = []
    try {
      names = readdirSync(this.runsRoot).filter((name) => isSafeAnalysisSegment(name))
    } catch {
      return []
    }
    const summaries = names
      .map((name) => {
        const path = join(this.runsRoot, name)
        if (isSymlink(path)) {
          return {
            runId: name,
            jobId: '',
            valid: false,
            loadable: false,
            errorCode: 'INVALID_PATH',
            errorMessage: 'Run 目錄不可為 symlink'
          } satisfies AnalysisRunSummary
        }
        try {
          if (!statSync(path).isDirectory()) {
            return {
              runId: name,
              jobId: '',
              valid: false,
              loadable: false,
              errorCode: 'RUN_NOT_FOUND',
              errorMessage: 'Run 路徑不是目錄'
            } satisfies AnalysisRunSummary
          }
        } catch {
          return {
            runId: name,
            jobId: '',
            valid: false,
            loadable: false,
            errorCode: 'RUN_NOT_FOUND',
            errorMessage: '無法讀取 Run 目錄'
          } satisfies AnalysisRunSummary
        }
        return this.summarizeRun(name)
      })
      .sort((a, b) => {
        const ta = a.finishedAt ?? a.createdAt ?? ''
        const tb = b.finishedAt ?? b.createdAt ?? ''
        return tb.localeCompare(ta) || a.runId.localeCompare(b.runId)
      })
    return summaries
  }

  getRun(runId: string): AnalysisRunDetail {
    if (!isSafeAnalysisSegment(runId)) {
      throw new RunStoreError('INVALID_PATH', 'run id 無效')
    }
    const summary = this.summarizeRun(runId)
    if (summary.valid && summary.manifest) {
      return {
        run: summary,
        manifest: summary.manifest,
        artifacts: summary.manifest.artifacts,
        loadable: true
      }
    }
    return {
      run: summary,
      manifest: null,
      artifacts: [],
      loadable: false,
      errorCode: summary.errorCode,
      errorMessage: summary.errorMessage
    }
  }

  getVerifiedRunResult(runId: string, artifactRole = 'derived_fif'): {
    detail: AnalysisRunDetail
    artifact: AnalysisArtifact
    path: string
  } {
    if (!isSafeAnalysisSegment(runId)) {
      throw new RunStoreError('INVALID_PATH', 'run id 無效')
    }
    const detail = this.getRun(runId)
    if (!detail.loadable || !detail.manifest) {
      throw new RunStoreError(
        detail.errorCode ?? 'RUN_NOT_LOADABLE',
        detail.errorMessage ?? 'Run 未通過驗證，無法載入'
      )
    }
    const artifact = detail.artifacts.find((item) => item.role === artifactRole)
    if (!artifact) {
      throw new RunStoreError('ARTIFACT_INVALID', `Run 缺少 artifact：${artifactRole}`)
    }
    if (artifact.format !== 'FIF') {
      throw new RunStoreError('ARTIFACT_INVALID', '載入 artifact 必須是 FIF')
    }
    const runDir = this.runDirFor(runId)
    const artifactPath = resolve(runDir, artifact.relative_path)
    if (!pathStartsWith(resolve(runDir), artifactPath) || !existsSync(artifactPath)) {
      throw new RunStoreError('ARTIFACT_INVALID', 'artifact 路徑無效')
    }
    const actualSha = this.hashSync(artifactPath)
    if (actualSha !== artifact.sha256) {
      throw new RunStoreError('ARTIFACT_INVALID', 'artifact SHA-256 驗證失敗')
    }
    return { detail, artifact, path: artifactPath }
  }

  resolveExportSource(runId: string, kind: 'fif' | 'manifest'): { path: string; suggestedName: string } {
    if (!isSafeAnalysisSegment(runId)) throw new RunStoreError('INVALID_PATH', 'run id 無效')
    const detail = this.getRun(runId)
    if (!detail.loadable || !detail.manifest) {
      throw new RunStoreError(
        detail.errorCode ?? 'RUN_NOT_LOADABLE',
        detail.errorMessage ?? 'Run 未通過驗證，無法匯出'
      )
    }
    const runDir = this.runDirFor(runId)
    if (kind === 'manifest') {
      const manifestPath = join(runDir, 'manifest.json')
      if (!existsSync(manifestPath)) throw new RunStoreError('ARTIFACT_INVALID', 'manifest 不存在')
      return { path: manifestPath, suggestedName: `${runId}-manifest.json` }
    }
    const verification = this.getVerifiedRunResult(runId, 'derived_fif')
    return { path: verification.path, suggestedName: `${runId}-derived.fif` }
  }

  async verifyStagingForPublish(options: {
    runId: string
    jobId: string
    recipe: unknown
    inputSha256Before: string
    inputSha256After: string
    workerResult: unknown
    duringValidation?: () => Promise<void> | void
    afterManifestRead?: () => Promise<void> | void
    afterArtifactsVerified?: () => Promise<void> | void
  }): Promise<{ manifest: AnalysisRunManifest; manifestSha256: string }> {
    const stagingDir = this.stagingDirFor(options.runId)
    if (!existsSync(stagingDir) || isSymlink(stagingDir)) {
      throw new RunStoreError('STAGING_INVALID', '找不到 staging 目錄')
    }
    const result = options.workerResult
    if (!isAnalysisRecord(result)) {
      throw new RunStoreError('VERIFICATION_FAILED', 'worker 未回傳有效結果')
    }
    const verification = result.verification
    if (!isAnalysisRecord(verification)) {
      throw new RunStoreError('VERIFICATION_FAILED', '缺少數值驗證結果')
    }
    if (verification.fif_roundtrip !== true) {
      throw new RunStoreError('VERIFICATION_FAILED', 'FIF 存讀往返驗證未通過')
    }
    const maxDiff = verification.max_abs_diff_uv
    const tolerance = 1e-3
    if (
      typeof maxDiff !== 'number' ||
      !Number.isFinite(maxDiff) ||
      maxDiff < 0 ||
      maxDiff > tolerance
    ) {
      throw new RunStoreError('VERIFICATION_FAILED', 'FIF 數值誤差超過容差')
    }
    if (verification.annotations_ok === false || verification.events_ok === false) {
      throw new RunStoreError('VERIFICATION_FAILED', 'annotations／events 驗證未通過')
    }
    if (!isSha256Hex(options.inputSha256Before) || options.inputSha256Before !== options.inputSha256After) {
      throw new RunStoreError('INPUT_CHANGED_DURING_RUN', '來源檔案在執行期間被變更')
    }
    if (verification.source_hash_start !== options.inputSha256Before) {
      throw new RunStoreError('INPUT_CHANGED_DURING_RUN', 'worker 開始前來源 hash 不符')
    }
    if (verification.source_hash_end !== options.inputSha256After) {
      throw new RunStoreError('INPUT_CHANGED_DURING_RUN', 'worker 完成前來源 hash 不符')
    }
    await options.duringValidation?.()
    const manifestPath = join(stagingDir, 'manifest.json')
    if (!existsSync(manifestPath) || isSymlink(manifestPath)) {
      throw new RunStoreError('MANIFEST_INVALID', 'staging 缺少 manifest.json')
    }
    const manifestRaw = readFileSync(manifestPath)
    const actualManifestSha = createHash('sha256').update(manifestRaw).digest('hex')
    const reportedManifestSha = result.manifest_sha256
    if (typeof reportedManifestSha !== 'string' || actualManifestSha !== reportedManifestSha) {
      throw new RunStoreError('MANIFEST_INVALID', 'manifest SHA-256 與 worker 回報不符')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(manifestRaw.toString('utf8'))
    } catch {
      throw new RunStoreError('MANIFEST_INVALID', 'manifest.json 不是有效 JSON')
    }
    const validation = validateAnalysisRunManifest(parsed)
    if (!validation.ok) {
      throw new RunStoreError(
        'MANIFEST_INVALID',
        `manifest 驗證失敗：${validation.errors.map((e) => e.message).join('；')}`
      )
    }
    await options.afterManifestRead?.()
    const manifest = validation.value
    if (manifest.run_id !== options.runId) {
      throw new RunStoreError('MANIFEST_INVALID', 'manifest run_id 不符')
    }
    if (manifest.job_id !== options.jobId) {
      throw new RunStoreError('MANIFEST_INVALID', 'manifest job_id 不符')
    }
    if (manifest.status !== 'completed' || manifest.error !== null) {
      throw new RunStoreError('MANIFEST_INVALID', 'manifest 未標示 completed')
    }
    if (typeof result.recipe_sha256 === 'string' && manifest.recipe_sha256 !== result.recipe_sha256) {
      throw new RunStoreError('VERIFICATION_FAILED', 'manifest recipe_sha256 與 worker 回報不符')
    }
    const recipeValidation = validateAnalysisRecipeShape(options.recipe)
    if (recipeValidation.ok) {
      const requestedSha = recipeValidation.value.input.sha256
      if (manifest.input.sha256 !== requestedSha || options.inputSha256Before !== requestedSha) {
        throw new RunStoreError('INPUT_SHA256_MISMATCH', '輸入 SHA-256 與 Recipe 不符')
      }
    }
    if (manifest.input.sha256 !== options.inputSha256After) {
      throw new RunStoreError('INPUT_CHANGED_DURING_RUN', 'manifest 輸入 hash 與實際不符')
    }
    if (!isSha256Hex(result.input_sha256) || result.input_sha256 !== options.inputSha256Before) {
      throw new RunStoreError('VERIFICATION_FAILED', 'worker 回報輸入 hash 不符')
    }
    const artifactCheck = await this.verifyArtifactsAsync(manifest, stagingDir)
    if (!artifactCheck.ok) {
      throw new RunStoreError(artifactCheck.code, artifactCheck.message)
    }
    await options.afterArtifactsVerified?.()
    return { manifest, manifestSha256: actualManifestSha }
  }

  publishStaging(runId: string): string {
    if (!isSafeAnalysisSegment(runId)) throw new RunStoreError('INVALID_PATH', 'run_id 無效')
    const stagingDir = this.stagingDirFor(runId)
    const runDir = this.runDirFor(runId)
    if (!existsSync(stagingDir) || isSymlink(stagingDir)) {
      throw new RunStoreError('STAGING_INVALID', '找不到可發布的 staging 目錄')
    }
    if (existsSync(runDir)) {
      throw new RunStoreError('RUN_ALREADY_EXISTS', 'Run 目錄已存在，不可覆寫')
    }
    mkdirSync(this.runsRoot, { recursive: true })
    this.ensureDirNoSymlink(this.runsRoot, this.rootDir)
    // Owner metadata/lock are staging-only; remove them before atomic rename.
    for (const file of [OWNER_FILE, LOCK_FILE]) {
      const p = join(stagingDir, file)
      if (existsSync(p)) {
        try {
          unlinkSync(p)
        } catch {
          /* ignore */
        }
      }
    }
    // Atomic same-filesystem rename. No async boundary here.
    try {
      renameSync(stagingDir, runDir)
    } catch (err) {
      throw new RunStoreError('PUBLISH_FAILED', '無法原子發布 Run 目錄')
    }
    return runDir
  }

  /**
   * Reconcile published runs at startup: verify manifests and backfill a
   * missing completed audit entry with recovered=true. Idempotent by
   * run_id/manifest_sha256; never modifies run files.
   */
  async reconcileRuns(): Promise<{
    valid: string[]
    invalid: Array<{ runId: string; errorCode: string; errorMessage: string }>
    recovered: string[]
  }> {
    const valid: string[] = []
    const invalid: Array<{ runId: string; errorCode: string; errorMessage: string }> = []
    const recovered: string[] = []
    if (!existsSync(this.runsRoot) || isSymlink(this.runsRoot)) {
      return { valid, invalid, recovered }
    }
    let names: string[] = []
    try {
      names = readdirSync(this.runsRoot).filter((name) => isSafeAnalysisSegment(name))
    } catch {
      return { valid, invalid, recovered }
    }
    for (const runId of names) {
      const runDir = this.runDirFor(runId)
      if (isSymlink(runDir) || !existsSync(runDir)) {
        invalid.push({ runId, errorCode: 'INVALID_PATH', errorMessage: 'Run 目錄無效或為 symlink' })
        continue
      }
      let manifest: AnalysisRunManifest
      let manifestSha256: string
      try {
        const loaded = this.readManifestFile(runDir)
        manifest = loaded.manifest
        manifestSha256 = loaded.manifestSha256
      } catch (err) {
        const code = err instanceof RunStoreError ? err.code : 'MANIFEST_INVALID'
        const message = sanitizeAnalysisMessage(err instanceof Error ? err.message : String(err))
        invalid.push({ runId, errorCode: code, errorMessage: message })
        continue
      }
      if (manifest.run_id !== runId) {
        invalid.push({ runId, errorCode: 'MANIFEST_INVALID', errorMessage: 'manifest run_id 與目錄不符' })
        continue
      }
      const artifactCheck = this.verifyArtifactsSync(manifest, runDir)
      if (!artifactCheck.ok) {
        invalid.push({ runId, errorCode: artifactCheck.code, errorMessage: artifactCheck.message })
        continue
      }
      valid.push(runId)
      if (this.auditLogger && !this.auditLogger.hasCompletedForRun(runId, manifestSha256)) {
        this.auditLogger.record('eeg_analysis_job_completed', {
          job_id: manifest.job_id,
          run_id: runId,
          input_sha256: manifest.input.sha256,
          recipe_sha256: manifest.recipe_sha256,
          status: 'completed',
          manifest_sha256: manifestSha256,
          artifacts: manifest.artifacts.map((artifact) => ({
            role: artifact.role,
            size_bytes: artifact.size_bytes,
            sha256: artifact.sha256
          })),
          recovered: true
        })
        recovered.push(runId)
      }
    }
    return { valid, invalid, recovered }
  }
}

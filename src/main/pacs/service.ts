import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  DicomInstanceMeta,
  PacsConnectionStatus,
  PacsInstance,
  PacsInstanceRef,
  PacsProfilesState,
  PacsQuery,
  PacsRetrieveResult,
  PacsSeries,
  PacsStudy,
  PacsTransferProgress
} from '../../shared/types'
import type { DicomService } from '../dicom/service'
import { DicomwebClient, PacsError, sanitizeText } from './dicomweb'
import {
  DIMSE_UNSUPPORTED_WAVEFORM_GUIDANCE,
  DimseError,
  dimseEcho,
  dimseFindInstances,
  dimseFindSeries,
  dimseFindStudies,
  dimseGet,
  dimseSupportsStorageSopClass,
  dimseTargetFromProfile
} from './dimse'
import type { HttpAuth } from './http'
import { buildAuthHeader, type PacsProfileStore, type StoredPacsProfile } from './profiles'

export class PacsServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'PacsServiceError'
  }
}

export interface PacsServiceOptions {
  store: PacsProfileStore
  /** Resolves the current PACS timeout from settings on every request. */
  getTimeoutMs: () => number
  dicomService: DicomService
  /** Base directory for cached PACS DICOM files. */
  cacheDir: string
  emitProgress?: (progress: PacsTransferProgress) => void
  now?: () => Date
}

function safeDirName(value: string): string {
  const cleaned = value.replace(/[^0-9A-Za-z._-]/g, '_').slice(0, 100)
  return cleaned === '' ? 'profile' : cleaned
}

function safeUidName(value: string): string {
  const cleaned = value.replace(/[^0-9.]/g, '_').slice(0, 120)
  return cleaned === '' ? `instance-${Date.now()}` : cleaned
}

function cleanQuery(query: PacsQuery | undefined | null): PacsQuery {
  const out: PacsQuery = {}
  if (!query || typeof query !== 'object') return out
  const take = (value: unknown): string => (typeof value === 'string' ? sanitizeText(value, 128) : '')
  const patientName = take(query.patientName)
  if (patientName) out.patientName = patientName
  const patientId = take(query.patientId)
  if (patientId) out.patientId = patientId
  const from = take(query.studyDateFrom)
  if (from) out.studyDateFrom = from
  const to = take(query.studyDateTo)
  if (to) out.studyDateTo = to
  const modality = take(query.modality)
  if (modality) out.modality = modality
  const accessionNumber = take(query.accessionNumber)
  if (accessionNumber) out.accessionNumber = accessionNumber
  const studyDescription = take(query.studyDescription)
  if (studyDescription) out.studyDescription = studyDescription
  return out
}

function requireUid(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PacsServiceError('VALIDATION_ERROR', `缺少 ${label}`)
  }
  const cleaned = value.trim()
  if (cleaned.length > 128 || !/^[0-9.]+$/.test(cleaned)) {
    throw new PacsServiceError('VALIDATION_ERROR', `${label} 格式無效`)
  }
  return cleaned
}

function codedMessage(err: unknown): { code: string; message: string } {
  if (err && typeof err === 'object') {
    const coded = err as { code?: unknown; message?: unknown }
    return {
      code: typeof coded.code === 'string' && coded.code !== '' ? coded.code : 'PACS_ERROR',
      message: typeof coded.message === 'string' && coded.message !== '' ? coded.message : 'PACS 操作失敗'
    }
  }
  return { code: 'PACS_ERROR', message: typeof err === 'string' && err !== '' ? err : 'PACS 操作失敗' }
}

/**
 * Coordinates PACS profile connections, DICOMweb (QIDO/WADO-RS) and DIMSE
 * (C-ECHO/C-FIND/C-GET) operations. Plaintext secrets never leave this class
 * and are never included in error messages or progress events.
 */
export class PacsService {
  private readonly statuses = new Map<string, PacsConnectionStatus>()
  private readonly emitProgress: ((progress: PacsTransferProgress) => void) | undefined
  private readonly now: () => Date

  constructor(private readonly options: PacsServiceOptions) {
    this.emitProgress = options.emitProgress
    this.now = options.now ?? (() => new Date())
  }

  get store(): PacsProfileStore {
    return this.options.store
  }

  listProfiles(): PacsProfilesState {
    return this.options.store.getState()
  }

  deleteProfile(id: string): boolean {
    const deleted = this.options.store.deleteProfile(id)
    if (deleted) this.statuses.delete(id)
    return deleted
  }

  setActiveProfile(id: string | null): boolean {
    return this.options.store.setActiveProfile(id)
  }

  getStatus(profileId: string): PacsConnectionStatus {
    return this.statuses.get(profileId) ?? { profileId, state: 'untested' }
  }

  private setStatus(profileId: string, status: PacsConnectionStatus): PacsConnectionStatus {
    this.statuses.set(profileId, status)
    return status
  }

  private rawConnection(profileId: string): { profile: StoredPacsProfile; secret: string | null } {
    if (typeof profileId !== 'string' || profileId.trim() === '') {
      throw new PacsServiceError('VALIDATION_ERROR', '缺少 PACS 設定檔 ID')
    }
    const conn = this.options.store.getConnection(profileId.trim())
    if (!conn) throw new PacsServiceError('PROFILE_NOT_FOUND', '找不到指定的 PACS 設定檔')
    return conn
  }

  private clientFor(profileId: string): { client: DicomwebClient; profile: StoredPacsProfile } {
    const { profile, secret } = this.rawConnection(profileId)
    if (profile.protocol !== 'dicomweb') {
      throw new PacsServiceError('PROTOCOL_MISMATCH', '此設定檔不是 DICOMweb 設定檔，無法執行 DICOMweb 操作')
    }
    if (!profile.baseUrl) throw new PacsServiceError('INVALID_PROFILE', 'DICOMweb 設定檔缺少 Base URL')
    let auth: HttpAuth | undefined
    const authType = profile.authType ?? 'none'
    if (authType === 'basic') {
      if (!secret) throw new PacsServiceError('INVALID_PROFILE', 'DICOMweb 設定檔需要 Basic 密碼，請重新編輯設定檔')
      auth = { type: 'basic', username: profile.username ?? '', password: secret }
    } else if (authType === 'bearer') {
      if (!secret) throw new PacsServiceError('INVALID_PROFILE', 'DICOMweb 設定檔需要 Bearer Token，請重新編輯設定檔')
      auth = { type: 'bearer', token: secret }
    }
    const client = new DicomwebClient({
      baseUrl: profile.baseUrl,
      verifyTls: profile.verifyTls !== false,
      timeoutMs: this.options.getTimeoutMs(),
      ...(auth ? { auth } : {})
    })
    return { client, profile }
  }

  private targetFor(profileId: string) {
    const { profile } = this.rawConnection(profileId)
    if (profile.protocol !== 'dimse') {
      throw new PacsServiceError('PROTOCOL_MISMATCH', '此設定檔不是 DIMSE 設定檔，無法執行 DIMSE 操作')
    }
    return dimseTargetFromProfile(
      {
        ...(profile.host !== undefined ? { host: profile.host } : {}),
        ...(profile.port !== undefined ? { port: profile.port } : {}),
        ...(profile.calledAeTitle !== undefined ? { calledAeTitle: profile.calledAeTitle } : {}),
        ...(profile.callingAeTitle !== undefined ? { callingAeTitle: profile.callingAeTitle } : {})
      },
      this.options.getTimeoutMs()
    )
  }

  /** Build the auth header used for outbound DICOMweb requests (test helper). */
  authHeaderFor(profile: StoredPacsProfile, secret: string | null): Record<string, string> {
    if (profile.protocol !== 'dicomweb') return {}
    return buildAuthHeader(profile.authType ?? 'none', profile.username, secret)
  }

  async testConnection(profileId: string): Promise<PacsConnectionStatus> {
    const conn = this.rawConnection(profileId)
    const id = conn.profile.id
    this.setStatus(id, { profileId: id, state: 'testing' })
    try {
      let latencyMs: number
      if (conn.profile.protocol === 'dicomweb') {
        const { client } = this.clientFor(id)
        latencyMs = (await client.testConnection()).latencyMs
      } else {
        latencyMs = (await dimseEcho(this.targetFor(id))).latencyMs
      }
      return this.setStatus(id, {
        profileId: id,
        state: 'success',
        latencyMs: Math.max(0, Math.round(latencyMs)),
        testedAt: this.now().toISOString()
      })
    } catch (err) {
      const { message } = codedMessage(err)
      const testedAt = this.now().toISOString()
      // The connection test completed with a failure status; callers display
      // the reason from the status without treating the IPC call as broken.
      return this.setStatus(id, { profileId: id, state: 'error', message, testedAt })
    }
  }

  async queryStudies(profileId: string, rawQuery: PacsQuery): Promise<PacsStudy[]> {
    const { profile } = this.rawConnection(profileId)
    const query = cleanQuery(rawQuery)
    if (profile.protocol === 'dicomweb') {
      return this.clientFor(profileId).client.queryStudies(query)
    }
    return dimseFindStudies(this.targetFor(profileId), query)
  }

  async querySeries(profileId: string, studyInstanceUid: string): Promise<PacsSeries[]> {
    const studyUid = requireUid(studyInstanceUid, 'StudyInstanceUID')
    const { profile } = this.rawConnection(profileId)
    if (profile.protocol === 'dicomweb') {
      return this.clientFor(profileId).client.querySeries(studyUid)
    }
    return dimseFindSeries(this.targetFor(profileId), studyUid)
  }

  async queryInstances(profileId: string, studyInstanceUid: string, seriesInstanceUid: string): Promise<PacsInstance[]> {
    const studyUid = requireUid(studyInstanceUid, 'StudyInstanceUID')
    const seriesUid = requireUid(seriesInstanceUid, 'SeriesInstanceUID')
    const { profile } = this.rawConnection(profileId)
    if (profile.protocol === 'dicomweb') {
      return this.clientFor(profileId).client.queryInstances(studyUid, seriesUid)
    }
    return dimseFindInstances(this.targetFor(profileId), studyUid, seriesUid)
  }

  async retrieveDicomwebInstance(profileId: string, ref: PacsInstanceRef): Promise<DicomInstanceMeta> {
    if (!ref || typeof ref !== 'object') throw new PacsServiceError('VALIDATION_ERROR', '缺少 instance 參照')
    const studyUid = requireUid(ref.studyInstanceUid, 'StudyInstanceUID')
    const seriesUid = requireUid(ref.seriesInstanceUid, 'SeriesInstanceUID')
    const sopUid = requireUid(ref.sopInstanceUid, 'SOPInstanceUID')
    const { client, profile } = this.clientFor(profileId)
    const buffers = await client.retrieveInstance({
      studyInstanceUid: studyUid,
      seriesInstanceUid: seriesUid,
      sopInstanceUid: sopUid
    })
    const buffer = buffers[0]
    if (!buffer || buffer.length === 0) {
      throw new PacsServiceError('INVALID_RESPONSE', '伺服器未回傳任何 DICOM 影像')
    }
    const dir = join(this.options.cacheDir, safeDirName(profile.id))
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, `${safeUidName(sopUid)}.dcm`)
    const tmpPath = `${filePath}.${randomUUID().slice(0, 8)}.part`
    const bufferSha256 = createHash('sha256').update(buffer).digest('hex')
    writeFileSync(tmpPath, buffer, { mode: 0o600 })
    renameSync(tmpPath, filePath)
    try {
      const cached = readFileSync(filePath)
      const cachedSha256 = createHash('sha256').update(cached).digest('hex')
      if (cachedSha256 !== bufferSha256) {
        rmSync(filePath, { force: true })
        throw new PacsServiceError('CACHE_HASH_MISMATCH', '快取檔案 SHA-256 與下載內容不一致')
      }
      const meta = this.options.dicomService.importBuffer(buffer, {
        source: 'pacs',
        sourcePath: filePath
      })
      if (meta.sopInstanceUid !== sopUid) {
        rmSync(filePath, { force: true })
        throw new PacsServiceError(
          'SOP_UID_MISMATCH',
          `下載的 SOP Instance UID（${meta.sopInstanceUid}）與請求不符`
        )
      }
      return { ...meta, contentSha256: bufferSha256 }
    } catch (err) {
      const { code, message } = codedMessage(err)
      throw new PacsServiceError(code, message)
    }
  }

  private emit(progress: PacsTransferProgress): void {
    try {
      this.emitProgress?.(progress)
    } catch {
      /* listener failures must not break transfers */
    }
  }

  async retrieveDimse(
    profileId: string,
    level: 'study' | 'series',
    studyInstanceUid: string,
    seriesInstanceUid?: string
  ): Promise<PacsRetrieveResult> {
    if (level !== 'study' && level !== 'series') {
      throw new PacsServiceError('VALIDATION_ERROR', '擷取層級必須是 study 或 series')
    }
    const studyUid = requireUid(studyInstanceUid, 'StudyInstanceUID')
    const seriesUid = level === 'series' ? requireUid(seriesInstanceUid, 'SeriesInstanceUID') : undefined
    const { profile } = this.rawConnection(profileId)
    const target = this.targetFor(profileId)
    // Preflight C-FIND to reject unsupported SOP Classes (e.g. Routine Scalp EEG
    // Waveform .9.7.1) before creating a local C-STORE SCP port or association.
    const sopClassUids = new Set<string>()
    try {
      const seriesUids =
        level === 'series'
          ? [seriesUid as string]
          : (await dimseFindSeries(target, studyUid)).map((series) => series.seriesInstanceUid)
      for (const uid of seriesUids) {
        const instances = await dimseFindInstances(target, studyUid, uid)
        for (const instance of instances) {
          if (instance.sopClassUid) sopClassUids.add(instance.sopClassUid)
        }
      }
    } catch {
      // Discovery failure must not hide the actual C-GET outcome; proceed.
    }
    const unsupported = [...sopClassUids].filter((uid) => !dimseSupportsStorageSopClass(uid))
    if (unsupported.length > 0) {
      throw new PacsServiceError(
        'CGET_SOP_CLASS_UNSUPPORTED',
        `${DIMSE_UNSUPPORTED_WAVEFORM_GUIDANCE}（不支援的 SOP Class：${unsupported.join(', ')}）`
      )
    }
    const transferId = randomUUID()
    const dir = join(this.options.cacheDir, safeDirName(profile.id), `dimse-${transferId}`)
    mkdirSync(dir, { recursive: true })
    const base: Omit<PacsTransferProgress, 'completed' | 'remaining' | 'failures' | 'warnings' | 'done'> = {
      transferId,
      profileId: profile.id,
      level
    }
    this.emit({ ...base, completed: 0, remaining: 0, failures: 0, warnings: 0, done: false })

    const tracker: {
      last: { completed: number; remaining: number; failures: number; warnings: number } | null
    } = { last: null }
    try {
      const result = await dimseGet(target, {
        level,
        studyInstanceUid: studyUid,
        ...(seriesUid !== undefined ? { seriesInstanceUid: seriesUid } : {}),
        cacheDir: dir,
        timeoutMs: target.timeoutMs,
        ...(sopClassUids.size > 0 ? { sopClassUids: [...sopClassUids] } : {}),
        onProgress: (p) => {
          const snapshot = {
            completed: p.completed,
            remaining: p.remaining,
            failures: p.failures,
            warnings: p.warnings
          }
          tracker.last = snapshot
          this.emit({ ...base, ...snapshot, done: false })
        }
      })
      const imported = this.options.dicomService.importPaths(result.savedPaths, { source: 'pacs' })
      const failures = result.failures + imported.errors.length
      const warnings = result.warnings
      const messages: string[] = []
      if (result.message) messages.push(result.message)
      if (imported.errors.length > 0) {
        messages.push(
          `${imported.errors.length} 個已接收檔案無法解析：${imported.errors[0]?.message ?? '未知錯誤'}`
        )
      }
      const message = messages.length > 0 ? messages.join('；') : undefined
      const completed = imported.imported.length
      this.emit({
        ...base,
        completed,
        remaining: 0,
        failures,
        warnings,
        done: true,
        ...(message !== undefined ? { message } : {})
      })
      return {
        transferId,
        instances: imported.imported,
        failures,
        warnings,
        ...(message !== undefined ? { message } : {})
      }
    } catch (err) {
      const { code, message } = codedMessage(err)
      // Clean up partially written files from an aborted transfer.
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* ignore cleanup errors */
      }
      const last = tracker.last
      this.emit({
        ...base,
        completed: last?.completed ?? 0,
        remaining: last?.remaining ?? 0,
        failures: (last?.failures ?? 0) + 1,
        warnings: last?.warnings ?? 0,
        done: true,
        message
      })
      if (err instanceof DimseError || err instanceof PacsError || err instanceof PacsServiceError) throw err
      throw new PacsServiceError(code, message)
    }
  }
}

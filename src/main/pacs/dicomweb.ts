import type {
  PacsInstance,
  PacsInstanceRef,
  PacsQuery,
  PacsSeries,
  PacsStudy
} from '../../shared/types'
import { PacsHttpError, httpRequest, type HttpAuth } from './http'

export class PacsError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'PacsError'
  }
}

export const WADO_ACCEPT = 'multipart/related; type="application/dicom", application/dicom'

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

/** Remove control characters and angle brackets so display text can never be interpreted as HTML. */
export function sanitizeText(value: unknown, maxLength = 256): string {
  if (typeof value !== 'string') return ''
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) {
      if (ch === '\n' || ch === '\t' || ch === '\r') out += ' '
      continue
    }
    if (ch === '<' || ch === '>') continue
    out += ch
  }
  out = out.replace(/\s+/g, ' ').trim()
  if (out.length > maxLength) out = `${out.slice(0, maxLength - 1)}…`
  return out
}

function sanitizeUid(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u0020\u007f]/g, '').trim()
}

// ---------------------------------------------------------------------------
// DICOM JSON helpers
// ---------------------------------------------------------------------------

export type DicomJson = Record<string, unknown>

function tagObject(tag: string): Record<string, unknown> | undefined {
  return undefined
}

function fieldOf(obj: DicomJson, tag: string): Record<string, unknown> | undefined {
  const value = obj[tag]
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function valuesOf(obj: DicomJson, tag: string): unknown[] {
  const field = fieldOf(obj, tag)
  if (!field) return []
  const value = field.Value
  return Array.isArray(value) ? value : []
}

export function getDicomString(obj: DicomJson, tag: string): string {
  const values = valuesOf(obj, tag)
  for (const v of values) {
    if (typeof v === 'string') return sanitizeText(v)
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
    if (typeof v === 'object' && v !== null) {
      // Person Name (PN) values are objects with Alphabetic / Ideographic / Phonetic.
      const pn = v as Record<string, unknown>
      const parts = [pn.Alphabetic, pn.Ideographic, pn.Phonetic]
        .filter((part): part is string => typeof part === 'string' && part !== '')
      if (parts.length > 0) return sanitizeText(parts.join(' = '))
    }
  }
  return ''
}

export function getDicomNumber(obj: DicomJson, tag: string): number | null {
  for (const v of valuesOf(obj, tag)) {
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v)
      if (Number.isFinite(n)) return n
    }
  }
  return null
}

function getDicomStrings(obj: DicomJson, tag: string): string[] {
  const values = valuesOf(obj, tag)
  const out: string[] = []
  for (const v of values) {
    if (typeof v === 'string') {
      const s = sanitizeText(v)
      if (s !== '') out.push(s)
    }
  }
  return out
}

function getDicomUid(obj: DicomJson, tag: string): string {
  for (const v of valuesOf(obj, tag)) {
    if (typeof v === 'string') {
      const uid = sanitizeUid(v)
      if (uid !== '') return uid
    }
  }
  return ''
}

export function mapDicomJsonStudies(raw: unknown): PacsStudy[] {
  if (!Array.isArray(raw)) throw new PacsError('INVALID_RESPONSE', '伺服器回應不是合法的 DICOM JSON 陣列')
  const studies: PacsStudy[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const obj = entry as DicomJson
    const studyInstanceUid = getDicomUid(obj, '0020000D')
    if (studyInstanceUid === '') continue
    studies.push({
      studyInstanceUid,
      patientName: getDicomString(obj, '00100010'),
      patientId: getDicomString(obj, '00100020'),
      studyDate: getDicomString(obj, '00080020'),
      studyDescription: getDicomString(obj, '00081030'),
      modalities: getDicomStrings(obj, '00080061').join('\\'),
      accessionNumber: getDicomString(obj, '00080050'),
      numberOfSeries: getDicomNumber(obj, '00201206'),
      numberOfInstances: getDicomNumber(obj, '00201208')
    })
  }
  return studies
}

export function mapDicomJsonSeries(raw: unknown, studyInstanceUid: string): PacsSeries[] {
  if (!Array.isArray(raw)) throw new PacsError('INVALID_RESPONSE', '伺服器回應不是合法的 DICOM JSON 陣列')
  const series: PacsSeries[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const obj = entry as DicomJson
    const seriesInstanceUid = getDicomUid(obj, '0020000E')
    if (seriesInstanceUid === '') continue
    series.push({
      studyInstanceUid: getDicomUid(obj, '0020000D') || studyInstanceUid,
      seriesInstanceUid,
      modality: getDicomString(obj, '00080060'),
      seriesDescription: getDicomString(obj, '0008103E'),
      seriesNumber: getDicomString(obj, '00200011'),
      numberOfInstances: getDicomNumber(obj, '00201209')
    })
  }
  return series
}

export function mapDicomJsonInstances(
  raw: unknown,
  studyInstanceUid: string,
  seriesInstanceUid: string
): PacsInstance[] {
  if (!Array.isArray(raw)) throw new PacsError('INVALID_RESPONSE', '伺服器回應不是合法的 DICOM JSON 陣列')
  const instances: PacsInstance[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const obj = entry as DicomJson
    const sopInstanceUid = getDicomUid(obj, '00080018')
    if (sopInstanceUid === '') continue
    const instanceNumber = getDicomNumber(obj, '00200013')
    const rows = getDicomNumber(obj, '00280010')
    const columns = getDicomNumber(obj, '00280011')
    instances.push({
      studyInstanceUid: getDicomUid(obj, '0020000D') || studyInstanceUid,
      seriesInstanceUid: getDicomUid(obj, '0020000E') || seriesInstanceUid,
      sopInstanceUid,
      sopClassUid: getDicomUid(obj, '00080016'),
      instanceNumber: instanceNumber === null ? null : Math.trunc(instanceNumber),
      rows: rows === null ? null : Math.trunc(rows),
      columns: columns === null ? null : Math.trunc(columns),
      transferSyntaxUid: getDicomUid(obj, '00020010')
    })
  }
  return instances
}

// ---------------------------------------------------------------------------
// URL builders
// ---------------------------------------------------------------------------

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '')
}

function seg(value: string): string {
  return encodeURIComponent(value)
}

export function buildQidoStudiesUrl(baseUrl: string, query: PacsQuery, options: { limit?: number } = {}): string {
  const params = new URLSearchParams()
  if (query.patientName) params.set('PatientName', query.patientName)
  if (query.patientId) params.set('PatientID', query.patientId)
  if (query.studyDateFrom || query.studyDateTo) {
    params.set('StudyDate', `${query.studyDateFrom ?? ''}-${query.studyDateTo ?? ''}`)
  }
  if (query.modality) {
    params.set('ModalitiesInStudy', query.modality)
    // Orthanc also accepts Modality=EEG for study-level QIDO; keep CT/MR queries unchanged.
    if (query.modality.trim().toUpperCase() === 'EEG') params.set('Modality', 'EEG')
  }
  if (query.accessionNumber) params.set('AccessionNumber', query.accessionNumber)
  if (query.studyDescription) params.set('StudyDescription', query.studyDescription)
  if (options.limit !== undefined) params.set('limit', String(options.limit))
  const qs = params.toString()
  return `${trimBase(baseUrl)}/studies${qs ? `?${qs}` : ''}`
}

export function buildQidoSeriesUrl(baseUrl: string, studyInstanceUid: string): string {
  return `${trimBase(baseUrl)}/studies/${seg(studyInstanceUid)}/series`
}

export function buildQidoInstancesUrl(baseUrl: string, studyInstanceUid: string, seriesInstanceUid: string): string {
  return `${trimBase(baseUrl)}/studies/${seg(studyInstanceUid)}/series/${seg(seriesInstanceUid)}/instances`
}

export function buildWadoInstanceUrl(baseUrl: string, ref: PacsInstanceRef): string {
  return `${trimBase(baseUrl)}/studies/${seg(ref.studyInstanceUid)}/series/${seg(ref.seriesInstanceUid)}/instances/${seg(ref.sopInstanceUid)}`
}

// ---------------------------------------------------------------------------
// Content-Type & multipart parsing
// ---------------------------------------------------------------------------

export interface ParsedContentType {
  type: string
  params: Record<string, string>
}

export function parseContentType(header: string | undefined): ParsedContentType {
  if (!header) return { type: '', params: {} }
  const parts: string[] = []
  let current = ''
  let inQuotes = false
  for (const ch of header) {
    if (ch === '"') {
      inQuotes = !inQuotes
      current += ch
    } else if (ch === ';' && !inQuotes) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  parts.push(current)
  const type = (parts[0] ?? '').trim().toLowerCase()
  const params: Record<string, string> = {}
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const key = part.slice(0, eq).trim().toLowerCase()
    let value = part.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1)
    }
    params[key] = value
  }
  return { type, params }
}

export interface MultipartPart {
  headers: Record<string, string>
  body: Buffer
}

export interface ParsedMultipart {
  boundary: string
  parts: MultipartPart[]
}

/** Parse a multipart/related body into its parts (binary safe). */
export function parseMultipartRelated(contentType: string, body: Buffer): ParsedMultipart {
  const parsed = parseContentType(contentType)
  const boundary = parsed.params['boundary']
  if (!boundary) throw new PacsError('INVALID_RESPONSE', 'multipart 回應缺少 boundary 參數')
  const boundaryBuf = Buffer.from(`--${boundary}`, 'latin1')
  const crlfBoundary = Buffer.from(`\r\n--${boundary}`, 'latin1')
  const lfBoundary = Buffer.from(`\n--${boundary}`, 'latin1')
  const crlf2 = Buffer.from('\r\n\r\n', 'latin1')
  const lf2 = Buffer.from('\n\n', 'latin1')
  const parts: MultipartPart[] = []

  let pos = body.indexOf(boundaryBuf)
  if (pos === -1) throw new PacsError('INVALID_RESPONSE', 'multipart 回應格式無效（找不到 boundary）')
  let guard = 0
  while (pos !== -1 && guard < 10000) {
    guard++
    const afterBoundary = pos + boundaryBuf.length
    // Closing delimiter: --boundary--
    if (body[afterBoundary] === 0x2d && body[afterBoundary + 1] === 0x2d) break
    // Skip optional transport padding and the line break after the delimiter.
    let lineEnd = body.indexOf(0x0a, afterBoundary)
    if (lineEnd === -1) break
    const partStart = lineEnd + 1
    let headerEnd = -1
    let bodyStart = -1
    if (body[partStart] === 0x0d && body[partStart + 1] === 0x0a) {
      // No part headers: the blank line is immediately after the delimiter line.
      headerEnd = partStart
      bodyStart = partStart + 2
    } else if (body[partStart] === 0x0a) {
      headerEnd = partStart
      bodyStart = partStart + 1
    } else {
      // Headers end at the first blank line.
      const hCrlf = body.indexOf(crlf2, partStart)
      const hLf = body.indexOf(lf2, partStart)
      if (hCrlf !== -1 && (hLf === -1 || hCrlf <= hLf)) {
        // Make sure a \n\n inside a \r\n\r\n is not chosen as the earlier LF separator.
        if (hLf === hCrlf + 1) {
          headerEnd = hCrlf
        } else if (hLf !== -1 && hLf < hCrlf) {
          headerEnd = hLf
        } else {
          headerEnd = hCrlf
        }
      } else if (hLf !== -1) {
        headerEnd = hLf
      }
      if (headerEnd === -1) throw new PacsError('INVALID_RESPONSE', 'multipart 回應格式無效（part 缺少標頭結尾）')
      bodyStart = body.slice(headerEnd, headerEnd + 4).equals(crlf2) ? headerEnd + 4 : headerEnd + 2
    }
    // Find the next boundary preceded by a line break.
    const nextCrlf = body.indexOf(crlfBoundary, bodyStart)
    const nextLf = body.indexOf(lfBoundary, bodyStart)
    let boundaryStart = -1
    let bodyEnd = -1
    if (nextCrlf !== -1 && (nextLf === -1 || nextCrlf <= nextLf)) {
      boundaryStart = nextCrlf
      bodyEnd = nextCrlf
    } else if (nextLf !== -1) {
      // Ignore the LF that is part of a CRLF pair already considered.
      if (nextCrlf !== -1 && nextLf === nextCrlf + 1) {
        boundaryStart = nextCrlf
        bodyEnd = nextCrlf
      } else {
        boundaryStart = nextLf
        bodyEnd = nextLf
      }
    }
    if (boundaryStart === -1) throw new PacsError('INVALID_RESPONSE', 'multipart 回應格式無效（缺少結束 boundary）')
    const rawHeaders = body.slice(partStart, headerEnd).toString('utf8')
    const headers: Record<string, string> = {}
    for (const line of rawHeaders.split(/\r?\n/)) {
      const colon = line.indexOf(':')
      if (colon === -1) continue
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
    }
    parts.push({ headers, body: body.subarray(bodyStart, bodyEnd) })
    // Continue at the boundary delimiter (skip the preceding CRLF/LF).
    pos = boundaryStart + (body[boundaryStart] === 0x0d ? 2 : 1)
  }
  return { boundary, parts }
}

/**
 * Extract DICOM Part-10 byte buffers from a WADO-RS response. Supports both
 * multipart/related responses (with or without a transfer-syntax parameter in
 * each part) and a bare application/dicom body.
 */
export function extractDicomParts(contentType: string | undefined, body: Buffer): Buffer[] {
  const { type } = parseContentType(contentType)
  if (type === 'application/dicom') {
    if (body.length === 0) throw new PacsError('INVALID_RESPONSE', '伺服器回傳空的 DICOM 內容')
    return [body]
  }
  if (type === 'multipart/related') {
    const { parts } = parseMultipartRelated(contentType ?? '', body)
    const dicomParts = parts
      .filter((p) => p.body.length > 0)
      .filter((p) => {
        const partType = parseContentType(p.headers['content-type']).type
        return partType === '' || partType === 'application/dicom' || partType === 'application/octet-stream'
      })
      .map((p) => p.body)
    if (dicomParts.length === 0) throw new PacsError('INVALID_RESPONSE', 'multipart 回應中沒有 DICOM 資料')
    return dicomParts
  }
  throw new PacsError('INVALID_RESPONSE', `不支援的回應格式：${type || '未知'}`)
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface DicomwebClientOptions {
  baseUrl: string
  auth?: HttpAuth
  verifyTls: boolean
  timeoutMs: number
}

export function httpStatusError(status: number): PacsError {
  if (status === 401) return new PacsError('AUTH_FAILED', '驗證失敗（HTTP 401）：請檢查帳號密碼或 Token')
  if (status === 403) return new PacsError('AUTH_FAILED', '驗證失敗（HTTP 403）：權限不足')
  if (status === 404) return new PacsError('NOT_FOUND', '找不到資源（HTTP 404）')
  if (status >= 500) return new PacsError('SERVER_ERROR', `伺服器錯誤（HTTP ${status}）`)
  return new PacsError('HTTP_ERROR', `伺服器拒絕請求（HTTP ${status}）`)
}

function parseJsonBody(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    throw new PacsError('INVALID_RESPONSE', '伺服器回應不是合法的 DICOM JSON')
  }
}

export class DicomwebClient {
  constructor(private readonly options: DicomwebClientOptions) {}

  private async request(url: string, headers: Record<string, string> = {}): Promise<{ body: Buffer; headers: Record<string, string | string[] | undefined> }> {
    let res
    try {
      res = await httpRequest({
        url,
        method: 'GET',
        headers: { Accept: 'application/json, application/dicom+json', ...headers },
        timeoutMs: this.options.timeoutMs,
        verifyTls: this.options.verifyTls,
        ...(this.options.auth ? { auth: this.options.auth } : {})
      })
    } catch (err) {
      if (err instanceof PacsHttpError) throw new PacsError(err.code, err.message)
      throw err
    }
    if (res.status < 200 || res.status >= 300) throw httpStatusError(res.status)
    return { body: res.body, headers: res.headers }
  }

  /** Minimal connectivity check: GET {base}/studies?limit=1. */
  async testConnection(): Promise<{ latencyMs: number }> {
    const started = Date.now()
    await this.request(buildQidoStudiesUrl(this.options.baseUrl, {}, { limit: 1 }))
    return { latencyMs: Date.now() - started }
  }

  async queryStudies(query: PacsQuery): Promise<PacsStudy[]> {
    const { body } = await this.request(buildQidoStudiesUrl(this.options.baseUrl, query))
    return mapDicomJsonStudies(parseJsonBody(body))
  }

  async querySeries(studyInstanceUid: string): Promise<PacsSeries[]> {
    const { body } = await this.request(buildQidoSeriesUrl(this.options.baseUrl, studyInstanceUid))
    return mapDicomJsonSeries(parseJsonBody(body), studyInstanceUid)
  }

  async queryInstances(studyInstanceUid: string, seriesInstanceUid: string): Promise<PacsInstance[]> {
    const { body } = await this.request(buildQidoInstancesUrl(this.options.baseUrl, studyInstanceUid, seriesInstanceUid))
    return mapDicomJsonInstances(parseJsonBody(body), studyInstanceUid, seriesInstanceUid)
  }

  async retrieveInstance(ref: PacsInstanceRef): Promise<Buffer[]> {
    const { body, headers } = await this.request(buildWadoInstanceUrl(this.options.baseUrl, ref), { Accept: WADO_ACCEPT })
    const contentType = headers['content-type']
    return extractDicomParts(Array.isArray(contentType) ? contentType[0] : contentType, body)
  }
}

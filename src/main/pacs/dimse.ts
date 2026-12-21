import net from 'node:net'
import { mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import {
  Client,
  Dataset,
  Scp,
  Server,
  constants,
  log as dimseLog,
  requests,
  responses
} from 'dcmjs-dimse'
import type {
  PacsInstance,
  PacsQuery,
  PacsSeries,
  PacsStudy
} from '../../shared/types'
import { PacsError, sanitizeText } from './dicomweb'

const { Status, PresentationContextResult, SopClass, StorageClass, TransferSyntax, Priority } = constants
const { CEchoRequest, CFindRequest, CGetRequest, CStoreRequest } = requests
const { CEchoResponse, CFindResponse, CStoreResponse, CGetResponse } = responses

export class DimseError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'DimseError'
  }
}

export interface DimseTarget {
  host: string
  port: number
  callingAeTitle: string
  calledAeTitle: string
  timeoutMs: number
}

export interface DimseQuery {
  patientName?: string
  patientId?: string
  studyDateFrom?: string
  studyDateTo?: string
  modality?: string
  accessionNumber?: string
  studyDescription?: string
}

export type DimseLevel = 'study' | 'series' | 'instances'

export const DIMSE_UNSUPPORTED_WAVEFORM_GUIDANCE =
  'DIMSE C-GET 目前不支援 Routine Scalp EEG Waveform Storage（1.2.840.10008.5.1.4.1.1.9.7.1）；請改用 DICOMweb QIDO/WADO-RS 擷取，或僅以 C-GET 擷取支援的 SC 預覽 Series。'

/** True when dcmjs-dimse can negotiate a C-GET storage sub-operation for this SOP Class. */
export function dimseSupportsStorageSopClass(sopClassUid: string): boolean {
  const uid = (sopClassUid ?? '').trim()
  if (uid === '') return true
  return Object.values(StorageClass as Record<string, string>).includes(uid)
}

function silenceDimseLogs(): void {
  try {
    dimseLog.disableAll()
  } catch {
    /* ignore */
  }
}

function dimseSendOptions(timeoutMs: number) {
  return {
    connectTimeout: timeoutMs,
    associationTimeout: timeoutMs,
    pduTimeout: timeoutMs,
    associationLingerTimeout: 0,
    logCommandDatasets: false,
    logDatasets: false
  }
}

function safeAbort(client: Client): void {
  try {
    client.abort()
  } catch {
    /* the client may not have a network yet */
  }
}

function scheduleLateAbort(client: Client): void {
  const t = setTimeout(() => safeAbort(client), 150)
  if (typeof t.unref === 'function') t.unref()
}

function mapNetworkError(err: unknown, target: DimseTarget): DimseError {
  if (err instanceof DimseError) return err
  const msg = err instanceof Error ? err.message : String(err)
  if (/ECONNREFUSED/i.test(msg)) {
    return new DimseError('CONNECTION_REFUSED', `無法連線至 PACS ${target.host}:${target.port}（連線被拒絕）`)
  }
  if (/ETIMEDOUT|timed? ?out/i.test(msg)) {
    return new DimseError('TIMEOUT', `DIMSE 連線逾時（${target.host}:${target.port}）`)
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) {
    return new DimseError('NETWORK_ERROR', `找不到 PACS 主機：${target.host}`)
  }
  return new DimseError('NETWORK_ERROR', `DIMSE 網路錯誤：${msg}`)
}

function rejectReasonText(reason: unknown): string {
  const n = typeof reason === 'number' ? reason : Number.NaN
  switch (n) {
    case 1:
      return '未提供原因'
    case 2:
      return '不支援 Application Context'
    case 3:
      return '不認識 Calling AE Title'
    case 4:
      return '不認識 Called AE Title'
    case 7:
      return '沒有可接受的 Presentation Context'
    default:
      return '未知原因'
  }
}

function mapRejectError(info: unknown): DimseError {
  if (info && typeof info === 'object') {
    const obj = info as Record<string, unknown>
    const call = (name: string): unknown => {
      const fn = obj[name]
      if (typeof fn === 'function') {
        try {
          return (fn as () => unknown).call(info)
        } catch {
          return undefined
        }
      }
      return fn
    }
    const reason = call('getReason') ?? obj.reason
    const result = call('getResult') ?? obj.result
    const source = call('getSource') ?? obj.source
    const parts: string[] = []
    if (typeof result === 'number' || typeof result === 'string') parts.push(`result=${String(result)}`)
    if (typeof source === 'number' || typeof source === 'string') parts.push(`source=${String(source)}`)
    const detail = parts.length > 0 ? `（${parts.join(', ')}${reason !== undefined ? `, reason=${String(reason)}` : ''}）` : ''
    return new DimseError(
      'ASSOCIATION_REJECTED',
      `PACS 拒絕關聯：${rejectReasonText(reason)}${detail}`
    )
  }
  return new DimseError('ASSOCIATION_REJECTED', 'PACS 拒絕關聯（請檢查 Calling AE Title 與設定）')
}

function statusDescription(status: number): string {
  const hex = `0x${(status >>> 0).toString(16).toUpperCase().padStart(4, '0')}`
  const map: Record<number, string> = {
    [Status.ProcessingFailure]: '處理失敗',
    [Status.ResourceLimitation]: '資源限制',
    [Status.OutOfResourcesSubOperations]: '資源不足（子作業失敗）',
    [Status.SopClassNotSupported]: '不支援 SOP Class',
    [Status.NotAuthorized]: '未授權',
    [Status.OutOfResourcesNumberOfMatches]: '符合筆數超過資源上限'
  }
  const desc = map[status]
  return desc ? `${desc}（${hex}）` : `狀態碼 ${hex}`
}

// ---------------------------------------------------------------------------
// Natural-keyword dataset helpers
// ---------------------------------------------------------------------------

function uidOf(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u0020\u007f]/g, '').trim()
}

function pnOf(value: unknown): string {
  const pn = (v: unknown): string => {
    if (typeof v === 'string') return v
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>
      const parts = [o.Alphabetic, o.Ideographic, o.Phonetic].filter(
        (p): p is string => typeof p === 'string' && p !== ''
      )
      return parts.join(' = ')
    }
    return ''
  }
  if (Array.isArray(value)) return sanitizeText(value.map(pn).filter(Boolean).join(' '))
  return sanitizeText(pn(value))
}

function textOf(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return sanitizeText(value)
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (Array.isArray(value)) {
    if (value.length > 0 && typeof value[0] === 'object' && value[0] !== null) return pnOf(value)
    return sanitizeText(value.map((v) => textOf(v)).filter((v) => v !== '').join('\\'))
  }
  if (typeof value === 'object') return pnOf(value)
  return ''
}

function numberOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim())
    if (Number.isFinite(n)) return Math.trunc(n)
  }
  if (Array.isArray(value) && value.length > 0) return numberOf(value[0])
  return null
}

export function mapDimseStudy(els: Record<string, unknown>): PacsStudy | null {
  const studyInstanceUid = uidOf(els.StudyInstanceUID)
  if (studyInstanceUid === '') return null
  return {
    studyInstanceUid,
    patientName: pnOf(els.PatientName),
    patientId: textOf(els.PatientID),
    studyDate: textOf(els.StudyDate),
    studyDescription: textOf(els.StudyDescription),
    modalities: textOf(els.ModalitiesInStudy) || textOf(els.Modality),
    accessionNumber: textOf(els.AccessionNumber),
    numberOfSeries: numberOf(els.NumberOfStudyRelatedSeries),
    numberOfInstances: numberOf(els.NumberOfStudyRelatedInstances)
  }
}

export function mapDimseSeries(els: Record<string, unknown>, studyInstanceUid: string): PacsSeries | null {
  const seriesInstanceUid = uidOf(els.SeriesInstanceUID)
  if (seriesInstanceUid === '') return null
  return {
    studyInstanceUid: uidOf(els.StudyInstanceUID) || studyInstanceUid,
    seriesInstanceUid,
    modality: textOf(els.Modality),
    seriesDescription: textOf(els.SeriesDescription),
    seriesNumber: textOf(els.SeriesNumber),
    numberOfInstances: numberOf(els.NumberOfSeriesRelatedInstances)
  }
}

export function mapDimseInstance(
  els: Record<string, unknown>,
  studyInstanceUid: string,
  seriesInstanceUid: string
): PacsInstance | null {
  const sopInstanceUid = uidOf(els.SOPInstanceUID)
  if (sopInstanceUid === '') return null
  return {
    studyInstanceUid: uidOf(els.StudyInstanceUID) || studyInstanceUid,
    seriesInstanceUid: uidOf(els.SeriesInstanceUID) || seriesInstanceUid,
    sopInstanceUid,
    sopClassUid: uidOf(els.SOPClassUID),
    instanceNumber: numberOf(els.InstanceNumber),
    rows: numberOf(els.Rows),
    columns: numberOf(els.Columns),
    transferSyntaxUid: uidOf(els.TransferSyntaxUID)
  }
}

function dateRange(from?: string, to?: string): string {
  if (from && to) return `${from}-${to}`
  if (from) return `${from}-`
  if (to) return `-${to}`
  return ''
}

// ---------------------------------------------------------------------------
// C-ECHO
// ---------------------------------------------------------------------------

export function dimseEcho(target: DimseTarget): Promise<{ latencyMs: number }> {
  silenceDimseLogs()
  return new Promise((resolve, reject) => {
    const client = new Client()
    const request = new CEchoRequest()
    const started = Date.now()
    let settled = false
    const finish = (err: DimseError | null, value?: { latencyMs: number }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) {
        safeAbort(client)
        reject(err)
      } else {
        scheduleLateAbort(client)
        resolve(value as { latencyMs: number })
      }
    }
    const timer = setTimeout(() => {
      finish(new DimseError('TIMEOUT', `C-ECHO 連線逾時（超過 ${target.timeoutMs} 毫秒）`))
    }, target.timeoutMs)

    request.on('response', (resp: { getStatus(): number }) => {
      const status = resp.getStatus()
      if (status === Status.Success) {
        finish(null, { latencyMs: Date.now() - started })
      } else {
        finish(new DimseError('DIMSE_FAILURE', `C-ECHO 失敗：${statusDescription(status)}`))
      }
    })
    client.on('networkError', (err: unknown) => finish(mapNetworkError(err, target)))
    client.on('associationRejected', (info: unknown) => finish(mapRejectError(info)))
    client.on('abort', () => finish(new DimseError('ASSOCIATION_ABORTED', 'PACS 中止了關聯')))
    client.on('closed', () => finish(new DimseError('CONNECTION_CLOSED', '連線已關閉，未取得 C-ECHO 回應')))

    try {
      client.addRequest(request)
      client.send(target.host, target.port, target.callingAeTitle, target.calledAeTitle, dimseSendOptions(target.timeoutMs))
    } catch (err) {
      finish(mapNetworkError(err, target))
    }
  })
}

// ---------------------------------------------------------------------------
// C-FIND
// ---------------------------------------------------------------------------

export interface DimseFindResult {
  raw: Record<string, unknown>[]
}

export function dimseFind(
  target: DimseTarget,
  level: DimseLevel,
  params: DimseQuery & { studyInstanceUid?: string; seriesInstanceUid?: string } = {}
): Promise<Record<string, unknown>[]> {
  silenceDimseLogs()
  return new Promise((resolve, reject) => {
    const client = new Client()
    let request
    try {
      if (level === 'study') {
        const elements: Record<string, unknown> = {}
        if (params.patientName) elements.PatientName = params.patientName
        if (params.patientId) elements.PatientID = params.patientId
        const range = dateRange(params.studyDateFrom, params.studyDateTo)
        if (range) elements.StudyDate = range
        if (params.modality) elements.ModalitiesInStudy = params.modality
        if (params.accessionNumber) elements.AccessionNumber = params.accessionNumber
        if (params.studyDescription) elements.StudyDescription = params.studyDescription
        request = CFindRequest.createStudyFindRequest(elements, Priority.Medium)
      } else if (level === 'series') {
        request = CFindRequest.createSeriesFindRequest(
          { StudyInstanceUID: params.studyInstanceUid ?? '' },
          Priority.Medium
        )
      } else {
        request = CFindRequest.createImageFindRequest(
          {
            StudyInstanceUID: params.studyInstanceUid ?? '',
            SeriesInstanceUID: params.seriesInstanceUid ?? ''
          },
          Priority.Medium
        )
        const ds = request.getDataset()
        if (ds) {
          const els = ds.getElements()
          if (!('SOPClassUID' in els)) ds.setElement('SOPClassUID', '')
        }
      }
    } catch (err) {
      reject(new DimseError('BAD_REQUEST', `無法建立 C-FIND 請求：${err instanceof Error ? err.message : String(err)}`))
      return
    }

    const started = Date.now()
    let settled = false
    const collected: Record<string, unknown>[] = []
    const finish = (err: DimseError | null, value?: Record<string, unknown>[]): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) {
        safeAbort(client)
        reject(err)
      } else {
        scheduleLateAbort(client)
        resolve(value ?? [])
      }
    }
    const timer = setTimeout(() => {
      finish(new DimseError('TIMEOUT', `C-FIND 查詢逾時（超過 ${target.timeoutMs} 毫秒）`))
    }, target.timeoutMs)

    request.on('response', (resp: { getStatus(): number; hasDataset(): boolean; getDataset(): Dataset | undefined }) => {
      const status = resp.getStatus()
      if (status === Status.Pending) {
        if (resp.hasDataset()) {
          const dataset = resp.getDataset()
          if (dataset) {
            const els = dataset.getElements() as Record<string, unknown>
            collected.push(els)
          }
        }
        return
      }
      if (status === Status.Success) {
        finish(null, collected)
      } else {
        finish(new DimseError('DIMSE_FAILURE', `C-FIND 失敗：${statusDescription(status)}`))
      }
    })
    client.on('networkError', (err: unknown) => finish(mapNetworkError(err, target)))
    client.on('associationRejected', (info: unknown) => finish(mapRejectError(info)))
    client.on('abort', () => finish(new DimseError('ASSOCIATION_ABORTED', 'PACS 中止了關聯')))
    client.on('closed', () =>
      finish(
        new DimseError(
          'CONNECTION_CLOSED',
          settled ? '' : `C-FIND 連線中斷（${Date.now() - started} ms 後關閉）`
        )
      )
    )

    try {
      client.addRequest(request)
      client.send(target.host, target.port, target.callingAeTitle, target.calledAeTitle, dimseSendOptions(target.timeoutMs))
    } catch (err) {
      finish(mapNetworkError(err, target))
    }
  })
}

export async function dimseFindStudies(target: DimseTarget, query: DimseQuery): Promise<PacsStudy[]> {
  const raw = await dimseFind(target, 'study', query)
  const studies: PacsStudy[] = []
  const seen = new Set<string>()
  for (const els of raw) {
    const study = mapDimseStudy(els)
    if (study && !seen.has(study.studyInstanceUid)) {
      seen.add(study.studyInstanceUid)
      studies.push(study)
    }
  }
  return studies
}

export async function dimseFindSeries(target: DimseTarget, studyInstanceUid: string): Promise<PacsSeries[]> {
  const raw = await dimseFind(target, 'series', { studyInstanceUid })
  const series: PacsSeries[] = []
  const seen = new Set<string>()
  for (const els of raw) {
    const s = mapDimseSeries(els, studyInstanceUid)
    if (s && !seen.has(s.seriesInstanceUid)) {
      seen.add(s.seriesInstanceUid)
      series.push(s)
    }
  }
  return series
}

export async function dimseFindInstances(
  target: DimseTarget,
  studyInstanceUid: string,
  seriesInstanceUid: string
): Promise<PacsInstance[]> {
  const raw = await dimseFind(target, 'instances', { studyInstanceUid, seriesInstanceUid })
  const instances: PacsInstance[] = []
  const seen = new Set<string>()
  for (const els of raw) {
    const inst = mapDimseInstance(els, studyInstanceUid, seriesInstanceUid)
    if (inst && !seen.has(inst.sopInstanceUid)) {
      seen.add(inst.sopInstanceUid)
      instances.push(inst)
    }
  }
  return instances
}

// ---------------------------------------------------------------------------
// C-GET
// ---------------------------------------------------------------------------

export interface DimseGetProgress {
  completed: number
  remaining: number
  warnings: number
  failures: number
  /** Number of C-STORE datasets received and written to the cache so far. */
  received: number
}

export interface DimseGetResult {
  savedPaths: string[]
  completed: number
  warnings: number
  failures: number
  remaining: number
  message?: string
}

export interface DimseGetOptions {
  level: 'study' | 'series'
  studyInstanceUid: string
  seriesInstanceUid?: string
  cacheDir: string
  timeoutMs: number
  /** Optional SOP Class list discovered from C-FIND before starting the local SCP. */
  sopClassUids?: string[]
  onProgress?: (progress: DimseGetProgress) => void
  /** Test hook: invoked with the ephemeral local C-STORE SCP port. */
  onScpListening?: (port: number) => void
}

function sanitizeFileNamePart(uid: string): string {
  const cleaned = uid.replace(/[^0-9A-Za-z._-]/g, '_').slice(0, 80)
  return cleaned === '' ? `instance-${Date.now()}` : cleaned
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '0.0.0.0', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

type StoreHandler = (dataset: Dataset) => void

interface AssociationLike {
  getPresentationContexts(): Array<{ id: number }>
  getPresentationContext(id: number): {
    getAbstractSyntaxUid(): string
    getTransferSyntaxUids(): string[]
    setResult(result: number, transferSyntax?: string): void
  }
}

function createLocalStoreScp(onDataset: StoreHandler, onStoreError: (err: unknown) => void): typeof Scp {
  return class LocalCStoreScp extends Scp {
    associationRequested(association: AssociationLike): void {
      const contexts = association.getPresentationContexts()
      contexts.forEach((c) => {
        const context = association.getPresentationContext(c.id)
        const uid = context.getAbstractSyntaxUid()
        const isStorage = Object.values(StorageClass as Record<string, string>).includes(uid)
        if (!isStorage) {
          context.setResult(PresentationContextResult.RejectAbstractSyntaxNotSupported)
          return
        }
        let accepted = false
        for (const ts of context.getTransferSyntaxUids()) {
          if (ts === TransferSyntax.ImplicitVRLittleEndian || ts === TransferSyntax.ExplicitVRLittleEndian) {
            context.setResult(PresentationContextResult.Accept, ts)
            accepted = true
            break
          }
        }
        if (!accepted) context.setResult(PresentationContextResult.RejectTransferSyntaxesNotSupported)
      })
      this.sendAssociationAccept()
    }

    cStoreRequest(
      request: requests.CStoreRequest,
      callback: (response: responses.CStoreResponse) => void
    ): void {
      const response = CStoreResponse.fromRequest(request)
      try {
        const dataset = request.getDataset()
        if (!dataset) throw new Error('C-STORE 請求沒有資料集')
        onDataset(dataset)
        response.setStatus(Status.Success)
      } catch (err) {
        onStoreError(err)
        response.setStatus(Status.ProcessingFailure)
      }
      callback(response)
    }

    associationReleaseRequested(): void {
      this.sendAssociationReleaseResponse()
    }
  } as unknown as typeof Scp
}

/**
 * C-GET SCU: retrieves a study or series via C-GET, receiving C-STORE
 * sub-operations into Part-10 files in `cacheDir`.
 *
 * A local C-STORE SCP is started on an ephemeral port for the duration of the
 * transfer (some PACS implementations open a secondary association for
 * storage), while storage sub-operations sent over the C-GET association are
 * handled as well. The local listener is always closed on completion, error or
 * timeout so the port is released.
 */
export async function dimseGet(target: DimseTarget, options: DimseGetOptions): Promise<DimseGetResult> {
  silenceDimseLogs()
  const unsupported = (options.sopClassUids ?? []).filter(
    (uid) => uid.trim() !== '' && !dimseSupportsStorageSopClass(uid)
  )
  if (unsupported.length > 0) {
    throw new DimseError(
      'CGET_SOP_CLASS_UNSUPPORTED',
      `${DIMSE_UNSUPPORTED_WAVEFORM_GUIDANCE}（不支援的 SOP Class：${unsupported.join(', ')}）`
    )
  }
  mkdirSync(options.cacheDir, { recursive: true })
  const scpPort = await freePort()
  const savedPaths: string[] = []
  const usedNames = new Set<string>()
  let storeErrors = 0
  let localServer: Server | null = null
  let localServerClosed = false

  const closeLocalServer = (): void => {
    if (localServerClosed) return
    localServerClosed = true
    if (localServer) {
      try {
        localServer.close()
      } catch {
        /* ignore */
      }
      localServer = null
    }
  }

  const saveDataset = (dataset: Dataset): void => {
    const sopUid = uidOf(dataset.getElement('SOPInstanceUID')) || `unknown-${savedPaths.length + 1}`
    let base = sanitizeFileNamePart(sopUid)
    let name = `${base}.dcm`
    let n = 1
    while (usedNames.has(name)) {
      name = `${base}-${n++}.dcm`
    }
    usedNames.add(name)
    const finalPath = join(options.cacheDir, name)
    const tmpPath = `${finalPath}.part`
    dataset.toFile(tmpPath)
    renameSync(tmpPath, finalPath)
    savedPaths.push(finalPath)
  }

  const onScpError = (err: unknown): void => {
    storeErrors++
    void err
  }

  // Start the local C-STORE SCP on the ephemeral port.
  try {
    const ScpClass = createLocalStoreScp(saveDataset, onScpError)
    localServer = new Server(ScpClass)
    ;(localServer as unknown as { on(event: string, listener: (e: unknown) => void): void }).on(
      'networkError',
      () => {
        /* handled per-request */
      }
    )
    localServer.listen(scpPort)
  } catch (err) {
    closeLocalServer()
    throw new DimseError('LOCAL_SCP_ERROR', `無法啟動本機 C-STORE 接收端：${err instanceof Error ? err.message : String(err)}`)
  }
  try {
    options.onScpListening?.(scpPort)
  } catch {
    /* test hook must not break the transfer */
  }

  return new Promise<DimseGetResult>((resolve, reject) => {
    const client = new Client()
    let request: InstanceType<typeof CGetRequest>
    try {
      request =
        options.level === 'study'
          ? CGetRequest.createStudyGetRequest(options.studyInstanceUid, Priority.Medium)
          : CGetRequest.createSeriesGetRequest(
              options.studyInstanceUid,
              options.seriesInstanceUid ?? '',
              Priority.Medium
            )
      request.setAddStorageSopClassesToAssociation(true)
    } catch (err) {
      closeLocalServer()
      reject(new DimseError('BAD_REQUEST', `無法建立 C-GET 請求：${err instanceof Error ? err.message : String(err)}`))
      return
    }

    let settled = false
    let savedByAssociation = 0
    const finishSuccess = (result: DimseGetResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      closeLocalServer()
      scheduleLateAbort(client)
      resolve(result)
    }
    const finishError = (err: DimseError): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      closeLocalServer()
      safeAbort(client)
      reject(err)
    }
    const timer = setTimeout(() => {
      finishError(new DimseError('TIMEOUT', `C-GET 擷取逾時（超過 ${options.timeoutMs} 毫秒）`))
    }, options.timeoutMs)

    client.on('cStoreRequest', (storeReq: InstanceType<typeof CStoreRequest>, callback: (resp: unknown) => void) => {
        const response = CStoreResponse.fromRequest(storeReq)
      try {
        const dataset = storeReq.getDataset()
        if (!dataset) throw new Error('C-STORE 子作業沒有資料集')
        saveDataset(dataset)
        savedByAssociation++
        response.setStatus(Status.Success)
      } catch (err) {
        onScpError(err)
        response.setStatus(Status.ProcessingFailure)
      }
      callback(response)
    })

    request.on(
      'response',
      (resp: {
        getStatus(): number
        getRemaining(): number
        getCompleted(): number
        getWarnings(): number
        getFailures(): number
      }) => {
        const status = resp.getStatus()
        const progress: DimseGetProgress = {
          completed: resp.getCompleted() ?? 0,
          remaining: resp.getRemaining() ?? 0,
          warnings: resp.getWarnings() ?? 0,
          failures: resp.getFailures() ?? 0,
          received: savedPaths.length
        }
        options.onProgress?.(progress)
        if (status === Status.Pending) return
        const warningStatus = (status & 0xf000) === 0xb000
        const okStatus = status === Status.Success || warningStatus
        const saved = savedPaths.length
        if (okStatus || (progress.completed > 0 && saved > 0)) {
          let message: string | undefined
          if (progress.failures > 0 || saved < progress.completed) {
            message = `部分影像擷取失敗：完成 ${progress.completed} 筆、失敗 ${progress.failures} 筆`
          } else if (progress.warnings > 0) {
            message = `完成 ${progress.completed} 筆，其中 ${progress.warnings} 筆有警示`
          } else if (!okStatus) {
            message = `PACS 回報 ${statusDescription(status)}，已接收 ${saved} 筆影像`
          }
          if (saved === 0 && progress.completed === 0 && progress.failures === 0) {
            // Empty successful retrieval (no instances matched).
            finishSuccess({
              savedPaths,
              completed: 0,
              warnings: progress.warnings,
              failures: 0,
              remaining: progress.remaining,
              ...(message ? { message } : {})
            })
            return
          }
          if (saved === 0 && progress.completed === 0) {
            finishError(
              new DimseError('DIMSE_FAILURE', `C-GET 失敗：${statusDescription(status)}（失敗 ${progress.failures} 筆）`)
            )
            return
          }
          finishSuccess({
            savedPaths,
            completed: progress.completed,
            warnings: progress.warnings + storeErrors,
            failures: progress.failures,
            remaining: progress.remaining,
            ...(message ? { message } : {})
          })
        } else if (progress.failures > 0 || saved > 0) {
          // PACS returned a failure status after partial delivery.
          if (saved > 0) {
            finishSuccess({
              savedPaths,
              completed: progress.completed || saved,
              warnings: progress.warnings + storeErrors,
              failures: Math.max(progress.failures, 1),
              remaining: progress.remaining,
              message: `部分影像擷取失敗：完成 ${progress.completed || saved} 筆、失敗 ${Math.max(progress.failures, 1)} 筆（${statusDescription(status)}）`
            })
          } else {
            finishError(
              new DimseError('DIMSE_FAILURE', `C-GET 失敗：${statusDescription(status)}（失敗 ${progress.failures} 筆）`)
            )
          }
        } else {
          finishError(new DimseError('DIMSE_FAILURE', `C-GET 失敗：${statusDescription(status)}`))
        }
      }
    )

    client.on('networkError', (err: unknown) => finishError(mapNetworkError(err, target)))
    client.on('associationRejected', (info: unknown) => finishError(mapRejectError(info)))
    client.on('abort', () => finishError(new DimseError('ASSOCIATION_ABORTED', 'PACS 中止了關聯')))
    client.on('closed', () =>
      finishError(new DimseError('CONNECTION_CLOSED', 'C-GET 連線已關閉但未完成擷取'))
    )

    try {
      client.addRequest(request)
      client.send(target.host, target.port, target.callingAeTitle, target.calledAeTitle, dimseSendOptions(target.timeoutMs))
    } catch (err) {
      finishError(mapNetworkError(err, target))
    }
  })
}

export function dimseTargetFromProfile(
  profile: { host?: string; port?: number; callingAeTitle?: string; calledAeTitle?: string },
  timeoutMs: number
): DimseTarget {
  if (!profile.host || !profile.port) {
    throw new PacsError('INVALID_PROFILE', 'DIMSE 設定檔缺少主機或 Port')
  }
  return {
    host: profile.host,
    port: profile.port,
    callingAeTitle: profile.callingAeTitle || 'MIA-SCU',
    calledAeTitle: profile.calledAeTitle || 'ANY-SCP',
    timeoutMs
  }
}

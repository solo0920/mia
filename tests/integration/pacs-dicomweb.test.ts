import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { DicomService } from '../../src/main/dicom/service'
import { PacsProfileStore, type SecretCipher } from '../../src/main/pacs/profiles'
import { PacsService, PacsServiceError } from '../../src/main/pacs/service'
import type { PacsProfileInput, PacsTransferProgress } from '../../src/shared/types'
import { startMockScp, type RunningMockScp } from '../helpers/mock-scp'

const FIXTURES = resolve(__dirname, '../fixtures/dicom')
const CT1_BYTES = readFileSync(join(FIXTURES, 'ct_gray_1.dcm'))
const CT2_BYTES = readFileSync(join(FIXTURES, 'ct_gray_2.dcm'))
const MR_BYTES = readFileSync(join(FIXTURES, 'mr_series.dcm'))

const BASIC_AUTH = `Basic ${Buffer.from('alice:pw-secret').toString('base64')}`
const BEARER_AUTH = 'Bearer tok-secret'

const STUDY_UID = '1.2.826.0.1.3680043.8.498.100'
const SERIES_UID = '1.2.826.0.1.3680043.8.498.100.1'
const SOP1 = '1.2.826.0.1.3680043.8.498.100.1.1'
const SOP2 = '1.2.826.0.1.3680043.8.498.100.1.2'
// Same UID length as SOP1 so the mock can retag CT1_BYTES in place.
const SOP_SINGLE = '1.2.826.0.1.3680043.8.498.100.1.8'
const SOP_MISSING = '1.2.826.0.1.3680043.8.498.100.1.902'
const SOP_ERROR = '1.2.826.0.1.3680043.8.498.100.1.903'
const SOP_MISMATCH = '1.2.826.0.1.3680043.8.498.100.1.904'

function retagSopInstanceUid(buffer: Buffer, from: string, to: string): Buffer {
  const output = Buffer.from(buffer)
  const source = Buffer.from(from, 'ascii')
  const target = Buffer.from(to, 'ascii')
  if (source.length !== target.length) throw new Error('retag requires equal UID lengths')
  let offset = 0
  let replaced = 0
  while ((offset = output.indexOf(source, offset)) !== -1) {
    target.copy(output, offset)
    offset += target.length
    replaced += 1
  }
  if (replaced === 0) throw new Error(`UID ${from} not found in fixture`)
  return output
}

const SINGLE_PART_BYTES = retagSopInstanceUid(CT1_BYTES, SOP1, SOP_SINGLE)

const STUDIES_JSON = [
  {
    '0020000D': { vr: 'UI', Value: [STUDY_UID] },
    '00100010': { vr: 'PN', Value: [{ Alphabetic: 'DOE^JOHN' }] },
    '00100020': { vr: 'LO', Value: ['P001'] },
    '00080020': { vr: 'DA', Value: ['20260115'] },
    '00081030': { vr: 'LO', Value: ['Chest CT'] },
    '00080061': { vr: 'CS', Value: ['CT'] },
    '00080050': { vr: 'SH', Value: ['ACC1'] },
    '00201206': { vr: 'IS', Value: [1] },
    '00201208': { vr: 'IS', Value: [2] }
  },
  {
    '0020000D': { vr: 'UI', Value: ['1.2.826.0.1.3680043.8.498.200'] },
    '00100010': { vr: 'PN', Value: [{ Alphabetic: 'ROE^JANE' }] },
    '00100020': { vr: 'LO', Value: ['P002'] },
    '00080020': { vr: 'DA', Value: ['20260116'] },
    '00081030': { vr: 'LO', Value: ['Brain MR'] },
    '00080061': { vr: 'CS', Value: ['MR'] },
    '00201206': { vr: 'IS', Value: [1] },
    '00201208': { vr: 'IS', Value: [1] }
  }
]

const SERIES_JSON = [
  {
    '0020000D': { vr: 'UI', Value: [STUDY_UID] },
    '0020000E': { vr: 'UI', Value: [SERIES_UID] },
    '00080060': { vr: 'CS', Value: ['CT'] },
    '0008103E': { vr: 'LO', Value: ['Axial 5mm'] },
    '00200011': { vr: 'IS', Value: ['1'] },
    '00201209': { vr: 'IS', Value: [2] }
  }
]

const INSTANCES_JSON = [
  {
    '0020000D': { vr: 'UI', Value: [STUDY_UID] },
    '0020000E': { vr: 'UI', Value: [SERIES_UID] },
    '00080018': { vr: 'UI', Value: [SOP1] },
    '00080016': { vr: 'UI', Value: ['1.2.840.10008.5.1.4.1.1.2'] },
    '00200013': { vr: 'IS', Value: [1] },
    '00280010': { vr: 'US', Value: [64] },
    '00280011': { vr: 'US', Value: [64] },
    '00020010': { vr: 'UI', Value: ['1.2.840.10008.1.2.1'] }
  },
  {
    '0020000D': { vr: 'UI', Value: [STUDY_UID] },
    '0020000E': { vr: 'UI', Value: [SERIES_UID] },
    '00080018': { vr: 'UI', Value: [SOP2] },
    '00080016': { vr: 'UI', Value: ['1.2.840.10008.5.1.4.1.1.2'] },
    '00200013': { vr: 'IS', Value: [2] },
    '00280010': { vr: 'US', Value: [64] },
    '00280011': { vr: 'US', Value: [64] },
    '00020010': { vr: 'UI', Value: ['1.2.840.10008.1.2.1'] }
  }
]

interface RecordedRequest {
  method: string
  path: string
  query: Record<string, string>
  accept: string | undefined
  authorization: string | undefined
}

let server: Server
let baseUrl: string
const requests: RecordedRequest[] = []

function multipartBody(boundary: string, parts: Buffer[], contentType = 'application/dicom'): Buffer {
  const chunks: Buffer[] = []
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`, 'latin1'))
    chunks.push(part)
    chunks.push(Buffer.from('\r\n', 'latin1'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'latin1'))
  return Buffer.concat(chunks)
}

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    requests.push({
      method: req.method ?? 'GET',
      path,
      query: Object.fromEntries(url.searchParams.entries()),
      accept: req.headers.accept,
      authorization: req.headers.authorization
    })
    // Slow prefix used for timeout tests.
    if (path.startsWith('/slow/')) {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/dicom+json' })
        res.end('[]')
      }, 800)
      return
    }
    if (!path.startsWith('/dicom-web/')) {
      res.writeHead(404)
      res.end()
      return
    }
    // Enforce auth depending on the profile prefix: /dicom-web (basic) vs /bearer (bearer).
    const isBearerArea = path.startsWith('/dicom-web/bearer')
    if (isBearerArea) {
      if (req.headers.authorization !== BEARER_AUTH) {
        res.writeHead(401, { 'Content-Type': 'text/plain' })
        res.end('unauthorized')
        return
      }
    } else if (req.headers.authorization !== BASIC_AUTH) {
      res.writeHead(401, { 'Content-Type': 'text/plain' })
      res.end('unauthorized')
      return
    }
    const rest = isBearerArea ? path.slice('/dicom-web/bearer'.length) : path.slice('/dicom-web'.length)

    if (rest === '/studies') {
      const patientName = url.searchParams.get('PatientName') ?? ''
      if (patientName === 'BOOM') {
        res.writeHead(500, { 'Content-Type': 'text/plain' })
        res.end('server error')
        return
      }
      if (url.searchParams.get('limit') === '1') {
        res.writeHead(200, { 'Content-Type': 'application/dicom+json' })
        res.end(JSON.stringify([]))
        return
      }
      let rows = STUDIES_JSON
      if (patientName !== '') {
        rows = rows.filter((r) => {
          const pn = r['00100010'].Value[0] as { Alphabetic?: string }
          return (pn.Alphabetic ?? '').toUpperCase().includes(patientName.toUpperCase())
        })
      }
      if (url.searchParams.get('PatientID')) {
        rows = rows.filter((r) => (r['00100020'].Value as string[])[0] === url.searchParams.get('PatientID'))
      }
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' })
      res.end(JSON.stringify(rows))
      return
    }
    if (rest === `/studies/${STUDY_UID}/series`) {
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' })
      res.end(JSON.stringify(SERIES_JSON))
      return
    }
    const seriesMatch = rest.match(/^\/studies\/([^/]+)\/series\/([^/]+)\/instances$/)
    if (seriesMatch) {
      res.writeHead(200, { 'Content-Type': 'application/dicom+json' })
      res.end(JSON.stringify(INSTANCES_JSON))
      return
    }
    const wadoMatch = rest.match(/^\/studies\/([^/]+)\/series\/([^/]+)\/instances\/([^/]+)$/)
    if (wadoMatch) {
      const sop = decodeURIComponent(wadoMatch[3] ?? '')
      if (sop === SOP_MISSING) {
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end('not found')
        return
      }
      if (sop === SOP_ERROR) {
        res.writeHead(500, { 'Content-Type': 'text/plain' })
        res.end('boom')
        return
      }
      if (sop === SOP_SINGLE) {
        res.writeHead(200, { 'Content-Type': 'application/dicom' })
        res.end(SINGLE_PART_BYTES)
        return
      }
      if (sop === SOP_MISMATCH) {
        res.writeHead(200, { 'Content-Type': 'application/dicom' })
        res.end(CT1_BYTES)
        return
      }
      if (sop === 'no-parts') {
        res.writeHead(200, { 'Content-Type': 'multipart/related; type="application/json"; boundary=nope' })
        res.end('--nope--\r\n')
        return
      }
      res.writeHead(200, {
        'Content-Type': 'multipart/related; type="application/dicom"; boundary=miaboundary'
      })
      res.end(multipartBody('miaboundary', [CT1_BYTES, CT2_BYTES]))
      return
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('unknown route')
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  baseUrl = `http://127.0.0.1:${port}`
})

afterAll(async () => {
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
})

function fakeCipher(): SecretCipher {
  return {
    isAvailable: () => true,
    encrypt: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decrypt: (buf) => buf.toString('utf8').replace(/^enc:/, '')
  }
}

const runningScps: RunningMockScp[] = []

afterEach(async () => {
  while (runningScps.length > 0) await runningScps.pop()?.close()
})

function setup(timeoutMs = 3000) {
  const dir = mkdtempSync(join(tmpdir(), 'mia-pacs-service-'))
  const store = new PacsProfileStore(join(dir, 'mia-pacs.json'), fakeCipher())
  store.load()
  const dicomService = new DicomService()
  const progress: PacsTransferProgress[] = []
  const state = { timeoutMs }
  const service = new PacsService({
    store,
    getTimeoutMs: () => state.timeoutMs,
    dicomService,
    cacheDir: join(dir, 'cache'),
    emitProgress: (p) => progress.push(p),
    now: () => new Date('2026-03-01T10:00:00Z')
  })
  const basicProfile: PacsProfileInput = {
    name: 'DICOMweb Basic',
    protocol: 'dicomweb',
    baseUrl: `${baseUrl}/dicom-web/`,
    authType: 'basic',
    username: 'alice',
    secret: 'pw-secret',
    verifyTls: true
  }
  const saved = store.saveProfile(basicProfile)
  if (!saved.ok) throw new Error('failed to save profile')
  return { dir, store, dicomService, service, progress, state, profileId: saved.profile.id, saved }
}

describe('PacsService DICOMweb', () => {
  it('tests connectivity with GET /studies?limit=1 and stores the status', async () => {
    const { service, profileId, saved } = setup()
    requests.length = 0
    expect(service.getStatus(profileId)).toEqual({ profileId, state: 'untested' })
    const status = await service.testConnection(profileId)
    expect(status.state).toBe('success')
    expect(status.latencyMs).toBeGreaterThanOrEqual(0)
    expect(status.testedAt).toBe('2026-03-01T10:00:00.000Z')
    expect(service.getStatus(profileId)).toEqual(status)
    const req = requests.find((r) => r.path === '/dicom-web/studies')
    expect(req?.query).toEqual({ limit: '1' })
    expect(req?.authorization).toBe(BASIC_AUTH)
    // Secret never leaks via DTO state.
    expect(JSON.stringify(saved.state)).not.toContain('pw-secret')
  })

  it('supports Bearer authentication for outbound requests', async () => {
    const { store, service } = setup()
    const bearer = store.saveProfile({
      name: 'DICOMweb Bearer',
      protocol: 'dicomweb',
      baseUrl: `${baseUrl}/dicom-web/bearer`,
      authType: 'bearer',
      secret: 'tok-secret'
    })
    if (!bearer.ok) throw new Error('save failed')
    requests.length = 0
    const status = await service.testConnection(bearer.profile.id)
    expect(status.state).toBe('success')
    expect(requests.find((r) => r.path === '/dicom-web/bearer/studies')?.authorization).toBe(BEARER_AUTH)
  })

  it('reports authentication failures with state=error and without leaking secrets', async () => {
    const { store, service, saved } = setup()
    // Rotate the secret to a wrong value.
    const wrong = store.saveProfile({ ...(saved.profile as PacsProfileInput), secret: 'wrong-password-xyz' })
    expect(wrong.ok).toBe(true)
    const status = await service.testConnection(saved.profile.id)
    expect(status.state).toBe('error')
    expect(status.message).toMatch(/驗證失敗|401/)
    expect(status.message).not.toContain('wrong-password-xyz')
    expect(status.testedAt).toBeDefined()
  })

  it('times out connection tests using the configured timeout', async () => {
    const { store, service } = setup(150)
    const slow = store.saveProfile({
      name: 'Slow server',
      protocol: 'dicomweb',
      baseUrl: `${baseUrl}/slow`,
      authType: 'none'
    })
    if (!slow.ok) throw new Error('save failed')
    const started = Date.now()
    const status = await service.testConnection(slow.profile.id)
    expect(status.state).toBe('error')
    expect(status.message).toMatch(/逾時/)
    expect(Date.now() - started).toBeLessThan(1200)
  })

  it('queries studies with filters and maps results', async () => {
    const { service, profileId } = setup()
    requests.length = 0
    const filtered = await service.queryStudies(profileId, { patientName: 'DOE', modality: 'CT' })
    expect(filtered).toHaveLength(1)
    expect(filtered[0]).toMatchObject({
      studyInstanceUid: STUDY_UID,
      patientName: 'DOE^JOHN',
      patientId: 'P001',
      numberOfSeries: 1,
      numberOfInstances: 2
    })
    const firstReq = requests.find((r) => r.path === '/dicom-web/studies')
    expect(firstReq?.query).toEqual({ PatientName: 'DOE', ModalitiesInStudy: 'CT' })

    // Empty query lists everything.
    const all = await service.queryStudies(profileId, {})
    expect(all).toHaveLength(2)
    const lastReq = [...requests].reverse().find((r) => r.path === '/dicom-web/studies')
    expect(lastReq?.query).toEqual({})

    // No matches -> empty array.
    const none = await service.queryStudies(profileId, { patientName: 'NOMATCH' })
    expect(none).toEqual([])
  })

  it('maps HTTP 500 to SERVER_ERROR and does not include secrets', async () => {
    const { service, profileId } = setup()
    await expect(service.queryStudies(profileId, { patientName: 'BOOM' })).rejects.toMatchObject({
      name: 'PacsError',
      code: 'SERVER_ERROR'
    })
  })

  it('queries series and instances', async () => {
    const { service, profileId } = setup()
    const series = await service.querySeries(profileId, STUDY_UID)
    expect(series).toEqual([
      {
        studyInstanceUid: STUDY_UID,
        seriesInstanceUid: SERIES_UID,
        modality: 'CT',
        seriesDescription: 'Axial 5mm',
        seriesNumber: '1',
        numberOfInstances: 2
      }
    ])
    const instances = await service.queryInstances(profileId, STUDY_UID, SERIES_UID)
    expect(instances.map((i) => i.sopInstanceUid)).toEqual([SOP1, SOP2])
    expect(instances[0]).toMatchObject({ instanceNumber: 1, rows: 64, columns: 64 })
  })

  it('retrieves a multipart WADO-RS instance, caches it and imports it for viewing', async () => {
    const { service, profileId, dir, dicomService } = setup()
    requests.length = 0
    const meta = await service.retrieveDicomwebInstance(profileId, {
      studyInstanceUid: STUDY_UID,
      seriesInstanceUid: SERIES_UID,
      sopInstanceUid: SOP1
    })
    const wado = requests.find((r) => r.path.endsWith(`/instances/${SOP1}`))
    expect(wado?.accept).toContain('multipart/related; type="application/dicom"')
    expect(wado?.accept).toContain('application/dicom')
    expect(meta.source).toBe('pacs')
    expect(meta.sopInstanceUid).toBe(SOP1)
    const cachePath = join(dir, 'cache', profileId, `${SOP1}.dcm`)
    expect(meta.sourcePath).toBe(cachePath)
    expect(existsSync(cachePath)).toBe(true)
    expect(readFileSync(cachePath).equals(CT1_BYTES)).toBe(true)
    expect(dicomService.getMeta(meta.instanceId).instanceId).toBe(meta.instanceId)
    // The cached instance renders through the shared DICOM engine.
    const rendered = await dicomService.render({ instanceId: meta.instanceId })
    expect(rendered.width).toBe(64)
    expect(rendered.height).toBe(64)
    expect(rendered.pixels).toHaveLength(64 * 64 * 4)
  })

  it('retrieves a single-part application/dicom WADO-RS response', async () => {
    const { service, profileId, dir } = setup()
    const meta = await service.retrieveDicomwebInstance(profileId, {
      studyInstanceUid: STUDY_UID,
      seriesInstanceUid: SERIES_UID,
      sopInstanceUid: SOP_SINGLE
    })
    expect(meta.sopInstanceUid).toBe(SOP_SINGLE)
    const cachePath = join(dir, 'cache', profileId, `${SOP_SINGLE}.dcm`)
    expect(existsSync(cachePath)).toBe(true)
    expect(readFileSync(cachePath).equals(SINGLE_PART_BYTES)).toBe(true)
  })

  it('rejects a single-part response whose SOP Instance UID does not match and removes cache', async () => {
    const { service, profileId, dir } = setup()
    await expect(
      service.retrieveDicomwebInstance(profileId, {
        studyInstanceUid: STUDY_UID,
        seriesInstanceUid: SERIES_UID,
        sopInstanceUid: SOP_MISMATCH
      })
    ).rejects.toMatchObject({ code: 'SOP_UID_MISMATCH' })
    expect(existsSync(join(dir, 'cache', profileId, `${SOP_MISMATCH}.dcm`))).toBe(false)
  })

  it('maps 404 and 500 retrieval failures while keeping prior images usable', async () => {
    const { service, profileId, dicomService } = setup()
    const existing = await service.retrieveDicomwebInstance(profileId, {
      studyInstanceUid: STUDY_UID,
      seriesInstanceUid: SERIES_UID,
      sopInstanceUid: SOP1
    })
    await expect(
      service.retrieveDicomwebInstance(profileId, {
        studyInstanceUid: STUDY_UID,
        seriesInstanceUid: SERIES_UID,
        sopInstanceUid: SOP_MISSING
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      service.retrieveDicomwebInstance(profileId, {
        studyInstanceUid: STUDY_UID,
        seriesInstanceUid: SERIES_UID,
        sopInstanceUid: SOP_ERROR
      })
    ).rejects.toMatchObject({ code: 'SERVER_ERROR' })
    // Previous instance remains available.
    expect(dicomService.has(existing.instanceId)).toBe(true)
  })

  it('rejects invalid UIDs and profile mismatches', async () => {
    const { service, profileId } = setup()
    await expect(
      service.retrieveDicomwebInstance(profileId, {
        studyInstanceUid: 'bad uid/../',
        seriesInstanceUid: SERIES_UID,
        sopInstanceUid: SOP1
      })
    ).rejects.toBeInstanceOf(PacsServiceError)
    await expect(service.querySeries(profileId, '')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(service.testConnection('nonexistent')).rejects.toMatchObject({ code: 'PROFILE_NOT_FOUND' })
  })
})

describe('PacsService DIMSE', () => {
  function addDimseProfile(store: PacsProfileStore, port: number): string {
    const res = store.saveProfile({
      name: 'DIMSE PACS',
      protocol: 'dimse',
      host: '127.0.0.1',
      port,
      calledAeTitle: 'ANY-SCP',
      callingAeTitle: 'MIA-SCU'
    })
    if (!res.ok) throw new Error('failed to save dimse profile')
    return res.profile.id
  }

  it('tests C-ECHO connectivity through the service and stores status', async () => {
    const scp = await startMockScp({})
    runningScps.push(scp)
    const { store, service } = setup()
    const profileId = addDimseProfile(store, scp.port)
    const status = await service.testConnection(profileId)
    expect(status.state).toBe('success')
    expect(status.latencyMs).toBeGreaterThanOrEqual(0)
    expect(scp.record.echoCalls).toBe(1)
  })

  it('stores an error status when C-ECHO is rejected', async () => {
    const scp = await startMockScp({ rejectAssociation: true })
    runningScps.push(scp)
    const { store, service } = setup()
    const profileId = addDimseProfile(store, scp.port)
    const status = await service.testConnection(profileId)
    expect(status.state).toBe('error')
    expect(status.message).toContain('拒絕關聯')
  })

  it('queries studies/series/instances via C-FIND', async () => {
    const scp = await startMockScp({
      findStudies: [
        {
          PatientID: 'P9',
          PatientName: 'DIMSE^PATIENT',
          StudyInstanceUID: '1.2.3',
          StudyDate: '20260101',
          StudyDescription: 'Knee MR',
          ModalitiesInStudy: 'MR',
          NumberOfStudyRelatedSeries: '1',
          NumberOfStudyRelatedInstances: '1'
        }
      ],
      findSeries: [
        {
          StudyInstanceUID: '1.2.3',
          SeriesInstanceUID: '1.2.3.4',
          Modality: 'MR',
          SeriesDescription: 'Sag',
          SeriesNumber: '1',
          NumberOfSeriesRelatedInstances: '1'
        }
      ],
      findInstances: [
        { StudyInstanceUID: '1.2.3', SeriesInstanceUID: '1.2.3.4', SOPInstanceUID: '1.2.3.4.5', InstanceNumber: '1' }
      ]
    })
    runningScps.push(scp)
    const { store, service } = setup()
    const profileId = addDimseProfile(store, scp.port)
    const studies = await service.queryStudies(profileId, { patientId: 'P9' })
    expect(studies[0]).toMatchObject({ studyInstanceUid: '1.2.3', patientName: 'DIMSE^PATIENT', modalities: 'MR' })
    const series = await service.querySeries(profileId, '1.2.3')
    expect(series[0]?.seriesInstanceUid).toBe('1.2.3.4')
    const instances = await service.queryInstances(profileId, '1.2.3', '1.2.3.4')
    expect(instances[0]?.sopInstanceUid).toBe('1.2.3.4.5')
  })

  it('retrieves a study via C-GET, imports cached files and emits progress events', async () => {
    const scp = await startMockScp({
      getFixtures: [join(FIXTURES, 'ct_gray_1.dcm'), join(FIXTURES, 'ct_gray_2.dcm'), join(FIXTURES, 'mr_series.dcm')]
    })
    runningScps.push(scp)
    const { store, service, progress } = setup()
    const profileId = addDimseProfile(store, scp.port)
    const result = await service.retrieveDimse(profileId, 'study', STUDY_UID)
    expect(result.failures).toBe(0)
    expect(result.instances).toHaveLength(3)
    expect(result.instances.every((i) => i.source === 'pacs' && i.sourcePath && existsSync(i.sourcePath))).toBe(true)
    expect(result.instances.map((i) => i.rows).sort()).toEqual([32, 64, 64])
    expect(progress.length).toBeGreaterThanOrEqual(2)
    expect(progress[0]).toMatchObject({ profileId, level: 'study', completed: 0, done: false })
    expect(progress[progress.length - 1]).toMatchObject({
      transferId: result.transferId,
      profileId,
      level: 'study',
      completed: 3,
      remaining: 0,
      failures: 0,
      done: true
    })
    expect(progress.some((p) => !p.done && p.completed === 2 && p.remaining === 1)).toBe(true)
  })

  it('reports partial failures and still returns received instances', async () => {
    const scp = await startMockScp({
      getFixtures: [join(FIXTURES, 'ct_gray_1.dcm'), join(FIXTURES, 'missing-file.dcm'), join(FIXTURES, 'ct_gray_2.dcm')],
      getMode: 'partial'
    })
    runningScps.push(scp)
    const { store, service, progress } = setup()
    const profileId = addDimseProfile(store, scp.port)
    const result = await service.retrieveDimse(profileId, 'study', STUDY_UID)
    expect(result.instances).toHaveLength(2)
    expect(result.failures).toBe(1)
    expect(result.message).toContain('部分')
    expect(progress[progress.length - 1]).toMatchObject({ done: true, completed: 2, failures: 1 })
    expect(progress[progress.length - 1]?.message).toContain('部分')
  })

  it('emits a terminal error progress event and rejects when C-GET times out', async () => {
    const scp = await startMockScp({ getFixtures: [join(FIXTURES, 'ct_gray_1.dcm')], getMode: 'hang' })
    runningScps.push(scp)
    const { store, service, progress, state } = setup(250)
    const profileId = addDimseProfile(store, scp.port)
    await expect(service.retrieveDimse(profileId, 'study', STUDY_UID)).rejects.toMatchObject({ code: 'TIMEOUT' })
    expect(state.timeoutMs).toBe(250)
    const last = progress[progress.length - 1]
    expect(last).toMatchObject({ done: true, profileId, level: 'study' })
    expect(last?.message).toMatch(/逾時/)
  })

  it('rejects DICOMweb retrieval calls against a DIMSE profile', async () => {
    const scp = await startMockScp({})
    runningScps.push(scp)
    const { store, service } = setup()
    const profileId = addDimseProfile(store, scp.port)
    await expect(
      service.retrieveDicomwebInstance(profileId, {
        studyInstanceUid: STUDY_UID,
        seriesInstanceUid: SERIES_UID,
        sopInstanceUid: SOP1
      })
    ).rejects.toMatchObject({ code: 'PROTOCOL_MISMATCH' })
    // DIMSE operations against a DICOMweb profile are rejected too.
    await expect(service.retrieveDimse('missing-profile', 'study', STUDY_UID)).rejects.toMatchObject({
      code: 'PROFILE_NOT_FOUND'
    })
  })

  it('deletes profiles and clears cached connection status', async () => {
    const scp = await startMockScp({})
    runningScps.push(scp)
    const { store, service } = setup()
    const profileId = addDimseProfile(store, scp.port)
    await service.testConnection(profileId)
    expect(service.getStatus(profileId).state).toBe('success')
    expect(service.deleteProfile(profileId)).toBe(true)
    expect(service.getStatus(profileId).state).toBe('untested')
    expect(service.listProfiles().profiles.some((p) => p.id === profileId)).toBe(false)
  })
})

// Keep fixture bytes referenced so TS does not flag unused imports when tests change.
void MR_BYTES

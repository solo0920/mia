import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DimseError,
  dimseEcho,
  dimseFind,
  dimseFindInstances,
  dimseFindSeries,
  dimseFindStudies,
  dimseGet,
  dimseSupportsStorageSopClass,
  mapDimseInstance,
  mapDimseSeries,
  mapDimseStudy,
  type DimseTarget
} from '../../src/main/pacs/dimse'
import { parseDicomInstance } from '../../src/main/dicom/parse'
import { readFileSync } from 'node:fs'
import { sendCStore, startMockScp, type RunningMockScp } from '../helpers/mock-scp'

const FIXTURES = resolve(__dirname, '../fixtures/dicom')
const CT1 = join(FIXTURES, 'ct_gray_1.dcm')
const CT2 = join(FIXTURES, 'ct_gray_2.dcm')
const CT3 = join(FIXTURES, 'mr_series.dcm')

const running: RunningMockScp[] = []

afterEach(async () => {
  while (running.length > 0) {
    const scp = running.pop()
    await scp?.close()
  }
})

async function mock(config: Parameters<typeof startMockScp>[0] = {}): Promise<RunningMockScp> {
  const scp = await startMockScp(config)
  running.push(scp)
  return scp
}

function target(port: number, timeoutMs = 3000): DimseTarget {
  return { host: '127.0.0.1', port, callingAeTitle: 'MIA-SCU', calledAeTitle: 'ANY-SCP', timeoutMs }
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close((err) => (err ? reject(err) : resolvePort(port)))
    })
  })
}

describe('DIMSE C-ECHO', () => {
  it('succeeds against an accepting SCP and measures latency', async () => {
    const scp = await mock({})
    const res = await dimseEcho(target(scp.port))
    expect(res.latencyMs).toBeGreaterThanOrEqual(0)
    expect(scp.record.echoCalls).toBe(1)
    // Association is released cleanly shortly after completion.
    await new Promise((r) => setTimeout(r, 300))
    expect(scp.record.released).toBeGreaterThanOrEqual(1)
  })

  it('reports a rejected association with a readable reason', async () => {
    const scp = await mock({ rejectAssociation: true })
    await expect(dimseEcho(target(scp.port, 1500))).rejects.toMatchObject({
      name: 'DimseError',
      code: 'ASSOCIATION_REJECTED'
    })
    try {
      await dimseEcho(target(scp.port, 1500))
    } catch (err) {
      expect((err as Error).message).toContain('拒絕關聯')
    }
  })

  it('maps connection refused to CONNECTION_REFUSED', async () => {
    const port = await freePort()
    await expect(dimseEcho(target(port, 1500))).rejects.toMatchObject({ code: 'CONNECTION_REFUSED' })
  })

  it('times out when the SCP never answers C-ECHO', async () => {
    const scp = await mock({ echoStatus: 'hang' })
    const started = Date.now()
    await expect(dimseEcho(target(scp.port, 250))).rejects.toMatchObject({ code: 'TIMEOUT' })
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('reports non-success echo status as DIMSE_FAILURE', async () => {
    const scp = await mock({ echoStatus: 0x0122 })
    await expect(dimseEcho(target(scp.port))).rejects.toMatchObject({ code: 'DIMSE_FAILURE' })
  })
})

describe('DIMSE C-FIND', () => {
  const studies = [
    {
      PatientID: 'P001',
      PatientName: 'DOE^JOHN',
      StudyInstanceUID: '1.2.826.0.1.100',
      StudyDate: '20260115',
      StudyDescription: 'Chest CT',
      ModalitiesInStudy: 'CT',
      AccessionNumber: 'ACC1',
      NumberOfStudyRelatedSeries: '2',
      NumberOfStudyRelatedInstances: '10'
    },
    {
      PatientID: 'P002',
      PatientName: 'ROE^JANE',
      StudyInstanceUID: '1.2.826.0.1.200',
      StudyDate: '20260116',
      StudyDescription: 'Brain MR',
      ModalitiesInStudy: 'MR',
      NumberOfStudyRelatedSeries: '1',
      NumberOfStudyRelatedInstances: '4'
    }
  ]

  it('collects pending study responses and maps them', async () => {
    const scp = await mock({ findStudies: studies })
    const result = await dimseFindStudies(target(scp.port), { patientId: 'P001', modality: 'CT' })
    expect(result).toHaveLength(2)
    expect(result[0]).toEqual({
      studyInstanceUid: '1.2.826.0.1.100',
      patientName: 'DOE^JOHN',
      patientId: 'P001',
      studyDate: '20260115',
      studyDescription: 'Chest CT',
      modalities: 'CT',
      accessionNumber: 'ACC1',
      numberOfSeries: 2,
      numberOfInstances: 10
    })
    expect(result[1]?.patientName).toBe('ROE^JANE')
    // The query filters were transmitted in the C-FIND identifier.
    expect(scp.record.findCalls).toHaveLength(1)
    expect(scp.record.findCalls[0]?.level).toBe('STUDY')
    expect(scp.record.findCalls[0]?.elements.PatientID).toBe('P001')
    expect(scp.record.findCalls[0]?.elements.ModalitiesInStudy).toBe('CT')
  })

  it('returns an empty list when the SCP matches nothing', async () => {
    const scp = await mock({ findStudies: [] })
    await expect(dimseFindStudies(target(scp.port), {})).resolves.toEqual([])
    expect(scp.record.findCalls[0]?.elements.QueryRetrieveLevel).toBe('STUDY')
  })

  it('queries series and instances at their levels', async () => {
    const scp = await mock({
      findSeries: [
        {
          StudyInstanceUID: '1.2.826.0.1.100',
          SeriesInstanceUID: '1.2.826.0.1.100.1',
          Modality: 'CT',
          SeriesDescription: 'Axial',
          SeriesNumber: '1',
          NumberOfSeriesRelatedInstances: '5'
        }
      ],
      findInstances: [
        {
          StudyInstanceUID: '1.2.826.0.1.100',
          SeriesInstanceUID: '1.2.826.0.1.100.1',
          SOPInstanceUID: '1.2.826.0.1.100.1.1',
          SOPClassUID: '1.2.840.10008.5.1.4.1.1.2',
          InstanceNumber: '1'
        }
      ]
    })
    const series = await dimseFindSeries(target(scp.port), '1.2.826.0.1.100')
    expect(series).toEqual([
      {
        studyInstanceUid: '1.2.826.0.1.100',
        seriesInstanceUid: '1.2.826.0.1.100.1',
        modality: 'CT',
        seriesDescription: 'Axial',
        seriesNumber: '1',
        numberOfInstances: 5
      }
    ])
    const instances = await dimseFindInstances(target(scp.port), '1.2.826.0.1.100', '1.2.826.0.1.100.1')
    expect(instances).toEqual([
      {
        studyInstanceUid: '1.2.826.0.1.100',
        seriesInstanceUid: '1.2.826.0.1.100.1',
        sopInstanceUid: '1.2.826.0.1.100.1.1',
        sopClassUid: '1.2.840.10008.5.1.4.1.1.2',
        instanceNumber: 1,
        rows: null,
        columns: null,
        transferSyntaxUid: ''
      }
    ])
    expect(scp.record.findCalls.map((c) => c.level)).toEqual(['SERIES', 'IMAGE'])
    expect(scp.record.findCalls[0]?.elements.StudyInstanceUID).toBe('1.2.826.0.1.100')
    expect(scp.record.findCalls[1]?.elements.SeriesInstanceUID).toBe('1.2.826.0.1.100.1')
  })

  it('fails when the SCP returns a failure status after some pending matches', async () => {
    const scp = await mock({ findStudies: studies, findFailAfter: 1 })
    await expect(dimseFindStudies(target(scp.port), {})).rejects.toMatchObject({ code: 'DIMSE_FAILURE' })
  })

  it('times out when the SCP never responds', async () => {
    const scp = await mock({ findHang: true })
    await expect(dimseFind(target(scp.port, 250), 'study')).rejects.toMatchObject({ code: 'TIMEOUT' })
  })

  it('maps dataset edge cases defensively', () => {
    expect(mapDimseStudy({})).toBeNull()
    expect(mapDimseSeries({}, '1.2')).toBeNull()
    expect(mapDimseInstance({}, '1.2', '1.3')).toBeNull()
    expect(
      mapDimseStudy({
        StudyInstanceUID: '1.2.3\u0000',
        PatientName: { Alphabetic: 'DOE^JOHN', Ideographic: '山田' },
        PatientID: ' P1 ',
        ModalitiesInStudy: ['CT', 'SR']
      })
    ).toMatchObject({
      studyInstanceUid: '1.2.3',
      patientName: 'DOE^JOHN = 山田',
      patientId: 'P1',
      modalities: 'CT\\SR'
    })
  })
})

describe('DIMSE C-GET', () => {
  it('stores 3 instances via the association C-STORE sub-operations with progress', async () => {
    const scp = await mock({ getFixtures: [CT1, CT2, CT3] })
    const cacheDir = mkdtempSync(join(tmpdir(), 'mia-cget-'))
    const progress: Array<{ completed: number; remaining: number; failures: number; received: number }> = []
    const result = await dimseGet(target(scp.port), {
      level: 'study',
      studyInstanceUid: '1.2.826.0.1.3680043.8.498.100',
      cacheDir,
      timeoutMs: 5000,
      onProgress: (p) => progress.push(p)
    })
    expect(result.failures).toBe(0)
    expect(result.completed).toBe(3)
    expect(result.savedPaths).toHaveLength(3)
    for (const file of result.savedPaths) {
      const meta = parseDicomInstance(readFileSync(file), { instanceId: 'x', source: 'local' })
      expect(meta.sopInstanceUid.startsWith('1.2.826.0.1.3680043.8.498.100.')).toBe(true)
      expect([32, 64]).toContain(meta.rows)
    }
    // Pending progress went 0/3 .. 2/3 and the final response reported 3 completed.
    expect(progress.some((p) => p.completed === 0 && p.remaining === 3)).toBe(true)
    expect(progress.some((p) => p.completed === 2 && p.remaining === 1)).toBe(true)
    expect(progress[progress.length - 1]).toMatchObject({ completed: 3, remaining: 0, failures: 0 })
    expect(scp.record.getCalls).toHaveLength(1)
    expect(scp.record.getCalls[0]?.level).toBe('STUDY')
    expect(scp.record.getCalls[0]?.elements.StudyInstanceUID).toBe('1.2.826.0.1.3680043.8.498.100')
  })

  it('sends a SERIES level C-GET with Study and Series UIDs', async () => {
    const scp = await mock({ getFixtures: [CT1] })
    const cacheDir = mkdtempSync(join(tmpdir(), 'mia-cget-series-'))
    const result = await dimseGet(target(scp.port), {
      level: 'series',
      studyInstanceUid: '1.2.3',
      seriesInstanceUid: '1.2.3.4',
      cacheDir,
      timeoutMs: 5000
    })
    expect(result.savedPaths).toHaveLength(1)
    expect(scp.record.getCalls[0]?.level).toBe('SERIES')
    expect(scp.record.getCalls[0]?.elements.SeriesInstanceUID).toBe('1.2.3.4')
  })

  it('reports partial failures while keeping received instances', async () => {
    // A missing fixture path causes one C-STORE sub-operation to fail.
    const scp = await mock({ getFixtures: [CT1, join(FIXTURES, 'does-not-exist.dcm'), CT2], getMode: 'partial' })
    const cacheDir = mkdtempSync(join(tmpdir(), 'mia-cget-partial-'))
    const result = await dimseGet(target(scp.port), {
      level: 'study',
      studyInstanceUid: '1.2.3',
      cacheDir,
      timeoutMs: 5000
    })
    expect(result.savedPaths).toHaveLength(2)
    expect(result.failures).toBe(1)
    expect(result.message).toContain('部分')
    expect(result.message).toContain('失敗')
    expect(result.completed).toBe(2)
  })

  it('fails cleanly when the SCP returns a failure status with no stored files', async () => {
    const scp = await mock({ getFixtures: [CT1], getMode: 'fail' })
    const cacheDir = mkdtempSync(join(tmpdir(), 'mia-cget-fail-'))
    await expect(
      dimseGet(target(scp.port), { level: 'study', studyInstanceUid: '1.2.3', cacheDir, timeoutMs: 3000 })
    ).rejects.toMatchObject({ code: 'DIMSE_FAILURE' })
    expect(readdirSync(cacheDir)).toEqual([])
  })

  it('times out, aborts the association and releases the local C-STORE port', async () => {
    const scp = await mock({ getFixtures: [CT1], getMode: 'hang' })
    const cacheDir = mkdtempSync(join(tmpdir(), 'mia-cget-timeout-'))
    let scpPort = 0
    const started = Date.now()
    await expect(
      dimseGet(target(scp.port), {
        level: 'study',
        studyInstanceUid: '1.2.3',
        cacheDir,
        timeoutMs: 300,
        onScpListening: (port) => {
          scpPort = port
        }
      })
    ).rejects.toMatchObject({ code: 'TIMEOUT' })
    expect(Date.now() - started).toBeLessThan(2500)
    expect(scpPort).toBeGreaterThan(0)
    // The ephemeral port must be free again: binding it should succeed.
    await new Promise<void>((resolveBind, rejectBind) => {
      const probe = net.createServer()
      probe.once('error', rejectBind)
      probe.listen(scpPort, '0.0.0.0', () => probe.close(() => resolveBind()))
    })
  })

  it('exposes a local C-STORE SCP that accepts datasets into the cache dir', async () => {
    // Keep the C-GET request hanging so the local SCP stays up while we store to it.
    const scp = await mock({ getFixtures: [], getMode: 'hang' })
    const cacheDir = mkdtempSync(join(tmpdir(), 'mia-local-scp-'))
    let scpPort = 0
    const pending = dimseGet(target(scp.port), {
      level: 'study',
      studyInstanceUid: '1.2.3',
      cacheDir,
      timeoutMs: 5000,
      onScpListening: (port) => {
        scpPort = port
      }
    })
    // Wait for the local SCP port to be announced.
    for (let i = 0; i < 50 && scpPort === 0; i++) await new Promise((r) => setTimeout(r, 20))
    expect(scpPort).toBeGreaterThan(0)
    const stored = await sendCStore(scpPort, CT1)
    expect(stored.status).toBe(0)
    // Give the server a moment to flush the file.
    for (let i = 0; i < 50 && readdirSync(cacheDir).length === 0; i++) await new Promise((r) => setTimeout(r, 20))
    const files = readdirSync(cacheDir)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/\.dcm$/)
    expect(existsSync(join(cacheDir, files[0] ?? ''))).toBe(true)
    const meta = parseDicomInstance(readFileSync(join(cacheDir, files[0] ?? '')), { instanceId: 'x', source: 'local' })
    expect(meta.rows).toBe(64)
    // Timeout closes the request and the local server.
    await expect(pending).rejects.toBeInstanceOf(DimseError)
  }, 15000)
})


describe('DIMSE EEG Waveform SOP Class boundary', () => {
  it('supports SC preview but clearly rejects Routine Scalp EEG Waveform C-GET before opening a port', async () => {
    expect(dimseSupportsStorageSopClass('1.2.840.10008.5.1.4.1.1.9.7.1')).toBe(false)
    expect(dimseSupportsStorageSopClass('1.2.840.10008.5.1.4.1.1.7.2')).toBe(true)
    const dir = mkdtempSync(join(tmpdir(), 'mia-dimse-eeg-'))
    let listening = false
    try {
      await expect(
        dimseGet(target(await freePort()), {
          level: 'study',
          studyInstanceUid: '1.2.840.10008.9',
          cacheDir: dir,
          timeoutMs: 1000,
          sopClassUids: ['1.2.840.10008.5.1.4.1.1.9.7.1'],
          onScpListening: () => {
            listening = true
          }
        })
      ).rejects.toMatchObject({ code: 'CGET_SOP_CLASS_UNSUPPORTED' })
      expect(listening).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('passes Modality/ModalitiesInStudy=EEG through C-FIND study queries', async () => {
    const scp = await mock({
      findStudies: [
        {
          PatientID: 'ANONYMOUS',
          StudyInstanceUID: '1.2.840.10008.9',
          ModalitiesInStudy: 'EEG',
          StudyDescription: 'Routine Scalp EEG'
        }
      ]
    })
    const studies = await dimseFindStudies(target(scp.port), { modality: 'EEG' })
    expect(studies[0]?.studyInstanceUid).toBe('1.2.840.10008.9')
    expect(scp.record.findCalls[0]?.elements.ModalitiesInStudy).toBe('EEG')
  })
})

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  dimseEcho,
  dimseFindSeries,
  dimseFindStudies,
  dimseGet,
  type DimseTarget
} from '../../src/main/pacs/dimse'
import { PacsProfileStore, type SecretCipher } from '../../src/main/pacs/profiles'
import { PacsService } from '../../src/main/pacs/service'
import { DicomService } from '../../src/main/dicom/service'
import { sendCStore } from '../helpers/mock-scp'

const ROOT = resolve(__dirname, '../..')
const CT1 = join(ROOT, 'tests', 'fixtures', 'dicom', 'ct_gray_1.dcm')
const LIVE = process.env.MIA_TEST_ORTHANC_LIVE === '1'
const PASSWORD = process.env.ORTHANC_PASSWORD ?? ''
const USERNAME = process.env.ORTHANC_USERNAME ?? 'orthanc'
const HTTP_PORT = process.env.ORTHANC_HTTP_PORT ?? '8042'
const DICOM_PORT = Number(process.env.ORTHANC_DICOM_PORT ?? '4242')
const BASE_URL = (process.env.MIA_DEMO_ORTHANC_URL ?? `http://127.0.0.1:${HTTP_PORT}`).replace(/\/$/, '')
const BASIC = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`

interface BaselineSeries {
  series_instance_uid: string
  series_description: string
  sop_instance_uids: string[]
}

interface BaselineStudy {
  study_instance_uid: string
  study_description: string
  study_date: string
  modality: string
  series: BaselineSeries[]
}

interface Baseline {
  dataset_id: string
  version: string
  study_instance_uids: string[]
  series_instance_uids: string[]
  sop_instance_uids: string[]
  studies: BaselineStudy[]
}

function loadBaseline(): Baseline {
  const path = process.env.MIA_VERIFY_BASELINE_JSON
  if (!path) throw new Error('MIA_VERIFY_BASELINE_JSON is required for live verification')
  return JSON.parse(readFileSync(path, 'utf8')) as Baseline
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort()
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

describe.skipIf(!LIVE)('Live Demo Orthanc verification', () => {
  it('supports C-ECHO, C-FIND, C-GET and rejects default C-STORE without adding instances', async () => {
    const baseline = loadBaseline()
    const target: DimseTarget = {
      host: '127.0.0.1',
      port: DICOM_PORT,
      callingAeTitle: 'MIA-SCU',
      calledAeTitle: 'MIA_DEMO',
      timeoutMs: 8000
    }
    const echo = await dimseEcho(target)
    expect(echo.latencyMs).toBeGreaterThanOrEqual(0)

    const studies = await dimseFindStudies(target, { patientId: 'ANONYMOUS' })
    const foundStudyUids = sorted(studies.map((study) => study.studyInstanceUid))
    for (const expectedStudyUid of baseline.study_instance_uids) {
      expect(foundStudyUids).toContain(expectedStudyUid)
    }

    const foundSeries = new Set<string>()
    for (const study of baseline.studies) {
      const series = await dimseFindSeries(target, study.study_instance_uid)
      expect(sorted(series.map((item) => item.seriesInstanceUid))).toEqual(
        sorted(study.series.map((item) => item.series_instance_uid))
      )
      for (const expectedSeries of study.series) {
        foundSeries.add(expectedSeries.series_instance_uid)
      }
    }
    expect(foundSeries.size).toBe(5)

    const cgetStudy =
      baseline.studies.find(
        (study) => study.series.reduce((count, series) => count + series.sop_instance_uids.length, 0) === 1
      ) ?? baseline.studies[0]
    if (!cgetStudy) throw new Error('baseline has no study')
    const expectedCgetCount = cgetStudy.series.reduce(
      (count, series) => count + series.sop_instance_uids.length,
      0
    )
    const cgetDir = mkdtempSync(join(tmpdir(), 'mia-live-cget-'))
    try {
      const getResult = await dimseGet(target, {
        level: 'study',
        studyInstanceUid: cgetStudy.study_instance_uid,
        cacheDir: cgetDir,
        timeoutMs: 15000
      })
      expect(getResult.failures).toBe(0)
      expect(getResult.completed).toBeGreaterThanOrEqual(expectedCgetCount)
      expect(getResult.savedPaths).toHaveLength(expectedCgetCount)
      for (const file of getResult.savedPaths) expect(existsSync(file)).toBe(true)
    } finally {
      rmSync(cgetDir, { recursive: true, force: true })
    }

    const statsBefore = (await (
      await fetch(`${BASE_URL}/statistics`, { headers: { Authorization: BASIC } })
    ).json()) as { CountInstances: number }
    let rejectionMessage = ''
    try {
      const stored = await sendCStore(DICOM_PORT, CT1, { calledAeTitle: 'MIA_DEMO', timeoutMs: 8000 })
      rejectionMessage = `non-success C-STORE status ${stored.status}`
      expect(stored.status).not.toBe(0)
    } catch (error) {
      rejectionMessage = error instanceof Error ? error.message : String(error)
    }
    expect(rejectionMessage).toMatch(/C-STORE association aborted|non-success C-STORE status/i)
    await delay(300)
    const statsAfter = (await (
      await fetch(`${BASE_URL}/statistics`, { headers: { Authorization: BASIC } })
    ).json()) as { CountInstances: number }
    expect(statsAfter.CountInstances).toBe(statsBefore.CountInstances)
  }, 90000)

  it('uses the PACS client for DICOMweb QIDO/WADO and parses a retrieved image', async () => {
    const baseline = loadBaseline()
    const dir = mkdtempSync(join(tmpdir(), 'mia-live-dicomweb-'))
    const cipher: SecretCipher = {
      isAvailable: () => true,
      encrypt: (plain) => Buffer.from(plain, 'utf8'),
      decrypt: (buf) => buf.toString('utf8')
    }
    try {
      const store = new PacsProfileStore(join(dir, 'mia-pacs.json'), cipher)
      store.load()
      const service = new PacsService({
        store,
        getTimeoutMs: () => 8000,
        dicomService: new DicomService(),
        cacheDir: join(dir, 'cache'),
        emitProgress: () => {}
      })
      const saved = store.saveProfile({
        name: 'Live Demo Orthanc',
        protocol: 'dicomweb',
        baseUrl: `${BASE_URL}/dicom-web/`,
        authType: 'basic',
        username: USERNAME,
        secret: PASSWORD,
        verifyTls: true
      })
      if (!saved.ok) throw new Error('failed to save live PACS profile')
      const status = await service.testConnection(saved.profile.id)
      expect(status.state).toBe('success')

      const studies = await service.queryStudies(saved.profile.id, { patientId: 'ANONYMOUS' })
      const queriedStudyUids = sorted(studies.map((study) => study.studyInstanceUid))
      for (const expectedStudyUid of baseline.study_instance_uids) {
        expect(queriedStudyUids).toContain(expectedStudyUid)
      }

      const foundSeries = new Set<string>()
      const foundSops = new Set<string>()
      for (const study of baseline.studies) {
        const series = await service.querySeries(saved.profile.id, study.study_instance_uid)
        expect(sorted(series.map((item) => item.seriesInstanceUid))).toEqual(
          sorted(study.series.map((item) => item.series_instance_uid))
        )
        for (const expectedSeries of study.series) {
          foundSeries.add(expectedSeries.series_instance_uid)
          const instances = await service.queryInstances(
            saved.profile.id,
            study.study_instance_uid,
            expectedSeries.series_instance_uid
          )
          expect(sorted(instances.map((item) => item.sopInstanceUid))).toEqual(
            sorted(expectedSeries.sop_instance_uids)
          )
          for (const instance of instances) foundSops.add(instance.sopInstanceUid)
        }
      }
      expect(foundSeries.size).toBe(5)
      expect(foundSops.size).toBe(53)

      const targetStudy =
        baseline.studies.find(
          (study) => study.series.some((series) => series.sop_instance_uids.length === 1)
        ) ?? baseline.studies[0]
      if (!targetStudy) throw new Error('baseline has no study')
      const targetSeries =
        targetStudy.series.find((series) => series.sop_instance_uids.length === 1) ??
        targetStudy.series[0]
      if (!targetSeries) throw new Error('baseline study has no series')
      const targetSop = targetSeries.sop_instance_uids[0]
      if (!targetSop) throw new Error('baseline series has no SOP Instance UID')
      const meta = await service.retrieveDicomwebInstance(saved.profile.id, {
        studyInstanceUid: targetStudy.study_instance_uid,
        seriesInstanceUid: targetSeries.series_instance_uid,
        sopInstanceUid: targetSop
      })
      expect(meta.sopInstanceUid).toBe(targetSop)
      expect(meta.studyInstanceUid).toBe(targetStudy.study_instance_uid)
      expect(meta.seriesInstanceUid).toBe(targetSeries.series_instance_uid)
      expect(meta.patientId).toBe('ANONYMOUS')
      expect(meta.rows).toBe(64)
      expect(meta.columns).toBe(64)
      expect(meta.bitsAllocated).toBe(16)
      expect(meta.hasPixelData).toBe(true)
      expect(existsSync(meta.sourcePath ?? '')).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 90000)
})

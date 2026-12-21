import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DicomService } from '../../src/main/dicom/service'
import {
  DIMSE_UNSUPPORTED_WAVEFORM_GUIDANCE,
  dimseFindInstances,
  dimseFindSeries,
  dimseFindStudies,
  dimseGet,
  dimseSupportsStorageSopClass,
  type DimseTarget
} from '../../src/main/pacs/dimse'
import { extractDicomParts, PacsError } from '../../src/main/pacs/dicomweb'
import { PacsProfileStore, type SecretCipher } from '../../src/main/pacs/profiles'
import { PacsService } from '../../src/main/pacs/service'
import { ROUTINE_SCALP_EEG_WAVEFORM_SOP_CLASS } from '../../src/main/dicom/waveform'

const ROOT = resolve(__dirname, '../..')

function loadDotEnv(): Record<string, string> {
  const path = join(ROOT, '.env')
  if (!existsSync(path)) return {}
  const values: Record<string, string> = {}
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue
    const idx = trimmed.indexOf('=')
    values[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim()
  }
  return values
}

const dotenv = loadDotEnv()
const envValue = (key: string, fallback = ''): string => process.env[key] ?? dotenv[key] ?? fallback
const PASSWORD = envValue('ORTHANC_PASSWORD')
const USERNAME = envValue('ORTHANC_USERNAME', 'orthanc')
const HTTP_PORT = envValue('ORTHANC_HTTP_PORT', '8042')
const DICOM_PORT = Number(envValue('ORTHANC_DICOM_PORT', '4242'))
const BASE_URL = envValue('MIA_DEMO_ORTHANC_URL', `http://127.0.0.1:${HTTP_PORT}`).replace(/\/$/, '')
const LIVE = PASSWORD !== '' && process.env.MIA_TEST_ORTHANC_LIVE !== '0'

const MANIFEST = JSON.parse(
  readFileSync(join(ROOT, 'datasets/manifests/eegmmidb-s001r04-dicom/1.0.0.json'), 'utf8')
) as {
  derivation: {
    outputs: Array<{
      role: string
      sop_class_uid: string
      study_instance_uid: string
      series_instance_uid: string
      sop_instance_uid: string
    }>
  }
  entries: Array<{ path: string; source_sha256: string }>
}
const WAVEFORM = MANIFEST.derivation.outputs.find((item) => item.role === 'waveform')!
const PREVIEW = MANIFEST.derivation.outputs.find((item) => item.role === 'preview')!
const WAVEFORM_SHA = MANIFEST.entries.find((item) => item.path === 'dicom/waveform/eeg_waveform.dcm')!.source_sha256
const PREVIEW_SHA = MANIFEST.entries.find((item) => item.path === 'dicom/preview/eeg_preview_sc.dcm')!.source_sha256

function cipher(): SecretCipher {
  return {
    isAvailable: () => true,
    encrypt: (plain) => Buffer.from(plain, 'utf8'),
    decrypt: (buf) => buf.toString('utf8')
  }
}

function basicAuth(): string {
  return `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`
}

describe('EEG DICOMweb and DIMSE helpers (non-live)', () => {
  it('reports unsupported Routine Scalp EEG Waveform C-GET without opening a local SCP port', async () => {
    expect(dimseSupportsStorageSopClass(ROUTINE_SCALP_EEG_WAVEFORM_SOP_CLASS)).toBe(false)
    expect(dimseSupportsStorageSopClass('1.2.840.10008.5.1.4.1.1.7.2')).toBe(true)
    expect(DIMSE_UNSUPPORTED_WAVEFORM_GUIDANCE).toContain('WADO-RS')
    let listening = false
    const dir = mkdtempSync(join(tmpdir(), 'mia-cget-unsupported-'))
    try {
      await expect(
        dimseGet(
          { host: '127.0.0.1', port: 1, callingAeTitle: 'MIA-SCU', calledAeTitle: 'ANY-SCP', timeoutMs: 500 },
          {
            level: 'series',
            studyInstanceUid: WAVEFORM.study_instance_uid,
            seriesInstanceUid: WAVEFORM.series_instance_uid,
            cacheDir: dir,
            timeoutMs: 500,
            sopClassUids: [ROUTINE_SCALP_EEG_WAVEFORM_SOP_CLASS],
            onScpListening: () => {
              listening = true
            }
          }
        )
      ).rejects.toMatchObject({ code: 'CGET_SOP_CLASS_UNSUPPORTED' })
      expect(listening).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('detects truncated or malformed multipart WADO-RS content', () => {
    const boundary = 'mia-boundary'
    const valid = Buffer.from(
      `--${boundary}\r\nContent-Type: application/dicom\r\n\r\nDICM-payload\r\n--${boundary}--\r\n`,
      'latin1'
    )
    expect(extractDicomParts(`multipart/related; type="application/dicom"; boundary=${boundary}`, valid)).toEqual([
      Buffer.from('DICM-payload')
    ])
    const truncated = Buffer.from(`--${boundary}\r\nContent-Type: application/dicom\r\n\r\npartial`, 'latin1')
    expect(() =>
      extractDicomParts(`multipart/related; type="application/dicom"; boundary=${boundary}`, truncated)
    ).toThrow(PacsError)
    expect(() =>
      extractDicomParts(`multipart/related; type="application/dicom"; boundary=other`, valid)
    ).toThrow(PacsError)
  })

  it('keeps the waveform SOP Class UID in the Routine Scalp EEG family', () => {
    expect(ROUTINE_SCALP_EEG_WAVEFORM_SOP_CLASS).toBe('1.2.840.10008.5.1.4.1.1.9.7.1')
  })
})

describe.skipIf(!LIVE)('Live Orthanc EEG DICOM integration', () => {
  it('queries EEG Study via QIDO Modality=EEG, retrieves Waveform and SC preview via WADO-RS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mia-eeg-web-'))
    const dicomService = new DicomService()
    const store = new PacsProfileStore(join(dir, 'mia-pacs.json'), cipher())
    store.load()
    const service = new PacsService({
      store,
      getTimeoutMs: () => 10000,
      dicomService,
      cacheDir: join(dir, 'cache'),
      emitProgress: () => {}
    })
    try {
      const saved = store.saveProfile({
        name: 'Live EEG Orthanc',
        protocol: 'dicomweb',
        baseUrl: `${BASE_URL}/dicom-web/`,
        authType: 'basic',
        username: USERNAME,
        secret: PASSWORD,
        verifyTls: true
      })
      if (!saved.ok) throw new Error('failed to save profile')
      const profileId = saved.profile.id
      const status = await service.testConnection(profileId)
      expect(status.state).toBe('success')

      const studies = await service.queryStudies(profileId, { modality: 'EEG' })
      const study = studies.find((item) => item.studyInstanceUid === WAVEFORM.study_instance_uid)
      expect(study).toBeTruthy()
      expect(study?.patientId).toBe('ANONYMOUS')

      const series = await service.querySeries(profileId, WAVEFORM.study_instance_uid)
      expect(series.map((item) => item.seriesInstanceUid).sort()).toEqual(
        [WAVEFORM.series_instance_uid, PREVIEW.series_instance_uid].sort()
      )
      const waveformSeries = series.find((item) => item.seriesInstanceUid === WAVEFORM.series_instance_uid)
      const previewSeries = series.find((item) => item.seriesInstanceUid === PREVIEW.series_instance_uid)
      expect(waveformSeries?.modality).toBe('EEG')
      expect(waveformSeries?.seriesDescription).toBe('Routine Scalp EEG')
      expect(previewSeries?.modality).toBe('OT')

      const waveformInstances = await service.queryInstances(
        profileId,
        WAVEFORM.study_instance_uid,
        WAVEFORM.series_instance_uid
      )
      expect(waveformInstances.map((item) => item.sopInstanceUid)).toEqual([WAVEFORM.sop_instance_uid])
      expect(waveformInstances[0]?.sopClassUid).toBe(ROUTINE_SCALP_EEG_WAVEFORM_SOP_CLASS)

      const waveformMeta = await service.retrieveDicomwebInstance(profileId, {
        studyInstanceUid: WAVEFORM.study_instance_uid,
        seriesInstanceUid: WAVEFORM.series_instance_uid,
        sopInstanceUid: WAVEFORM.sop_instance_uid
      })
      expect(waveformMeta.sopInstanceUid).toBe(WAVEFORM.sop_instance_uid)
      expect(waveformMeta.hasWaveformData).toBe(true)
      expect(waveformMeta.hasPixelData).toBe(false)
      expect(waveformMeta.contentSha256).toBe(WAVEFORM_SHA)
      expect(waveformMeta.sourcePath && existsSync(waveformMeta.sourcePath)).toBe(true)
      expect(createHash('sha256').update(readFileSync(waveformMeta.sourcePath!)).digest('hex')).toBe(WAVEFORM_SHA)
      expect(waveformMeta.waveform?.channels).toHaveLength(64)
      expect(waveformMeta.waveform?.samplingFrequency).toBe(160)
      expect(waveformMeta.waveform?.sampleCount).toBe(20000)
      expect(waveformMeta.waveform?.durationSec).toBe(125)
      expect(waveformMeta.waveform?.annotations).toHaveLength(30)
      expect(waveformMeta.waveform?.channels[0]?.label).toBe('Fc5')
      expect(waveformMeta.waveform?.channels[0]?.unit).toBe('uV')
      expect(waveformMeta.transferSyntaxUid).toBe('1.2.840.10008.1.2.1')

      const envelope = dicomService.queryWaveformEnvelope({
        instanceId: waveformMeta.instanceId,
        channels: [0, 63],
        t0: 0,
        t1: 10,
        widthPx: 1200
      })
      expect(envelope.channels).toHaveLength(2)
      expect(envelope.channels[0]?.points.length).toBeLessThanOrEqual(1200)
      expect(envelope.channels[1]?.label).toBe('Iz')
      for (const channel of envelope.channels) {
        for (const point of channel.points) expect(point.min).toBeLessThanOrEqual(point.max)
      }

      const previewMeta = await service.retrieveDicomwebInstance(profileId, {
        studyInstanceUid: PREVIEW.study_instance_uid,
        seriesInstanceUid: PREVIEW.series_instance_uid,
        sopInstanceUid: PREVIEW.sop_instance_uid
      })
      expect(previewMeta.sopInstanceUid).toBe(PREVIEW.sop_instance_uid)
      expect(previewMeta.hasPixelData).toBe(true)
      expect(previewMeta.numberOfFrames).toBe(13)
      expect(previewMeta.contentSha256).toBe(PREVIEW_SHA)
      const rendered13 = await dicomService.render({ instanceId: previewMeta.instanceId, frame: 12 })
      expect(rendered13.frame).toBe(12)
      expect(rendered13.frames).toBe(13)
      expect(rendered13.width).toBe(1600)
      expect(rendered13.height).toBe(1200)
      const rendered0 = await dicomService.render({ instanceId: previewMeta.instanceId, frame: 0 })
      expect(rendered0.frame).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120000)

  it('supports DIMSE C-FIND for EEG and clearly rejects unsupported Waveform C-GET without lingering ports', async () => {
    const target: DimseTarget = {
      host: '127.0.0.1',
      port: DICOM_PORT,
      callingAeTitle: 'MIA-SCU',
      calledAeTitle: 'MIA_DEMO',
      timeoutMs: 8000
    }
    const studies = await dimseFindStudies(target, { modality: 'EEG' })
    const study = studies.find((item) => item.studyInstanceUid === WAVEFORM.study_instance_uid)
    expect(study).toBeTruthy()
    const series = await dimseFindSeries(target, WAVEFORM.study_instance_uid)
    expect(series.map((item) => item.seriesInstanceUid)).toContain(WAVEFORM.series_instance_uid)
    expect(series.map((item) => item.seriesInstanceUid)).toContain(PREVIEW.series_instance_uid)
    const instances = await dimseFindInstances(
      target,
      WAVEFORM.study_instance_uid,
      WAVEFORM.series_instance_uid
    )
    expect(instances.map((item) => item.sopInstanceUid)).toEqual([WAVEFORM.sop_instance_uid])
    expect(instances[0]?.sopClassUid).toBe(ROUTINE_SCALP_EEG_WAVEFORM_SOP_CLASS)

    const dir = mkdtempSync(join(tmpdir(), 'mia-eeg-dimse-'))
    const dicomService = new DicomService()
    const store = new PacsProfileStore(join(dir, 'mia-pacs.json'), cipher())
    store.load()
    const service = new PacsService({
      store,
      getTimeoutMs: () => 10000,
      dicomService,
      cacheDir: join(dir, 'cache'),
      emitProgress: () => {}
    })
    try {
      const saved = store.saveProfile({
        name: 'Live EEG DIMSE',
        protocol: 'dimse',
        host: '127.0.0.1',
        port: DICOM_PORT,
        calledAeTitle: 'MIA_DEMO',
        callingAeTitle: 'MIA-SCU'
      })
      if (!saved.ok) throw new Error('failed to save DIMSE profile')
      const profileId = saved.profile.id
      await expect(
        service.retrieveDimse(profileId, 'series', WAVEFORM.study_instance_uid, WAVEFORM.series_instance_uid)
      ).rejects.toMatchObject({ code: 'CGET_SOP_CLASS_UNSUPPORTED' })
      try {
        await service.retrieveDimse(profileId, 'series', WAVEFORM.study_instance_uid, WAVEFORM.series_instance_uid)
      } catch (err) {
        expect((err as Error).message).toContain('WADO-RS')
      }
      // A local listener is never opened for the preflight rejection path.
      let listening = false
      const checkDir = join(dir, 'cget-check')
      await expect(
        dimseGet(target, {
          level: 'series',
          studyInstanceUid: WAVEFORM.study_instance_uid,
          seriesInstanceUid: WAVEFORM.series_instance_uid,
          cacheDir: checkDir,
          timeoutMs: 5000,
          sopClassUids: instances.map((item) => item.sopClassUid),
          onScpListening: () => {
            listening = true
          }
        })
      ).rejects.toMatchObject({ code: 'CGET_SOP_CLASS_UNSUPPORTED' })
      expect(listening).toBe(false)

      // Supported SC preview C-GET still works.
      const result = await service.retrieveDimse(
        profileId,
        'series',
        PREVIEW.study_instance_uid,
        PREVIEW.series_instance_uid
      )
      expect(result.failures).toBe(0)
      expect(result.instances).toHaveLength(1)
      expect(result.instances[0]?.sopInstanceUid).toBe(PREVIEW.sop_instance_uid)
      expect(result.instances[0]?.numberOfFrames).toBe(13)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120000)

  it('keeps authenticated REST HTTP access and default STOW/C-STORE restrictions', async () => {
    const anon = await fetch(`${BASE_URL}/system`)
    expect(anon.status).toBe(401)
    const auth = basicAuth()
    const system = await fetch(`${BASE_URL}/system`, { headers: { Authorization: auth } })
    expect(system.status).toBe(200)
    const statsBefore = (await (
      await fetch(`${BASE_URL}/statistics`, { headers: { Authorization: auth } })
    ).json()) as { CountInstances: number }
    const waveformBytes = readFileSync(
      join(ROOT, 'var/mia-data/raw/eegmmidb-s001r04-dicom/1.0.0/dicom/waveform/eeg_waveform.dcm')
    )
    const stow = await fetch(`${BASE_URL}/dicom-web/studies`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/dicom', Accept: 'application/dicom+json' },
      body: waveformBytes
    })
    expect(stow.ok).toBe(false)
    const statsAfter = (await (
      await fetch(`${BASE_URL}/statistics`, { headers: { Authorization: auth } })
    ).json()) as { CountInstances: number }
    expect(statsAfter.CountInstances).toBe(statsBefore.CountInstances)
  }, 60000)
})

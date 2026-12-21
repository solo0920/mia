import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { DicomService } from '../../src/main/dicom/service'

const dir = join(__dirname, '..', 'fixtures', 'dicom')

let service: DicomService
beforeEach(() => {
  service = new DicomService()
})

describe('DicomService.importPaths', () => {
  it('imports a single DICOM file and creates deterministic ids', () => {
    const res = service.importPaths([join(dir, 'ct_gray_1.dcm')])
    expect(res.errors).toEqual([])
    expect(res.scanned).toBe(1)
    expect(res.imported).toHaveLength(1)
    const first = res.imported[0]
    expect(first.instanceId).toHaveLength(16)
    expect(first.sourcePath).toBe(join(dir, 'ct_gray_1.dcm'))

    // Importing the same file again does not duplicate it.
    const again = service.importPaths([join(dir, 'ct_gray_1.dcm')])
    expect(again.imported[0].instanceId).toBe(first.instanceId)
    expect(service.size).toBe(1)
  })

  it('recursively imports folders, ignoring non-DICOM files silently', () => {
    const res = service.importPaths([dir])
    expect(res.errors).toEqual([])
    const names = res.imported.map((m) => m.sourcePath?.split('/').pop()).sort()
    expect(names).toContain('ct_gray_1.dcm')
    expect(names).toContain('ct_gray_2.dcm')
    expect(names).toContain('mr_series.dcm')
    expect(names).toContain('ct_other_study.dcm')
    expect(names).toContain('multiframe.dcm')
    expect(names).toContain('rgb.dcm')
    expect(names).toContain('missing_patient.dcm')
    expect(names).toContain('no_pixels.dcm')
    expect(names).toContain('copy_ct_gray_1.dcm')
    expect(names).toContain('eeg_waveform_explicit.dcm')
    expect(names).toContain('eeg_waveform_implicit.dcm')
    expect(names).not.toContain('notes.txt')
    expect(names).not.toContain('corrupt.dcm')
    expect(res.imported).toHaveLength(12)
    const waveforms = res.imported.filter(
      (meta) =>
        meta.sourcePath?.endsWith('eeg_waveform_explicit.dcm') ||
        meta.sourcePath?.endsWith('eeg_waveform_implicit.dcm')
    )
    expect(waveforms).toHaveLength(2)
    for (const meta of waveforms) {
      expect(meta.sopClassUid).toBe('1.2.840.10008.5.1.4.1.1.9.7.1')
      expect(meta.hasWaveformData).toBe(true)
      expect(meta.waveform?.channels.map((channel) => channel.label)).toEqual(['Fc5', 'Cz', 'Aux1'])
      expect(meta.waveform?.sampleCount).toBe(16)
    }
  })

  it('reports corrupt files selected explicitly alongside valid ones', () => {
    const res = service.importPaths([
      join(dir, 'corrupt.dcm'),
      join(dir, 'ct_gray_1.dcm'),
      join(dir, 'nested', 'deeper', 'notes.txt')
    ])
    expect(res.imported).toHaveLength(1)
    expect(res.scanned).toBe(3)
    expect(res.errors).toHaveLength(2)
    expect(res.errors.map((e) => e.path)).toEqual([join(dir, 'corrupt.dcm'), join(dir, 'nested', 'deeper', 'notes.txt')])
    expect(res.errors[0].message.length).toBeGreaterThan(0)
  })

  it('reports missing paths without failing other inputs', () => {
    const res = service.importPaths([join(dir, 'does-not-exist.dcm'), join(dir, 'ct_gray_2.dcm')])
    expect(res.imported).toHaveLength(1)
    expect(res.errors).toHaveLength(1)
    expect(res.errors[0].message).toContain('不存在')
  })

  it('stops scanning when the file limit is exceeded', () => {
    const res = service.importPaths([dir], { maxFiles: 2 })
    expect(res.scanned).toBeLessThanOrEqual(2)
    expect(res.imported.length).toBeGreaterThan(0)
    expect(res.errors.some((e) => e.message.includes('上限'))).toBe(true)
  })
})

describe('DicomService.render', () => {
  it('renders stored instances and reports missing ones', async () => {
    const res = service.importPaths([join(dir, 'ct_gray_1.dcm'), join(dir, 'no_pixels.dcm')])
    const ct = res.imported.find((m) => m.modality === 'CT')!
    const sr = res.imported.find((m) => m.modality === 'SR')!
    const rendered = await service.render({ instanceId: ct.instanceId })
    expect(rendered.width).toBe(64)
    expect(rendered.instanceId).toBe(ct.instanceId)

    await expect(service.render({ instanceId: sr.instanceId })).rejects.toMatchObject({ code: 'NO_PIXEL_DATA' })
    await expect(service.render({ instanceId: 'missing' })).rejects.toMatchObject({ code: 'INSTANCE_NOT_FOUND' })
  })

  it('imports buffers from PACS sources with their own instance ids', () => {
    const meta = service.importBuffer(Buffer.from(require('node:fs').readFileSync(join(dir, 'ct_gray_1.dcm'))), {
      source: 'pacs',
      sourcePath: '/cache/pacs-1.dcm'
    })
    expect(meta.source).toBe('pacs')
    expect(meta.instanceId).toHaveLength(16)
    expect(service.getMeta(meta.instanceId).sourcePath).toBe('/cache/pacs-1.dcm')
  })
})

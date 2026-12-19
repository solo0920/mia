import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DicomParseError, parseDicomInstance } from '../../src/main/dicom/parse'

const dir = join(__dirname, '..', 'fixtures', 'dicom')
const read = (name: string): Buffer => readFileSync(join(dir, name))
const parse = (name: string, instanceId = 'test-id') =>
  parseDicomInstance(read(name), { instanceId, source: 'local', sourcePath: join(dir, name) })

describe('parseDicomInstance', () => {
  it('extracts full metadata from a grayscale CT file', () => {
    const meta = parse('ct_gray_1.dcm')
    expect(meta).toMatchObject({
      instanceId: 'test-id',
      source: 'local',
      sopInstanceUid: '1.2.826.0.1.3680043.8.498.100.1.1',
      sopClassUid: '1.2.840.10008.5.1.4.1.1.2',
      studyInstanceUid: '1.2.826.0.1.3680043.8.498.100',
      seriesInstanceUid: '1.2.826.0.1.3680043.8.498.100.1',
      modality: 'CT',
      patientName: 'DOE^JOHN',
      patientId: 'P001',
      studyDate: '20260115',
      studyDescription: 'CT HEAD',
      seriesNumber: '1',
      seriesDescription: 'Axial 5mm',
      instanceNumber: 1,
      rows: 64,
      columns: 64,
      transferSyntaxUid: '1.2.840.10008.1.2.1',
      bitsAllocated: 16,
      numberOfFrames: 1,
      rescaleSlope: 1,
      rescaleIntercept: -1024,
      hasPixelData: true,
      isColor: false
    })
    expect(meta.windowPresets).toEqual([{ center: 40, width: 400, label: '預設 1' }])
  })

  it('flattens metadata tags with group-element, VR, name and value', () => {
    const meta = parse('ct_gray_1.dcm')
    const tags = meta.tags
    const patient = tags.find((t) => t.tag === '0010,0010')
    expect(patient).toMatchObject({ vr: 'PN', name: 'PatientName', value: 'DOE^JOHN', level: 0 })
    const rows = tags.find((t) => t.tag === '0028,0010')
    expect(rows).toMatchObject({ vr: 'US', name: 'Rows', value: '64' })
    const pixels = tags.find((t) => t.tag === '7FE0,0010')
    expect(pixels?.value).toBe('[像素資料：8192 bytes]')
    expect(pixels?.name).toBe('PixelData')
    // tags are sorted by tag order
    expect(tags.map((t) => t.tag)).toEqual([...tags.map((t) => t.tag)].sort())
  })

  it('reads multi-valued window presets and rescale slope', () => {
    const meta = parse('mr_series.dcm')
    expect(meta.modality).toBe('MR')
    expect(meta.windowPresets).toEqual([
      { center: 300, width: 600, label: '預設 1' },
      { center: 600, width: 1500, label: '預設 2' }
    ])
    expect(meta.rescaleSlope).toBe(2)
  })

  it('handles missing patient fields, missing instance number and missing window tags', () => {
    const meta = parse('missing_patient.dcm')
    expect(meta.patientName).toBe('')
    expect(meta.patientId).toBe('')
    expect(meta.studyDescription).toBe('')
    expect(meta.instanceNumber).toBeNull()
    expect(meta.windowPresets).toEqual([])
    expect(meta.rows).toBe(16)
  })

  it('reads multi-frame and color images', () => {
    expect(parse('multiframe.dcm').numberOfFrames).toBe(3)
    const rgb = parse('rgb.dcm')
    expect(rgb.isColor).toBe(true)
    expect(rgb.rows).toBe(16)
    expect(rgb.bitsAllocated).toBe(8)
  })

  it('marks instances without pixel data and flattens nested sequences', () => {
    const meta = parse('no_pixels.dcm')
    expect(meta.hasPixelData).toBe(false)
    expect(meta.modality).toBe('SR')
    const seq = meta.tags.find((t) => t.tag === '0008,1140')
    expect(seq).toMatchObject({ vr: 'SQ', value: '[序列：1 個項目]', level: 0 })
    const nested = meta.tags.find((t) => t.tag === '0008,1150')
    expect(nested).toMatchObject({ vr: 'UI', value: '1.2.840.10008.5.1.4.1.1.2', level: 1 })
    const text = meta.tags.find((t) => t.tag === '0040,A160')
    expect(text?.level).toBe(1)
    expect(text?.value).toBe('No acute intracranial abnormality.')
  })

  it('rejects corrupt and tiny files', () => {
    expect(() => parse('corrupt.dcm')).toThrow(DicomParseError)
    expect(() => parseDicomInstance(Buffer.from([1, 2, 3]), { instanceId: 'x', source: 'local' })).toThrow(DicomParseError)
  })

  it('reads transfer syntax of compressed fixture', () => {
    expect(parse('bad_jpeg.dcm').transferSyntaxUid).toBe('1.2.840.10008.1.2.4.50')
  })
})

import { describe, expect, it } from 'vitest'
import {
  PacsError,
  WADO_ACCEPT,
  buildQidoInstancesUrl,
  buildQidoSeriesUrl,
  buildQidoStudiesUrl,
  buildWadoInstanceUrl,
  extractDicomParts,
  mapDicomJsonInstances,
  mapDicomJsonSeries,
  mapDicomJsonStudies,
  parseContentType,
  parseMultipartRelated,
  sanitizeText
} from '../../src/main/pacs/dicomweb'

describe('sanitizeText', () => {
  it('strips angle brackets and control characters and trims whitespace', () => {
    expect(sanitizeText('<script>alert("x")</script>')).toBe('scriptalert("x")/script')
    expect(sanitizeText('  hello\t\nworld\u0000  ')).toBe('hello world')
    expect(sanitizeText('a\u007fb')).toBe('ab')
  })

  it('returns empty string for non-strings and truncates long values', () => {
    expect(sanitizeText(null)).toBe('')
    expect(sanitizeText(42)).toBe('')
    const long = sanitizeText('x'.repeat(500))
    expect(long.length).toBeLessThanOrEqual(256)
    expect(long.endsWith('…')).toBe(true)
    expect(sanitizeText('y'.repeat(40), 10)).toBe(`${'y'.repeat(9)}…`)
  })
})

describe('parseContentType', () => {
  it('parses type, quoted and unquoted parameters', () => {
    expect(parseContentType('multipart/related; type="application/dicom"; boundary=abc123')).toEqual({
      type: 'multipart/related',
      params: { type: 'application/dicom', boundary: 'abc123' }
    })
    expect(parseContentType('application/dicom')).toEqual({ type: 'application/dicom', params: {} })
    expect(parseContentType(undefined)).toEqual({ type: '', params: {} })
    expect(parseContentType('MULTIPART/RELATED; Type="application/dicom"; boundary="a;b"').params).toEqual({
      type: 'application/dicom',
      boundary: 'a;b'
    })
  })
})

function buildMultipart(
  boundary: string,
  parts: Array<{ headers: Record<string, string>; body: Buffer }>,
  eol: '\r\n' | '\n' = '\r\n'
): Buffer {
  const chunks: Buffer[] = []
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}${eol}`, 'latin1'))
    for (const [k, v] of Object.entries(part.headers)) {
      chunks.push(Buffer.from(`${k}: ${v}${eol}`, 'utf8'))
    }
    chunks.push(Buffer.from(eol, 'latin1'))
    chunks.push(part.body)
    chunks.push(Buffer.from(eol, 'latin1'))
  }
  chunks.push(Buffer.from(`--${boundary}--${eol}`, 'latin1'))
  return Buffer.concat(chunks)
}

describe('multipart/related parsing', () => {
  it('splits multiple parts with CRLF and keeps binary bodies intact', () => {
    const binaryA = Buffer.from([0x00, 0x0d, 0x0a, 0xff, 0x2d, 0x2d, 0x01, 0x7f])
    const binaryB = Buffer.from('DICM-second-part\r\npayload', 'latin1')
    const contentType = 'multipart/related; type="application/dicom"; boundary=miaboundary'
    const body = buildMultipart('miaboundary', [
      { headers: { 'Content-Type': 'application/dicom' }, body: binaryA },
      { headers: { 'Content-Type': 'application/dicom', 'Content-Location': 'x' }, body: binaryB }
    ])
    const parsed = parseMultipartRelated(contentType, body)
    expect(parsed.parts).toHaveLength(2)
    expect(parsed.parts[0]?.body.equals(binaryA)).toBe(true)
    expect(parsed.parts[1]?.body.equals(binaryB)).toBe(true)
    expect(parsed.parts[1]?.headers['content-location']).toBe('x')

    const extracted = extractDicomParts(contentType, body)
    expect(extracted).toHaveLength(2)
    expect(extracted[0]?.equals(binaryA)).toBe(true)
    expect(extracted[1]?.equals(binaryB)).toBe(true)
  })

  it('accepts LF-only line endings and a preamble before the first boundary', () => {
    const body = buildMultipart(
      'b1',
      [{ headers: { 'Content-Type': 'application/dicom' }, body: Buffer.from('hello') }],
      '\n'
    )
    const withPreamble = Buffer.concat([Buffer.from('This is a preamble\n'), body])
    const parts = parseMultipartRelated('multipart/related; boundary=b1', withPreamble)
    expect(parts.parts).toHaveLength(1)
    expect(parts.parts[0]?.body.toString('utf8')).toBe('hello')
  })

  it('works with a quoted boundary and mixed-case headers', () => {
    const body = buildMultipart('QuotedBoundary-42', [
      { headers: { 'content-type': 'application/dicom' }, body: Buffer.from('data') }
    ])
    const parsed = parseMultipartRelated('multipart/related; type="application/dicom"; boundary="QuotedBoundary-42"', body)
    expect(parsed.boundary).toBe('QuotedBoundary-42')
    expect(parsed.parts).toHaveLength(1)
    expect(parsed.parts[0]?.body.toString('utf8')).toBe('data')
    expect(parsed.parts[0]?.headers['content-type']).toBe('application/dicom')
  })

  it('throws INVALID_RESPONSE when the boundary is missing or not found', () => {
    expect(() => parseMultipartRelated('multipart/related', Buffer.from('x'))).toThrow(PacsError)
    expect(() => parseMultipartRelated('multipart/related; boundary=zzz', Buffer.from('no delimiter'))).toThrow(
      /boundary/
    )
  })

  it('handles parts without a Content-Type header', () => {
    const body = buildMultipart('b2', [{ headers: {}, body: Buffer.from('raw') }])
    expect(extractDicomParts('multipart/related; type="application/dicom"; boundary=b2', body)).toEqual([
      Buffer.from('raw')
    ])
  })
})

describe('extractDicomParts', () => {
  it('returns the raw body for application/dicom single-part responses', () => {
    const body = Buffer.from([1, 2, 3, 4])
    expect(extractDicomParts('application/dicom', body)).toEqual([body])
  })

  it('rejects empty single-part bodies and unsupported content types', () => {
    expect(() => extractDicomParts('application/dicom', Buffer.alloc(0))).toThrow(PacsError)
    expect(() => extractDicomParts('application/json', Buffer.from('{}'))).toThrow(/不支援/)
    expect(() => extractDicomParts(undefined, Buffer.from('x'))).toThrow(PacsError)
  })

  it('skips non-DICOM parts such as metadata json', () => {
    const body = buildMultipart('mix', [
      { headers: { 'Content-Type': 'application/json' }, body: Buffer.from('{"a":1}') },
      { headers: { 'Content-Type': 'application/dicom' }, body: Buffer.from('DICM-1') }
    ])
    const parts = extractDicomParts('multipart/related; type="application/dicom"; boundary=mix', body)
    expect(parts).toEqual([Buffer.from('DICM-1')])
  })

  it('throws when multipart has no DICOM parts', () => {
    const body = buildMultipart('none', [{ headers: { 'Content-Type': 'text/plain' }, body: Buffer.from('x') }])
    expect(() => extractDicomParts('multipart/related; boundary=none', body)).toThrow(/沒有 DICOM/)
  })
})

describe('QIDO / WADO URL builders', () => {
  it('builds study query URLs with encoded parameters and optional limit', () => {
    expect(buildQidoStudiesUrl('http://pacs.local/dicom-web/', {}, { limit: 1 })).toBe(
      'http://pacs.local/dicom-web/studies?limit=1'
    )
    const url = buildQidoStudiesUrl('http://pacs.local/dicom-web', {
      patientName: 'DOE^JOHN',
      patientId: 'P 1',
      studyDateFrom: '20260101',
      studyDateTo: '20260131',
      modality: 'CT',
      accessionNumber: 'ACC-1',
      studyDescription: 'Chest'
    })
    const parsed = new URL(url)
    expect(parsed.pathname).toBe('/dicom-web/studies')
    expect(parsed.searchParams.get('PatientName')).toBe('DOE^JOHN')
    expect(parsed.searchParams.get('PatientID')).toBe('P 1')
    expect(parsed.searchParams.get('StudyDate')).toBe('20260101-20260131')
    expect(parsed.searchParams.get('ModalitiesInStudy')).toBe('CT')
    expect(parsed.searchParams.get('AccessionNumber')).toBe('ACC-1')
    expect(parsed.searchParams.get('StudyDescription')).toBe('Chest')
    expect(parsed.searchParams.has('limit')).toBe(false)
  })

  it('builds only open-ended date ranges when one side is missing', () => {
    expect(new URL(buildQidoStudiesUrl('http://x', { studyDateFrom: '20260101' })).searchParams.get('StudyDate')).toBe(
      '20260101-'
    )
    expect(new URL(buildQidoStudiesUrl('http://x', { studyDateTo: '20260131' })).searchParams.get('StudyDate')).toBe(
      '-20260131'
    )
    expect(buildQidoStudiesUrl('http://x', {})).toBe('http://x/studies')
  })

  it('encodes UIDs in series/instance/WADO paths', () => {
    expect(buildQidoSeriesUrl('http://x/rs/', '1.2.3')).toBe('http://x/rs/studies/1.2.3/series')
    expect(buildQidoInstancesUrl('http://x/rs', '1.2.3', '1.2.3.4')).toBe(
      'http://x/rs/studies/1.2.3/series/1.2.3.4/instances'
    )
    expect(buildWadoInstanceUrl('http://x/rs/', { studyInstanceUid: '1.2.3', seriesInstanceUid: '1.2.4', sopInstanceUid: '1.2.5' })).toBe(
      'http://x/rs/studies/1.2.3/series/1.2.4/instances/1.2.5'
    )
    expect(buildQidoSeriesUrl('http://x', '1/2?3')).toBe('http://x/studies/1%2F2%3F3/series')
  })

  it('WADO Accept header includes both multipart and single-part types', () => {
    expect(WADO_ACCEPT).toContain('multipart/related; type="application/dicom"')
    expect(WADO_ACCEPT).toContain('application/dicom')
  })
})

describe('DICOM JSON mappers', () => {
  const studiesJson = [
    {
      '0020000D': { vr: 'UI', Value: ['1.2.840.113619.2.1'] },
      '00100010': { vr: 'PN', Value: [{ Alphabetic: 'DOE^JOHN', Ideographic: '山田^太郎' }] },
      '00100020': { vr: 'LO', Value: ['P-001'] },
      '00080020': { vr: 'DA', Value: ['20260115'] },
      '00081030': { vr: 'LO', Value: ['Chest CT <script>alert(1)</script>'] },
      '00080061': { vr: 'CS', Value: ['CT', 'SR'] },
      '00080050': { vr: 'SH', Value: ['ACC123'] },
      '00201206': { vr: 'IS', Value: [3] },
      '00201208': { vr: 'IS', Value: ['120'] }
    },
    { '00100020': { vr: 'LO', Value: ['missing-uid'] } },
    { '0020000D': { vr: 'UI', Value: ['1.2.3'] }, '00201206': { vr: 'IS', Value: ['not-a-number'] } }
  ]

  it('maps DICOM JSON studies, skipping entries without a StudyInstanceUID', () => {
    const studies = mapDicomJsonStudies(studiesJson)
    expect(studies).toHaveLength(2)
    expect(studies[0]).toEqual({
      studyInstanceUid: '1.2.840.113619.2.1',
      patientName: 'DOE^JOHN = 山田^太郎',
      patientId: 'P-001',
      studyDate: '20260115',
      studyDescription: 'Chest CT scriptalert(1)/script',
      modalities: 'CT\\SR',
      accessionNumber: 'ACC123',
      numberOfSeries: 3,
      numberOfInstances: 120
    })
    expect(studies[1]).toMatchObject({
      studyInstanceUid: '1.2.3',
      patientName: '',
      numberOfSeries: null,
      numberOfInstances: null
    })
    expect(studies[0]?.studyDescription).not.toContain('<')
  })

  it('rejects non-array responses', () => {
    expect(() => mapDicomJsonStudies({})).toThrow(PacsError)
    expect(() => mapDicomJsonStudies(null)).toThrow(PacsError)
    expect(() => mapDicomJsonSeries('x', '1.2')).toThrow(PacsError)
    expect(() => mapDicomJsonInstances(undefined, '1.2', '1.3')).toThrow(PacsError)
  })

  it('maps series and instances', () => {
    const series = mapDicomJsonSeries(
      [
        {
          '0020000D': { vr: 'UI', Value: ['1.2.3'] },
          '0020000E': { vr: 'UI', Value: ['1.2.3.4'] },
          '00080060': { vr: 'CS', Value: ['CT'] },
          '0008103E': { vr: 'LO', Value: ['Axial 5mm'] },
          '00200011': { vr: 'IS', Value: ['2'] },
          '00201209': { vr: 'IS', Value: ['60'] }
        }
      ],
      '9.9.9'
    )
    expect(series).toEqual([
      {
        studyInstanceUid: '1.2.3',
        seriesInstanceUid: '1.2.3.4',
        modality: 'CT',
        seriesDescription: 'Axial 5mm',
        seriesNumber: '2',
        numberOfInstances: 60
      }
    ])

    const instances = mapDicomJsonInstances(
      [
        {
          '00080018': { vr: 'UI', Value: ['1.2.3.4.5'] },
          '00080016': { vr: 'UI', Value: ['1.2.840.10008.5.1.4.1.1.2'] },
          '00200013': { vr: 'IS', Value: ['7'] },
          '00280010': { vr: 'US', Value: [512] },
          '00280011': { vr: 'US', Value: [512] },
          '00020010': { vr: 'UI', Value: ['1.2.840.10008.1.2.1'] }
        }
      ],
      '1.2.3',
      '1.2.3.4'
    )
    expect(instances).toEqual([
      {
        studyInstanceUid: '1.2.3',
        seriesInstanceUid: '1.2.3.4',
        sopInstanceUid: '1.2.3.4.5',
        sopClassUid: '1.2.840.10008.5.1.4.1.1.2',
        instanceNumber: 7,
        rows: 512,
        columns: 512,
        transferSyntaxUid: '1.2.840.10008.1.2.1'
      }
    ])
  })
})

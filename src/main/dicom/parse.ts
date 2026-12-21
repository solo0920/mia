import dcmjs from 'dcmjs'
import dicomParser from 'dicom-parser'
import type { DicomInstanceMeta, DicomTag, DicomWaveformSummary, DicomWindowPreset } from '../../shared/types'
import { DicomParseError } from './errors'
import {
  SUPPORTED_WAVEFORM_TRANSFER_SYNTAXES,
  isWaveformSopClass,
  parseWaveformSummaryFromDataSet
} from './waveform'

export { DicomParseError }

function clean(value: string | undefined | null): string {
  return (value ?? '').replace(/\0/g, '').trim()
}

function parseNumberList(raw: string): number[] {
  if (raw === '') return []
  return raw
    .split('\\')
    .map((part) => Number(part.trim()))
    .map((n) => (Number.isFinite(n) ? n : Number.NaN))
}

function parseDs(raw: string, fallback: number): number {
  const first = raw.split('\\')[0]?.trim()
  if (first === undefined || first === '') return fallback
  const n = Number(first)
  return Number.isFinite(n) ? n : fallback
}

function lookupDictionary(tagHex: string): { name: string; vr: string } | undefined {
  try {
    const entry = dcmjs.data.DicomMetaDictionary.dictionary[tagHex]
    if (!entry) return undefined
    return { name: entry.name, vr: entry.vr }
  } catch {
    return undefined
  }
}

function formatTag(key: string): string {
  const hex = (key.startsWith('x') ? key.slice(1) : key).toUpperCase().padStart(8, '0')
  return `${hex.slice(0, 4)},${hex.slice(4, 8)}`
}

function truncate(value: string, max = 240): string {
  const singleLine = value.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()
  return singleLine.length > max ? `${singleLine.slice(0, max)}…` : singleLine
}

const BINARY_VRS = new Set(['OB', 'OW', 'UN', 'OF', 'OD', 'OL', 'OV'])

function elementValue(dataSet: dicomParser.DataSet, element: dicomParser.Element, vr: string): string {
  if (element.tag === 'x7fe00010') return `[像素資料：${element.length} bytes]`
  if (BINARY_VRS.has(vr)) {
    return element.length > 0 ? `[二進位資料：${element.length} bytes]` : ''
  }
  try {
    if (vr === 'SQ') return ''
    const text = dicomParser.explicitElementToString(dataSet, element)
    if (text !== undefined) return truncate(text)
  } catch {
    /* fall through to string fallback */
  }
  try {
    const fallback = dataSet.string(element.tag)
    if (fallback !== undefined) return truncate(fallback)
  } catch {
    /* ignore */
  }
  return element.length > 0 ? `[${element.length} bytes]` : ''
}

function flattenDataSet(dataSet: dicomParser.DataSet, level: number, out: DicomTag[]): void {
  const keys = Object.keys(dataSet.elements).sort()
  for (const key of keys) {
    const element = dataSet.elements[key]
    if (!element) continue
    const tag = formatTag(key)
    const hex = tag.replace(',', '')
    const dict = lookupDictionary(hex)
    const isSequence = Array.isArray(element.items)
    const vr = (isSequence ? 'SQ' : (element.vr ?? dict?.vr ?? 'UN')).toUpperCase()
    const name = dict?.name ?? 'Unknown'
    if (isSequence && element.items) {
      out.push({ tag, vr: 'SQ', name, value: `[序列：${element.items.length} 個項目]`, level })
      for (const item of element.items) {
        // dicom-parser sequence items wrap their nested data set in `dataSet`.
        const nested = (item as unknown as { dataSet?: dicomParser.DataSet }).dataSet
        if (nested?.elements) flattenDataSet(nested, level + 1, out)
      }
    } else {
      out.push({ tag, vr, name, value: elementValue(dataSet, element, vr), level })
    }
  }
}

export interface ParseOptions {
  instanceId: string
  source: 'local' | 'pacs'
  sourcePath?: string
}

export function parseDicomInstance(buffer: Buffer, options: ParseOptions): DicomInstanceMeta {
  if (!Buffer.isBuffer(buffer) || buffer.length < 132) {
    throw new DicomParseError('檔案太小，不是有效的 DICOM Part-10 檔案')
  }
  // Copy into a zero-offset Uint8Array so dicom-parser never reads past the view.
  const byteArray = new Uint8Array(buffer)
  let dataSet: dicomParser.DataSet
  try {
    dataSet = dicomParser.parseDicom(byteArray)
  } catch (err) {
    throw new DicomParseError(`DICOM 解析失敗：${(err as Error).message}`)
  }
  const keys = Object.keys(dataSet.elements)
  if (keys.length === 0) throw new DicomParseError('檔案中找不到任何 DICOM 資料元素')

  const str = (tag: string): string => {
    try {
      return clean(dataSet.string(tag))
    } catch {
      return ''
    }
  }
  const uint = (tag: string): number | undefined => {
    try {
      const v = dataSet.uint16(tag)
      return typeof v === 'number' && Number.isFinite(v) ? v : undefined
    } catch {
      return undefined
    }
  }

  const sopInstanceUid = str('x00080018') || `unknown-sop-${options.instanceId}`
  const sopClassUid = str('x00080016')
  const studyInstanceUid = str('x0020000d') || 'unknown-study'
  const seriesInstanceUid = str('x0020000e') || 'unknown-series'
  const hasPixelData = Boolean(dataSet.elements['x7fe00010'])
  const transferSyntaxUid = str('x00020010')
  const hasWaveformData = isWaveformSopClass(sopClassUid)
  let waveform: DicomWaveformSummary | undefined
  if (hasWaveformData) {
    if (transferSyntaxUid && !SUPPORTED_WAVEFORM_TRANSFER_SYNTAXES.includes(transferSyntaxUid)) {
      throw new DicomParseError(
        `不支援的 Waveform transfer syntax：${transferSyntaxUid}（僅支援 Explicit/Implicit VR Little Endian）`,
        'UNSUPPORTED_TRANSFER_SYNTAX'
      )
    }
    try {
      waveform = parseWaveformSummaryFromDataSet(dataSet)
    } catch (err) {
      if (err instanceof DicomParseError) throw err
      throw new DicomParseError(
        err instanceof Error ? err.message : 'Waveform 中繼資料解析失敗',
        'CORRUPT_WAVEFORM'
      )
    }
  }

  const centers = parseNumberList(str('x00281050'))
  const widths = parseNumberList(str('x00281051'))
  const explanations = str('x00281055').split('\\').map((s) => s.trim())
  const windowPresets: DicomWindowPreset[] = []
  for (let i = 0; i < centers.length; i++) {
    const center = centers[i]
    const width = widths[i] ?? widths[0]
    if (!Number.isFinite(center) || width === undefined || !Number.isFinite(width) || width <= 0) continue
    const label = explanations[i] && explanations[i] !== '' ? explanations[i] : `預設 ${windowPresets.length + 1}`
    windowPresets.push({ center, width, label })
  }

  const samplesPerPixel = uint('x00280002') ?? 1
  const photometric = str('x00280004').toUpperCase()
  const colorPhotometrics = new Set(['RGB', 'YBR_FULL', 'YBR_FULL_422', 'YBR_PARTIAL_422', 'YBR_RCT', 'YBR_ICT', 'PALETTE COLOR'])
  const isColor = samplesPerPixel > 1 || colorPhotometrics.has(photometric)

  const instanceNumberRaw = str('x00200013')
  const instanceNumberParsed = instanceNumberRaw === '' ? Number.NaN : Number.parseInt(instanceNumberRaw, 10)
  const framesRaw = Number.parseInt(str('x00280008'), 10)
  const numberOfFrames = Number.isFinite(framesRaw) && framesRaw > 0 ? framesRaw : 1
  const slopeRaw = parseDs(str('x00281053'), 1)

  const tags: DicomTag[] = []
  flattenDataSet(dataSet, 0, tags)

  return {
    instanceId: options.instanceId,
    source: options.source,
    ...(options.sourcePath ? { sourcePath: options.sourcePath } : {}),
    sopInstanceUid,
    sopClassUid,
    studyInstanceUid,
    seriesInstanceUid,
    modality: str('x00080060'),
    patientName: str('x00100010'),
    patientId: str('x00100020'),
    studyDate: str('x00080020'),
    studyDescription: str('x00081030'),
    seriesNumber: str('x00200011'),
    seriesDescription: str('x0008103e'),
    instanceNumber: Number.isFinite(instanceNumberParsed) ? instanceNumberParsed : null,
    rows: uint('x00280010') ?? 0,
    columns: uint('x00280011') ?? 0,
    transferSyntaxUid,
    bitsAllocated: uint('x00280100') ?? 0,
    numberOfFrames,
    windowPresets,
    rescaleSlope: slopeRaw === 0 ? 1 : slopeRaw,
    rescaleIntercept: parseDs(str('x00281052'), 0),
    hasPixelData,
    hasWaveformData,
    ...(waveform ? { waveform } : {}),
    isColor,
    tags
  }
}

import dicomParser from 'dicom-parser'
import type {
  DicomWaveformAnnotation,
  DicomWaveformChannel,
  DicomWaveformChannelEnvelope,
  DicomWaveformEnvelopePoint,
  DicomWaveformEnvelopeResult,
  DicomWaveformSummary
} from '../../shared/types'
import { DicomParseError, WaveformDecodeError } from './errors'
export { DicomParseError, WaveformDecodeError } from './errors'

export const ROUTINE_SCALP_EEG_WAVEFORM_SOP_CLASS = '1.2.840.10008.5.1.4.1.1.9.7.1'
export const WAVEFORM_SOP_CLASS_PREFIXES = [
  '1.2.840.10008.5.1.4.1.1.9.7', // Routine Scalp EEG / Sleep EEG
  '1.2.840.10008.5.1.4.1.1.9.8', // Cardiac Electrophysiology
  '1.2.840.10008.5.1.4.1.1.9.9', // Hemodynamic
  '1.2.840.10008.5.1.4.1.1.9.100' // Arterial Pulse
]
export const SUPPORTED_WAVEFORM_TRANSFER_SYNTAXES = [
  '1.2.840.10008.1.2.1', // Explicit VR Little Endian
  '1.2.840.10008.1.2' // Implicit VR Little Endian
]

export function isWaveformSopClass(sopClassUid: string): boolean {
  const uid = (sopClassUid ?? '').trim()
  return WAVEFORM_SOP_CLASS_PREFIXES.some((prefix) => uid.startsWith(prefix))
}

function clean(value: string | undefined | null): string {
  return (value ?? '').replace(/\0/g, '').trim()
}

function elementText(dataSet: dicomParser.DataSet, tag: string): string {
  const element = dataSet.elements[tag]
  if (!element) return ''
  try {
    // dataSet.string works for both Explicit and Implicit VR string values.
    const text = dataSet.string(tag)
    if (text !== undefined && text !== '') return clean(text)
  } catch {
    /* fall through */
  }
  try {
    const text = dicomParser.explicitElementToString(dataSet, element)
    if (text !== undefined) return clean(text)
  } catch {
    /* ignore */
  }
  return ''
}

const NUMERIC_BINARY_VRS = new Set(['US', 'SS', 'UL', 'SL', 'FL', 'FD'])
const KNOWN_BINARY_TAGS: Record<string, 'US' | 'SS' | 'UL' | 'SL'> = {
  x003a0005: 'US', // NumberOfWaveformChannels
  x003a021a: 'US', // WaveformBitsStored
  x54001004: 'US', // WaveformBitsAllocated
  x003a0010: 'UL', // NumberOfWaveformSamples
  x0040a0b0: 'US', // ReferencedWaveformChannels
  x0040a132: 'UL' // ReferencedSamplePositions (UL in MIA outputs; IS also accepted)
}

function elementNumbers(dataSet: dicomParser.DataSet, tag: string): number[] {
  const element = dataSet.elements[tag]
  if (!element || element.length <= 0) return []
  const vr = element.vr ?? KNOWN_BINARY_TAGS[tag]
  const byteArray =
    (dataSet as unknown as { byteArray?: Uint8Array }).byteArray ??
    (dataSet.byteArray as Uint8Array | undefined)
  if (vr && NUMERIC_BINARY_VRS.has(vr) && byteArray) {
    const view = new DataView(byteArray.buffer, byteArray.byteOffset, byteArray.byteLength)
    const values: number[] = []
    const start = element.dataOffset
    if (vr === 'US') {
      for (let off = 0; off + 1 < element.length; off += 2) values.push(view.getUint16(start + off, true))
    } else if (vr === 'SS') {
      for (let off = 0; off + 1 < element.length; off += 2) values.push(view.getInt16(start + off, true))
    } else if (vr === 'UL') {
      for (let off = 0; off + 3 < element.length; off += 4) values.push(view.getUint32(start + off, true))
    } else if (vr === 'SL') {
      for (let off = 0; off + 3 < element.length; off += 4) values.push(view.getInt32(start + off, true))
    }
    if (values.length > 0) return values
  }
  const raw = (() => {
    try {
      return dataSet.string(tag) ?? ''
    } catch {
      return ''
    }
  })()
  const text = raw !== '' ? raw : elementText(dataSet, tag)
  return text
    .split(/[\\/]/)
    .map((part) => Number(part.trim()))
    .filter((value) => Number.isFinite(value))
}

function elementNumber(dataSet: dicomParser.DataSet, tag: string, fallback = 0): number {
  const values = elementNumbers(dataSet, tag)
  return values.length > 0 ? values[0]! : fallback
}

function sequenceItems(dataSet: dicomParser.DataSet, tag: string): dicomParser.DataSet[] {
  const element = dataSet.elements[tag]
  if (!element?.items) return []
  const items: dicomParser.DataSet[] = []
  for (const item of element.items) {
    const nested = (item as unknown as { dataSet?: dicomParser.DataSet }).dataSet
    if (nested?.elements) items.push(nested)
  }
  return items
}

function codedItemText(
  item: dicomParser.DataSet | undefined,
  dataSet: dicomParser.DataSet
): { codeValue: string; codingScheme: string; codeMeaning: string } | undefined {
  if (!item) return undefined
  const codeValue = elementText(item, 'x00080100') || elementText(item, 'x00080119')
  const codingScheme = elementText(item, 'x00080102')
  const codeMeaning = elementText(item, 'x00080104')
  if (codeValue === '' && codingScheme === '' && codeMeaning === '') return undefined
  return { codeValue, codingScheme, codeMeaning }
}

function parseAnnotations(
  dataSet: dicomParser.DataSet,
  samplingFrequency: number
): DicomWaveformAnnotation[] {
  const annotations: DicomWaveformAnnotation[] = []
  for (const item of sequenceItems(dataSet, 'x0040b020')) {
    const positions = elementNumbers(item, 'x0040a132')
    const rangeType = elementText(item, 'x0040a130').toUpperCase() || 'SEGMENT'
    const text = elementText(item, 'x00700006')
    const code = elementText(item, 'x00080100') || elementText(item, 'x00080104') || undefined
    const channelValues = elementNumbers(item, 'x0040a0b0')
    const channelIndexes: number[] = []
    for (let i = 1; i < channelValues.length; i += 2) {
      channelIndexes.push(channelValues[i] ?? 0)
    }
    let onsetSec = 0
    let durationSec = 0
    if (positions.length > 0 && samplingFrequency > 0) {
      const startSample = Math.max(0, (positions[0] ?? 1) - 1)
      onsetSec = startSample / samplingFrequency
      if (rangeType !== 'POINT' && positions.length >= 2) {
        const endPosition = positions[positions.length - 1] ?? positions[0] ?? 1
        const durationSamples = Math.max(0, endPosition - (positions[0] ?? 1) + 1)
        durationSec = durationSamples / samplingFrequency
      }
    }
    annotations.push({
      onsetSec,
      durationSec,
      ...(text !== '' ? { text } : {}),
      ...(code !== undefined ? { code } : {}),
      ...(channelIndexes.length > 0 ? { channelIndexes } : {})
    })
  }
  return annotations
}

export function parseWaveformSummaryFromDataSet(
  dataSet: dicomParser.DataSet
): DicomWaveformSummary {
  const groups = sequenceItems(dataSet, 'x54000100')
  if (groups.length === 0) {
    throw new DicomParseError('Waveform 物件缺少 WaveformSequence', 'CORRUPT_WAVEFORM')
  }
  const group = groups[0]!
  const definitions = sequenceItems(group, 'x003a0200')
  const multiplexGroups = groups.length
  const samplingFrequency = elementNumber(group, 'x003a001a', 0)
  const sampleCount = elementNumber(group, 'x003a0010', 0)
  const bitsAllocated = elementNumber(group, 'x54001004', 16)
  const sampleInterpretation = elementText(group, 'x54001006') || 'SS'
  const firstChannelBitsStored = definitions.length
    ? elementNumber(definitions[0]!, 'x003a021a', bitsAllocated)
    : bitsAllocated
  const bitsStored =
    definitions.length > 0 ? firstChannelBitsStored : elementNumber(group, 'x5400100a', bitsAllocated)
  const channels: DicomWaveformChannel[] = definitions.map((item, index) => {
    const label = elementText(item, 'x003a0203')
    const sourceSequence = sequenceItems(item, 'x003a0208')
    const codedSource = codedItemText(sourceSequence[0], item)
    const unitSequence = sequenceItems(item, 'x003a0211')
    const unit = unitSequence[0] ? elementText(unitSequence[0], 'x00080100') : ''
    return {
      index,
      label,
      ...(codedSource ? { codedSource } : {}),
      unit,
      sensitivity: elementNumber(item, 'x003a0210', 0),
      correctionFactor: elementNumber(item, 'x003a0212', 1),
      baseline: elementNumber(item, 'x003a0213', 0),
      bitsStored: elementNumber(item, 'x003a021a', bitsStored)
    }
  })
  return {
    multiplexGroups,
    channels,
    samplingFrequency,
    sampleCount,
    durationSec: samplingFrequency > 0 ? sampleCount / samplingFrequency : 0,
    bitsAllocated,
    bitsStored,
    sampleInterpretation,
    annotations: parseAnnotations(dataSet, samplingFrequency)
  }
}

export function parseWaveformInstance(buffer: Buffer): DicomWaveformSummary {
  if (!Buffer.isBuffer(buffer) || buffer.length < 132) {
    throw new DicomParseError('檔案太小，不是有效的 Waveform DICOM', 'CORRUPT_WAVEFORM')
  }
  const byteArray = new Uint8Array(buffer)
  let dataSet: dicomParser.DataSet
  try {
    dataSet = dicomParser.parseDicom(byteArray)
  } catch (err) {
    throw new DicomParseError(`Waveform DICOM 解析失敗：${(err as Error).message}`, 'CORRUPT_WAVEFORM')
  }
  const transferSyntax = elementText(dataSet, 'x00020010')
  if (transferSyntax && !SUPPORTED_WAVEFORM_TRANSFER_SYNTAXES.includes(transferSyntax)) {
    throw new DicomParseError(
      `不支援的 Waveform transfer syntax：${transferSyntax}（僅支援 Explicit/Implicit VR Little Endian）`,
      'UNSUPPORTED_TRANSFER_SYNTAX'
    )
  }
  return parseWaveformSummaryFromDataSet(dataSet)
}

export interface DecodedWaveform {
  summary: DicomWaveformSummary
  samplingFrequency: number
  sampleCount: number
  channels: DicomWaveformChannel[]
  /** Per-channel digital sample arrays in sample order. */
  samples: number[][]
}

function sampleDtype(bitsAllocated: number, sampleInterpretation: string): {
  bytes: number
  read(view: DataView, offset: number): number
} {
  const signed = sampleInterpretation === 'SS'
  if (bitsAllocated === 8) {
    return {
      bytes: 1,
      read: (view, offset) => (signed ? view.getInt8(offset) : view.getUint8(offset))
    }
  }
  if (bitsAllocated === 16) {
    return {
      bytes: 2,
      read: (view, offset) =>
        signed ? view.getInt16(offset, true) : view.getUint16(offset, true)
    }
  }
  if (bitsAllocated === 32) {
    return {
      bytes: 4,
      read: (view, offset) =>
        signed ? view.getInt32(offset, true) : view.getUint32(offset, true)
    }
  }
  throw new WaveformDecodeError(`不支援的 WaveformBitsAllocated：${bitsAllocated}`, 'CORRUPT_WAVEFORM')
}

export function decodeWaveformData(buffer: Buffer, identifier = ''): DecodedWaveform {
  if (!Buffer.isBuffer(buffer) || buffer.length < 132) {
    throw new WaveformDecodeError('檔案太小，不是有效的 Waveform DICOM', 'CORRUPT_WAVEFORM')
  }
  const bytes = new Uint8Array(buffer)
  let dataSet: dicomParser.DataSet
  try {
    dataSet = dicomParser.parseDicom(bytes)
  } catch (err) {
    throw new WaveformDecodeError(`Waveform DICOM 解析失敗：${(err as Error).message}`, 'CORRUPT_WAVEFORM')
  }
  const transferSyntax = elementText(dataSet, 'x00020010')
  if (transferSyntax && !SUPPORTED_WAVEFORM_TRANSFER_SYNTAXES.includes(transferSyntax)) {
    throw new WaveformDecodeError(
      `不支援的 Waveform transfer syntax：${transferSyntax}`,
      'UNSUPPORTED_TRANSFER_SYNTAX'
    )
  }
  let summary: DicomWaveformSummary
  try {
    summary = parseWaveformSummaryFromDataSet(dataSet)
  } catch (err) {
    throw new WaveformDecodeError(
      err instanceof Error ? err.message : 'Waveform metadata 解析失敗',
      (err as { code?: string }).code ?? 'CORRUPT_WAVEFORM'
    )
  }
  const group = sequenceItems(dataSet, 'x54000100')[0]!
  const channelCount = summary.channels.length
  if (channelCount === 0) {
    throw new WaveformDecodeError('Waveform 沒有 channel 定義', 'CORRUPT_WAVEFORM')
  }
  if (summary.samplingFrequency <= 0 || summary.sampleCount <= 0) {
    throw new WaveformDecodeError('Waveform sampling frequency 或 sample count 無效', 'CORRUPT_WAVEFORM')
  }
  if (!['SS', 'US'].includes(summary.sampleInterpretation)) {
    throw new WaveformDecodeError(
      `不支援的 WaveformSampleInterpretation：${summary.sampleInterpretation}`,
      'CORRUPT_WAVEFORM'
    )
  }
  if (summary.bitsStored <= 0 || summary.bitsStored > summary.bitsAllocated) {
    throw new WaveformDecodeError('WaveformBitsStored 無效', 'CORRUPT_WAVEFORM')
  }
  const dataElement = group.elements['x54001010']
  if (!dataElement) {
    throw new WaveformDecodeError('Waveform 物件缺少 WaveformData', 'CORRUPT_WAVEFORM')
  }
  const decoder = sampleDtype(summary.bitsAllocated, summary.sampleInterpretation)
  const expectedBytes = summary.sampleCount * channelCount * decoder.bytes
  if (dataElement.length < expectedBytes) {
    throw new WaveformDecodeError(
      `WaveformData 長度不足：預期 ${expectedBytes} bytes，實際 ${dataElement.length} bytes`,
      'CORRUPT_WAVEFORM'
    )
  }
  const start = dataElement.dataOffset
  if (start < 0 || start + expectedBytes > bytes.byteLength) {
    throw new WaveformDecodeError('WaveformData 超出檔案範圍', 'CORRUPT_WAVEFORM')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const samples: number[][] = Array.from({ length: channelCount }, () => [])
  // Sample-major interleaved layout: sample 0 channels 0..N-1, then sample 1...
  let offset = start
  const mask = summary.bitsStored < summary.bitsAllocated ? (1 << summary.bitsStored) - 1 : null
  const signBit = summary.bitsStored < summary.bitsAllocated ? 1 << (summary.bitsStored - 1) : null
  for (let sampleIndex = 0; sampleIndex < summary.sampleCount; sampleIndex++) {
    for (let channelIndex = 0; channelIndex < channelCount; channelIndex++) {
      let value = decoder.read(view, offset)
      offset += decoder.bytes
      if (mask !== null && signBit !== null && summary.bitsStored < 31) {
        value &= mask
        if (summary.sampleInterpretation === 'SS' && (value & signBit) !== 0) {
          value -= 1 << summary.bitsStored
        }
      }
      samples[channelIndex]!.push(value)
    }
  }
  void identifier
  return {
    summary,
    samplingFrequency: summary.samplingFrequency,
    sampleCount: summary.sampleCount,
    channels: summary.channels,
    samples
  }
}

export function queryWaveformEnvelopeFromDecoded(
  decoded: DecodedWaveform,
  request: {
    instanceId?: string
    channels?: number[]
    t0: number
    t1: number
    widthPx: number
  }
): DicomWaveformEnvelopeResult {
  const { t0, t1, widthPx } = request
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t0 < 0 || t1 <= t0) {
    throw new WaveformDecodeError('時間範圍無效：需滿足 0 <= t0 < t1', 'INVALID_RANGE')
  }
  if (!Number.isInteger(widthPx) || widthPx < 1 || widthPx > 8192) {
    throw new WaveformDecodeError('widthPx 必須是 1–8192 的整數', 'INVALID_RANGE')
  }
  const duration = decoded.summary.durationSec
  if (t0 >= duration) {
    throw new WaveformDecodeError('查詢時間範圍超出錄製長度', 'INVALID_RANGE')
  }
  const clampedT1 = Math.min(t1, duration)
  const sfreq = decoded.samplingFrequency
  const selected =
    request.channels && request.channels.length > 0
      ? request.channels
      : decoded.channels.map((channel) => channel.index)
  for (const index of selected) {
    if (!Number.isInteger(index) || index < 0 || index >= decoded.channels.length) {
      throw new WaveformDecodeError(`channel index 超出範圍：${index}`, 'INVALID_CHANNEL')
    }
  }
  const channels: DicomWaveformChannelEnvelope[] = selected.map((channelIndex) => {
    const channel = decoded.channels[channelIndex]!
    const values = decoded.samples[channelIndex]!
    const points: DicomWaveformEnvelopePoint[] = []
    for (let x = 0; x < widthPx; x++) {
      const startTime = t0 + ((clampedT1 - t0) * x) / widthPx
      const endTime = t0 + ((clampedT1 - t0) * (x + 1)) / widthPx
      let startSample = Math.floor(startTime * sfreq)
      const endSample = Math.max(startSample + 1, Math.floor(endTime * sfreq + 1e-9))
      if (startSample >= decoded.sampleCount) break
      startSample = Math.max(0, startSample)
      const clampedEnd = Math.min(decoded.sampleCount, endSample)
      if (clampedEnd <= startSample) continue
      let min = Number.POSITIVE_INFINITY
      let max = Number.NEGATIVE_INFINITY
      for (let i = startSample; i < clampedEnd; i++) {
        const digital = values[i] ?? 0
        const physical = digital * channel.sensitivity * channel.correctionFactor + channel.baseline
        if (physical < min) min = physical
        if (physical > max) max = physical
      }
      if (Number.isFinite(min) && Number.isFinite(max)) {
        points.push({ x, min, max })
      }
    }
    return {
      channelIndex,
      label: channel.label,
      unit: channel.unit,
      points
    }
  })
  return {
    instanceId: request.instanceId ?? '',
    t0,
    t1: clampedT1,
    widthPx,
    samplingFrequency: sfreq,
    durationSec: duration,
    channels
  }
}

export function queryWaveformEnvelopeFromBuffer(
  buffer: Buffer,
  request: {
    instanceId?: string
    channels?: number[]
    t0: number
    t1: number
    widthPx: number
  }
): DicomWaveformEnvelopeResult {
  const decoded = decodeWaveformData(buffer, request.instanceId ?? '')
  return queryWaveformEnvelopeFromDecoded(decoded, request)
}

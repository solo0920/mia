import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DicomService } from '../../src/main/dicom/service'
import { parseDicomInstance } from '../../src/main/dicom/parse'
import * as waveformModule from '../../src/main/dicom/waveform'
import {
  ROUTINE_SCALP_EEG_WAVEFORM_SOP_CLASS,
  decodeWaveformData,
  isWaveformSopClass,
  parseWaveformInstance,
  queryWaveformEnvelopeFromBuffer
} from '../../src/main/dicom/waveform'
import { WaveformDecodeError } from '../../src/main/dicom/errors'

const FIXTURES = join(__dirname, '..', 'fixtures', 'dicom')
const EXPLICIT = join(FIXTURES, 'eeg_waveform_explicit.dcm')
const IMPLICIT = join(FIXTURES, 'eeg_waveform_implicit.dcm')

const D1 = [0, 1, -1, 2, -2, 3, -3, 100, -100, 50, -50, 10, -10, 7, -7, 4]
const D2 = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
const D3 = Array.from({ length: 16 }, (_, i) => i * 100 - 800)

describe('DICOM waveform parsing', () => {
  it('identifies Routine Scalp EEG Waveform SOP Class and keeps extensibility', () => {
    expect(isWaveformSopClass(ROUTINE_SCALP_EEG_WAVEFORM_SOP_CLASS)).toBe(true)
    expect(isWaveformSopClass('1.2.840.10008.5.1.4.1.1.9.7.4')).toBe(true)
    expect(isWaveformSopClass('1.2.840.10008.5.1.4.1.1.2')).toBe(false)
  })

  it('parses waveform metadata, channels, annotations and time range (explicit + implicit)', () => {
    for (const path of [EXPLICIT, IMPLICIT]) {
      const buffer = readFileSync(path)
      const summary = parseWaveformInstance(buffer)
      expect(summary.multiplexGroups).toBe(1)
      expect(summary.samplingFrequency).toBe(16)
      expect(summary.sampleCount).toBe(16)
      expect(summary.durationSec).toBe(1)
      expect(summary.bitsAllocated).toBe(16)
      expect(summary.bitsStored).toBe(16)
      expect(summary.sampleInterpretation).toBe('SS')
      expect(summary.channels.map((channel) => channel.label)).toEqual(['Fc5', 'Cz', 'Aux1'])
      expect(summary.channels[0]).toMatchObject({
        index: 0,
        label: 'Fc5',
        unit: 'uV',
        correctionFactor: 1,
        bitsStored: 16,
        codedSource: { codeValue: '7:1105', codingScheme: 'MDC', codeMeaning: 'FC5' }
      })
      expect(summary.channels[0]!.sensitivity).toBeCloseTo(0.00305180437934, 12)
      expect(summary.channels[0]!.baseline).toBeCloseTo(0.00152590218967, 12)
      expect(summary.channels[2]!.codedSource?.codingScheme).toBe('99MIA')
      expect(summary.annotations).toEqual([
        {
          onsetSec: 0,
          durationSec: 0.5,
          text: 'T0',
          channelIndexes: [0]
        },
        {
          onsetSec: 0.5,
          durationSec: 0.25,
          text: 'T1',
          channelIndexes: [0]
        }
      ])
    }
  })

  it('decodes digital samples in channel/sample order for explicit and implicit VR', () => {
    for (const path of [EXPLICIT, IMPLICIT]) {
      const decoded = decodeWaveformData(readFileSync(path))
      expect(decoded.channels.map((channel) => channel.label)).toEqual(['Fc5', 'Cz', 'Aux1'])
      expect(decoded.samples).toHaveLength(3)
      expect(decoded.samples[0]).toEqual(D1)
      expect(decoded.samples[1]).toEqual(D2)
      expect(decoded.samples[2]).toEqual(D3)
      expect(decoded.sampleCount).toBe(16)
      expect(decoded.samplingFrequency).toBe(16)
    }
  })

  it('queries time range min/max envelope per pixel with selected channels', () => {
    const buffer = readFileSync(EXPLICIT)
    const result = queryWaveformEnvelopeFromBuffer(buffer, {
      instanceId: 'wf-1',
      channels: [0],
      t0: 0,
      t1: 1,
      widthPx: 4
    })
    expect(result.instanceId).toBe('wf-1')
    expect(result.t0).toBe(0)
    expect(result.t1).toBe(1)
    expect(result.widthPx).toBe(4)
    expect(result.samplingFrequency).toBe(16)
    expect(result.durationSec).toBe(1)
    expect(result.channels).toHaveLength(1)
    const channel = result.channels[0]!
    expect(channel.channelIndex).toBe(0)
    expect(channel.label).toBe('Fc5')
    expect(channel.unit).toBe('uV')
    expect(channel.points.length).toBeLessThanOrEqual(4)
    for (const point of channel.points) {
      expect(point.min).toBeLessThanOrEqual(point.max)
      expect(point.x).toBeGreaterThanOrEqual(0)
      expect(point.x).toBeLessThan(4)
    }
    // First pixel covers samples 0..3 (-? includes -1..2), second covers 4..7 (includes -3 and 100).
    expect(channel.points[0]!.min).toBeLessThan(channel.points[0]!.max)
    expect(channel.points[1]!.max).toBeGreaterThan(channel.points[0]!.max)
    // Default selects all channels but still returns at most one min/max point per pixel per channel.
    const all = queryWaveformEnvelopeFromBuffer(buffer, { instanceId: 'wf-1', t0: 0, t1: 0.5, widthPx: 1200 })
    expect(all.channels).toHaveLength(3)
    for (const item of all.channels) {
      expect(item.points.length).toBeLessThanOrEqual(1200)
      for (const point of item.points) expect(point.min).toBeLessThanOrEqual(point.max)
    }
  })

  it('rejects corrupt/truncated waveform data and invalid time ranges with structured errors', () => {
    const original = readFileSync(EXPLICIT)
    const truncated = original.subarray(0, original.length - 20)
    expect(() => decodeWaveformData(truncated)).toThrow(WaveformDecodeError)
    try {
      decodeWaveformData(truncated)
    } catch (err) {
      expect((err as WaveformDecodeError).code).toBe('CORRUPT_WAVEFORM')
    }

    const buffer = readFileSync(EXPLICIT)
    expect(() =>
      queryWaveformEnvelopeFromBuffer(buffer, { t0: 0.5, t1: 0.5, widthPx: 10 })
    ).toThrow(WaveformDecodeError)
    expect(() =>
      queryWaveformEnvelopeFromBuffer(buffer, { t0: 0, t1: 1, widthPx: 0 })
    ).toThrow(WaveformDecodeError)
    expect(() =>
      queryWaveformEnvelopeFromBuffer(buffer, { channels: [99], t0: 0, t1: 1, widthPx: 10 })
    ).toThrow(WaveformDecodeError)
  })

  it('integrates with main-process DICOM parsing and service API while keeping image parsing intact', async () => {
    const waveformBuffer = readFileSync(EXPLICIT)
    const meta = parseDicomInstance(waveformBuffer, { instanceId: 'wf-1', source: 'local' })
    expect(meta.hasWaveformData).toBe(true)
    expect(meta.hasPixelData).toBe(false)
    expect(meta.sopClassUid).toBe(ROUTINE_SCALP_EEG_WAVEFORM_SOP_CLASS)
    expect(meta.modality).toBe('EEG')
    expect(meta.waveform?.channels).toHaveLength(3)
    expect(meta.waveform?.annotations).toHaveLength(2)

    const ct = parseDicomInstance(readFileSync(join(FIXTURES, 'ct_gray_1.dcm')), {
      instanceId: 'ct-1',
      source: 'local'
    })
    expect(ct.hasPixelData).toBe(true)
    expect(ct.hasWaveformData).toBe(false)
    expect(ct.waveform).toBeUndefined()

    const service = new DicomService()
    const imported = service.importBuffer(waveformBuffer, { instanceId: 'wf-1' })
    expect(imported.hasWaveformData).toBe(true)
    expect(imported.contentSha256).toHaveLength(64)
    expect(service.getWaveformSummary('wf-1').channels).toHaveLength(3)
    const envelope = service.queryWaveformEnvelope({
      instanceId: 'wf-1',
      channels: [1],
      t0: 0,
      t1: 1,
      widthPx: 16
    })
    expect(envelope.channels[0]?.label).toBe('Cz')
    expect(envelope.channels[0]?.points).toHaveLength(16)
    await expect(service.render({ instanceId: 'wf-1' })).rejects.toMatchObject({
      code: 'WAVEFORM_METADATA_ONLY'
    })
  })

  it('caches decoded waveform data across envelope queries and clears it on re-import', () => {
    const buffer = readFileSync(EXPLICIT)
    const spy = vi.spyOn(waveformModule, 'decodeWaveformData')
    try {
      const service = new DicomService()
      service.importBuffer(buffer, { instanceId: 'wf-cache' })

      const first = service.queryWaveformEnvelope({
        instanceId: 'wf-cache',
        channels: [0],
        t0: 0,
        t1: 1,
        widthPx: 16
      })
      const second = service.queryWaveformEnvelope({
        instanceId: 'wf-cache',
        channels: [1],
        t0: 0,
        t1: 0.5,
        widthPx: 8
      })
      expect(spy).toHaveBeenCalledTimes(1)
      expect(first.channels[0]?.label).toBe('Fc5')
      expect(second.channels[0]?.label).toBe('Cz')
      expect(second.channels[0]?.points.length).toBeLessThanOrEqual(8)

      // Re-importing the same instance id must drop the old decoded samples.
      service.importBuffer(buffer, { instanceId: 'wf-cache' })
      service.queryWaveformEnvelope({
        instanceId: 'wf-cache',
        channels: [0],
        t0: 0,
        t1: 1,
        widthPx: 16
      })
      expect(spy).toHaveBeenCalledTimes(2)
    } finally {
      spy.mockRestore()
    }
  })

  it('bounds the decoded waveform cache with LRU eviction', () => {
    const buffer = readFileSync(EXPLICIT)
    const spy = vi.spyOn(waveformModule, 'decodeWaveformData')
    try {
      const service = new DicomService()
      for (let index = 1; index <= 5; index++) {
        service.importBuffer(buffer, { instanceId: `wf-lru-${index}` })
      }
      const query = (id: string) =>
        service.queryWaveformEnvelope({
          instanceId: id,
          channels: [0],
          t0: 0,
          t1: 1,
          widthPx: 4
        })

      for (let index = 1; index <= 4; index++) query(`wf-lru-${index}`)
      expect(spy).toHaveBeenCalledTimes(4)

      // Refresh wf-lru-1 so wf-lru-2 becomes the oldest entry.
      query('wf-lru-1')
      expect(spy).toHaveBeenCalledTimes(4)

      // Fifth instance evicts wf-lru-2 only.
      query('wf-lru-5')
      expect(spy).toHaveBeenCalledTimes(5)
      query('wf-lru-5')
      expect(spy).toHaveBeenCalledTimes(5)

      query('wf-lru-2')
      expect(spy).toHaveBeenCalledTimes(6)
      query('wf-lru-1')
      expect(spy).toHaveBeenCalledTimes(6)
    } finally {
      spy.mockRestore()
    }
  })
})

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LineageService } from '../../src/main/lineage/service'
import { LibraryService } from '../../src/main/library/service'

let workspace: string
let dataRoot: string
let sourceContent: Buffer
let sourceHash: string

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

beforeEach(() => {
  workspace = mkdtempSync(path.join(os.tmpdir(), 'mia-lineage-'))
  dataRoot = path.join(workspace, 'var', 'mia-data')
  mkdirSync(dataRoot, { recursive: true })
  sourceContent = Buffer.from('raw-edf-bytes')
  sourceHash = sha256(sourceContent)

  writeJson(path.join(workspace, 'datasets', 'manifests', 'eeg-source', '1.0.0.json'), {
    schema_version: 1,
    dataset_id: 'eeg-source',
    version: '1.0.0',
    title: 'EEG Source',
    modality: 'eeg',
    tier: 'T1',
    source: { name: 'Demo', url: 'https://example.test/eeg-source/' },
    license: {
      id: 'CC0-1.0',
      url: 'https://creativecommons.org/publicdomain/zero/1.0/',
      snapshot_path: 'datasets/license-snapshots/eeg-source.txt',
      snapshot_sha256: '0'.repeat(64),
      captured_at: '2026-12-20T00:00:00Z'
    },
    license_verified: true,
    entries: [
      {
        path: 'S001/S001R04.edf',
        size_bytes: sourceContent.length,
        source_sha256: sourceHash,
        license_id: 'CC0-1.0'
      }
    ]
  })
  const rawFile = path.join(dataRoot, 'raw', 'eeg-source', '1.0.0', 'S001', 'S001R04.edf')
  mkdirSync(path.dirname(rawFile), { recursive: true })
  writeFileSync(rawFile, sourceContent)

  writeJson(path.join(workspace, 'datasets', 'manifests', 'eeg-derived', '1.0.0.json'), {
    schema_version: 1,
    dataset_id: 'eeg-derived',
    version: '1.0.0',
    title: 'EEG Derived',
    modality: 'dicom',
    tier: 'T1',
    source: { name: 'Demo', url: 'https://example.test/eeg-derived/' },
    license: {
      id: 'CC0-1.0',
      url: 'https://creativecommons.org/publicdomain/zero/1.0/',
      snapshot_path: 'datasets/license-snapshots/eeg-derived.txt',
      snapshot_sha256: '0'.repeat(64),
      captured_at: '2026-12-20T00:00:00Z'
    },
    license_verified: true,
    derivation: {
      source: {
        dataset_id: 'eeg-source',
        version: '1.0.0',
        path: 'S001/S001R04.edf',
        sha256: sourceHash,
        license_id: 'CC0-1.0'
      },
      converter: {
        name: 'demo-converter',
        version: '1.2.3',
        options: { filter: false, channels: 64 }
      },
      outputs: [
        { path: 'dicom/waveform.wav.dcm', sha256: 'a'.repeat(64) },
        { path: 'dicom/preview.dcm', sha256: 'b'.repeat(64) }
      ]
    },
    entries: [
      { path: 'dicom/waveform.wav.dcm', size_bytes: 10, source_sha256: null, license_id: 'CC0-1.0' },
      { path: 'dicom/preview.dcm', size_bytes: 20, source_sha256: null, license_id: 'CC0-1.0' }
    ]
  })
})

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true })
})

describe('LineageService and library integration', () => {
  it('syncs manifest derivation lineage in both directions with converter metadata', () => {
    const service = new LineageService(workspace, dataRoot)
    const upstream = service.query('eeg-derived', '1.0.0').upstream
    expect(upstream).toHaveLength(2)
    expect(upstream[0]).toMatchObject({
      origin: 'manifest-derivation',
      source: {
        datasetId: 'eeg-source',
        version: '1.0.0',
        path: 'S001/S001R04.edf',
        sha256: sourceHash
      },
      converter: {
        name: 'demo-converter',
        version: '1.2.3',
        options: { filter: false, channels: 64 }
      },
      target: {
        datasetId: 'eeg-derived',
        version: '1.0.0',
        kind: 'dataset-output',
        derivativeId: null
      }
    })
    const downstream = service.query('eeg-source', '1.0.0').downstream
    expect(downstream).toHaveLength(2)
    expect(downstream.map((edge) => edge.target.path)).toEqual([
      'dicom/preview.dcm',
      'dicom/waveform.wav.dcm'
    ])
    expect(service.query('unknown', '1.0.0')).toEqual({ upstream: [], downstream: [] })
  })

  it('registers immutable derivative artifacts with hashes and lineage edges', () => {
    const service = new LineageService(workspace, dataRoot)
    const record = service.registerDerivative({
      derivativeId: 'DER-0001',
      source: {
        datasetId: 'eeg-source',
        version: '1.0.0',
        path: 'S001/S001R04.edf'
      },
      converter: {
        name: 'bandpass-filter',
        version: '0.1.0',
        options: { lowHz: 1, highHz: 40 }
      },
      outputs: [
        { path: 'filtered.json', role: 'annotation', text: '{"ok":true}' },
        { path: 'nested/summary.txt', text: 'summary' }
      ]
    })
    expect(record.derivativeId).toBe('DER-0001')
    expect(record.source.sha256).toBe(sourceHash)
    expect(record.source.licenseId).toBe('CC0-1.0')
    expect(record.outputs.map((output) => output.path)).toEqual([
      'filtered.json',
      'nested/summary.txt'
    ])
    expect(record.outputs[0]?.sha256).toBe(sha256(Buffer.from('{"ok":true}')))
    expect(existsSync(record.manifestPath)).toBe(true)
    expect(
      existsSync(path.join(dataRoot, 'derivatives', 'DER-0001', 'filtered.json'))
    ).toBe(true)
    const manifest = JSON.parse(readFileSync(record.manifestPath, 'utf8')) as {
      derivative_id: string
      converter: { name: string; options: { lowHz: number } }
    }
    expect(manifest.derivative_id).toBe('DER-0001')
    expect(manifest.converter.options.lowHz).toBe(1)

    const downstream = service.query('eeg-source', '1.0.0').downstream
    const artifactEdges = downstream.filter((edge) => edge.origin === 'registered-derivative')
    expect(artifactEdges).toHaveLength(2)
    expect(artifactEdges[0]?.target).toMatchObject({
      derivativeId: 'DER-0001',
      kind: 'derivative-artifact',
      path: 'filtered.json'
    })
    expect(() =>
      service.registerDerivative({
        derivativeId: 'DER-0001',
        source: { datasetId: 'eeg-source', version: '1.0.0', path: 'S001/S001R04.edf' },
        converter: { name: 'x', version: '1' },
        outputs: [{ path: 'a.txt', text: 'a' }]
      })
    ).toThrow(/已存在/)
    expect(() =>
      service.registerDerivative({
        derivativeId: '../evil',
        source: { datasetId: 'eeg-source', version: '1.0.0', path: 'S001/S001R04.edf' },
        converter: { name: 'x', version: '1' },
        outputs: [{ path: 'a.txt', text: 'a' }]
      })
    ).toThrow(/derivativeId/)
    expect(() =>
      service.registerDerivative({
        derivativeId: 'DER-0002',
        source: { datasetId: 'eeg-source', version: '1.0.0', path: '../escape' },
        converter: { name: 'x', version: '1' },
        outputs: [{ path: 'a.txt', text: 'a' }]
      })
    ).toThrow(/來源/)
    expect(() =>
      service.registerDerivative({
        derivativeId: 'DER-0003',
        source: { datasetId: 'eeg-source', version: '1.0.0', path: 'S001/S001R04.edf' },
        converter: { name: 'x', version: '1' },
        outputs: [{ path: '../escape.txt', text: 'a' }]
      })
    ).toThrow(/路徑/)
  })

  it('attaches lineage edges to the Library catalog source folders', () => {
    const lineage = new LineageService(workspace, dataRoot)
    lineage.registerDerivative({
      derivativeId: 'DER-0009',
      source: { datasetId: 'eeg-source', version: '1.0.0', path: 'S001/S001R04.edf' },
      converter: { name: 'filter', version: '1' },
      outputs: [{ path: 'filtered.json', text: '{}' }]
    })
    const library = new LibraryService(workspace, dataRoot)
    const catalog = library.catalog()
    const source = catalog.sources.find((item) => item.id === 'eeg-source@1.0.0')
    expect(source).toBeTruthy()
    expect(source?.lineage.upstream).toEqual([])
    expect(source?.lineage.downstream.some((edge) => edge.target.datasetId === 'eeg-derived' && edge.target.version === '1.0.0')).toBe(true)
    const downstreamDatasets = source?.lineage.downstream.map((edge) => edge.target.datasetId)
    expect(downstreamDatasets).toEqual(expect.arrayContaining(['eeg-derived', 'derivative:DER-0009']))
  })
})

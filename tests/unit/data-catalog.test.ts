import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DataSourceCatalogService } from '../../src/main/catalog/service'
import { SourceRegistryService } from '../../src/main/sources/service'

let workspace: string
let dataRoot: string

function writeManifest(
  datasetId: string,
  version: string,
  title: string,
  sourceUrl: string,
  entries: Array<{ path: string; content: Buffer }>,
  extra: Record<string, unknown> = {}
): void {
  const file = path.join(workspace, 'datasets', 'manifests', datasetId, `${version}.json`)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(
    file,
    JSON.stringify(
      {
        schema_version: 1,
        dataset_id: datasetId,
        version,
        title,
        modality: 'eeg',
        tier: 'T1',
        source: { name: 'Demo', url: sourceUrl, doi: '10.0/demo' },
        license: {
          id: 'CC0-1.0',
          url: 'https://creativecommons.org/publicdomain/zero/1.0/',
          snapshot_path: 'datasets/license-snapshots/demo.txt',
          snapshot_sha256: '0'.repeat(64),
          captured_at: '2026-12-20T00:00:00Z'
        },
        license_verified: true,
        attribution: 'Demo attribution',
        citation: 'Demo citation',
        entries: entries.map((entry) => ({
          path: entry.path,
          size_bytes: entry.content.length,
          source_sha256: null,
          license_id: 'CC0-1.0'
        })),
        ...extra
      },
      null,
      2
    ),
    'utf8'
  )
}

function writeRaw(datasetId: string, version: string, relativePath: string, content: Buffer): void {
  const file = path.join(dataRoot, 'raw', datasetId, version, ...relativePath.split('/'))
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

beforeEach(() => {
  workspace = mkdtempSync(path.join(os.tmpdir(), 'mia-catalog-'))
  dataRoot = path.join(workspace, 'var', 'mia-data')
  mkdirSync(dataRoot, { recursive: true })
})

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true })
})

describe('DataSourceCatalogService', () => {
  it('builds external download catalog with run matrix metadata, local status, and filters unsupported sources', () => {
    writeManifest(
      'eegmmidb',
      '1.0.0',
      'EEGMMIDB 1.0.0',
      'https://physionet.org/files/eegmmidb/1.0.0/',
      [
        { path: 'S001/S001R04.edf', content: Buffer.from('r04') },
        { path: 'S001/S001R08.edf', content: Buffer.from('r08') },
        { path: 'S002/S002R04.edf', content: Buffer.from('r24') }
      ]
    )
    writeRaw('eegmmidb', '1.0.0', 'S001/S001R04.edf', Buffer.from('r04'))

    writeManifest(
      'ds003805',
      '1.0.0',
      'OpenNeuro ds003805',
      'https://s3.amazonaws.com/openneuro.org/ds003805/',
      [
        { path: 'sub-1/eeg/sub-1_task-rest_eeg.set', content: Buffer.from('set') },
        { path: 'sub-1/eeg/sub-1_task-rest_channels.tsv', content: Buffer.from('ch\n') }
      ]
    )
    writeManifest('derived-demo', '1.0.0', 'Derived', 'https://physionet.org/x/', [
      { path: 'dicom/a.dcm', content: Buffer.from('dcm') }
    ], { derivation: { source: { path: 'x' } } })
    writeManifest('synthetic-demo', '1.0.0', 'Synthetic', 'synthetic://demo', [
      { path: 'eeg/a.edf', content: Buffer.from('x') }
    ], { generator: { kind: 't0-synthetic', seed: 'x' } })

    const registry = new SourceRegistryService(workspace, dataRoot)
    registry.overview()
    const catalog = new DataSourceCatalogService(workspace, dataRoot, registry).listCatalog()
    expect(catalog.datasets.map((dataset) => dataset.datasetId)).toEqual(['eegmmidb', 'ds003805'])

    const eeg = catalog.datasets.find((dataset) => dataset.datasetId === 'eegmmidb')
    expect(eeg).toMatchObject({
      sourceKey: 'physionet/physionet-public',
      totalFiles: 3,
      recordCount: 2,
      localFiles: 1,
      localStatus: 'partial',
      downloadable: true
    })
    expect(eeg?.runColumns).toEqual(['R04', 'R08'])
    expect(eeg?.records.map((record) => record.label)).toEqual(['S001', 'S002'])
    const entry = eeg?.records[0]?.entries.find((item) => item.path === 'S001/S001R04.edf')
    expect(entry).toMatchObject({
      runLabel: 'R04',
      format: 'EDF',
      localPresent: true,
      localSizeMatches: true
    })

    const openneuro = catalog.datasets.find((dataset) => dataset.datasetId === 'ds003805')
    expect(openneuro).toMatchObject({
      sourceKey: 'openneuro/openneuro-public',
      localStatus: 'not_downloaded',
      downloadable: true,
      runColumns: []
    })
    expect(openneuro?.records[0]?.label).toBe('sub-1')
  })

  it('marks local size mismatch as not downloaded and handles missing manifests root', () => {
    const registry = new SourceRegistryService(workspace, dataRoot)
    registry.overview()
    const emptyService = new DataSourceCatalogService(workspace, dataRoot, registry)
    expect(emptyService.listCatalog()).toMatchObject({ datasets: [], warnings: ['找不到 datasets/manifests'] })

    writeManifest('eegmmidb', '1.0.0', 'EEG', 'https://physionet.org/files/eegmmidb/1.0.0/', [
      { path: 'S001/S001R04.edf', content: Buffer.from('expected-content') }
    ])
    writeRaw('eegmmidb', '1.0.0', 'S001/S001R04.edf', Buffer.from('short'))
    const catalog = emptyService.listCatalog()
    const dataset = catalog.datasets[0]
    expect(dataset?.localStatus).toBe('not_downloaded')
    expect(dataset?.records[0]?.entries[0]).toMatchObject({
      localPresent: true,
      localSizeMatches: false
    })
  })
})

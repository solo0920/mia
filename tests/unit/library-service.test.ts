import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LibraryService } from '../../src/main/library/service'

let workspace: string
let dataRoot: string

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

function writeRaw(datasetId: string, version: string, relativePath: string, content: Buffer): string {
  const abs = path.join(dataRoot, 'raw', datasetId, version, ...relativePath.split('/'))
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, content)
  return abs
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function writeLegacyDataset(options: {
  datasetId: string
  version: string
  title: string
  modality: string
  entries: Array<{ path: string; content: Buffer }>
  derived?: boolean
}): void {
  const manifestPath = path.join(
    workspace,
    'datasets',
    'manifests',
    options.datasetId,
    `${options.version}.json`
  )
  const manifest = {
    schema_version: 1,
    dataset_id: options.datasetId,
    version: options.version,
    title: options.title,
    modality: options.modality,
    tier: 'T1',
    source: {
      name: 'Demo Provider',
      url: 'https://example.org/datasets/demo',
      doi: '10.0000/demo'
    },
    license: {
      id: 'CC0-1.0',
      url: 'https://creativecommons.org/publicdomain/zero/1.0/',
      snapshot_path: `datasets/license-snapshots/${options.datasetId}/${options.version}.txt`,
      snapshot_sha256: '0'.repeat(64),
      captured_at: '2026-12-20T00:00:00Z'
    },
    license_verified: true,
    attribution: 'Demo attribution',
    citation: 'Demo citation',
    entries: options.entries.map((entry) => ({
      path: entry.path,
      size_bytes: entry.content.length,
      source_sha256: sha256(entry.content),
      license_id: 'CC0-1.0'
    })),
    ...(options.derived
      ? {
          derivation: {
            source: { dataset_id: 'eegmmidb', version: '1.0.0', path: 'S001/S001R04.edf' }
          }
        }
      : {})
  }
  writeJson(manifestPath, manifest)
  const manifestSha = sha256(Buffer.from(readFileSync(manifestPath)))
  const approvalPath = path.join(
    workspace,
    'datasets',
    'approvals',
    options.datasetId,
    `${options.version}.json`
  )
  writeJson(approvalPath, {
    schema_version: 1,
    manifest_sha256: manifestSha,
    license_snapshot_sha256: '0'.repeat(64),
    approved_for: {
      download: true,
      training: false,
      demo: false,
      redistribution: false,
      remote_transfer: false
    },
    reviewed_at: '2026-12-20T00:00:00Z',
    review_note: 'demo approval'
  })
  const files: Array<Record<string, unknown>> = []
  for (const entry of options.entries) {
    const abs = writeRaw(options.datasetId, options.version, entry.path, entry.content)
    files.push({
      path: entry.path,
      size_bytes: entry.content.length,
      source_sha256: sha256(entry.content),
      source_hash_provided: true,
      actual_sha256: sha256(readFileSync(abs))
    })
  }
  writeJson(path.join(dataRoot, 'lockfiles', options.datasetId, `${options.version}.json`), {
    schema_version: 1,
    dataset_id: options.datasetId,
    version: options.version,
    manifest_sha256: manifestSha,
    approval_sha256: '1'.repeat(64),
    files
  })
}

beforeEach(() => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mia-library-service-'))
  workspace = path.join(dir, 'workspace')
  dataRoot = path.join(workspace, 'var', 'mia-data')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
})

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true })
})

describe('LibraryService legacy v1 migration', () => {
  it('migrates existing local raw datasets into the registry without touching v1 lockfiles', () => {
    writeLegacyDataset({
      datasetId: 'demo-eeg',
      version: '1.0.0',
      title: 'Demo EEG',
      modality: 'eeg',
      entries: [
        { path: 'S001/S001R04.edf', content: Buffer.from('edf-04') },
        { path: 'S001/S001R08.edf', content: Buffer.from('edf-08') },
        { path: 'S002/S002R04.edf', content: Buffer.from('edf-24') }
      ]
    })
    writeLegacyDataset({
      datasetId: 'demo-bids',
      version: '1.0.0',
      title: 'Demo BIDS',
      modality: 'eeg',
      entries: [
        { path: 'sub-1/eeg/sub-1_task-rest_eeg.set', content: Buffer.from('set') },
        { path: 'sub-1/eeg/sub-1_task-rest_channels.tsv', content: Buffer.from('name\ttype\n') },
        { path: 'sub-1/eeg/sub-1_task-rest_eeg.json', content: Buffer.from('{"SamplingFrequency": 256}') }
      ]
    })
    writeLegacyDataset({
      datasetId: 'demo-derived',
      version: '1.0.0',
      title: 'Derived DICOM',
      modality: 'dicom',
      derived: true,
      entries: [
        { path: 'dicom/waveform/eeg_waveform.dcm', content: Buffer.from('dicom') }
      ]
    })
    // Audit activity fixture
    mkdirSync(path.join(dataRoot, 'audit'), { recursive: true })
    writeFileSync(
      path.join(dataRoot, 'audit', 'audit-2026-12.jsonl'),
      JSON.stringify({
        dataset_id: 'demo-eeg',
        version: '1.0.0',
        event: 'download_completed',
        timestamp: '2026-12-20T01:02:03Z'
      }) + '\n',
      'utf8'
    )
    const lockPath = path.join(dataRoot, 'lockfiles', 'demo-eeg', '1.0.0.json')
    const lockBefore = readFileSync(lockPath, 'utf8')
    const service = new LibraryService(workspace, dataRoot)
    const catalog = service.catalog()
    expect(catalog.sources).toHaveLength(3)

    const eeg = catalog.sources.find((source) => source.id === 'demo-eeg@1.0.0')
    expect(eeg).toBeTruthy()
    expect(eeg?.origin).toBe('legacy-v1')
    expect(eeg?.sourceRegistryStatus).toBe('legacy_unregistered')
    expect(eeg?.materialization.status).toBe('available')
    expect(eeg?.materialization.health).toBe('unverified')
    expect(eeg?.records.map((record) => record.label)).toEqual(['S001', 'S002'])
    expect(eeg?.records[0]?.files).toHaveLength(2)
    expect(eeg?.records[0]?.category).toBe('eeg')
    expect(eeg?.records[0]?.files[0]?.format).toBe('EDF')
    expect(eeg?.activity.some((item) => item.kind === 'legacy_migrated')).toBe(true)
    expect(eeg?.activity.some((item) => item.kind === 'download_completed')).toBe(true)
    expect(readFileSync(lockPath, 'utf8')).toBe(lockBefore)

    const bids = catalog.sources.find((source) => source.id === 'demo-bids@1.0.0')
    expect(bids?.records).toHaveLength(1)
    expect(bids?.records[0]?.label).toBe('sub-1')
    expect(bids?.records[0]?.category).toBe('eeg')
    const sidecar = bids?.records[0]?.files.find((file) => file.name.endsWith('channels.tsv'))
    expect(sidecar?.role).toBe('sidecar')
    expect(sidecar?.category).toBe('eeg')

    const derived = catalog.sources.find((source) => source.id === 'demo-derived@1.0.0')
    expect(derived?.derived).toBe(true)
    expect(derived?.records[0]?.derived).toBe(true)

    expect(existsSync(service.registryPath)).toBe(true)
    const db = new DatabaseSync(service.registryPath)
    const counts = db
      .prepare(
        'SELECT (SELECT COUNT(*) FROM materializations) AS m, (SELECT COUNT(*) FROM records) AS r, (SELECT COUNT(*) FROM files) AS f'
      )
      .get() as { m: number; r: number; f: number }
    db.close()
    expect(counts).toEqual({ m: 3, r: 4, f: 7 })
  })

  it('marks missing files as verify_failed and reads bounded text previews safely', () => {
    writeLegacyDataset({
      datasetId: 'demo-table',
      version: '1.0.0',
      title: 'Demo Table',
      modality: 'synthetic',
      entries: [
        { path: 'metadata/info.json', content: Buffer.from('{"hello":"world"}') },
        { path: 'metadata/rows.tsv', content: Buffer.from('a\tb\n1\t2\n') }
      ]
    })
    const service = new LibraryService(workspace, dataRoot)
    const preview = service.readText({
      sourceId: 'demo-table@1.0.0',
      relativePath: 'metadata/info.json'
    })
    expect(preview.name).toBe('info.json')
    expect(preview.content).toContain('"hello"')
    expect(() =>
      service.readText({ sourceId: 'demo-table@1.0.0', relativePath: '../secret' })
    ).toThrow()

    rmSync(path.join(dataRoot, 'raw', 'demo-table', '1.0.0', 'metadata', 'rows.tsv'))
    const refreshed = service.catalog()
    const source = refreshed.sources.find((item) => item.id === 'demo-table@1.0.0')
    expect(source?.materialization.status).toBe('verify_failed')
    expect(source?.materialization.health).toBe('mismatch')
    const missing = source?.records
      .flatMap((record) => record.files)
      .find((file) => file.name === 'rows.tsv')
    expect(missing?.present).toBe(false)
  })
})

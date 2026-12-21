import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LibraryService } from '../../src/main/library/service'
import { QualityService } from '../../src/main/quality/service'
import type { QualityCheck, QualityReport } from '../../src/shared/types'

let workspace: string
let dataRoot: string

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

function makeEdfContent(signals = 1): Buffer {
  const headerBytes = 256 + 256 * signals
  const buf = Buffer.alloc(headerBytes, 0x20)
  buf.write(String(signals).padStart(4, ' '), 252, 4, 'latin1')
  return buf
}

function makeDicomContent(): Buffer {
  const buf = Buffer.alloc(140, 0)
  buf.write('DICM', 128, 4, 'latin1')
  return buf
}

interface FixtureEntry {
  path: string
  content: Buffer
}

interface FixtureOptions {
  datasetId: string
  version?: string
  title?: string
  modality?: string
  entries: FixtureEntry[]
  writeApproval?: boolean
  writeLockfile?: boolean
  lockfileSchema?: 1 | 2
  lockfileCompleteness?: 'complete' | 'partial'
  lockfilePaths?: string[]
  noRawPaths?: string[]
  licenseId?: string
  licenseSnapshotSha256?: string
  licenseVerified?: boolean
  derivation?: Record<string, unknown>
}

function writeFixture(options: FixtureOptions): {
  manifestPath: string
  approvalPath: string
  lockfilePath: string
  rawRoot: string
  snapshotPath: string
} {
  const version = options.version ?? '1.0.0'
  const snapshotContent = `Demo license snapshot ${options.datasetId} ${version}\n`
  const snapshotRel = `datasets/license-snapshots/${options.datasetId}/${version}.txt`
  const snapshotPath = path.join(workspace, ...snapshotRel.split('/'))
  mkdirSync(path.dirname(snapshotPath), { recursive: true })
  writeFileSync(snapshotPath, snapshotContent, 'utf8')
  const snapshotSha = sha256(Buffer.from(snapshotContent, 'utf8'))

  const manifestPath = path.join(
    workspace,
    'datasets',
    'manifests',
    options.datasetId,
    `${version}.json`
  )
  const manifest = {
    schema_version: 1,
    dataset_id: options.datasetId,
    version,
    title: options.title ?? `Quality ${options.datasetId}`,
    modality: options.modality ?? 'eeg',
    tier: 'T1',
    source: { name: 'Demo Provider', url: 'https://example.org/demo', doi: '10.0000/demo' },
    license: {
      id: options.licenseId ?? 'CC0-1.0',
      url: 'https://creativecommons.org/publicdomain/zero/1.0/',
      snapshot_path: snapshotRel,
      snapshot_sha256: options.licenseSnapshotSha256 ?? snapshotSha,
      captured_at: '2026-12-20T00:00:00Z'
    },
    license_verified: options.licenseVerified ?? true,
    attribution: 'Demo attribution',
    citation: 'Demo citation',
    entries: options.entries.map((entry) => ({
      path: entry.path,
      size_bytes: entry.content.length,
      source_sha256: sha256(entry.content),
      license_id: options.licenseId ?? 'CC0-1.0'
    })),
    ...(options.derivation ? { derivation: options.derivation } : {})
  }
  writeJson(manifestPath, manifest)
  const manifestSha = sha256(readFileSync(manifestPath))

  const approvalPath = path.join(
    workspace,
    'datasets',
    'approvals',
    options.datasetId,
    `${version}.json`
  )
  if (options.writeApproval !== false) {
    writeJson(approvalPath, {
      schema_version: 1,
      manifest_sha256: manifestSha,
      license_snapshot_sha256: snapshotSha,
      approved_for: {
        download: true,
        training: true,
        demo: false,
        redistribution: false,
        remote_transfer: false
      },
      reviewed_at: '2026-12-20T00:00:00Z',
      review_note: 'demo approval'
    })
  }
  const approvalSha = existsSync(approvalPath) ? sha256(readFileSync(approvalPath)) : null

  const rawRoot = path.join(dataRoot, 'raw', options.datasetId, version)
  for (const entry of options.entries) {
    if (options.noRawPaths?.includes(entry.path)) continue
    const abs = path.join(rawRoot, ...entry.path.split('/'))
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, entry.content)
  }

  const lockfilePath = path.join(
    dataRoot,
    'lockfiles',
    options.datasetId,
    `${version}.json`
  )
  if (options.writeLockfile !== false) {
    const included = new Set(options.lockfilePaths ?? options.entries.map((entry) => entry.path))
    const schema = options.lockfileSchema ?? 1
    const files = options.entries
      .filter((entry) => included.has(entry.path))
      .map((entry) => ({
        path: entry.path,
        size_bytes: entry.content.length,
        source_sha256: sha256(entry.content),
        actual_sha256: sha256(entry.content)
      }))
    writeJson(lockfilePath, {
      schema_version: schema,
      dataset_id: options.datasetId,
      version,
      manifest_sha256: manifestSha,
      approval_sha256: approvalSha,
      ...(schema === 2
        ? {
            selection: files.map((file) => file.path),
            completeness: options.lockfileCompleteness ?? 'complete',
            created_at: '2026-12-20T00:00:00Z',
            updated_at: '2026-12-20T00:00:00Z'
          }
        : {}),
      files
    })
  }
  return { manifestPath, approvalPath, lockfilePath, rawRoot, snapshotPath }
}

function allChecks(report: QualityReport): QualityCheck[] {
  return [...report.checks, ...report.files.flatMap((file) => file.checks)]
}

beforeEach(() => {
  workspace = mkdtempSync(path.join(os.tmpdir(), 'mia-quality-'))
  dataRoot = path.join(workspace, 'var', 'mia-data')
  mkdirSync(dataRoot, { recursive: true })
})

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true })
})

describe('QualityService', () => {
  it('inspects a healthy dataset, persists reports, and attaches summaries to the library catalog', () => {
    writeFixture({
      datasetId: 'demo-eeg',
      title: 'Demo EEG',
      entries: [
        { path: 'S001/S001R04.edf', content: makeEdfContent(2) },
        { path: 'S001/info.json', content: Buffer.from('{"sampleRate": 160}\n') }
      ]
    })
    const quality = new QualityService(workspace, dataRoot)
    const sourceId = 'demo-eeg@1.0.0'

    const quick = quality.inspect(sourceId)
    expect(quick).toMatchObject({
      sourceId,
      datasetId: 'demo-eeg',
      version: '1.0.0',
      status: 'ok',
      completeness: 'complete',
      verifyHashes: false
    })
    expect(quick.reportId).toMatch(/^QR-/)
    expect(quick.summary.warnings).toBe(0)
    expect(quick.summary.failed).toBe(0)
    expect(quick.summary.passed).toBeGreaterThan(0)
    expect(quick.files).toHaveLength(2)
    expect(quick.files.every((file) => file.status === 'pass')).toBe(true)
    expect(
      quick.checks.find((item) => item.id === 'integrity-hashes')
    ).toMatchObject({ status: 'skipped', message: '快速檢查未重算 SHA-256' })
    const edfFile = quick.files.find((file) => file.path === 'S001/S001R04.edf')
    expect(edfFile?.format).toBe('EDF')
    expect(edfFile?.checks.find((item) => item.id === 'file-format')).toMatchObject({
      status: 'pass',
      message: expect.stringContaining('EDF 標頭有效（2 個訊號）')
    })
    expect(edfFile?.checks.find((item) => item.id === 'file-hash')).toMatchObject({
      status: 'skipped'
    })

    expect(quality.latestReport(sourceId)).toEqual(quick)
    expect(quality.latestSummary(sourceId)).toMatchObject({
      reportId: quick.reportId,
      sourceId,
      status: 'ok',
      completeness: 'complete',
      verifyHashes: false,
      passed: quick.summary.passed,
      warnings: 0,
      failed: 0
    })

    const full = quality.inspect(sourceId, { verifyHashes: true })
    expect(full.reportId).not.toBe(quick.reportId)
    expect(full.verifyHashes).toBe(true)
    expect(full.status).toBe('ok')
    expect(full.files.every((file) => file.status === 'pass')).toBe(true)
    expect(
      full.checks.find((item) => item.id === 'integrity-hashes')
    ).toMatchObject({ status: 'pass', message: expect.stringContaining('SHA-256 相符') })
    expect(
      full.files[0]?.checks.find((item) => item.id === 'file-hash')
    ).toMatchObject({ status: 'pass' })
    expect(quality.latestReport(sourceId)?.reportId).toBe(full.reportId)
    expect(quality.latestSummary(sourceId)?.verifyHashes).toBe(true)

    const db = new DatabaseSync(path.join(dataRoot, 'registry', 'registry.sqlite3'))
    const counts = db
      .prepare('SELECT COUNT(*) AS count FROM quality_reports WHERE source_id = ?')
      .get(sourceId) as { count: number }
    db.close()
    expect(counts.count).toBe(2)

    const library = new LibraryService(workspace, dataRoot)
    const catalog = library.catalog()
    const source = catalog.sources.find((item) => item.id === sourceId)
    expect(source?.quality).toMatchObject({
      reportId: full.reportId,
      status: 'ok',
      completeness: 'complete',
      verifyHashes: true
    })
    expect(library.qualityReport(sourceId)).toEqual(full)
    const inspected = library.inspectQuality(sourceId)
    expect(inspected.status).toBe('ok')
    expect(library.qualityReport(sourceId)?.reportId).toBe(inspected.reportId)

    expect(() => quality.inspect('missing@1.0.0')).toThrow(/找不到資料來源/)
    expect(quality.latestReport('missing@1.0.0')).toBeNull()
    expect(quality.latestSummary('missing@1.0.0')).toBeNull()
    expect(library.qualityReport('missing@1.0.0')).toBeNull()
  })

  it('detects tampered content only during full hash verification and reports missing or mismatched files', () => {
    const fixture = writeFixture({
      datasetId: 'demo-tamper',
      modality: 'synthetic',
      entries: [
        { path: 'meta/a.json', content: Buffer.from('{"v":1}') },
        { path: 'meta/b.json', content: Buffer.from('{"v":2}') }
      ]
    })
    const quality = new QualityService(workspace, dataRoot)
    const sourceId = 'demo-tamper@1.0.0'

    // Same length replacement: quick inspection sees size and JSON format only.
    writeFileSync(path.join(fixture.rawRoot, 'meta', 'a.json'), '{"v":9}')
    const quick = quality.inspect(sourceId)
    expect(quick.status).toBe('ok')
    expect(quick.completeness).toBe('complete')
    expect(quick.verifyHashes).toBe(false)

    const full = quality.inspect(sourceId, { verifyHashes: true })
    expect(full.status).toBe('failed')
    expect(full.summary.failed).toBeGreaterThan(0)
    expect(full.checks.find((item) => item.id === 'integrity-hashes')).toMatchObject({
      status: 'fail',
      message: expect.stringContaining('meta/a.json')
    })
    const tamperedFile = full.files.find((file) => file.path === 'meta/a.json')
    expect(tamperedFile?.status).toBe('fail')
    expect(tamperedFile?.checks.find((item) => item.id === 'file-hash')).toMatchObject({
      status: 'fail',
      message: expect.stringContaining('SHA-256 不符')
    })
    expect(full.files.find((file) => file.path === 'meta/b.json')?.status).toBe('pass')

    const missingFixture = writeFixture({
      datasetId: 'demo-missing',
      modality: 'synthetic',
      entries: [
        { path: 'meta/a.json', content: Buffer.from('{"v":1}') },
        { path: 'meta/b.json', content: Buffer.from('{"v":2}') }
      ],
      noRawPaths: ['meta/b.json']
    })
    mkdirSync(path.join(missingFixture.rawRoot, 'meta'), { recursive: true })
    writeFileSync(path.join(missingFixture.rawRoot, 'meta', 'a.json'), '{"value": 12345}')
    const missing = quality.inspect('demo-missing@1.0.0')
    expect(missing.status).toBe('failed')
    expect(missing.completeness).toBe('partial')
    expect(missing.checks.find((item) => item.id === 'integrity-presence')).toMatchObject({
      status: 'fail',
      message: expect.stringContaining('meta/b.json')
    })
    expect(missing.checks.find((item) => item.id === 'integrity-sizes')).toMatchObject({
      status: 'fail',
      message: expect.stringContaining('meta/a.json')
    })
    expect(missing.files.find((file) => file.path === 'meta/b.json')).toMatchObject({
      status: 'fail',
      checks: expect.arrayContaining([
        expect.objectContaining({ id: 'file-present', status: 'fail' })
      ])
    })
    expect(missing.summary.failed).toBeGreaterThanOrEqual(3)
  })

  it('supports partial v2 lockfiles and raw-only datasets without false missing-file failures', () => {
    writeFixture({
      datasetId: 'demo-partial',
      modality: 'synthetic',
      entries: [
        { path: 'sub-1/eeg/sub-1_eeg.json', content: Buffer.from('{"SamplingFrequency": 256}') },
        { path: 'sub-1/eeg/sub-1_channels.tsv', content: Buffer.from('name\ttype\nCz\tEEG\n') }
      ],
      lockfileSchema: 2,
      lockfileCompleteness: 'partial',
      lockfilePaths: ['sub-1/eeg/sub-1_eeg.json']
    })
    const quality = new QualityService(workspace, dataRoot)
    const partial = quality.inspect('demo-partial@1.0.0')
    expect(partial.status).toBe('ok')
    expect(partial.completeness).toBe('partial')
    expect(partial.files.map((file) => file.path)).toEqual(['sub-1/eeg/sub-1_eeg.json'])
    expect(partial.checks.find((item) => item.id === 'integrity-coverage')).toMatchObject({
      status: 'pass',
      message: expect.stringContaining('部分下載')
    })

    writeFixture({
      datasetId: 'demo-rawonly',
      modality: 'synthetic',
      entries: [{ path: 'meta/rows.tsv', content: Buffer.from('a\tb\n1\t2\n') }],
      writeLockfile: false,
      writeApproval: false
    })
    const rawOnly = quality.inspect('demo-rawonly@1.0.0')
    expect(rawOnly.status).toBe('warnings')
    expect(rawOnly.completeness).toBe('unknown')
    expect(rawOnly.checks.find((item) => item.id === 'integrity-lockfile')).toMatchObject({
      status: 'warning',
      message: expect.stringContaining('缺少 lockfile')
    })
    expect(rawOnly.checks.find((item) => item.id === 'governance-approval')).toMatchObject({
      status: 'warning',
      message: '未建立 approval 檔案'
    })
    expect(rawOnly.checks.some((item) => item.id === 'integrity-lockfile-approval-hash')).toBe(false)
  })

  it('checks governance hashes, license snapshots, formats, and companions', () => {
    const governanceFixture = writeFixture({
      datasetId: 'demo-governance',
      modality: 'synthetic',
      entries: [{ path: 'meta/info.json', content: Buffer.from('{"ok":true}') }]
    })
    // Tamper the license snapshot after manifest creation.
    writeFileSync(governanceFixture.snapshotPath, 'tampered license snapshot\n', 'utf8')
    const quality = new QualityService(workspace, dataRoot)
    const governance = quality.inspect('demo-governance@1.0.0')
    expect(governance.status).toBe('failed')
    expect(governance.checks.find((item) => item.id === 'governance-license')).toMatchObject({
      status: 'fail',
      message: '授權快照 SHA-256 與 manifest 不符'
    })

    // Approval mismatch fails both governance and lockfile approval checks.
    const approvalFixture = writeFixture({
      datasetId: 'demo-approval',
      modality: 'synthetic',
      entries: [{ path: 'meta/info.json', content: Buffer.from('{"ok":true}') }]
    })
    const approval = JSON.parse(readFileSync(approvalFixture.approvalPath, 'utf8')) as Record<
      string,
      unknown
    >
    approval.manifest_sha256 = '0'.repeat(64)
    writeJson(approvalFixture.approvalPath, approval)
    const approvalReport = quality.inspect('demo-approval@1.0.0')
    expect(approvalReport.status).toBe('failed')
    expect(
      approvalReport.checks.find((item) => item.id === 'governance-approval-manifest-hash')
    ).toMatchObject({ status: 'fail', message: 'approval manifest_sha256 與目前 manifest 不符' })
    expect(
      approvalReport.checks.find((item) => item.id === 'integrity-lockfile-approval-hash')
    ).toMatchObject({ status: 'fail' })

    // BrainVision trio must be complete; missing .eeg fails companions.
    writeFixture({
      datasetId: 'demo-brainvision-ok',
      entries: [
        {
          path: 'sub-1/S001.vhdr',
          content: Buffer.from('Brain Vision Data Exchange Header File Version 1.0\n')
        },
        {
          path: 'sub-1/S001.vmrk',
          content: Buffer.from('Brain Vision Data Exchange Marker File, Version 1.0\n')
        },
        { path: 'sub-1/S001.eeg', content: Buffer.from([1, 2, 3, 4]) },
        { path: 'sub-1/S001_eeg.json', content: Buffer.from('{"SamplingFrequency": 160}') }
      ]
    })
    const brainVisionOk = quality.inspect('demo-brainvision-ok@1.0.0')
    expect(brainVisionOk.status).toBe('ok')
    expect(brainVisionOk.checks.find((item) => item.id === 'companions-brainvision')).toMatchObject({
      status: 'pass'
    })
    writeFixture({
      datasetId: 'demo-brainvision-broken',
      entries: [
        {
          path: 'sub-1/S001.vhdr',
          content: Buffer.from('Brain Vision Data Exchange Header File Version 1.0\n')
        },
        {
          path: 'sub-1/S001.vmrk',
          content: Buffer.from('Brain Vision Data Exchange Marker File, Version 1.0\n')
        }
      ]
    })
    const brainVisionBroken = quality.inspect('demo-brainvision-broken@1.0.0')
    expect(brainVisionBroken.status).toBe('failed')
    expect(
      brainVisionBroken.checks.find((item) => item.id === 'companions-brainvision')
    ).toMatchObject({ status: 'fail', message: expect.stringContaining('.vhdr/.vmrk/.eeg') })
    expect(
      brainVisionBroken.files[0]?.checks.find((item) => item.id === 'file-companions')
    ).toMatchObject({ status: 'fail', message: expect.stringContaining('缺少 .eeg') })

    // BIDS primary file without sidecar warns; invalid JSON fails format check.
    writeFixture({
      datasetId: 'demo-bids',
      entries: [
        {
          path: 'sub-1/eeg/sub-1_task-rest_eeg.set',
          content: Buffer.from('MATLAB 5.0 MAT-file, Platform: test')
        }
      ]
    })
    const bids = quality.inspect('demo-bids@1.0.0')
    expect(bids.status).toBe('warnings')
    expect(bids.completeness).toBe('complete')
    expect(bids.checks.find((item) => item.id === 'companions-bids')).toMatchObject({
      status: 'warning',
      message: expect.stringContaining('缺少同名 .json 側車檔')
    })

    writeFixture({
      datasetId: 'demo-badjson',
      modality: 'synthetic',
      entries: [{ path: 'meta/bad.json', content: Buffer.from('{invalid') }]
    })
    const badJson = quality.inspect('demo-badjson@1.0.0')
    expect(badJson.status).toBe('failed')
    expect(badJson.files[0]?.checks.find((item) => item.id === 'file-format')).toMatchObject({
      status: 'fail',
      message: 'JSON 無法解析'
    })
  })
})

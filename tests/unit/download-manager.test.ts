import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DownloadManagerService,
  type DownloadFileFn
} from '../../src/main/downloads/service'
import { LibraryService } from '../../src/main/library/service'
import { SourceRegistryService } from '../../src/main/sources/service'

let workspace: string
let dataRoot: string
const contents = new Map<string, Buffer>()

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

function writeDataset(options: {
  datasetId: string
  version: string
  title: string
  entries: Array<{ path: string; content: Buffer }>
  approvedDownload?: boolean
  sourceUrl?: string
  manifestMutator?: (manifest: Record<string, unknown>) => void
}): { manifestPath: string; manifestSha: string } {
  const licenseSnapshot = Buffer.from(`license ${options.datasetId} ${options.version}`)
  const licenseSnapshotPath = `datasets/license-snapshots/${options.datasetId}/${options.version}.txt`
  mkdirSync(path.dirname(path.join(workspace, licenseSnapshotPath)), { recursive: true })
  writeFileSync(path.join(workspace, licenseSnapshotPath), licenseSnapshot)
  const entries = options.entries.map((entry) => ({
    path: entry.path,
    size_bytes: entry.content.length,
    source_sha256: sha256(entry.content),
    license_id: 'CC0-1.0'
  }))
  for (const entry of options.entries) {
    contents.set(
      `${options.datasetId}@${options.version}:${entry.path}`,
      entry.content
    )
  }
  const manifest: Record<string, unknown> = {
    schema_version: 1,
    dataset_id: options.datasetId,
    version: options.version,
    title: options.title,
    modality: 'eeg',
    tier: 'T1',
    source: {
      name: 'Demo Source',
      url: options.sourceUrl ?? `https://example.test/files/${options.datasetId}/${options.version}/`
    },
    license: {
      id: 'CC0-1.0',
      url: 'https://creativecommons.org/publicdomain/zero/1.0/',
      snapshot_path: licenseSnapshotPath,
      snapshot_sha256: sha256(licenseSnapshot),
      captured_at: '2026-12-20T00:00:00Z'
    },
    license_verified: true,
    entries
  }
  options.manifestMutator?.(manifest)
  const manifestPath = path.join(
    workspace,
    'datasets',
    'manifests',
    options.datasetId,
    `${options.version}.json`
  )
  writeJson(manifestPath, manifest)
  const manifestSha = sha256(readFileSync(manifestPath))
  writeJson(
    path.join(workspace, 'datasets', 'approvals', options.datasetId, `${options.version}.json`),
    {
      schema_version: 1,
      manifest_sha256: manifestSha,
      license_snapshot_sha256: sha256(licenseSnapshot),
      approved_for: {
        download: options.approvedDownload !== false,
        training: false,
        demo: false,
        redistribution: false,
        remote_transfer: false
      },
      reviewed_at: '2026-12-20T00:00:00Z',
      review_note: 'test approval'
    }
  )
  return { manifestPath, manifestSha }
}

const fakeDownload: DownloadFileFn = async ({ url, stagingPath, expectedSize, expectedSha256 }) => {
  const parsed = new URL(url)
  const segments = parsed.pathname.split('/').filter(Boolean)
  // Find matching dataset path suffix from registered contents.
  const decoded = decodeURIComponent(segments.join('/'))
  const match = [...contents.entries()].find(([key]) => decoded.endsWith(key.split(':')[1] ?? '##'))
  if (!match) throw new Error(`unexpected download URL: ${url}`)
  const bytes = match[1]
  mkdirSync(path.dirname(stagingPath), { recursive: true })
  writeFileSync(stagingPath, bytes)
  const digest = sha256(bytes)
  if (expectedSize !== bytes.length) throw new Error('size mismatch fixture')
  if (expectedSha256 && digest !== expectedSha256) throw new Error('hash mismatch fixture')
  return { sizeBytes: bytes.length, actualSha256: digest }
}

function createServices(options: { autoStart?: boolean; freeBytes?: number } = {}) {
  const sourceRegistry = new SourceRegistryService(workspace, dataRoot, {
    healthChecker: async () => ({ health: 'available', message: 'test' })
  })
  const manager = new DownloadManagerService(workspace, dataRoot, {
    sourceRegistry,
    downloadFile: fakeDownload,
    freeBytesProvider: () => options.freeBytes ?? 100_000_000,
    autoStart: options.autoStart !== false
  })
  return { sourceRegistry, manager }
}

beforeEach(() => {
  workspace = mkdtempSync(path.join(os.tmpdir(), 'mia-download-manager-'))
  dataRoot = path.join(workspace, 'var', 'mia-data')
  mkdirSync(dataRoot, { recursive: true })
  contents.clear()
})

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true })
})

describe('DownloadManagerService subset download', () => {
  it('downloads a subset, merges lockfile v2 across jobs, and marks completeness', async () => {
    writeDataset({
      datasetId: 'eegmmidb',
      version: '1.0.0',
      title: 'EEGMMIDB',
      entries: [
        { path: 'S001/S001R04.edf', content: Buffer.from('S001-R04') },
        { path: 'S001/S001R08.edf', content: Buffer.from('S001-R08') },
        { path: 'S002/S002R04.edf', content: Buffer.from('S002-R04') }
      ]
    })
    const { manager } = createServices()
    const first = manager.createJob({
      sourceKey: 'physionet/physionet-public',
      datasetId: 'eegmmidb',
      version: '1.0.0',
      entryPaths: ['S001/S001R04.edf']
    })
    expect(['queued', 'preflight', 'downloading', 'verifying', 'inspecting', 'committing', 'completed']).toContain(first.status)
    const done1 = await manager.waitForJob(first.jobId)
    expect(done1.status).toBe('completed')
    expect(done1.completedFiles).toBe(1)
    expect(done1.items[0]).toMatchObject({ path: 'S001/S001R04.edf', status: 'committed' })
    expect(existsSync(path.join(dataRoot, 'raw', 'eegmmidb', '1.0.0', 'S001', 'S001R04.edf'))).toBe(true)
    const lockPath = path.join(dataRoot, 'lockfiles', 'eegmmidb', '1.0.0.json')
    const lock1 = JSON.parse(readFileSync(lockPath, 'utf8')) as {
      schema_version: number
      completeness: string
      selection: string[]
      files: Array<{ path: string }>
    }
    expect(lock1.schema_version).toBe(2)
    expect(lock1.completeness).toBe('partial')
    expect(lock1.selection).toEqual(['S001/S001R04.edf'])
    expect(lock1.files.map((file) => file.path)).toEqual(['S001/S001R04.edf'])
    expect(existsSync(done1.stagingDir)).toBe(false)
    const library = new LibraryService(workspace, dataRoot)
    const partialSource = library.catalog().sources.find((source) => source.id === 'eegmmidb@1.0.0')
    expect(partialSource?.materialization.status).toBe('partial')
    expect(partialSource?.materialization.health).toBe('unverified')
    expect(partialSource?.records.find((record) => record.label === 'S001')?.files).toHaveLength(1)

    // Second job adds another entry to the same v2 materialization.
    const second = manager.createJob({
      sourceKey: 'physionet/physionet-public',
      datasetId: 'eegmmidb',
      version: '1.0.0',
      entryPaths: ['S001/S001R08.edf']
    })
    const done2 = await manager.waitForJob(second.jobId)
    expect(done2.status).toBe('completed')
    const lock2 = JSON.parse(readFileSync(lockPath, 'utf8')) as typeof lock1
    expect(lock2.selection).toEqual(['S001/S001R04.edf', 'S001/S001R08.edf'])
    expect(lock2.files).toHaveLength(2)
    expect(lock2.completeness).toBe('partial')

    // Third job selects by recordId, completing all manifest entries.
    const third = manager.createJob({
      sourceKey: 'physionet/physionet-public',
      datasetId: 'eegmmidb',
      version: '1.0.0',
      recordIds: ['S002']
    })
    const done3 = await manager.waitForJob(third.jobId)
    expect(done3.status).toBe('completed')
    const lock3 = JSON.parse(readFileSync(lockPath, 'utf8')) as typeof lock1
    expect(lock3.files).toHaveLength(3)
    expect(lock3.completeness).toBe('complete')
    const completeSource = library.catalog().sources.find((source) => source.id === 'eegmmidb@1.0.0')
    expect(completeSource?.materialization.status).toBe('available')
    expect(completeSource?.records.flatMap((record) => record.files)).toHaveLength(3)
    expect(manager.listJobs().map((job) => job.jobId)).toEqual([
      third.jobId,
      second.jobId,
      first.jobId
    ])
  })

  it('passes same-origin authorization headers for credentialed downloads without persisting the secret', async () => {
    writeDataset({
      datasetId: 'credentialed-demo',
      version: '1.0.0',
      title: 'Credentialed Demo',
      sourceUrl: 'https://physionet.org/files/credentialed-demo/1.0.0/',
      entries: [{ path: 'S001/S001R04.edf', content: Buffer.from('credentialed-bytes') }]
    })
    const sourceRegistry = new SourceRegistryService(workspace, dataRoot, {
      healthChecker: async () => ({ health: 'available', message: 'test' }),
      env: {
        MIA_PHYSIONET_CREDENTIAL: 'credential-secret-xyz',
        MIA_ALLOW_CREDENTIALED_DOWNLOADS: '1'
      }
    })
    const seen: Array<Record<string, string> | undefined> = []
    const manager = new DownloadManagerService(workspace, dataRoot, {
      sourceRegistry,
      downloadFile: async (request) => {
        seen.push(request.headers)
        const match = [...contents.entries()].find(([key]) =>
          decodeURIComponent(new URL(request.url).pathname).endsWith(key.split(':')[1] ?? '##')
        )
        if (!match) throw new Error('unexpected URL')
        mkdirSync(path.dirname(request.stagingPath), { recursive: true })
        writeFileSync(request.stagingPath, match[1])
        return { sizeBytes: match[1].length, actualSha256: sha256(match[1]) }
      },
      freeBytesProvider: () => 100_000_000
    })
    const job = manager.createJob({
      sourceKey: 'physionet/physionet-credentialed',
      datasetId: 'credentialed-demo',
      version: '1.0.0',
      selectAll: true
    })
    const done = await manager.waitForJob(job.jobId)
    expect(done.status).toBe('completed')
    expect(seen[0]).toEqual({ Authorization: 'Bearer credential-secret-xyz' })
    expect(JSON.stringify(sourceRegistry.overview())).not.toContain('credential-secret-xyz')
    expect(readFileSync(sourceRegistry.registryPath).includes(Buffer.from('credential-secret-xyz'))).toBe(false)
  })

  it('rejects credentialed downloads when the manifest source URL is not same-origin', async () => {
    writeDataset({
      datasetId: 'credentialed-wrong-origin',
      version: '1.0.0',
      title: 'Credentialed Wrong Origin',
      sourceUrl: 'https://evil.example/files/credentialed-wrong-origin/1.0.0/',
      entries: [{ path: 'S001/S001R04.edf', content: Buffer.from('bytes') }]
    })
    const sourceRegistry = new SourceRegistryService(workspace, dataRoot, {
      healthChecker: async () => ({ health: 'available', message: 'test' }),
      env: {
        MIA_PHYSIONET_CREDENTIAL: 'credential-secret-xyz',
        MIA_ALLOW_CREDENTIALED_DOWNLOADS: '1'
      }
    })
    const manager = new DownloadManagerService(workspace, dataRoot, {
      sourceRegistry,
      downloadFile: async () => {
        throw new Error('download must not be called for cross-origin credentialed URL')
      },
      freeBytesProvider: () => 100_000_000
    })
    const job = manager.createJob({
      sourceKey: 'physionet/physionet-credentialed',
      datasetId: 'credentialed-wrong-origin',
      version: '1.0.0',
      selectAll: true
    })
    const done = await manager.waitForJob(job.jobId)
    expect(done.status).toBe('failed')
    expect(done.error).toContain('CREDENTIAL_REQUIRED')
  })

  it('resolves required companions automatically and records addedCompanionPaths', async () => {
    writeDataset({
      datasetId: 'brainvision-demo',
      version: '1.0.0',
      title: 'BrainVision Demo',
      entries: [
        { path: 'sub-1/eeg/sub-1_task-rest_eeg.vhdr', content: Buffer.from('vhdr') },
        { path: 'sub-1/eeg/sub-1_task-rest_eeg.eeg', content: Buffer.from('eeg-data') },
        { path: 'sub-1/eeg/sub-1_task-rest_eeg.vmrk', content: Buffer.from('vmrk') },
        { path: 'sub-1/eeg/sub-1_task-rest_channels.tsv', content: Buffer.from('name\ttype\n') }
      ]
    })
    const { manager } = createServices()
    const job = manager.createJob({
      sourceKey: 'openneuro/openneuro-public',
      datasetId: 'brainvision-demo',
      version: '1.0.0',
      entryPaths: ['sub-1/eeg/sub-1_task-rest_eeg.vhdr']
    })
    expect(job.selection).toEqual([
      'sub-1/eeg/sub-1_task-rest_channels.tsv',
      'sub-1/eeg/sub-1_task-rest_eeg.eeg',
      'sub-1/eeg/sub-1_task-rest_eeg.vhdr',
      'sub-1/eeg/sub-1_task-rest_eeg.vmrk'
    ])
    expect(job.addedCompanionPaths).toEqual([
      'sub-1/eeg/sub-1_task-rest_channels.tsv',
      'sub-1/eeg/sub-1_task-rest_eeg.eeg',
      'sub-1/eeg/sub-1_task-rest_eeg.vmrk'
    ])
    const done = await manager.waitForJob(job.jobId)
    expect(done.status).toBe('completed')
    expect(done.completedFiles).toBe(4)
  })

  it('rejects unregistered/disabled sources, governance denial, and insufficient disk space', async () => {
    writeDataset({
      datasetId: 'eegmmidb',
      version: '1.0.0',
      title: 'EEGMMIDB',
      entries: [{ path: 'S001/S001R04.edf', content: Buffer.from('data') }],
      approvedDownload: false
    })
    const { manager } = createServices({ freeBytes: 1 })
    expect(() =>
      manager.createJob({
        sourceKey: 'physionet/physionet-credentialed',
        datasetId: 'eegmmidb',
        version: '1.0.0',
        selectAll: true
      })
    ).toThrow(/來源政策不允許下載/)
    expect(() =>
      manager.createJob({
        sourceKey: 'physionet/physionet-public',
        datasetId: 'eegmmidb',
        version: '1.0.0'
      })
    ).toThrow(/至少選取/)

    const denied = manager.createJob({
      sourceKey: 'physionet/physionet-public',
      datasetId: 'eegmmidb',
      version: '1.0.0',
      selectAll: true
    })
    const done = await manager.waitForJob(denied.jobId)
    expect(done.status).toBe('failed')
    expect(done.error).toContain('GOVERNANCE_DENIED')
    expect(done.error).toContain('NOT_APPROVED:download')
    expect(existsSync(path.join(dataRoot, 'raw', 'eegmmidb', '1.0.0', 'S001', 'S001R04.edf'))).toBe(false)

    writeDataset({
      datasetId: 'eeg-ok',
      version: '1.0.0',
      title: 'EEG OK',
      entries: [{ path: 'S001/S001R04.edf', content: Buffer.from('data') }]
    })
    const diskJob = manager.createJob({
      sourceKey: 'physionet/physionet-public',
      datasetId: 'eeg-ok',
      version: '1.0.0',
      selectAll: true
    })
    const failed = await manager.waitForJob(diskJob.jobId)
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('INSUFFICIENT_DISK_SPACE')
  })

  it('recovers interrupted jobs as recovery_required and resumes from staging', async () => {
    writeDataset({
      datasetId: 'resume-demo',
      version: '1.0.0',
      title: 'Resume Demo',
      entries: [
        { path: 'S001/S001R04.edf', content: Buffer.from('resume-1') },
        { path: 'S001/S001R08.edf', content: Buffer.from('resume-2') }
      ]
    })
    const first = createServices({ autoStart: false })
    const job = first.manager.createJob({
      sourceKey: 'physionet/physionet-public',
      datasetId: 'resume-demo',
      version: '1.0.0',
      selectAll: true
    })
    const db = new DatabaseSync(first.manager.registryPath)
    db.prepare("UPDATE download_jobs SET status = 'downloading' WHERE job_id = ?").run(job.jobId)
    db.close()

    const second = createServices({ autoStart: true })
    const recovered = second.manager.getJob(job.jobId)
    expect(recovered.status).toBe('recovery_required')
    expect(recovered.error).toBe('INTERRUPTED')
    const resumed = second.manager.resumeJob(job.jobId)
    expect(['queued', 'preflight', 'downloading', 'verifying', 'inspecting', 'committing', 'completed']).toContain(resumed.status)
    const done = await second.manager.waitForJob(job.jobId)
    expect(done.status).toBe('completed')
    expect(done.completedFiles).toBe(2)
  })

  it('cancels a queued job and can resume it later', async () => {
    writeDataset({
      datasetId: 'cancel-demo',
      version: '1.0.0',
      title: 'Cancel Demo',
      entries: [{ path: 'S001/S001R04.edf', content: Buffer.from('cancel') }]
    })
    const { manager } = createServices({ autoStart: false })
    const job = manager.createJob({
      sourceKey: 'physionet/physionet-public',
      datasetId: 'cancel-demo',
      version: '1.0.0',
      selectAll: true
    })
    const cancelled = manager.cancelJob(job.jobId)
    expect(cancelled.status).toBe('cancelled')
    const resumed = manager.resumeJob(job.jobId)
    expect(resumed.status).toBe('queued')
  })
})

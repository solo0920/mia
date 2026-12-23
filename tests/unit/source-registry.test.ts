import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SourceRegistryService } from '../../src/main/sources/service'

let workspace: string
let dataRoot: string

beforeEach(() => {
  workspace = mkdtempSync(path.join(os.tmpdir(), 'mia-source-registry-'))
  dataRoot = path.join(workspace, 'var', 'mia-data')
  mkdirSync(dataRoot, { recursive: true })
})

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true })
})

describe('SourceRegistryService', () => {
  it('seeds public and disabled descriptors with capabilities, policies, terms snapshots and activity', () => {
    const service = new SourceRegistryService(workspace, dataRoot)
    const overview = service.overview()
    expect(overview.sources.map((source) => source.sourceId)).toEqual([
      'physionet-public',
      'physionet-credentialed',
      'openneuro-public',
      'tcia-idc-controlled',
      'legacy-manifest'
    ])
    expect(overview.counts).toEqual({
      total: 5,
      enabled: 3,
      needsAuthentication: 2,
      issues: 0
    })
    const publicSource = overview.sources.find((source) => source.sourceId === 'physionet-public')
    expect(publicSource).toMatchObject({
      providerId: 'physionet',
      accessMode: 'public',
      enabled: true,
      health: 'unknown',
      credentialConfigured: false
    })
    expect(publicSource?.capabilities.subsetDownload).toBe(true)
    expect(publicSource?.policy.transferPolicy).toBe('governance-required')
    expect(publicSource?.terms.reviewStatus).toBe('unverified')
    expect(publicSource?.terms.termsUrl).toBe('https://physionet.org/content/')
    expect(publicSource?.activity[0]?.kind).toBe('source_registered')

    const credentialed = overview.sources.find((source) => source.sourceId === 'physionet-credentialed')
    expect(credentialed?.enabled).toBe(false)
    expect(credentialed?.accessMode).toBe('credentialed')
    expect(credentialed?.disabledReason).toContain('協議')

    const controlled = overview.sources.find((source) => source.sourceId === 'tcia-idc-controlled')
    expect(controlled?.enabled).toBe(false)
    expect(controlled?.accessMode).toBe('controlled')
    expect(controlled?.disabledReason).toContain('CRDC')

    // Idempotent descriptor seeding: terms snapshot and registration activity are not duplicated.
    const again = service.overview()
    expect(again.sources[0]?.terms.id).toBe(publicSource?.terms.id)
    expect(
      again.sources[0]?.activity.filter((entry) => entry.kind === 'source_registered')
    ).toHaveLength(1)
  })

  it('evaluates source policy conservatively by access mode, capabilities and transfer operations', () => {
    const service = new SourceRegistryService(workspace, dataRoot)
    service.overview()
    expect(service.evaluatePolicy('physionet/physionet-public', 'download')).toEqual({
      sourceKey: 'physionet/physionet-public',
      operation: 'download',
      allowed: true,
      reasons: []
    })
    expect(service.evaluatePolicy('physionet/physionet-public', 'search').allowed).toBe(true)
    expect(service.evaluatePolicy('physionet/physionet-public', 'remote_transfer')).toMatchObject({
      allowed: false,
      reasons: ['GOVERNANCE_REQUIRED']
    })
    expect(service.evaluatePolicy('physionet/physionet-public', 'external_ai').allowed).toBe(false)
    expect(service.evaluatePolicy('physionet/physionet-credentialed', 'download')).toMatchObject({
      allowed: false,
      reasons: ['SOURCE_DISABLED']
    })
    expect(service.evaluatePolicy('tcia-idc/tcia-idc-controlled', 'download').allowed).toBe(false)
    expect(service.evaluatePolicy('mia-legacy/legacy-manifest', 'download')).toMatchObject({
      allowed: false,
      reasons: ['DOWNLOAD_NOT_SUPPORTED']
    })
    expect(service.evaluatePolicy('mia-legacy/legacy-manifest', 'browse').allowed).toBe(true)
    expect(service.evaluatePolicy('missing/source', 'browse')).toMatchObject({
      allowed: false,
      reasons: ['SOURCE_NOT_FOUND']
    })
    expect(service.evaluatePolicy('openneuro/openneuro-public', 'search').allowed).toBe(true)
  })

  it('enables credentialed downloads only with explicit opt-in and env credential, and never persists secret', () => {
    const disabled = new SourceRegistryService(workspace, dataRoot, {
      env: { MIA_PHYSIONET_CREDENTIAL: 'secret-token-123' }
    })
    expect(disabled.overview().sources.find((source) => source.sourceId === 'physionet-credentialed')?.enabled).toBe(false)
    expect(disabled.evaluatePolicy('physionet/physionet-credentialed', 'download')).toMatchObject({
      allowed: false,
      reasons: ['SOURCE_DISABLED']
    })

    const enabled = new SourceRegistryService(workspace, dataRoot, {
      env: {
        MIA_PHYSIONET_CREDENTIAL: 'secret-token-123',
        MIA_ALLOW_CREDENTIALED_DOWNLOADS: '1'
      }
    })
    const overview = enabled.overview()
    const credentialed = overview.sources.find((source) => source.sourceId === 'physionet-credentialed')
    expect(credentialed?.enabled).toBe(true)
    expect(credentialed?.credentialConfigured).toBe(true)
    expect(JSON.stringify(overview)).not.toContain('secret-token-123')
    expect(enabled.evaluatePolicy('physionet/physionet-credentialed', 'download')).toEqual({
      sourceKey: 'physionet/physionet-credentialed',
      operation: 'download',
      allowed: true,
      reasons: []
    })
    expect(
      enabled.authorizationHeadersForUrl(
        'physionet/physionet-credentialed',
        'https://physionet.org/files/eegmmidb/1.0.0/S001/S001R04.edf'
      )
    ).toEqual({ Authorization: 'Bearer secret-token-123' })
    expect(
      enabled.authorizationHeadersForUrl(
        'physionet/physionet-credentialed',
        'https://evil.example/files/eegmmidb.edf'
      )
    ).toEqual({})
    expect(enabled.evaluatePolicy('physionet/physionet-credentialed', 'download', { credentialAvailable: false })).toMatchObject({
      allowed: false,
      reasons: ['CREDENTIAL_REQUIRED']
    })
  })

  it('persists health check results and records source activity', async () => {
    const calls: string[] = []
    const service = new SourceRegistryService(workspace, dataRoot, {
      healthChecker: async (descriptor) => {
        calls.push(descriptor.sourceId)
        if (descriptor.sourceId === 'openneuro-public') {
          return { health: 'degraded', message: 'HTTP 429' }
        }
        return { health: 'available', message: 'HTTP 200' }
      }
    })
    const before = service.overview()
    expect(before.sources.find((source) => source.sourceId === 'physionet-public')?.health).toBe('unknown')

    const after = await service.checkHealth('physionet/physionet-public')
    expect(calls).toEqual(['physionet-public'])
    const physionet = after.sources.find((source) => source.sourceId === 'physionet-public')
    expect(physionet?.health).toBe('available')
    expect(physionet?.lastCheckedAt).not.toBeNull()
    expect(physionet?.activity[0]?.kind).toBe('health_check')
    expect(after.counts.issues).toBe(0)

    const all = await service.checkHealth()
    expect(calls).toEqual(['physionet-public', 'physionet-public', 'openneuro-public', 'legacy-manifest'])
    expect(all.sources.find((source) => source.sourceId === 'openneuro-public')?.health).toBe('degraded')
    expect(all.counts.issues).toBe(1)
    expect(all.sources.find((source) => source.sourceId === 'legacy-manifest')?.health).toBe('available')

    await expect(service.checkHealth('missing/source')).rejects.toThrow(/找不到來源/)
  })
})

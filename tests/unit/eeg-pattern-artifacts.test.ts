import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writePatternArtifact } from '../../src/main/eeg/pattern-artifacts'
import type { EegPatternArtifactRequest, EegPatternSearchResult } from '../../src/shared/types'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mia-pattern-artifacts-'))
  tempDirs.push(dir)
  return dir
}

function sampleResult(fileId = 'f1'): EegPatternSearchResult {
  const fingerprint = {
    sha256: 'a'.repeat(64),
    sizeBytes: 1024,
    mtimeMs: 1_700_000_000_000,
    source: 'sha256' as const
  }
  return {
    searchId: 'search-1',
    fileId,
    dataFingerprint: fingerprint,
    loadGeneration: 1,
    mode: 'per-job-process',
    status: 'completed',
    cacheHit: false,
    algorithmVersion: '2.2.0-worker',
    detectorVersions: { spike_sharp: 'spike_sharp-1.0.0' },
    parametersHash: 'b'.repeat(64),
    parameters: { topN: 50, profile: 'balanced', sensitivity: 1 },
    searchedAt: '2026-12-22T00:00:00.000Z',
    quality: { channels: [], warnings: [] },
    results: [
      {
        kind: 'spike_sharp',
        maturity: 'priority',
        totalCount: 1,
        returnedCount: 1,
        truncated: false,
        candidates: [
          {
            id: 'spike_sharp-1',
            kind: 'spike_sharp',
            maturity: 'priority',
            onsetSec: 1.25,
            durationSec: 0.1,
            channels: ['Fz', 'Cz'],
            peakChannel: 'Fz',
            peakTimeSec: 1.28,
            peakAmplitudeUv: 88.5,
            score: 0.9,
            features: { peakAmplitudeUv: 88.5, crossChannelSupport: 2 },
            qualityWarnings: [],
            artifactEvidence: []
          }
        ]
      }
    ],
    timingMs: { total: 12, snapshotAcquire: 3, workload: 9 },
    snapshot: {
      dtype: 'float32',
      channels: 2,
      samples: 1280,
      bytes: 10240,
      maxBytes: 268435456,
      blockChannels: 2,
      blockChannelsRequested: 2,
      estimatedTransientBytes: 5120,
      transientBudgetBytes: 67108864
    },
    memory: { maxRssBytes: 100, workerMaxRssBytes: 100 }
  }
}

describe('pattern artifact writer', () => {
  it('writes derived annotations and export JSON to an independent location reproducibly', () => {
    const dataRoot = makeTempDir()
    const sourcePath = join(dataRoot, 'raw-input.edf')
    writeFileSync(sourcePath, 'original-edf-bytes', 'utf8')
    const result = sampleResult()
    const base: Omit<EegPatternArtifactRequest, 'action'> = {
      fileId: 'f1',
      sourcePath,
      result
    }

    const annotationsFirst = writePatternArtifact(dataRoot, {
      ...base,
      action: 'annotations'
    })
    const annotationsSecond = writePatternArtifact(dataRoot, {
      ...base,
      action: 'annotations'
    })
    expect(annotationsFirst.action).toBe('annotations')
    expect(annotationsFirst.path).toContain(`${resolve(dataRoot, 'derived', 'pattern-annotations')}`)
    expect(annotationsFirst.path).not.toBe(sourcePath)
    expect(annotationsFirst.annotationCount).toBe(1)
    expect(annotationsFirst.candidateCount).toBe(1)
    expect(annotationsSecond.path).toBe(annotationsFirst.path)
    expect(annotationsSecond.sha256).toBe(annotationsFirst.sha256)

    const exportFirst = writePatternArtifact(dataRoot, { ...base, action: 'export' })
    const exportSecond = writePatternArtifact(dataRoot, { ...base, action: 'export' })
    expect(exportFirst.action).toBe('export')
    expect(exportFirst.path).toContain(`${resolve(dataRoot, 'derived', 'pattern-exports')}`)
    expect(exportSecond.path).toBe(exportFirst.path)
    expect(exportSecond.sha256).toBe(exportFirst.sha256)

    // The original file is never modified.
    expect(readFileSync(sourcePath, 'utf8')).toBe('original-edf-bytes')

    const annotationJson = JSON.parse(readFileSync(annotationsFirst.path, 'utf8'))
    expect(annotationJson).toMatchObject({
      schemaVersion: 1,
      artifactType: 'eeg-pattern-annotations',
      derived: true,
      notWrittenToSource: true,
      source: {
        fileId: 'f1',
        sourcePath,
        dataFingerprint: result.dataFingerprint,
        algorithmVersion: '2.2.0-worker',
        detectorVersions: { spike_sharp: 'spike_sharp-1.0.0' },
        parametersHash: 'b'.repeat(64),
        parameters: result.parameters
      }
    })
    expect(annotationJson.annotations).toHaveLength(1)
    expect(annotationJson.annotations[0]).toMatchObject({
      candidateId: 'spike_sharp-1',
      kind: 'spike_sharp',
      onsetSec: 1.25,
      features: { peakAmplitudeUv: 88.5, crossChannelSupport: 2 }
    })

    const exportJson = JSON.parse(readFileSync(exportFirst.path, 'utf8'))
    expect(exportJson).toMatchObject({
      schemaVersion: 1,
      artifactType: 'eeg-pattern-search-export',
      derived: true,
      notWrittenToSource: true,
      source: {
        fileId: 'f1',
        dataFingerprint: result.dataFingerprint,
        algorithmVersion: '2.2.0-worker',
        detectorVersions: { spike_sharp: 'spike_sharp-1.0.0' },
        parametersHash: 'b'.repeat(64),
        parameters: result.parameters
      }
    })
    expect(exportJson.results[0].candidates[0].features).toEqual({
      peakAmplitudeUv: 88.5,
      crossChannelSupport: 2
    })
  })
})

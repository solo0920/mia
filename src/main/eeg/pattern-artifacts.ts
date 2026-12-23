import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type {
  EegPatternArtifactRequest,
  EegPatternArtifactResult,
  EegPatternCandidate,
  EegPatternSearchResult
} from '../../shared/types'

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item))
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      const child = record[key]
      if (child !== undefined) sorted[key] = canonicalize(child)
    }
    return sorted
  }
  return value
}

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '')
  return cleaned.slice(0, 80) || 'file'
}

function fingerprintSegment(result: EegPatternSearchResult): string {
  const fingerprint = result.dataFingerprint
  if (!fingerprint) return 'nofp'
  if (fingerprint.sha256) return `sha256-${fingerprint.sha256.slice(0, 12)}`
  return `stat-${Math.trunc(fingerprint.sizeBytes)}-${Math.trunc(fingerprint.mtimeMs)}`
}

function annotationFromCandidate(candidate: EegPatternCandidate): Record<string, unknown> {
  return {
    candidateId: candidate.id,
    kind: candidate.kind,
    maturity: candidate.maturity,
    description: `Pattern candidate: ${candidate.kind} · ${candidate.id}`,
    onsetSec: candidate.onsetSec,
    durationSec: candidate.durationSec,
    channels: candidate.channels,
    peakChannel: candidate.peakChannel,
    peakTimeSec: candidate.peakTimeSec,
    peakAmplitudeUv: candidate.peakAmplitudeUv,
    score: candidate.score,
    qualityWarnings: candidate.qualityWarnings,
    artifactEvidence: candidate.artifactEvidence,
    features: candidate.features
  }
}

function buildPayload(
  request: EegPatternArtifactRequest
): { payload: Record<string, unknown>; candidateCount: number; annotationCount: number } {
  const result = request.result
  const candidates = result.results.flatMap((group) => group.candidates)
  const annotations = candidates.map(annotationFromCandidate)
  const source = {
    fileId: request.fileId,
    sourcePath: request.sourcePath ?? null,
    searchId: result.searchId,
    dataFingerprint: result.dataFingerprint,
    algorithmVersion: result.algorithmVersion,
    detectorVersions: result.detectorVersions,
    parametersHash: result.parametersHash,
    parameters: result.parameters,
    searchedAt: result.searchedAt
  }
  if (request.action === 'annotations') {
    return {
      payload: {
        schemaVersion: 1,
        artifactType: 'eeg-pattern-annotations',
        derived: true,
        notWrittenToSource: true,
        source,
        quality: result.quality,
        annotations,
        candidateCount: candidates.length,
        annotationCount: annotations.length
      },
      candidateCount: candidates.length,
      annotationCount: annotations.length
    }
  }
  return {
    payload: {
      schemaVersion: 1,
      artifactType: 'eeg-pattern-search-export',
      derived: true,
      notWrittenToSource: true,
      source,
      status: result.status,
      quality: result.quality,
      results: result.results,
      timingMs: result.timingMs,
      snapshot: result.snapshot,
      memory: result.memory,
      environment: result.environment ?? null,
      candidateCount: candidates.length
    },
    candidateCount: candidates.length,
    annotationCount: annotations.length
  }
}

export function writePatternArtifact(
  dataRoot: string,
  request: EegPatternArtifactRequest
): EegPatternArtifactResult {
  if (!dataRoot || dataRoot.trim() === '') {
    throw new Error('缺少資料根目錄，無法儲存衍生檔案')
  }
  const result = request.result
  const { payload, candidateCount, annotationCount } = buildPayload(request)
  const serialized = `${JSON.stringify(canonicalize(payload), null, 2)}\n`
  const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex')
  const folder = request.action === 'annotations' ? 'pattern-annotations' : 'pattern-exports'
  const derivedRoot = resolve(dataRoot, 'derived', folder)
  const extension = request.action === 'annotations' ? 'annotations.json' : 'search.json'
  const fileName = `${safeSegment(request.fileId)}-${safeSegment(fingerprintSegment(result))}-${safeSegment(
    result.parametersHash.slice(0, 12)
  )}.${extension}`
  const target = resolve(derivedRoot, fileName)
  if (target !== derivedRoot && !target.startsWith(`${derivedRoot}/`) && !target.startsWith(`${derivedRoot}\\`)) {
    throw new Error('衍生檔案路徑無效')
  }
  mkdirSync(derivedRoot, { recursive: true })
  writeFileSync(target, serialized, 'utf8')
  return {
    action: request.action,
    path: target,
    sha256,
    entryCount: request.action === 'annotations' ? annotationCount : candidateCount,
    annotationCount,
    candidateCount
  }
}

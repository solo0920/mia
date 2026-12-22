import type {
  EegFileFingerprint,
  EegPatternKind,
  EegPatternSearchResult
} from '../../../shared/types'

export const EEG_PATTERN_KINDS: readonly EegPatternKind[] = [
  'spike_sharp',
  'focal_delta',
  'generalized_slow',
  'low_voltage_flat',
  'spike_wave_3hz',
  'burst_suppression'
]

export const EEG_PATTERN_DEFAULT_TOP_N = 50

export function eegPatternFingerprintKey(
  fingerprint: EegFileFingerprint | null | undefined
): string {
  if (!fingerprint) return 'missing'
  if (fingerprint.sha256) return `sha256:${fingerprint.sha256}`
  return `stat:${fingerprint.sizeBytes}:${fingerprint.mtimeMs}`
}

export function canonicalDetectorVersions(versions: Record<string, string>): string {
  const sorted: Record<string, string> = {}
  for (const key of Object.keys(versions).sort()) {
    sorted[key] = versions[key] as string
  }
  return JSON.stringify(sorted)
}

export interface EegPatternCacheKeyParts {
  fileId: string
  fingerprint: EegFileFingerprint | null | undefined
  algorithmVersion: string
  detectorVersions: Record<string, string>
  parametersHash: string
}

export function eegPatternCacheKey(parts: EegPatternCacheKeyParts): string {
  return [
    parts.fileId,
    eegPatternFingerprintKey(parts.fingerprint),
    parts.algorithmVersion,
    canonicalDetectorVersions(parts.detectorVersions),
    parts.parametersHash
  ].join('|')
}

export function eegPatternCacheKeyFromResult(result: EegPatternSearchResult): string {
  return eegPatternCacheKey({
    fileId: result.fileId,
    fingerprint: result.dataFingerprint,
    algorithmVersion: result.algorithmVersion,
    detectorVersions: result.detectorVersions,
    parametersHash: result.parametersHash
  })
}

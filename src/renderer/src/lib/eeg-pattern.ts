import type {
  EegFileFingerprint,
  EegPatternKind,
  EegPatternMaturity,
  EegPatternSearchResult
} from '../../../shared/types'

export interface EegPatternOption {
  kind: EegPatternKind
  label: string
  maturity: EegPatternMaturity
  experimental: boolean
  description: string
}

export const EEG_PATTERN_OPTIONS: readonly EegPatternOption[] = [
  {
    kind: 'spike_sharp',
    label: '棘波／尖波',
    maturity: 'priority',
    experimental: false,
    description: '突發尖銳波形樣態候選'
  },
  {
    kind: 'focal_delta',
    label: '局部 Delta 慢波',
    maturity: 'priority',
    experimental: false,
    description: '局部持續 Delta 慢波候選區段'
  },
  {
    kind: 'generalized_slow',
    label: '廣泛慢波',
    maturity: 'priority',
    experimental: false,
    description: '廣泛慢波樣態候選區段'
  },
  {
    kind: 'low_voltage_flat',
    label: '低電位／平坦候選區段',
    maturity: 'priority',
    experimental: false,
    description: '多通道低電位或平坦樣態候選區段'
  },
  {
    kind: 'spike_wave_3hz',
    label: '3 Hz 棘-慢波',
    maturity: 'experimental',
    experimental: true,
    description: '實驗性 3 Hz 棘-慢波樣態候選區段'
  },
  {
    kind: 'burst_suppression',
    label: '爆發-抑制',
    maturity: 'experimental',
    experimental: true,
    description: '實驗性爆發與低振幅交替樣態候選區段'
  }
]

export const EEG_PATTERN_KINDS: readonly EegPatternKind[] = EEG_PATTERN_OPTIONS.map(
  (option) => option.kind
)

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

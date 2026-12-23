import type {
  EegFileFingerprint,
  EegPatternEngine,
  EegPatternKind,
  EegPatternMaturity,
  EegPatternProfileId,
  EegPatternSearchResult
} from '../../../shared/types'

export interface EegPatternEngineOption {
  id: EegPatternEngine
  label: string
  description: string
}

export const EEG_PATTERN_ENGINES: readonly EegPatternEngineOption[] = [
  {
    id: 'heuristic',
    label: '啟發式基準',
    description: '內建可解釋特徵與門檻的 heuristic baseline'
  },
  {
    id: 'pytorch',
    label: 'PyTorch 排序器（實驗性）',
    description: '以 PyTorch 1D-CNN ranker 重新排序 heuristic 候選，失敗時自動回退 heuristic'
  }
]

export const EEG_PATTERN_DEFAULT_ENGINE: EegPatternEngine = 'heuristic'

export function normalizePatternEngine(value: unknown): EegPatternEngine {
  if (typeof value === 'string' && EEG_PATTERN_ENGINES.some((item) => item.id === value)) {
    return value as EegPatternEngine
  }
  return EEG_PATTERN_DEFAULT_ENGINE
}

export interface EegPatternProfileOption {
  id: EegPatternProfileId
  label: string
  description: string
}

export const EEG_PATTERN_PROFILES: readonly EegPatternProfileOption[] = [
  {
    id: 'high_specificity',
    label: '高特異度',
    description: '較嚴格門檻與較積極同類合併，候選較少'
  },
  {
    id: 'balanced',
    label: '平衡',
    description: '預設門檻與 NMS 設定'
  },
  {
    id: 'high_sensitivity',
    label: '高敏感度',
    description: '較寬鬆門檻與較少合併，保留較多候選'
  }
]

export const EEG_PATTERN_DEFAULT_PROFILE: EegPatternProfileId = 'balanced'
export const EEG_PATTERN_SENSITIVITY_MIN = 0.5
export const EEG_PATTERN_SENSITIVITY_MAX = 1.5
export const EEG_PATTERN_SENSITIVITY_DEFAULT = 1.0
export const EEG_PATTERN_SENSITIVITY_STEP = 0.05

export function normalizePatternProfile(value: unknown): EegPatternProfileId {
  if (typeof value === 'string' && EEG_PATTERN_PROFILES.some((item) => item.id === value)) {
    return value as EegPatternProfileId
  }
  return EEG_PATTERN_DEFAULT_PROFILE
}

export function normalizePatternSensitivity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return EEG_PATTERN_SENSITIVITY_DEFAULT
  }
  const clamped = Math.min(
    EEG_PATTERN_SENSITIVITY_MAX,
    Math.max(EEG_PATTERN_SENSITIVITY_MIN, value)
  )
  return Math.round(clamped * 10000) / 10000
}

export function eegPatternResultMatchesSettings(
  result: EegPatternSearchResult,
  profile: EegPatternProfileId,
  sensitivity: number,
  engine?: EegPatternEngine
): boolean {
  const parameters = result.parameters ?? {}
  const rawProfile = parameters.profile
  const resultProfile =
    rawProfile === undefined ? profile : normalizePatternProfile(rawProfile)
  const rawSensitivity = parameters.sensitivity
  const resultSensitivity =
    typeof rawSensitivity === 'number' && Number.isFinite(rawSensitivity)
      ? normalizePatternSensitivity(rawSensitivity)
      : sensitivity
  if (
    engine !== undefined &&
    normalizePatternEngine(result.engine ?? parameters.engine) !== normalizePatternEngine(engine)
  ) {
    return false
  }
  return (
    resultProfile === normalizePatternProfile(profile) &&
    Math.abs(resultSensitivity - normalizePatternSensitivity(sensitivity)) < 1e-6
  )
}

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
export const EEG_PATTERN_TOP_N_STEP = 50
export const EEG_PATTERN_TOP_N_MAX = 500

export function nextPatternTopN(current: number, totalCount: number): number {
  const base = Number.isFinite(current) && current > 0 ? Math.trunc(current) : EEG_PATTERN_DEFAULT_TOP_N
  const target = Math.min(EEG_PATTERN_TOP_N_MAX, base + EEG_PATTERN_TOP_N_STEP)
  const maxUseful = Number.isFinite(totalCount) && totalCount > 0 ? Math.trunc(totalCount) : target
  return Math.max(base, Math.min(target, maxUseful))
}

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

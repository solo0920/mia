import type {
  PyTorchTrainingJob,
  PyTorchTrainingJobStatus,
  PyTorchWorkbenchConfig
} from '../../../shared/types'

export const PYTORCH_MODE_LABELS = {
  view: '模型原始碼',
  edit: '編輯原始碼',
  training: '後端訓練',
  acceptance: '模型驗收'
} as const

const TRAINING_NUMERIC_KEYS = [
  'epochs',
  'batchSize',
  'learningRate',
  'seed',
  'maxFilesPerSubject',
  'maxEpochsPerRecording',
  'f1',
  'd',
  'f2',
  'kernelLength',
  'dropout'
] as const

export type PyTorchTrainingNumericKey = (typeof TRAINING_NUMERIC_KEYS)[number]

export type PyTorchTrainingValues = Record<PyTorchTrainingNumericKey, number>

export interface PyTorchTrainingPreset {
  name: string
  values: PyTorchTrainingValues
  savedAt: string
}

export const BUILTIN_TRAINING_PRESET_LABEL = '內建預設（EEG 1D CNN）'

const TRAINING_PRESETS_STORAGE_KEY = 'mia.pytorch.trainingPresets.v1'

function isTrainingValues(raw: unknown): raw is PyTorchTrainingValues {
  if (!raw || typeof raw !== 'object') return false
  const values = raw as Record<string, unknown>
  return TRAINING_NUMERIC_KEYS.every((key) => typeof values[key] === 'number' && Number.isFinite(values[key]))
}

export function loadTrainingPresets(): PyTorchTrainingPreset[] {
  if (typeof window === 'undefined' || !window.localStorage) return []
  try {
    const raw = window.localStorage.getItem(TRAINING_PRESETS_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const byName = new Map<string, PyTorchTrainingPreset>()
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const name = typeof record.name === 'string' ? record.name.trim() : ''
      if (!name || !isTrainingValues(record.values)) continue
      byName.set(name, {
        name,
        values: record.values,
        savedAt: typeof record.savedAt === 'string' ? record.savedAt : new Date(0).toISOString()
      })
    }
    return Array.from(byName.values())
  } catch {
    return []
  }
}

export function persistTrainingPresets(presets: PyTorchTrainingPreset[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.setItem(TRAINING_PRESETS_STORAGE_KEY, JSON.stringify(presets))
  } catch {
    /* storage is best-effort */
  }
}

export function clearTrainingPresetsStorage(): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.removeItem(TRAINING_PRESETS_STORAGE_KEY)
  } catch {
    /* storage is best-effort */
  }
}

export const TRAINING_JOB_STATUS_LABELS: Record<PyTorchTrainingJobStatus, string> = {
  queued: '排隊中',
  running: '訓練中',
  completed: '已完成',
  failed: '失敗',
  cancelled: '已取消'
}

export function defaultTrainingConfig(datasetId = 'eegmmidb', version = '1.0.0'): PyTorchWorkbenchConfig {
  return {
    datasetId,
    version,
    epochs: 30,
    batchSize: 32,
    learningRate: 0.001,
    seed: 42,
    maxFilesPerSubject: 6,
    maxEpochsPerRecording: 8,
    f1: 8,
    d: 2,
    f2: 16,
    kernelLength: 64,
    dropout: 0.5,
    lrScheduler: 'none',
    lrSchedulerStepSize: 5,
    lrSchedulerGamma: 0.5,
    earlyStoppingPatience: 0,
    earlyStoppingMinDelta: 0,
    classWeight: 'none',
    amp: false,
    gradientAccumulationSteps: 1,
    gradientClipNorm: 0,
    torchCompile: false
  }
}

export function isActiveTrainingJob(job: PyTorchTrainingJob): boolean {
  return job.status === 'queued' || job.status === 'running'
}

export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(digits)}%`
}

export function formatScore(value: number | null | undefined, digits = 4): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return value.toFixed(digits)
}

export function formatDurationMs(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
  if (value < 1000) return `${Math.round(value)} ms`
  return `${(value / 1000).toFixed(1)} 秒`
}

export function describeTrainingConfig(config: PyTorchWorkbenchConfig): string {
  return [
    `epochs ${config.epochs}`,
    `batch ${config.batchSize}`,
    `lr ${config.learningRate}`,
    `seed ${config.seed}`,
    `F1 ${config.f1}`,
    `D ${config.d}`,
    `F2 ${config.f2}`,
    `kernel ${config.kernelLength}`,
    `dropout ${config.dropout}`,
    `每受試者 ${config.maxFilesPerSubject} 檔／每檔 ${config.maxEpochsPerRecording} epochs`,
    ...(config.lrScheduler && config.lrScheduler !== 'none' ? [`LR scheduler ${config.lrScheduler}`] : []),
    ...(config.earlyStoppingPatience ? [`early stop patience ${config.earlyStoppingPatience}`] : []),
    ...(config.classWeight && config.classWeight !== 'none' ? [`class weight ${config.classWeight}`] : []),
    ...(config.amp ? ['AMP'] : []),
    ...(config.gradientAccumulationSteps && config.gradientAccumulationSteps > 1
      ? [`grad accum ${config.gradientAccumulationSteps}`]
      : []),
    ...(config.gradientClipNorm ? [`grad clip ${config.gradientClipNorm}`] : []),
    ...(config.torchCompile ? ['torch.compile'] : [])
  ].join(' · ')
}

export function shortSha(value: string | null | undefined): string {
  if (!value) return '—'
  return value.slice(0, 12)
}

export function formatMetricValueSafe(value: number | string, name = ''): string {
  if (typeof value === 'string') return value
  if (!Number.isFinite(value)) return '—'
  if (name.includes('seconds') || name.endsWith('_ms')) {
    return Number.isInteger(value) ? `${value}` : value.toFixed(2)
  }
  if (Number.isInteger(value)) return String(value)
  const fixed = value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')
  return fixed === '' ? '0' : fixed
}

export function parseOptionalPositiveInt(raw: string): number | undefined | null {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const value = Number(trimmed)
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1 || value > 512) return null
  return value
}

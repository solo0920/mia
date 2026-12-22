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
    epochs: 2,
    batchSize: 16,
    learningRate: 0.001,
    seed: 42,
    maxFilesPerSubject: 6,
    maxEpochsPerRecording: 8,
    f1: 8,
    d: 2,
    f2: 16,
    kernelLength: 64,
    dropout: 0.25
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
    `每受試者 ${config.maxFilesPerSubject} 檔／每檔 ${config.maxEpochsPerRecording} epochs`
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

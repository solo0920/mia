import type {
  PyTorchMetric,
  PyTorchModelRecord,
  PyTorchModelSummary,
  PyTorchRecordStatus
} from '../../../shared/types'

export const PYTORCH_STATUS_LABELS: Record<PyTorchRecordStatus, string> = {
  draft: '草稿',
  training: '訓練中',
  completed: '已完成',
  evaluated: '已評估',
  failed: '失敗'
}

export const PYTORCH_STATUS_ORDER: PyTorchRecordStatus[] = [
  'draft',
  'training',
  'completed',
  'evaluated',
  'failed'
]

export function formatMetricValue(value: number | string): string {
  if (typeof value === 'string') return value
  if (!Number.isFinite(value)) return '—'
  if (Number.isInteger(value)) return String(value)
  const fixed = value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')
  return fixed === '' ? '0' : fixed
}

export function metricLabel(metric: PyTorchMetric): string {
  return metric.label?.trim() || metric.name
}

export function formatRecordDate(value: string | null | undefined): string {
  if (!value) return '—'
  return value.length >= 10 ? value.slice(0, 10) : value
}

export function selectedRecordForModel(
  model: PyTorchModelSummary | null,
  selectedRecordId: string | null
): PyTorchModelRecord | null {
  if (!model) return null
  if (selectedRecordId) {
    const selected = model.records.find((record) => record.id === selectedRecordId)
    if (selected) return selected
  }
  if (model.latestRecordId) {
    const latest = model.records.find((record) => record.id === model.latestRecordId)
    if (latest) return latest
  }
  return model.records[0] ?? null
}

export function totalRecordCount(models: PyTorchModelSummary[]): number {
  return models.reduce((sum, model) => sum + model.records.length, 0)
}

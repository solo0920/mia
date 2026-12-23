import type { AnalysisPreviewResult } from '../../../shared/analysis'
import type { AnalysisSourceBinding } from '../store/eeg-analysis-store'

export const EEG_RESEARCH_DISCLAIMER =
  '研究與教學用途，非臨床診斷；報告僅呈現可重現的訊號處理與工具摘要，不宣稱臨床準確度或療效。'

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function downsampleSamples(samples: number[], maxPoints = 240): number[] {
  if (!Array.isArray(samples) || samples.length <= maxPoints) {
    return Array.isArray(samples) ? samples.map((value) => (Number.isFinite(value) ? value : 0)) : []
  }
  const result: number[] = []
  for (let index = 0; index < maxPoints; index += 1) {
    const sourceIndex = Math.round((index * (samples.length - 1)) / Math.max(1, maxPoints - 1))
    const value = samples[sourceIndex]
    result.push(typeof value === 'number' && Number.isFinite(value) ? value : 0)
  }
  return result
}

export interface WaveformChannelInput {
  name: string
  samples: number[]
}

export function waveformToSvg(options: {
  title: string
  channels: WaveformChannelInput[]
  width?: number
  rowHeight?: number
  maxPoints?: number
  note?: string
}): string {
  const width = Math.max(320, Math.round(options.width ?? 720))
  const rowHeight = Math.max(40, Math.round(options.rowHeight ?? 72))
  const channels = options.channels.slice(0, 16)
  const labelHeight = 24
  const height = Math.max(100, channels.length * rowHeight + labelHeight + 16)
  const padLeft = 54
  const padRight = 10
  const plotWidth = width - padLeft - padRight
  const downsampleLimit = Math.max(8, options.maxPoints ?? 240)
  const sampled = channels.map((channel) => downsampleSamples(channel.samples, downsampleLimit))
  let maxAbs = 1e-9
  for (const row of sampled) {
    for (const value of row) maxAbs = Math.max(maxAbs, Math.abs(value))
  }
  const lines: string[] = []
  lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(options.title)}">`)
  lines.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#0b1117" rx="6" />`)
  lines.push(`<text x="12" y="18" fill="#e6edf3" font-family="sans-serif" font-size="12">${escapeXml(options.title)}</text>`)
  channels.forEach((channel, rowIndex) => {
    const values = sampled[rowIndex] ?? []
    const top = labelHeight + rowIndex * rowHeight
    const centerY = top + rowHeight / 2
    const amplitude = (rowHeight / 2) * 0.82
    lines.push(`<line x1="${padLeft}" y1="${centerY.toFixed(1)}" x2="${width - padRight}" y2="${centerY.toFixed(1)}" stroke="#24313d" stroke-width="1" />`)
    lines.push(`<text x="8" y="${(centerY + 4).toFixed(1)}" fill="#8aa0b5" font-family="monospace" font-size="10">${escapeXml(channel.name)}</text>`)
    if (values.length > 1) {
      const points = values
        .map((value, index) => {
          const x = padLeft + (index / (values.length - 1)) * plotWidth
          const y = centerY - (value / maxAbs) * amplitude
          return `${x.toFixed(1)},${y.toFixed(1)}`
        })
        .join(' ')
      lines.push(`<polyline points="${points}" fill="none" stroke="#6cc7ff" stroke-width="1.2" />`)
    }
  })
  if (options.note) {
    lines.push(`<text x="${padLeft}" y="${height - 4}" fill="#8aa0b5" font-family="sans-serif" font-size="9">${escapeXml(options.note)}</text>`)
  }
  lines.push('</svg>')
  return lines.join('\n')
}

export function previewToSvg(preview: AnalysisPreviewResult): string {
  return waveformToSvg({
    title: `EEG Preview 波形（recipe ${preview.recipe_sha256.slice(0, 12)}…）`,
    channels: preview.channels.slice(0, 12).map((channel) => ({ name: channel.name, samples: channel.samples })),
    maxPoints: 300,
    note: `${preview.boundary_limited ? `boundary_limited (${preview.boundary_sides.join(',')}) · ` : ''}target ${preview.target_range.t0.toFixed(2)}–${preview.target_range.t1.toFixed(2)} s · ${EEG_RESEARCH_DISCLAIMER}`
  })
}

function sanitizeToolResult(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeToolResult)
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'base64') {
        output[key] = '<omitted-binary-payload>'
      } else if (typeof item === 'number' && !Number.isFinite(item)) {
        output[key] = null
      } else {
        output[key] = sanitizeToolResult(item)
      }
    }
    return output
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return null
  return value
}

export interface EegReportInput {
  source: AnalysisSourceBinding | null
  recipeSha256?: string | null
  recipe?: unknown
  preview?: AnalysisPreviewResult | null
  toolResults?: Record<string, unknown>
  generatedAt?: string
}

export function buildEegReportJson(input: EegReportInput): string {
  const payload = {
    schema_version: 1,
    report_version: 'eeg-workbench-report-1',
    generated_at: input.generatedAt ?? new Date().toISOString(),
    research_only: true,
    disclaimer: EEG_RESEARCH_DISCLAIMER,
    source: input.source
      ? {
          name: input.source.name,
          format: input.source.format,
          sfreq: input.source.sfreq,
          channel_count: input.source.nChannels,
          duration_sec: input.source.durationSec,
          sha256: input.source.sha256
        }
      : null,
    recipe_sha256: input.recipeSha256 ?? null,
    recipe: input.recipe ? sanitizeToolResult(input.recipe) : null,
    preview: input.preview
      ? {
          recipe_sha256: input.preview.recipe_sha256,
          target_range: input.preview.target_range,
          read_range: input.preview.read_range,
          padding_before_samples: input.preview.padding_before_samples,
          padding_after_samples: input.preview.padding_after_samples,
          boundary_limited: input.preview.boundary_limited,
          boundary_sides: input.preview.boundary_sides,
          channel_names: input.preview.channels.map((channel) => channel.name)
        }
      : null,
    tool_results: sanitizeToolResult(input.toolResults ?? {}) as Record<string, unknown>
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

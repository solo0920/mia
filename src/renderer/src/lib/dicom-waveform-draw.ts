import type { DicomWaveformEnvelopePoint } from '../../../shared/types'

export const DICOM_WAVEFORM_ROW_HEIGHT = 56
export const DICOM_WAVEFORM_MIN_ROW_HEIGHT = 28
export const DICOM_WAVEFORM_MAX_ROW_HEIGHT = 180
export const DICOM_WAVEFORM_LABEL_WIDTH = 84
export const DICOM_WAVEFORM_TOP_PADDING = 30
export const DICOM_WAVEFORM_BOTTOM_PADDING = 8
export const DICOM_WAVEFORM_RIGHT_PADDING = 12

export const DICOM_WAVEFORM_MIN_WINDOW_SEC = 0.25
export const DICOM_WAVEFORM_MAX_WINDOW_SEC = 60
export const DICOM_WAVEFORM_AMPLITUDE_OPTIONS = [10, 20, 50, 100, 200, 500, 1000]
export const DICOM_WAVEFORM_AMPLITUDE_MIN = 10
export const DICOM_WAVEFORM_AMPLITUDE_MAX = 1000
export const DICOM_WAVEFORM_AMPLITUDE_STEP = 10
export const DICOM_WAVEFORM_DEFAULT_AMPLITUDE = 200

const CHANNEL_COLORS = [
  '#6cc7ff',
  '#7be0a8',
  '#ffd166',
  '#ff8fa3',
  '#c7a4ff',
  '#72e4e4',
  '#f5a65b',
  '#9be564'
]

const TIME_STEPS = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300]

export interface DicomWaveformDrawChannel {
  channelIndex: number
  label: string
  unit: string
  points: DicomWaveformEnvelopePoint[]
}

export interface DicomWaveformDrawAnnotation {
  onsetSec: number
  durationSec: number
  text?: string
  code?: string
}

export interface DicomWaveformDrawParams {
  width: number
  height: number
  dpr: number
  channels: DicomWaveformDrawChannel[]
  /** Number of pixel columns represented by the envelope points. */
  envelopeWidthPx: number
  t0: number
  t1: number
  amplitude: number
  annotations: DicomWaveformDrawAnnotation[]
  selectedChannelIndex?: number | null
  rowHeight?: number
  labelWidth?: number
}

export interface DicomWaveformRowLayout {
  rowIndex: number
  channelIndex: number
  label: string
  top: number
  bottom: number
  baseline: number
  color: string
}

export interface DicomWaveformAnnotationMark {
  onsetSec: number
  durationSec: number
  label: string
  x: number
}

export interface DicomWaveformDrawLayout {
  rowCount: number
  rowHeight: number
  labelWidth: number
  rows: DicomWaveformRowLayout[]
  annotations: DicomWaveformAnnotationMark[]
  plotLeft: number
  plotWidth: number
  backingWidth: number
  backingHeight: number
}

export function dicomWaveformCanvasHeight(rowCount: number, rowHeight = DICOM_WAVEFORM_ROW_HEIGHT): number {
  if (rowCount <= 0) return 200
  return rowCount * rowHeight + DICOM_WAVEFORM_TOP_PADDING + DICOM_WAVEFORM_BOTTOM_PADDING
}

export function dicomWaveformAnnotationLabel(annotation: {
  text?: string
  code?: string
}): string {
  const text = annotation.text?.trim()
  if (text) return text
  const code = annotation.code?.trim()
  if (code) return code
  return 'Annotation'
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function pickTimeStep(span: number): number {
  const target = span / 6
  for (const step of TIME_STEPS) {
    if (step >= target) return step
  }
  return TIME_STEPS[TIME_STEPS.length - 1] as number
}

function formatTickLabel(value: number, step: number): string {
  if (step < 0.1) return `${value.toFixed(2)}s`
  if (step < 1) return `${value.toFixed(1)}s`
  return `${Math.round(value)}s`
}

export function computeDicomWaveformLayout(params: {
  width: number
  channels: Array<{ channelIndex: number; label: string }>
  t0: number
  t1: number
  annotations: DicomWaveformDrawAnnotation[]
  rowHeight?: number
  labelWidth?: number
}): Omit<DicomWaveformDrawLayout, 'backingWidth' | 'backingHeight'> {
  const rowHeight = params.rowHeight ?? DICOM_WAVEFORM_ROW_HEIGHT
  const labelWidth = params.labelWidth ?? DICOM_WAVEFORM_LABEL_WIDTH
  const width = Math.max(1, params.width)
  const plotLeft = labelWidth
  const plotWidth = Math.max(1, width - labelWidth - DICOM_WAVEFORM_RIGHT_PADDING)
  const span = params.t1 - params.t0
  const rows: DicomWaveformRowLayout[] = params.channels.map((channel, rowIndex) => {
    const top = DICOM_WAVEFORM_TOP_PADDING + rowIndex * rowHeight
    const bottom = top + rowHeight
    return {
      rowIndex,
      channelIndex: channel.channelIndex,
      label: channel.label || `Channel ${channel.channelIndex}`,
      top,
      bottom,
      baseline: top + rowHeight / 2,
      color: CHANNEL_COLORS[Math.abs(channel.channelIndex) % CHANNEL_COLORS.length] as string
    }
  })
  const annotations: DicomWaveformAnnotationMark[] = []
  if (span > 0) {
    for (const annotation of params.annotations) {
      const duration = Math.max(0, annotation.durationSec || 0)
      const overlaps =
        duration > 0
          ? annotation.onsetSec + duration >= params.t0 && annotation.onsetSec <= params.t1
          : annotation.onsetSec >= params.t0 && annotation.onsetSec <= params.t1
      if (!overlaps) continue
      const ratio = (annotation.onsetSec - params.t0) / span
      annotations.push({
        onsetSec: annotation.onsetSec,
        durationSec: duration,
        label: dicomWaveformAnnotationLabel(annotation),
        x: plotLeft + clamp(ratio, 0, 1) * plotWidth
      })
    }
  }
  return { rowCount: rows.length, rowHeight, labelWidth, rows, annotations, plotLeft, plotWidth }
}

/**
 * Draw DICOM waveform channels onto a 2D canvas. Each visible channel gets a
 * fixed-height row and is rendered from the per-pixel min/max envelope so long
 * recordings never require transferring every raw sample to the renderer.
 */
export function drawDicomWaveforms(
  ctx: CanvasRenderingContext2D,
  params: DicomWaveformDrawParams
): DicomWaveformDrawLayout {
  const dpr = Number.isFinite(params.dpr) && params.dpr > 0 ? params.dpr : 1
  const layoutBase = computeDicomWaveformLayout({
    width: params.width,
    channels: params.channels,
    t0: params.t0,
    t1: params.t1,
    annotations: params.annotations,
    ...(params.rowHeight !== undefined ? { rowHeight: params.rowHeight } : {}),
    ...(params.labelWidth !== undefined ? { labelWidth: params.labelWidth } : {})
  })
  const layout: DicomWaveformDrawLayout = {
    ...layoutBase,
    backingWidth: Math.max(1, Math.round(params.width * dpr)),
    backingHeight: Math.max(1, Math.round(params.height * dpr))
  }
  const { width, height } = params
  const context = ctx as unknown as Record<string, unknown>
  const call = (name: string, ...args: unknown[]): void => {
    const fn = context[name]
    if (typeof fn === 'function') (fn as (...a: unknown[]) => void).apply(ctx, args)
  }

  call('save')
  if (typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  call('clearRect', 0, 0, width, height)
  ;(ctx as unknown as { fillStyle: string }).fillStyle = '#0b1117'
  ctx.fillRect(0, 0, width, height)

  const selected = params.selectedChannelIndex ?? null
  if (selected !== null) {
    for (const row of layout.rows) {
      if (row.channelIndex !== selected) continue
      ;(ctx as unknown as { fillStyle: string }).fillStyle = 'rgba(108, 199, 255, 0.08)'
      ctx.fillRect(0, row.top, width, layout.rowHeight)
    }
  }

  const span = Math.max(1e-9, params.t1 - params.t0)
  const step = pickTimeStep(span)
  const firstTick = Math.ceil((params.t0 - 1e-9) / step) * step
  if (span > 0) {
    ;(ctx as unknown as { font: string }).font = '10px sans-serif'
    ;(ctx as unknown as { textBaseline: string }).textBaseline = 'top'
    for (let tick = firstTick; tick <= params.t1 + 1e-9; tick += step) {
      const ratio = clamp((tick - params.t0) / span, 0, 1)
      const x = layout.plotLeft + ratio * layout.plotWidth
      ;(ctx as unknown as { strokeStyle: string }).strokeStyle = '#16222e'
      ;(ctx as unknown as { lineWidth: number }).lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x, DICOM_WAVEFORM_TOP_PADDING)
      ctx.lineTo(x, height - DICOM_WAVEFORM_BOTTOM_PADDING)
      ctx.stroke()
      ;(ctx as unknown as { fillStyle: string }).fillStyle = '#6f879b'
      const label = formatTickLabel(tick, step)
      const estimated = Math.max(20, label.length * 6)
      const textX = clamp(x + 2, layout.plotLeft, Math.max(layout.plotLeft, width - estimated - 2))
      ctx.fillText(label, textX, 2)
    }
  }

  const rowHeight = layout.rowHeight
  const amplitude = Number.isFinite(params.amplitude) && params.amplitude > 0 ? params.amplitude : 50
  const scale = (rowHeight * 0.36) / amplitude
  const columns = Math.max(1, params.envelopeWidthPx)

  for (const row of layout.rows) {
    ;(ctx as unknown as { strokeStyle: string }).strokeStyle = '#1e2c3a'
    ;(ctx as unknown as { lineWidth: number }).lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(layout.plotLeft, row.baseline)
    ctx.lineTo(layout.plotLeft + layout.plotWidth, row.baseline)
    ctx.stroke()

    ;(ctx as unknown as { strokeStyle: string }).strokeStyle = '#16222e'
    ctx.beginPath()
    ctx.moveTo(0, row.bottom)
    ctx.lineTo(width, row.bottom)
    ctx.stroke()

    const isSelected = selected !== null && row.channelIndex === selected
    ;(ctx as unknown as { fillStyle: string }).fillStyle = isSelected ? '#9bd8ff' : '#d7e3ee'
    ;(ctx as unknown as { font: string }).font = '12px sans-serif'
    ;(ctx as unknown as { textBaseline: string }).textBaseline = 'middle'
    ctx.fillText(row.label, 8, row.baseline)

    const data = params.channels[row.rowIndex]
    if (!data || data.points.length === 0) continue
    call('save')
    ctx.beginPath()
    ctx.rect(layout.plotLeft, row.top, layout.plotWidth, rowHeight)
    ctx.clip()
    ;(ctx as unknown as { strokeStyle: string }).strokeStyle = row.color
    ;(ctx as unknown as { lineWidth: number }).lineWidth = 1
    ctx.beginPath()
    for (const point of data.points) {
      if (!Number.isFinite(point.x) || !Number.isFinite(point.min) || !Number.isFinite(point.max)) continue
      const x = layout.plotLeft + ((point.x + 0.5) / columns) * layout.plotWidth
      if (x < layout.plotLeft - 0.5 || x > layout.plotLeft + layout.plotWidth + 0.5) continue
      const yMax = row.baseline - point.max * scale
      const yMin = row.baseline - point.min * scale
      ctx.moveTo(x, yMax)
      ctx.lineTo(x, yMin)
    }
    ctx.stroke()
    call('restore')
  }

  for (const mark of layout.annotations) {
    if (mark.durationSec > 0) {
      const endRatio = clamp(
        (mark.onsetSec + mark.durationSec - params.t0) / span,
        0,
        1
      )
      const xEnd = layout.plotLeft + endRatio * layout.plotWidth
      if (xEnd > mark.x) {
        ;(ctx as unknown as { fillStyle: string }).fillStyle = 'rgba(255, 180, 84, 0.08)'
        ctx.fillRect(mark.x, DICOM_WAVEFORM_TOP_PADDING, xEnd - mark.x, height - DICOM_WAVEFORM_TOP_PADDING - DICOM_WAVEFORM_BOTTOM_PADDING)
      }
    }
    ;(ctx as unknown as { strokeStyle: string }).strokeStyle = '#ffb454'
    ;(ctx as unknown as { lineWidth: number }).lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(mark.x, DICOM_WAVEFORM_TOP_PADDING)
    ctx.lineTo(mark.x, height - DICOM_WAVEFORM_BOTTOM_PADDING)
    ctx.stroke()
    ;(ctx as unknown as { fillStyle: string }).fillStyle = '#ffb454'
    ;(ctx as unknown as { font: string }).font = '10px sans-serif'
    ;(ctx as unknown as { textBaseline: string }).textBaseline = 'top'
    const estimated = Math.max(24, mark.label.length * 6)
    const textX = clamp(
      mark.x + 4,
      layout.plotLeft,
      Math.max(layout.plotLeft, width - estimated - 4)
    )
    ctx.fillText(mark.label, textX, 15)
  }

  if (layout.rows.length === 0) {
    ;(ctx as unknown as { fillStyle: string }).fillStyle = '#8aa0b5'
    ;(ctx as unknown as { font: string }).font = '13px sans-serif'
    ;(ctx as unknown as { textBaseline: string }).textBaseline = 'middle'
    ctx.fillText('沒有可見的通道', 16, height / 2)
  }

  call('restore')
  return layout
}

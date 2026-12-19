import type { EegAnnotation, EegChannel } from '../../../shared/types'

export const EEG_ROW_HEIGHT = 64
export const EEG_LABEL_WIDTH = 104
export const EEG_TOP_PADDING = 8
export const EEG_BOTTOM_PADDING = 8
export const EEG_RIGHT_PADDING = 12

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

export interface EegDrawChannel {
  channel: string
  minMax: number[]
}

export interface EegDrawParams {
  width: number
  height: number
  dpr: number
  channels: EegDrawChannel[]
  channelMeta?: EegChannel[]
  t0: number
  t1: number
  amplitudeUv: number
  annotations: EegAnnotation[]
  rowHeight?: number
  labelWidth?: number
}

export interface EegRowLayout {
  name: string
  index: number
  top: number
  bottom: number
  baseline: number
  color: string
}

export interface EegAnnotationMark {
  onset: number
  duration: number
  description: string
  x: number
}

export interface EegDrawLayout {
  rowCount: number
  rowHeight: number
  labelWidth: number
  rows: EegRowLayout[]
  annotations: EegAnnotationMark[]
  plotLeft: number
  plotWidth: number
  backingWidth: number
  backingHeight: number
}

export function eegCanvasHeight(rowCount: number, rowHeight = EEG_ROW_HEIGHT): number {
  if (rowCount <= 0) return 200
  return rowCount * rowHeight + EEG_TOP_PADDING + EEG_BOTTOM_PADDING
}

export function computeEegLayout(params: {
  width: number
  rowCount: number
  channelNames: string[]
  t0: number
  t1: number
  annotations: EegAnnotation[]
  rowHeight?: number
  labelWidth?: number
}): Omit<EegDrawLayout, 'backingWidth' | 'backingHeight'> {
  const rowHeight = params.rowHeight ?? EEG_ROW_HEIGHT
  const labelWidth = params.labelWidth ?? EEG_LABEL_WIDTH
  const width = Math.max(1, params.width)
  const plotLeft = labelWidth
  const plotWidth = Math.max(1, width - labelWidth - EEG_RIGHT_PADDING)
  const span = params.t1 - params.t0
  const rows: EegRowLayout[] = []
  for (let i = 0; i < params.rowCount; i++) {
    const top = EEG_TOP_PADDING + i * rowHeight
    const bottom = top + rowHeight
    rows.push({
      name: params.channelNames[i] ?? `ch${i + 1}`,
      index: i,
      top,
      bottom,
      baseline: top + rowHeight / 2,
      color: CHANNEL_COLORS[i % CHANNEL_COLORS.length] as string
    })
  }
  const annotations: EegAnnotationMark[] = []
  if (span > 0) {
    for (const annotation of params.annotations) {
      if (annotation.onset < params.t0 || annotation.onset > params.t1) continue
      const ratio = (annotation.onset - params.t0) / span
      const x = plotLeft + Math.min(1, Math.max(0, ratio)) * plotWidth
      annotations.push({
        onset: annotation.onset,
        duration: annotation.duration,
        description: annotation.description,
        x
      })
    }
  }
  return { rowCount: params.rowCount, rowHeight, labelWidth, rows, annotations, plotLeft, plotWidth }
}

/**
 * Draw all visible EEG channels onto a 2D canvas context using the min/max
 * envelope data returned by the sidecar (2 values per pixel column).
 * Returns the computed layout so callers/tests can inspect rows and markers.
 */
export function drawEegWaveforms(
  ctx: CanvasRenderingContext2D,
  params: EegDrawParams
): EegDrawLayout {
  const dpr = Number.isFinite(params.dpr) && params.dpr > 0 ? params.dpr : 1
  const layoutBase = computeEegLayout({
    width: params.width,
    rowCount: params.channels.length,
    channelNames: params.channels.map((c) => c.channel),
    t0: params.t0,
    t1: params.t1,
    annotations: params.annotations,
    ...(params.rowHeight !== undefined ? { rowHeight: params.rowHeight } : {}),
    ...(params.labelWidth !== undefined ? { labelWidth: params.labelWidth } : {})
  })
  const layout: EegDrawLayout = {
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
  call('fillStyle', '#0b1117')
  // fillStyle is a property, not a method; assign directly.
  ;(ctx as unknown as { fillStyle: string }).fillStyle = '#0b1117'
  ctx.fillRect(0, 0, width, height)

  const rowHeight = layout.rowHeight
  const scale = (rowHeight * 0.36) / Math.max(1e-6, params.amplitudeUv)
  const colorList = layout.rows.map((r) => r.color)

  for (const row of layout.rows) {
    ;(ctx as unknown as { strokeStyle: string }).strokeStyle = '#1e2c3a'
    ;(ctx as unknown as { lineWidth: number }).lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(layout.plotLeft, row.baseline)
    ctx.lineTo(width - EEG_RIGHT_PADDING, row.baseline)
    ctx.stroke()

    ;(ctx as unknown as { strokeStyle: string }).strokeStyle = '#16222e'
    ctx.beginPath()
    ctx.moveTo(0, row.bottom)
    ctx.lineTo(width, row.bottom)
    ctx.stroke()

    ;(ctx as unknown as { fillStyle: string }).fillStyle = '#d7e3ee'
    ;(ctx as unknown as { font: string }).font = '12px sans-serif'
    ;(ctx as unknown as { textBaseline: string }).textBaseline = 'middle'
    ctx.fillText(row.name, 8, row.baseline)

    const data = params.channels[row.index]
    if (!data || data.minMax.length < 2) continue
    const columns = Math.floor(data.minMax.length / 2)
    if (columns <= 0) continue

    call('save')
    ctx.beginPath()
    ctx.rect(layout.plotLeft, row.top, layout.plotWidth, rowHeight)
    ctx.clip()
    ;(ctx as unknown as { strokeStyle: string }).strokeStyle = colorList[row.index] ?? '#6cc7ff'
    ;(ctx as unknown as { lineWidth: number }).lineWidth = 1
    ctx.beginPath()
    for (let col = 0; col < columns; col++) {
      const minRaw = data.minMax[col * 2]
      const maxRaw = data.minMax[col * 2 + 1]
      const min = Number.isFinite(minRaw) ? (minRaw as number) : 0
      const max = Number.isFinite(maxRaw) ? (maxRaw as number) : 0
      const x = layout.plotLeft + ((col + 0.5) / columns) * layout.plotWidth
      const yMax = row.baseline - max * scale
      const yMin = row.baseline - min * scale
      ctx.moveTo(x, yMax)
      ctx.lineTo(x, yMin)
    }
    ctx.stroke()
    call('restore')
  }

  // Annotations: vertical lines plus description labels.
  const labelFont = 11
  ;(ctx as unknown as { font: string }).font = `${labelFont}px sans-serif`
  ;(ctx as unknown as { textBaseline: string }).textBaseline = 'top'
  for (const mark of layout.annotations) {
    ;(ctx as unknown as { strokeStyle: string }).strokeStyle = '#ffb454'
    ;(ctx as unknown as { lineWidth: number }).lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(mark.x, EEG_TOP_PADDING)
    ctx.lineTo(mark.x, height - EEG_BOTTOM_PADDING)
    ctx.stroke()
    ;(ctx as unknown as { fillStyle: string }).fillStyle = '#ffb454'
    const estimated = Math.max(24, mark.description.length * 7)
    const textX = Math.min(Math.max(layout.plotLeft, mark.x + 4), Math.max(layout.plotLeft, width - estimated - 4))
    ctx.fillText(mark.description, textX, EEG_TOP_PADDING + 2)
  }

  if (layout.rows.length === 0) {
    ;(ctx as unknown as { fillStyle: string }).fillStyle = '#8aa0b5'
    ;(ctx as unknown as { font: string }).font = '13px sans-serif'
    ctx.fillText('沒有可見的通道', 16, height / 2)
  }

  call('restore')
  return layout
}

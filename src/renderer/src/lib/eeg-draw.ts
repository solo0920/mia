import type { EegAnnotation, EegChannel } from '../../../shared/types'

export const EEG_ROW_HEIGHT = 64
export const EEG_LABEL_WIDTH = 64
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
  patternOverlay?: EegPatternOverlayInput | null
}

export interface EegPlotMetrics {
  width: number
  plotLeft: number
  plotWidth: number
  plotRight: number
}

export function computeEegPlotMetrics(
  width: number,
  labelWidth = EEG_LABEL_WIDTH
): EegPlotMetrics {
  const safeWidth = Math.max(1, width)
  const plotLeft = labelWidth
  const plotWidth = Math.max(1, safeWidth - labelWidth - EEG_RIGHT_PADDING)
  return {
    width: safeWidth,
    plotLeft,
    plotWidth,
    plotRight: plotLeft + plotWidth
  }
}

export function eegTimeToX(
  time: number,
  t0: number,
  t1: number,
  plotLeft: number,
  plotWidth: number
): number {
  const span = t1 - t0
  if (!(span > 0) || !Number.isFinite(time)) return plotLeft
  const ratio = (time - t0) / span
  return plotLeft + Math.min(1, Math.max(0, ratio)) * plotWidth
}

export const EEG_PATTERN_ARROW_WIDTH = 14
export const EEG_PATTERN_ARROW_GAP = 2
export const EEG_PATTERN_LANE_HEIGHT = 16
export const EEG_PATTERN_RAIL_PADDING = 4

export interface EegPatternOverlayCandidate {
  id: string
  onsetSec: number
  durationSec: number
}

export interface EegPatternOverlayInput {
  candidates: EegPatternOverlayCandidate[]
  selectedCandidateId?: string | null
}

export interface EegPatternOverlayMark {
  candidateId: string
  onsetSec: number
  durationSec: number
  x: number
  width: number
  drawWidth: number
  endX: number
  lane: number
  selected: boolean
}

export interface EegPatternOverlayLayout {
  width: number
  t0: number
  t1: number
  plotLeft: number
  plotWidth: number
  plotRight: number
  marks: EegPatternOverlayMark[]
  selectedLineX: number | null
  laneCount: number
  laneHeight: number
  railPadding: number
  arrowWidth: number
  railHeight: number
}

export function computeEegPatternOverlayLayout(params: {
  width: number
  t0: number
  t1: number
  candidates: EegPatternOverlayCandidate[]
  selectedCandidateId?: string | null
  labelWidth?: number
}): EegPatternOverlayLayout {
  const metrics = computeEegPlotMetrics(params.width, params.labelWidth ?? EEG_LABEL_WIDTH)
  const span = Math.max(0, params.t1 - params.t0)
  const selectedCandidateId = params.selectedCandidateId ?? null
  const visible = params.candidates
    .map((candidate, order) => ({ candidate, order }))
    .filter(({ candidate }) => {
      if (!Number.isFinite(candidate.onsetSec)) return false
      if (candidate.onsetSec < params.t0 || candidate.onsetSec > params.t1) return false
      return true
    })
    .sort((a, b) => {
      if (a.candidate.onsetSec !== b.candidate.onsetSec) {
        return a.candidate.onsetSec - b.candidate.onsetSec
      }
      return a.order - b.order
    })

  const laneLastX: number[] = []
  const assigned = visible.map(({ candidate, order }) => {
    const x = eegTimeToX(
      candidate.onsetSec,
      params.t0,
      params.t1,
      metrics.plotLeft,
      metrics.plotWidth
    )
    const duration =
      Number.isFinite(candidate.durationSec) && candidate.durationSec > 0
        ? candidate.durationSec
        : 0
    const endX =
      duration > 0 && span > 0
        ? eegTimeToX(
            candidate.onsetSec + duration,
            params.t0,
            params.t1,
            metrics.plotLeft,
            metrics.plotWidth
          )
        : x
    const width = Math.max(0, endX - x)
    let lane = laneLastX.findIndex(
      (lastX) => x - lastX >= EEG_PATTERN_ARROW_WIDTH + EEG_PATTERN_ARROW_GAP
    )
    if (lane < 0) {
      lane = laneLastX.length
      laneLastX.push(x)
    } else {
      laneLastX[lane] = x
    }
    return {
      order,
      mark: {
        candidateId: candidate.id,
        onsetSec: candidate.onsetSec,
        durationSec: duration,
        x,
        width,
        drawWidth: Math.max(2, width),
        endX,
        lane,
        selected: selectedCandidateId !== null && candidate.id === selectedCandidateId
      } satisfies EegPatternOverlayMark
    }
  })

  assigned.sort((a, b) => a.order - b.order)
  const marks = assigned.map((entry) => entry.mark)
  const selectedMark = marks.find((mark) => mark.selected) ?? null
  const laneCount = laneLastX.length
  return {
    width: metrics.width,
    t0: params.t0,
    t1: params.t1,
    plotLeft: metrics.plotLeft,
    plotWidth: metrics.plotWidth,
    plotRight: metrics.plotRight,
    marks,
    selectedLineX: selectedMark ? selectedMark.x : null,
    laneCount,
    laneHeight: EEG_PATTERN_LANE_HEIGHT,
    railPadding: EEG_PATTERN_RAIL_PADDING,
    arrowWidth: EEG_PATTERN_ARROW_WIDTH,
    railHeight:
      laneCount > 0
        ? EEG_PATTERN_RAIL_PADDING * 2 + laneCount * EEG_PATTERN_LANE_HEIGHT
        : 0
  }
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
  patternOverlay: EegPatternOverlayLayout | null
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
}): Omit<EegDrawLayout, 'backingWidth' | 'backingHeight' | 'patternOverlay'> {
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
      const x = eegTimeToX(annotation.onset, params.t0, params.t1, plotLeft, plotWidth)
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
    backingHeight: Math.max(1, Math.round(params.height * dpr)),
    patternOverlay: params.patternOverlay
      ? computeEegPatternOverlayLayout({
          width: params.width,
          t0: params.t0,
          t1: params.t1,
          candidates: params.patternOverlay.candidates,
          selectedCandidateId: params.patternOverlay.selectedCandidateId ?? null,
          ...(params.labelWidth !== undefined ? { labelWidth: params.labelWidth } : {})
        })
      : null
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

  // Pattern search overlay blocks: translucent duration intervals clipped to the plot area.
  if (layout.patternOverlay && layout.patternOverlay.marks.length > 0) {
    const overlay = layout.patternOverlay
    const overlayTop = EEG_TOP_PADDING
    const overlayBottom = Math.max(overlayTop + 1, height - EEG_BOTTOM_PADDING)
    call('save')
    ctx.beginPath()
    ctx.rect(overlay.plotLeft, overlayTop, overlay.plotWidth, overlayBottom - overlayTop)
    ctx.clip()
    for (const mark of overlay.marks) {
      ;(ctx as unknown as { fillStyle: string }).fillStyle = mark.selected
        ? 'rgba(255, 180, 84, 0.22)'
        : 'rgba(108, 199, 255, 0.16)'
      ctx.fillRect(mark.x, overlayTop, mark.drawWidth, overlayBottom - overlayTop)
    }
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

  if (layout.patternOverlay && layout.patternOverlay.selectedLineX !== null) {
    const x = layout.patternOverlay.selectedLineX
    call('save')
    ;(ctx as unknown as { strokeStyle: string }).strokeStyle = '#ffb454'
    ;(ctx as unknown as { lineWidth: number }).lineWidth = 2
    call('setLineDash', [6, 4])
    ctx.beginPath()
    ctx.moveTo(x, EEG_TOP_PADDING)
    ctx.lineTo(x, height - EEG_BOTTOM_PADDING)
    ctx.stroke()
    call('setLineDash', [])
    call('restore')
  }

  if (layout.rows.length === 0) {
    ;(ctx as unknown as { fillStyle: string }).fillStyle = '#8aa0b5'
    ;(ctx as unknown as { font: string }).font = '13px sans-serif'
    ctx.fillText('沒有可見的通道', 16, height / 2)
  }

  call('restore')
  return layout
}

// ---------------------------------------------------------------------------
// Live streaming waveform drawing (sample-index / sampling-rate time axis)
// ---------------------------------------------------------------------------

export interface EegStreamDrawGap {
  afterSequence: number | null
  beforeSequence: number
  missingCount: number
}

export interface EegStreamDrawParams {
  width: number
  height: number
  dpr: number
  chunks: import('../../../shared/types').EegStreamChunkEvent[]
  channelNames: string[]
  samplingRate: number
  windowSec: number
  amplitudeUv: number
  gaps?: EegStreamDrawGap[]
  rowHeight?: number
  labelWidth?: number
}

export interface EegStreamDrawResult {
  layout: EegDrawLayout
  t0: number
  t1: number
  windowStartSample: number
  windowEndSample: number
  gapMarkers: Array<{
    x: number
    afterSequence: number | null
    beforeSequence: number
    missingCount: number
  }>
  strokeSegments: number
  drawnChunks: number
}

const STREAM_CHANNEL_COLORS = [
  '#6cc7ff',
  '#7be0a8',
  '#ffd166',
  '#ff8fa3',
  '#c7a4ff',
  '#72e4e4',
  '#f5a65b',
  '#9be564'
]

export function drawEegStreamWaveforms(
  ctx: CanvasRenderingContext2D,
  params: EegStreamDrawParams
): EegStreamDrawResult {
  const dpr = Number.isFinite(params.dpr) && params.dpr > 0 ? params.dpr : 1
  const samplingRate = Number.isFinite(params.samplingRate) && params.samplingRate > 0 ? params.samplingRate : 256
  const windowSec = Number.isFinite(params.windowSec) && params.windowSec > 0 ? params.windowSec : 4
  const amplitudeUv = Number.isFinite(params.amplitudeUv) && params.amplitudeUv > 0 ? params.amplitudeUv : 20
  const chunks = [...params.chunks].sort((a, b) => a.sequence - b.sequence)
  let latestEnd = 0
  for (const chunk of chunks) {
    latestEnd = Math.max(latestEnd, chunk.first_sample_index + chunk.sample_count)
  }
  const windowSamples = Math.round(windowSec * samplingRate)
  const windowEndSample = latestEnd
  const windowStartSample = Math.max(0, windowEndSample - windowSamples)
  const t0 = windowStartSample / samplingRate
  const t1 = Math.max(t0 + 1 / samplingRate, windowEndSample / samplingRate || t0 + windowSec)
  const channelNames =
    params.channelNames.length > 0
      ? params.channelNames
      : chunks[0]?.channels ?? []
  const layoutBase = computeEegLayout({
    width: params.width,
    rowCount: channelNames.length,
    channelNames,
    t0,
    t1,
    annotations: [],
    ...(params.rowHeight !== undefined ? { rowHeight: params.rowHeight } : {}),
    ...(params.labelWidth !== undefined ? { labelWidth: params.labelWidth } : {})
  })
  const layout: EegDrawLayout = {
    ...layoutBase,
    backingWidth: Math.max(1, Math.round(params.width * dpr)),
    backingHeight: Math.max(1, Math.round(params.height * dpr)),
    patternOverlay: null
  }
  const context = ctx as unknown as Record<string, unknown>
  const call = (name: string, ...args: unknown[]): void => {
    const fn = context[name]
    if (typeof fn === 'function') (fn as (...a: unknown[]) => void).apply(ctx, args)
  }
  const rowLogicalHeight = layout.rowHeight
  const plotLeft = layout.plotLeft
  const plotWidth = layout.plotWidth
  const right = params.width - EEG_RIGHT_PADDING
  const span = Math.max(1e-9, t1 - t0)

  const xForSample = (sampleIndex: number): number =>
    plotLeft + ((sampleIndex / samplingRate - t0) / span) * plotWidth

  call('save')
  if (typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  call('clearRect', 0, 0, params.width, params.height)
  ;(ctx as unknown as { fillStyle: string }).fillStyle = '#0b1117'
  ctx.fillRect(0, 0, params.width, params.height)

  // Rows, baselines and channel labels (non-overlapping fixed rows).
  for (const row of layout.rows) {
    ;(ctx as unknown as { strokeStyle: string }).strokeStyle = '#1e2c3a'
    ;(ctx as unknown as { lineWidth: number }).lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(plotLeft, row.baseline)
    ctx.lineTo(right, row.baseline)
    ctx.stroke()
    ;(ctx as unknown as { strokeStyle: string }).strokeStyle = '#16222e'
    ctx.beginPath()
    ctx.moveTo(0, row.bottom)
    ctx.lineTo(params.width, row.bottom)
    ctx.stroke()
    ;(ctx as unknown as { fillStyle: string }).fillStyle = '#d7e3ee'
    ;(ctx as unknown as { font: string }).font = '12px sans-serif'
    ;(ctx as unknown as { textBaseline: string }).textBaseline = 'middle'
    ctx.fillText(row.name, 8, row.baseline)
  }

  if (channelNames.length === 0 || chunks.length === 0) {
    ;(ctx as unknown as { fillStyle: string }).fillStyle = '#8aa0b5'
    ;(ctx as unknown as { font: string }).font = '13px sans-serif'
    ctx.fillText('等待即時串流資料…', plotLeft + 12, EEG_TOP_PADDING + rowLogicalHeight / 2)
    call('restore')
    return {
      layout,
      t0,
      t1,
      windowStartSample,
      windowEndSample,
      gapMarkers: [],
      strokeSegments: 0,
      drawnChunks: 0
    }
  }

  // Collect gap markers: prefer explicit gap metadata, also detect sequence or
  // sample-index discontinuities between accepted chunks.
  const gapMap = new Map<number, EegStreamDrawGap>()
  for (const gap of params.gaps ?? []) {
    gapMap.set(gap.beforeSequence, gap)
  }
  for (let i = 1; i < chunks.length; i++) {
    const prev = chunks[i - 1]!
    const current = chunks[i]!
    const prevEnd = prev.first_sample_index + prev.sample_count
    if (current.sequence !== prev.sequence + 1 || current.first_sample_index !== prevEnd) {
      if (!gapMap.has(current.sequence)) {
        gapMap.set(current.sequence, {
          afterSequence: prev.sequence,
          beforeSequence: current.sequence,
          missingCount: Math.max(0, current.sequence - prev.sequence - 1)
        })
      }
    }
  }
  const gapMarkers: EegStreamDrawResult['gapMarkers'] = []
  const chunkBySequence = new Map<number, (typeof chunks)[number]>()
  for (const chunk of chunks) chunkBySequence.set(chunk.sequence, chunk)
  for (const gap of [...gapMap.values()].sort(
    (a, b) => a.beforeSequence - b.beforeSequence
  )) {
    const target = chunkBySequence.get(gap.beforeSequence)
    if (!target) continue
    const x = xForSample(target.first_sample_index)
    if (x < plotLeft - 1 || x > right + 1) continue
    gapMarkers.push({
      x,
      afterSequence: gap.afterSequence,
      beforeSequence: gap.beforeSequence,
      missingCount: gap.missingCount
    })
  }

  let strokeSegments = 0
  const drawnChunks = chunks.filter((chunk) => {
    const chunkEnd = chunk.first_sample_index + chunk.sample_count
    return chunkEnd > windowStartSample && chunk.first_sample_index < windowEndSample
  }).length
  const scale = (rowLogicalHeight * 0.36) / amplitudeUv

  for (const row of layout.rows) {
    const channelIndex = row.index
    const color = STREAM_CHANNEL_COLORS[channelIndex % STREAM_CHANNEL_COLORS.length] as string
    call('save')
    ctx.beginPath()
    ctx.rect(plotLeft, row.top, plotWidth, rowLogicalHeight)
    ctx.clip()
    ;(ctx as unknown as { strokeStyle: string }).strokeStyle = color
    ;(ctx as unknown as { lineWidth: number }).lineWidth = 1

    let hasPoint = false
    ctx.beginPath()
    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[idx]!
      const prevChunk = idx > 0 ? chunks[idx - 1] : undefined
      const channelSamples = chunk.samples[channelIndex]
      if (!channelSamples) continue
      const chunkEnd = chunk.first_sample_index + chunk.sample_count
      if (chunkEnd <= windowStartSample || chunk.first_sample_index >= windowEndSample) continue
      const explicitGap = gapMap.get(chunk.sequence)
      const discontinuity =
        prevChunk !== undefined &&
        (chunk.sequence !== prevChunk.sequence + 1 ||
          chunk.first_sample_index !== prevChunk.first_sample_index + prevChunk.sample_count)
      const shouldBreak =
        hasPoint &&
        (Boolean(explicitGap) ||
          discontinuity ||
          (explicitGap?.afterSequence !== undefined &&
            explicitGap?.afterSequence !== null &&
            prevChunk !== undefined &&
            explicitGap.afterSequence !== prevChunk.sequence))
      if (shouldBreak) {
        ctx.stroke()
        strokeSegments++
        ctx.beginPath()
        hasPoint = false
      }
      for (let i = 0; i < channelSamples.length; i++) {
        const sampleIndex = chunk.first_sample_index + i
        if (sampleIndex < windowStartSample || sampleIndex >= windowEndSample) continue
        const value = channelSamples[i]
        if (typeof value !== 'number' || !Number.isFinite(value)) continue
        const x = xForSample(sampleIndex)
        const y = row.baseline - value * scale
        if (!hasPoint) {
          ctx.moveTo(x, y)
          hasPoint = true
        } else {
          ctx.lineTo(x, y)
        }
      }
    }
    if (hasPoint) {
      ctx.stroke()
      strokeSegments++
    }
    call('restore')
  }

  // Gap markers across all rows.
  for (const marker of gapMarkers) {
    ;(ctx as unknown as { strokeStyle: string }).strokeStyle = '#ffb454'
    ;(ctx as unknown as { lineWidth: number }).lineWidth = 1
    call('setLineDash', [4, 4])
    ctx.beginPath()
    ctx.moveTo(marker.x, EEG_TOP_PADDING)
    ctx.lineTo(marker.x, params.height - EEG_BOTTOM_PADDING)
    ctx.stroke()
    call('setLineDash', [])
    ;(ctx as unknown as { fillStyle: string }).fillStyle = '#ffb454'
    ;(ctx as unknown as { font: string }).font = '11px sans-serif'
    ;(ctx as unknown as { textBaseline: string }).textBaseline = 'top'
    const labelX = Math.min(right - 28, Math.max(plotLeft, marker.x + 3))
    ctx.fillText('缺口', labelX, EEG_TOP_PADDING + 2)
  }

  call('restore')
  return {
    layout,
    t0,
    t1,
    windowStartSample,
    windowEndSample,
    gapMarkers,
    strokeSegments,
    drawnChunks
  }
}

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { EegMetadata } from '../../../shared/types'
import {
  drawEegWaveforms,
  eegCanvasHeight,
  EEG_TOP_PADDING,
  type EegPatternOverlayInput
} from '../lib/eeg-draw'
import { eegChannelTooltip } from '../lib/eeg-channel-info'
import { getMia } from '../lib/mia'
import { EegPatternSearchBar } from '../components/EegPatternSearchBar'
import { EegPatternArrowRail } from '../components/EegPatternArrowRail'
import {
  EEG_AMPLITUDE_MAX,
  EEG_AMPLITUDE_MIN,
  EEG_AMPLITUDE_STEP,
  EEG_MAX_ROW_HEIGHT,
  EEG_MAX_WINDOW_SEC,
  EEG_MIN_ROW_HEIGHT,
  EEG_MIN_WINDOW_SEC,
  useEegStore,
  visibleChannelNames
} from '../store/eeg-store'

const FALLBACK_WIDTH = 800
const ROW_BOUNDARY_HIT_PX = 6

function measureWidth(el: HTMLElement | null): number {
  if (!el) return FALLBACK_WIDTH
  let width = 0
  try {
    // Measure the content box so borders and any vertical scrollbar are excluded;
    // otherwise the canvas is wider than its scroll container and always shows a
    // horizontal scrollbar.
    width = Math.floor(el.clientWidth)
    if (width <= 0) {
      const rect = el.getBoundingClientRect()
      const style = typeof window !== 'undefined' ? window.getComputedStyle(el) : null
      const borderLeft = Number.parseFloat(style?.borderLeftWidth ?? '0') || 0
      const borderRight = Number.parseFloat(style?.borderRightWidth ?? '0') || 0
      width = Math.floor(rect.width - borderLeft - borderRight)
    }
  } catch {
    width = 0
  }
  return width > 0 ? width : FALLBACK_WIDTH
}

export function EegViewer({
  meta,
  active = true,
  showPatternSearch = true
}: {
  meta: EegMetadata
  active?: boolean
  showPatternSearch?: boolean
}): React.JSX.Element {
  const visibleChannels = useEegStore((s) => s.visibleChannels)
  const t0 = useEegStore((s) => s.t0)
  const windowSec = useEegStore((s) => s.windowSec)
  const amplitudeUv = useEegStore((s) => s.amplitudeUv)
  const rowHeight = useEegStore((s) => s.rowHeight)
  const signal = useEegStore((s) => s.signal)
  const signalError = useEegStore((s) => s.signalError)
  const signalLoading = useEegStore((s) => s.signalLoading)
  const requestSignal = useEegStore((s) => s.requestSignal)
  const setT0 = useEegStore((s) => s.setT0)
  const setWindowSec = useEegStore((s) => s.setWindowSec)
  const setAmplitudeUv = useEegStore((s) => s.setAmplitudeUv)
  const setRowHeight = useEegStore((s) => s.setRowHeight)
  const pan = useEegStore((s) => s.pan)
  const jumpStart = useEegStore((s) => s.jumpStart)
  const jumpEnd = useEegStore((s) => s.jumpEnd)
  const zoomIn = useEegStore((s) => s.zoomIn)
  const zoomOut = useEegStore((s) => s.zoomOut)
  const selectedPattern = useEegStore((s) => s.selectedPattern)
  const selectPattern = useEegStore((s) => s.selectPattern)
  const patternResult = useEegStore((s) => s.patternResultForFile(meta.fileId))
  const patternOverlayVisible = useEegStore((s) => s.patternOverlayVisible)
  const setPatternOverlayVisible = useEegStore((s) => s.setPatternOverlayVisible)

  const wrapperRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [widthPx, setWidthPx] = useState(FALLBACK_WIDTH)
  const lastMeasuredRef = useRef<number | null>(null)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startT0: number
    width: number
    windowSec: number
  } | null>(null)
  const resizeRef = useRef<{
    pointerId: number
    startY: number
    startRowHeight: number
  } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [hoverBoundary, setHoverBoundary] = useState(false)
  const [hoveredChannel, setHoveredChannel] = useState<string | null>(null)

  const visibleNames = useMemo(
    () => visibleChannelNames(meta, visibleChannels),
    [meta, visibleChannels]
  )
  const activePatternKind = selectedPattern?.kind ?? null
  const activePatternGroup = useMemo(() => {
    if (!patternResult || !activePatternKind) return null
    return patternResult.results.find((group) => group.kind === activePatternKind) ?? null
  }, [patternResult, activePatternKind])
  const patternOverlay = useMemo<EegPatternOverlayInput | null>(() => {
    if (!activePatternGroup || activePatternGroup.candidates.length === 0) return null
    return {
      candidates: activePatternGroup.candidates,
      selectedCandidateId: selectedPattern?.candidateId ?? null
    }
  }, [activePatternGroup, selectedPattern?.candidateId])
  const visiblePatternOverlay = patternOverlayVisible ? patternOverlay : null
  const visibleKey = visibleNames.join('\u0001')
  const t1 = Math.min(meta.durationSec, t0 + windowSec)
  const maxWindow = Math.max(0.01, Math.min(EEG_MAX_WINDOW_SEC, meta.durationSec))
  const minWindow = Math.min(EEG_MIN_WINDOW_SEC, maxWindow)
  const maxT0 = Math.max(0, meta.durationSec - windowSec)

  // Measure available canvas width (and keep it in sync with resizes) only while visible.
  useLayoutEffect(() => {
    if (!active) {
      lastMeasuredRef.current = null
      return
    }
    const el = wrapperRef.current
    const update = (): void => {
      if (!active) return
      const next = measureWidth(el)
      lastMeasuredRef.current = next
      setWidthPx(next)
    }
    update()
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && el) {
      observer = new ResizeObserver(() => {
        if (active) update()
      })
      observer.observe(el)
    }
    window.addEventListener('resize', update)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [active])

  // Fetch min/max envelope data whenever the visible range or channels change.
  useEffect(() => {
    if (!active) return
    if (lastMeasuredRef.current === null || widthPx !== lastMeasuredRef.current) return
    void requestSignal(widthPx)
  }, [active, requestSignal, meta.fileId, visibleKey, t0, windowSec, widthPx])

  const visibleRows = useMemo(() => {
    const byName = new Map<string, number[]>()
    if (signal && signal.fileId === meta.fileId) {
      for (const channel of signal.channels) byName.set(channel.channel, channel.minMax)
    }
    return visibleNames.map((name) => ({ channel: name, minMax: byName.get(name) ?? [] }))
  }, [meta.fileId, visibleNames, signal])

  const canvasHeight = eegCanvasHeight(visibleRows.length, rowHeight)

  const hitsRowBoundary = (y: number): boolean => {
    if (visibleRows.length < 2) return false
    // Only the separators between channel rows are draggable; dragging any one
    // of them changes the row height of every channel together.
    for (let i = 1; i < visibleRows.length; i++) {
      const boundary = EEG_TOP_PADDING + i * rowHeight
      if (Math.abs(y - boundary) <= ROW_BOUNDARY_HIT_PX) return true
    }
    return false
  }

  const canvasPointY = (e: React.PointerEvent<HTMLCanvasElement>): number => {
    const rect = e.currentTarget.getBoundingClientRect()
    const scaleY = rect.height > 0 ? canvasHeight / rect.height : 1
    return (e.clientY - rect.top) * scaleY
  }

  const channelAtCanvasY = (y: number): string | null => {
    if (visibleRows.length === 0) return null
    const index = Math.floor((y - EEG_TOP_PADDING) / rowHeight)
    if (index < 0 || index >= visibleRows.length) return null
    return visibleRows[index]?.channel ?? null
  }

  const hoveredChannelInfo = hoveredChannel
    ? meta.channels.find((channel) => channel.name === hoveredChannel) ?? null
    : null
  const canvasTooltip = hoveredChannel
    ? `${eegChannelTooltip(hoveredChannel, hoveredChannelInfo?.type, hoveredChannelInfo?.unit)}；拖曳波形可左右平移時間位置，拖曳列邊界可調整通道列高`
    : 'EEG 波形畫布：每列為一個通道的 min/max 波形包封；移到不同通道列可查看該通道說明；拖曳列邊界可調整所有通道列高，拖曳波形可左右平移時間位置'

  useEffect(() => {
    if (!active) return
    if (lastMeasuredRef.current === null || widthPx !== lastMeasuredRef.current) return
    const canvas = canvasRef.current
    if (!canvas) return
    const dpr = typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1
    canvas.width = Math.max(1, Math.round(widthPx * dpr))
    canvas.height = Math.max(1, Math.round(canvasHeight * dpr))
    canvas.style.width = `${widthPx}px`
    canvas.style.height = `${canvasHeight}px`
    let ctx: CanvasRenderingContext2D | null = null
    try {
      ctx = canvas.getContext?.('2d') ?? null
    } catch {
      ctx = null
    }
    if (!ctx) return
    drawEegWaveforms(ctx, {
      width: widthPx,
      height: canvasHeight,
      dpr,
      channels: visibleRows,
      channelMeta: meta.channels,
      t0,
      t1: Math.max(t0 + 0.001, t1),
      amplitudeUv,
      annotations: meta.annotations,
      rowHeight,
      ...(visiblePatternOverlay ? { patternOverlay: visiblePatternOverlay } : {})
    })
  }, [
    active,
    meta,
    visibleRows,
    t0,
    t1,
    amplitudeUv,
    rowHeight,
    widthPx,
    canvasHeight,
    visiblePatternOverlay
  ])

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!active || e.button !== 0) return
    if (hitsRowBoundary(canvasPointY(e))) {
      resizeRef.current = {
        pointerId: e.pointerId,
        startY: e.clientY,
        startRowHeight: rowHeight
      }
      setResizing(true)
      setHoverBoundary(false)
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId)
      } catch {
        /* pointer capture is best-effort */
      }
      return
    }
    const width = Math.max(1, widthPx)
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startT0: t0,
      width,
      windowSec
    }
    setDragging(true)
    setHoverBoundary(false)
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId)
    } catch {
      /* pointer capture is best-effort */
    }
  }

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const resize = resizeRef.current
    if (resize && resize.pointerId === e.pointerId) {
      const rect = e.currentTarget.getBoundingClientRect()
      const scaleY = rect.height > 0 ? canvasHeight / rect.height : 1
      const delta = (e.clientY - resize.startY) * scaleY
      setRowHeight(resize.startRowHeight + delta)
      return
    }
    const drag = dragRef.current
    if (drag && drag.pointerId === e.pointerId) {
      const deltaSec = ((drag.startX - e.clientX) / drag.width) * drag.windowSec
      setT0(drag.startT0 + deltaSec)
      return
    }
    if (!resize && !drag) {
      const y = canvasPointY(e)
      const next = hitsRowBoundary(y)
      setHoverBoundary((prev) => (prev === next ? prev : next))
      const nextChannel = next ? null : channelAtCanvasY(y)
      setHoveredChannel((prev) => (prev === nextChannel ? prev : nextChannel))
    }
  }

  const handleCanvasPointerEnd = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const resize = resizeRef.current
    const drag = dragRef.current
    const endedResize = resize !== null && resize.pointerId === e.pointerId
    const endedDrag = drag !== null && drag.pointerId === e.pointerId
    if (!endedResize && !endedDrag) return
    if (endedResize) {
      resizeRef.current = null
      setResizing(false)
    }
    if (endedDrag) {
      dragRef.current = null
      setDragging(false)
    }
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture?.(e.pointerId)
      }
    } catch {
      /* ignore */
    }
  }

  const handleCanvasPointerLeave = (): void => {
    if (!dragRef.current && !resizeRef.current) {
      setHoverBoundary(false)
      setHoveredChannel(null)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!active) return
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      pan(-windowSec * 0.1)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      pan(windowSec * 0.1)
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault()
      zoomIn()
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault()
      zoomOut()
    }
  }

  return (
    <div className="eeg-viewer-wrap">
      <div
        className="eeg-viewer"
        role="region"
        aria-label="EEG 波形檢視器"
        tabIndex={active ? 0 : -1}
        onKeyDown={handleKeyDown}
      >
        <div className="eeg-timeline" role="group" aria-label="時間軸控制">
          <label
            className="field-inline"
            data-tooltip="視窗長度：目前波形畫布顯示的時間範圍（秒）；數值越小時間解析度越高"
          >
            <span>視窗長度（秒）</span>
            <input
              type="number"
              aria-label="視窗長度（秒）"
              min={minWindow}
              max={maxWindow}
              step={0.25}
              value={Number(windowSec.toFixed(3))}
              onChange={(e) => {
                const next = Number(e.target.value)
                if (Number.isFinite(next)) setWindowSec(next)
              }}
            />
          </label>
          <input
            type="range"
            aria-label="視窗長度滑桿"
            min={minWindow}
            max={maxWindow}
            step={0.25}
            value={Math.min(maxWindow, Math.max(minWindow, windowSec))}
            onChange={(e) => setWindowSec(Number(e.target.value))}
          />
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="開頭：將時間位置跳到錄製起點（0 秒）"
            onClick={jumpStart}
          >
            開頭
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="結尾：將時間位置跳到錄製結尾，顯示最後一個時間窗"
            onClick={jumpEnd}
          >
            結尾
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="放大：縮小時間視窗長度，放大波形時間解析度（快捷鍵 +）"
            onClick={zoomIn}
          >
            放大
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="縮小：放大時間視窗長度，顯示更長時間範圍（快捷鍵 -）"
            onClick={zoomOut}
          >
            縮小
          </button>
          <label
            className="field-inline"
            data-tooltip="振幅刻度：每列波形對應的電壓範圍（µV）；數值越小波形看起來越大"
          >
            <span>振幅刻度</span>
            <input
              type="range"
              aria-label="振幅刻度"
              min={EEG_AMPLITUDE_MIN}
              max={EEG_AMPLITUDE_MAX}
              step={EEG_AMPLITUDE_STEP}
              value={Math.min(EEG_AMPLITUDE_MAX, Math.max(EEG_AMPLITUDE_MIN, amplitudeUv))}
              onChange={(e) => setAmplitudeUv(Number(e.target.value))}
            />
            <span className="range-label" aria-label="目前振幅刻度">
              {amplitudeUv} µV
            </span>
          </label>
          <label
            className="field-inline"
            data-tooltip="通道列高：每個 EEG 通道波形列的高度（px）；也可拖曳畫布列邊界調整"
          >
            <span>通道列高</span>
            <input
              type="range"
              aria-label="通道列高"
              min={EEG_MIN_ROW_HEIGHT}
              max={EEG_MAX_ROW_HEIGHT}
              step={1}
              value={rowHeight}
              onChange={(e) => setRowHeight(Number(e.target.value))}
            />
            <span className="range-label" aria-label="目前通道列高">
              {rowHeight} px
            </span>
          </label>
        </div>

        <div className="eeg-position" role="group" aria-label="時間位置控制">
          <label
            className="field-inline"
            data-tooltip="時間位置：目前時間窗的起始秒數；拖曳可平移波形時間軸"
          >
            <span>時間位置（秒）</span>
            <input
              type="range"
              aria-label="時間位置滑桿"
              min={0}
              max={maxT0}
              step={0.05}
              value={Math.min(maxT0, Math.max(0, t0))}
              onChange={(e) => setT0(Number(e.target.value))}
            />
          </label>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="向左平移：將時間窗往前移動目前視窗長度的 10%"
            onClick={() => pan(-windowSec * 0.1)}
          >
            向左平移
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="向右平移：將時間窗往後移動目前視窗長度的 10%"
            onClick={() => pan(windowSec * 0.1)}
          >
            向右平移
          </button>
          <span className="range-label" aria-label="目前時間範圍">
            目前範圍：{t0.toFixed(2)} – {t1.toFixed(2)} 秒 / 總長 {meta.durationSec.toFixed(2)} 秒
          </span>
        </div>

        <div className="eeg-meta-line">
          <span className="muted small">
            振幅刻度：{amplitudeUv} µV · 取樣率 {meta.sfreq} Hz · 每列 {rowHeight}px
          </span>
          <span className="eeg-meta-actions">
            {patternOverlay ? (
              <button
                type="button"
                className="btn btn-small eeg-pattern-layer-toggle"
                aria-pressed={patternOverlayVisible}
                data-tooltip="搜尋圖層：在波形畫布上疊加／隱藏異常波形候選箭頭與區塊（不修改原始訊號）"
                onClick={() => setPatternOverlayVisible(!patternOverlayVisible)}
              >
                {patternOverlayVisible ? '隱藏搜尋圖層' : '顯示搜尋圖層'}
              </button>
            ) : null}
            <span className="muted small">
              {signalLoading ? '訊號載入中…' : ''} 鍵盤：←/→ 平移、+/- 縮放
            </span>
          </span>
        </div>

        {showPatternSearch ? (
          <div className="eeg-viewer-pattern-search">
            <EegPatternSearchBar expectedPath={meta.path} />
          </div>
        ) : null}

        {signalError ? (
          <div className="error-box eeg-signal-error" role="alert">
            <span>訊號載入失敗：{signalError}</span>
          </div>
        ) : null}

        <div ref={wrapperRef} className="eeg-canvas-wrap">
          {visiblePatternOverlay ? (
            <EegPatternArrowRail
              width={widthPx}
              t0={t0}
              t1={Math.max(t0 + 0.001, t1)}
              candidates={visiblePatternOverlay.candidates}
              selectedCandidateId={visiblePatternOverlay.selectedCandidateId ?? null}
              onSelect={(candidateId) => {
                if (activePatternKind) selectPattern(activePatternKind, candidateId)
              }}
            />
          ) : null}
          <canvas
            ref={canvasRef}
            className={`eeg-canvas${dragging ? ' dragging' : ''}${resizing ? ' resizing' : ''}${hoverBoundary && !dragging && !resizing ? ' row-hover' : ''}`}
            role="img"
            aria-label="EEG 波形畫布"
            data-tooltip={canvasTooltip}
            data-tooltip-cursor="true"
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handleCanvasPointerMove}
            onPointerUp={handleCanvasPointerEnd}
            onPointerCancel={handleCanvasPointerEnd}
            onLostPointerCapture={handleCanvasPointerEnd}
            onPointerLeave={handleCanvasPointerLeave}
          />
          {visibleRows.length === 0 ? (
            <div className="eeg-empty-overlay" role="status">
              沒有可見的通道，請在左側通道清單開啟至少一個通道。
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}



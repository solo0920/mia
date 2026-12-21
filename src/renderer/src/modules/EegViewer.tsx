import { useEffect, useMemo, useRef, useState } from 'react'
import type { EegMetadata } from '../../../shared/types'
import { drawEegWaveforms, eegCanvasHeight, EEG_ROW_HEIGHT } from '../lib/eeg-draw'
import { getMia } from '../lib/mia'
import {
  EEG_AMPLITUDE_OPTIONS,
  EEG_MAX_WINDOW_SEC,
  EEG_MIN_WINDOW_SEC,
  useEegStore,
  visibleChannelNames
} from '../store/eeg-store'

const FALLBACK_WIDTH = 800

function measureWidth(el: HTMLElement | null): number {
  if (!el) return FALLBACK_WIDTH
  let width = 0
  try {
    width = Math.floor(el.getBoundingClientRect().width)
  } catch {
    width = 0
  }
  if (width <= 0) width = el.clientWidth
  return width > 0 ? width : FALLBACK_WIDTH
}

export function EegViewer({ meta }: { meta: EegMetadata }): React.JSX.Element {
  const visibleChannels = useEegStore((s) => s.visibleChannels)
  const t0 = useEegStore((s) => s.t0)
  const windowSec = useEegStore((s) => s.windowSec)
  const amplitudeUv = useEegStore((s) => s.amplitudeUv)
  const signal = useEegStore((s) => s.signal)
  const signalError = useEegStore((s) => s.signalError)
  const signalLoading = useEegStore((s) => s.signalLoading)
  const requestSignal = useEegStore((s) => s.requestSignal)
  const setT0 = useEegStore((s) => s.setT0)
  const setWindowSec = useEegStore((s) => s.setWindowSec)
  const setAmplitudeUv = useEegStore((s) => s.setAmplitudeUv)
  const pan = useEegStore((s) => s.pan)
  const jumpStart = useEegStore((s) => s.jumpStart)
  const jumpEnd = useEegStore((s) => s.jumpEnd)
  const zoomIn = useEegStore((s) => s.zoomIn)
  const zoomOut = useEegStore((s) => s.zoomOut)

  const wrapperRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [widthPx, setWidthPx] = useState(FALLBACK_WIDTH)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startT0: number
    width: number
    windowSec: number
  } | null>(null)
  const [dragging, setDragging] = useState(false)

  const visibleNames = useMemo(
    () => visibleChannelNames(meta, visibleChannels),
    [meta, visibleChannels]
  )
  const visibleKey = visibleNames.join('\u0001')
  const t1 = Math.min(meta.durationSec, t0 + windowSec)
  const maxWindow = Math.max(0.01, Math.min(EEG_MAX_WINDOW_SEC, meta.durationSec))
  const minWindow = Math.min(EEG_MIN_WINDOW_SEC, maxWindow)
  const maxT0 = Math.max(0, meta.durationSec - windowSec)

  // Measure available canvas width (and keep it in sync with resizes).
  useEffect(() => {
    const el = wrapperRef.current
    const update = (): void => setWidthPx(measureWidth(el))
    update()
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && el) {
      observer = new ResizeObserver(() => update())
      observer.observe(el)
    }
    window.addEventListener('resize', update)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [])

  // Fetch min/max envelope data whenever the visible range or channels change.
  useEffect(() => {
    void requestSignal(widthPx)
  }, [requestSignal, meta.fileId, visibleKey, t0, windowSec, widthPx])

  const visibleRows = useMemo(() => {
    const byName = new Map<string, number[]>()
    if (signal && signal.fileId === meta.fileId) {
      for (const channel of signal.channels) byName.set(channel.channel, channel.minMax)
    }
    return visibleNames.map((name) => ({ channel: name, minMax: byName.get(name) ?? [] }))
  }, [meta.fileId, visibleNames, signal])

  const canvasHeight = eegCanvasHeight(visibleRows.length)

  useEffect(() => {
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
      rowHeight: EEG_ROW_HEIGHT
    })
  }, [meta, visibleRows, t0, t1, amplitudeUv, widthPx, canvasHeight])

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (e.button !== 0) return
    const width = Math.max(1, widthPx)
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startT0: t0,
      width,
      windowSec
    }
    setDragging(true)
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId)
    } catch {
      /* pointer capture is best-effort */
    }
  }

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    const deltaSec = ((drag.startX - e.clientX) / drag.width) * drag.windowSec
    setT0(drag.startT0 + deltaSec)
  }

  const handleCanvasPointerEnd = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    dragRef.current = null
    setDragging(false)
    try {
      if (e.currentTarget.hasPointerCapture?.(drag.pointerId)) {
        e.currentTarget.releasePointerCapture?.(drag.pointerId)
      }
    } catch {
      /* ignore */
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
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
        tabIndex={0}
        onKeyDown={handleKeyDown}
      >
        <div className="eeg-timeline" role="group" aria-label="時間軸控制">
          <label className="field-inline">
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
          <button type="button" className="btn btn-small" onClick={jumpStart}>
            開頭
          </button>
          <button type="button" className="btn btn-small" onClick={jumpEnd}>
            結尾
          </button>
          <button type="button" className="btn btn-small" onClick={zoomIn} title="縮小時間視窗（+）">
            放大
          </button>
          <button type="button" className="btn btn-small" onClick={zoomOut} title="放大時間視窗（-）">
            縮小
          </button>
          <label className="field-inline">
            <span>振幅刻度</span>
            <select
              aria-label="振幅刻度"
              value={amplitudeUv}
              onChange={(e) => setAmplitudeUv(Number(e.target.value))}
            >
              {EEG_AMPLITUDE_OPTIONS.map((value) => (
                <option key={value} value={value}>
                  {value} µV
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="eeg-position" role="group" aria-label="時間位置控制">
          <label className="field-inline">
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
          <button type="button" className="btn btn-small" onClick={() => pan(-windowSec * 0.1)}>
            向左平移
          </button>
          <button type="button" className="btn btn-small" onClick={() => pan(windowSec * 0.1)}>
            向右平移
          </button>
          <span className="range-label" aria-label="目前時間範圍">
            目前範圍：{t0.toFixed(2)} – {t1.toFixed(2)} 秒 / 總長 {meta.durationSec.toFixed(2)} 秒
          </span>
        </div>

        <div className="eeg-meta-line">
          <span className="muted small">
            振幅刻度：{amplitudeUv} µV · 取樣率 {meta.sfreq} Hz · 每列 {EEG_ROW_HEIGHT}px
          </span>
          <span className="muted small">
            {signalLoading ? '訊號載入中…' : ''} 鍵盤：←/→ 平移、+/- 縮放
          </span>
        </div>

        {signalError ? (
          <div className="error-box eeg-signal-error" role="alert">
            <span>訊號載入失敗：{signalError}</span>
          </div>
        ) : null}

        <div ref={wrapperRef} className="eeg-canvas-wrap">
          <canvas
            ref={canvasRef}
            className={`eeg-canvas${dragging ? ' dragging' : ''}`}
            role="img"
            aria-label="EEG 波形畫布"
            title="拖曳可左右平移時間位置"
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handleCanvasPointerMove}
            onPointerUp={handleCanvasPointerEnd}
            onPointerCancel={handleCanvasPointerEnd}
            onLostPointerCapture={handleCanvasPointerEnd}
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



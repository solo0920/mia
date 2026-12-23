import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  DicomInstanceMeta,
  DicomWaveformChannel,
  DicomWaveformEnvelopeResult,
  DicomWaveformSummary
} from '../../../shared/types'
import {
  DICOM_WAVEFORM_AMPLITUDE_MAX,
  DICOM_WAVEFORM_AMPLITUDE_MIN,
  DICOM_WAVEFORM_AMPLITUDE_STEP,
  DICOM_WAVEFORM_DEFAULT_AMPLITUDE,
  DICOM_WAVEFORM_LABEL_WIDTH,
  DICOM_WAVEFORM_MAX_ROW_HEIGHT,
  DICOM_WAVEFORM_MAX_WINDOW_SEC,
  DICOM_WAVEFORM_MIN_ROW_HEIGHT,
  DICOM_WAVEFORM_MIN_WINDOW_SEC,
  DICOM_WAVEFORM_RIGHT_PADDING,
  DICOM_WAVEFORM_ROW_HEIGHT,
  DICOM_WAVEFORM_TOP_PADDING,
  dicomWaveformAnnotationLabel,
  dicomWaveformCanvasHeight,
  drawDicomWaveforms
} from '../lib/dicom-waveform-draw'
import { eegChannelTooltip } from '../lib/eeg-channel-info'
import { displayUnknown, getMia } from '../lib/mia'
import { useAppStore } from '../store/app-store'

const FALLBACK_WIDTH = 800
const FETCH_DEBOUNCE_MS = 40
const ROW_BOUNDARY_HIT_PX = 6

function measureWidth(el: HTMLElement | null): number {
  if (!el) return FALLBACK_WIDTH
  let width = 0
  try {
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

function clampWindowSec(value: number, duration: number): number {
  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : DICOM_WAVEFORM_MAX_WINDOW_SEC
  const max = Math.max(0.01, Math.min(DICOM_WAVEFORM_MAX_WINDOW_SEC, safeDuration))
  const min = Math.min(DICOM_WAVEFORM_MIN_WINDOW_SEC, max)
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

function clampT0(value: number, windowSec: number, duration: number): number {
  const max = Math.max(0, duration - windowSec)
  if (!Number.isFinite(value)) return 0
  return Math.min(max, Math.max(0, value))
}

function formatUnit(unit: string | null | undefined): string {
  const trimmed = (unit ?? '').trim()
  if (trimmed === '') return '單位'
  if (trimmed === 'uV' || trimmed === 'µV' || trimmed === 'μV') return 'µV'
  return trimmed
}

function channelLabel(channel: Pick<DicomWaveformChannel, 'index' | 'label'>): string {
  const label = channel.label.trim()
  return label !== '' ? label : `Channel ${channel.index}`
}

function WaveformUnavailable({ meta }: { meta: DicomInstanceMeta }): React.JSX.Element {
  return (
    <div className="dicom-waveform-viewer" role="region" aria-label="DICOM 波形檢視器">
      <div className="dicom-waveform-unavailable" role="status">
        <h3>{meta.seriesDescription?.trim() || 'DICOM Waveform'}</h3>
        <p>此 Waveform instance 無法解析 Waveform Sequence；仍可於側欄檢視完整 DICOM 標籤。</p>
      </div>
    </div>
  )
}

function DicomWaveformViewerInner({
  meta,
  waveform
}: {
  meta: DicomInstanceMeta
  waveform: DicomWaveformSummary
}): React.JSX.Element {
  const durationSec =
    Number.isFinite(waveform.durationSec) && waveform.durationSec > 0 ? waveform.durationSec : 0.001
  const configuredWindow = useAppStore(
    (s) => s.snapshot?.settings.eegDefaultWindowSec ?? 10
  )

  const [windowSec, setWindowSecState] = useState(() => clampWindowSec(configuredWindow, durationSec))
  const [t0, setT0State] = useState(0)
  const [amplitude, setAmplitude] = useState(DICOM_WAVEFORM_DEFAULT_AMPLITUDE)
  const [rowHeight, setRowHeightState] = useState(DICOM_WAVEFORM_ROW_HEIGHT)
  const [hidden, setHidden] = useState<Record<number, boolean>>({})
  const [selectedChannelIndex, setSelectedChannelIndex] = useState<number | null>(
    waveform.channels[0]?.index ?? null
  )
  const [channelPanelOpen, setChannelPanelOpen] = useState(true)

  const [envelope, setEnvelope] = useState<DicomWaveformEnvelopeResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [retryTick, setRetryTick] = useState(0)

  const wrapperRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const seqRef = useRef(0)
  const dragRef = useRef<{
    pointerId: number | undefined
    startX: number
    startT0: number
    width: number
    windowSec: number
  } | null>(null)
  const resizeRef = useRef<{
    pointerId: number | undefined
    startY: number
    startRowHeight: number
  } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [hoverBoundary, setHoverBoundary] = useState(false)
  const [widthPx, setWidthPx] = useState(FALLBACK_WIDTH)

  const maxWindow = Math.max(0.01, Math.min(DICOM_WAVEFORM_MAX_WINDOW_SEC, durationSec))
  const minWindow = Math.min(DICOM_WAVEFORM_MIN_WINDOW_SEC, maxWindow)
  const maxT0 = Math.max(0, durationSec - windowSec)
  const t1 = Math.min(durationSec, t0 + windowSec)
  const plotWidthPx = Math.min(
    8192,
    Math.max(1, widthPx - DICOM_WAVEFORM_LABEL_WIDTH - DICOM_WAVEFORM_RIGHT_PADDING)
  )

  const visibleChannels = useMemo(
    () => waveform.channels.filter((channel) => hidden[channel.index] !== true),
    [hidden, waveform.channels]
  )
  const visibleKey = visibleChannels.map((channel) => channel.index).join(',')
  const annotations = useMemo(
    () => [...waveform.annotations].sort((a, b) => a.onsetSec - b.onsetSec),
    [waveform.annotations]
  )
  const unit = formatUnit(visibleChannels[0]?.unit || waveform.channels[0]?.unit || '')
  const selectedChannel =
    waveform.channels.find((channel) => channel.index === selectedChannelIndex) ?? null

  useLayoutEffect(() => {
    const el = wrapperRef.current
    const update = (): void => {
      const next = measureWidth(el)
      setWidthPx((prev) => (prev === next ? prev : next))
    }
    update()
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && el) {
      observer = new ResizeObserver(update)
      observer.observe(el)
    }
    window.addEventListener('resize', update)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [])

  useEffect(() => {
    const mySeq = ++seqRef.current
    if (visibleChannels.length === 0) {
      setEnvelope(null)
      setLoading(false)
      setError(null)
      return
    }
    const mia = getMia()
    if (!mia) {
      setEnvelope(null)
      setLoading(false)
      setError('無法連線至主程序，請重新啟動應用程式。')
      return
    }
    const targetT1 = Math.min(durationSec, t0 + windowSec)
    if (!(targetT1 > t0)) {
      setEnvelope(null)
      setLoading(false)
      setError(null)
      return
    }
    setLoading(true)
    setError(null)
    const requestChannels = visibleChannels.map((channel) => channel.index)
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await mia.dicom.waveformEnvelope({
            instanceId: meta.instanceId,
            channels: requestChannels,
            t0,
            t1: targetT1,
            widthPx: plotWidthPx
          })
          if (mySeq !== seqRef.current) return
          setLoading(false)
          if (res.ok) {
            setEnvelope(res.data)
            setError(null)
          } else {
            setEnvelope(null)
            setError(res.error.message || 'Waveform 查詢失敗')
          }
        } catch (err) {
          if (mySeq !== seqRef.current) return
          setLoading(false)
          setEnvelope(null)
          setError(err instanceof Error ? err.message : String(err))
        }
      })()
    }, FETCH_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      if (seqRef.current === mySeq) seqRef.current += 1
    }
  }, [meta.instanceId, visibleKey, t0, windowSec, plotWidthPx, durationSec, retryTick])

  const drawChannels = useMemo(() => {
    const byIndex = new Map<number, DicomWaveformEnvelopeResult['channels'][number]>()
    if (envelope && envelope.instanceId === meta.instanceId) {
      for (const channel of envelope.channels) byIndex.set(channel.channelIndex, channel)
    }
    return visibleChannels.map((channel) => {
      const match = byIndex.get(channel.index)
      return {
        channelIndex: channel.index,
        label: channelLabel(channel),
        unit: channel.unit || match?.unit || '',
        points: match?.points ?? []
      }
    })
  }, [envelope, meta.instanceId, visibleChannels])

  const drawT0 = envelope?.t0 ?? t0
  const drawT1 = envelope?.t1 ?? t1
  const canvasHeight = dicomWaveformCanvasHeight(drawChannels.length, rowHeight)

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
    drawDicomWaveforms(ctx, {
      width: widthPx,
      height: canvasHeight,
      dpr,
      channels: drawChannels,
      envelopeWidthPx: envelope?.widthPx ?? plotWidthPx,
      t0: drawT0,
      t1: Math.max(drawT0 + 0.000001, drawT1),
      amplitude,
      annotations,
      selectedChannelIndex,
      rowHeight,
      labelWidth: DICOM_WAVEFORM_LABEL_WIDTH
    })
  }, [
    amplitude,
    annotations,
    canvasHeight,
    drawChannels,
    drawT0,
    drawT1,
    envelope,
    plotWidthPx,
    rowHeight,
    selectedChannelIndex,
    widthPx
  ])

  const updateRowHeight = (value: number): void => {
    if (!Number.isFinite(value)) return
    setRowHeightState(
      Math.min(DICOM_WAVEFORM_MAX_ROW_HEIGHT, Math.max(DICOM_WAVEFORM_MIN_ROW_HEIGHT, Math.round(value)))
    )
  }

  const updateT0 = (value: number): void => {
    if (!Number.isFinite(value)) return
    setT0State(clampT0(value, windowSec, durationSec))
  }

  const updateWindowSec = (value: number): void => {
    if (!Number.isFinite(value)) return
    const next = clampWindowSec(value, durationSec)
    setWindowSecState(next)
    setT0State((prev) => clampT0(prev, next, durationSec))
  }

  const pan = (deltaSec: number): void => {
    updateT0(t0 + deltaSec)
  }

  const jumpStart = (): void => {
    setT0State(0)
  }

  const jumpEnd = (): void => {
    setT0State(clampT0(durationSec - windowSec, windowSec, durationSec))
  }

  const zoomIn = (): void => {
    updateWindowSec(windowSec * 0.8)
  }

  const zoomOut = (): void => {
    updateWindowSec(windowSec * 1.25)
  }

  const jumpToAnnotation = (onset: number): void => {
    updateT0(onset - windowSec / 2)
  }

  const toggleChannel = (index: number): void => {
    setHidden((prev) => {
      const next = { ...prev }
      if (prev[index] === true) delete next[index]
      else next[index] = true
      return next
    })
  }

  const selectChannel = (index: number): void => {
    setSelectedChannelIndex(index)
    // Bring the matching waveform row into view on the scrollable canvas.
    const rowIndex = visibleChannels.findIndex((channel) => channel.index === index)
    const wrap = wrapperRef.current
    if (rowIndex < 0 || !wrap) return
    const top = DICOM_WAVEFORM_TOP_PADDING + rowIndex * rowHeight
    const target = Math.max(0, top - rowHeight)
    if (typeof wrap.scrollTo === 'function') {
      wrap.scrollTo({ top: target, behavior: 'smooth' })
    } else {
      wrap.scrollTop = target
    }
  }

  const showAllChannels = (): void => {
    setHidden({})
  }

  const hideAllChannels = (): void => {
    const next: Record<number, boolean> = {}
    for (const channel of waveform.channels) next[channel.index] = true
    setHidden(next)
  }

  const pointerIdOf = (e: React.PointerEvent<HTMLCanvasElement>): number | undefined =>
    (e as unknown as { pointerId?: number }).pointerId

  const hitsRowBoundary = (y: number): boolean => {
    if (drawChannels.length < 2) return false
    for (let i = 1; i < drawChannels.length; i++) {
      const boundary = DICOM_WAVEFORM_TOP_PADDING + i * rowHeight
      if (Math.abs(y - boundary) <= ROW_BOUNDARY_HIT_PX) return true
    }
    return false
  }

  const canvasPointY = (e: React.PointerEvent<HTMLCanvasElement>): number => {
    const rect = e.currentTarget.getBoundingClientRect()
    const scaleY = rect.height > 0 ? canvasHeight / rect.height : 1
    return (e.clientY - rect.top) * scaleY
  }

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (e.button !== 0) return
    const pointerId = pointerIdOf(e)
    if (hitsRowBoundary(canvasPointY(e))) {
      resizeRef.current = {
        pointerId,
        startY: e.clientY,
        startRowHeight: rowHeight
      }
      setResizing(true)
      setHoverBoundary(false)
      try {
        e.currentTarget.setPointerCapture?.(pointerId as number)
      } catch {
        /* pointer capture is best-effort */
      }
      return
    }
    dragRef.current = {
      pointerId,
      startX: e.clientX,
      startT0: t0,
      width: Math.max(1, plotWidthPx),
      windowSec
    }
    setDragging(true)
    setHoverBoundary(false)
    try {
      e.currentTarget.setPointerCapture?.(pointerId as number)
    } catch {
      /* pointer capture is best-effort */
    }
  }

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const pointerId = pointerIdOf(e)
    const resize = resizeRef.current
    if (resize && resize.pointerId === pointerId) {
      const rect = e.currentTarget.getBoundingClientRect()
      const scaleY = rect.height > 0 ? canvasHeight / rect.height : 1
      updateRowHeight(resize.startRowHeight + (e.clientY - resize.startY) * scaleY)
      return
    }
    const drag = dragRef.current
    if (drag && drag.pointerId === pointerId) {
      const deltaSec = ((drag.startX - e.clientX) / drag.width) * drag.windowSec
      setT0State(clampT0(drag.startT0 + deltaSec, drag.windowSec, durationSec))
      return
    }
    if (!resize && !drag) {
      const next = hitsRowBoundary(canvasPointY(e))
      setHoverBoundary((prev) => (prev === next ? prev : next))
    }
  }

  const handleCanvasPointerEnd = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const pointerId = pointerIdOf(e)
    const resize = resizeRef.current
    const drag = dragRef.current
    const endedResize = resize !== null && resize.pointerId === pointerId
    const endedDrag = drag !== null && drag.pointerId === pointerId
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
      if (e.currentTarget.hasPointerCapture?.(pointerId as number)) {
        e.currentTarget.releasePointerCapture?.(pointerId as number)
      }
    } catch {
      /* ignore */
    }
  }

  const handleCanvasPointerLeave = (): void => {
    if (!dragRef.current && !resizeRef.current) setHoverBoundary(false)
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement | null
    if (target && ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(target.tagName)) return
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
    } else if (e.key === 'Home') {
      e.preventDefault()
      jumpStart()
    } else if (e.key === 'End') {
      e.preventDefault()
      jumpEnd()
    }
  }

  return (
    <div
      className="dicom-waveform-viewer"
      role="region"
      aria-label="DICOM 波形檢視器"
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      <div className="dicom-waveform-toolbar">
        <div className="dicom-waveform-heading">
          <strong>{meta.seriesDescription?.trim() || 'DICOM Waveform'}</strong>
          <span className="muted small">
            病人：{displayUnknown(meta.patientName)} · 模態：{displayUnknown(meta.modality)} · 取樣率{' '}
            {waveform.samplingFrequency} Hz · 時間長度 {durationSec.toFixed(2)} 秒
          </span>
        </div>

        <div className="dicom-waveform-control-row" role="group" aria-label="Waveform 時間軸控制">
          <label className="field-inline">
            <span>視窗長度（秒）</span>
            <input
              type="number"
              aria-label="視窗長度（秒）"
              min={minWindow}
              max={maxWindow}
              step={0.25}
              value={Number(windowSec.toFixed(3))}
              onChange={(e) => updateWindowSec(Number(e.target.value))}
            />
          </label>
          <input
            type="range"
            aria-label="視窗長度滑桿"
            min={minWindow}
            max={maxWindow}
            step={0.25}
            value={Math.min(maxWindow, Math.max(minWindow, windowSec))}
            onChange={(e) => updateWindowSec(Number(e.target.value))}
          />
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="開頭：將時間位置跳到波形起點（0 秒）"
            onClick={jumpStart}
          >
            開頭
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="結尾：將時間位置跳到波形結尾，顯示最後一個時間窗"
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
            data-tooltip="振幅刻度：每列波形對應的電壓範圍；數值越小波形看起來越大"
          >
            <span>振幅刻度（{unit}）</span>
            <input
              type="range"
              aria-label="振幅刻度"
              min={DICOM_WAVEFORM_AMPLITUDE_MIN}
              max={DICOM_WAVEFORM_AMPLITUDE_MAX}
              step={DICOM_WAVEFORM_AMPLITUDE_STEP}
              value={Math.min(DICOM_WAVEFORM_AMPLITUDE_MAX, Math.max(DICOM_WAVEFORM_AMPLITUDE_MIN, amplitude))}
              onChange={(e) => {
                const next = Number(e.target.value)
                if (Number.isFinite(next) && next > 0) setAmplitude(next)
              }}
            />
            <span className="range-label" aria-label="目前振幅刻度">
              {amplitude} {unit}
            </span>
          </label>
          <label
            className="field-inline"
            data-tooltip="通道列高：每個波形通道列的高度（px）；也可拖曳畫布列邊界調整"
          >
            <span>通道列高</span>
            <input
              type="range"
              aria-label="通道列高"
              min={DICOM_WAVEFORM_MIN_ROW_HEIGHT}
              max={DICOM_WAVEFORM_MAX_ROW_HEIGHT}
              step={1}
              value={rowHeight}
              onChange={(e) => updateRowHeight(Number(e.target.value))}
            />
            <span className="range-label" aria-label="目前通道列高">
              {rowHeight} px
            </span>
          </label>
          <label className="field-inline">
            <span>事件跳轉</span>
            <select
              aria-label="事件跳轉"
              value=""
              disabled={annotations.length === 0}
              onChange={(e) => {
                const value = e.target.value
                if (value !== '') jumpToAnnotation(Number(value))
              }}
            >
              <option value="">
                {annotations.length > 0 ? `選擇 annotation（${annotations.length}）` : '無 annotations'}
              </option>
              {annotations.map((annotation, index) => (
                <option key={`${annotation.onsetSec}-${index}`} value={annotation.onsetSec}>
                  {annotation.onsetSec.toFixed(2)}s · {dicomWaveformAnnotationLabel(annotation)}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-small"
            aria-expanded={channelPanelOpen}
            data-tooltip="通道面板：展開／收合左側通道清單，可勾選顯示或隱藏各波形通道"
            onClick={() => setChannelPanelOpen((prev) => !prev)}
          >
            通道（{visibleChannels.length}/{waveform.channels.length}）
          </button>
        </div>

        <div className="dicom-waveform-control-row" role="group" aria-label="Waveform 時間位置控制">
          <label className="field-inline">
            <span>時間位置（秒）</span>
            <input
              type="range"
              aria-label="時間位置滑桿"
              min={0}
              max={maxT0}
              step={0.05}
              value={Math.min(maxT0, Math.max(0, t0))}
              onChange={(e) => updateT0(Number(e.target.value))}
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
            目前範圍：{t0.toFixed(2)} – {t1.toFixed(2)} 秒 / 總長 {durationSec.toFixed(2)} 秒
          </span>
        </div>

        <div className="dicom-waveform-meta-line">
          <span className="muted small">
            通道 {visibleChannels.length}/{waveform.channels.length} · 每列 {rowHeight}px · 振幅{' '}
            {amplitude} {unit} · 取樣率 {waveform.samplingFrequency} Hz
          </span>
          <span className="muted small">
            {loading ? 'Waveform 載入中…' : ''} 拖曳列邊界可調整所有通道列高；鍵盤：←/→ 平移、+/- 縮放、Home/End 跳至開頭／結尾
          </span>
        </div>
      </div>

      {error ? (
        <div className="error-box dicom-waveform-error" role="alert">
          <span>波形載入失敗：{error}</span>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="重試：重新向主程序請求此 Waveform 的 min/max 包封資料"
            onClick={() => setRetryTick((prev) => prev + 1)}
          >
            重試
          </button>
        </div>
      ) : null}

      <div className="dicom-waveform-body">
        {channelPanelOpen ? (
          <aside className="dicom-waveform-channel-panel" aria-label="Waveform 通道控制">
            <div className="dicom-waveform-channel-heading">
              <h4>
                通道（可見 {visibleChannels.length}/{waveform.channels.length}）
              </h4>
              <div className="channel-actions">
                <button
                  type="button"
                  className="btn btn-small"
                  data-tooltip="全部顯示：在波形畫布顯示此 instance 的所有波形通道"
                  onClick={showAllChannels}
                >
                  全部顯示
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  data-tooltip="全部隱藏：隱藏所有波形通道，只保留清單以便重新勾選"
                  onClick={hideAllChannels}
                >
                  全部隱藏
                </button>
              </div>
            </div>
            {selectedChannel ? (
              <div className="dicom-waveform-channel-detail">
                <strong>{channelLabel(selectedChannel)}</strong>
                <span className="muted small">
                  index {selectedChannel.index} · {formatUnit(selectedChannel.unit)}
                </span>
                <span className="muted small">
                  sensitivity {selectedChannel.sensitivity} · baseline {selectedChannel.baseline}
                </span>
              </div>
            ) : null}
            <ul className="channel-list">
              {waveform.channels.map((channel) => {
                const visible = hidden[channel.index] !== true
                const selected = selectedChannelIndex === channel.index
                const label = channelLabel(channel)
                return (
                  <li
                    key={channel.index}
                    className={`channel-row${selected ? ' selected' : ''}${visible ? '' : ' hidden-channel'}`}
                  >
                    <input
                      type="checkbox"
                      aria-label={`顯示通道 ${label}`}
                      checked={visible}
                      data-tooltip={`${label}：${eegChannelTooltip(label)}；${visible ? '目前顯示中，點擊可隱藏' : '目前隱藏中，點擊可顯示'}`}
                      onChange={() => toggleChannel(channel.index)}
                    />
                    <button
                      type="button"
                      className="channel-select"
                      aria-pressed={selected}
                      data-tooltip={`${label}：${eegChannelTooltip(label)}（${formatUnit(channel.unit)} · index ${channel.index}）`}
                      onClick={() => selectChannel(channel.index)}
                    >
                      <span className="channel-name">{label}</span>
                      <span className="channel-meta muted small">
                        {formatUnit(channel.unit)} · #{channel.index}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </aside>
        ) : null}

        <div ref={wrapperRef} className="dicom-waveform-canvas-wrap">
          <canvas
            ref={canvasRef}
            className={`dicom-waveform-canvas${dragging ? ' dragging' : ''}${resizing ? ' resizing' : ''}${hoverBoundary && !dragging && !resizing ? ' row-hover' : ''}`}
            role="img"
            aria-label="DICOM Waveform 波形畫布"
            data-tooltip="DICOM Waveform 波形畫布：每列為一個通道的 min/max 波形包封；拖曳列邊界可調整所有通道列高，拖曳波形可左右平移時間位置"
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handleCanvasPointerMove}
            onPointerUp={handleCanvasPointerEnd}
            onPointerCancel={handleCanvasPointerEnd}
            onLostPointerCapture={handleCanvasPointerEnd}
            onPointerLeave={handleCanvasPointerLeave}
          />
          {loading ? (
            <div className="dicom-waveform-loading" role="status">
              {envelope ? '更新中…' : 'Waveform 載入中…'}
            </div>
          ) : null}
          {visibleChannels.length === 0 ? (
            <div className="dicom-waveform-overlay" role="status">
              沒有可見的通道，請在通道清單開啟至少一個通道。
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/** Native multi-channel DICOM Waveform viewer fed by the min/max envelope API. */
export function DicomWaveformViewer({ meta }: { meta: DicomInstanceMeta }): React.JSX.Element {
  if (!meta.waveform) return <WaveformUnavailable meta={meta} />
  return <DicomWaveformViewerInner key={meta.instanceId} meta={meta} waveform={meta.waveform} />
}

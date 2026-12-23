import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type {
  AppError,
  DicomInstanceMeta,
  DicomRenderRequest,
  DicomRenderResult,
  Result
} from '../../../shared/types'
import { clampNumber, displayUnknown, getMia } from '../lib/mia'
import { drawDicomResult, fitDicomToBox, type FitSize } from '../lib/dicom-draw'
import { DicomWaveformViewer } from './DicomWaveformViewer'

export interface DicomViewerProps {
  meta: DicomInstanceMeta | null
  position?: { current: number; total: number } | null
  emptyTitle?: string
  emptyHint?: ReactNode
}

interface RendererState {
  center: number | null
  width: number | null
  frame: number
  result: DicomRenderResult | null
  error: AppError | null
  loading: boolean
  effectiveCenter: number | null
  effectiveWidth: number | null
  effectiveFrame: number
  frames: number
  isColor: boolean
  setCenter(width: number | null): void
  setWidth(width: number | null): void
  setFrame(frame: number): void
  resetWindow(): void
}

function useDicomRenderer(meta: DicomInstanceMeta): RendererState {
  const [center, setCenter] = useState<number | null>(null)
  const [width, setWidth] = useState<number | null>(null)
  const [frame, setFrameState] = useState(0)
  const [result, setResult] = useState<DicomRenderResult | null>(null)
  const [error, setError] = useState<AppError | null>(null)
  const [loading, setLoading] = useState(false)
  const seq = useRef(0)

  useEffect(() => {
    if (!meta.hasPixelData) {
      seq.current += 1
      setResult(null)
      setLoading(false)
      setError({
        code: 'NO_PIXEL_DATA',
        message: '此 instance 沒有像素資料（例如結構化報告），僅能檢視中繼資料。'
      })
      return
    }
    const mia = getMia()
    if (!mia) {
      setError({ code: 'NO_BRIDGE', message: '無法連線至主程序，請重新啟動應用程式。' })
      return
    }
    const mySeq = ++seq.current
    setLoading(true)
    const request: DicomRenderRequest = { instanceId: meta.instanceId, frame }
    if (center !== null) request.windowCenter = center
    if (width !== null) request.windowWidth = width
    void (async () => {
      try {
        const res: Result<DicomRenderResult> = await mia.dicom.render(request)
        if (mySeq !== seq.current) return
        setLoading(false)
        if (res.ok) {
          setResult(res.data)
          setError(null)
        } else {
          setError(res.error)
        }
      } catch (err) {
        if (mySeq !== seq.current) return
        setLoading(false)
        setError({ code: 'RENDER_FAILED', message: err instanceof Error ? err.message : String(err) })
      }
    })()
  }, [meta, frame, center, width])

  const isColor = result?.isColor ?? meta.isColor
  const frames = Math.max(1, result?.frames ?? meta.numberOfFrames ?? 1)
  const effectiveFrame = Math.min(frame, frames - 1)
  const effectiveCenter = center ?? result?.windowCenter ?? result?.defaultCenter ?? meta.windowPresets[0]?.center ?? null
  const effectiveWidth = width ?? result?.windowWidth ?? result?.defaultWidth ?? meta.windowPresets[0]?.width ?? null

  const setFrame = useCallback(
    (next: number) => {
      setFrameState(Math.min(Math.max(0, Math.round(next)), Math.max(0, frames - 1)))
    },
    [frames]
  )

  const resetWindow = useCallback(() => {
    setCenter(null)
    setWidth(null)
  }, [])

  return {
    center,
    width,
    frame: effectiveFrame,
    result,
    error,
    loading,
    effectiveCenter,
    effectiveWidth,
    effectiveFrame,
    frames,
    isColor,
    setCenter,
    setWidth,
    setFrame,
    resetWindow
  }
}

function useFitToStage(
  stageRef: RefObject<HTMLDivElement | null>,
  result: DicomRenderResult | null
): FitSize | null {
  const imageWidth = result?.width ?? 0
  const imageHeight = result?.height ?? 0
  const [size, setSize] = useState<FitSize | null>(null)

  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage || imageWidth <= 0 || imageHeight <= 0) {
      setSize(null)
      return
    }
    const measure = (): void => {
      const style = window.getComputedStyle(stage)
      const padX = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0)
      const padY = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0)
      const next = fitDicomToBox(
        imageWidth,
        imageHeight,
        stage.clientWidth - padX,
        stage.clientHeight - padY
      )
      setSize((prev) =>
        prev && next && prev.width === next.width && prev.height === next.height
          ? prev
          : next
      )
    }
    measure()
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure)
      observer.observe(stage)
    }
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [stageRef, imageWidth, imageHeight])

  return size
}

function DicomViewerInner({ meta, position }: { meta: DicomInstanceMeta; position?: { current: number; total: number } | null }): React.JSX.Element {
  const r = useDicomRenderer(meta)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const fitSize = useFitToStage(stageRef, r.result)
  const dragRef = useRef<{ pointerId: number | undefined; x: number; y: number; width: number; center: number } | null>(null)

  useEffect(() => {
    if (!r.result) return
    const canvas = canvasRef.current
    if (canvas) drawDicomResult(canvas, r.result)
  }, [r.result])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (r.frames <= 1) return
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      r.setFrame(r.effectiveFrame + 1)
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      r.setFrame(r.effectiveFrame - 1)
    }
  }

  const startDrag = (e: React.PointerEvent<HTMLDivElement>): void => {
    rootRef.current?.focus()
    if (r.isColor || !r.result || r.effectiveWidth === null || r.effectiveCenter === null) return
    dragRef.current = {
      pointerId: (e as unknown as { pointerId?: number }).pointerId,
      x: e.clientX,
      y: e.clientY,
      width: r.effectiveWidth,
      center: r.effectiveCenter
    }
    try {
      e.currentTarget.setPointerCapture?.((e as unknown as { pointerId?: number }).pointerId as number)
    } catch {
      /* pointer capture is best-effort */
    }
  }

  const moveDrag = (e: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag) return
    if ((e as unknown as { pointerId?: number }).pointerId !== drag.pointerId) return
    const dx = e.clientX - drag.x
    const dy = e.clientY - drag.y
    const nextWidth = clampNumber(Math.round(drag.width + dx * 2), 1, 100000)
    const nextCenter = Math.round(drag.center + dy * 2)
    r.setWidth(nextWidth)
    r.setCenter(nextCenter)
  }

  const endDrag = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!dragRef.current) return
    dragRef.current = null
    try {
      e.currentTarget.releasePointerCapture?.((e as unknown as { pointerId?: number }).pointerId as number)
    } catch {
      /* ignore */
    }
  }

  const effectivePosition = position ?? { current: 1, total: 1 }
  const hudInstance = `${effectivePosition.current}/${effectivePosition.total}`
  const wlText =
    r.effectiveCenter !== null && r.effectiveWidth !== null
      ? `W:${Math.round(r.effectiveWidth)} / L:${Math.round(r.effectiveCenter)}`
      : null

  const changeWidth = (value: string): void => {
    if (value.trim() === '') return
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed > 0) r.setWidth(parsed)
  }
  const changeCenter = (value: string): void => {
    if (value.trim() === '') return
    const parsed = Number(value)
    if (Number.isFinite(parsed)) r.setCenter(parsed)
  }

  const widthValue = r.effectiveWidth ?? ''
  const centerValue = r.effectiveCenter ?? ''
  const widthSliderValue = clampNumber(Number(r.effectiveWidth ?? 1), 1, Math.max(8192, Math.ceil(r.effectiveWidth ?? 0) + 1000))
  const centerSliderValue = clampNumber(
    Number(r.effectiveCenter ?? 0),
    Math.min(-4096, Math.floor(r.effectiveCenter ?? 0) - 1000),
    Math.max(8192, Math.ceil(r.effectiveCenter ?? 0) + 1000)
  )

  return (
    <div
      ref={rootRef}
      className="dicom-viewer"
      role="region"
      aria-label="DICOM 影像檢視器"
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={stageRef}
        className="viewer-stage"
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() => {
          if (!r.isColor) r.resetWindow()
        }}
      >
        {r.result ? (
          <canvas
            ref={canvasRef}
            className="dicom-canvas"
            role="img"
            aria-label="DICOM 影像"
            style={fitSize ? { width: `${fitSize.width}px`, height: `${fitSize.height}px` } : undefined}
          />
        ) : null}
        {r.loading && !r.result ? <div className="viewer-loading">載入影像中…</div> : null}
        {r.error ? (
          <div className="viewer-error" role="alert">
            {r.error.message}
          </div>
        ) : null}
        {r.result ? (
          <div className="dicom-hud">
            <div className="hud-row">
              <span>病人：{displayUnknown(meta.patientName)}</span>
              <span>模態：{displayUnknown(meta.modality)}</span>
              <span>檢查：{displayUnknown(meta.studyDescription)}</span>
            </div>
            <div className="hud-row">
              <span>序列：{displayUnknown(meta.seriesDescription)}</span>
              <span>影像：{hudInstance}</span>
              {r.isColor ? <span>彩色影像</span> : wlText ? <span className="hud-wl">{wlText}</span> : null}
            </div>
          </div>
        ) : null}
      </div>

      <div className="viewer-toolbar">
        {!r.isColor && r.result ? (
          <div className="wl-controls" role="group" aria-label="窗寬窗位控制">
            <label className="field-inline">
              <span>窗寬</span>
              <input
                type="number"
                aria-label="窗寬"
                min={1}
                step={1}
                value={widthValue === '' ? '' : Math.round(Number(widthValue))}
                onChange={(e) => changeWidth(e.target.value)}
              />
            </label>
            <input
              type="range"
              aria-label="窗寬滑桿"
              min={1}
              max={Math.max(8192, Math.ceil(Number(r.effectiveWidth ?? 0)) + 1000)}
              step={1}
              value={widthSliderValue}
              onChange={(e) => changeWidth(e.target.value)}
            />
            <label className="field-inline">
              <span>窗位</span>
              <input
                type="number"
                aria-label="窗位"
                step={1}
                value={centerValue === '' ? '' : Math.round(Number(centerValue))}
                onChange={(e) => changeCenter(e.target.value)}
              />
            </label>
            <input
              type="range"
              aria-label="窗位滑桿"
              min={Math.min(-4096, Math.floor(Number(r.effectiveCenter ?? 0)) - 1000)}
              max={Math.max(8192, Math.ceil(Number(r.effectiveCenter ?? 0)) + 1000)}
              step={1}
              value={centerSliderValue}
              onChange={(e) => changeCenter(e.target.value)}
            />
            <div className="preset-buttons">
              {meta.windowPresets.map((preset, index) => {
                const active =
                  r.effectiveCenter !== null &&
                  r.effectiveWidth !== null &&
                  Math.abs(r.effectiveCenter - preset.center) < 0.001 &&
                  Math.abs(r.effectiveWidth - preset.width) < 0.001
                return (
                  <button
                    key={`${preset.center}-${preset.width}-${index}`}
                    type="button"
                    className="btn btn-small"
                    aria-pressed={active}
                    data-tooltip={`窗寬窗位預設：${preset.label?.trim() || `預設 ${index + 1}`}（窗位 L:${preset.center} / 窗寬 W:${preset.width}）`}
                    onClick={() => {
                      r.setCenter(preset.center)
                      r.setWidth(preset.width)
                    }}
                  >
                    {preset.label && preset.label.trim() !== '' ? preset.label : `預設 ${index + 1}`}
                  </button>
                )
              })}
            </div>
            <button
              type="button"
              className="btn btn-small"
              data-tooltip="重設窗值：將窗寬與窗位還原為此影像的預設值"
              onClick={r.resetWindow}
            >
              重設窗值
            </button>
          </div>
        ) : null}

        {r.isColor && r.result ? <span className="muted small">彩色影像：不適用窗寬窗位調整</span> : null}

        {r.frames > 1 ? (
          <div className="frame-controls" role="group" aria-label="多幀導覽">
            <button
              type="button"
              className="btn btn-small"
              disabled={r.effectiveFrame <= 0}
              data-tooltip="上一幀：顯示多幀影像的前一幀（檢視器聚焦時也可按左方向鍵）"
              onClick={() => r.setFrame(r.effectiveFrame - 1)}
            >
              上一幀
            </button>
            <input
              type="range"
              aria-label="幀索引"
              min={0}
              max={r.frames - 1}
              step={1}
              value={r.effectiveFrame}
              onChange={(e) => r.setFrame(Number(e.target.value))}
            />
            <button
              type="button"
              className="btn btn-small"
              disabled={r.effectiveFrame >= r.frames - 1}
              data-tooltip="下一幀：顯示多幀影像的下一幀（檢視器聚焦時也可按右方向鍵）"
              onClick={() => r.setFrame(r.effectiveFrame + 1)}
            >
              下一幀
            </button>
            <span className="frame-label">
              幀 {r.effectiveFrame + 1}/{r.frames}
            </span>
            <span className="muted small">（檢視器聚焦時可用左右方向鍵切換）</span>
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** Shared DICOM canvas viewer used by both the DICOM and PACS modules. */
export function DicomViewer({ meta, position, emptyTitle, emptyHint }: DicomViewerProps): React.JSX.Element {
  if (!meta) {
    return (
      <div className="viewer-empty">
        <h3>{emptyTitle ?? '尚未選取影像'}</h3>
        {emptyHint ?? <p className="muted">從左側清單選取 Study / Series / Instance 後即可檢視影像。</p>}
      </div>
    )
  }
  if (meta.hasWaveformData || meta.waveform) {
    return <DicomWaveformViewer key={meta.instanceId} meta={meta} />
  }
  return <DicomViewerInner key={meta.instanceId} meta={meta} position={position} />
}

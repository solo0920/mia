import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { EegStreamStatus, Result } from '../../../shared/types'
import {
  drawEegStreamWaveforms,
  eegCanvasHeight,
  EEG_ROW_HEIGHT,
  type EegStreamDrawResult
} from '../lib/eeg-draw'
import { getMia, errorText } from '../lib/mia'
import {
  deriveStreamIndicator,
  STREAM_INDICATOR_LABELS
} from '../store/stream-store'
import { EegDspPreview } from './EegDspPreview'
import { EegInferencePanel } from './EegInferencePanel'
import {
  attachStreamListeners,
  detachStreamListeners,
  useStreamStore
} from '../store/stream-store'

const STREAM_CANVAS_ROWS = 4
const FALLBACK_WIDTH = 800
const STREAM_WINDOW_SEC = 4
const SPEED_OPTIONS = [0.5, 1, 2, 4]
const AMPLITUDE_OPTIONS = [10, 20, 50, 100]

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

function connectionLabel(state: string): string {
  switch (state) {
    case 'idle':
      return '閒置'
    case 'connecting':
      return '連線中'
    case 'connected':
      return '已連線'
    case 'reconnecting':
      return '重連中'
    case 'stopped':
      return '已停止'
    case 'stale':
      return '已失效'
    case 'unavailable':
      return '不可用'
    case 'failed':
      return '失敗'
    default:
      return state
  }
}

function sessionLabel(state: string): string {
  switch (state) {
    case 'CREATED':
      return '建立中'
    case 'READY':
      return '就緒'
    case 'RUNNING':
      return '播放中'
    case 'PAUSED':
      return '已暫停'
    case 'STOPPED':
      return '已停止'
    case 'FAILED':
      return '失敗'
    default:
      return state
  }
}

function displaySessionLabel(status: EegStreamStatus): string {
  if (status.connectionState === 'reconnecting') {
    return status.pausePending || status.userPauseIntent
      ? '中斷（已保留暫停意圖）'
      : '中斷（重連中）'
  }
  if (status.pausePending) return '暫停確認中'
  return sessionLabel(status.sessionState)
}

function overallStatusText(status: EegStreamStatus): string {
  if (status.connectionState === 'reconnecting') {
    if (status.pausePending || status.userPauseIntent) {
      return '重連中（已保留暫停意圖，等待伺服器確認）'
    }
    return '重連中'
  }
  if (status.pausePending) return '等待伺服器確認暫停…'
  if (status.connectionState === 'unavailable') return '本機串流服務不可用'
  if (status.connectionState === 'stale') return '已失效，需要重新開始'
  if (status.connectionState === 'failed' || status.sessionState === 'FAILED') return '失敗'
  if (status.connectionState === 'idle') return '閒置'
  if (status.connectionState === 'connecting') return '連線中'
  if (status.sessionState === 'READY') return '就緒'
  if (status.sessionState === 'RUNNING' && status.connectionState === 'connected') return '播放中'
  if (status.sessionState === 'PAUSED' && status.connectionState === 'connected') return '已暫停'
  if (status.sessionState === 'STOPPED') return '已停止'
  return sessionLabel(status.sessionState)
}

export function EegStreamCanvas({
  amplitudeUv,
  active = true
}: {
  amplitudeUv: number
  active?: boolean
}): React.JSX.Element {
  const chunks = useStreamStore((s) => s.chunks)
  const channelNames = useStreamStore((s) => s.channels)
  const gaps = useStreamStore((s) => s.gaps)
  const samplingRate = useStreamStore((s) => s.samplingRate)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [widthPx, setWidthPx] = useState(FALLBACK_WIDTH)
  const lastDrawRef = useRef<EegStreamDrawResult | null>(null)
  const lastMeasuredRef = useRef<number | null>(null)
  const canvasHeight = eegCanvasHeight(STREAM_CANVAS_ROWS, EEG_ROW_HEIGHT)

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

  useEffect(() => {
    if (!active) return
    if (lastMeasuredRef.current === null || widthPx !== lastMeasuredRef.current) return
    const canvas = canvasRef.current
    if (!canvas) return
    const dpr =
      typeof window !== 'undefined' && window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1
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
    const names = channelNames.length > 0 ? channelNames : chunks[0]?.channels ?? []
    const result = drawEegStreamWaveforms(ctx, {
      width: widthPx,
      height: canvasHeight,
      dpr,
      chunks,
      channelNames: names,
      samplingRate: samplingRate > 0 ? samplingRate : 256,
      windowSec: STREAM_WINDOW_SEC,
      amplitudeUv,
      gaps
    })
    lastDrawRef.current = result
    canvas.dataset.channels = names.join(',')
    canvas.dataset.gapMarkers = String(result.gapMarkers.length)
    canvas.dataset.drawnChunks = String(result.drawnChunks)
    canvas.dataset.windowStartSample = String(result.windowStartSample)
    canvas.dataset.windowEndSample = String(result.windowEndSample)
  }, [active, amplitudeUv, canvasHeight, channelNames, chunks, gaps, samplingRate, widthPx])

  return (
    <div ref={wrapperRef} className="eeg-stream-canvas-wrap">
      <canvas
        ref={canvasRef}
        className="eeg-stream-canvas"
        role="img"
        aria-label="即時串流波形畫布"
        data-testid="eeg-stream-canvas"
        data-tooltip="即時串流波形畫布：顯示最近 1 秒的模擬 fixture 波形；序列缺口會以斷線呈現，不插值補齊"
      />
      {chunks.length === 0 ? (
        <div className="eeg-empty-overlay" aria-label="等待即時串流資料">
          等待即時串流資料…
        </div>
      ) : null}
    </div>
  )
}

function speedLabel(speed: number): string {
  const decimals = Number.isInteger(speed) ? 0 : speed === 0.25 ? 2 : 1
  return `${speed.toFixed(decimals).replace(/\.0$/, '')}×`
}

export function EegStreamPanel({
  active = true
}: {
  active?: boolean
} = {}): React.JSX.Element {
  const state = useStreamStore()
  const [actionError, setActionError] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<string | null>(null)
  const [amplitudeUv, setAmplitudeUv] = useState(20)

  useEffect(() => {
    const mia = getMia()
    if (!mia) return
    attachStreamListeners(mia)
    return () => {
      detachStreamListeners()
      const current = useStreamStore.getState()
      const activeSession =
        current.sessionId !== null &&
        (current.connectionState === 'connecting' ||
          current.connectionState === 'connected' ||
          current.connectionState === 'reconnecting' ||
          current.sessionState === 'READY' ||
          current.sessionState === 'RUNNING' ||
          current.sessionState === 'PAUSED')
      if (activeSession) {
        void mia.eegStream.stop().catch(() => {})
      }
      useStreamStore.getState().reset()
    }
  }, [])

  const terminal =
    state.sessionState === 'STOPPED' ||
    state.sessionState === 'FAILED' ||
    state.connectionState === 'stopped' ||
    state.connectionState === 'stale' ||
    state.connectionState === 'failed'
  const activeForStart =
    state.pendingStart ||
    state.connectionState === 'connecting' ||
    state.connectionState === 'connected' ||
    state.connectionState === 'reconnecting' ||
    (state.sessionId !== null &&
      (state.sessionState === 'READY' ||
        state.sessionState === 'RUNNING' ||
        state.sessionState === 'PAUSED'))
  const canStart = !activeForStart && pendingAction === null
  const canPause =
    !terminal &&
    pendingAction === null &&
    !state.pausePending &&
    ((state.connectionState === 'connected' && state.sessionState === 'RUNNING') ||
      state.connectionState === 'reconnecting')
  const canResume =
    !terminal &&
    pendingAction === null &&
    state.connectionState === 'connected' &&
    state.sessionState === 'PAUSED' &&
    !state.pausePending
  const canStop =
    pendingAction !== 'stop' &&
    state.sessionId !== null &&
    !(state.connectionState === 'stopped' && state.sessionState === 'STOPPED')
  const canSpeed =
    pendingAction === null &&
    state.connectionState === 'connected' &&
    (state.sessionState === 'RUNNING' || state.sessionState === 'PAUSED')

  const runCommand = useCallback(
    async (
      action: string,
      invoke: (mia: NonNullable<ReturnType<typeof getMia>>) => Promise<Result<EegStreamStatus>>
    ): Promise<void> => {
      const mia = getMia()
      if (!mia) {
        setActionError('找不到主程序橋接，無法操作即時串流')
        return
      }
      setActionError(null)
      setPendingAction(action)
      try {
        const res = await invoke(mia)
        if (res.ok) {
          useStreamStore.getState().applyStatus(res.data)
        } else {
          setActionError(errorText(res.error, '串流命令失敗'))
          const authoritative = await mia.eegStream.getStatus()
          if (authoritative.ok) {
            useStreamStore.getState().applyStatus(authoritative.data)
          }
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
        try {
          const authoritative = await mia.eegStream.getStatus()
          if (authoritative.ok) useStreamStore.getState().applyStatus(authoritative.data)
        } catch {
          /* ignore */
        }
      } finally {
        setPendingAction(null)
      }
    },
    []
  )

  const handleStart = async (): Promise<void> => {
    const mia = getMia()
    if (!mia) {
      setActionError('找不到主程序橋接，無法啟動即時串流')
      return
    }
    attachStreamListeners(mia)
    setActionError(null)
    useStreamStore.getState().beginStart()
    setPendingAction('start')
    try {
      const res = await mia.eegStream.start()
      if (res.ok) {
        useStreamStore.getState().applyStatus(res.data)
      } else {
        setActionError(errorText(res.error, '本機串流服務無法啟動'))
        const authoritative = await mia.eegStream.getStatus()
        if (authoritative.ok) {
          useStreamStore.getState().applyStatus(authoritative.data)
        } else {
          const current = useStreamStore.getState()
          useStreamStore.getState().applyStatus({
            sessionId: current.sessionId,
            streamId: current.streamId,
            connectionState: 'unavailable',
            sessionState: 'FAILED',
            reason: 'unavailable',
            speed: current.speed,
            lastSequence: current.lastSequence,
            nextSequence: current.nextSequence,
            receivedChunks: current.receivedChunks,
            receivedSamples: current.receivedSamples,
            totalChunks: current.totalChunks,
            totalSamples: current.totalSamples,
            missingTailChunks: current.missingTailChunks,
            incomplete: current.incomplete,
            droppedChunks: current.droppedChunks,
            droppedSamples: current.droppedSamples,
            proxyDroppedChunks: current.proxyDroppedChunks,
            proxyDroppedSamples: current.proxyDroppedSamples,
            missedChunks: current.missedChunks,
            duplicateChunks: current.duplicateChunks,
            lastLatencyMs: current.lastLatencyMs,
            userPauseIntent: current.userPauseIntent,
            reconnectAttempt: current.reconnectAttempt,
            pausePending: current.pausePending,
            message: res.error.message
          })
        }
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setPendingAction(null)
    }
  }

  const handleSpeedChange = (value: string): void => {
    const speed = Number(value)
    if (!Number.isFinite(speed)) return
    void runCommand('set_speed', (mia) => mia.eegStream.setSpeed(speed))
  }

  const warnings: string[] = []
  if (state.connectionState === 'reconnecting') {
    warnings.push(
      '連線中斷，正在重新連線… 重連途中仍可使用「暫停」與「停止」；若按暫停，重連後將維持暫停直到明確按「繼續」。'
    )
  }
  if (state.connectionState === 'stale') {
    warnings.push(
      '本機串流服務已重新啟動或工作階段已失效，請按「開始」重新建立工作階段；不會自動重播或從頭接續舊工作階段。'
    )
  }
  if (state.connectionState === 'unavailable') {
    warnings.push(
      `本機串流服務不可用：${state.message || '缺少 Python 執行環境或必要套件'}。請確認專案 .venv 或安裝 Python 3 與 FastAPI／MNE 必要套件；既有離線 EEG 仍可使用。`
    )
  }
  if (state.connectionState === 'failed' || state.sessionState === 'FAILED') {
    if (state.connectionState !== 'stale' && state.connectionState !== 'unavailable') {
      warnings.push(`串流失敗：${state.message || state.reason || '未知錯誤'}。請按「開始」重新建立工作階段。`)
    }
  }
  const droppedWarning =
    state.droppedChunks > 0 ||
    state.proxyDroppedChunks > 0 ||
    state.missedChunks > 0 ||
    state.duplicateChunks > 0
  const incompleteWarning =
    terminal &&
    state.totalChunks > 0 &&
    (state.incomplete ||
      state.missingTailChunks > 0 ||
      state.receivedChunks < state.totalChunks)
  const missingTailCount =
    state.missingTailChunks > 0
      ? state.missingTailChunks
      : Math.max(0, state.totalChunks - state.receivedChunks)
  const showComplete =
    terminal &&
    state.totalChunks > 0 &&
    !incompleteWarning &&
    state.connectionState !== 'stale' &&
    state.connectionState !== 'failed' &&
    state.sessionState !== 'FAILED'
  const indicator = deriveStreamIndicator(state)
  const indicatorLabel = STREAM_INDICATOR_LABELS[indicator]

  return (
    <section className="eeg-stream-panel" aria-label="即時 EEG 串流面板">
      <div className="eeg-stream-head">
        <div className="eeg-stream-heading-row">
          <h2>即時 EEG 串流（內建 fixture）</h2>
          <span
            className="eeg-simulated-badge"
            role="note"
            data-testid="eeg-stream-simulated-badge"
            data-tooltip="模擬資料：內建 fixture 重播，非真實裝置擷取"
          >
            模擬資料
          </span>
        </div>
        <p className="muted small">
          模擬資料：內建 fixture 重播，非裝置擷取。本機重播 4 通道 256 Hz、10 秒 fixture；每塊 32 samples，共 80 chunks；速度只影響播放節奏，不改變訊號時間軸。
        </p>
      </div>

      <div className="eeg-stream-controls" role="group" aria-label="即時串流控制">
        <button
          type="button"
          className="btn btn-primary btn-small"
          disabled={!canStart}
          data-tooltip="開始：啟動本機即時串流工作階段並重播內建 fixture（模擬資料）"
          onClick={() => void handleStart()}
        >
          開始
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!canPause}
          data-tooltip="暫停：停止接受新排程，等待目前 in-flight chunk 完成後進入 PAUSED"
          onClick={() => void runCommand('pause', (mia) => mia.eegStream.pause())}
        >
          暫停
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!canResume}
          data-tooltip="繼續：先續送緩衝中的 chunk，再恢復串流生產（不補播）"
          onClick={() => void runCommand('resume', (mia) => mia.eegStream.resume())}
        >
          繼續
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!canStop || pendingAction === 'stop'}
          data-tooltip="停止：結束目前串流工作階段並清空佇列／緩衝"
          onClick={() => void runCommand('stop', (mia) => mia.eegStream.stop())}
        >
          停止
        </button>
        <label className="field-inline" data-tooltip="播放速度：只改變 fixture 發送節奏（0.5×–4×），不改變訊號時間軸">
          <span>播放速度</span>
          <select
            aria-label="播放速度"
            value={SPEED_OPTIONS.includes(state.speed) ? state.speed : 1}
            disabled={!canSpeed}
            onChange={(e) => handleSpeedChange(e.target.value)}
          >
            {SPEED_OPTIONS.map((speed) => (
              <option key={speed} value={speed}>
                {speedLabel(speed)}
              </option>
            ))}
          </select>
        </label>
        <label className="field-inline" data-tooltip="波形振幅：即時波形畫布的顯示電壓刻度（µV）">
          <span>波形振幅</span>
          <select
            aria-label="即時波形振幅刻度"
            value={amplitudeUv}
            onChange={(e) => setAmplitudeUv(Number(e.target.value))}
          >
            {AMPLITUDE_OPTIONS.map((value) => (
              <option key={value} value={value}>
                {value} µV
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="eeg-stream-status-line">
        <span
          className="eeg-stream-status-indicator"
          data-testid="eeg-stream-status-indicator"
          data-state={indicator}
        >
          <span
            className="eeg-stream-status-dot"
            role="img"
            aria-label={`串流狀態：${indicatorLabel}`}
            data-tooltip={`串流狀態：${indicatorLabel}（模擬 fixture 重播）`}
            data-state={indicator}
          />
          <span className="eeg-stream-status-text">串流狀態：{indicatorLabel}</span>
        </span>
        <span className="eeg-stream-status-badge" data-state={state.connectionState}>
          {overallStatusText(state)}
        </span>
        <span className="muted small" role="status" aria-live="polite">
          狀態：{overallStatusText(state)}（連線：{connectionLabel(state.connectionState)}；工作階段：
          {displaySessionLabel(state)}
          {state.reason ? `；原因：${state.reason}` : ''}）
        </span>
      </div>

      {actionError ? (
        <div className="error-box" role="alert">
          <span>操作失敗：{actionError}</span>
        </div>
      ) : null}

      {warnings.map((warning) => (
        <div key={warning} className="error-box eeg-stream-warning" role="alert">
          <span>{warning}</span>
        </div>
      ))}

      {droppedWarning ? (
        <div className="error-box eeg-stream-warning" role="alert">
          <span>
            資料丟棄／序列缺口：伺服器丟棄 {state.droppedChunks} chunks（
            {state.droppedSamples} 樣本）、代理丟棄 {state.proxyDroppedChunks} chunks（
            {state.proxyDroppedSamples} 樣本）、missed {state.missedChunks} 筆、重複{' '}
            {state.duplicateChunks} 筆；波形已於缺口處中斷，不連接或插值。
          </span>
        </div>
      ) : null}

      {incompleteWarning ? (
        <div className="error-box eeg-stream-warning" role="alert">
          <span>
            串流不完整／尾段遺失：已套用 {state.receivedChunks}／{state.totalChunks || '—'}{' '}
            chunks，尾段遺失 {missingTailCount} 筆；不宣稱完整播放，缺少的尾段不會被補畫或插值。
          </span>
        </div>
      ) : null}

      {showComplete ? (
        <div className="eeg-stream-complete" role="note">
          串流已完整結束：已套用 {state.receivedChunks}／{state.totalChunks} chunks。
        </div>
      ) : null}

      <EegStreamCanvas amplitudeUv={amplitudeUv} active={active} />

      <EegDspPreview />

      <EegInferencePanel active={active} />

      <dl className="eeg-stream-metrics" aria-label="即時串流監控">
        <div>
          <dt>連線狀態</dt>
          <dd>
            {connectionLabel(state.connectionState)}
            {state.reconnectAttempt > 0 ? `（第 ${state.reconnectAttempt} 次重試）` : ''}
          </dd>
        </div>
        <div>
          <dt>工作階段</dt>
          <dd>{displaySessionLabel(state)}</dd>
        </div>
        <div>
          <dt>速度</dt>
          <dd>{speedLabel(state.speed)}</dd>
        </div>
        <div>
          <dt>延遲</dt>
          <dd>{Math.round(state.lastLatencyMs)} ms</dd>
        </div>
        <div>
          <dt>最後序列</dt>
          <dd>{state.lastSequence === null ? '—' : state.lastSequence}</dd>
        </div>
        <div>
          <dt>已接收 chunks／樣本</dt>
          <dd>
            {state.receivedChunks}／{state.receivedSamples}
          </dd>
        </div>
        <div>
          <dt>totalChunks／totalSamples</dt>
          <dd>
            {state.totalChunks}／{state.totalSamples}
          </dd>
        </div>
        <div>
          <dt>missingTailChunks</dt>
          <dd>{state.missingTailChunks}</dd>
        </div>
        <div>
          <dt>incomplete</dt>
          <dd>{state.incomplete || incompleteWarning ? 'true（不完整）' : 'false'}</dd>
        </div>
        <div>
          <dt>伺服器 dropped chunks／樣本</dt>
          <dd>
            {state.droppedChunks}／{state.droppedSamples}
          </dd>
        </div>
        <div>
          <dt>代理 proxyDropped chunks／樣本</dt>
          <dd>
            {state.proxyDroppedChunks}／{state.proxyDroppedSamples}
          </dd>
        </div>
        <div>
          <dt>missed／duplicate</dt>
          <dd>
            {state.missedChunks}／{state.duplicateChunks}
          </dd>
        </div>
        <div>
          <dt>暫停意圖</dt>
          <dd>
            {state.pausePending
              ? '等待暫停確認'
              : state.userPauseIntent
                ? '已保留暫停意圖'
                : '無'}
          </dd>
        </div>
      </dl>
    </section>
  )
}

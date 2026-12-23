import { useMemo } from 'react'
import type { BackendBandPowers, EegPsdResult } from '../../../shared/types'
import { eegChannelTooltip } from '../lib/eeg-channel-info'
import { useAppStore } from '../store/app-store'
import { useEngineStore } from '../store/engine-store'
import { useEegStore } from '../store/eeg-store'
import { ENGINE_STATE_LABELS, ENGINE_SOURCE_LABELS } from '../store/engine-store'

const BAND_KEYS: Array<{ key: keyof BackendBandPowers; label: string }> = [
  { key: 'delta', label: 'δ' },
  { key: 'theta', label: 'θ' },
  { key: 'alpha', label: 'α' },
  { key: 'beta', label: 'β' },
  { key: 'gamma', label: 'γ' }
]

function formatOptionalHz(value: number | null): string {
  return value === null ? '—' : `${value} Hz`
}

function PsdChart({ psd }: { psd: EegPsdResult }): React.JSX.Element {
  const points = useMemo(() => {
    const width = 280
    const height = 120
    const padLeft = 34
    const padBottom = 20
    const padTop = 8
    const padRight = 8
    const n = Math.min(psd.freqs.length, psd.psdDb.length)
    if (n === 0) return { width, height, polyline: '', minDb: 0, maxDb: 0, maxFreq: 0, plotLeft: padLeft, plotRight: width - padRight, plotTop: padTop, plotBottom: height - padBottom }
    const freqs = psd.freqs.slice(0, n)
    const dbs = psd.psdDb.slice(0, n)
    const maxFreq = Math.max(1, freqs[n - 1] ?? 0)
    let minDb = Infinity
    let maxDb = -Infinity
    for (const db of dbs) {
      if (!Number.isFinite(db)) continue
      if (db < minDb) minDb = db
      if (db > maxDb) maxDb = db
    }
    if (!Number.isFinite(minDb) || !Number.isFinite(maxDb)) {
      minDb = -100
      maxDb = 0
    }
    if (maxDb - minDb < 1) maxDb = minDb + 1
    const plotWidth = width - padLeft - padRight
    const plotHeight = height - padTop - padBottom
    const parts: string[] = []
    for (let i = 0; i < n; i++) {
      const f = freqs[i] as number
      const db = Number.isFinite(dbs[i]) ? (dbs[i] as number) : minDb
      const x = padLeft + (f / maxFreq) * plotWidth
      const y = padTop + (1 - (db - minDb) / (maxDb - minDb)) * plotHeight
      parts.push(`${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`)
    }
    return {
      width,
      height,
      polyline: parts.join(' '),
      minDb,
      maxDb,
      maxFreq,
      plotLeft: padLeft,
      plotRight: width - padRight,
      plotTop: padTop,
      plotBottom: height - padBottom
    }
  }, [psd])

  return (
    <div className="psd-chart">
      <svg
        viewBox={`0 0 ${points.width} ${points.height}`}
        role="img"
        aria-label={`功率譜密度圖，峰值頻率 ${psd.peakFrequency.toFixed(2)} Hz`}
        className="psd-svg"
        data-tooltip={`功率譜密度（PSD）圖：顯示 ${psd.channel} 通道的 Welch PSD 曲線，峰值頻率 ${psd.peakFrequency.toFixed(2)} Hz`}
      >
        <rect x="0" y="0" width={points.width} height={points.height} fill="#0b1117" rx="4" />
        <line
          x1={points.plotLeft}
          y1={points.plotBottom}
          x2={points.plotRight}
          y2={points.plotBottom}
          stroke="#3a4b5c"
          strokeWidth="1"
        />
        <line
          x1={points.plotLeft}
          y1={points.plotTop}
          x2={points.plotLeft}
          y2={points.plotBottom}
          stroke="#3a4b5c"
          strokeWidth="1"
        />
        {points.polyline ? (
          <path d={points.polyline} fill="none" stroke="#6cc7ff" strokeWidth="1.5" />
        ) : null}
        <text x={points.plotLeft} y={points.height - 5} fill="#8aa0b5" fontSize="9">
          0 Hz
        </text>
        <text x={points.plotRight} y={points.height - 5} fill="#8aa0b5" fontSize="9" textAnchor="end">
          {points.maxFreq.toFixed(1)} Hz
        </text>
        <text x="4" y={points.plotTop + 8} fill="#8aa0b5" fontSize="9">
          dB
        </text>
      </svg>
      <div className="psd-summary">
        <span>
          峰值頻率：<strong>{psd.peakFrequency.toFixed(2)} Hz</strong>
        </span>
        <span className="muted small">
          頻率範圍 0–{points.maxFreq.toFixed(1)} Hz · dB 範圍 {points.minDb.toFixed(1)} 至 {points.maxDb.toFixed(1)} dB
        </span>
      </div>
    </div>
  )
}

export function EegSidePane(): React.JSX.Element {
  const files = useEegStore((s) => s.files)
  const activeFileId = useEegStore((s) => s.activeFileId)
  const selectedChannel = useEegStore((s) => s.selectedChannel)
  const psd = useEegStore((s) => s.psd)
  const psdLoading = useEegStore((s) => s.psdLoading)
  const psdError = useEegStore((s) => s.psdError)
  const jumpToAnnotation = useEegStore((s) => s.jumpToAnnotation)
  const analysis = useEegStore((s) => s.analysis)
  const analysisLoading = useEegStore((s) => s.analysisLoading)
  const analysisError = useEegStore((s) => s.analysisError)
  const runRemoteAnalysis = useEegStore((s) => s.runRemoteAnalysis)
  const engine = useEngineStore((s) => s.status)
  const backendUrl = useAppStore((s) => s.snapshot?.backend.url ?? null)

  const meta = files.find((f) => f.fileId === activeFileId) ?? null
  const annotations = useMemo(
    () => (meta ? [...meta.annotations].sort((a, b) => a.onset - b.onset) : []),
    [meta]
  )

  if (!meta) {
    return (
      <div className="side-empty">
        <p>尚未載入 EEG 檔案。</p>
        <p className="muted small">開啟 EEG 檔案後，這裡會顯示錄製資訊、引擎狀態、通道頻譜與事件清單。</p>
      </div>
    )
  }

  const channelInfo = meta.channels.find((c) => c.name === selectedChannel) ?? null
  const showPsd = psd && psd.channel === selectedChannel && psd.fileId === meta.fileId

  return (
    <div className="side-pane-body">
      <section aria-label="錄製資訊" className="side-section">
        <h3>錄製資訊</h3>
        <dl className="summary-list">
          <dt>檔名</dt>
          <dd>{meta.name}</dd>
          <dt>格式</dt>
          <dd>{meta.format}</dd>
          <dt>取樣率</dt>
          <dd>{meta.sfreq} Hz</dd>
          <dt>通道數</dt>
          <dd>{meta.nChannels}</dd>
          <dt>訊號長度</dt>
          <dd>{meta.durationSec.toFixed(2)} 秒</dd>
          <dt>記錄起始時間</dt>
          <dd>{meta.startTime ?? '—'}</dd>
          <dt>高通濾波</dt>
          <dd>{formatOptionalHz(meta.highpass)}</dd>
          <dt>低通濾波</dt>
          <dd>{formatOptionalHz(meta.lowpass)}</dd>
          <dt>註記數量</dt>
          <dd>{meta.nAnnotations}</dd>
        </dl>
      </section>

      <section aria-label="EEG 引擎狀態" className="side-section">
        <h3>EEG 引擎</h3>
        <div className="engine-status-line">
          <span className={`engine-state-chip engine-${engine.state}`}>
            {ENGINE_STATE_LABELS[engine.state]}
          </span>
          {engine.mneVersion ? <span className="muted small">MNE {engine.mneVersion}</span> : null}
        </div>
        {engine.pythonPath ? (
          <p className="mono small break-all muted">
            {engine.pythonPath}
            {engine.resolvedFrom ? `（${ENGINE_SOURCE_LABELS[engine.resolvedFrom]}）` : ''}
          </p>
        ) : null}
        {engine.message ? <p className="muted small">{engine.message}</p> : null}
      </section>

      <section aria-label="所選通道與頻譜" className="side-section">
        <h3>所選通道</h3>
        {channelInfo ? (
          <dl className="summary-list">
            <dt>名稱</dt>
            <dd data-tooltip={eegChannelTooltip(channelInfo.name, channelInfo.type, channelInfo.unit)}>
              {channelInfo.name}
            </dd>
            <dt>類型</dt>
            <dd>{channelInfo.type}</dd>
            <dt>單位</dt>
            <dd>{channelInfo.unit}</dd>
          </dl>
        ) : (
          <p className="muted small">請在左側通道清單選擇通道。</p>
        )}
        {selectedChannel ? (
          psdError ? (
            <p className="field-error" role="alert">
              頻譜計算失敗：{psdError}
            </p>
          ) : psdLoading && !showPsd ? (
            <p className="muted small" role="status">
              頻譜計算中…
            </p>
          ) : showPsd ? (
            <PsdChart psd={psd} />
          ) : (
            <p className="muted small">尚未取得頻譜資料。</p>
          )
        ) : null}
      </section>

      <section aria-label="遠端 GPU 分析" className="side-section remote-analysis-section">
        <h3>遠端 GPU 分析</h3>
        {!backendUrl ? (
          <>
            <p className="muted small">
              尚未設定遠端後端（x570 GPU 伺服器）。請於設定頁的「遠端後端」填入 Backend URL 與 Token。
            </p>
            <button
              type="button"
              className="btn btn-small"
              data-tooltip="前往設定：開啟「設定 → 遠端後端」以填入 x570 GPU 後端 URL 與 Token"
              onClick={() => {
                const app = useAppStore.getState()
                app.setSettingsCategory('backend')
                app.setActiveModule('settings')
              }}
            >
              前往設定
            </button>
          </>
        ) : (
          <>
            <p className="muted small">後端：{backendUrl}</p>
            <div className="remote-analysis-actions">
              <button
                type="button"
                className="btn btn-small"
                disabled={analysisLoading}
                data-tooltip="執行遠端分析：將目前 EEG 送往已設定的 x570 GPU 後端計算頻帶功率與主頻"
                onClick={() => void runRemoteAnalysis()}
              >
                {analysisLoading ? '分析中…' : '執行遠端分析'}
              </button>
            </div>
            {analysisError ? (
              <p className="field-error" role="alert">
                遠端分析失敗：{analysisError}
              </p>
            ) : null}
            {analysis ? (
              <div className="remote-analysis-result">
                <p className="small">
                  引擎：{analysis.engine.name} {analysis.engine.version} · 裝置：
                  {analysis.engine.device === 'cuda:0'
                    ? `CUDA（${analysis.engine.deviceName}）`
                    : 'CPU'}
                  {analysis.engine.cudaAvailable ? ' · CUDA 可用' : ' · 無 CUDA'}
                </p>
                <p className="muted small">
                  耗時 {Math.round(analysis.elapsedMs)} ms · PyTorch {analysis.engine.torchVersion} · MNE{' '}
                  {analysis.engine.mneVersion} · 分析長度 {analysis.file.analyzedSeconds.toFixed(2)} 秒（檔案{' '}
                  {analysis.file.durationSec.toFixed(2)} 秒）
                </p>
                <table className="remote-analysis-table" aria-label="遠端分析結果">
                  <thead>
                    <tr>
                      <th scope="col">通道</th>
                      <th scope="col">主頻 Hz</th>
                      {BAND_KEYS.map((band) => (
                        <th key={band.key} scope="col">
                          {band.label} %
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {analysis.channels.map((channel) => (
                      <tr key={channel.name}>
                        <td data-tooltip={eegChannelTooltip(channel.name)}>{channel.name}</td>
                        <td>{channel.dominantFrequencyHz.toFixed(1)}</td>
                        {BAND_KEYS.map((band) => (
                          <td key={band.key}>
                            {Math.round((channel.relativeBands[band.key] ?? 0) * 100)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </>
        )}
      </section>

      <section aria-label="事件註記" className="side-section">
        <h3>事件註記（{annotations.length}）</h3>
        {annotations.length === 0 ? (
          <p className="muted small">無事件</p>
        ) : (
          <ul className="annotation-list">
            {annotations.map((annotation, index) => (
              <li key={`${annotation.onset}-${annotation.description}-${index}`}>
                <button
                  type="button"
                  className="annotation-button"
                  data-tooltip={`事件註記：${annotation.description}（${annotation.onset.toFixed(2)} 秒，持續 ${annotation.duration.toFixed(2)} 秒）；點擊將時間視窗移至事件位置`}
                  onClick={() => jumpToAnnotation(annotation.onset)}
                >
                  <span className="annotation-onset">{annotation.onset.toFixed(2)} 秒</span>
                  <span>{annotation.description}</span>
                  <span className="muted small">持續 {annotation.duration.toFixed(2)} 秒</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

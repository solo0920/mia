import { useCallback, useMemo, useRef, useState } from 'react'
import type {
  AnalysisFoundationOperation,
  AnalysisFoundationToolResult
} from '../../../shared/analysis'
import type { EegChannel } from '../../../shared/types'
import { buildEegReportJson, previewToSvg, waveformToSvg } from '../lib/eeg-report'
import { eegChannelTooltip } from '../lib/eeg-channel-info'
import { errorText, getMia } from '../lib/mia'
import { useAppStore } from '../store/app-store'
import { useEegAnalysisStore } from '../store/eeg-analysis-store'

interface ToolState {
  loading: boolean
  error: string | null
  result: AnalysisFoundationToolResult | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function numberText(value: unknown, digits = 4): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return value.toFixed(digits)
}

function useToolRunner(
  sourcePath: string | undefined,
  onResult?: (operation: AnalysisFoundationOperation, result: AnalysisFoundationToolResult) => void
): ToolState & {
  run: (operation: AnalysisFoundationOperation, params?: Record<string, unknown>) => Promise<AnalysisFoundationToolResult | null>
  clear: () => void
} {
  const [state, setState] = useState<ToolState>({ loading: false, error: null, result: null })
  const run = useCallback(
    async (operation: AnalysisFoundationOperation, params: Record<string, unknown> = {}) => {
      if (!sourcePath) {
        setState({ loading: false, error: '請先開啟 EEG 檔案', result: null })
        return null
      }
      const mia = getMia()
      if (!mia) {
        setState({ loading: false, error: '分析服務無法使用', result: null })
        return null
      }
      setState({ loading: true, error: null, result: null })
      try {
        const res = await mia.eegAnalysis.runFoundationTool({ sourcePath, operation, params })
        if (!res.ok) {
          setState({ loading: false, error: res.error.message, result: null })
          return null
        }
        setState({ loading: false, error: null, result: res.data })
        onResult?.(operation, res.data)
        return res.data
      } catch (err) {
        setState({
          loading: false,
          error: err instanceof Error ? err.message : String(err),
          result: null
        })
        return null
      }
    },
    [sourcePath, onResult]
  )
  const clear = useCallback(() => setState({ loading: false, error: null, result: null }), [])
  return { ...state, run, clear }
}

function ToolError({ error }: { error: string | null }): React.JSX.Element | null {
  if (!error) return null
  return (
    <div className="error-box" role="alert">
      {error}
    </div>
  )
}

function MontageEditorSection({
  sourcePath,
  channels,
  onResult
}: {
  sourcePath: string | undefined
  channels: EegChannel[]
  onResult: (op: AnalysisFoundationOperation, result: AnalysisFoundationToolResult) => void
}): React.JSX.Element {
  const tool = useToolRunner(sourcePath, onResult)
  const addReferencePlanStep = useEegAnalysisStore((s) => s.addReferencePlanStep)
  const pushToast = useAppStore((s) => s.pushToast)
  const [montageName, setMontageName] = useState('standard_1005')
  const [mode, setMode] = useState<'average' | 'channels' | 'bipolar'>('bipolar')
  const [montageData, setMontageData] = useState<Record<string, unknown> | null>(null)
  const [referenceChannels, setReferenceChannels] = useState<string[]>([])
  const [pairs, setPairs] = useState<string[][]>([])
  const [pendingPairStart, setPendingPairStart] = useState<string | null>(null)
  const [positionsOverride, setPositionsOverride] = useState<Record<string, { x: number; y: number }>>({})
  const [dragging, setDragging] = useState<string | null>(null)
  const [saveStatus, setSaveStatus] = useState<string | null>(null)
  const svgRef = useRef<SVGSVGElement>(null)

  const positions2d = useMemo(() => {
    const raw = asRecord(asRecord(montageData).positions_2d)
    const points: Record<string, { x: number; y: number }> = {}
    for (const [name, value] of Object.entries(raw)) {
      if (Array.isArray(value) && value.length >= 2) {
        const x = Number(value[0])
        const y = Number(value[1])
        if (Number.isFinite(x) && Number.isFinite(y)) points[name] = { x, y }
      }
    }
    return points
  }, [montageData])

  const availableChannels = useMemo(() => {
    const available = asArray(asRecord(montageData).available_channels).filter(
      (item): item is string => typeof item === 'string'
    )
    return available.length > 0 ? available : Object.keys(positions2d)
  }, [montageData, positions2d])

  const mapped = useMemo(() => {
    const names = Object.keys(positions2d)
    if (names.length === 0) return {} as Record<string, { cx: number; cy: number }>
    const xs = names.map((name) => positions2d[name]!.x)
    const ys = names.map((name) => positions2d[name]!.y)
    const minX = Math.min(...xs)
    const maxX = Math.max(...xs)
    const minY = Math.min(...ys)
    const maxY = Math.max(...ys)
    const spanX = Math.max(maxX - minX, 1e-6)
    const spanY = Math.max(maxY - minY, 1e-6)
    const result: Record<string, { cx: number; cy: number }> = {}
    for (const name of names) {
      const override = positionsOverride[name]
      if (override) {
        result[name] = { cx: override.x, cy: override.y }
        continue
      }
      const point = positions2d[name]!
      result[name] = {
        cx: 24 + ((point.x - minX) / spanX) * 172,
        cy: 196 - ((point.y - minY) / spanY) * 172
      }
    }
    return result
  }, [positions2d, positionsOverride])

  const loadMontage = async (): Promise<void> => {
    const result = await tool.run('montage', { montage: montageName })
    if (result) {
      setMontageData(result.result)
      setPositionsOverride({})
    }
  }

  const validatePlan = async (): Promise<void> => {
    const result = await tool.run('montage', {
      montage: montageName,
      mode,
      referenceChannels,
      pairs
    })
    if (result) setMontageData(result.result)
  }

  const handleChannelClick = (name: string): void => {
    if (mode === 'average') return
    if (mode === 'channels') {
      setReferenceChannels((current) =>
        current.includes(name) ? current.filter((item) => item !== name) : [...current, name]
      )
      return
    }
    if (!pendingPairStart) {
      setPendingPairStart(name)
      return
    }
    if (pendingPairStart === name) {
      setPendingPairStart(null)
      return
    }
    const pair = [pendingPairStart, name]
    setPairs((current) => {
      const exists = current.some(
        (item) =>
          (item[0] === pair[0] && item[1] === pair[1]) || (item[0] === pair[1] && item[1] === pair[0])
      )
      return exists ? current : [...current, pair]
    })
    setPendingPairStart(null)
  }

  const handlePointerMove = (event: React.PointerEvent<SVGSVGElement>): void => {
    if (!dragging) return
    const svg = svgRef.current
    if (!svg) return
    try {
      const rect = svg.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const x = Math.min(196, Math.max(24, ((event.clientX - rect.left) / rect.width) * 220))
      const y = Math.min(196, Math.max(24, ((event.clientY - rect.top) / rect.height) * 220))
      setPositionsOverride((current) => ({ ...current, [dragging]: { x, y } }))
    } catch {
      /* drag is optional in restricted environments */
    }
  }

  const plan = useMemo(() => {
    const raw = asRecord(montageData).reference_plan
    if (!isRecord(raw)) return null
    const params = asRecord(raw.params)
    const type = params.type
    if (type !== 'average' && type !== 'channels' && type !== 'bipolar') return null
    return {
      type,
      channels: asArray(params.channels).filter((item): item is string => typeof item === 'string'),
      pairs: asArray(params.pairs).map((pair) =>
        asArray(pair).filter((item): item is string => typeof item === 'string')
      )
    } as { type: 'average' | 'channels' | 'bipolar'; channels: string[]; pairs: string[][] }
  }, [montageData])

  const exportMontage = async (): Promise<void> => {
    const mia = getMia()
    if (!mia) return
    const payload = {
      schema_version: 1,
      research_only: true,
      montage: montageName,
      mode,
      referenceChannels,
      pairs,
      positions_2d: Object.fromEntries(
        Object.entries(mapped).map(([name, point]) => [
          name,
          [Number((((point.cx - 24) / 172)).toFixed(6)), Number((((196 - point.cy) / 172)).toFixed(6))]
        ])
      ),
      reference_plan: plan,
      coordinate_sha256: asRecord(montageData).coordinate_sha256 ?? null
    }
    const res = await mia.eegAnalysis.saveReport({
      suggestedName: 'montage-plan.json',
      mimeType: 'application/json',
      contentText: `${JSON.stringify(payload, null, 2)}\n`
    })
    if (!res.ok) setSaveStatus(`匯出失敗：${errorText(res.error, '無法匯出 Montage')}`)
    else if (res.data.canceled) setSaveStatus('已取消匯出 Montage')
    else setSaveStatus(`已匯出 Montage JSON：${res.data.path}`)
  }

  const missingChannels = asArray(asRecord(montageData).missing_channels).filter(
    (item): item is string => typeof item === 'string'
  )

  return (
    <section className="analysis-section" aria-label="Montage 互動編輯器">
      <h4>Montage 互動編輯器</h4>
      <p className="muted small">
        載入標準 montage 座標後可拖曳電極、選擇 reference channels 或 bipolar pairs，並由 Python worker 驗證後加入 Recipe 的 reference 步驟；缺座標不猜測。
      </p>
      <div className="analysis-foundation-controls">
        <label className="field-inline">
          <span>Montage</span>
          <input
            type="text"
            aria-label="Montage 名稱"
            value={montageName}
            onChange={(event) => setMontageName(event.target.value)}
            placeholder="standard_1005"
          />
        </label>
        <button
          type="button"
          className="btn btn-small"
          disabled={tool.loading}
          data-tooltip="載入 Montage 座標：由 Python worker 載入標準 10-05 電極 2D 座標，供互動編輯與 reference 驗證"
          onClick={() => void loadMontage()}
        >
          {tool.loading ? '讀取中…' : '載入 Montage 座標'}
        </button>
        <label className="field-inline">
          <span>模式</span>
          <select
            aria-label="Montage reference 模式"
            value={mode}
            onChange={(event) => {
              setMode(event.target.value as 'average' | 'channels' | 'bipolar')
              setPendingPairStart(null)
            }}
          >
            <option value="average">Average reference</option>
            <option value="channels">Channel reference</option>
            <option value="bipolar">Bipolar pairs</option>
          </select>
        </label>
      </div>
      <ToolError error={tool.error} />
      {montageData ? (
        <>
          <div className="analysis-montage-editor">
            <svg
              ref={svgRef}
              viewBox="0 0 220 220"
              role="img"
              aria-label="Montage 互動電極畫布"
              className="analysis-montage-svg"
              data-tooltip="Montage 互動電極畫布：拖曳電極可調整顯示位置；點擊電極可選取 reference channel 或建立 bipolar pair"
              onPointerMove={handlePointerMove}
              onPointerUp={() => setDragging(null)}
              onPointerLeave={() => setDragging(null)}
            >
              <rect x="0" y="0" width="220" height="220" fill="#0b1117" rx="8" />
              <circle cx="110" cy="110" r="96" fill="none" stroke="#24313d" strokeWidth="1" />
              {pairs.map((pair) => {
                const a = mapped[pair[0]!]
                const b = mapped[pair[1]!]
                if (!a || !b) return null
                return (
                  <line
                    key={`${pair[0]}-${pair[1]}`}
                    x1={a.cx}
                    y1={a.cy}
                    x2={b.cx}
                    y2={b.cy}
                    stroke="#ffcf6e"
                    strokeWidth="1.5"
                  />
                )
              })}
              {availableChannels.map((name) => {
                const point = mapped[name]
                if (!point) return null
                const isReference = referenceChannels.includes(name)
                const isPending = pendingPairStart === name
                const inPair = pairs.some((pair) => pair.includes(name))
                const color = isReference || isPending || inPair ? '#ffcf6e' : '#6cc7ff'
                return (
                  <g key={name}>
                    <circle
                      cx={point.cx}
                      cy={point.cy}
                      r={isReference || isPending ? 8.5 : 7}
                      fill={isReference || isPending || inPair ? 'rgba(255,207,110,0.25)' : 'rgba(108,199,255,0.12)'}
                      stroke={color}
                      strokeWidth="1.5"
                      data-electrode={name}
                      role="button"
                      tabIndex={0}
                      aria-label={`電極 ${name}${isReference ? '（參考）' : ''}`}
                      data-tooltip={`${eegChannelTooltip(name)}；點擊可選取為 reference／bipolar 電極，拖曳可調整顯示位置`}
                      onClick={() => handleChannelClick(name)}
                      onPointerDown={(event) => {
                        event.preventDefault()
                        setDragging(name)
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          handleChannelClick(name)
                        }
                      }}
                    />
                    <text
                      x={point.cx}
                      y={point.cy + 3}
                      textAnchor="middle"
                      fontSize="8"
                      fill="#e6edf3"
                      pointerEvents="none"
                    >
                      {name}
                    </text>
                  </g>
                )
              })}
            </svg>
            <div className="analysis-montage-editor-side">
              <p className="small">
                可用電極 {availableChannels.length} · 缺座標 {missingChannels.length > 0 ? missingChannels.join('、') : '無'}
              </p>
              <p className="muted small">
                {mode === 'channels'
                  ? `已選 reference channels：${referenceChannels.join('、') || '（尚未選擇）'}`
                  : mode === 'bipolar'
                    ? `Bipolar pairs：${pairs.map((pair) => pair.join('-')).join('、') || '（尚未配對）'}${pendingPairStart ? `；等待第二個電極（起點 ${pendingPairStart}）` : ''}`
                    : 'Average reference 使用所有未排除 EEG 通道；可拖曳電極調整顯示位置。'}
              </p>
              <div className="form-actions">
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={tool.loading}
                  data-tooltip="驗證 Montage 並產生 Reference 計畫：由 Python worker 驗證目前 reference channels／bipolar pairs 並計算 plan hash"
                  onClick={() => void validatePlan()}
                >
                  驗證 Montage 並產生 Reference 計畫
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={referenceChannels.length === 0 && pairs.length === 0}
                  data-tooltip="清除選取／重設座標：取消所有 reference 與 bipolar 選取，並還原電極顯示位置"
                  onClick={() => {
                    setReferenceChannels([])
                    setPairs([])
                    setPendingPairStart(null)
                    setPositionsOverride({})
                  }}
                >
                  清除選取／重設座標
                </button>
              </div>
              {plan ? (
                <div className="analysis-montage-plan" aria-label="Montage Reference 計畫">
                  <p className="small">
                    Python reference plan：{plan.type}
                    {plan.type === 'channels' ? `（${plan.channels.join('、')}）` : ''}
                    {plan.type === 'bipolar' ? `（${plan.pairs.map((pair) => pair.join('-')).join('、')}）` : ''}
                  </p>
                  <p className="muted small mono break-all">
                    plan_sha256：{String(asRecord(montageData).reference_plan_sha256 ?? '—')}
                  </p>
                  <div className="form-actions">
                    <button
                      type="button"
                      className="btn btn-small btn-primary"
                      data-tooltip="加入 Recipe Reference 步驟：將已驗證的 reference plan 加入分析 Recipe 的 reference 步驟"
                      onClick={() => {
                        addReferencePlanStep(plan)
                        pushToast('success', '已將驗證後的 Reference 步驟加入 Recipe')
                      }}
                    >
                      加入 Recipe Reference 步驟
                    </button>
                    <button
                      type="button"
                      className="btn btn-small"
                      data-tooltip="匯出編輯後 Montage JSON：將目前電極位置與 reference plan 另存為 JSON 檔"
                      onClick={() => void exportMontage()}
                    >
                      匯出編輯後 Montage JSON
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
          {saveStatus ? (
            <p className="muted small" role="status">
              {saveStatus}
            </p>
          ) : null}
        </>
      ) : (
        <p className="muted small">
          尚未載入 Montage；按「載入 Montage 座標」開始（來源 EEG 通道：{channels.filter((ch) => ch.type === 'eeg').length}）。
        </p>
      )}
    </section>
  )
}

function ErpSection({
  sourcePath,
  onResult
}: {
  sourcePath: string | undefined
  onResult: (op: AnalysisFoundationOperation, result: AnalysisFoundationToolResult) => void
}): React.JSX.Element {
  const tool = useToolRunner(sourcePath, onResult)
  const [tmin, setTmin] = useState('0')
  const [tmax, setTmax] = useState('1')
  const [maxEvents, setMaxEvents] = useState('100')
  const data = asRecord(tool.result?.result)
  const labels = asArray(data.labels).filter(isRecord) as Array<Record<string, unknown>>
  const svg = useMemo(() => {
    const first = labels[0]
    if (!first) return null
    const channels = asArray(first.channels).filter(isRecord) as Array<Record<string, unknown>>
    if (channels.length === 0) return null
    return waveformToSvg({
      title: `ERP ${String(first.label)}（n=${String(first.trialCount)}）`,
      channels: channels.slice(0, 6).map((channel) => ({
        name: String(channel.name),
        samples: asArray(channel.mean).filter((item): item is number => typeof item === 'number')
      })),
      width: 640,
      rowHeight: 58,
      maxPoints: 180,
      note: '研究用 ERP 平均波形；非臨床診斷。'
    })
  }, [labels])
  return (
    <section className="analysis-section" aria-label="ERP 分析">
      <h4>Epochs／ERP 分析</h4>
      <p className="muted small">
        以來源 annotation 事件切 epochs（半開區間），計算各 label 的平均 ERP、峰值潛時與 trial 數；研究用途。
      </p>
      <div className="analysis-foundation-controls">
        <label className="field-inline">
          <span>tmin (s)</span>
          <input type="number" aria-label="ERP tmin" step="0.1" value={tmin} onChange={(event) => setTmin(event.target.value)} />
        </label>
        <label className="field-inline">
          <span>tmax (s)</span>
          <input type="number" aria-label="ERP tmax" step="0.1" value={tmax} onChange={(event) => setTmax(event.target.value)} />
        </label>
        <label className="field-inline">
          <span>最多事件</span>
          <input type="number" aria-label="ERP 最多事件" min={1} max={2000} value={maxEvents} onChange={(event) => setMaxEvents(event.target.value)} />
        </label>
        <button
          type="button"
          className="btn btn-small"
          disabled={tool.loading}
          data-tooltip="計算 ERP：依 annotation 事件切 epochs，計算各 label 的平均 ERP、峰值振幅與潛時"
          onClick={() =>
            void tool.run('erp', {
              tminSec: Number(tmin),
              tmaxSec: Number(tmax),
              maxEvents: Number(maxEvents),
              maxChannels: 8,
              maxPoints: 160
            })
          }
        >
          {tool.loading ? 'ERP 計算中…' : '計算 ERP'}
        </button>
      </div>
      <ToolError error={tool.error} />
      {tool.result ? (
        <div aria-label="ERP 結果">
          <p className="small">
            epochs {String(data.n_times)} 點 · tmin {String(data.tmin_sec)}–tmax {String(data.tmax_sec)} s · 邊界略過{' '}
            {String(data.skipped_edges)} · epochs hash <span className="mono small">{String(data.epochs_sha256)}</span>
          </p>
          {svg ? (
            <div
              className="analysis-svg-output"
              role="img"
              aria-label="ERP 平均波形圖"
              data-tooltip="ERP 平均波形圖：各 label 的 event-related potential 平均波形（研究用途，非臨床診斷）"
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          ) : null}
          <table className="pytorch-table" aria-label="ERP 各 label 峰值">
            <thead>
              <tr>
                <th scope="col">Label</th>
                <th scope="col">Trials</th>
                <th scope="col">通道</th>
                <th scope="col">Mean µV</th>
                <th scope="col">Peak µV</th>
                <th scope="col">Peak 潛時 s</th>
              </tr>
            </thead>
            <tbody>
              {labels.flatMap((label) =>
                asArray(label.channels)
                  .filter(isRecord)
                  .slice(0, 4)
                  .map((channel, index) => (
                    <tr key={`${String(label.label)}-${String(channel.name)}-${index}`}>
                      <td>{String(label.label)}</td>
                      <td>{String(label.trialCount)}</td>
                      <td data-tooltip={eegChannelTooltip(String(channel.name))}>{String(channel.name)}</td>
                      <td>{numberText(channel.mean_amplitude_uv, 3)}</td>
                      <td>{numberText(channel.peak_amplitude_uv, 3)}</td>
                      <td>{numberText(channel.peak_latency_sec, 4)}</td>
                    </tr>
                  ))
              )}
            </tbody>
          </table>
          <p className="muted small">{String(data.research_note ?? '')}</p>
        </div>
      ) : null}
    </section>
  )
}

function TfrTopomapSection({
  sourcePath,
  channels,
  onResult
}: {
  sourcePath: string | undefined
  channels: EegChannel[]
  onResult: (op: AnalysisFoundationOperation, result: AnalysisFoundationToolResult) => void
}): React.JSX.Element {
  const tfrTool = useToolRunner(sourcePath, onResult)
  const topoTool = useToolRunner(sourcePath, onResult)
  const eegChannels = channels.filter((channel) => channel.type === 'eeg')
  const [channel, setChannel] = useState(eegChannels[0]?.name ?? '')
  const [tmin, setTmin] = useState('0')
  const [tmax, setTmax] = useState('20')
  const [fmin, setFmin] = useState('1')
  const [fmax, setFmax] = useState('40')
  const [band, setBand] = useState('alpha')
  const [gridResolution, setGridResolution] = useState('24')

  const tfrData = asRecord(tfrTool.result?.result)
  const tfrSvg = useMemo(() => {
    const matrix = asArray(tfrData.power_db).filter(Array.isArray) as number[][]
    if (matrix.length === 0) return null
    const values = matrix.flat().filter((value): value is number => typeof value === 'number')
    if (values.length === 0) return null
    const min = Math.min(...values)
    const max = Math.max(...values)
    const span = Math.max(max - min, 1e-9)
    const width = 360
    const height = 180
    const rows = matrix.length
    const cols = matrix[0]?.length ?? 0
    if (cols === 0) return null
    const cellW = width / cols
    const cellH = height / rows
    const rects: string[] = []
    for (let r = 0; r < rows; r += 1) {
      const row = matrix[r] ?? []
      for (let c = 0; c < cols; c += 1) {
        const ratio = Math.max(0, Math.min(1, ((row[c] ?? min) - min) / span))
        const red = Math.round(30 + ratio * 225)
        const green = Math.round(60 + ratio * 150)
        const blue = Math.round(120 + (1 - ratio) * 100)
        rects.push(
          `<rect x="${(c * cellW).toFixed(1)}" y="${((rows - 1 - r) * cellH).toFixed(1)}" width="${(cellW + 0.6).toFixed(1)}" height="${(cellH + 0.6).toFixed(1)}" fill="rgb(${red},${green},${blue})" />`
        )
      }
    }
    return {
      html: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="TFR 時頻圖"><rect width="${width}" height="${height}" fill="#0b1117" />${rects.join('')}</svg>`,
      min,
      max
    }
  }, [tfrData])

  const topoData = asRecord(topoTool.result?.result)
  const topoSvg = useMemo(() => {
    const matrix = asArray(topoData.grid_values).filter(Array.isArray) as number[][]
    if (matrix.length === 0) return null
    const values = matrix.flat().filter((value): value is number => typeof value === 'number')
    if (values.length === 0) return null
    const min = Math.min(...values)
    const max = Math.max(...values)
    const span = Math.max(max - min, 1e-9)
    const rows = matrix.length
    const cols = matrix[0]?.length ?? 0
    if (cols === 0) return null
    const cellW = 260 / cols
    const cellH = 260 / rows
    const rects: string[] = []
    for (let r = 0; r < rows; r += 1) {
      const row = matrix[r] ?? []
      for (let c = 0; c < cols; c += 1) {
        const ratio = Math.max(0, Math.min(1, ((row[c] ?? min) - min) / span))
        const red = Math.round(40 + ratio * 210)
        const green = Math.round(150 - ratio * 90)
        const blue = Math.round(230 - ratio * 180)
        rects.push(
          `<rect x="${(c * cellW).toFixed(1)}" y="${((rows - 1 - r) * cellH).toFixed(1)}" width="${(cellW + 0.8).toFixed(1)}" height="${(cellH + 0.8).toFixed(1)}" fill="rgb(${red},${green},${blue})" />`
        )
      }
    }
    return {
      html: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 260 260" width="260" height="260" role="img" aria-label="Topography 地形圖"><rect width="260" height="260" fill="#0b1117" />${rects.join('')}</svg>`,
      min,
      max
    }
  }, [topoData])

  return (
    <section className="analysis-section" aria-label="時頻與地形圖分析">
      <h4>時頻（TFR）與地形圖（Topography）</h4>
      <p className="muted small">
        STFT 時頻功率與頻帶地形圖；依賴標準 montage 電極座標，缺座標時不猜測；僅供研究檢視。
      </p>
      <div className="analysis-foundation-controls">
        <label className="field-inline">
          <span>通道</span>
          <select
            aria-label="TFR 通道"
            data-tooltip="TFR 通道：選擇要計算時頻圖的 EEG 通道"
            value={channel}
            onChange={(event) => setChannel(event.target.value)}
          >
            {eegChannels.map((item) => (
              <option key={item.name} value={item.name}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field-inline">
          <span>tmin</span>
          <input type="number" aria-label="TFR tmin" step="0.5" value={tmin} onChange={(event) => setTmin(event.target.value)} />
        </label>
        <label className="field-inline">
          <span>tmax</span>
          <input type="number" aria-label="TFR tmax" step="0.5" value={tmax} onChange={(event) => setTmax(event.target.value)} />
        </label>
        <label className="field-inline">
          <span>fmin</span>
          <input type="number" aria-label="TFR fmin" step="0.5" value={fmin} onChange={(event) => setFmin(event.target.value)} />
        </label>
        <label className="field-inline">
          <span>fmax</span>
          <input type="number" aria-label="TFR fmax" step="0.5" value={fmax} onChange={(event) => setFmax(event.target.value)} />
        </label>
        <button
          type="button"
          className="btn btn-small"
          disabled={tfrTool.loading || !channel}
          data-tooltip="計算 TFR：對所選通道計算時頻功率（time-frequency representation）與峰值頻率／時間"
          onClick={() =>
            void tfrTool.run('tfr', {
              channel,
              tminSec: Number(tmin),
              tmaxSec: Number(tmax),
              fminHz: Number(fmin),
              fmaxHz: Number(fmax),
              windowSec: 0.5,
              maxPoints: 48,
              maxFreqs: 24
            })
          }
        >
          {tfrTool.loading ? 'TFR 計算中…' : '計算 TFR'}
        </button>
      </div>
      <ToolError error={tfrTool.error} />
      {tfrSvg ? (
        <div aria-label="TFR 結果">
          <div
            className="analysis-svg-output"
            data-tooltip="TFR 時頻圖：橫軸為時間、縱軸為頻率、顏色代表功率（dB）；僅供研究預覽"
            dangerouslySetInnerHTML={{ __html: tfrSvg.html }}
          />
          <p className="muted small">
            {String(tfrData.channel)} · 峰值 {numberText(tfrData.peak_frequency_hz, 2)} Hz @{' '}
            {numberText(tfrData.peak_time_sec, 2)} s · dB {numberText(tfrData.peak_power_db, 2)} · hash{' '}
            <span className="mono small">{String(tfrData.tfr_sha256)}</span>
          </p>
        </div>
      ) : null}
      <div className="analysis-foundation-controls">
        <label className="field-inline">
          <span>地形圖頻帶</span>
          <select aria-label="Topography 頻帶" value={band} onChange={(event) => setBand(event.target.value)}>
            {['delta', 'theta', 'alpha', 'beta', 'gamma'].map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </label>
        <label className="field-inline">
          <span>Grid</span>
          <input
            type="number"
            aria-label="Topography grid resolution"
            min={4}
            max={64}
            value={gridResolution}
            onChange={(event) => setGridResolution(event.target.value)}
          />
        </label>
        <button
          type="button"
          className="btn btn-small"
          disabled={topoTool.loading}
          data-tooltip="計算地形圖：依指定頻帶與標準 montage 座標產生頭皮功率分布圖"
          onClick={() =>
            void topoTool.run('topomap', {
              band,
              gridResolution: Number(gridResolution),
              montage: 'standard_1005'
            })
          }
        >
          {topoTool.loading ? '地形圖計算中…' : '計算地形圖'}
        </button>
      </div>
      <ToolError error={topoTool.error} />
      {topoSvg ? (
        <div aria-label="Topography 結果">
          <div
            className="analysis-svg-output"
            data-tooltip="Topography 地形圖：頭皮上各位置的頻帶功率分布，峰值通道以標記顯示（研究預覽）"
            dangerouslySetInnerHTML={{ __html: topoSvg.html }}
          />
          <p className="small">
            頻帶 {String(topoData.band)}（{numberText(topoData.fmin_hz, 1)}–{numberText(topoData.fmax_hz, 1)} Hz）· 峰值通道{' '}
            <strong>{String(topoData.peak_channel)}</strong> · 缺座標：
            {asArray(topoData.missing_channels).length > 0 ? asArray(topoData.missing_channels).join('、') : '無'} · hash{' '}
            <span className="mono small">{String(topoData.coordinate_sha256)}</span>
          </p>
          <p className="muted small">{String(topoData.research_note ?? '')}</p>
        </div>
      ) : null}
    </section>
  )
}

function IcaSection({
  sourcePath,
  onResult
}: {
  sourcePath: string | undefined
  onResult: (op: AnalysisFoundationOperation, result: AnalysisFoundationToolResult) => void
}): React.JSX.Element {
  const reviewTool = useToolRunner(sourcePath, onResult)
  const applyTool = useToolRunner(sourcePath, onResult)
  const [nComponents, setNComponents] = useState('4')
  const [seed, setSeed] = useState('42')
  const [selected, setSelected] = useState<number[]>([])
  const reviewData = asRecord(reviewTool.result?.result)
  const review = asRecord(reviewData.review)
  const components = asArray(review.components).filter(isRecord) as Array<Record<string, unknown>>
  const applyData = asRecord(applyTool.result?.result)

  const loadIca = async (): Promise<void> => {
    setSelected([])
    const result = await reviewTool.run('ica', {
      maxSeconds: 30,
      nComponents: Number(nComponents),
      seed: Number(seed)
    })
    if (result) {
      const nextReview = asRecord(asRecord(result.result).review)
      const flagged = asArray(nextReview.flagged_components).filter(
        (item): item is number => typeof item === 'number'
      )
      setSelected(flagged)
    }
  }

  const applyDataSvg = useMemo(() => {
    if (!applyData.before || !applyData.after) return null
    const names = asArray(applyData.channel_names).filter((item): item is string => typeof item === 'string')
    const before = asArray(applyData.before).filter(Array.isArray) as number[][]
    const after = asArray(applyData.after).filter(Array.isArray) as number[][]
    if (before.length === 0 || after.length === 0) return null
    return waveformToSvg({
      title: `ICA 清理前後（exclude ${asArray(applyData.excluded_components).join(', ') || 'none'}）`,
      channels: [
        ...before.slice(0, 2).map((samples, index) => ({
          name: `before ${names[index] ?? `Ch${index + 1}`}`,
          samples: samples as number[]
        })),
        ...after.slice(0, 2).map((samples, index) => ({
          name: `after ${names[index] ?? `Ch${index + 1}`}`,
          samples: samples as number[]
        }))
      ],
      width: 640,
      rowHeight: 52,
      maxPoints: 180,
      note: 'ICA 元件清理僅供研究預覽，不修改原始檔。'
    })
  }, [applyData])

  return (
    <section className="analysis-section" aria-label="ICA 元件管理">
      <h4>ICA 元件管理（B2 研究性去噪）</h4>
      <p className="muted small">
        先取得 ICA 元件與規則式 artifact 標記（EOG 相關、高 kurtosis），由人工勾選要排除的元件後再套用清理預覽；不會自動刪除。
      </p>
      <div className="analysis-foundation-controls">
        <label className="field-inline">
          <span>元件數</span>
          <input
            type="number"
            aria-label="ICA 元件數"
            min={1}
            max={16}
            value={nComponents}
            onChange={(event) => setNComponents(event.target.value)}
          />
        </label>
        <label className="field-inline">
          <span>Seed</span>
          <input type="number" aria-label="ICA seed" value={seed} onChange={(event) => setSeed(event.target.value)} />
        </label>
        <button
          type="button"
          className="btn btn-small"
          disabled={reviewTool.loading}
          data-tooltip="取得 ICA 元件：執行 FastICA 並列出各元件 variance、kurtosis、EOG 相關與規則式偽跡標記"
          onClick={() => void loadIca()}
        >
          {reviewTool.loading ? 'ICA 執行中…' : '取得 ICA 元件'}
        </button>
      </div>
      <ToolError error={reviewTool.error} />
      {components.length > 0 ? (
        <div aria-label="ICA 元件清單">
          <ul className="analysis-excluded-list">
            {components.map((component) => {
              const index = Number(component.component)
              const reasons = asArray(component.reasons).filter((item): item is string => typeof item === 'string')
              return (
                <li key={index}>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      aria-label={`排除 ICA 元件 ${index}`}
                      checked={selected.includes(index)}
                      onChange={() =>
                        setSelected((current) =>
                          current.includes(index) ? current.filter((item) => item !== index) : [...current, index]
                        )
                      }
                    />
                    <span>
                      IC {index} · variance {numberText(component.variance, 4)} · kurtosis {numberText(component.kurtosis, 2)} ·
                      EOG corr {numberText(component.max_eog_correlation, 2)}
                      {reasons.length > 0 ? ` · 標記：${reasons.join('、')}` : ''}
                    </span>
                  </label>
                </li>
              )
            })}
          </ul>
          <div className="form-actions">
            <button
              type="button"
              className="btn btn-small"
              disabled={applyTool.loading}
              data-tooltip="套用選取元件清理（預覽）：排除勾選的 ICA 元件並預覽清理前後波形與 RMS 變化"
              onClick={() =>
                void applyTool.run('ica_apply', {
                  maxSeconds: 30,
                  nComponents: Number(nComponents),
                  seed: Number(seed),
                  exclude: selected,
                  maxPoints: 120,
                  maxChannels: 4
                })
              }
            >
              {applyTool.loading ? '套用清理中…' : '套用選取元件清理（預覽）'}
            </button>
            <span className="muted small">
              review hash <span className="mono">{String(review.review_sha256 ?? '—')}</span>
            </span>
          </div>
        </div>
      ) : null}
      <ToolError error={applyTool.error} />
      {applyDataSvg ? (
        <div aria-label="ICA 清理結果">
          <div
            className="analysis-svg-output"
            role="img"
            aria-label="ICA 清理前後波形圖"
            data-tooltip="ICA 清理前後波形圖：比較排除選取元件前後的波形與 RMS（僅預覽，不寫回原始檔）"
            dangerouslySetInnerHTML={{ __html: applyDataSvg }}
          />
          <p className="small">
            RMS {numberText(applyData.before_rms, 4)} → {numberText(applyData.after_rms, 4)} · 排除元件{' '}
            {asArray(applyData.excluded_components).join('、') || '（無）'} · clean hash{' '}
            <span className="mono small">{String(applyData.clean_sha256)}</span>
          </p>
          <p className="muted small">{String(applyData.research_note ?? '')}</p>
        </div>
      ) : null}
    </section>
  )
}

function SourceLocalizationSection({
  sourcePath,
  onResult
}: {
  sourcePath: string | undefined
  onResult: (op: AnalysisFoundationOperation, result: AnalysisFoundationToolResult) => void
}): React.JSX.Element {
  const tool = useToolRunner(sourcePath, onResult)
  const [band, setBand] = useState('alpha')
  const [lambdaReg, setLambdaReg] = useState('0.1')
  const [gridResolution, setGridResolution] = useState('5')
  const data = asRecord(tool.result?.result)
  const sources = asArray(data.sources).filter(isRecord) as Array<Record<string, unknown>>
  const svg = useMemo(() => {
    if (sources.length === 0) return null
    const width = 280
    const height = 240
    const circles = sources.map((source, index) => {
      const x = Number(source.x ?? 0)
      const y = Number(source.y ?? 0)
      const activation = Math.max(0, Math.min(1, Number(source.activation ?? 0)))
      const cx = width / 2 + Math.max(-1, Math.min(1, x)) * 115
      const cy = height / 2 - Math.max(-1, Math.min(1, y)) * 105
      const r = 2 + activation * 9
      return `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="rgba(108,199,255,${(0.25 + activation * 0.65).toFixed(2)})" stroke="#ffcf6e" stroke-width="${index === 0 ? '2' : '0.8'}" />`
    })
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Source localization 預覽"><rect width="${width}" height="${height}" fill="#0b1117" rx="6" /><circle cx="${width / 2}" cy="${height / 2}" r="108" fill="none" stroke="#24313d" />${circles.join('')}</svg>`
  }, [sources])
  return (
    <section className="analysis-section" aria-label="Source localization 研究預覽">
      <h4>Source localization（研究性 minimum-norm 預覽）</h4>
      <p className="muted small">
        以標準 montage 座標建立簡化 Gaussian leadfield 的 minimum-norm 解；非個人化頭模型或臨床定位，不可作病灶結論。
      </p>
      <div className="analysis-foundation-controls">
        <label className="field-inline">
          <span>頻帶</span>
          <select aria-label="Source localization 頻帶" value={band} onChange={(event) => setBand(event.target.value)}>
            {['delta', 'theta', 'alpha', 'beta', 'gamma'].map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </label>
        <label className="field-inline">
          <span>Lambda</span>
          <input type="number" aria-label="Source localization lambda" min={0.0001} max={10} step={0.05} value={lambdaReg} onChange={(event) => setLambdaReg(event.target.value)} />
        </label>
        <label className="field-inline">
          <span>Grid</span>
          <input type="number" aria-label="Source localization grid" min={2} max={9} value={gridResolution} onChange={(event) => setGridResolution(event.target.value)} />
        </label>
        <button
          type="button"
          className="btn btn-small"
          disabled={tool.loading}
          data-tooltip="執行 Source localization：以標準 montage 簡化 leadfield 與 minimum-norm 估計皮質來源分布（研究預覽）"
          onClick={() =>
            void tool.run('source_localization', {
              band,
              lambdaReg: Number(lambdaReg),
              gridResolution: Number(gridResolution),
              montage: 'standard_1005',
              maxSources: 24
            })
          }
        >
          {tool.loading ? '定位計算中…' : '執行 Source localization'}
        </button>
      </div>
      <ToolError error={tool.error} />
      {tool.result && data.peak ? (
        <div aria-label="Source localization 結果">
          {svg ? (
            <div
              className="analysis-svg-output"
              data-tooltip="Source localization 結果圖：簡化頭模型上的來源活化分布（非個人化頭模型或臨床定位）"
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          ) : null}
          <p className="small">
            峰值（{numberText(asRecord(data.peak).x, 3)}, {numberText(asRecord(data.peak).y, 3)},{' '}
            {numberText(asRecord(data.peak).z, 3)}）· activation {numberText(asRecord(data.peak).activation, 3)} · 使用通道{' '}
            {asArray(data.available_channels).join('、')} · leadfield hash{' '}
            <span className="mono small">{String(data.leadfield_sha256)}</span>
          </p>
          <p className="muted small">{String(data.research_note ?? '')}</p>
        </div>
      ) : null}
    </section>
  )
}

function CausalSection({
  sourcePath,
  onResult
}: {
  sourcePath: string | undefined
  onResult: (op: AnalysisFoundationOperation, result: AnalysisFoundationToolResult) => void
}): React.JSX.Element {
  const tool = useToolRunner(sourcePath, onResult)
  const [lowHz, setLowHz] = useState('1')
  const [highHz, setHighHz] = useState('40')
  const [notchHz, setNotchHz] = useState('')
  const [chunkSamples, setChunkSamples] = useState('64')
  const [resetAtSec, setResetAtSec] = useState('')
  const data = asRecord(tool.result?.result)
  const svg = useMemo(() => {
    const names = asArray(data.channel_names).filter((item): item is string => typeof item === 'string')
    const before = asArray(data.before).filter(Array.isArray) as number[][]
    const after = asArray(data.after).filter(Array.isArray) as number[][]
    if (before.length === 0 || after.length === 0) return null
    return waveformToSvg({
      title: 'Causal IIR 前處理前後（研究預覽）',
      channels: [
        ...before.slice(0, 2).map((samples, index) => ({ name: `before ${names[index] ?? index}`, samples: samples as number[] })),
        ...after.slice(0, 2).map((samples, index) => ({ name: `after ${names[index] ?? index}`, samples: samples as number[] }))
      ],
      width: 640,
      rowHeight: 52,
      maxPoints: 180,
      note: 'causal IIR 含暖機暫態，與離線 zero-phase FIR 不同。'
    })
  }, [data])
  return (
    <section className="analysis-section" aria-label="Causal EEG 前處理">
      <h4>Causal EEG 前處理（即時相容研究預覽）</h4>
      <p className="muted small">
        Stateful causal IIR（SOS）濾波，支援 chunk 一致性與 gap 重置；與正式 offline zero-phase FIR Recipe 分離，不自動替換正式 Run。
      </p>
      <div className="analysis-foundation-controls">
        <label className="field-inline">
          <span>High-pass Hz</span>
          <input type="number" aria-label="Causal highHz" value={lowHz} onChange={(event) => setLowHz(event.target.value)} />
        </label>
        <label className="field-inline">
          <span>Low-pass Hz</span>
          <input type="number" aria-label="Causal lowHz" value={highHz} onChange={(event) => setHighHz(event.target.value)} />
        </label>
        <label className="field-inline">
          <span>Notch Hz（選填）</span>
          <input type="number" aria-label="Causal notchHz" value={notchHz} onChange={(event) => setNotchHz(event.target.value)} />
        </label>
        <label className="field-inline">
          <span>Chunk samples</span>
          <input type="number" aria-label="Causal chunk samples" min={4} max={4096} value={chunkSamples} onChange={(event) => setChunkSamples(event.target.value)} />
        </label>
        <label className="field-inline">
          <span>Gap reset 秒（選填）</span>
          <input type="number" aria-label="Causal resetAtSec" step="0.1" value={resetAtSec} onChange={(event) => setResetAtSec(event.target.value)} />
        </label>
        <button
          type="button"
          className="btn btn-small"
          disabled={tool.loading}
          data-tooltip="執行 Causal 前處理預覽：以 stateful causal IIR（SOS）濾波並驗證 chunk 一致性與 gap 重置"
          onClick={() =>
            void tool.run('causal', {
              lowHz: Number(lowHz),
              highHz: Number(highHz),
              ...(notchHz.trim() !== '' ? { notchHz: Number(notchHz) } : {}),
              order: 4,
              chunkSamples: Number(chunkSamples),
              maxSeconds: 10,
              ...(resetAtSec.trim() !== '' ? { resetAtSec: Number(resetAtSec) } : {})
            })
          }
        >
          {tool.loading ? 'Causal 前處理中…' : '執行 Causal 前處理預覽'}
        </button>
      </div>
      <ToolError error={tool.error} />
      {tool.result ? (
        <div aria-label="Causal 前處理結果">
          {svg ? (
            <div
              className="analysis-svg-output"
              role="img"
              aria-label="Causal 前處理前後波形圖"
              data-tooltip="Causal 前處理前後波形圖：比較 causal IIR 濾波前後波形；含暖機暫態，與離線 zero-phase FIR 不同"
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          ) : null}
          <p className="small">
            濾波器 {String(asRecord(data.filter).family)}/{String(asRecord(data.filter).phase)} · sections{' '}
            {String(asRecord(data.filter).sos_sections)} · chunks {String(data.chunks)} · reset {String(data.reset_count)} ·
            max parity diff {String(data.max_chunk_parity_diff ?? '—')} · hash{' '}
            <span className="mono small">{String(data.causal_sha256)}</span>
          </p>
          <p className="muted small">{String(data.research_note ?? '')}</p>
        </div>
      ) : null}
    </section>
  )
}

function SnirfFnirsSection({
  sourcePath,
  sourceName,
  onResult
}: {
  sourcePath: string | undefined
  sourceName: string
  onResult: (op: AnalysisFoundationOperation, result: AnalysisFoundationToolResult) => void
}): React.JSX.Element {
  const snirfTool = useToolRunner(sourcePath, onResult)
  const fnirsTool = useToolRunner(sourcePath, onResult)
  const [maxSeconds, setMaxSeconds] = useState('5')
  const [exportStatus, setExportStatus] = useState<string | null>(null)
  const snirfData = asRecord(snirfTool.result?.result)
  const fnirsData = asRecord(fnirsTool.result?.result)

  const saveSnirf = async (): Promise<void> => {
    const mia = getMia()
    if (!mia || typeof snirfData.base64 !== 'string') return
    const res = await mia.eegAnalysis.saveReport({
      suggestedName: `${sourceName.replace(/\.[^.]+$/, '') || 'eeg'}-research.snirf`,
      mimeType: 'application/x-hdf5',
      contentBase64: snirfData.base64
    })
    if (!res.ok) setExportStatus(`SNIRF 匯出失敗：${errorText(res.error, '無法匯出')}`)
    else if (res.data.canceled) setExportStatus('已取消 SNIRF 匯出')
    else setExportStatus(`已匯出 SNIRF 研究容器：${res.data.path}（${res.data.sizeBytes} bytes）`)
  }

  return (
    <section className="analysis-section" aria-label="SNIRF 與 fNIRS">
      <h4>SNIRF／fNIRS 研究支援</h4>
      <p className="muted small">
        SNIRF 匯出以虛擬兩波長（760/850 nm）建立研究容器（非臨床 fNIRS 擷取）；開啟 .snirf 等 fNIRS 檔案時可執行 fNIRS 通道摘要與光密度／HbO／HbR 轉換（若 MNE 支援）。
      </p>
      <div className="analysis-foundation-controls">
        <label className="field-inline">
          <span>匯出秒數（0.1–15）</span>
          <input type="number" aria-label="SNIRF 秒數" min={0.1} max={15} step={0.5} value={maxSeconds} onChange={(event) => setMaxSeconds(event.target.value)} />
        </label>
        <button
          type="button"
          className="btn btn-small"
          disabled={snirfTool.loading}
          data-tooltip="產生 SNIRF 研究容器：以虛擬兩波長建立 .snirf 研究檔案（非臨床 fNIRS 擷取）"
          onClick={() => {
            setExportStatus(null)
            void snirfTool.run('snirf', { maxSeconds: Number(maxSeconds) })
          }}
        >
          {snirfTool.loading ? '建立 SNIRF 中…' : '產生 SNIRF 研究容器'}
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={fnirsTool.loading}
          data-tooltip="fNIRS 通道摘要：讀取 .snirf 並摘要 fNIRS 通道、光密度與 HbO／HbR 轉換（若 MNE 支援）"
          onClick={() => void fnirsTool.run('fnirs', { maxSeconds: Number(maxSeconds) })}
        >
          {fnirsTool.loading ? 'fNIRS 分析中…' : 'fNIRS 通道摘要'}
        </button>
      </div>
      <ToolError error={snirfTool.error} />
      {snirfData.sha256 ? (
        <div aria-label="SNIRF 匯出摘要">
          <p className="small">
            {String(snirfData.format)} {String(snirfData.format_version)} · {String(snirfData.source_channel_count)} 來源通道 →{' '}
            {String(snirfData.channel_count)} NIRS 通道 · {String(snirfData.samples)} samples @ {String(snirfData.sfreq)} Hz ·{' '}
            {String(snirfData.size_bytes)} bytes · SHA-256 <span className="mono small">{String(snirfData.sha256)}</span>
          </p>
          <div className="form-actions">
            <button
              type="button"
              className="btn btn-small btn-primary"
              data-tooltip="另存 SNIRF 檔案：經主程序另存對話框將研究容器寫入本機（不覆寫來源檔）"
              onClick={() => void saveSnirf()}
            >
              另存 SNIRF 檔案
            </button>
          </div>
          {exportStatus ? (
            <p className="muted small" role="status">
              {exportStatus}
            </p>
          ) : null}
        </div>
      ) : null}
      <ToolError error={fnirsTool.error} />
      {fnirsTool.result ? (
        <div aria-label="fNIRS 摘要結果">
          <p className="small">
            fNIRS 通道 {String(fnirsData.channel_count)} · {String(fnirsData.samples)} samples @ {String(fnirsData.sfreq)} Hz
          </p>
          <table className="pytorch-table" aria-label="fNIRS 通道摘要">
            <thead>
              <tr>
                <th scope="col">通道</th>
                <th scope="col">Type</th>
                <th scope="col">Mean</th>
                <th scope="col">Std</th>
              </tr>
            </thead>
            <tbody>
              {asArray(fnirsData.channels)
                .filter(isRecord)
                .slice(0, 12)
                .map((channel, index) => (
                  <tr key={`${String(channel.name)}-${index}`}>
                    <td>{String(channel.name)}</td>
                    <td>{String(channel.type)}</td>
                    <td>{String(channel.mean)}</td>
                    <td>{String(channel.std)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
          <pre className="mono small analysis-foundation-json">
            {JSON.stringify(fnirsData.hb_summary ?? {}, null, 2)}
          </pre>
        </div>
      ) : null}
    </section>
  )
}

function ReportExportSection({
  results
}: {
  results: Record<string, AnalysisFoundationToolResult>
}): React.JSX.Element {
  const source = useEegAnalysisStore((s) => s.source)
  const recipeDraft = useEegAnalysisStore((s) => s.recipeDraft)
  const recipeSha256 = useEegAnalysisStore((s) => s.recipeSha256)
  const validatedRecipe = useEegAnalysisStore((s) => s.validatedRecipe)
  const preview = useEegAnalysisStore((s) => s.preview)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  const save = async (input: { suggestedName: string; mimeType?: string; contentText?: string; contentBase64?: string }): Promise<void> => {
    const mia = getMia()
    if (!mia) {
      setError('分析服務無法使用')
      return
    }
    setBusy(true)
    setError(null)
    setStatus(null)
    try {
      const res = await mia.eegAnalysis.saveReport(input)
      if (!res.ok) setError(res.error.message)
      else if (res.data.canceled) setStatus('已取消匯出')
      else setStatus(`已匯出：${res.data.path}（${res.data.sizeBytes} bytes）`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const exportJson = (): void => {
    if (!source) return
    const toolResults: Record<string, unknown> = {}
    for (const [operation, result] of Object.entries(results)) {
      toolResults[operation] = result.result
    }
    const content = buildEegReportJson({
      source,
      recipeSha256,
      recipe: validatedRecipe ?? { draft: recipeDraft },
      preview: preview.result,
      toolResults
    })
    void save({ suggestedName: `${source.name.replace(/\.[^.]+$/, '')}-eeg-report.json`, mimeType: 'application/json', contentText: content })
  }

  const exportSvg = (): void => {
    if (!preview.result) return
    const svg = previewToSvg(preview.result)
    void save({ suggestedName: 'eeg-preview-waveform.svg', mimeType: 'image/svg+xml', contentText: svg })
  }

  const exportPng = (): void => {
    if (!preview.result) return
    try {
      const canvas = canvasRef.current
      if (!canvas) throw new Error('canvas unavailable')
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('2d context unavailable')
      const width = 900
      const rowHeight = 70
      const channels = preview.result.channels.slice(0, 10)
      canvas.width = width
      canvas.height = Math.max(120, channels.length * rowHeight)
      ctx.fillStyle = '#0b1117'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.strokeStyle = '#6cc7ff'
      ctx.lineWidth = 1.2
      const maxAbs =
        Math.max(
          1e-9,
          ...channels.flatMap((channel) => channel.samples.map((value) => Math.abs(value)))
        )
      channels.forEach((channel, row) => {
        const centerY = row * rowHeight + rowHeight / 2
        ctx.fillStyle = '#8aa0b5'
        ctx.font = '11px monospace'
        ctx.fillText(channel.name, 6, centerY + 4)
        const count = Math.min(260, channel.samples.length)
        ctx.beginPath()
        for (let index = 0; index < count; index += 1) {
          const sourceIndex = Math.round((index * (channel.samples.length - 1)) / Math.max(1, count - 1))
          const value = channel.samples[sourceIndex] ?? 0
          const x = 60 + (index / Math.max(1, count - 1)) * (width - 70)
          const y = centerY - (value / maxAbs) * (rowHeight * 0.4)
          if (index === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.stroke()
      })
      const dataUrl = canvas.toDataURL('image/png')
      const base64 = dataUrl.split(',')[1] ?? ''
      if (!base64) throw new Error('PNG 編碼失敗')
      void save({ suggestedName: 'eeg-preview-waveform.png', mimeType: 'image/png', contentBase64: base64 })
    } catch (err) {
      setError(err instanceof Error ? `PNG 匯出失敗：${err.message}` : 'PNG 匯出失敗')
    }
  }

  const collected = Object.keys(results)

  return (
    <section className="analysis-section" aria-label="研究報告與圖形匯出">
      <h4>Resample／報告與圖形匯出</h4>
      <p className="muted small">
        Resample 已在 Recipe 步驟中提供；此區塊將 Preview 波形與已執行的進階工具摘要匯出為 JSON／SVG／PNG（經主程序另存對話框，不覆寫來源）。已收集工具：
        {collected.length > 0 ? collected.join('、') : '（尚無）'}
      </p>
      <div className="form-actions">
        <button
          type="button"
          className="btn btn-small"
          disabled={!source || busy}
          data-tooltip="匯出 JSON 報告：將 Preview 波形與已執行進階工具摘要匯出為研究報告 JSON"
          onClick={() => exportJson()}
        >
          匯出 JSON 報告
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!preview.result || busy}
          data-tooltip="匯出 SVG 波形（非正式）：將 Preview 波形匯出為向量 SVG 圖檔"
          onClick={() => exportSvg()}
        >
          匯出 SVG 波形（非正式）
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!preview.result || busy}
          data-tooltip="匯出 PNG 波形（非正式）：將 Preview 波形匯出為 PNG 圖片"
          onClick={() => exportPng()}
        >
          匯出 PNG 波形（非正式）
        </button>
      </div>
      <canvas
        ref={canvasRef}
        width={900}
        height={140}
        className="analysis-preview-canvas"
        aria-hidden="true"
        data-tooltip="Preview 波形預覽畫布：用於匯出 SVG／PNG 的目前 Preview 波形"
      />
      {error ? (
        <div className="error-box" role="alert">
          {error}
        </div>
      ) : null}
      {status ? (
        <p className="muted small" role="status">
          {status}
        </p>
      ) : null}
    </section>
  )
}

export function EegAdvancedPanel(): React.JSX.Element {
  const source = useEegAnalysisStore((s) => s.source)
  const [results, setResults] = useState<Record<string, AnalysisFoundationToolResult>>({})
  const sourcePath = source?.path
  const sourceName = source?.name ?? 'eeg'
  const channels = source?.channels ?? []
  const recordResult = useCallback(
    (operation: AnalysisFoundationOperation, result: AnalysisFoundationToolResult) => {
      setResults((current) => ({ ...current, [operation]: result }))
    },
    []
  )

  return (
    <div className="analysis-advanced-panel" aria-label="EEG 進階分析工具">
      <MontageEditorSection sourcePath={sourcePath} channels={channels} onResult={recordResult} />
      <ErpSection key={`erp-${sourcePath ?? 'none'}`} sourcePath={sourcePath} onResult={recordResult} />
      <TfrTopomapSection
        key={`tfr-${sourcePath ?? 'none'}-${channels.length}`}
        sourcePath={sourcePath}
        channels={channels}
        onResult={recordResult}
      />
      <IcaSection key={`ica-${sourcePath ?? 'none'}`} sourcePath={sourcePath} onResult={recordResult} />
      <SourceLocalizationSection key={`src-${sourcePath ?? 'none'}`} sourcePath={sourcePath} onResult={recordResult} />
      <CausalSection key={`causal-${sourcePath ?? 'none'}`} sourcePath={sourcePath} onResult={recordResult} />
      <SnirfFnirsSection
        key={`snirf-${sourcePath ?? 'none'}`}
        sourcePath={sourcePath}
        sourceName={sourceName}
        onResult={recordResult}
      />
      <ReportExportSection results={results} />
    </div>
  )
}

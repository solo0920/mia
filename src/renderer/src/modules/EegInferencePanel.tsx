import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  EegInferenceLabelSource,
  EegStreamInferenceChunkResult,
  EegStreamInferenceSession,
  PyTorchTrainingJob
} from '../../../shared/types'
import { errorText, getMia } from '../lib/mia'
import { useStreamStore } from '../store/stream-store'

export function EegInferencePanel({ active = true }: { active?: boolean } = {}): React.JSX.Element {
  const chunks = useStreamStore((s) => s.chunks)
  const channelNames = useStreamStore((s) => s.channels)
  const samplingRate = useStreamStore((s) => s.samplingRate)
  const streamSessionId = useStreamStore((s) => s.sessionId)
  const [jobs, setJobs] = useState<PyTorchTrainingJob[]>([])
  const [jobsLoading, setJobsLoading] = useState(false)
  const [jobsError, setJobsError] = useState<string | null>(null)
  const [jobId, setJobId] = useState('')
  const [labelSource, setLabelSource] = useState<EegInferenceLabelSource>('simulated')
  const [session, setSession] = useState<EegStreamInferenceSession | null>(null)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<EegStreamInferenceChunkResult | null>(null)
  const [pendingTruth, setPendingTruth] = useState<number | null>(null)
  const [sentChunks, setSentChunks] = useState(0)
  const sessionRef = useRef<string | null>(null)
  const sentSequenceRef = useRef<number | null>(null)
  const sendingRef = useRef(false)
  const pendingTruthRef = useRef<number | null>(null)

  useEffect(() => {
    pendingTruthRef.current = pendingTruth
  }, [pendingTruth])

  const loadJobs = useCallback(async (): Promise<void> => {
    const mia = getMia()
    if (!mia) {
      setJobsError('PyTorch 模型服務無法使用')
      return
    }
    setJobsLoading(true)
    setJobsError(null)
    try {
      const res = await mia.pytorch.workbenchContext()
      if (!res.ok) {
        setJobsError(res.error.message)
        setJobs([])
        return
      }
      if (!res.data.backendConfigured) {
        setJobsError(res.data.backendError ?? '尚未設定遠端後端，無法取得已訓練模型')
        setJobs([])
        return
      }
      const completed = (res.data.jobs ?? []).filter((job) => job.status === 'completed')
      setJobs(completed)
      setJobId((current) =>
        current && completed.some((job) => job.id === current) ? current : completed[0]?.id ?? ''
      )
    } catch (err) {
      setJobsError(err instanceof Error ? err.message : String(err))
    } finally {
      setJobsLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    void loadJobs()
  }, [active, loadJobs])

  const clearSession = useCallback(async (): Promise<void> => {
    const id = sessionRef.current
    sessionRef.current = null
    setSession(null)
    setResult(null)
    sentSequenceRef.current = null
    setSentChunks(0)
    setPendingTruth(null)
    pendingTruthRef.current = null
    const mia = getMia()
    if (id && mia) {
      try {
        await mia.eegStream.inferenceDelete(id)
      } catch {
        /* best-effort cleanup */
      }
    }
  }, [])

  useEffect(() => {
    return () => {
      const id = sessionRef.current
      sessionRef.current = null
      const mia = getMia()
      if (id && mia) void mia.eegStream.inferenceDelete(id).catch(() => {})
    }
  }, [])

  // Reset inference session when the streaming session changes so labels and
  // buffers from a previous replay never bleed into a new one.
  useEffect(() => {
    void clearSession()
  }, [streamSessionId, clearSession])

  const createSession = async (): Promise<void> => {
    if (!jobId) return
    const mia = getMia()
    if (!mia) {
      setError('找不到主程序橋接，無法建立即時推論')
      return
    }
    setCreating(true)
    setError(null)
    setResult(null)
    await clearSession()
    try {
      const res = await mia.eegStream.inferenceCreateFromJob({
        jobId,
        labelSource,
        historySize: 64
      })
      if (!res.ok) {
        setError(errorText(res.error, '無法建立即時推論工作階段'))
        return
      }
      sessionRef.current = res.data.inferenceSessionId
      setSession(res.data)
      sentSequenceRef.current = null
      setSentChunks(0)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCreating(false)
    }
  }

  useEffect(() => {
    if (!active || !session || chunks.length === 0 || sendingRef.current) return
    const unsent = chunks.filter((chunk) => {
      if (sentSequenceRef.current === null) return true
      return chunk.session_id === chunks[chunks.length - 1]!.session_id && chunk.sequence > sentSequenceRef.current
    })
    if (unsent.length === 0) return
    const batch = unsent.slice(0, 24)
    const inferenceId = session.inferenceSessionId
    sendingRef.current = true
    void (async () => {
      try {
        const mia = getMia()
        if (!mia) return
        let last: EegStreamInferenceChunkResult | null = null
        let processed = 0
        for (const chunk of batch) {
          if (sessionRef.current !== inferenceId) break
          const truth = pendingTruthRef.current
          const res = await mia.eegStream.inferenceChunk({
            inferenceSessionId: inferenceId,
            samples: chunk.samples,
            timestamp: chunk.first_sample_index / (chunk.sampling_rate > 0 ? chunk.sampling_rate : samplingRate || 256),
            samplingRate: chunk.sampling_rate > 0 ? chunk.sampling_rate : samplingRate || 256,
            ...(truth !== null && truth !== undefined ? { truth } : {})
          })
          if (res.ok) {
            last = res.data
            processed += 1
            sentSequenceRef.current = chunk.sequence
            if (res.data.ready && truth !== null && truth !== undefined) {
              pendingTruthRef.current = null
              setPendingTruth(null)
            }
          } else {
            setError(errorText(res.error, '即時推論失敗'))
            break
          }
        }
        if (last) setResult(last)
        if (processed > 0) setSentChunks((count) => count + processed)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        sendingRef.current = false
      }
    })()
  }, [active, chunks, session, samplingRate])

  const labelNames = result?.classNames ?? session?.classNames ?? []

  return (
    <section className="eeg-inference-panel" aria-label="即時串流推論與滑動窗看板">
      <div className="section-heading">
        <h3>即時串流推論（研究）</h3>
        <span className="muted small">ONNX 匯出模型 · 滑動窗 balanced accuracy · 僅供研究流程驗證</span>
      </div>
      <p className="muted small">
        使用遠端後端已完成的訓練工作（需先於模型驗收頁匯出 ONNX 並通過 parity），由主程序取得 bundle 後交給本機串流服務執行 ONNX Runtime；模擬資料與模擬標註不可作為臨床或準確度宣稱。
      </p>
      <div className="form-actions">
        <button
          type="button"
          className="btn btn-small"
          disabled={jobsLoading}
          data-tooltip="載入已完成的模型工作：向遠端後端取得 status=completed 的 PyTorch 訓練工作清單"
          onClick={() => void loadJobs()}
        >
          {jobsLoading ? '載入模型工作中…' : '載入已完成的模型工作'}
        </button>
        {jobsError ? (
          <span className="muted small" role="alert">
            {jobsError}
          </span>
        ) : null}
      </div>
      <div className="eeg-inference-controls">
        <label className="field-inline">
          <span>模型工作</span>
          <select
            aria-label="即時推論模型工作"
            value={jobId}
            disabled={creating || jobs.length === 0}
            onChange={(event) => setJobId(event.target.value)}
          >
            {jobs.length === 0 ? <option value="">沒有已完成的訓練工作</option> : null}
            {jobs.map((job) => (
              <option key={job.id} value={job.id}>
                {job.id} · {job.modelName} v{job.version}
              </option>
            ))}
          </select>
        </label>
        <label className="field-inline">
          <span>標註來源</span>
          <select
            aria-label="即時推論標註來源"
            value={labelSource}
            disabled={creating}
            onChange={(event) => setLabelSource(event.target.value as EegInferenceLabelSource)}
          >
            <option value="simulated">模擬標註（僅展示滑動窗，非真值）</option>
            <option value="manual">人工標註（下一個視窗 T1／T2）</option>
            <option value="none">不標註（只看預測）</option>
          </select>
        </label>
        <button
          type="button"
          className="btn btn-small btn-primary"
          disabled={!jobId || creating}
          data-tooltip="載入 ONNX 並建立推論工作階段：取得已匯出模型 bundle，由本機串流服務建立 ONNX Runtime 推論 session"
          onClick={() => void createSession()}
        >
          {creating ? '建立推論工作階段中…' : '載入 ONNX 並建立推論工作階段'}
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!session}
          data-tooltip="清除推論工作階段：刪除本機推論 session 並重置滑動窗統計"
          onClick={() => void clearSession()}
        >
          清除推論工作階段
        </button>
      </div>
      {error ? (
        <div className="error-box" role="alert">
          {error}
        </div>
      ) : null}
      {session ? (
        <div className="eeg-inference-session" aria-label="推論工作階段資訊">
          <p className="muted small">
            模型 SHA-256 <span className="mono">{session.modelSha256.slice(0, 16)}…</span> · 輸入{' '}
            {JSON.stringify(session.modelInputShape)} · 類別 {session.classNames.join('／')} · 前處理{' '}
            {session.processingMode === 'causal_iir' ? 'causal IIR' : '視窗模擬 zero-phase FIR／resample'}
          </p>
          {session.preprocessingWarning ? (
            <div className="warning-box" role="status">
              {session.preprocessingWarning}
            </div>
          ) : null}
          {session.labelSource === 'simulated' ? (
            <p className="muted small" role="note">
              目前使用模擬標註：由視窗內容 hash 決定類別，只用於展示滑動窗 balanced-accuracy 計算，不是真實標籤。
            </p>
          ) : null}
          {session.labelSource === 'manual' ? (
            <div className="form-actions">
              <button
                type="button"
                className="btn btn-small"
                disabled={!labelNames.length}
                data-tooltip={`人工標註：將下一個 ready 視窗標記為 ${labelNames[0] ?? '類別 0'}，用於滑動窗 balanced accuracy`}
                onClick={() => setPendingTruth(0)}
              >
                下一個視窗標註 {labelNames[0] ?? '類別 0'}
              </button>
              {labelNames.slice(1).map((label, index) => (
                <button
                  key={label}
                  type="button"
                  className="btn btn-small"
                  data-tooltip={`人工標註：將下一個 ready 視窗標記為 ${label}，用於滑動窗 balanced accuracy`}
                  onClick={() => setPendingTruth(index + 1)}
                >
                  下一個視窗標註 {label}
                </button>
              ))}
              {pendingTruth !== null ? (
                <span className="muted small">等待視窗就緒：{labelNames[pendingTruth] ?? pendingTruth}</span>
              ) : null}
            </div>
          ) : null}
          <p className="muted small">
            已送 chunks {sentChunks} · 視窗 {result?.windowCount ?? session.windowCount} · 已標註視窗{' '}
            {result?.labeledWindowCount ?? 0} · 已處理 samples {result?.totalSamples ?? 0}
            {result?.resetForGap ? ' · 已因 gap 重置' : ''}
          </p>
        </div>
      ) : null}
      {result ? (
        <div className="eeg-inference-dashboard" aria-label="即時推論滑動窗看板">
          <div className="pytorch-metric-cards">
            <div className="pytorch-metric-card primary">
              <span className="muted small">滑動窗 Balanced accuracy</span>
              <strong>
                {result.slidingBalancedAccuracy === null ? '—' : result.slidingBalancedAccuracy.toFixed(4)}
              </strong>
              <span className="muted small">
                {result.labeledWindowCount} 個已標註視窗 · {result.slidingAccuracy === null ? '—' : `${(result.slidingAccuracy * 100).toFixed(1)}% accuracy`}
              </span>
            </div>
            <div className="pytorch-metric-card">
              <span className="muted small">最新預測</span>
              <strong>{result.ready ? result.predictedLabel ?? '—' : '視窗尚未填滿'}</strong>
              <span className="muted small">
                {result.ready && result.probs
                  ? result.probs.map((prob, index) => `${result.classNames[index] ?? index} ${(prob * 100).toFixed(1)}%`).join(' · ')
                  : `已累積 ${result.totalSamples} samples`}
              </span>
            </div>
            <div className="pytorch-metric-card">
              <span className="muted small">每類 Recall</span>
              <strong className="small">
                {Object.entries(result.perClassRecall)
                  .map(([label, recall]) => `${label} ${recall === null ? '—' : recall.toFixed(2)}`)
                  .join(' · ')}
              </strong>
              <span className="muted small">
                {result.insufficientMetrics ? '部分類別尚未有標註樣本' : '滑動窗最近 historySize 視窗'}
              </span>
            </div>
          </div>
          {result.recentPredictions.length > 0 ? (
            <table className="pytorch-table" aria-label="即時推論歷史">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">預測</th>
                  <th scope="col">標註</th>
                  <th scope="col">正確</th>
                  <th scope="col">Probs</th>
                </tr>
              </thead>
              <tbody>
                {result.recentPredictions
                  .slice(-8)
                  .reverse()
                  .map((entry) => (
                    <tr key={entry.index}>
                      <td>{entry.index}</td>
                      <td>{entry.predictedLabel}</td>
                      <td>
                        {entry.label === null
                          ? '未標註'
                          : `${result.classNames[entry.label] ?? entry.label}${entry.labelSimulated ? '（模擬）' : ''}`}
                      </td>
                      <td>{entry.correct ? '是' : '否'}</td>
                      <td>
                        {entry.probs.map((prob, index) => `${result.classNames[index] ?? index} ${(prob * 100).toFixed(1)}%`).join(' · ')}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          ) : null}
          {result.insufficientMetrics ? (
            <p className="muted small" role="note">
              滑動窗 balanced accuracy 需要各類別標註視窗；目前僅部分類別有樣本，數值僅供流程檢查。
            </p>
          ) : null}
        </div>
      ) : session ? (
        <p className="muted small">等待串流 chunks 與視窗累積（需要符合模型輸入長度的 samples）。</p>
      ) : null}
      <p className="muted small" role="note">
        研究用途、非臨床診斷；推論結果與滑動窗指標不代表臨床準確度，模擬資料／標註僅用於驗證 App→主程序→本機推論服務流程。
      </p>
    </section>
  )
}

import { useEffect, useRef, useState } from 'react'
import { buildCausalFixtureContract } from '../../../shared/streaming'
import type { DeploymentParquetRecordRequest, DspPacketResult } from '../../../shared/types'
import { errorText, getMia } from '../lib/mia'
import { useStreamStore } from '../store/stream-store'

const DSP_PREVIEW_MAX_CHUNKS = 32
const DSP_WINDOW_SAMPLES = 256

/**
 * Renderer-side DSP preview for the C/D integration. It creates a stateful
 * causal DSP session in the loopback FastAPI stream service and sends the
 * latest fixture chunks through the authenticated binary endpoint. The binary
 * packet is decoded in the main process and returned as validated data.
 */
export function EegDspPreview(): React.JSX.Element {
  const chunks = useStreamStore((s) => s.chunks)
  const channels = useStreamStore((s) => s.channels)
  const samplingRate = useStreamStore((s) => s.samplingRate)
  const [dspSessionId, setDspSessionId] = useState<string | null>(null)
  const [packet, setPacket] = useState<DspPacketResult | null>(null)
  const [batch, setBatch] = useState<DeploymentParquetRecordRequest | null>(null)
  const [parquet, setParquet] = useState<{ recordingId: string; sha256: string; samples: number } | null>(null)
  const [parquetBusy, setParquetBusy] = useState(false)
  const [parquetError, setParquetError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const sessionRef = useRef<string | null>(null)

  useEffect(() => {
    sessionRef.current = dspSessionId
  }, [dspSessionId])

  useEffect(() => {
    return () => {
      const id = sessionRef.current
      sessionRef.current = null
      const mia = getMia()
      if (id && mia) void mia.eegStream.dspDelete(id).catch(() => {})
    }
  }, [])

  const clearSession = async (): Promise<void> => {
    const id = dspSessionId
    if (!id) return
    setDspSessionId(null)
    sessionRef.current = null
    setPacket(null)
    setError(null)
    const mia = getMia()
    if (!mia) return
    try {
      const result = await mia.eegStream.dspDelete(id)
      if (!result.ok) setError(errorText(result.error, '清除 DSP 工作階段失敗'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const runPreview = async (): Promise<void> => {
    const mia = getMia()
    if (!mia) {
      setError('找不到主程序橋接，無法執行 DSP 預覽')
      return
    }
    if (chunks.length === 0) {
      setError('尚無串流緩衝資料，請先開始即時串流或等待 chunks 抵達。')
      return
    }
    setBusy(true)
    setError(null)
    try {
      if (dspSessionId) {
        const deleted = await mia.eegStream.dspDelete(dspSessionId)
        if (!deleted.ok) throw new Error(deleted.error.message)
        setDspSessionId(null)
      }
      const names = channels.length > 0 ? channels : chunks[0]!.channels
      const rate = samplingRate > 0 ? samplingRate : chunks[0]!.sampling_rate
      const created = await mia.eegStream.dspCreate({
        contract: buildCausalFixtureContract(names, rate, DSP_WINDOW_SAMPLES)
      })
      if (!created.ok) throw new Error(created.error.message)
      const sessionId = created.data.dspSessionId
      setDspSessionId(sessionId)
      sessionRef.current = sessionId
      let last: DspPacketResult | null = null
      const recent = chunks.slice(-DSP_PREVIEW_MAX_CHUNKS)
      const rawRows = Array.from({ length: recent[0]!.samples.length }, () => [] as number[])
      const sampleIndices: number[] = []
      for (const chunk of recent) {
        for (let s = 0; s < chunk.sample_count; s++) {
          for (let ch = 0; ch < rawRows.length; ch++) rawRows[ch]!.push(chunk.samples[ch]![s]!)
          sampleIndices.push(chunk.first_sample_index + s)
        }
      }
      for (const chunk of recent) {
        const timestamp = chunk.first_sample_index / (chunk.sampling_rate > 0 ? chunk.sampling_rate : rate)
        const res = await mia.eegStream.dspChunk({
          dspSessionId: sessionId,
          samples: chunk.samples,
          timestamp,
          probs: [0.5, 0.5]
        })
        if (!res.ok) throw new Error(res.error.message)
        last = res.data
      }
      setPacket(last)
      if (last) {
        const count = Math.min(last.nSamples, sampleIndices.length)
        const start = sampleIndices.length - count
        const raw = rawRows.map((row) => row.slice(start))
        const timestamps = sampleIndices.slice(start).map((index) => index / rate)
        setBatch({
          channelCount: raw.length,
          samplingRateHz: rate,
          timestamps,
          raw,
          filtered: last.wave
        })
        setParquet(null)
        setParquetError(null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      const id = sessionRef.current
      sessionRef.current = null
      setDspSessionId(null)
      if (id) void mia.eegStream.dspDelete(id).catch(() => {})
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="eeg-dsp-preview" aria-label="DSP 即時前處理預覽">
      <div className="section-heading">
        <h3>DSP 因果前處理（實驗性）</h3>
        <span className="muted small">最近 {DSP_PREVIEW_MAX_CHUNKS} chunks · causal IIR · 1 秒視窗</span>
      </div>
      <p className="muted small">
        透過主程序代理送往本機 DSP API，回傳二進位封包並於主程序解碼；僅供前處理鏈路驗證，不是臨床診斷或正式模型輸出。
      </p>
      <div className="form-actions">
        <button
          type="button"
          className="btn btn-small"
          disabled={busy || chunks.length === 0}
          data-tooltip="DSP 預覽目前緩衝：將最近 32 個串流 chunks 送入本機 causal DSP session 並取回二進位封包"
          onClick={() => void runPreview()}
        >
          {busy ? 'DSP 處理中…' : 'DSP 預覽目前緩衝'}
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!dspSessionId || busy}
          data-tooltip="清除 DSP 工作階段：刪除本機 DSP session 並清除目前預覽結果"
          onClick={() => void clearSession()}
        >
          清除 DSP 工作階段
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!batch || parquetBusy}
          data-tooltip="寫入 Parquet（研究）：將目前 DSP 預覽的 raw／filtered 波形批次寫入本機 Parquet 錄製"
          onClick={() => {
            const mia = getMia()
            if (!mia || !batch) return
            setParquetBusy(true)
            setParquetError(null)
            setParquet(null)
            void mia.deployment
              .recordParquet(batch)
              .then((res) => {
                if (!res.ok) {
                  setParquetError(res.error.message)
                  return
                }
                setParquet({
                  recordingId: res.data.recordingId,
                  sha256: res.data.sha256,
                  samples: res.data.samples
                })
              })
              .catch((err) => {
                setParquetError(err instanceof Error ? err.message : String(err))
              })
              .finally(() => setParquetBusy(false))
          }}
        >
          {parquetBusy ? 'Parquet 錄製中…' : '寫入 Parquet（研究）'}
        </button>
      </div>
      {parquetError ? (
        <div className="error-box" role="alert">
          Parquet 錄製失敗：{parquetError}
        </div>
      ) : null}
      {parquet ? (
        <p className="muted small" role="status" aria-label="Parquet 錄製結果">
          Parquet 已寫入：{parquet.recordingId} · {parquet.samples} samples · SHA-256{' '}
          <span className="mono">{parquet.sha256.slice(0, 16)}…</span>
        </p>
      ) : null}
      {error ? (
        <div className="error-box" role="alert">
          DSP 預覽失敗：{error}
        </div>
      ) : null}
      {packet ? (
        <dl className="summary-list" aria-label="DSP 預覽結果">
          <dt>Ready</dt>
          <dd>{packet.ready && packet.headerReady ? '是（已累積滿視窗）' : '否（視窗尚未填滿）'}</dd>
          <dt>封包 shape</dt>
          <dd>
            {packet.numChannels} channels × {packet.nSamples} samples
          </dd>
          <dt>分類輸出</dt>
          <dd>
            {packet.numClasses} classes · [{packet.probs.map((value) => value.toFixed(3)).join(', ')}]
          </dd>
          <dt>已處理 samples</dt>
          <dd>{packet.totalSamples}</dd>
          <dt>缺口重置</dt>
          <dd>{packet.resetForGap ? '是（已重置濾波器與 ring）' : '否'}</dd>
        </dl>
      ) : null}
    </section>
  )
}

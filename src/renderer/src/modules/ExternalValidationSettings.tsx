import { useState } from 'react'
import type { ExternalValidationReport } from '../../../shared/analysis'
import { errorText, getMia } from '../lib/mia'

function formatMetric(value: number | null | undefined, digits = 4): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return value.toFixed(digits)
}

export function ExternalValidationSettings(): React.JSX.Element {
  const [inputName, setInputName] = useState<string | null>(null)
  const [approvalName, setApprovalName] = useState<string | null>(null)
  const [toleranceInput, setToleranceInput] = useState('0.5')
  const [picking, setPicking] = useState<'input' | 'approval' | null>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [report, setReport] = useState<ExternalValidationReport | null>(null)

  const tolerance = Number(toleranceInput)
  const toleranceValid =
    toleranceInput.trim() !== '' &&
    Number.isFinite(tolerance) &&
    tolerance >= 0.01 &&
    tolerance <= 60

  const pick = async (kind: 'input' | 'approval'): Promise<void> => {
    const mia = getMia()
    if (!mia) {
      setError('無法使用主程序橋接')
      return
    }
    setPicking(kind)
    setError(null)
    try {
      const res = await mia.externalValidation.pick(kind)
      if (!res.ok) {
        setError(res.error.message)
        return
      }
      if (!res.data) return
      if (kind === 'input') setInputName(res.data.name)
      else setApprovalName(res.data.name)
      setReport(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : '選擇檔案失敗')
    } finally {
      setPicking(null)
    }
  }

  const reset = async (): Promise<void> => {
    const mia = getMia()
    setInputName(null)
    setApprovalName(null)
    setReport(null)
    setError(null)
    if (mia) await mia.externalValidation.reset().catch(() => {})
  }

  const run = async (): Promise<void> => {
    const mia = getMia()
    if (!mia || !inputName || !approvalName || !toleranceValid || running) return
    setRunning(true)
    setError(null)
    setReport(null)
    try {
      const res = await mia.externalValidation.run(tolerance)
      if (!res.ok) {
        setError(errorText(res.error, '外部驗證評估失敗'))
        return
      }
      setReport(res.data)
    } catch (err) {
      setError(err instanceof Error ? err.message : '外部驗證評估失敗')
    } finally {
      setRunning(false)
    }
  }

  return (
    <div className="settings-page external-validation-settings">
      <h2>外部驗證</h2>
      <p className="muted">
        EEG Pattern Phase 1D 外部標註資料驗證：只讀取本機已核准的評估輸入與授權紀錄 JSON，不自動下載、不呼叫外部網路，也不宣稱臨床準確度。
      </p>
      <div className="dataset-non-clinical" role="note">
        需要完整授權紀錄（authorization_id、授權條款、terms_sha256、標註定義、核准人與 manifest_sha256）；未核准或缺少授權欄位時評估會被拒絕。S001R04 不得用於準確度驗證。
      </div>

      <section className="settings-section" aria-label="外部驗證檔案選擇">
        <h3>授權輸入檔案</h3>
        <div className="form-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={picking !== null || running}
            onClick={() => void pick('input')}
          >
            {picking === 'input' ? '選擇中…' : '選擇評估輸入 JSON'}
          </button>
          <span className="mono small" aria-label="已選評估輸入">
            {inputName ?? '尚未選擇'}
          </span>
        </div>
        <div className="form-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={picking !== null || running}
            onClick={() => void pick('approval')}
          >
            {picking === 'approval' ? '選擇中…' : '選擇授權紀錄 JSON'}
          </button>
          <span className="mono small" aria-label="已選授權紀錄">
            {approvalName ?? '尚未選擇'}
          </span>
        </div>
        <label className="field">
          <span>事件匹配容差（秒，0.01–60）</span>
          <input
            type="number"
            aria-label="外部驗證匹配容差（秒）"
            min={0.01}
            max={60}
            step={0.01}
            value={toleranceInput}
            disabled={running}
            onChange={(event) => setToleranceInput(event.target.value)}
          />
          {!toleranceValid && toleranceInput.trim() !== '' ? (
            <span className="field-error" role="alert">
              容差必須介於 0.01–60 秒
            </span>
          ) : null}
        </label>
        <div className="form-actions">
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={!inputName || !approvalName || !toleranceValid || running}
            onClick={() => void run()}
          >
            {running ? '評估中…' : '執行受治理外部驗證'}
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={running || (!inputName && !approvalName && !report)}
            onClick={() => void reset()}
          >
            清除選擇
          </button>
        </div>
        {error ? (
          <div className="error-box" role="alert">
            {error}
          </div>
        ) : null}
        {!inputName || !approvalName ? (
          <p className="muted small">需先選擇兩個本機 JSON 檔案才能執行；未選擇或授權不足時不會送出評估。</p>
        ) : null}
      </section>

      {running ? <p role="status">正在讀取授權紀錄並計算 event-level 指標…</p> : null}

      {report ? (
        <section className="settings-section external-validation-report" aria-label="外部驗證報告">
          <h3>外部驗證報告</h3>
          <dl className="summary-list">
            <dt>方法版本</dt>
            <dd className="mono small">{report.method_version}</dd>
            <dt>資料集</dt>
            <dd>
              {report.dataset.id}@{report.dataset.version}
            </dd>
            <dt>授權 ID</dt>
            <dd className="mono small">{report.authorization.authorization_id}</dd>
            <dt>授權條款</dt>
            <dd>
              {report.authorization.license} · {report.authorization.terms_version}
            </dd>
            <dt>核准人／時間</dt>
            <dd>
              {report.authorization.approved_by} · {report.authorization.approved_at}
            </dd>
            <dt>錄製／受試者／時長</dt>
            <dd>
              {report.recordings_total} 筆 · {report.subjects.length} 位 · {report.total_hours.toFixed(3)} 小時
            </dd>
            <dt>匹配容差</dt>
            <dd>{report.matching_tolerance_sec} 秒</dd>
            <dt>Report SHA-256</dt>
            <dd className="mono small break-all">{report.report_sha256}</dd>
            <dt>輸入 SHA-256</dt>
            <dd className="mono small break-all">{report.input_sha256}</dd>
            {report.synthetic_fixture_only ? (
              <>
                <dt>備註</dt>
                <dd>synthetic fixture only（僅供流程測試，非外部人體資料）</dd>
              </>
            ) : null}
          </dl>
          <table className="pytorch-table" aria-label="外部驗證 per-kind 指標">
            <thead>
              <tr>
                <th scope="col">Kind</th>
                <th scope="col">GT</th>
                <th scope="col">Cand</th>
                <th scope="col">TP / FP / FN</th>
                <th scope="col">Sensitivity</th>
                <th scope="col">Precision</th>
                <th scope="col">FP/hour</th>
                <th scope="col">Duration MAE (s)</th>
                <th scope="col">Overlap</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(report.by_kind).map(([kind, row]) => (
                <tr key={kind}>
                  <th scope="row" className="mono">
                    {kind}
                  </th>
                  <td>{row.ground_truth_count}</td>
                  <td>{row.candidate_count}</td>
                  <td>
                    {row.true_positive} / {row.false_positive} / {row.false_negative}
                  </td>
                  <td>{formatMetric(row.sensitivity)}</td>
                  <td>{formatMetric(row.precision)}</td>
                  <td>{formatMetric(row.fp_per_hour)}</td>
                  <td>{formatMetric(row.duration_abs_error_mean_sec)}</td>
                  <td>{formatMetric(row.interval_overlap_mean)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small" role="note">
            {report.disclaimer}
          </p>
        </section>
      ) : null}
    </div>
  )
}

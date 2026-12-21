import { useCallback, useEffect, useState } from 'react'
import type {
  DatasetAction,
  DatasetGateDecision,
  DatasetSummary
} from '../../../shared/types'
import { getMia } from '../lib/mia'
import { useAppLocations } from '../lib/use-app-locations'

function actionLabel(action: DatasetAction): string {
  switch (action) {
    case 'download':
      return '下載'
    case 'training':
      return '訓練'
    case 'demo':
      return 'Demo'
    case 'redistribution':
      return '再散布'
    case 'remote_transfer':
      return '遠端傳輸'
  }
}

function DecisionBlock({ decision }: { decision: DatasetGateDecision }): React.JSX.Element {
  return (
    <div className={`dataset-decision ${decision.allowed ? 'allowed' : 'denied'}`} role="status">
      <strong>
        {decision.action}：{decision.allowed ? '允許' : '拒絕'}
      </strong>
      {decision.reasons.length > 0 ? (
        <ul className="dataset-decision-list">
          {decision.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      ) : null}
      {decision.obligations.length > 0 ? (
        <div className="dataset-obligations">
          <span className="muted small">義務：</span>
          <ul className="dataset-decision-list">
            {decision.obligations.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

export function DatasetsSettings(): React.JSX.Element {
  const [datasets, setDatasets] = useState<DatasetSummary[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [decisions, setDecisions] = useState<Record<string, DatasetGateDecision>>({})
  const [locationError, setLocationError] = useState<string | null>(null)
  const locations = useAppLocations()

  const revealDataRoot = async (): Promise<void> => {
    const mia = getMia()
    if (!mia) return
    setLocationError(null)
    try {
      const res = await mia.app.revealDataRoot()
      if (!res.ok) setLocationError(res.error.message)
    } catch (err) {
      setLocationError(err instanceof Error ? err.message : '無法開啟資料根目錄')
    }
  }

  const load = useCallback(async (): Promise<void> => {
    const mia = getMia()
    if (!mia) {
      setError('無法使用後端橋接')
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await mia.datasets.list()
      if (!res.ok) {
        setError(res.error.message)
        setDatasets(null)
      } else {
        setDatasets(res.data)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '無法載入資料集狀態')
      setDatasets(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const verify = async (dataset: DatasetSummary, action: DatasetAction): Promise<void> => {
    const mia = getMia()
    if (!mia) return
    const key = `${dataset.dataset_id}@${dataset.version}:${action}`
    setBusyKey(key)
    try {
      const res = await mia.datasets.verify({
        datasetId: dataset.dataset_id,
        version: dataset.version,
        action
      })
      if (!res.ok) {
        setError(res.error.message)
      } else {
        setDecisions((current) => ({ ...current, [key]: res.data }))
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '無法執行授權檢查')
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div className="settings-page datasets-settings">
      <h2>資料集治理</h2>
      <p className="muted">
        顯示後端 Python License Gate 的資料集狀態、授權與義務。Renderer 只顯示結果，不直接判斷授權；所有下載、訓練、Demo、再散布與遠端傳輸均由後端 gate 決定。
      </p>
      <div className="dataset-privacy-notice" role="note">
        DICOM Privacy Inspection：通過指定自動檢查，非去識別化保證。OCR 未執行或無法判定時結果為 manual_review，須有
        人工審查紀錄才能匯入 Demo Orthanc；偵測到識別資訊、private tags 或 burned-in text 時為 fail 並一律拒絕。
      </div>
      <div className="dataset-clinical-notice" role="note">
        非臨床診斷用途：本資料集與相關模型僅供研究與工程示範，不宣稱情緒辨識能力，也不得作為臨床診斷依據。
      </div>

      <section className="settings-section" aria-label="預設資料位置">
        <div className="section-heading">
          <h3>預設資料位置</h3>
          <button
            type="button"
            className="btn btn-small"
            disabled={!locations}
            onClick={() => void revealDataRoot()}
          >
            在 Finder 顯示
          </button>
        </div>
        {locations ? (
          <dl className="summary-list">
            <dt>Workspace</dt>
            <dd className="mono small break-all">{locations.workspaceRoot}</dd>
            <dt>Runtime 資料根目錄</dt>
            <dd className="mono small break-all">{locations.dataRoot}</dd>
            <dt>Manifest／approval／license snapshot</dt>
            <dd className="mono small break-all">{locations.datasetsRoot}</dd>
            <dt>T0 範例 EEG</dt>
            <dd className="mono small break-all">
              {locations.eegSamplePath}
              {locations.eegSampleExists ? '（存在）' : '（尚未產生，請先 materialize t0-synthetic-demo）'}
            </dd>
          </dl>
        ) : (
          <p className="muted small">正在取得預設資料位置…</p>
        )}
        {locationError ? (
          <div className="error-box" role="alert">
            {locationError}
          </div>
        ) : null}
      </section>

      <section className="settings-section" aria-label="資料集清單">
        <div className="section-heading">
          <h3>資料集清單</h3>
          <button type="button" className="btn btn-small" onClick={() => void load()} disabled={loading}>
            {loading ? '載入中…' : '重新整理'}
          </button>
        </div>
        {error ? (
          <div className="error-box" role="alert">
            {error}
          </div>
        ) : null}
        {loading && datasets === null ? <p className="muted">正在載入資料集狀態…</p> : null}
        {datasets !== null && datasets.length === 0 && !loading ? (
          <p className="empty-hint">後端目前沒有可顯示的資料集 manifest。</p>
        ) : null}
        {datasets !== null && datasets.length > 0 ? (
          <ul className="dataset-list">
            {datasets.map((dataset) => {
              const keyBase = `${dataset.dataset_id}@${dataset.version}`
              const demoKey = `${keyBase}:demo`
              const trainingKey = `${keyBase}:training`
              return (
                <li key={keyBase} className="dataset-card">
                  <div className="section-heading">
                    <h4>
                      {dataset.title}{' '}
                      <span className="muted small">
                        {dataset.dataset_id}@{dataset.version}
                      </span>
                    </h4>
                    <span className="dataset-badges">
                      {dataset.tier ? <span className="openspec-badge">{dataset.tier}</span> : null}
                      {dataset.modality ? (
                        <span className="openspec-badge">{dataset.modality}</span>
                      ) : null}
                    </span>
                  </div>
                  <dl className="summary-list">
                    <dt>License</dt>
                    <dd>
                      {dataset.license_id ?? '未知'}
                      {dataset.license_verified ? '（已人工查核）' : '（未查核）'}
                      {dataset.license_url ? <span className="muted small"> {dataset.license_url}</span> : null}
                    </dd>
                    <dt>來源</dt>
                    <dd>
                      {dataset.source_name ?? '未知'}
                      {dataset.source_url ? <span className="muted small"> {dataset.source_url}</span> : null}
                      {dataset.source_doi ? <span className="muted small"> DOI: {dataset.source_doi}</span> : null}
                    </dd>
                    <dt>Attribution</dt>
                    <dd>{dataset.attribution ?? '需依 license 義務標示來源與作者'}</dd>
                    {dataset.citation ? (
                      <>
                        <dt>Citation</dt>
                        <dd>{dataset.citation}</dd>
                      </>
                    ) : null}
                    <dt>License snapshot</dt>
                    <dd>
                      {dataset.license_snapshot_path ?? '未提供'}
                      {dataset.license_snapshot_sha256 ? (
                        <span className="muted small">（sha256: {dataset.license_snapshot_sha256.slice(0, 12)}…）</span>
                      ) : null}
                    </dd>
                    <dt>Approval</dt>
                    <dd>{dataset.approval_present ? '已建立 approval' : '尚未核准'}</dd>
                    <dt>Manifest hash</dt>
                    <dd>{dataset.manifest_hash_matches ? '一致' : '不一致／未核准'}</dd>
                    <dt>Snapshot hash</dt>
                    <dd>{dataset.snapshot_hash_matches ? '一致' : '不一致／缺少'}</dd>
                    <dt>商業使用</dt>
                    <dd>{dataset.commercial_use}</dd>
                    <dt>再散布</dt>
                    <dd>{dataset.redistribution}</dd>
                    <dt>Materialized</dt>
                    <dd>{dataset.materialized ? '是' : '否'}</dd>
                    <dt>隱私檢查</dt>
                    <dd>
                      {dataset.privacy_notice ?? '通過指定自動檢查，非去識別化保證。'}
                      （人工審查紀錄：{dataset.privacy_reviews_count ?? 0} 筆）
                    </dd>
                    <dt>核准用途</dt>
                    <dd>
                      {(Object.keys(dataset.approved_for) as DatasetAction[])
                        .filter((action) => dataset.approved_for[action])
                        .map(actionLabel)
                        .join('、') || '無'}
                    </dd>
                  </dl>
                  <div className="dataset-obligations">
                    <span className="muted small">義務：</span>
                    {dataset.obligations.length > 0 ? (
                      <ul className="dataset-decision-list">
                        {dataset.obligations.map((item) => (
                          <li key={item}>{item}</li>
                        ))}
                      </ul>
                    ) : (
                      <span className="muted small">無額外義務</span>
                    )}
                  </div>
                  <div className="dataset-usage">
                    <span className="muted small">使用紀錄：</span>
                    {dataset.usage_records && dataset.usage_records.length > 0 ? (
                      <ul className="dataset-decision-list">
                        {dataset.usage_records.slice(-5).map((record, index) => (
                          <li key={`${record.timestamp ?? 'unknown'}-${record.event ?? 'event'}-${index}`}>
                            {record.timestamp ?? '—'} · {record.event ?? '—'}
                            {record.action ? `（${record.action}）` : ''}
                            {record.allowed === false ? ' — 拒絕' : record.allowed === true ? ' — 允許' : ''}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <span className="muted small">尚無使用紀錄</span>
                    )}
                  </div>
                  {dataset.non_clinical_notice ? (
                    <div className="dataset-non-clinical" role="status">
                      {dataset.non_clinical_notice}
                    </div>
                  ) : null}
                  {dataset.issues.length > 0 ? (
                    <div className="dataset-issues" role="status">
                      {dataset.issues.join('；')}
                    </div>
                  ) : null}
                  <div className="form-actions">
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={busyKey !== null}
                      onClick={() => void verify(dataset, 'demo')}
                    >
                      {busyKey === demoKey ? '檢查中…' : '檢查 Demo 權限'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={busyKey !== null}
                      onClick={() => void verify(dataset, 'training')}
                    >
                      {busyKey === trainingKey ? '檢查中…' : '檢查 Training 權限'}
                    </button>
                  </div>
                  {decisions[demoKey] ? <DecisionBlock decision={decisions[demoKey]} /> : null}
                  {decisions[trainingKey] ? <DecisionBlock decision={decisions[trainingKey]} /> : null}
                </li>
              )
            })}
          </ul>
        ) : null}
      </section>
    </div>
  )
}

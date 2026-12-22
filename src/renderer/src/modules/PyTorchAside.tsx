import { usePyTorchStore } from '../store/pytorch-store'
import {
  PYTORCH_STATUS_LABELS,
  formatMetricValue,
  formatRecordDate,
  metricLabel
} from '../lib/pytorch-format'

export function PyTorchAside(): React.JSX.Element {
  const overview = usePyTorchStore((s) => s.overview)
  const loading = usePyTorchStore((s) => s.loading)
  const error = usePyTorchStore((s) => s.error)
  const selectedModelId = usePyTorchStore((s) => s.selectedModelId)
  const selectedRecordId = usePyTorchStore((s) => s.selectedRecordId)
  const load = usePyTorchStore((s) => s.load)
  const selectModel = usePyTorchStore((s) => s.selectModel)
  const selectRecord = usePyTorchStore((s) => s.selectRecord)

  return (
    <div className="aside-inner pytorch-aside">
      <div className="section-heading">
        <h2 className="aside-title">PyTorch 模型</h2>
        <button
          type="button"
          className="btn btn-small"
          disabled={loading}
          onClick={() => void load(true)}
        >
          {loading ? '載入中…' : '重新整理'}
        </button>
      </div>
      {overview?.modelsRoot ? (
        <p className="pytorch-root muted small mono break-all" title={overview.modelsRoot}>
          {overview.modelsRoot}
        </p>
      ) : null}
      {error ? (
        <div className="error-box" role="alert">
          {error}
        </div>
      ) : null}
      {!overview && !error ? (
        <p className="muted small">正在載入模型製作記錄…</p>
      ) : !overview || overview.models.length === 0 ? (
        <div className="aside-empty">
          <p>尚無 PyTorch 模型。</p>
          <p className="muted small">
            在 <span className="mono">models/&lt;model-id&gt;/</span> 新增{' '}
            <span className="mono">model.json</span>、原始碼與{' '}
            <span className="mono">records.json</span> 後，按「重新整理」。
          </p>
        </div>
      ) : (
        <ul className="pytorch-model-list" aria-label="模型製作記錄">
          {overview.models.map((model) => {
            const modelSelected = selectedModelId === model.id
            return (
              <li key={model.id} className="pytorch-model-group">
                <button
                  type="button"
                  className={`pytorch-model-select${modelSelected ? ' selected' : ''}`}
                  aria-pressed={modelSelected}
                  onClick={() => void selectModel(model.id)}
                >
                  <span className="pytorch-model-head">
                    <span className="pytorch-model-name">{model.name}</span>
                    <span className="pytorch-badge version">{model.version}</span>
                  </span>
                  <span className="pytorch-model-meta muted small">
                    {model.task ?? '未分類任務'} · {model.records.length} 筆製作記錄
                  </span>
                </button>
                {model.records.length === 0 ? (
                  <p className="pytorch-no-records muted small">尚無製作記錄</p>
                ) : (
                  <ul className="pytorch-record-list" aria-label={`${model.name} 製作記錄`}>
                    {model.records.map((record) => {
                      const active = modelSelected && selectedRecordId === record.id
                      const topMetric = record.metrics[0]
                      return (
                        <li key={record.id}>
                          <button
                            type="button"
                            className={`pytorch-record-item${active ? ' selected' : ''}`}
                            aria-current={active ? 'true' : undefined}
                            onClick={() => void selectRecord(model.id, record.id)}
                          >
                            <span className="pytorch-record-head">
                              <span className="pytorch-record-title">{record.title}</span>
                              <span className={`pytorch-badge status-${record.status}`}>
                                {PYTORCH_STATUS_LABELS[record.status]}
                              </span>
                            </span>
                            <span className="pytorch-record-meta muted small">
                              {formatRecordDate(record.createdAt)} · v{record.version}
                            </span>
                            {topMetric ? (
                              <span className="pytorch-record-metric small">
                                {metricLabel(topMetric)}：{formatMetricValue(topMetric.value)}
                              </span>
                            ) : null}
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

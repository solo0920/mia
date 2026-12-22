import { selectedPyTorchModel, usePyTorchStore } from '../store/pytorch-store'
import {
  PYTORCH_STATUS_LABELS,
  formatMetricValue,
  formatRecordDate,
  metricLabel,
  selectedRecordForModel,
  totalRecordCount
} from '../lib/pytorch-format'
import { formatDateTime } from '../lib/mia'
import type { PyTorchModelIO } from '../../../shared/types'
import { PyTorchEditAnalysisPane } from './PyTorchEditAnalysisPane'
import { PyTorchTrainingHistoryPane } from './PyTorchTrainingHistoryPane'

function IoSection({ title, items }: { title: string; items: PyTorchModelIO[] }): React.JSX.Element | null {
  if (items.length === 0) return null
  return (
    <section className="side-section" aria-label={title}>
      <h3>{title}</h3>
      <ul className="pytorch-io-list">
        {items.map((item, index) => (
          <li key={`${item.name}-${index}`} className="small">
            <span className="mono">{item.name}</span>
            {item.shape ? <span>：{item.shape}</span> : null}
            {item.dtype ? <span className="muted">（{item.dtype}）</span> : null}
            {item.description ? <div className="muted">{item.description}</div> : null}
          </li>
        ))}
      </ul>
    </section>
  )
}

export function PyTorchSidePane(): React.JSX.Element {
  const overview = usePyTorchStore((s) => s.overview)
  const selectedModelId = usePyTorchStore((s) => s.selectedModelId)
  const selectedRecordId = usePyTorchStore((s) => s.selectedRecordId)
  const mode = usePyTorchStore((s) => s.mode)
  const source = usePyTorchStore((s) => s.source)
  const model = selectedPyTorchModel({ overview, selectedModelId })
  const record = selectedRecordForModel(model, selectedRecordId)

  if (mode === 'edit' && source) {
    return <PyTorchEditAnalysisPane />
  }

  if (mode === 'training') {
    return <PyTorchTrainingHistoryPane />
  }

  if (!overview) {
    return (
      <div className="side-empty">
        <p className="muted">正在載入模型概要…</p>
      </div>
    )
  }

  if (!model) {
    return (
      <div className="side-pane-body">
        <section className="side-section" aria-label="模型概要">
          <h3>模型概要</h3>
          <p className="muted small">尚未選擇模型。請從左側模型製作記錄選擇模型。</p>
        </section>
        <section className="side-section" aria-label="模型目錄">
          <h3>模型目錄</h3>
          <dl className="summary-list">
            <dt>模型數</dt>
            <dd>{overview.models.length}</dd>
            <dt>記錄數</dt>
            <dd>{totalRecordCount(overview.models)}</dd>
            <dt>目錄</dt>
            <dd className="mono small break-all">{overview.modelsRoot}</dd>
          </dl>
        </section>
      </div>
    )
  }

  const architectureEntries = Object.entries(model.architecture)
  const environmentEntries = record ? Object.entries(record.environment) : []

  return (
    <div className="side-pane-body pytorch-side-pane">
      <section className="side-section" aria-label="模型概要">
        <h3>模型概要</h3>
        <dl className="summary-list">
          <dt>模型</dt>
          <dd>{model.name}</dd>
          <dt>版本</dt>
          <dd>{model.version}</dd>
          <dt>框架</dt>
          <dd>PyTorch</dd>
          <dt>任務</dt>
          <dd>{model.task ?? '—'}</dd>
          {model.entryClass ? (
            <>
              <dt>入口類別</dt>
              <dd className="mono small">{model.entryClass}</dd>
            </>
          ) : null}
          <dt>原始碼</dt>
          <dd className="mono small break-all">{model.sourcePath}</dd>
          <dt>語言</dt>
          <dd>{model.language}</dd>
          {model.parameterCount !== null ? (
            <>
              <dt>參數量</dt>
              <dd>{model.parameterCount.toLocaleString('en-US')}</dd>
            </>
          ) : null}
          <dt>更新時間</dt>
          <dd>{record ? formatDateTime(record.finishedAt ?? record.createdAt) : formatDateTime(model.updatedAt)}</dd>
          <dt>製作記錄</dt>
          <dd>{model.records.length} 筆</dd>
        </dl>
        {model.tags.length > 0 ? (
          <div className="pytorch-tag-list" aria-label="模型標籤">
            {model.tags.map((tag) => (
              <span key={tag} className="pytorch-badge tag">
                {tag}
              </span>
            ))}
          </div>
        ) : null}
      </section>

      {model.summary || model.description ? (
        <section className="side-section" aria-label="模型說明">
          <h3>模型說明</h3>
          {model.summary ? <p className="small">{model.summary}</p> : null}
          {model.description && model.description !== model.summary ? (
            <p className="muted small">{model.description}</p>
          ) : null}
        </section>
      ) : null}

      {architectureEntries.length > 0 ? (
        <section className="side-section" aria-label="模型架構">
          <h3>模型架構</h3>
          <dl className="summary-list">
            {architectureEntries.map(([key, value]) => (
              <div key={key} className="pytorch-kv-row">
                <dt>{key}</dt>
                <dd>{value === null ? '—' : String(value)}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}

      <IoSection title="輸入" items={model.inputs} />
      <IoSection title="輸出" items={model.outputs} />

      {model.metrics.length > 0 ? (
        <section className="side-section" aria-label="模型摘要指標">
          <h3>模型摘要指標</h3>
          <ul className="pytorch-metric-list">
            {model.metrics.map((metric, index) => (
              <li key={`${metric.name}-${index}`} className="small">
                <span>{metricLabel(metric)}</span>
                <span className="mono">{formatMetricValue(metric.value)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="side-section" aria-label="所選製作記錄">
        <h3>所選製作記錄</h3>
        {record ? (
          <>
            <dl className="summary-list">
              <dt>名稱</dt>
              <dd>{record.title}</dd>
              <dt>記錄 ID</dt>
              <dd className="mono small">{record.id}</dd>
              <dt>狀態</dt>
              <dd>
                <span className={`pytorch-badge status-${record.status}`}>
                  {PYTORCH_STATUS_LABELS[record.status]}
                </span>
              </dd>
              <dt>版本</dt>
              <dd>{record.version}</dd>
              <dt>建立日期</dt>
              <dd>{formatRecordDate(record.createdAt)}</dd>
              <dt>資料集</dt>
              <dd>{record.dataset ?? '—'}</dd>
              <dt>Seed</dt>
              <dd>{record.seed === null ? '—' : record.seed}</dd>
            </dl>
            {record.tags.length > 0 ? (
              <div className="pytorch-tag-list">
                {record.tags.map((tag) => (
                  <span key={tag} className="pytorch-badge tag">
                    {tag}
                  </span>
                ))}
              </div>
            ) : null}
            {record.notes ? <p className="muted small">{record.notes}</p> : null}
          </>
        ) : (
          <p className="muted small">此模型尚無製作記錄。</p>
        )}
      </section>

      {record && record.metrics.length > 0 ? (
        <section className="side-section" aria-label="製作記錄指標">
          <h3>製作記錄指標</h3>
          <ul className="pytorch-metric-list">
            {record.metrics.map((metric, index) => (
              <li key={`${metric.name}-${index}`} className="small">
                <span>
                  {metricLabel(metric)}
                  {metric.split ? <span className="muted">（{metric.split}）</span> : null}
                </span>
                <span className="mono">{formatMetricValue(metric.value)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {record && environmentEntries.length > 0 ? (
        <section className="side-section" aria-label="執行環境">
          <h3>執行環境</h3>
          <dl className="summary-list">
            {environmentEntries.map(([key, value]) => (
              <div key={key} className="pytorch-kv-row">
                <dt>{key}</dt>
                <dd className="mono small">{value === null ? '—' : String(value)}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}

      {record && record.artifacts.length > 0 ? (
        <section className="side-section" aria-label="產出檔案">
          <h3>產出檔案（{record.artifacts.length}）</h3>
          <ul className="pytorch-artifact-list">
            {record.artifacts.map((artifact, index) => (
              <li key={`${artifact.name}-${index}`} className="small">
                <span className="mono break-all">{artifact.name}</span>
                {artifact.sha256 ? (
                  <div className="muted mono break-all" title={artifact.sha256}>
                    {artifact.sha256.slice(0, 16)}…
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="side-section" aria-label="模型目錄資訊">
        <h3>模型目錄</h3>
        <dl className="summary-list">
          <dt>模型數</dt>
          <dd>{overview.models.length}</dd>
          <dt>記錄數</dt>
          <dd>{totalRecordCount(overview.models)}</dd>
          <dt>目錄</dt>
          <dd className="mono small break-all">{overview.modelsRoot}</dd>
          <dt>掃描時間</dt>
          <dd className="small">{formatDateTime(overview.generatedAt)}</dd>
        </dl>
      </section>
    </div>
  )
}

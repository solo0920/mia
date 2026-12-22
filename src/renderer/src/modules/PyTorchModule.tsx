import { useEffect } from 'react'
import { selectedPyTorchModel, usePyTorchStore } from '../store/pytorch-store'
import { useAppStore } from '../store/app-store'
import { formatRecordDate } from '../lib/pytorch-format'
import { PYTORCH_MODE_LABELS } from '../lib/pytorch-workbench'
import { useHoverTooltip } from '../components/HoverTooltip'
import { PyTorchCodeViewer } from './PyTorchCodeViewer'
import { PyTorchEditView } from './PyTorchEditView'
import { PyTorchTrainingView } from './PyTorchTrainingView'
import { PyTorchAcceptanceView } from './PyTorchAcceptanceView'
import type { PyTorchWorkbenchMode } from '../../../shared/types'

const MODES: PyTorchWorkbenchMode[] = ['view', 'edit', 'training', 'acceptance']

export function PyTorchModule(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const overview = usePyTorchStore((s) => s.overview)
  const error = usePyTorchStore((s) => s.error)
  const loading = usePyTorchStore((s) => s.loading)
  const selectedModelId = usePyTorchStore((s) => s.selectedModelId)
  const selectedRecordId = usePyTorchStore((s) => s.selectedRecordId)
  const source = usePyTorchStore((s) => s.source)
  const mode = usePyTorchStore((s) => s.mode)
  const draft = usePyTorchStore((s) => s.draft)
  const ensureLoaded = usePyTorchStore((s) => s.ensureLoaded)
  const load = usePyTorchStore((s) => s.load)
  const setMode = usePyTorchStore((s) => s.setMode)

  const model = selectedPyTorchModel({ overview, selectedModelId })
  const record = model?.records.find((item) => item.id === selectedRecordId) ?? null
  const dirtyDraft = Boolean(source && draft !== source.content)
  const headerMetaText = model
    ? `${model.name} · ${model.version} · ${model.sourcePath}${
        record ? ` · 記錄 ${record.title}（${formatRecordDate(record.createdAt)}）` : ''
      }`
    : null
  const headerMetaTip = useHoverTooltip(
    headerMetaText ? <span>{headerMetaText}</span> : null,
    'hover-tooltip pytorch-header-tooltip'
  )

  useEffect(() => {
    if (activeModule !== 'pytorch') return
    void ensureLoaded()
  }, [activeModule, ensureLoaded])

  return (
    <div className="module-fill pytorch-module" aria-label="PyTorch 模型工作台">
      <div className="pytorch-header">
        <div className="pytorch-header-title">
          <h2
            {...headerMetaTip.triggerProps}
            className={model ? 'pytorch-has-tooltip' : undefined}
            tabIndex={model ? 0 : undefined}
          >
            PyTorch 模型工作台
          </h2>
          {headerMetaTip.tooltip}
        </div>
        {model ? (
          <div className="pytorch-mode-tabs" role="tablist" aria-label="PyTorch 工作模式">
            {MODES.map((item) => {
              const active = mode === item
              const requiresSource = item !== 'acceptance'
              return (
                <button
                  key={item}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`pytorch-mode-tab${active ? ' selected' : ''}`}
                  disabled={requiresSource && !source}
                  onClick={() => setMode(item)}
                >
                  {PYTORCH_MODE_LABELS[item]}
                  {item === 'edit' && dirtyDraft ? <span className="pytorch-tab-dot" aria-label="有未儲存變更" /> : null}
                </button>
              )
            })}
          </div>
        ) : null}
      </div>

      <div className="pytorch-main">
        {!overview && !error ? (
          <div className="pytorch-state">
            <p>{loading ? '正在載入 PyTorch 模型目錄…' : '正在載入 PyTorch 模型目錄…'}</p>
          </div>
        ) : error ? (
          <div className="pytorch-state">
            <div className="error-box" role="alert">
              {error}
            </div>
            <button type="button" className="btn btn-small" onClick={() => void load(true)}>
              重試
            </button>
          </div>
        ) : !overview || overview.models.length === 0 ? (
          <div className="pytorch-state pytorch-empty">
            <h3>尚未找到 PyTorch 模型</h3>
            <p className="muted">
              後端可在模型目錄新增 <span className="mono">models/&lt;model-id&gt;/</span>，放入{' '}
              <span className="mono">model.json</span>、<span className="mono">model.py</span> 與{' '}
              <span className="mono">records.json</span>。
            </p>
            <p className="muted small">
              或執行{' '}
              <span className="mono">
                .venv/bin/python -m backend.pytorch_models scaffold &lt;model-id&gt;
              </span>{' '}
              產生骨架。完整契約見 <span className="mono">models/README.md</span>。
            </p>
            {overview?.modelsRoot ? (
              <p className="muted small mono break-all">模型目錄：{overview.modelsRoot}</p>
            ) : null}
          </div>
        ) : !model ? (
          <div className="pytorch-state">
            <p>請從左側選擇模型。</p>
          </div>
        ) : mode === 'edit' ? (
          <PyTorchEditView />
        ) : mode === 'training' ? (
          <PyTorchTrainingView />
        ) : mode === 'acceptance' ? (
          <PyTorchAcceptanceView />
        ) : (
          <PyTorchCodeViewer />
        )}
      </div>

      {overview && overview.warnings.length > 0 ? (
        <div className="pytorch-warnings" role="status">
          <span className="muted small">模型目錄警告（{overview.warnings.length}）</span>
          <ul>
            {overview.warnings.slice(0, 5).map((warning, index) => (
              <li key={`${warning}-${index}`} className="small">
                {warning}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

import { BUILTIN_CODE_THEMES, fontStyleToCss } from '../../../shared/code-theme'
import { useEffect, useMemo, useState } from 'react'
import type { EngineStatus } from '../../../shared/types'
import { fieldErrorsFromError } from '../../../shared/errors'
import { diagnosticText, resolveAboutInfo } from '../lib/diagnostics'
import { getMia } from '../lib/mia'
import { activePyTorchTheme, usePyTorchStore } from '../store/pytorch-store'
import { BackendSettings } from './BackendSettings'
import { DatasetsSettings } from './DatasetsSettings'
import { ExternalValidationSettings } from './ExternalValidationSettings'
import { SourcesSettings } from './SourcesSettings'
import { useAppStore } from '../store/app-store'
import { ENGINE_SOURCE_LABELS, ENGINE_STATE_LABELS, useEngineStore } from '../store/engine-store'
import {
  isGeneralDirty,
  isPythonDirty,
  parseGeneralDraft,
  useSettingsFormStore
} from '../store/settings-form-store'

function GeneralSettings(): React.JSX.Element {
  const pacsTimeoutMs = useSettingsFormStore((s) => s.pacsTimeoutMs)
  const eegDefaultWindowSec = useSettingsFormStore((s) => s.eegDefaultWindowSec)
  const setField = useSettingsFormStore((s) => s.setField)
  const resetGeneral = useSettingsFormStore((s) => s.resetGeneral)
  const loadFromSnapshot = useSettingsFormStore((s) => s.loadFromSnapshot)
  const snapshot = useAppStore((s) => s.snapshot)
  const setSnapshot = useAppStore((s) => s.setSnapshot)
  const pushToast = useAppStore((s) => s.pushToast)
  const dirty = useSettingsFormStore((s) => isGeneralDirty(s))
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [saving, setSaving] = useState(false)

  const { values, errors } = useMemo(
    () => parseGeneralDraft({ pacsTimeoutMs, eegDefaultWindowSec }),
    [pacsTimeoutMs, eegDefaultWindowSec]
  )
  const hasErrors = Object.keys(errors).length > 0

  const save = async (): Promise<void> => {
    const mia = getMia()
    if (!mia || hasErrors || saving) return
    setSaving(true)
    const res = await mia.settings.update({
      pacsTimeoutMs: values.pacsTimeoutMs,
      eegDefaultWindowSec: values.eegDefaultWindowSec
    })
    setSaving(false)
    if (!res.ok) {
      const fieldErrors = fieldErrorsFromError(res.error)
      const detail = fieldErrors.map((e) => e.message).join('；')
      setFeedback({ kind: 'error', text: `儲存失敗：${detail || res.error.message}` })
      return
    }
    setSnapshot(res.data)
    loadFromSnapshot(res.data)
    setFeedback({ kind: 'ok', text: '已儲存設定' })
    pushToast('success', '設定已儲存')
  }

  const resetToDefaults = async (): Promise<void> => {
    const confirmed = window.confirm('確定要將一般設定重設為預設值嗎？PACS 逾時將為 10000 毫秒，EEG 預設時間視窗為 10 秒。')
    if (!confirmed) return
    const mia = getMia()
    if (!mia) return
    const res = await mia.settings.resetDefaults()
    if (!res.ok) {
      setFeedback({ kind: 'error', text: `重設失敗：${res.error.message}` })
      return
    }
    setSnapshot(res.data)
    loadFromSnapshot(res.data)
    setFeedback({ kind: 'ok', text: '已重設為預設值' })
    pushToast('success', '已重設為預設值')
  }

  const change = (field: 'pacsTimeoutMs' | 'eegDefaultWindowSec', value: string): void => {
    setField(field, value)
    setFeedback(null)
  }

  return (
    <div className="settings-page">
      <h2>一般設定</h2>
      {snapshot?.warning ? (
        <div className="warning-banner" role="alert">
          <strong>設定檔警示：</strong>
          {snapshot.warning}
        </div>
      ) : null}

      <form
        className="settings-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <div className="settings-dirty-row">
          {dirty ? (
            <span className="dirty-badge" role="status">
              未儲存變更
            </span>
          ) : (
            <span className="muted small">目前沒有未儲存的變更</span>
          )}
        </div>

        <label className="field">
          <span>PACS 逾時（毫秒）</span>
          <input
            type="number"
            aria-label="PACS 逾時（毫秒）"
            min={1000}
            max={120000}
            step={1}
            value={pacsTimeoutMs}
            aria-invalid={Boolean(errors.pacsTimeoutMs)}
            aria-describedby="pacs-timeout-help"
            onChange={(e) => change('pacsTimeoutMs', e.target.value)}
          />
          <span id="pacs-timeout-help" className="muted small">
            允許範圍 1000–120000 毫秒（預設 10000）。
          </span>
          {errors.pacsTimeoutMs ? (
            <span className="field-error" role="alert">
              {errors.pacsTimeoutMs}
            </span>
          ) : null}
        </label>

        <label className="field">
          <span>EEG 預設時間視窗（秒）</span>
          <input
            type="number"
            aria-label="EEG 預設時間視窗（秒）"
            min={1}
            max={60}
            step={0.5}
            value={eegDefaultWindowSec}
            aria-invalid={Boolean(errors.eegDefaultWindowSec)}
            onChange={(e) => change('eegDefaultWindowSec', e.target.value)}
          />
          <span className="muted small">允許範圍 1–60 秒（預設 10）。</span>
          {errors.eegDefaultWindowSec ? (
            <span className="field-error" role="alert">
              {errors.eegDefaultWindowSec}
            </span>
          ) : null}
        </label>

        {feedback ? (
          <p
            className={feedback.kind === 'ok' ? 'form-success' : 'form-error'}
            role={feedback.kind === 'ok' ? 'status' : 'alert'}
          >
            {feedback.text}
          </p>
        ) : null}

        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={hasErrors || !dirty || saving}>
            {saving ? '儲存中…' : '儲存'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={!dirty}
            onClick={() => {
              resetGeneral()
              setFeedback(null)
            }}
          >
            還原
          </button>
          <button type="button" className="btn btn-danger" onClick={() => void resetToDefaults()}>
            重設為預設值
          </button>
        </div>
      </form>
    </div>
  )
}

function EegEngineSettings(): React.JSX.Element {
  const pythonPath = useSettingsFormStore((s) => s.pythonPath)
  const setField = useSettingsFormStore((s) => s.setField)
  const resetPythonPath = useSettingsFormStore((s) => s.resetPythonPath)
  const loadFromSnapshot = useSettingsFormStore((s) => s.loadFromSnapshot)
  const dirty = useSettingsFormStore((s) => isPythonDirty(s))
  const setSnapshot = useAppStore((s) => s.setSnapshot)
  const pushToast = useAppStore((s) => s.pushToast)
  const status = useEngineStore((s) => s.status)
  const setStatus = useEngineStore((s) => s.setStatus)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<EngineStatus | null>(null)

  useEffect(() => {
    const mia = getMia()
    if (!mia) return
    let active = true
    void mia.eeg.getStatus().then((res) => {
      if (active && res.ok) setStatus(res.data)
    })
    return () => {
      active = false
    }
  }, [setStatus])

  const save = async (): Promise<void> => {
    const mia = getMia()
    if (!mia || saving) return
    setSaving(true)
    setFeedback(null)
    setTestResult(null)
    const trimmed = pythonPath.trim()
    const res = await mia.settings.update({ pythonPath: trimmed === '' ? null : trimmed })
    setSaving(false)
    if (!res.ok) {
      setFeedback({ kind: 'error', text: `儲存失敗：${res.error.message}` })
      return
    }
    setSnapshot(res.data)
    loadFromSnapshot(res.data)
    setFeedback({ kind: 'ok', text: '已儲存 Python 解譯器設定' })
    pushToast('success', 'Python 解譯器設定已儲存')
  }

  const test = async (): Promise<void> => {
    const mia = getMia()
    if (!mia || testing) return
    setTesting(true)
    setTestResult(null)
    try {
      const res = await mia.eeg.testEngine()
      if (!res.ok) {
        setTestResult({ state: 'unavailable', message: res.error.message })
      } else {
        setTestResult(res.data)
      }
    } finally {
      setTesting(false)
    }
  }

  const testSucceeded = testResult?.state === 'ready'
  const currentCandidate = status.pythonPath ?? status.candidate ?? null

  return (
    <div className="settings-page">
      <h2>EEG 引擎設定</h2>
      <p className="muted">
        EEG 引擎以本機 Python + MNE 子程序執行，只在首次開啟 EEG 功能或測試引擎時啟動，不會對外開放網路連線。
      </p>

      <section className="settings-section" aria-label="引擎狀態">
        <h3>引擎狀態</h3>
        <dl className="summary-list">
          <dt>狀態</dt>
          <dd>
            <span className={`engine-state-chip engine-${status.state}`}>
              {ENGINE_STATE_LABELS[status.state]}
            </span>
          </dd>
          <dt>解析到的解譯器</dt>
          <dd className="mono small break-all">{currentCandidate ?? '尚未解析'}</dd>
          {status.resolvedFrom ? (
            <>
              <dt>解析來源</dt>
              <dd>{ENGINE_SOURCE_LABELS[status.resolvedFrom]}</dd>
            </>
          ) : null}
          {status.state === 'ready' ? (
            <>
              <dt>MNE 版本</dt>
              <dd>{status.mneVersion ?? '未知'}</dd>
              <dt>Python 版本</dt>
              <dd>{status.pythonVersion ?? '未知'}</dd>
            </>
          ) : null}
        </dl>
        {status.message ? <p className="muted small">{status.message}</p> : null}
      </section>

      <section className="settings-section" aria-label="Python 解譯器">
        <h3>Python 解譯器</h3>
        <label className="field">
          <span>Python 解譯器路徑（留空則自動解析）</span>
          <input
            type="text"
            aria-label="Python 解譯器路徑"
            placeholder="例如 /usr/bin/python3 或 .venv/bin/python"
            value={pythonPath}
            onChange={(e) => {
              setField('pythonPath', e.target.value)
              setFeedback(null)
            }}
          />
          <span className="muted small">
            解析順序：此設定 → 環境變數 MIA_PYTHON → 專案 .venv → 系統 PATH。不存在的候選會自動略過。
          </span>
        </label>
        {dirty ? (
          <p className="dirty-badge" role="status">
            未儲存變更
          </p>
        ) : null}
        {feedback ? (
          <p
            className={feedback.kind === 'ok' ? 'form-success' : 'form-error'}
            role={feedback.kind === 'ok' ? 'status' : 'alert'}
          >
            {feedback.text}
          </p>
        ) : null}
        <div className="form-actions">
          <button type="button" className="btn btn-primary" disabled={saving || !dirty} onClick={() => void save()}>
            {saving ? '儲存中…' : '儲存'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={!dirty}
            onClick={() => {
              resetPythonPath()
              setFeedback(null)
            }}
          >
            還原
          </button>
          <button type="button" className="btn" disabled={testing} onClick={() => void test()}>
            {testing ? '測試中…' : '測試引擎'}
          </button>
        </div>
      </section>

      {testResult ? (
        <div
          className={testSucceeded ? 'test-result test-success' : 'test-result test-failure'}
          role={testSucceeded ? 'status' : 'alert'}
          aria-label="引擎測試結果"
        >
          {testSucceeded ? (
            <>
              <strong>測試成功</strong>
              <span>
                Python {testResult.pythonVersion ?? '未知'} · MNE {testResult.mneVersion ?? '未知'}
              </span>
              {testResult.pythonPath ? <span className="mono small break-all">{testResult.pythonPath}</span> : null}
            </>
          ) : (
            <>
              <strong>測試失敗</strong>
              <span>{testResult.message ?? '無法啟動 Python/MNE 引擎'}</span>
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}

function PyTorchThemeSettings(): React.JSX.Element {
  const themeId = usePyTorchStore((s) => s.themeId)
  const importedTheme = usePyTorchStore((s) => s.importedTheme)
  const themeError = usePyTorchStore((s) => s.themeError)
  const setTheme = usePyTorchStore((s) => s.setTheme)
  const importVsCodeTheme = usePyTorchStore((s) => s.importVsCodeTheme)
  const llmConfig = usePyTorchStore((s) => s.llmConfig)
  const llmConfigLoading = usePyTorchStore((s) => s.llmConfigLoading)
  const llmConfigError = usePyTorchStore((s) => s.llmConfigError)
  const llmConfigSaving = usePyTorchStore((s) => s.llmConfigSaving)
  const loadLocalLlmConfig = usePyTorchStore((s) => s.loadLocalLlmConfig)
  const saveLocalLlmConfig = usePyTorchStore((s) => s.saveLocalLlmConfig)
  const [importing, setImporting] = useState(false)
  const [llmEndpoint, setLlmEndpoint] = useState('')
  const [llmModel, setLlmModel] = useState('')
  const [llmEnabled, setLlmEnabled] = useState(false)
  const [llmSaved, setLlmSaved] = useState(false)
  const theme = activePyTorchTheme({ themeId, importedTheme })

  useEffect(() => {
    void loadLocalLlmConfig(true)
  }, [loadLocalLlmConfig])

  useEffect(() => {
    if (!llmConfig) return
    setLlmEndpoint(llmConfig.endpoint ?? '')
    setLlmModel(llmConfig.model ?? '')
    setLlmEnabled(llmConfig.enabled)
  }, [llmConfig])

  const saveLlm = async (): Promise<void> => {
    setLlmSaved(false)
    const saved = await saveLocalLlmConfig({
      enabled: llmEnabled,
      endpoint: llmEndpoint.trim() === '' ? null : llmEndpoint.trim(),
      model: llmModel.trim() === '' ? null : llmModel.trim()
    })
    if (saved) setLlmSaved(true)
  }

  const handleImport = async (): Promise<void> => {
    setImporting(true)
    try {
      await importVsCodeTheme()
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="settings-page">
      <h2>PyTorch 語法主題設定</h2>
      <p className="muted">
        PyTorch 模型原始碼的語法高亮主題統一在「設定」管理；切換後回到 PyTorch 模組即可看到套用結果。
      </p>
      <section className="settings-section" aria-label="PyTorch 語法高亮主題">
        <h3>語法高亮主題</h3>
        <div className="pytorch-theme-controls">
          <label className="pytorch-theme-field">
            <span className="muted small">主題</span>
            <select
              aria-label="PyTorch 語法高亮主題"
              value={themeId}
              onChange={(event) => setTheme(event.target.value)}
            >
              {BUILTIN_CODE_THEMES.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
              {importedTheme ? <option value="custom">{importedTheme.name}（VS Code 主題）</option> : null}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-small"
            disabled={importing}
            onClick={() => void handleImport()}
          >
            {importing ? '匯入中…' : '匯入 VS Code 主題…'}
          </button>
        </div>
        <p className="muted small">
          支援 VS Code 色彩主題 JSON／JSONC（<span className="mono">colors</span>、<span className="mono">tokenColors</span>、相對 <span className="mono">include</span>）；匯入只解析資料，不執行任何程式碼。
        </p>
        {themeError ? (
          <div className="error-box" role="alert">
            {themeError}
          </div>
        ) : null}
        <dl className="summary-list">
          <dt>目前主題</dt>
          <dd>{theme.name}</dd>
          <dt>類型</dt>
          <dd>{theme.type === 'dark' ? '深色' : '淺色'}</dd>
          <dt>來源</dt>
          <dd>{theme.id.startsWith('vscode-file:') ? '匯入的 VS Code 主題檔' : '內建主題'}</dd>
        </dl>
      </section>
      <section className="settings-section" aria-label="語法高亮預覽">
        <h3>預覽</h3>
        <div
          className="pytorch-theme-preview"
          data-theme={theme.id}
          style={{
            backgroundColor: theme.colors.background,
            color: theme.colors.foreground,
            borderColor: theme.colors.border
          }}
        >
          <div>
            <span style={{ color: theme.tokenStyles.keyword.color, ...fontStyleToCss(theme.tokenStyles.keyword.fontStyle) }}>class</span>{' '}
            <span style={{ color: theme.tokenStyles.class.color, ...fontStyleToCss(theme.tokenStyles.class.fontStyle) }}>EEGNet</span>
            <span style={{ color: theme.tokenStyles.punctuation.color }}>(</span>
            <span style={{ color: theme.tokenStyles.type.color }}>nn.Module</span>
            <span style={{ color: theme.tokenStyles.punctuation.color }}>):</span>
          </div>
          <div>
            {'    '}
            <span style={{ color: theme.tokenStyles.keyword.color }}>def</span>{' '}
            <span style={{ color: theme.tokenStyles.function.color }}>forward</span>
            <span style={{ color: theme.tokenStyles.punctuation.color }}>(</span>
            <span style={{ color: theme.tokenStyles.parameter.color }}>self</span>,{' '}
            <span style={{ color: theme.tokenStyles.parameter.color }}>x</span>
            <span style={{ color: theme.tokenStyles.punctuation.color }}>):</span>
          </div>
          <div style={{ color: theme.colors.lineNumber }}># 主題預覽 · PyTorch 模型原始碼</div>
        </div>
      </section>
      <section className="settings-section" aria-label="本機 LLM 導讀設定">
        <h3>本機 LLM 導讀（可選）</h3>
        <p className="muted small">
          {llmConfig?.guidance ??
            '可選設定本機 OpenAI 相容端點（僅允許 loopback 位址）以在 PyTorch tooltip 旁產生白話導讀；未設定時不影響規則式 tooltip，也不會對外連網。'}
        </p>
        {llmConfig?.envOverride ? (
          <p className="muted small">目前由環境變數 MIA_LOCAL_LLM_ENDPOINT／MIA_LOCAL_LLM_MODEL 覆寫。</p>
        ) : null}
        <div className="pytorch-theme-controls">
          <label className="pytorch-theme-field">
            <span className="muted small">Endpoint（OpenAI 相容，loopback）</span>
            <input
              type="text"
              aria-label="本機 LLM endpoint"
              value={llmEndpoint}
              maxLength={2048}
              disabled={llmConfigSaving || llmConfigLoading}
              placeholder="http://127.0.0.1:11434/v1/chat/completions"
              onChange={(event) => {
                setLlmEndpoint(event.target.value)
                setLlmSaved(false)
              }}
            />
          </label>
          <label className="pytorch-theme-field">
            <span className="muted small">模型名稱</span>
            <input
              type="text"
              aria-label="本機 LLM 模型名稱"
              value={llmModel}
              maxLength={256}
              disabled={llmConfigSaving || llmConfigLoading}
              placeholder="例如 qwen2.5:3b"
              onChange={(event) => {
                setLlmModel(event.target.value)
                setLlmSaved(false)
              }}
            />
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              aria-label="啟用本機 LLM 導讀"
              checked={llmEnabled}
              disabled={llmConfigSaving || llmConfigLoading}
              onChange={(event) => {
                setLlmEnabled(event.target.checked)
                setLlmSaved(false)
              }}
            />
            <span>啟用本機 LLM 導讀（送出目前區塊摘要與程式碼片段至 loopback 端點，產出標示 AI 生成）</span>
          </label>
        </div>
        <div className="form-actions">
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={llmConfigSaving || llmConfigLoading}
            onClick={() => void saveLlm()}
          >
            {llmConfigSaving ? '儲存中…' : '儲存本機 LLM 設定'}
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={llmConfigLoading}
            onClick={() => void loadLocalLlmConfig(false)}
          >
            {llmConfigLoading ? '載入中…' : '重新載入設定'}
          </button>
          {llmSaved ? (
            <span className="muted small" role="status">
              已儲存本機 LLM 設定。
            </span>
          ) : null}
        </div>
        {llmConfigError ? (
          <div className="error-box" role="alert">
            {llmConfigError}
          </div>
        ) : null}
      </section>
    </div>
  )
}

function AboutSettings(): React.JSX.Element {
  const appInfo = useAppStore((s) => s.appInfo)
  const snapshot = useAppStore((s) => s.snapshot)
  const pushToast = useAppStore((s) => s.pushToast)
  const [copied, setCopied] = useState<{ ok: boolean; text: string } | null>(null)

  const info = resolveAboutInfo(appInfo, snapshot)

  const copyDiagnostics = async (): Promise<void> => {
    const mia = getMia()
    if (!mia) return
    const res = await mia.clipboard.writeText(diagnosticText(info))
    if (res.ok) {
      setCopied({ ok: true, text: '已複製診斷資訊到剪貼簿' })
      pushToast('success', '已複製診斷資訊')
    } else {
      setCopied({ ok: false, text: `複製失敗：${res.error.message}` })
    }
  }

  return (
    <div className="settings-page">
      <h2>關於 MIA</h2>
      <p className="muted">MIA — Medical Imaging &amp; Analytics Workstation</p>
      <section className="settings-section" aria-label="版本與環境資訊">
        <h3>版本與環境</h3>
        <dl className="summary-list">
          <dt>應用程式名稱</dt>
          <dd>{info.name}</dd>
          <dt>應用程式版本</dt>
          <dd>{info.version}</dd>
          <dt>Electron</dt>
          <dd>{info.electron}</dd>
          <dt>Chromium</dt>
          <dd>{info.chrome}</dd>
          <dt>Node.js</dt>
          <dd>{info.node}</dd>
          <dt>平台</dt>
          <dd>{info.platform}</dd>
          <dt>架構</dt>
          <dd>{info.arch}</dd>
          <dt>使用者資料目錄</dt>
          <dd className="mono small break-all">{info.userDataPath}</dd>
        </dl>
      </section>
      <div className="form-actions">
        <button type="button" className="btn btn-primary" onClick={() => void copyDiagnostics()}>
          複製診斷資訊
        </button>
      </div>
      {copied ? (
        <p className={copied.ok ? 'form-success' : 'form-error'} role={copied.ok ? 'status' : 'alert'}>
          {copied.text}
        </p>
      ) : null}
    </div>
  )
}

export function SettingsModule(): React.JSX.Element {
  const category = useAppStore((s) => s.settingsCategory)
  return (
    <div className="module-scroll settings-module" aria-label="設定模組">
      {category === 'general' ? <GeneralSettings /> : null}
      {category === 'eeg' ? <EegEngineSettings /> : null}
      {category === 'backend' ? <BackendSettings /> : null}
      {category === 'pytorchTheme' ? <PyTorchThemeSettings /> : null}
      {category === 'datasets' ? <DatasetsSettings /> : null}
      {category === 'sources' ? <SourcesSettings /> : null}
      {category === 'externalValidation' ? <ExternalValidationSettings /> : null}
      {category === 'about' ? <AboutSettings /> : null}
    </div>
  )
}

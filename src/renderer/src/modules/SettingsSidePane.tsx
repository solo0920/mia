import { useAppStore } from '../store/app-store'
import { ENGINE_STATE_LABELS, useEngineStore } from '../store/engine-store'
import { useLayoutStore } from '../store/layout-store'
import { activePyTorchTheme, usePyTorchStore } from '../store/pytorch-store'

export function SettingsSidePane(): React.JSX.Element {
  const snapshot = useAppStore((s) => s.snapshot)
  const appInfo = useAppStore((s) => s.appInfo)
  const status = useEngineStore((s) => s.status)
  const asideWidth = useLayoutStore((s) => s.asideWidth)
  const sidePaneWidth = useLayoutStore((s) => s.sidePaneWidth)
  const pytorchTheme = usePyTorchStore(activePyTorchTheme)

  if (!snapshot) {
    return (
      <div className="side-empty">
        <p className="muted small">正在載入設定摘要…</p>
      </div>
    )
  }

  const settings = snapshot.settings
  return (
    <div className="side-pane-body">
      <section aria-label="目前生效設定" className="side-section">
        <h3>目前生效設定</h3>
        <dl className="summary-list">
          <dt>PACS 逾時</dt>
          <dd>{settings.pacsTimeoutMs} ms</dd>
          <dt>EEG 預設時間視窗</dt>
          <dd>{settings.eegDefaultWindowSec} 秒</dd>
          <dt>Python 解譯器</dt>
          <dd className="mono small break-all">{settings.pythonPath ?? '自動解析'}</dd>
          <dt>EEG 引擎狀態</dt>
          <dd>{ENGINE_STATE_LABELS[status.state]}</dd>
          <dt>遠端後端</dt>
          <dd className="mono small break-all">{snapshot.backend.url ?? '未設定'}</dd>
          <dt>後端 Token</dt>
          <dd>
            {snapshot.backend.hasToken
              ? `已儲存（已遮蔽${snapshot.backend.tokenWeakStorage ? '；弱儲存' : ''}）`
              : '未儲存'}
          </dd>
          <dt>PyTorch 語法主題</dt>
          <dd>{pytorchTheme.name}</dd>
          <dt>模組面板寬度</dt>
          <dd>{asideWidth} px</dd>
          <dt>右側面板寬度</dt>
          <dd>{sidePaneWidth} px</dd>
        </dl>
      </section>
      <section aria-label="環境資訊" className="side-section">
        <h3>環境資訊</h3>
        <dl className="summary-list">
          <dt>應用程式版本</dt>
          <dd>{appInfo?.version ?? snapshot.appVersion}</dd>
          <dt>Electron</dt>
          <dd>{appInfo?.electron ?? '—'}</dd>
          <dt>平台 / 架構</dt>
          <dd>
            {appInfo ? `${appInfo.platform} / ${appInfo.arch}` : '—'}
          </dd>
          <dt>使用者資料目錄</dt>
          <dd className="mono small break-all">{appInfo?.userDataPath ?? snapshot.userDataPath}</dd>
        </dl>
      </section>
    </div>
  )
}

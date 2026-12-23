import { useEffect } from 'react'
import { useAppStore } from '../store/app-store'
import { useDockerStore } from '../store/docker-store'
import {
  dockerStateLabel,
  formatPortMapping
} from '../lib/docker-format'

export function DockerAside(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const pushToast = useAppStore((s) => s.pushToast)
  const overview = useDockerStore((s) => s.overview)
  const loading = useDockerStore((s) => s.loading)
  const refreshing = useDockerStore((s) => s.refreshing)
  const error = useDockerStore((s) => s.error)
  const selectedContainerId = useDockerStore((s) => s.selectedContainerId)
  const actionPending = useDockerStore((s) => s.actionPending)
  const actionError = useDockerStore((s) => s.actionError)
  const refresh = useDockerStore((s) => s.refresh)
  const selectContainer = useDockerStore((s) => s.selectContainer)
  const runEegDemo = useDockerStore((s) => s.runEegDemo)
  const openUrl = useDockerStore((s) => s.openUrl)
  const clearActionError = useDockerStore((s) => s.clearActionError)

  useEffect(() => {
    if (activeModule !== 'docker') return
    const state = useDockerStore.getState()
    if (!state.overview && !state.loading) void state.refresh()
  }, [activeModule])

  const containers = overview?.containers ?? []
  const demo = overview?.eegDemo ?? null
  const demoBusy = actionPending === 'demo:start' || actionPending === 'demo:stop'

  const startDemo = async (): Promise<void> => {
    clearActionError()
    const ok = await runEegDemo('start')
    if (ok) pushToast('success', 'EEG Demo 容器已啟動')
  }

  const stopDemo = async (): Promise<void> => {
    clearActionError()
    const ok = await runEegDemo('stop')
    if (ok) pushToast('success', 'EEG Demo 容器已停止')
  }

  const openDemo = async (): Promise<void> => {
    if (!demo) return
    await openUrl(demo.url)
  }

  return (
    <div className="aside-inner docker-aside">
      <div className="library-aside-heading">
        <h2 className="aside-title">Docker 容器</h2>
        <button
          type="button"
          className="btn btn-small"
          disabled={loading || refreshing}
          data-tooltip="重新整理：重新讀取目前 Docker 容器清單與 EEG Demo 狀態"
          onClick={() => void refresh()}
        >
          {loading || refreshing ? '更新中…' : '重新整理'}
        </button>
      </div>

      {error ? (
        <div className="error-box" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="重試：重新連線 Docker daemon 並讀取容器清單"
            onClick={() => void refresh()}
          >
            重試
          </button>
        </div>
      ) : null}

      {overview?.available && demo ? (
        <section className="aside-section docker-demo-aside" aria-label="EEG Demo 服務">
          <div className="section-heading">
            <h3>EEG Demo 服務</h3>
            <span className={`docker-status-chip tone-${demo.state === 'running' ? 'running' : demo.state === 'stopped' ? 'stopped' : 'pending'}`}>
              {demo.state === 'running' ? '執行中' : demo.state === 'stopped' ? '已停止' : '未建立'}
            </span>
          </div>
          <p className="muted small">MIA EEG Research Demo（{demo.url}）</p>
          <div className="aside-actions">
            {demo.state === 'running' ? (
              <>
                <button
                  type="button"
                  className="btn btn-primary btn-small"
                  data-tooltip="開啟 Demo：在瀏覽器開啟本機 EEG Research Demo 網頁"
                  onClick={() => void openDemo()}
                >
                  開啟 Demo
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={demoBusy}
                  data-tooltip="停止：停止 EEG Demo 容器（保留映像與資料 volume）"
                  onClick={() => void stopDemo()}
                >
                  {actionPending === 'demo:stop' ? '停止中…' : '停止'}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-small"
                disabled={demoBusy || (!demo.composeAvailable && !demo.imagePresent)}
                data-tooltip="啟動 EEG Demo：以 docker compose up -d --build 啟動容器（找不到 compose 時 fallback docker run）"
                onClick={() => void startDemo()}
              >
                {actionPending === 'demo:start' ? '啟動中…' : '啟動 EEG Demo'}
              </button>
            )}
          </div>
          {!demo.composeAvailable && !demo.imagePresent ? (
            <p className="muted small">
              尚未找到 compose 檔或映像。請先在專案目錄執行 docker compose -f eeg_demo/docker-compose.yml up -d --build。
            </p>
          ) : null}
        </section>
      ) : null}

      {actionError ? (
        <div className="error-box" role="alert">
          <span>{actionError}</span>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="關閉錯誤訊息"
            onClick={clearActionError}
          >
            關閉
          </button>
        </div>
      ) : null}

      <section className="aside-section" aria-label="容器清單">
        <h3>容器（{containers.length}）</h3>
        {loading && !overview ? (
          <p className="loading-text" role="status">
            讀取容器清單中…
          </p>
        ) : null}
        {overview?.available && containers.length === 0 ? (
          <p className="empty-hint">目前沒有任何 Docker 容器。可先啟動上方的 EEG Demo 服務。</p>
        ) : null}
        {containers.length > 0 ? (
          <ul className="docker-container-list">
            {containers.map((container) => {
              const selected = selectedContainerId === container.id
              const ports = container.ports.map(formatPortMapping).join('、')
              return (
                <li key={container.id}>
                  <button
                    type="button"
                    className={`docker-container-row${selected ? ' selected' : ''}`}
                    aria-pressed={selected}
                    aria-label={`容器 ${container.name}`}
                    data-tooltip={`容器 ${container.name}：${dockerStateLabel(container.state)} · ${container.status} · 映像 ${container.image}${ports ? ` · 連接埠 ${ports}` : ''}`}
                    onClick={() => void selectContainer(container.id)}
                  >
                    <span className="docker-container-main">
                      <span className={`docker-status-dot tone-${container.state === 'running' ? 'running' : container.state === 'restarting' || container.state === 'paused' || container.state === 'created' ? 'pending' : 'stopped'}`} />
                      <span className="docker-container-name">{container.name}</span>
                      {container.isEegDemo ? <span className="docker-mini-badge">EEG Demo</span> : null}
                    </span>
                    <span className="docker-container-state muted small">
                      {dockerStateLabel(container.state)} · {container.status}
                    </span>
                    <span className="docker-container-image muted small mono">{container.image}</span>
                    {ports ? <span className="docker-container-ports muted small mono">{ports}</span> : null}
                  </button>
                </li>
              )
            })}
          </ul>
        ) : null}
      </section>
    </div>
  )
}

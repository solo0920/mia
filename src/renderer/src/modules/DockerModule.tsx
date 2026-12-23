import { useEffect, useState } from 'react'
import type { DockerContainerDetail } from '../../../shared/types'
import { useAppStore } from '../store/app-store'
import { useDockerStore } from '../store/docker-store'
import {
  dockerStateLabel,
  dockerStateTone,
  formatPortMapping,
  publishedTcpUrls,
  shortContainerId
} from '../lib/docker-format'

function DockerStatusChip({ state }: { state: DockerContainerDetail['state'] }): React.JSX.Element {
  return (
    <span className={`docker-status-chip tone-${dockerStateTone(state)}`}>
      {dockerStateLabel(state)}
    </span>
  )
}

function DemoBanner(): React.JSX.Element | null {
  const overview = useDockerStore((s) => s.overview)
  const actionPending = useDockerStore((s) => s.actionPending)
  const runEegDemo = useDockerStore((s) => s.runEegDemo)
  const openUrl = useDockerStore((s) => s.openUrl)
  const clearActionError = useDockerStore((s) => s.clearActionError)
  const pushToast = useAppStore((s) => s.pushToast)
  const demo = overview?.eegDemo
  if (!overview?.available || !demo) return null
  const busy =
    actionPending === 'demo:start' ||
    actionPending === 'demo:stop' ||
    actionPending === 'demo:rebuild'

  const start = async (): Promise<void> => {
    clearActionError()
    const ok = await runEegDemo('start')
    if (ok) pushToast('success', 'EEG Demo 容器已啟動')
  }
  const stop = async (): Promise<void> => {
    clearActionError()
    const ok = await runEegDemo('stop')
    if (ok) pushToast('success', 'EEG Demo 容器已停止')
  }
  const rebuild = async (): Promise<void> => {
    clearActionError()
    const ok = await runEegDemo('rebuild')
    if (ok) pushToast('success', 'EEG Demo 映像已重建並重新啟動')
  }

  return (
    <section className="docker-demo-card" aria-label="EEG Demo 快速啟動">
      <div className="docker-demo-copy">
        <div className="docker-demo-title-row">
          <h2>MIA EEG Research Demo</h2>
          <span className={`docker-status-chip tone-${demo.state === 'running' ? 'running' : demo.state === 'stopped' ? 'stopped' : 'pending'}`}>
            {demo.state === 'running' ? '執行中' : demo.state === 'stopped' ? '已停止' : '未建立'}
          </span>
        </div>
        <p className="muted small">
          一鍵啟用獨立的 EEG 研究 Demo 容器，瀏覽器開啟 <span className="mono">{demo.url}</span> 即可操作
          上傳 EDF、ICA 檢視、PSD 與 EEGNet 預測。
        </p>
        <p className="muted small">
          {demo.composeAvailable
            ? `Compose：${demo.composePath}`
            : demo.imagePresent
              ? '使用本機既有映像 mia-eeg-demo:local（找不到 compose 檔，將以 docker run 啟動）'
              : '找不到 docker-compose.yml 或 mia-eeg-demo:local 映像，請先建置映像。'}
        </p>
      </div>
      <div className="docker-demo-actions">
        {demo.state === 'running' ? (
          <>
            <button
              type="button"
              className="btn btn-primary"
              data-tooltip="開啟 Demo 網頁：在瀏覽器開啟本機 EEG Research Demo（http://127.0.0.1:8000）"
              onClick={() => void openUrl(demo.url)}
            >
              開啟 Demo 網頁
            </button>
            <button
              type="button"
              className="btn btn-small"
              disabled={busy}
              data-tooltip="停止容器：停止 EEG Demo 容器，保留映像與資料 volume"
              onClick={() => void stop()}
            >
              {actionPending === 'demo:stop' ? '停止中…' : '停止容器'}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || (!demo.composeAvailable && !demo.imagePresent)}
            data-tooltip="啟動 EEG Demo 容器：以 docker compose up -d --build 啟動（或 fallback docker run），套用最新程式碼"
            onClick={() => void start()}
          >
            {actionPending === 'demo:start' ? '啟動中…（會建置映像）' : '啟動 EEG Demo 容器'}
          </button>
        )}
        <button
          type="button"
          className="btn btn-small"
          disabled={busy || !demo.composeAvailable}
          data-tooltip={
            demo.composeAvailable
              ? '重建映像：執行 docker compose up -d --build --force-recreate，重新建置映像並重建容器以套用最新程式碼'
              : '找不到 eeg_demo/docker-compose.yml，無法重建映像'
          }
          onClick={() => void rebuild()}
        >
          {actionPending === 'demo:rebuild' ? '重建中…' : '重建映像'}
        </button>
      </div>
    </section>
  )
}

function ContainerDetailView({ detail }: { detail: DockerContainerDetail }): React.JSX.Element {
  const actionPending = useDockerStore((s) => s.actionPending)
  const actionError = useDockerStore((s) => s.actionError)
  const runAction = useDockerStore((s) => s.runAction)
  const loadDetail = useDockerStore((s) => s.loadDetail)
  const loadLogs = useDockerStore((s) => s.loadLogs)
  const openUrl = useDockerStore((s) => s.openUrl)
  const clearActionError = useDockerStore((s) => s.clearActionError)
  const pushToast = useAppStore((s) => s.pushToast)
  const [logsAuto, setLogsAuto] = useState(true)
  const urls = publishedTcpUrls(detail.ports)
  const running = detail.state === 'running'

  const act = async (action: 'start' | 'stop' | 'restart'): Promise<void> => {
    clearActionError()
    const ok = await runAction(action)
    if (ok) pushToast('success', action === 'start' ? '容器已啟動' : action === 'stop' ? '容器已停止' : '容器已重啟')
  }

  const open = async (url: string): Promise<void> => {
    await openUrl(url)
  }

  return (
    <>
      <section className="docker-detail-header" aria-label="容器資訊">
        <div className="docker-detail-title">
          <div>
            <h2>{detail.name}</h2>
            <p className="muted small mono">{detail.id}</p>
          </div>
          <div className="docker-detail-chips">
            <DockerStatusChip state={detail.state} />
            {detail.health ? (
              <span className={`docker-status-chip tone-${detail.health === 'healthy' ? 'running' : 'pending'}`}>
                {detail.health}
              </span>
            ) : null}
            {detail.isEegDemo ? <span className="docker-mini-badge">MIA EEG Demo</span> : null}
          </div>
        </div>
        <div className="docker-detail-actions">
          {running ? (
            <>
              <button
                type="button"
                className="btn btn-small"
                disabled={actionPending !== null}
                data-tooltip="重啟：執行 docker restart，重新啟動此容器（不重建映像）"
                onClick={() => void act('restart')}
              >
                {actionPending === `restart:${detail.id}` ? '重啟中…' : '重啟'}
              </button>
              <button
                type="button"
                className="btn btn-danger btn-small"
                disabled={actionPending !== null}
                data-tooltip="停止：執行 docker stop，停止此容器（保留容器與資料 volume）"
                onClick={() => void act('stop')}
              >
                {actionPending === `stop:${detail.id}` ? '停止中…' : '停止'}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={actionPending !== null}
              data-tooltip="啟動：執行 docker start，啟動此已停止的容器"
              onClick={() => void act('start')}
            >
              {actionPending === `start:${detail.id}` ? '啟動中…' : '啟動'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="重新整理：重新讀取容器 inspect 詳情與最新日誌"
            onClick={() => {
              void loadDetail()
              void loadLogs()
            }}
          >
            重新整理
          </button>
        </div>
      </section>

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

      <section className="docker-meta-grid" aria-label="容器概要">
        <div className="docker-meta-card">
          <span className="muted small">映像</span>
          <span className="mono break-all">{detail.image}</span>
          {detail.imageId ? <span className="muted small mono break-all">{shortContainerId(detail.imageId)}</span> : null}
        </div>
        <div className="docker-meta-card">
          <span className="muted small">狀態</span>
          <span>{detail.status}</span>
          <span className="muted small">
            Exit code：{detail.exitCode ?? '—'} · Restart：{detail.restartPolicy || 'no'}
          </span>
        </div>
        <div className="docker-meta-card">
          <span className="muted small">建立時間</span>
          <span className="small">{detail.createdAt || '—'}</span>
          <span className="muted small">
            啟動：{detail.startedAt ?? '—'}
          </span>
        </div>
        <div className="docker-meta-card">
          <span className="muted small">網路</span>
          <span className="mono small">{detail.networks.join('、') || detail.networkMode || '—'}</span>
          <span className="muted small">
            IP：{detail.ipAddresses.join('、') || '—'} · Mode：{detail.networkMode || '—'}
          </span>
        </div>
        <div className="docker-meta-card">
          <span className="muted small">Command</span>
          <span className="mono small break-all">{detail.command || '—'}</span>
          {detail.entrypoint ? (
            <span className="muted small mono break-all">Entrypoint：{detail.entrypoint}</span>
          ) : null}
        </div>
        <div className="docker-meta-card">
          <span className="muted small">Compose</span>
          <span className="small">
            {detail.composeProject ? `${detail.composeProject} / ${detail.composeService ?? '—'}` : '非 Compose 容器'}
          </span>
          <span className="muted small mono break-all">
            Working dir：{detail.workingDir || '—'} · User：{detail.user || '—'}
          </span>
        </div>
      </section>

      <div className="docker-detail-columns">
        <section className="docker-panel" aria-label="連接埠">
          <h3>連接埠</h3>
          {detail.ports.length === 0 ? (
            <p className="muted small">沒有暴露或發佈的連接埠。</p>
          ) : (
            <ul className="docker-kv-list">
              {detail.ports.map((port, index) => (
                <li key={`${port.hostIp}-${port.hostPort ?? 'none'}-${port.containerPort}-${port.protocol}-${index}`}>
                  <span className="mono small">{formatPortMapping(port)}</span>
                  {port.hostPort !== null && port.protocol === 'tcp' ? (
                    <button
                      type="button"
                      className="btn btn-small"
                      data-tooltip={`開啟連接埠：在瀏覽器開啟 http://127.0.0.1:${port.hostPort}（容器內 ${port.containerPort}/${port.protocol}）`}
                      onClick={() => void open(`http://127.0.0.1:${port.hostPort}`)}
                    >
                      開啟
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {urls.length > 0 ? (
            <p className="muted small">在瀏覽器開啟對應的 loopback 網址即可檢視服務。</p>
          ) : null}
        </section>

        <section className="docker-panel" aria-label="掛載">
          <h3>掛載（{detail.mounts.length}）</h3>
          {detail.mounts.length === 0 ? (
            <p className="muted small">沒有掛載 volume 或 bind mount。</p>
          ) : (
            <ul className="docker-kv-list">
              {detail.mounts.map((mount, index) => (
                <li key={`${mount.destination}-${index}`}>
                  <span className="mono small break-all">
                    {mount.source} → {mount.destination}
                  </span>
                  <span className="muted small">
                    {mount.type} · {mount.mode || (mount.rw ? 'rw' : 'ro')}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <details className="docker-details-block">
        <summary>環境變數（{detail.env.length}；敏感欄位已遮蔽）</summary>
        {detail.env.length === 0 ? (
          <p className="muted small">沒有環境變數。</p>
        ) : (
          <table className="docker-env-table">
            <thead>
              <tr>
                <th>變數</th>
                <th>值</th>
              </tr>
            </thead>
            <tbody>
              {detail.env.map((entry, index) => (
                <tr key={`${entry.key}-${index}`}>
                  <td className="mono small">{entry.key}</td>
                  <td className="mono small break-all">
                    {entry.value}
                    {entry.redacted ? <span className="muted small">（已遮蔽）</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </details>

      <details className="docker-details-block">
        <summary>Labels（{Object.keys(detail.labels).length}）</summary>
        {Object.keys(detail.labels).length === 0 ? (
          <p className="muted small">沒有 labels。</p>
        ) : (
          <ul className="docker-kv-list">
            {Object.entries(detail.labels).map(([key, value]) => (
              <li key={key}>
                <span className="mono small break-all">{key}</span>
                <span className="muted small break-all">{value}</span>
              </li>
            ))}
          </ul>
        )}
      </details>

      <DockerLogsPanel autoRefresh={logsAuto} onAutoRefreshChange={setLogsAuto} running={running} />
    </>
  )
}

function DockerLogsPanel({
  autoRefresh,
  onAutoRefreshChange,
  running
}: {
  autoRefresh: boolean
  onAutoRefreshChange: (value: boolean) => void
  running: boolean
}): React.JSX.Element {
  const logs = useDockerStore((s) => s.logs)
  const logsLoading = useDockerStore((s) => s.logsLoading)
  const logsError = useDockerStore((s) => s.logsError)
  const logsTail = useDockerStore((s) => s.logsTail)
  const setLogsTail = useDockerStore((s) => s.setLogsTail)
  const loadLogs = useDockerStore((s) => s.loadLogs)

  useEffect(() => {
    if (!autoRefresh || !running) return
    const timer = window.setInterval(() => {
      void loadLogs()
    }, 4000)
    return () => window.clearInterval(timer)
  }, [autoRefresh, running, loadLogs])

  return (
    <section className="docker-panel docker-logs-panel" aria-label="容器日誌">
      <div className="section-heading">
        <h3>日誌（最近 {logsTail} 行）</h3>
        <div className="docker-log-controls">
          <label className="muted small" data-tooltip="顯示行數：設定 docker logs --tail 要讀取的最後 N 行日誌">
            顯示行數
            <select
              aria-label="日誌顯示行數"
              value={logsTail}
              onChange={(e) => void setLogsTail(Number(e.target.value))}
            >
              <option value={100}>100</option>
              <option value={200}>200</option>
              <option value={500}>500</option>
              <option value={1000}>1000</option>
            </select>
          </label>
          <label
            className="muted small docker-auto-refresh"
            data-tooltip="自動更新：容器執行中時每 4 秒自動重新讀取日誌"
          >
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => onAutoRefreshChange(e.target.checked)}
            />
            自動更新
          </label>
          <button
            type="button"
            className="btn btn-small"
            disabled={logsLoading}
            data-tooltip="重新載入：立即重新讀取此容器最近 N 行日誌"
            onClick={() => void loadLogs()}
          >
            {logsLoading ? '載入中…' : '重新載入'}
          </button>
        </div>
      </div>
      {logsError ? (
        <div className="error-box" role="alert">
          <span>讀取日誌失敗：{logsError}</span>
        </div>
      ) : null}
      {logs?.truncated ? (
        <p className="muted small">日誌過長，僅顯示最後 200,000 個字元。</p>
      ) : null}
      {logsLoading && !logs ? (
        <p className="loading-text" role="status">
          讀取日誌中…
        </p>
      ) : (
        <pre
          className="docker-logs"
          aria-label="容器日誌內容"
          data-tooltip="容器日誌：docker logs 的 stdout／stderr 輸出（最近 N 行，過長時只保留最後 200,000 字元）"
        >
          {logs?.text?.trim() ? logs.text : '尚無日誌輸出。'}
        </pre>
      )}
    </section>
  )
}

function DockerMain(): React.JSX.Element {
  const overview = useDockerStore((s) => s.overview)
  const loading = useDockerStore((s) => s.loading)
  const error = useDockerStore((s) => s.error)
  const detail = useDockerStore((s) => s.detail)
  const detailLoading = useDockerStore((s) => s.detailLoading)
  const detailError = useDockerStore((s) => s.detailError)
  const selectedContainerId = useDockerStore((s) => s.selectedContainerId)
  const refresh = useDockerStore((s) => s.refresh)
  const selected = overview?.containers.find((container) => container.id === selectedContainerId) ?? null

  if (loading && !overview) {
    return (
      <div className="docker-empty">
        <p className="loading-text" role="status">
          正在連線 Docker 並讀取容器資訊…
        </p>
      </div>
    )
  }

  if (!overview?.available) {
    return (
      <div className="docker-empty">
        <h2>Docker 目前無法使用</h2>
        <p className="muted">{error ?? overview?.error?.message ?? '請確認 Docker Desktop 已啟動。'}</p>
        <button
          type="button"
          className="btn btn-primary"
          data-tooltip="重新連線：重新檢查 Docker daemon 並讀取容器清單"
          onClick={() => void refresh()}
        >
          重新連線
        </button>
      </div>
    )
  }

  return (
    <div className="docker-main">
      <DemoBanner />
      {!selected ? (
        <div className="docker-empty">
          <h2>尚未選取容器</h2>
          <p className="muted">從左側 Docker 容器清單選擇一個服務，即可查看它的狀態、連接埠、掛載與日誌。</p>
        </div>
      ) : detailLoading && !detail ? (
        <p className="loading-text" role="status">
          載入容器詳情中…
        </p>
      ) : detailError ? (
        <div className="error-box" role="alert">
          <span>讀取容器詳情失敗：{detailError}</span>
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="重新整理：重新讀取 Docker 容器清單與詳情"
            onClick={() => void refresh()}
          >
            重新整理
          </button>
        </div>
      ) : detail ? (
        <ContainerDetailView detail={detail} />
      ) : (
        <p className="muted">已選取 {selected.name}，等待詳情載入。</p>
      )}
    </div>
  )
}

export function DockerModule(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)

  useEffect(() => {
    if (activeModule !== 'docker') return
    const state = useDockerStore.getState()
    if (!state.loading) void state.refresh(state.overview !== null)
    const timer = window.setInterval(() => {
      void useDockerStore.getState().refresh(true)
    }, 5000)
    return () => window.clearInterval(timer)
  }, [activeModule])

  return (
    <div className="module-scroll docker-module" aria-label="Docker 模組">
      <DockerMain />
    </div>
  )
}

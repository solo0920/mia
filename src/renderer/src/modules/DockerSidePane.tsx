import { useDockerStore } from '../store/docker-store'
import { dockerStateLabel, formatPortMapping } from '../lib/docker-format'

export function DockerSidePane(): React.JSX.Element {
  const overview = useDockerStore((s) => s.overview)
  const detail = useDockerStore((s) => s.detail)
  const selectedContainerId = useDockerStore((s) => s.selectedContainerId)
  const openUrl = useDockerStore((s) => s.openUrl)
  const selected = overview?.containers.find((container) => container.id === selectedContainerId) ?? null
  const demo = overview?.eegDemo ?? null

  if (!overview) {
    return (
      <div className="side-empty">
        <p>尚未取得 Docker 狀態。</p>
        <p className="muted small">切換至 Docker 模組後會自動讀取容器清單。</p>
      </div>
    )
  }

  return (
    <div className="side-pane-body docker-side-pane">
      <section className="side-section" aria-label="Docker 摘要">
        <h3>Docker</h3>
        <dl className="summary-list">
          <dt>狀態</dt>
          <dd>{overview.available ? '已連線' : '無法連線'}</dd>
          <dt>Server</dt>
          <dd>{overview.serverVersion ?? '—'}</dd>
          <dt>容器數</dt>
          <dd>{overview.containers.length}</dd>
          <dt>EEG Demo</dt>
          <dd>
            {demo?.state === 'running' ? '執行中' : demo?.state === 'stopped' ? '已停止' : '未建立'}
            {demo?.state === 'running' ? (
              <button type="button" className="btn btn-small" onClick={() => void openUrl(demo.url)}>
                開啟
              </button>
            ) : null}
          </dd>
        </dl>
      </section>

      {selected ? (
        <section className="side-section" aria-label="已選取容器">
          <h3>{selected.name}</h3>
          <dl className="summary-list">
            <dt>狀態</dt>
            <dd>{dockerStateLabel(selected.state)}</dd>
            <dt>狀態訊息</dt>
            <dd className="small">{selected.status}</dd>
            <dt>映像</dt>
            <dd className="small mono break-all">{selected.image}</dd>
            <dt>連接埠</dt>
            <dd className="small mono">
              {selected.ports.length > 0 ? selected.ports.map(formatPortMapping).join('、') : '—'}
            </dd>
            {detail ? (
              <>
                <dt>健康狀態</dt>
                <dd>{detail.health ?? '—'}</dd>
                <dt>Exit code</dt>
                <dd>{detail.exitCode ?? '—'}</dd>
                <dt>掛載數</dt>
                <dd>{detail.mounts.length}</dd>
                <dt>網路</dt>
                <dd className="small">{detail.networks.join('、') || '—'}</dd>
              </>
            ) : null}
          </dl>
        </section>
      ) : (
        <div className="side-empty">
          <p>尚未選取容器。</p>
          <p className="muted small">從左側容器清單點選服務後，這裡會顯示容器摘要。</p>
        </div>
      )}
    </div>
  )
}

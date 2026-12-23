import type { DockerContainerState, DockerPortMapping } from '../../../shared/types'

export const DOCKER_STATE_LABELS: Record<DockerContainerState, string> = {
  running: '執行中',
  exited: '已停止',
  created: '已建立',
  paused: '已暫停',
  restarting: '重啟中',
  dead: '已終止',
  removing: '移除中',
  unknown: '未知'
}

export function dockerStateLabel(state: DockerContainerState): string {
  return DOCKER_STATE_LABELS[state] ?? '未知'
}

export function dockerStateTone(state: DockerContainerState): 'running' | 'pending' | 'stopped' {
  if (state === 'running') return 'running'
  if (state === 'restarting' || state === 'paused' || state === 'created') return 'pending'
  return 'stopped'
}

export function formatPortMapping(port: DockerPortMapping): string {
  if (port.hostPort === null) return `${port.containerPort}/${port.protocol}`
  const host = port.hostIp === '' || port.hostIp === '0.0.0.0' || port.hostIp === '::'
    ? ''
    : `${port.hostIp}:`
  return `${host}${port.hostPort} → ${port.containerPort}/${port.protocol}`
}

export function publishedTcpUrls(ports: DockerPortMapping[]): string[] {
  const seen = new Set<number>()
  const urls: string[] = []
  for (const port of ports) {
    if (port.protocol !== 'tcp' || port.hostPort === null || seen.has(port.hostPort)) continue
    seen.add(port.hostPort)
    urls.push(`http://127.0.0.1:${port.hostPort}`)
  }
  return urls
}

export function shortContainerId(id: string): string {
  return id.length > 12 ? id.slice(0, 12) : id
}

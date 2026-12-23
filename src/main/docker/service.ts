import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join, resolve as resolvePath } from 'node:path'
import type {
  AppError,
  DockerActionRequest,
  DockerContainerDetail,
  DockerContainerState,
  DockerContainerSummary,
  DockerEegDemoService,
  DockerEnvEntry,
  DockerLogsRequest,
  DockerLogsResult,
  DockerMountInfo,
  DockerOverview,
  DockerPortMapping
} from '../../shared/types'

export const EEG_DEMO_CONTAINER_NAME = 'mia-eeg-demo'
export const EEG_DEMO_IMAGE = 'mia-eeg-demo:local'
export const EEG_DEMO_COMPOSE_PROJECT = 'mia-eeg-demo'
export const EEG_DEMO_DEFAULT_URL = 'http://127.0.0.1:8000'

const PS_TIMEOUT_MS = 15_000
const PROBE_TIMEOUT_MS = 6_000
const ACTION_TIMEOUT_MS = 45_000
const LOGS_TIMEOUT_MS = 15_000
const IMAGE_TIMEOUT_MS = 6_000
const COMPOSE_BUILD_TIMEOUT_MS = 600_000
const RUN_TIMEOUT_MS = 60_000
const MAX_LOG_CHARS = 200_000
const SECRET_ENV_KEY_RE = /(SECRET|TOKEN|PASSWORD|PASSWD|PASS|KEY|CREDENTIAL|AUTH|COOKIE)/i

export class DockerServiceError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'DockerServiceError'
    this.code = code
  }
}

export interface DockerCommandResult {
  stdout: string
  stderr: string
  exitCode: number
}

export type DockerCommandRunner = (
  args: string[],
  timeoutMs: number
) => Promise<DockerCommandResult>

export interface DockerServiceOptions {
  workspaceRoot: string
  env?: NodeJS.ProcessEnv
  dockerBin?: string
  runner?: DockerCommandRunner
  /** Candidate compose files, checked in order (first existing wins). */
  composeCandidates?: string[]
  openExternal?: (url: string) => Promise<void>
}

/**
 * Resolve the docker CLI even when Electron was launched from Finder/Explorer
 * with a minimal PATH. `MIA_DOCKER_BIN` overrides discovery.
 */
export function resolveDockerBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const override = env['MIA_DOCKER_BIN']?.trim()
  if (override) return override
  const candidates =
    platform === 'win32'
      ? [
          'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe',
          'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker'
        ]
      : [
          '/usr/local/bin/docker',
          '/opt/homebrew/bin/docker',
          '/Applications/Docker.app/Contents/Resources/bin/docker',
          '/usr/bin/docker'
        ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return 'docker'
}

function createDefaultRunner(dockerBin: string, env: NodeJS.ProcessEnv): DockerCommandRunner {
  const extraPath = [
    dirname(dockerBin),
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/Applications/Docker.app/Contents/Resources/bin'
  ].filter((entry) => entry !== '' && entry !== '.')
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
  const existingPath = env[pathKey] ?? ''
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    [pathKey]: [...extraPath, existingPath].filter((entry) => entry !== '').join(delimiter)
  }
  return (args, timeoutMs) =>
    new Promise<DockerCommandResult>((resolvePromise, reject) => {
      execFile(
        dockerBin,
        args,
        {
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8',
          env: childEnv
        },
        (error, stdout, stderr) => {
          const out = typeof stdout === 'string' ? stdout : String(stdout ?? '')
          const errText = typeof stderr === 'string' ? stderr : String(stderr ?? '')
          if (!error) {
            resolvePromise({ stdout: out, stderr: errText, exitCode: 0 })
            return
          }
          const nodeError = error as NodeJS.ErrnoException & {
            killed?: boolean
            signal?: NodeJS.Signals | null
          }
          if (nodeError.code === 'ENOENT') {
            reject(
              new DockerServiceError(
                'DOCKER_NOT_FOUND',
                '找不到 docker CLI，請確認已安裝 Docker Desktop 並將 docker 加入 PATH'
              )
            )
            return
          }
          if (nodeError.killed || nodeError.signal === 'SIGTERM') {
            reject(
              new DockerServiceError(
                'DOCKER_TIMEOUT',
                `Docker 指令逾時（${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`
              )
            )
            return
          }
          const exitCode = typeof nodeError.code === 'number' ? nodeError.code : 1
          resolvePromise({ stdout: out, stderr: errText, exitCode })
        }
      )
    })
}

function cleanCommandError(result: DockerCommandResult): string {
  const text = (result.stderr || result.stdout || '').trim()
  return text === '' ? `docker 指令失敗（exit ${result.exitCode}）` : text
}

export function normalizeDockerState(raw: unknown): DockerContainerState {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (
    value === 'running' ||
    value === 'exited' ||
    value === 'created' ||
    value === 'paused' ||
    value === 'restarting' ||
    value === 'dead' ||
    value === 'removing'
  ) {
    return value
  }
  return 'unknown'
}

function parseLabels(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {}
  if (typeof raw !== 'string' || raw.trim() === '') return result
  for (const part of raw.split(',')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    if (key === '' || key in result) continue
    result[key] = part.slice(idx + 1).trim()
  }
  return result
}

function parsePortString(raw: unknown): DockerPortMapping[] {
  if (typeof raw !== 'string' || raw.trim() === '') return []
  const ports: DockerPortMapping[] = []
  for (const token of raw.split(',')) {
    const value = token.trim()
    if (value === '') continue
    const mapped = value.match(/^(?:(.*):)?(\d+)(?:-(\d+))?->(\d+)(?:-(\d+))?\/(tcp|udp)$/)
    if (mapped) {
      const hostIp = (mapped[1] ?? '').replace(/^\[|\]$/g, '')
      const hostStart = Number(mapped[2])
      const hostEnd = mapped[3] !== undefined ? Number(mapped[3]) : hostStart
      const containerStart = Number(mapped[4])
      const containerEnd = mapped[5] !== undefined ? Number(mapped[5]) : containerStart
      const protocol = mapped[6] ?? 'tcp'
      const count = Math.max(1, Math.min(hostEnd - hostStart + 1, containerEnd - containerStart + 1))
      for (let i = 0; i < count; i += 1) {
        ports.push({
          hostIp,
          hostPort: hostStart + i,
          containerPort: containerStart + i,
          protocol
        })
      }
      continue
    }
    const exposed = value.match(/^(\d+)\/(tcp|udp)$/)
    if (exposed) {
      ports.push({
        hostIp: '',
        hostPort: null,
        containerPort: Number(exposed[1]),
        protocol: exposed[2] ?? 'tcp'
      })
    }
  }
  return ports
}

function parseInspectPorts(raw: unknown): DockerPortMapping[] {
  const ports: DockerPortMapping[] = []
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ports
  for (const [key, bindings] of Object.entries(raw as Record<string, unknown>)) {
    const match = key.match(/^(\d+)\/(tcp|udp)$/)
    if (!match) continue
    const containerPort = Number(match[1])
    const protocol = match[2] ?? 'tcp'
    if (!Array.isArray(bindings) || bindings.length === 0) {
      ports.push({ hostIp: '', hostPort: null, containerPort, protocol })
      continue
    }
    for (const binding of bindings) {
      if (typeof binding !== 'object' || binding === null) continue
      const entry = binding as Record<string, unknown>
      const hostPortRaw = typeof entry.HostPort === 'string' ? Number(entry.HostPort) : NaN
      ports.push({
        hostIp: typeof entry.HostIp === 'string' ? entry.HostIp : '',
        hostPort: Number.isFinite(hostPortRaw) && hostPortRaw > 0 ? hostPortRaw : null,
        containerPort,
        protocol
      })
    }
  }
  return ports
}

function stripLeadingSlash(name: string): string {
  return name.startsWith('/') ? name.slice(1) : name
}

function isEegDemoIdentity(name: string, labels: Record<string, string>): boolean {
  if (labels['com.mia.service'] === 'eeg-demo') return true
  if (
    labels['com.docker.compose.project'] === EEG_DEMO_COMPOSE_PROJECT &&
    labels['com.docker.compose.service'] === 'eeg-demo'
  ) {
    return true
  }
  return name === EEG_DEMO_CONTAINER_NAME || name.startsWith(`${EEG_DEMO_CONTAINER_NAME}-`)
}

function parseContainerSummary(line: string): DockerContainerSummary | null {
  const trimmed = line.trim()
  if (trimmed === '') return null
  let raw: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    raw = parsed as Record<string, unknown>
  } catch {
    return null
  }
  const id = typeof raw.ID === 'string' ? raw.ID : ''
  if (id === '') return null
  const names = typeof raw.Names === 'string' ? raw.Names : ''
  const name = stripLeadingSlash((names.split(',')[0] ?? '').trim()) || id.slice(0, 12)
  const labels = parseLabels(raw.Labels)
  const state = normalizeDockerState(raw.State)
  const image = typeof raw.Image === 'string' ? raw.Image : ''
  return {
    id,
    shortId: id.slice(0, 12),
    name,
    image,
    state,
    status: typeof raw.Status === 'string' ? raw.Status : state,
    createdAt: typeof raw.CreatedAt === 'string' ? raw.CreatedAt : '',
    runningFor: typeof raw.RunningFor === 'string' && raw.RunningFor !== '' ? raw.RunningFor : null,
    ports: parsePortString(raw.Ports),
    composeProject: labels['com.docker.compose.project'] ?? null,
    composeService: labels['com.docker.compose.service'] ?? null,
    isEegDemo: isEegDemoIdentity(name, labels)
  }
}

function parseEnv(raw: unknown): DockerEnvEntry[] {
  if (!Array.isArray(raw)) return []
  const entries: DockerEnvEntry[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const idx = item.indexOf('=')
    const key = idx >= 0 ? item.slice(0, idx) : item
    const value = idx >= 0 ? item.slice(idx + 1) : ''
    const redacted = SECRET_ENV_KEY_RE.test(key)
    entries.push({ key, value: redacted ? '••••••••' : value, redacted })
  }
  return entries
}

function parseDemoPort(env: NodeJS.ProcessEnv): number {
  const raw = env['MIA_EEG_DEMO_PORT']?.trim()
  if (!raw) return 8000
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 8000
}

function toNullableDate(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  if (value.startsWith('0001-01-01')) return null
  return value
}

export class DockerService {
  private readonly runner: DockerCommandRunner
  private readonly env: NodeJS.ProcessEnv
  private readonly workspaceRoot: string
  private readonly composeCandidates: string[]
  private readonly openExternal: ((url: string) => Promise<void>) | null

  constructor(options: DockerServiceOptions) {
    this.workspaceRoot = resolvePath(options.workspaceRoot)
    this.env = options.env ?? process.env
    const dockerBin = options.dockerBin ?? resolveDockerBinary(this.env)
    this.runner = options.runner ?? createDefaultRunner(dockerBin, this.env)
    this.composeCandidates = (
      options.composeCandidates ?? [join(this.workspaceRoot, 'eeg_demo', 'docker-compose.yml')]
    ).filter((candidate): candidate is string => typeof candidate === 'string' && candidate.trim() !== '')
    this.openExternal = options.openExternal ?? null
  }

  private async run(args: string[], timeoutMs: number): Promise<DockerCommandResult> {
    return this.runner(args, timeoutMs)
  }

  private async runOrThrow(args: string[], timeoutMs: number): Promise<string> {
    const result = await this.run(args, timeoutMs)
    if (result.exitCode !== 0) {
      throw new DockerServiceError('DOCKER_COMMAND_FAILED', cleanCommandError(result))
    }
    return result.stdout
  }

  resolveComposePath(): string | null {
    for (const candidate of this.composeCandidates) {
      const abs = resolvePath(candidate)
      if (existsSync(abs)) return abs
    }
    return null
  }

  private async probeServer(): Promise<{ available: boolean; version: string | null; error: AppError | null }> {
    try {
      const result = await this.run(['info', '--format', '{{.ServerVersion}}'], PROBE_TIMEOUT_MS)
      if (result.exitCode !== 0) {
        const message = cleanCommandError(result)
        return {
          available: false,
          version: null,
          error: {
            code: 'DOCKER_UNAVAILABLE',
            message: `無法連線 Docker daemon，請確認 Docker Desktop 已啟動：${message}`
          }
        }
      }
      const version = result.stdout.trim()
      return { available: true, version: version === '' ? null : version, error: null }
    } catch (err) {
      if (err instanceof DockerServiceError) {
        return { available: false, version: null, error: { code: err.code, message: err.message } }
      }
      return {
        available: false,
        version: null,
        error: { code: 'DOCKER_UNAVAILABLE', message: err instanceof Error ? err.message : String(err) }
      }
    }
  }

  private async imageExists(image: string): Promise<boolean> {
    try {
      const result = await this.run(['image', 'inspect', image], IMAGE_TIMEOUT_MS)
      return result.exitCode === 0
    } catch {
      return false
    }
  }

  private buildDemoService(
    containers: DockerContainerSummary[],
    imagePresent: boolean
  ): DockerEegDemoService {
    const composePath = this.resolveComposePath()
    const demoContainers = containers.filter((container) => container.isEegDemo)
    const found =
      demoContainers.find((container) => container.state === 'running') ?? demoContainers[0] ?? null
    const state: DockerEegDemoService['state'] = !found
      ? 'not_created'
      : found.state === 'running' || found.state === 'restarting'
        ? 'running'
        : 'stopped'
    const published = found?.ports.find(
      (port) => port.containerPort === 8000 && port.protocol === 'tcp' && port.hostPort !== null
    )
    const fallbackPort = parseDemoPort(this.env)
    const url = published?.hostPort ? `http://127.0.0.1:${published.hostPort}` : `http://127.0.0.1:${fallbackPort}`
    return {
      containerId: found?.id ?? null,
      containerName: found?.name ?? null,
      state,
      url,
      composeAvailable: composePath !== null,
      composePath,
      imagePresent: found !== null || imagePresent
    }
  }

  async getOverview(): Promise<DockerOverview> {
    const probe = await this.probeServer()
    const composePath = this.resolveComposePath()
    if (!probe.available) {
      return {
        available: false,
        serverVersion: null,
        error: probe.error,
        containers: [],
        eegDemo: {
          containerId: null,
          containerName: null,
          state: 'not_created',
          url: `http://127.0.0.1:${parseDemoPort(this.env)}`,
          composeAvailable: composePath !== null,
          composePath,
          imagePresent: false
        }
      }
    }
    let containers: DockerContainerSummary[] = []
    try {
      const result = await this.run(['ps', '-a', '--no-trunc', '--format', '{{json .}}'], PS_TIMEOUT_MS)
      if (result.exitCode !== 0) {
        throw new DockerServiceError('DOCKER_COMMAND_FAILED', cleanCommandError(result))
      }
      containers = result.stdout
        .split(/\r?\n/)
        .map(parseContainerSummary)
        .filter((entry): entry is DockerContainerSummary => entry !== null)
    } catch (err) {
      return {
        available: false,
        serverVersion: probe.version,
        error:
          err instanceof DockerServiceError
            ? { code: err.code, message: err.message }
            : { code: 'DOCKER_UNAVAILABLE', message: err instanceof Error ? err.message : String(err) }
        ,
        containers: [],
        eegDemo: {
          containerId: null,
          containerName: null,
          state: 'not_created',
          url: `http://127.0.0.1:${parseDemoPort(this.env)}`,
          composeAvailable: composePath !== null,
          composePath,
          imagePresent: false
        }
      }
    }
    const hasDemoContainer = containers.some((container) => container.isEegDemo)
    const imagePresent = hasDemoContainer ? true : await this.imageExists(EEG_DEMO_IMAGE)
    const eegDemo = this.buildDemoService(containers, imagePresent)
    const stateRank: Record<DockerContainerState, number> = {
      running: 0,
      restarting: 1,
      paused: 2,
      created: 3,
      exited: 4,
      dead: 5,
      removing: 6,
      unknown: 7
    }
    containers.sort((a, b) => {
      if (a.isEegDemo !== b.isEegDemo) return a.isEegDemo ? -1 : 1
      const rank = stateRank[a.state] - stateRank[b.state]
      if (rank !== 0) return rank
      return a.name.localeCompare(b.name)
    })
    return {
      available: true,
      serverVersion: probe.version,
      error: null,
      containers,
      eegDemo
    }
  }

  async inspectContainer(containerId: string): Promise<DockerContainerDetail> {
    const stdout = await this.runOrThrow(['inspect', containerId], PS_TIMEOUT_MS)
    let parsed: unknown
    try {
      parsed = JSON.parse(stdout)
    } catch {
      throw new DockerServiceError('DOCKER_INVALID_RESPONSE', 'Docker inspect 回傳無效 JSON')
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || typeof parsed[0] !== 'object' || parsed[0] === null) {
      throw new DockerServiceError('DOCKER_NOT_FOUND', `找不到容器：${containerId}`)
    }
    const raw = parsed[0] as Record<string, unknown>
    const config = (raw.Config && typeof raw.Config === 'object' ? raw.Config : {}) as Record<string, unknown>
    const stateRaw = (raw.State && typeof raw.State === 'object' ? raw.State : {}) as Record<string, unknown>
    const hostConfig = (
      raw.HostConfig && typeof raw.HostConfig === 'object' ? raw.HostConfig : {}
    ) as Record<string, unknown>
    const networkSettings = (
      raw.NetworkSettings && typeof raw.NetworkSettings === 'object' ? raw.NetworkSettings : {}
    ) as Record<string, unknown>
    const name = stripLeadingSlash(typeof raw.Name === 'string' ? raw.Name : containerId)
    const labelsRaw =
      config.Labels && typeof config.Labels === 'object' && !Array.isArray(config.Labels)
        ? (config.Labels as Record<string, unknown>)
        : {}
    const labels: Record<string, string> = {}
    for (const [key, value] of Object.entries(labelsRaw)) {
      if (typeof value === 'string') labels[key] = value
    }
    const state = normalizeDockerState(stateRaw.Status)
    const healthRaw = stateRaw.Health
    let health: string | null = null
    if (typeof healthRaw === 'object' && healthRaw !== null) {
      const status = (healthRaw as Record<string, unknown>).Status
      if (typeof status === 'string' && status !== '') health = status
    }
    const restartPolicyRaw =
      hostConfig.RestartPolicy && typeof hostConfig.RestartPolicy === 'object'
        ? (hostConfig.RestartPolicy as Record<string, unknown>)
        : {}
    const policyName = typeof restartPolicyRaw.Name === 'string' ? restartPolicyRaw.Name : 'no'
    const retryCount = restartPolicyRaw.MaximumRetryCount
    const restartPolicy =
      policyName === 'on-failure' && typeof retryCount === 'number' && retryCount > 0
        ? `${policyName}:${retryCount}`
        : policyName
    const networksRaw =
      networkSettings.Networks && typeof networkSettings.Networks === 'object'
        ? (networkSettings.Networks as Record<string, unknown>)
        : {}
    const networks = Object.keys(networksRaw).sort()
    const ipAddresses: string[] = []
    for (const value of Object.values(networksRaw)) {
      if (typeof value !== 'object' || value === null) continue
      const ip = (value as Record<string, unknown>).IPAddress
      if (typeof ip === 'string' && ip !== '') ipAddresses.push(ip)
    }
    const mounts: DockerMountInfo[] = []
    if (Array.isArray(raw.Mounts)) {
      for (const item of raw.Mounts) {
        if (typeof item !== 'object' || item === null) continue
        const entry = item as Record<string, unknown>
        mounts.push({
          type: typeof entry.Type === 'string' ? entry.Type : '',
          source: typeof entry.Source === 'string' ? entry.Source : '',
          destination: typeof entry.Destination === 'string' ? entry.Destination : '',
          mode: typeof entry.Mode === 'string' ? entry.Mode : '',
          rw: entry.RW === true
        })
      }
    }
    const cmdRaw = config.Cmd
    const command =
      Array.isArray(cmdRaw) && cmdRaw.length > 0
        ? cmdRaw.map(String).join(' ')
        : typeof raw.Path === 'string'
          ? [raw.Path, ...(Array.isArray(raw.Args) ? raw.Args.map(String) : [])].join(' ')
          : ''
    const entrypointRaw = config.Entrypoint
    const entrypoint = Array.isArray(entrypointRaw)
      ? entrypointRaw.map(String).join(' ')
      : typeof entrypointRaw === 'string'
        ? entrypointRaw
        : ''
    const imageId = typeof raw.Image === 'string' ? raw.Image : ''
    const image = typeof config.Image === 'string' && config.Image !== '' ? config.Image : imageId
    const exitCode =
      typeof stateRaw.ExitCode === 'number' && Number.isFinite(stateRaw.ExitCode)
        ? stateRaw.ExitCode
        : null
    const startedAt = toNullableDate(stateRaw.StartedAt)
    const finishedAt = toNullableDate(stateRaw.FinishedAt)
    const createdAt = toNullableDate(raw.Created) ?? ''
    const ports = parseInspectPorts(networkSettings.Ports)
    const composeProject = labels['com.docker.compose.project'] ?? null
    const composeService = labels['com.docker.compose.service'] ?? null
    return {
      id: typeof raw.Id === 'string' ? raw.Id : containerId,
      name,
      image,
      imageId,
      command,
      entrypoint,
      createdAt,
      startedAt,
      finishedAt,
      state,
      status: typeof stateRaw.Status === 'string' ? stateRaw.Status : state,
      running: stateRaw.Running === true,
      paused: stateRaw.Paused === true,
      restarting: stateRaw.Restarting === true,
      exitCode,
      health,
      restartPolicy,
      networkMode: typeof hostConfig.NetworkMode === 'string' ? hostConfig.NetworkMode : '',
      networks,
      ipAddresses,
      ports,
      mounts,
      env: parseEnv(config.Env),
      labels,
      workingDir: typeof config.WorkingDir === 'string' ? config.WorkingDir : '',
      user: typeof config.User === 'string' ? config.User : '',
      composeProject,
      composeService,
      isEegDemo: isEegDemoIdentity(name, labels)
    }
  }

  async getLogs(request: Required<DockerLogsRequest>): Promise<DockerLogsResult> {
    const result = await this.run(
      ['logs', '--tail', String(request.tail), request.containerId],
      LOGS_TIMEOUT_MS
    )
    if (result.exitCode !== 0) {
      throw new DockerServiceError('DOCKER_COMMAND_FAILED', cleanCommandError(result))
    }
    const combined = [result.stdout, result.stderr].filter((part) => part !== '').join('\n')
    const truncated = combined.length > MAX_LOG_CHARS
    return {
      containerId: request.containerId,
      tail: request.tail,
      text: truncated ? combined.slice(-MAX_LOG_CHARS) : combined,
      truncated
    }
  }

  async performAction(request: DockerActionRequest): Promise<DockerOverview> {
    await this.runOrThrow([request.action, request.containerId], ACTION_TIMEOUT_MS)
    return this.getOverview()
  }

  async startEegDemo(): Promise<DockerOverview> {
    const overview = await this.getOverview()
    if (!overview.available) {
      throw new DockerServiceError(
        overview.error?.code ?? 'DOCKER_UNAVAILABLE',
        overview.error?.message ?? 'Docker 目前無法使用'
      )
    }
    if (overview.eegDemo.state === 'running') return overview
    const composePath = overview.eegDemo.composePath
    const demoContainer = overview.containers.find((container) => container.isEegDemo) ?? null
    const composeManaged =
      demoContainer === null || demoContainer.composeProject === EEG_DEMO_COMPOSE_PROJECT
    if (composePath && composeManaged) {
      // Always pass --build so source changes (e.g. static UI) are picked up;
      // Docker layer cache keeps unchanged builds fast.
      await this.runOrThrow(
        ['compose', '-f', composePath, '-p', EEG_DEMO_COMPOSE_PROJECT, 'up', '-d', '--build'],
        COMPOSE_BUILD_TIMEOUT_MS
      )
      return this.getOverview()
    }
    if (overview.eegDemo.containerId) {
      await this.runOrThrow(['start', overview.eegDemo.containerId], ACTION_TIMEOUT_MS)
      return this.getOverview()
    }
    if (overview.eegDemo.imagePresent) {
      const port = parseDemoPort(this.env)
      await this.runOrThrow(
        [
          'run',
          '-d',
          '--name',
          EEG_DEMO_CONTAINER_NAME,
          '--restart',
          'unless-stopped',
          '-p',
          `127.0.0.1:${port}:8000`,
          '-e',
          'MIA_EEG_DEMO_DATA_ROOT=/data',
          '-e',
          'MIA_EEG_DEMO_MAX_UPLOAD_MB=50',
          '-v',
          'mia-eeg-demo-data:/data',
          EEG_DEMO_IMAGE
        ],
        RUN_TIMEOUT_MS
      )
      return this.getOverview()
    }
    throw new DockerServiceError(
      'EEG_DEMO_UNAVAILABLE',
      `找不到 ${EEG_DEMO_IMAGE} 映像或 compose 檔；請在專案目錄執行 docker compose -f eeg_demo/docker-compose.yml up -d --build`
    )
  }

  async rebuildEegDemo(): Promise<DockerOverview> {
    const overview = await this.getOverview()
    if (!overview.available) {
      throw new DockerServiceError(
        overview.error?.code ?? 'DOCKER_UNAVAILABLE',
        overview.error?.message ?? 'Docker 目前無法使用'
      )
    }
    const composePath = overview.eegDemo.composePath
    if (!composePath) {
      throw new DockerServiceError(
        'EEG_DEMO_UNAVAILABLE',
        '找不到 eeg_demo/docker-compose.yml，無法重建 EEG Demo 映像'
      )
    }
    await this.runOrThrow(
      [
        'compose',
        '-f',
        composePath,
        '-p',
        EEG_DEMO_COMPOSE_PROJECT,
        'up',
        '-d',
        '--build',
        '--force-recreate'
      ],
      COMPOSE_BUILD_TIMEOUT_MS
    )
    return this.getOverview()
  }

  async stopEegDemo(): Promise<DockerOverview> {
    const overview = await this.getOverview()
    if (!overview.available) {
      throw new DockerServiceError(
        overview.error?.code ?? 'DOCKER_UNAVAILABLE',
        overview.error?.message ?? 'Docker 目前無法使用'
      )
    }
    if (overview.eegDemo.containerId && overview.eegDemo.state === 'running') {
      await this.runOrThrow(['stop', overview.eegDemo.containerId], ACTION_TIMEOUT_MS)
    }
    return this.getOverview()
  }

  async openUrl(url: string): Promise<null> {
    if (!this.openExternal) {
      throw new DockerServiceError('OPEN_FAILED', '目前環境無法開啟外部瀏覽器')
    }
    try {
      await this.openExternal(url)
      return null
    } catch (err) {
      throw new DockerServiceError(
        'OPEN_FAILED',
        err instanceof Error ? err.message : String(err)
      )
    }
  }
}

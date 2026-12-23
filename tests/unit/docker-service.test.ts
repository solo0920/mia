import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DockerService,
  DockerServiceError,
  EEG_DEMO_COMPOSE_PROJECT,
  EEG_DEMO_CONTAINER_NAME,
  EEG_DEMO_IMAGE,
  resolveDockerBinary,
  type DockerCommandResult,
  type DockerCommandRunner
} from '../../src/main/docker/service'

const ok = (stdout = '', stderr = ''): DockerCommandResult => ({ stdout, stderr, exitCode: 0 })
const bad = (stderr: string, exitCode = 1): DockerCommandResult => ({
  stdout: '',
  stderr,
  exitCode
})

let dir: string
let composeFile: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mia-docker-'))
  composeFile = join(dir, 'docker-compose.yml')
  writeFileSync(composeFile, 'name: mia-eeg-demo\nservices: {}\n', 'utf8')
})

function psLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ID: 'a'.repeat(64),
    Names: 'mia-eeg-demo',
    Image: 'mia-eeg-demo:local',
    State: 'running',
    Status: 'Up 3 minutes (healthy)',
    CreatedAt: '2026-12-23 20:55:54 +0800 CST',
    RunningFor: '3 minutes ago',
    Ports: '127.0.0.1:8000->8000/tcp',
    Labels:
      'com.docker.compose.project=mia-eeg-demo,com.docker.compose.service=eeg-demo,com.mia.service=eeg-demo',
    ...overrides
  })
}

function makeService(
  handler: (args: string[], timeoutMs: number) => DockerCommandResult | Promise<DockerCommandResult>,
  options: {
    env?: NodeJS.ProcessEnv
    composeCandidates?: string[]
    openExternal?: (url: string) => Promise<void>
  } = {}
) {
  const calls: string[][] = []
  const timeouts: number[] = []
  const runner: DockerCommandRunner = vi.fn(async (args, timeoutMs) => {
    calls.push(args)
    timeouts.push(timeoutMs)
    return handler(args, timeoutMs)
  })
  const service = new DockerService({
    workspaceRoot: dir,
    env: options.env ?? {},
    runner,
    composeCandidates: options.composeCandidates ?? [composeFile],
    ...(options.openExternal ? { openExternal: options.openExternal } : {})
  })
  return { service, calls, timeouts, runner }
}

describe('resolveDockerBinary', () => {
  it('honors the MIA_DOCKER_BIN override and falls back to docker on PATH', () => {
    expect(resolveDockerBinary({ MIA_DOCKER_BIN: ' /custom/docker ' }, 'linux')).toBe('/custom/docker')
    expect(resolveDockerBinary({}, 'win32')).toBe('docker')
  })
})

describe('DockerService overview', () => {
  it('lists containers, parses ports and labels, and detects the EEG demo service', async () => {
    const { service, calls } = makeService((args) => {
      if (args[0] === 'info') return ok('29.10.1\n')
      if (args[0] === 'ps') {
        return ok(
          [
            psLine({
              ID: 'b'.repeat(64),
              Names: 'mia-demo-orthanc-1',
              Image: 'orthancteam/orthanc:26.12.0',
              State: 'exited',
              Status: 'Exited (0) 2 hours ago',
              Ports: '127.0.0.1:4242->4242/tcp, 127.0.0.1:8042->8042/tcp',
              Labels: 'com.docker.compose.project=mia-demo,com.docker.compose.service=orthanc'
            }),
            psLine({
              Ports: '127.0.0.1:8001->8000/tcp, 127.0.0.1:6333-6334->6333-6334/tcp'
            }),
            psLine({
              ID: 'c'.repeat(64),
              Names: 'plain-udp',
              Image: 'example/udp:1',
              State: 'paused',
              Status: 'Up 1 hour (Paused)',
              Ports: '5353/udp, 127.0.0.1:9999->9999/udp',
              Labels: ''
            })
          ].join('\n')
        )
      }
      throw new Error(`unexpected docker args: ${args.join(' ')}`)
    })

    const overview = await service.getOverview()
    expect(overview.available).toBe(true)
    expect(overview.serverVersion).toBe('29.10.1')
    expect(overview.error).toBeNull()
    expect(overview.containers.map((c) => c.name)).toEqual([
      'mia-eeg-demo',
      'plain-udp',
      'mia-demo-orthanc-1'
    ])
    const demo = overview.containers[0]!
    expect(demo.isEegDemo).toBe(true)
    expect(demo.shortId).toBe('aaaaaaaaaaaa')
    expect(demo.ports).toEqual([
      { hostIp: '127.0.0.1', hostPort: 8001, containerPort: 8000, protocol: 'tcp' },
      { hostIp: '127.0.0.1', hostPort: 6333, containerPort: 6333, protocol: 'tcp' },
      { hostIp: '127.0.0.1', hostPort: 6334, containerPort: 6334, protocol: 'tcp' }
    ])
    expect(demo.composeProject).toBe('mia-eeg-demo')
    expect(demo.composeService).toBe('eeg-demo')
    expect(overview.eegDemo).toEqual({
      containerId: 'a'.repeat(64),
      containerName: 'mia-eeg-demo',
      state: 'running',
      url: 'http://127.0.0.1:8001',
      composeAvailable: true,
      composePath: composeFile,
      imagePresent: true
    })
    const udp = overview.containers.find((c) => c.name === 'plain-udp')!
    expect(udp.state).toBe('paused')
    expect(udp.ports).toEqual([
      { hostIp: '', hostPort: null, containerPort: 5353, protocol: 'udp' },
      { hostIp: '127.0.0.1', hostPort: 9999, containerPort: 9999, protocol: 'udp' }
    ])
    // The existing demo container means no extra image probe is needed.
    expect(calls.some((args) => args[0] === 'image')).toBe(false)
  })

  it('reports structured errors when the daemon or CLI is unavailable', async () => {
    const offline = makeService(() => bad('Cannot connect to the Docker daemon at unix:///var/run/docker.sock'))
    const overview = await offline.service.getOverview()
    expect(overview.available).toBe(false)
    expect(overview.serverVersion).toBeNull()
    expect(overview.error?.code).toBe('DOCKER_UNAVAILABLE')
    expect(overview.error?.message).toContain('Cannot connect to the Docker daemon')
    expect(overview.containers).toEqual([])
    expect(overview.eegDemo.state).toBe('not_created')
    expect(overview.eegDemo.composeAvailable).toBe(true)

    const missing = makeService(() => {
      throw new DockerServiceError('DOCKER_NOT_FOUND', '找不到 docker CLI')
    })
    const missingOverview = await missing.service.getOverview()
    expect(missingOverview.available).toBe(false)
    expect(missingOverview.error).toEqual({
      code: 'DOCKER_NOT_FOUND',
      message: '找不到 docker CLI'
    })
  })

  it('checks image presence when no demo container exists and uses the configured demo port', async () => {
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === 'info') return ok('29.10.1\n')
        if (args[0] === 'ps') return ok('')
        if (args[0] === 'image') return bad('No such image')
        throw new Error(`unexpected docker args: ${args.join(' ')}`)
      },
      { env: { MIA_EEG_DEMO_PORT: '8123' }, composeCandidates: [join(dir, 'missing.yml')] }
    )
    const overview = await service.getOverview()
    expect(overview.available).toBe(true)
    expect(overview.containers).toEqual([])
    expect(overview.eegDemo).toEqual({
      containerId: null,
      containerName: null,
      state: 'not_created',
      url: 'http://127.0.0.1:8123',
      composeAvailable: false,
      composePath: null,
      imagePresent: false
    })
    expect(calls.at(-1)).toEqual(['image', 'inspect', EEG_DEMO_IMAGE])
  })
})

describe('DockerService inspect and logs', () => {
  it('normalizes inspect output and redacts sensitive environment values', async () => {
    const { service, calls } = makeService((args) => {
      if (args[0] === 'inspect') {
        return ok(
          JSON.stringify([
            {
              Id: 'a'.repeat(64),
              Name: '/mia-eeg-demo',
              Image: 'sha256:' + 'd'.repeat(64),
              Created: '2026-12-23T12:55:54.331313386Z',
              Config: {
                Image: 'mia-eeg-demo:local',
                Cmd: ['python', '-m', 'uvicorn', 'eeg_demo.server:app'],
                Entrypoint: ['/bin/sh', '-c'],
                Env: [
                  'MIA_EEG_DEMO_DATA_ROOT=/data',
                  'MIA_EEG_DEMO_MAX_UPLOAD_MB=50',
                  'API_TOKEN=super-secret',
                  'DB_PASSWORD=hunter2',
                  'EMPTY_KEY'
                ],
                Labels: {
                  'com.docker.compose.project': 'mia-eeg-demo',
                  'com.docker.compose.service': 'eeg-demo',
                  'com.mia.service': 'eeg-demo'
                },
                WorkingDir: '/app',
                User: 'mia'
              },
              State: {
                Status: 'running',
                Running: true,
                Paused: false,
                Restarting: false,
                ExitCode: 0,
                StartedAt: '2026-12-23T13:00:00.123456789Z',
                FinishedAt: '0001-01-01T00:00:00Z',
                Health: { Status: 'healthy' }
              },
              HostConfig: {
                RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 3 },
                NetworkMode: 'mia-eeg-demo_default'
              },
              NetworkSettings: {
                Ports: {
                  '8000/tcp': [{ HostIp: '127.0.0.1', HostPort: '8000' }],
                  '9000/tcp': null
                },
                Networks: {
                  'mia-eeg-demo_default': { IPAddress: '172.18.0.2' }
                }
              },
              Mounts: [
                {
                  Type: 'volume',
                  Source: 'mia-eeg-demo_eeg-demo-data',
                  Destination: '/data',
                  Mode: 'z',
                  RW: true
                }
              ]
            }
          ])
        )
      }
      throw new Error(`unexpected docker args: ${args.join(' ')}`)
    })

    const detail = await service.inspectContainer('mia-eeg-demo')
    expect(calls.at(-1)).toEqual(['inspect', 'mia-eeg-demo'])
    expect(detail.name).toBe('mia-eeg-demo')
    expect(detail.image).toBe('mia-eeg-demo:local')
    expect(detail.imageId).toBe('sha256:' + 'd'.repeat(64))
    expect(detail.command).toBe('python -m uvicorn eeg_demo.server:app')
    expect(detail.entrypoint).toBe('/bin/sh -c')
    expect(detail.createdAt).toBe('2026-12-23T12:55:54.331313386Z')
    expect(detail.startedAt).toBe('2026-12-23T13:00:00.123456789Z')
    expect(detail.finishedAt).toBeNull()
    expect(detail.state).toBe('running')
    expect(detail.health).toBe('healthy')
    expect(detail.restartPolicy).toBe('on-failure:3')
    expect(detail.networkMode).toBe('mia-eeg-demo_default')
    expect(detail.networks).toEqual(['mia-eeg-demo_default'])
    expect(detail.ipAddresses).toEqual(['172.18.0.2'])
    expect(detail.ports).toEqual([
      { hostIp: '127.0.0.1', hostPort: 8000, containerPort: 8000, protocol: 'tcp' },
      { hostIp: '', hostPort: null, containerPort: 9000, protocol: 'tcp' }
    ])
    expect(detail.mounts).toEqual([
      {
        type: 'volume',
        source: 'mia-eeg-demo_eeg-demo-data',
        destination: '/data',
        mode: 'z',
        rw: true
      }
    ])
    expect(detail.composeProject).toBe('mia-eeg-demo')
    expect(detail.composeService).toBe('eeg-demo')
    expect(detail.isEegDemo).toBe(true)
    expect(detail.workingDir).toBe('/app')
    expect(detail.user).toBe('mia')
    expect(detail.env).toEqual([
      { key: 'MIA_EEG_DEMO_DATA_ROOT', value: '/data', redacted: false },
      { key: 'MIA_EEG_DEMO_MAX_UPLOAD_MB', value: '50', redacted: false },
      { key: 'API_TOKEN', value: '••••••••', redacted: true },
      { key: 'DB_PASSWORD', value: '••••••••', redacted: true },
      { key: 'EMPTY_KEY', value: '••••••••', redacted: true }
    ])
  })

  it('surfaces inspect failures as structured Docker errors', async () => {
    const { service } = makeService(() => bad('Error response from daemon: No such object: missing'))
    await expect(service.inspectContainer('missing')).rejects.toMatchObject({
      code: 'DOCKER_COMMAND_FAILED',
      message: 'Error response from daemon: No such object: missing'
    })
  })

  it('returns bounded logs and propagates docker log errors', async () => {
    const longText = `${'prefix\n'}${'x'.repeat(200_100)}`
    const state = { long: false }
    const { service, calls } = makeService((args) => {
      if (args[0] === 'logs') return ok(state.long ? longText : 'line 1\nline 2\n', 'err line\n')
      throw new Error(`unexpected docker args: ${args.join(' ')}`)
    })
    const logs = await service.getLogs({ containerId: 'mia-eeg-demo', tail: 250 })
    expect(calls.at(-1)).toEqual(['logs', '--tail', '250', 'mia-eeg-demo'])
    expect(logs).toMatchObject({
      containerId: 'mia-eeg-demo',
      tail: 250,
      truncated: false
    })
    expect(logs.text).toContain('line 1')
    expect(logs.text).toContain('err line')

    state.long = true
    const truncated = await service.getLogs({ containerId: 'mia-eeg-demo', tail: 500 })
    expect(truncated.truncated).toBe(true)
    expect(truncated.text.length).toBe(200_000)

    const failing = makeService(() => bad('configured logging driver does not support reading'))
    await expect(
      failing.service.getLogs({ containerId: 'mia-eeg-demo', tail: 200 })
    ).rejects.toMatchObject({
      code: 'DOCKER_COMMAND_FAILED',
      message: 'configured logging driver does not support reading'
    })
  })
})

describe('DockerService actions and EEG demo lifecycle', () => {
  it('starts, stops and restarts containers by validated id and refreshes the overview', async () => {
    const { service, calls } = makeService((args) => {
      if (args[0] === 'info') return ok('29.10.1\n')
      if (args[0] === 'ps') return ok(psLine({ State: 'exited', Status: 'Exited (0) 1 minute ago' }))
      if (args[0] === 'start' || args[0] === 'stop' || args[0] === 'restart') {
        expect(args[1]).toBe('a'.repeat(64))
        return ok(args[1])
      }
      throw new Error(`unexpected docker args: ${args.join(' ')}`)
    })
    const started = await service.performAction({ containerId: 'a'.repeat(64), action: 'start' })
    expect(started.available).toBe(true)
    expect(calls.some((args) => args[0] === 'start')).toBe(true)
    await service.performAction({ containerId: 'a'.repeat(64), action: 'stop' })
    await service.performAction({ containerId: 'a'.repeat(64), action: 'restart' })
    expect(calls.filter((args) => ['start', 'stop', 'restart'].includes(args[0] ?? '')).map((a) => a[0])).toEqual([
      'start',
      'stop',
      'restart'
    ])
  })

  it('starts a stopped non-compose EEG demo container directly', async () => {
    const containerId = 'a'.repeat(64)
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === 'info') return ok('29.10.1\n')
        if (args[0] === 'ps') {
          return ok(
            psLine({
              State: 'exited',
              Status: 'Exited (0) 5 minutes ago',
              Labels: 'com.mia.service=eeg-demo'
            })
          )
        }
        if (args[0] === 'start') return ok(containerId)
        throw new Error(`unexpected docker args: ${args.join(' ')}`)
      },
      { composeCandidates: [join(dir, 'missing.yml')] }
    )
    const overview = await service.startEegDemo()
    expect(calls.some((args) => args[0] === 'start' && args[1] === containerId)).toBe(true)
    expect(overview.eegDemo.state).toBe('stopped')
  })

  it('rebuilds and starts a stopped compose-managed EEG demo container via compose up --build', async () => {
    const containerId = 'a'.repeat(64)
    let demoState: 'stopped' | 'running' = 'stopped'
    const { service, calls } = makeService((args) => {
      if (args[0] === 'info') return ok('29.10.1\n')
      if (args[0] === 'ps') {
        return ok(
          psLine({
            ID: containerId,
            State: demoState,
            Status: demoState === 'running' ? 'Up 1 second' : 'Exited (0) 5 minutes ago'
          })
        )
      }
      if (args[0] === 'compose') {
        demoState = 'running'
        return ok('')
      }
      throw new Error(`unexpected docker args: ${args.join(' ')}`)
    })
    const overview = await service.startEegDemo()
    const composeCall = calls.find((args) => args[0] === 'compose')
    expect(composeCall).toEqual([
      'compose',
      '-f',
      composeFile,
      '-p',
      EEG_DEMO_COMPOSE_PROJECT,
      'up',
      '-d',
      '--build'
    ])
    expect(overview.eegDemo.state).toBe('running')
  })

  it('always passes --build when starting via compose so source changes are picked up', async () => {
    const { service, calls } = makeService((args) => {
      if (args[0] === 'info') return ok('29.10.1\n')
      if (args[0] === 'ps') return ok('')
      if (args[0] === 'image') return ok('[]')
      if (args[0] === 'compose') return ok('')
      throw new Error(`unexpected docker args: ${args.join(' ')}`)
    })
    await service.startEegDemo()
    const composeCall = calls.find((args) => args[0] === 'compose')
    expect(composeCall).toEqual([
      'compose',
      '-f',
      composeFile,
      '-p',
      EEG_DEMO_COMPOSE_PROJECT,
      'up',
      '-d',
      '--build'
    ])
  })

  it('rebuilds and force-recreates the EEG demo container', async () => {
    const { service, calls } = makeService((args) => {
      if (args[0] === 'info') return ok('29.10.1\n')
      if (args[0] === 'ps') return ok(psLine())
      if (args[0] === 'compose') return ok('')
      throw new Error(`unexpected docker args: ${args.join(' ')}`)
    })
    const overview = await service.rebuildEegDemo()
    expect(overview.available).toBe(true)
    expect(calls.find((args) => args[0] === 'compose')).toEqual([
      'compose',
      '-f',
      composeFile,
      '-p',
      EEG_DEMO_COMPOSE_PROJECT,
      'up',
      '-d',
      '--build',
      '--force-recreate'
    ])
  })

  it('builds the compose image on first start, then stops the container', async () => {
    const containerId = 'a'.repeat(64)
    let demoState: 'absent' | 'running' | 'stopped' = 'absent'
    const { service, calls } = makeService((args) => {
      if (args[0] === 'info') return ok('29.10.1\n')
      if (args[0] === 'ps') {
        if (demoState === 'absent') return ok('')
        return ok(
          demoState === 'running'
            ? psLine({ ID: containerId, State: 'running', Status: 'Up 1 second' })
            : psLine({ ID: containerId, State: 'exited', Status: 'Exited (0) Just now' })
        )
      }
      if (args[0] === 'image') return bad('No such image')
      if (args[0] === 'compose') {
        demoState = 'running'
        return ok('')
      }
      if (args[0] === 'stop') {
        demoState = 'stopped'
        return ok(containerId)
      }
      throw new Error(`unexpected docker args: ${args.join(' ')}`)
    })
    const started = await service.startEegDemo()
    const composeCall = calls.find((args) => args[0] === 'compose')
    expect(composeCall).toEqual([
      'compose',
      '-f',
      composeFile,
      '-p',
      EEG_DEMO_COMPOSE_PROJECT,
      'up',
      '-d',
      '--build'
    ])
    expect(started.eegDemo.state).toBe('running')

    const stopped = await service.stopEegDemo()
    expect(calls.at(-1)).toBeDefined()
    expect(calls.some((args) => args[0] === 'stop' && args[1] === containerId)).toBe(true)
    expect(stopped.eegDemo.state).toBe('stopped')
  })

  it('falls back to docker run with the existing image when compose is unavailable', async () => {
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === 'info') return ok('29.10.1\n')
        if (args[0] === 'ps') return ok('')
        if (args[0] === 'image') return ok('[]')
        if (args[0] === 'run') return ok('a'.repeat(64))
        throw new Error(`unexpected docker args: ${args.join(' ')}`)
      },
      { env: { MIA_EEG_DEMO_PORT: '8123' }, composeCandidates: [join(dir, 'missing.yml')] }
    )
    await service.startEegDemo()
    const runCall = calls.find((args) => args[0] === 'run')
    expect(runCall).toEqual([
      'run',
      '-d',
      '--name',
      EEG_DEMO_CONTAINER_NAME,
      '--restart',
      'unless-stopped',
      '-p',
      '127.0.0.1:8123:8000',
      '-e',
      'MIA_EEG_DEMO_DATA_ROOT=/data',
      '-e',
      'MIA_EEG_DEMO_MAX_UPLOAD_MB=50',
      '-v',
      'mia-eeg-demo-data:/data',
      EEG_DEMO_IMAGE
    ])
  })

  it('returns an actionable error when neither compose nor the image is available', async () => {
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === 'info') return ok('29.10.1\n')
        if (args[0] === 'ps') return ok('')
        if (args[0] === 'image') return bad('No such image')
        throw new Error(`unexpected docker args: ${args.join(' ')}`)
      },
      { composeCandidates: [join(dir, 'missing.yml')] }
    )
    await expect(service.startEegDemo()).rejects.toMatchObject({
      code: 'EEG_DEMO_UNAVAILABLE',
      message: expect.stringContaining('eeg_demo/docker-compose.yml')
    })
    expect(calls.some((args) => args[0] === 'run')).toBe(false)
  })

  it('opens loopback service URLs through the injected external opener', async () => {
    const openExternal = vi.fn(async () => {})
    const { service } = makeService(() => ok(''), { openExternal })
    await expect(service.openUrl('http://127.0.0.1:8000')).resolves.toBeNull()
    expect(openExternal).toHaveBeenCalledWith('http://127.0.0.1:8000')

    const failing = makeService(() => ok(''), {
      openExternal: async () => {
        throw new Error('open failed')
      }
    })
    await expect(failing.service.openUrl('http://127.0.0.1:8000')).rejects.toMatchObject({
      code: 'OPEN_FAILED',
      message: 'open failed'
    })
  })
})

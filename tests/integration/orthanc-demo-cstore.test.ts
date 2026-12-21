import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sendCStore } from '../helpers/mock-scp'

const ROOT = resolve(__dirname, '../..')
const FIXTURES = resolve(__dirname, '../fixtures/dicom')
const CT1 = join(FIXTURES, 'ct_gray_1.dcm')
const PASSWORD = 'orthanc-cstore-it-password'
const BASIC = `Basic ${Buffer.from(`orthanc:${PASSWORD}`).toString('base64')}`
const OPT_IN = process.env.MIA_TEST_ORTHANC_CSTORE === '1'

function dockerAvailable(): boolean {
  const result = spawnSync('docker', ['info'], { stdio: 'ignore' })
  return result.status === 0
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close((err) => (err ? reject(err) : resolvePort(port)))
    })
  })
}

const hasDocker = dockerAvailable()

describe.skipIf(!OPT_IN || !hasDocker)('Opt-in Demo Orthanc C-STORE protocol demo', () => {
  const project = `mia-demo-cstore-it-${process.pid}`
  let httpPort = 0
  let dicomPort = 0
  let composeEnv: NodeJS.ProcessEnv = process.env

  function compose(args: string[]): void {
    execFileSync(
      'docker',
      [
        'compose',
        '-p',
        project,
        '-f',
        join(ROOT, 'docker-compose.demo.yml'),
        '-f',
        join(ROOT, 'docker-compose.demo-cstore.yml'),
        ...args
      ],
      {
        cwd: ROOT,
        env: composeEnv,
        stdio: 'pipe'
      }
    )
  }

  beforeAll(async () => {
    httpPort = await freePort()
    dicomPort = await freePort()
    composeEnv = {
      ...process.env,
      MIA_BACKEND_API_TOKEN: 'cstore-it-backend-token',
      ORTHANC_PASSWORD: PASSWORD,
      ORTHANC_HTTP_PORT: String(httpPort),
      ORTHANC_DICOM_PORT: String(dicomPort)
    }
    compose(['up', '-d', 'orthanc'])
    const deadline = Date.now() + 45000
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${httpPort}/system`)
        if (res.status === 401) break
      } catch {
        /* not ready */
      }
      await new Promise((r) => setTimeout(r, 500))
    }
  }, 90000)

  afterAll(() => {
    try {
      compose(['down', '-v', '--remove-orphans'])
    } catch {
      /* best-effort cleanup */
    }
  }, 60000)

  it('accepts C-STORE only with the explicit override and exposes the stored instance', async () => {
    const initial = (await (
      await fetch(`http://127.0.0.1:${httpPort}/statistics`, { headers: { Authorization: BASIC } })
    ).json()) as { CountInstances: number }
    expect(initial.CountInstances).toBe(0)

    const stored = await sendCStore(dicomPort, CT1, { calledAeTitle: 'MIA_DEMO', timeoutMs: 8000 })
    expect(stored.status).toBe(0)
    await new Promise((r) => setTimeout(r, 300))

    const stats = (await (
      await fetch(`http://127.0.0.1:${httpPort}/statistics`, { headers: { Authorization: BASIC } })
    ).json()) as { CountInstances: number }
    expect(stats.CountInstances).toBe(1)

    const studiesResponse = await fetch(`http://127.0.0.1:${httpPort}/studies`, {
      headers: { Authorization: BASIC }
    })
    expect(studiesResponse.status).toBe(200)
    const studies = (await studiesResponse.json()) as string[]
    expect(studies).toHaveLength(1)

    const instancesResponse = await fetch(`http://127.0.0.1:${httpPort}/instances`, {
      headers: { Authorization: BASIC }
    })
    expect(instancesResponse.status).toBe(200)
    const instances = (await instancesResponse.json()) as string[]
    expect(instances).toHaveLength(1)
  }, 60000)
})

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { dimseEcho, dimseFindStudies, dimseGet, type DimseTarget } from '../../src/main/pacs/dimse'
import { PacsProfileStore, type SecretCipher } from '../../src/main/pacs/profiles'
import { PacsService } from '../../src/main/pacs/service'
import { DicomService } from '../../src/main/dicom/service'
import { sendCStore } from '../helpers/mock-scp'

const ROOT = resolve(__dirname, '../..')
const FIXTURES = resolve(__dirname, '../fixtures/dicom')
const CT1 = join(FIXTURES, 'ct_gray_1.dcm')
const STUDY_UID = '1.2.826.0.1.3680043.8.498.100'
const PASSWORD = 'orthanc-it-password'
const BASIC = `Basic ${Buffer.from(`orthanc:${PASSWORD}`).toString('base64')}`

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

describe.skipIf(!hasDocker)('Demo Orthanc integration', () => {
  const project = `mia-demo-it-${process.pid}`
  let httpPort = 0
  let dicomPort = 0
  let composeEnv: NodeJS.ProcessEnv = process.env
  let cacheDir = ''

  function compose(args: string[]): void {
    execFileSync('docker', ['compose', '-p', project, '-f', join(ROOT, 'docker-compose.demo.yml'), ...args], {
      cwd: ROOT,
      env: composeEnv,
      stdio: 'pipe'
    })
  }

  beforeAll(async () => {
    httpPort = await freePort()
    dicomPort = await freePort()
    composeEnv = {
      ...process.env,
      MIA_BACKEND_API_TOKEN: 'it-backend-token',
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
    cacheDir = mkdtempSync(join(tmpdir(), 'mia-orthanc-it-'))
  }, 90000)

  afterAll(() => {
    if (cacheDir) rmSync(cacheDir, { recursive: true, force: true })
    try {
      compose(['down', '-v', '--remove-orphans'])
    } catch {
      /* best-effort cleanup */
    }
  }, 60000)

  it('rejects anonymous HTTP/DICOMweb requests with 401 and binds only 127.0.0.1', async () => {
    const anonymous = await fetch(`http://127.0.0.1:${httpPort}/system`)
    expect(anonymous.status).toBe(401)
    const wrong = await fetch(`http://127.0.0.1:${httpPort}/system`, {
      headers: { Authorization: 'Basic d3Jvbmc6d3Jvbmc=' }
    })
    expect(wrong.status).toBe(401)
    const anonymousWeb = await fetch(`http://127.0.0.1:${httpPort}/dicom-web/studies`, {
      headers: { Accept: 'application/dicom+json' }
    })
    expect(anonymousWeb.status).toBe(401)
    const authed = await fetch(`http://127.0.0.1:${httpPort}/system`, {
      headers: { Authorization: BASIC }
    })
    expect(authed.status).toBe(200)

    const composeText = readFileSync(join(ROOT, 'docker-compose.demo.yml'), 'utf8')
    expect(composeText).not.toContain('0.0.0.0')
    const portLines = composeText.split(/\r?\n/).filter((line) => /^\s+-\s+"[^"]+:\d+"/.test(line) && !line.includes(':ro'))
    expect(portLines.length).toBeGreaterThanOrEqual(3)
    for (const line of portLines) {
      expect(line).toMatch(/^\s+-\s+"127\.0\.0\.1:/)
    }
    expect(composeText).toContain('ORTHANC__DICOM_WEB__ENABLE_STOW: "false"')
    expect(composeText).toContain('ORTHANC__DICOM_ALWAYS_ALLOW_STORE: "false"')
    expect(composeText).not.toContain('ORTHANC__DICOM_ALWAYS_ALLOW_STORE: "true"')
  })

  it('disables STOW-RS while keeping authenticated local REST import available', async () => {
    const stow = await fetch(`http://127.0.0.1:${httpPort}/dicom-web/studies`, {
      method: 'POST',
      headers: { Authorization: BASIC, 'Content-Type': 'application/dicom' },
      body: readFileSync(CT1)
    })
    expect(stow.ok).toBe(false)
    expect([404, 405, 415]).toContain(stow.status)

    const direct = await fetch(`http://127.0.0.1:${httpPort}/instances`, {
      method: 'POST',
      headers: { Authorization: BASIC, 'Content-Type': 'application/dicom' },
      body: readFileSync(CT1)
    })
    expect(direct.status).toBe(200)
    const stats = (await (
      await fetch(`http://127.0.0.1:${httpPort}/statistics`, { headers: { Authorization: BASIC } })
    ).json()) as { CountInstances: number }
    expect(stats.CountInstances).toBeGreaterThanOrEqual(1)
  })

  it('rejects default C-STORE without writing while C-ECHO, C-FIND, C-GET and DICOMweb succeed', async () => {
    const target: DimseTarget = {
      host: '127.0.0.1',
      port: dicomPort,
      callingAeTitle: 'MIA-SCU',
      calledAeTitle: 'MIA_DEMO',
      timeoutMs: 8000
    }
    const echo = await dimseEcho(target)
    expect(echo.latencyMs).toBeGreaterThanOrEqual(0)

    const statsBefore = (await (
      await fetch(`http://127.0.0.1:${httpPort}/statistics`, { headers: { Authorization: BASIC } })
    ).json()) as { CountInstances: number }
    let rejectionMessage = ''
    try {
      const stored = await sendCStore(dicomPort, CT1, { calledAeTitle: 'MIA_DEMO', timeoutMs: 8000 })
      rejectionMessage = `non-success C-STORE status ${stored.status}`
      expect(stored.status).not.toBe(0)
    } catch (error) {
      // Orthanc 26.12.0 accepts the association, then sends A-ABORT when
      // inbound C-STORE is not allowed by configuration.
      rejectionMessage = error instanceof Error ? error.message : String(error)
    }
    expect(rejectionMessage).toMatch(/C-STORE association aborted|non-success C-STORE status/i)
    await new Promise((r) => setTimeout(r, 300))
    const statsAfter = (await (
      await fetch(`http://127.0.0.1:${httpPort}/statistics`, { headers: { Authorization: BASIC } })
    ).json()) as { CountInstances: number }
    expect(statsAfter.CountInstances).toBe(statsBefore.CountInstances)

    const studies = await dimseFindStudies(target, { patientId: 'P001' })
    expect(studies.some((s) => s.studyInstanceUid === STUDY_UID)).toBe(true)

    const cgetDir = join(cacheDir, 'cget')
    const getResult = await dimseGet(target, {
      level: 'study',
      studyInstanceUid: STUDY_UID,
      cacheDir: cgetDir,
      timeoutMs: 15000
    })
    expect(getResult.failures).toBe(0)
    expect(getResult.completed).toBeGreaterThanOrEqual(1)
    for (const file of getResult.savedPaths) {
      expect(existsSync(file)).toBe(true)
    }

    const dir = mkdtempSync(join(tmpdir(), 'mia-orthanc-dicomweb-'))
    const cipher: SecretCipher = {
      isAvailable: () => true,
      encrypt: (plain) => Buffer.from(plain, 'utf8'),
      decrypt: (buf) => buf.toString('utf8')
    }
    const store = new PacsProfileStore(join(dir, 'mia-pacs.json'), cipher)
    store.load()
    const service = new PacsService({
      store,
      getTimeoutMs: () => 8000,
      dicomService: new DicomService(),
      cacheDir: join(dir, 'cache'),
      emitProgress: () => {}
    })
    const saved = store.saveProfile({
      name: 'Local Demo Orthanc',
      protocol: 'dicomweb',
      baseUrl: `http://127.0.0.1:${httpPort}/dicom-web/`,
      authType: 'basic',
      username: 'orthanc',
      secret: PASSWORD,
      verifyTls: true
    })
    if (!saved.ok) throw new Error('failed to save profile')
    const status = await service.testConnection(saved.profile.id)
    expect(status.state).toBe('success')
    const queried = await service.queryStudies(saved.profile.id, { patientId: 'P001' })
    expect(queried.some((s) => s.studyInstanceUid === STUDY_UID)).toBe(true)
    const series = await service.querySeries(saved.profile.id, STUDY_UID)
    expect(series.length).toBeGreaterThanOrEqual(1)
    const instances = await service.queryInstances(saved.profile.id, STUDY_UID, series[0]?.seriesInstanceUid ?? '')
    expect(instances.length).toBeGreaterThanOrEqual(1)
    const effectiveSeriesUid = series[0]?.seriesInstanceUid ?? ''
    const effectiveSopUid = instances[0]?.sopInstanceUid ?? ''
    const meta = await service.retrieveDicomwebInstance(saved.profile.id, {
      studyInstanceUid: STUDY_UID,
      seriesInstanceUid: effectiveSeriesUid,
      sopInstanceUid: effectiveSopUid
    })
    expect(meta.sopInstanceUid).toBeTruthy()
    expect(existsSync(meta.sourcePath ?? '')).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  }, 60000)
})

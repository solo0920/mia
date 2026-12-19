import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateManualReason } from '../../src/shared/types'
import { UpdateError } from '../../src/main/update/errors'
import { ManualFeedEngine } from '../../src/main/update/manual-engine'

interface Route {
  status?: number
  body: Buffer | string
  contentType?: string
  location?: string
  chunked?: boolean
}

let server: Server
let baseUrl = ''
let routes = new Map<string, Route>()
let requests = new Map<string, number>()

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/'
    requests.set(path, (requests.get(path) ?? 0) + 1)
    const route = routes.get(path)
    if (!route) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    res.statusCode = route.status ?? 200
    if (route.location) res.setHeader('Location', route.location)
    if (route.contentType) res.setHeader('Content-Type', route.contentType)
    const body = Buffer.isBuffer(route.body) ? route.body : Buffer.from(route.body, 'utf8')
    if (route.chunked) {
      res.setHeader('Content-Length', String(body.length))
      const parts = 4
      const size = Math.ceil(body.length / parts)
      let index = 0
      const send = (): void => {
        if (index >= parts) {
          res.end()
          return
        }
        res.write(body.subarray(index * size, (index + 1) * size))
        index += 1
        setTimeout(send, 3)
      }
      setTimeout(send, 3)
      return
    }
    res.setHeader('Content-Length', String(body.length))
    res.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (address && typeof address === 'object') baseUrl = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mia-manual-update-'))
  routes = new Map()
  requests = new Map()
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function sha512Base64(data: Buffer): string {
  return createHash('sha512').update(data).digest('base64')
}

function yaml(version: string, files: Array<{ url: string; sha512?: string; size?: number }>, extra: Record<string, string> = {}): string {
  const lines = [`version: ${version}`, `releaseDate: ${extra.releaseDate ?? '2026-02-01T00:00:00.000Z'}`]
  if (extra.releaseNotes) lines.push(`releaseNotes: ${extra.releaseNotes}`)
  if (extra.path) lines.push(`path: ${extra.path}`)
  lines.push('files:')
  for (const file of files) {
    lines.push(`  - url: ${file.url}`)
    if (file.sha512) lines.push(`    sha512: ${file.sha512}`)
    if (file.size !== undefined) lines.push(`    size: ${file.size}`)
  }
  return `${lines.join('\n')}\n`
}

function setRoute(path: string, route: Route): void {
  routes.set(path, route)
}

function makeEngine(
  platform: NodeJS.Platform,
  arch = 'x64',
  manualReason: UpdateManualReason = 'not-packaged'
): ManualFeedEngine & { relaunch: ReturnType<typeof vi.fn> } {
  const relaunch = vi.fn()
  const engine = new ManualFeedEngine({
    platform,
    arch,
    manualReason,
    userDataPath: dir,
    relaunch,
    requestTimeoutMs: 3000,
    downloadTimeoutMs: 5000
  }) as ManualFeedEngine & { relaunch: ReturnType<typeof vi.fn> }
  engine.relaunch = relaunch
  return engine
}

describe('ManualFeedEngine metadata checks', () => {
  it('selects the platform metadata file and reports available / up-to-date versions', async () => {
    const linuxYml = yaml('0.2.0', [{ url: 'MIA-Workstation-0.2.0-x86_64.AppImage', size: 1234 }], {
      releaseNotes: '修正項目'
    })
    setRoute('/latest-linux.yml', { body: linuxYml, contentType: 'text/yaml' })
    setRoute('/latest-mac.yml', {
      body: yaml('0.3.0', [{ url: 'MIA-Workstation-0.3.0-arm64-mac.zip' }]),
      contentType: 'text/yaml'
    })
    setRoute('/latest.yml', {
      body: yaml('0.4.0', [{ url: 'MIA-Workstation-0.4.0-win-x64.exe' }]),
      contentType: 'text/yaml'
    })

    const linux = makeEngine('linux', 'x64')
    const available = await linux.check('0.1.0', baseUrl)
    expect(available.status).toBe('available')
    if (available.status === 'available') {
      expect(available.info.version).toBe('0.2.0')
      expect(available.info.releaseNotes).toBe('修正項目')
      expect(available.info.releaseDate).toContain('2026-02-01')
      expect(available.info.assetName).toBe('MIA-Workstation-0.2.0-x86_64.AppImage')
      expect(available.info.assetUrl).toBe(`${baseUrl}/MIA-Workstation-0.2.0-x86_64.AppImage`)
      expect(available.info.size).toBe(1234)
    }
    expect(requests.get('/latest-linux.yml')).toBe(1)

    expect(await linux.check('0.2.0', baseUrl)).toEqual({ status: 'up-to-date' })
    expect(await linux.check('0.3.0', baseUrl)).toEqual({ status: 'up-to-date' })

    const mac = makeEngine('darwin', 'arm64', 'unsigned-macos')
    const macResult = await mac.check('0.1.0', baseUrl)
    expect(macResult.status).toBe('available')
    if (macResult.status === 'available') {
      expect(macResult.info.version).toBe('0.3.0')
      expect(macResult.info.assetName).toBe('MIA-Workstation-0.3.0-arm64-mac.zip')
    }
    expect(requests.get('/latest-mac.yml')).toBe(1)

    const win = makeEngine('win32', 'x64')
    const winResult = await win.check('0.1.0', baseUrl)
    expect(winResult.status).toBe('available')
    if (winResult.status === 'available') {
      expect(winResult.info.version).toBe('0.4.0')
      expect(winResult.info.assetName).toBe('MIA-Workstation-0.4.0-win-x64.exe')
    }
    expect(requests.get('/latest.yml')).toBe(1)
  })

  it('follows redirects for GitHub-style metadata and asset downloads', async () => {
    const payload = Buffer.from('github-release-asset-'.repeat(100))
    const sha = sha512Base64(payload)
    const feedBase = `${baseUrl}/example-org/mia-workstation/releases/latest/download`
    setRoute('/example-org/mia-workstation/releases/latest/download/latest-mac.yml', {
      status: 302,
      body: '',
      location: '/example-org/mia-workstation/releases/download/v0.2.0/latest-mac.yml'
    })
    setRoute('/example-org/mia-workstation/releases/download/v0.2.0/latest-mac.yml', {
      body: yaml('0.2.0', [
        { url: 'MIA-Workstation-0.2.0-arm64-mac.zip', sha512: sha, size: payload.length }
      ]),
      contentType: 'text/yaml'
    })
    setRoute('/example-org/mia-workstation/releases/latest/download/MIA-Workstation-0.2.0-arm64-mac.zip', {
      status: 302,
      body: '',
      location: '/cdn/release-assets/MIA-Workstation-0.2.0-arm64-mac.zip'
    })
    setRoute('/cdn/release-assets/MIA-Workstation-0.2.0-arm64-mac.zip', { body: payload })

    const engine = makeEngine('darwin', 'arm64', 'unsigned-macos')
    const check = await engine.check('0.1.0', feedBase)
    expect(check.status).toBe('available')
    if (check.status !== 'available') return
    expect(check.info.assetUrl).toBe(`${feedBase}/MIA-Workstation-0.2.0-arm64-mac.zip`)
    const result = await engine.download(check.info)
    expect(readFileSync(result.downloadedPath)).toEqual(payload)
    expect(requests.get('/example-org/mia-workstation/releases/latest/download/latest-mac.yml')).toBe(1)
    expect(requests.get('/example-org/mia-workstation/releases/download/v0.2.0/latest-mac.yml')).toBe(1)
    expect(requests.get('/cdn/release-assets/MIA-Workstation-0.2.0-arm64-mac.zip')).toBe(1)
  })

  it('rejects metadata redirect loops with a readable error', async () => {
    setRoute('/latest-linux.yml', { status: 302, body: '', location: '/latest-linux.yml' })
    const engine = makeEngine('linux')
    const error = await engine.check('0.1.0', baseUrl).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(UpdateError)
    expect((error as UpdateError).code).toBe('TOO_MANY_REDIRECTS')
    expect((error as UpdateError).message).toContain('重新導向次數過多')
    expect(requests.get('/latest-linux.yml')).toBe(6)
  })

  it('chooses the artifact matching the host architecture from multi-file metadata', async () => {
    setRoute('/latest-mac.yml', {
      body: yaml('0.4.0', [
        { url: 'MIA-Workstation-0.4.0-x64-mac.zip' },
        { url: 'MIA-Workstation-0.4.0-arm64-mac.zip' },
        { url: 'MIA-Workstation-0.4.0-universal.zip' }
      ])
    })
    const arm = makeEngine('darwin', 'arm64')
    const armResult = await arm.check('0.1.0', baseUrl)
    expect(armResult.status).toBe('available')
    if (armResult.status === 'available') {
      expect(armResult.info.assetName).toBe('MIA-Workstation-0.4.0-arm64-mac.zip')
      expect(armResult.info.assetUrl).toContain('arm64')
    }
    const x64 = makeEngine('darwin', 'x64')
    const x64Result = await x64.check('0.1.0', baseUrl)
    expect(x64Result.status).toBe('available')
    if (x64Result.status === 'available') {
      expect(x64Result.info.assetName).toBe('MIA-Workstation-0.4.0-x64-mac.zip')
    }
  })

  it('returns readable errors for missing/invalid metadata and missing feed URLs', async () => {
    const engine = makeEngine('linux')
    await expect(engine.check('0.1.0', null)).rejects.toMatchObject({ code: 'FEED_NOT_CONFIGURED' })

    const missing = await engine.check('0.1.0', baseUrl).catch((err: unknown) => err)
    expect(missing).toBeInstanceOf(UpdateError)
    expect((missing as UpdateError).code).toBe('METADATA_NOT_FOUND')
    expect((missing as UpdateError).message).toContain('HTTP 404')

    setRoute('/latest-linux.yml', { body: 'this: [is: invalid' })
    await expect(engine.check('0.1.0', baseUrl)).rejects.toMatchObject({ code: 'INVALID_METADATA' })

    setRoute('/latest-linux.yml', { body: yaml('not-a-version', [{ url: 'MIA.AppImage' }]) })
    const badVersion = await engine.check('0.1.0', baseUrl).catch((err: unknown) => err)
    expect(badVersion).toBeInstanceOf(UpdateError)
    expect((badVersion as UpdateError).code).toBe('INVALID_METADATA')
    expect((badVersion as UpdateError).message).toContain('版本格式無效')

    setRoute('/latest-linux.yml', { body: 'version: 0.2.0\nfiles: []\n' })
    await expect(engine.check('0.1.0', baseUrl)).rejects.toMatchObject({ code: 'INVALID_METADATA' })

    setRoute('/latest-linux.yml', {
      body: yaml('0.2.0', [{ url: 'ftp://updates.example.com/MIA.AppImage' }])
    })
    await expect(engine.check('0.1.0', baseUrl)).rejects.toMatchObject({ code: 'INVALID_METADATA' })

    setRoute('/latest-linux.yml', { status: 500, body: 'oops' })
    const serverError = await engine.check('0.1.0', baseUrl).catch((err: unknown) => err)
    expect(serverError).toBeInstanceOf(UpdateError)
    expect((serverError as UpdateError).code).toBe('METADATA_HTTP_ERROR')
  })
})

describe('ManualFeedEngine download & install', () => {
  it('downloads with throttled progress, verifies sha512, reuses the file and invokes relaunch', async () => {
    const payload = Buffer.alloc(220 * 1024)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) % 251
    const sha = sha512Base64(payload)
    setRoute('/latest-linux.yml', {
      body: yaml('0.2.0', [{ url: 'MIA-Workstation-0.2.0-x86_64.AppImage', sha512: sha, size: payload.length }])
    })
    setRoute('/MIA-Workstation-0.2.0-x86_64.AppImage', { body: payload, chunked: true })
    const engine = makeEngine('linux', 'x64', 'not-appimage')
    const check = await engine.check('0.1.0', baseUrl)
    expect(check.status).toBe('available')
    if (check.status !== 'available') return

    const progress: Array<{ percent: number; transferred: number; total: number }> = []
    const unsubscribe = engine.onProgress((p) => progress.push({ ...p }))
    const result = await engine.download(check.info)
    unsubscribe()

    expect(result.version).toBe('0.2.0')
    expect(result.manualInstall).toBe(true)
    expect(result.manualReason).toBe('not-appimage')
    expect(result.downloadedPath).toBe(join(dir, 'updates', '0.2.0', 'MIA-Workstation-0.2.0-x86_64.AppImage'))
    expect(existsSync(result.downloadedPath)).toBe(true)
    expect(existsSync(`${result.downloadedPath}.part`)).toBe(false)
    expect(Buffer.compare(readFileSync(result.downloadedPath), payload)).toBe(0)

    expect(progress.length).toBeGreaterThanOrEqual(2)
    expect(progress[progress.length - 1]?.percent).toBe(100)
    expect(progress[progress.length - 1]?.transferred).toBe(payload.length)
    for (let i = 0; i < progress.length; i++) {
      expect(progress[i]!.percent).toBeGreaterThanOrEqual(0)
      expect(progress[i]!.percent).toBeLessThanOrEqual(100)
      if (i > 0) expect(progress[i]!.percent).toBeGreaterThanOrEqual(progress[i - 1]!.percent)
    }

    // Second download reuses the already verified file without fetching again.
    const requestsBefore = requests.get('/MIA-Workstation-0.2.0-x86_64.AppImage') ?? 0
    const again = await engine.download(check.info)
    expect(again.downloadedPath).toBe(result.downloadedPath)
    expect(requests.get('/MIA-Workstation-0.2.0-x86_64.AppImage')).toBe(requestsBefore)

    engine.install(true)
    expect(engine.relaunch).toHaveBeenCalledTimes(1)
  })

  it('follows redirects for asset downloads', async () => {
    const payload = Buffer.from('appimage-binary-content-'.repeat(200))
    const sha = sha512Base64(payload)
    setRoute('/latest-linux.yml', {
      body: yaml('0.2.1', [{ url: 'redirect-asset', sha512: sha, size: payload.length }])
    })
    setRoute('/redirect-asset', { status: 302, body: '', location: '/final-asset.AppImage' })
    setRoute('/final-asset.AppImage', { body: payload })
    const engine = makeEngine('linux', 'x64')
    const check = await engine.check('0.1.0', baseUrl)
    expect(check.status).toBe('available')
    if (check.status !== 'available') return
    const result = await engine.download(check.info)
    expect(readFileSync(result.downloadedPath).toString()).toBe(payload.toString())
    expect(requests.get('/redirect-asset')).toBe(1)
    expect(requests.get('/final-asset.AppImage')).toBe(1)
  })

  it('rejects checksum mismatches and cleans up partial files', async () => {
    const payload = Buffer.from('tampered-update-content')
    const wrongSha = sha512Base64(Buffer.from('different-content'))
    setRoute('/latest-mac.yml', {
      body: yaml('0.2.0', [{ url: 'MIA-0.2.0-arm64-mac.zip', sha512: wrongSha, size: payload.length }])
    })
    setRoute('/MIA-0.2.0-arm64-mac.zip', { body: payload })
    const engine = makeEngine('darwin', 'arm64', 'unsigned-macos')
    const check = await engine.check('0.1.0', baseUrl)
    expect(check.status).toBe('available')
    if (check.status !== 'available') return
    const error = await engine.download(check.info).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(UpdateError)
    expect((error as UpdateError).code).toBe('CHECKSUM_MISMATCH')
    expect((error as UpdateError).message).toContain('sha512')
    const finalPath = join(dir, 'updates', '0.2.0', 'MIA-0.2.0-arm64-mac.zip')
    expect(existsSync(finalPath)).toBe(false)
    expect(existsSync(`${finalPath}.part`)).toBe(false)
  })

  it('reports HTTP download failures without leaving files behind', async () => {
    setRoute('/latest.yml', {
      body: yaml('0.2.0', [{ url: 'missing-installer.exe', sha512: sha512Base64(Buffer.from('x')), size: 10 }])
    })
    const engine = makeEngine('win32', 'x64')
    const check = await engine.check('0.1.0', baseUrl)
    expect(check.status).toBe('available')
    if (check.status !== 'available') return
    const error = await engine.download(check.info).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(UpdateError)
    expect((error as UpdateError).code).toBe('DOWNLOAD_HTTP_ERROR')
    expect((error as UpdateError).message).toContain('HTTP 404')
    expect(existsSync(join(dir, 'updates', '0.2.0', 'missing-installer.exe'))).toBe(false)
    expect(existsSync(join(dir, 'updates', '0.2.0', 'missing-installer.exe.part'))).toBe(false)
  })
})

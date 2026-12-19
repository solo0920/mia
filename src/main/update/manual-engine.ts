import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync, type WriteStream } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { UpdateManualReason } from '../../shared/types'
import { isRecord } from '../../shared/validation'
import { httpRequest } from '../pacs/http'
import {
  normalizeReleaseDate,
  normalizeReleaseNotes,
  type UpdateCheckInfo,
  type UpdateCheckResult,
  type UpdateDownloadedResult,
  type UpdateEngine,
  type UpdateProgressInfo
} from './engine'
import { UpdateError } from './errors'
import { compareVersions } from './semver'

const METADATA_FILES: Record<string, string> = {
  darwin: 'latest-mac.yml',
  win32: 'latest.yml',
  linux: 'latest-linux.yml'
}

const MAX_METADATA_BYTES = 1024 * 1024
const MAX_METADATA_REDIRECTS = 5

async function fetchMetadataWithRedirects(
  url: string,
  timeoutMs: number
): Promise<Awaited<ReturnType<typeof httpRequest>>> {
  let current = url
  for (let redirects = 0; ; redirects++) {
    let parsed: URL
    try {
      parsed = new URL(current)
    } catch {
      throw new UpdateError('INVALID_METADATA', '更新中繼資料的網址無效')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new UpdateError('INVALID_METADATA', '更新中繼資料的網址僅支援 http:// 或 https://')
    }
    const response = await httpRequest({
      url: current,
      method: 'GET',
      headers: {
        'User-Agent': 'MIA-Workstation-Updater',
        Accept: 'text/yaml, text/plain, */*'
      },
      timeoutMs,
      maxBytes: MAX_METADATA_BYTES
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.location
      if (typeof location !== 'string' || location.trim() === '') {
        throw new UpdateError('METADATA_HTTP_ERROR', `取得更新資訊失敗（HTTP ${response.status}）`)
      }
      if (redirects >= MAX_METADATA_REDIRECTS) {
        throw new UpdateError('TOO_MANY_REDIRECTS', '取得更新資訊時重新導向次數過多')
      }
      try {
        current = new URL(location, current).toString()
      } catch {
        throw new UpdateError('INVALID_METADATA', '更新中繼資料的重新導向網址無效')
      }
      continue
    }
    return response
  }
}

function archAliases(arch: string): string[] {
  switch (arch) {
    case 'arm64':
      return ['arm64', 'aarch64']
    case 'x64':
      return ['x64', 'x86_64', 'amd64']
    case 'ia32':
      return ['ia32', 'x86', 'i386']
    default:
      return [arch.toLowerCase()]
  }
}

function sanitizeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '')
  return cleaned === '' ? 'update' : cleaned.slice(0, 160)
}

function resolveAssetUrl(feedUrl: string, asset: string): string {
  const base = feedUrl.endsWith('/') ? feedUrl : `${feedUrl}/`
  let parsed: URL
  try {
    parsed = new URL(asset, base)
  } catch {
    throw new UpdateError('INVALID_METADATA', '更新中繼資料的下載網址無效')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UpdateError('INVALID_METADATA', '更新中繼資料的下載網址僅支援 http:// 或 https://')
  }
  return parsed.toString()
}

function basenameFromUrl(url: string): string {
  try {
    const segment = new URL(url).pathname.split('/').pop() ?? ''
    const decoded = decodeURIComponent(segment)
    return decoded.trim() === '' ? '' : decoded
  } catch {
    return ''
  }
}

function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha512')
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('base64')))
    stream.on('error', (err) => reject(err))
  })
}

export interface DownloadOptions {
  totalBytes?: number
  expectedSha512?: string
  timeoutMs?: number
  onProgress?: (progress: UpdateProgressInfo) => void
}

const MAX_REDIRECTS = 5

/**
 * Stream an update artifact to a temporary file, reporting throttled progress
 * and optionally verifying a base64 sha512 checksum from the metadata.
 */
export function downloadUpdateFile(url: string, destPath: string, options: DownloadOptions = {}): Promise<{ bytes: number; sha512: string }> {
  return new Promise((resolve, reject) => {
    let settled = false
    let file: WriteStream | null = null
    let activeRes: http.IncomingMessage | null = null
    let activeReq: http.ClientRequest | null = null

    const cleanup = (): void => {
      try {
        activeRes?.destroy()
      } catch {
        /* ignore */
      }
      try {
        activeReq?.destroy()
      } catch {
        /* ignore */
      }
      try {
        file?.destroy()
      } catch {
        /* ignore */
      }
    }
    const fail = (err: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      try {
        if (existsSync(destPath)) unlinkSync(destPath)
      } catch {
        /* ignore */
      }
      if (err instanceof UpdateError) reject(err)
      else {
        const message = err instanceof Error && err.message ? err.message : String(err)
        reject(new UpdateError('DOWNLOAD_FAILED', `下載更新失敗：${message}`))
      }
    }

    const request = (currentUrl: string, redirectsLeft: number): void => {
      let parsed: URL
      try {
        parsed = new URL(currentUrl)
      } catch {
        fail(new UpdateError('INVALID_URL', '下載網址無效'))
        return
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        fail(new UpdateError('INVALID_URL', '下載網址僅支援 http:// 或 https://'))
        return
      }
      const transport = parsed.protocol === 'https:' ? https : http
      const req = transport.get(
        parsed,
        { headers: { 'User-Agent': 'MIA-Workstation-Updater', Accept: '*/*' } },
        (res) => {
          activeRes = res
          const status = res.statusCode ?? 0
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume()
            if (redirectsLeft <= 0) {
              fail(new UpdateError('TOO_MANY_REDIRECTS', '下載重新導向次數過多'))
              return
            }
            let nextUrl: string
            try {
              nextUrl = new URL(res.headers.location, parsed).toString()
            } catch {
              fail(new UpdateError('INVALID_URL', '下載重新導向網址無效'))
              return
            }
            request(nextUrl, redirectsLeft - 1)
            return
          }
          if (status < 200 || status >= 300) {
            res.resume()
            fail(new UpdateError('DOWNLOAD_HTTP_ERROR', `下載更新失敗：HTTP ${status}`))
            return
          }
          const headerLength = Number(res.headers['content-length'])
          const total =
            Number.isFinite(headerLength) && headerLength > 0
              ? Math.round(headerLength)
              : options.totalBytes && options.totalBytes > 0
                ? options.totalBytes
                : 0
          const hash = createHash('sha512')
          let transferred = 0
          let lastPercent = -1
          let lastEmit = 0
          const report = (final = false): void => {
            if (!options.onProgress) return
            const percent = total > 0 ? Math.min(100, Math.floor((transferred / total) * 100)) : 0
            const now = Date.now()
            if (final || percent !== lastPercent || now - lastEmit >= 100) {
              lastPercent = percent
              lastEmit = now
              options.onProgress({
                percent: final && total > 0 ? 100 : percent,
                transferred,
                total: total > 0 ? total : transferred
              })
            }
          }
          file = createWriteStream(destPath, { mode: 0o600 })
          file.on('error', (err) => fail(err))
          res.on('data', (chunk: Buffer) => {
            if (settled) return
            transferred += chunk.length
            if (total > 0 && transferred > total + 1024) {
              fail(new UpdateError('DOWNLOAD_TOO_LARGE', '下載檔案大小超出預期'))
              return
            }
            hash.update(chunk)
            file?.write(chunk)
            report()
          })
          res.on('error', (err) => fail(err))
          res.on('aborted', () => fail(new UpdateError('DOWNLOAD_FAILED', '下載連線中斷')))
          res.on('end', () => {
            if (settled) return
            report(true)
            file?.end()
          })
          file.on('finish', () => {
            if (settled) return
            const digest = hash.digest('base64')
            if (options.expectedSha512 && digest !== options.expectedSha512) {
              fail(new UpdateError('CHECKSUM_MISMATCH', '下載檔案校驗失敗（sha512 不符）'))
              return
            }
            settled = true
            resolve({ bytes: transferred, sha512: digest })
          })
        }
      )
      activeReq = req
      const timeoutMs = options.timeoutMs ?? 300000
      req.setTimeout(timeoutMs, () => {
        req.destroy(new UpdateError('TIMEOUT', '下載更新逾時'))
      })
      req.on('error', (err) => fail(err))
    }

    request(url, MAX_REDIRECTS)
  })
}

export interface ManualFeedEngineOptions {
  platform: NodeJS.Platform
  arch: string
  manualReason: UpdateManualReason
  userDataPath: string
  relaunch: () => void
  now?: () => number
  requestTimeoutMs?: number
  downloadTimeoutMs?: number
}

/**
 * Generic-feed updater used where in-place installation is unavailable:
 * unsigned macOS, unpacked/dev builds and non-AppImage Linux runs. It reads
 * electron-builder `latest*.yml` metadata, selects the artifact for the host
 * platform/arch, streams the download and leaves installation/restart to the
 * user following the on-screen guidance.
 */
export class ManualFeedEngine implements UpdateEngine {
  private readonly progressListeners = new Set<(progress: UpdateProgressInfo) => void>()

  constructor(private readonly options: ManualFeedEngineOptions) {}

  onProgress(listener: (progress: UpdateProgressInfo) => void): () => void {
    this.progressListeners.add(listener)
    return () => {
      this.progressListeners.delete(listener)
    }
  }

  private emitProgress(progress: UpdateProgressInfo): void {
    for (const listener of [...this.progressListeners]) {
      try {
        listener(progress)
      } catch {
        /* ignore listener errors */
      }
    }
  }

  private buildInfo(meta: Record<string, unknown>, version: string, feedUrl: string): UpdateCheckInfo {
    const rawFiles = Array.isArray(meta.files) ? meta.files : []
    const files = rawFiles
      .filter(isRecord)
      .map((entry) => ({
        url: typeof entry.url === 'string' ? entry.url.trim() : '',
        sha512: typeof entry.sha512 === 'string' && entry.sha512 !== '' ? entry.sha512 : undefined,
        size:
          typeof entry.size === 'number' && Number.isFinite(entry.size) && entry.size > 0
            ? Math.round(entry.size)
            : undefined
      }))
      .filter((entry) => entry.url !== '')
    const pathField = typeof meta.path === 'string' && meta.path.trim() !== '' ? meta.path.trim() : null
    if (files.length === 0 && pathField) files.push({ url: pathField, sha512: undefined, size: undefined })
    if (files.length === 0) throw new UpdateError('INVALID_METADATA', '更新中繼資料缺少安裝檔資訊')

    const aliases = archAliases(this.options.arch)
    const matched = files.find((entry) => aliases.some((alias) => entry.url.toLowerCase().includes(alias)))
    const chosen = matched ?? files[0]!
    const assetUrl = resolveAssetUrl(feedUrl, chosen.url)
    const fromUrl = basenameFromUrl(assetUrl)
    const fromPath = pathField ? (pathField.split('/').pop() ?? '') : ''
    const assetName = fromUrl || fromPath || `MIA-Workstation-${version}`
    const singleFile = files.length === 1
    const metaSha = typeof meta.sha512 === 'string' && meta.sha512 !== '' ? meta.sha512 : undefined
    const metaSize =
      typeof meta.size === 'number' && Number.isFinite(meta.size) && meta.size > 0
        ? Math.round(meta.size)
        : undefined
    const info: UpdateCheckInfo = { version, assetUrl, assetName }
    const notes = normalizeReleaseNotes(meta.releaseNotes)
    if (notes !== undefined) info.releaseNotes = notes
    const date = normalizeReleaseDate(meta.releaseDate)
    if (date !== undefined) info.releaseDate = date
    const sha512 = chosen.sha512 ?? (singleFile ? metaSha : undefined)
    if (sha512 !== undefined) info.sha512 = sha512
    const size = chosen.size ?? (singleFile ? metaSize : undefined)
    if (size !== undefined) info.size = size
    return info
  }

  async check(currentVersion: string, feedUrl: string | null): Promise<UpdateCheckResult> {
    if (!feedUrl) throw new UpdateError('FEED_NOT_CONFIGURED', '尚未設定更新來源 URL')
    const platform = this.options.platform
    const metaFile = METADATA_FILES[platform]
    if (!metaFile) throw new UpdateError('UNSUPPORTED_PLATFORM', `不支援的更新平台：${platform}`)
    const metaUrl = `${feedUrl.replace(/\/+$/, '')}/${metaFile}`
    let response
    try {
      response = await fetchMetadataWithRedirects(metaUrl, this.options.requestTimeoutMs ?? 15000)
    } catch (err) {
      if (err instanceof UpdateError) throw err
      const message = err instanceof Error && err.message ? err.message : String(err)
      throw new UpdateError('METADATA_NETWORK_ERROR', `取得更新資訊失敗：${message}`)
    }
    if (response.status === 404) {
      throw new UpdateError('METADATA_NOT_FOUND', `更新來源找不到 ${metaFile}（HTTP 404）`)
    }
    if (response.status < 200 || response.status >= 300) {
      throw new UpdateError('METADATA_HTTP_ERROR', `取得更新資訊失敗（HTTP ${response.status}）`)
    }
    let parsed: unknown
    try {
      parsed = parseYaml(response.body.toString('utf8'))
    } catch {
      throw new UpdateError('INVALID_METADATA', '更新來源中繼資料格式無效（YAML 解析失敗）')
    }
    if (!isRecord(parsed) || typeof parsed.version !== 'string' || parsed.version.trim() === '') {
      throw new UpdateError('INVALID_METADATA', '更新來源中繼資料缺少版本資訊')
    }
    const latestVersion = parsed.version.trim()
    try {
      compareVersions(latestVersion, currentVersion)
    } catch {
      throw new UpdateError('INVALID_METADATA', `更新來源中繼資料的版本格式無效：${latestVersion}`)
    }
    const info = this.buildInfo(parsed, latestVersion, feedUrl)
    if (compareVersions(latestVersion, currentVersion) <= 0) return { status: 'up-to-date' }
    return { status: 'available', info }
  }

  async download(info: UpdateCheckInfo): Promise<UpdateDownloadedResult> {
    if (!info.assetUrl) throw new UpdateError('INVALID_METADATA', '更新資訊缺少下載網址')
    const versionSegment = sanitizeSegment(info.version)
    const fileName = sanitizeSegment(info.assetName ?? basenameFromUrl(info.assetUrl) ?? `MIA-Workstation-${versionSegment}`)
    const versionDir = join(this.options.userDataPath, 'updates', versionSegment)
    mkdirSync(versionDir, { recursive: true })
    const finalPath = join(versionDir, fileName)

    if (existsSync(finalPath)) {
      let reusable = false
      try {
        const stat = statSync(finalPath)
        if (stat.isFile() && stat.size > 0) {
          reusable = !info.sha512 || (await hashFile(finalPath)) === info.sha512
        }
      } catch {
        reusable = false
      }
      if (reusable) {
        this.emitProgress({ percent: 100, transferred: statSync(finalPath).size, total: statSync(finalPath).size })
        return {
          version: info.version,
          downloadedPath: finalPath,
          manualInstall: true,
          manualReason: this.options.manualReason
        }
      }
      try {
        unlinkSync(finalPath)
      } catch {
        /* overwritten below */
      }
    }

    const partPath = `${finalPath}.part`
    try {
      if (existsSync(partPath)) unlinkSync(partPath)
    } catch {
      /* ignore */
    }
    try {
      await downloadUpdateFile(info.assetUrl, partPath, {
        ...(info.size !== undefined ? { totalBytes: info.size } : {}),
        ...(info.sha512 !== undefined ? { expectedSha512: info.sha512 } : {}),
        timeoutMs: this.options.downloadTimeoutMs ?? 300000,
        onProgress: (progress) => {
          this.emitProgress({
            percent:
              progress.total > 0
                ? Math.min(100, Math.round((progress.transferred / progress.total) * 100))
                : 0,
            transferred: progress.transferred,
            total: progress.total
          })
        }
      })
      renameSync(partPath, finalPath)
    } catch (err) {
      try {
        if (existsSync(partPath)) unlinkSync(partPath)
      } catch {
        /* ignore */
      }
      if (err instanceof UpdateError) throw err
      throw new UpdateError('DOWNLOAD_FAILED', `下載更新失敗：${err instanceof Error ? err.message : String(err)}`)
    }
    const size = statSync(finalPath).size
    this.emitProgress({ percent: 100, transferred: size, total: size })
    return {
      version: info.version,
      downloadedPath: finalPath,
      manualInstall: true,
      manualReason: this.options.manualReason
    }
  }

  install(_manual: boolean): void {
    this.options.relaunch()
  }
}

import { spawnSync } from 'node:child_process'
import { UpdateError } from './errors'
import type { UpdateManualReason } from '../../shared/types'

export interface UpdateCheckInfo {
  version: string
  releaseNotes?: string
  releaseDate?: string
  assetUrl?: string
  assetName?: string
  sha512?: string
  size?: number
}

export type UpdateCheckResult =
  | { status: 'up-to-date' }
  | { status: 'available'; info: UpdateCheckInfo }

export interface UpdateProgressInfo {
  percent: number
  transferred: number
  total: number
}

export interface UpdateDownloadedResult {
  version: string
  downloadedPath: string
  manualInstall: boolean
  manualReason?: UpdateManualReason
}

export interface UpdateEngine {
  check(currentVersion: string, feedUrl: string | null): Promise<UpdateCheckResult>
  download(info: UpdateCheckInfo): Promise<UpdateDownloadedResult>
  install(manual: boolean): void
  onProgress(listener: (progress: UpdateProgressInfo) => void): () => void
}

export interface EngineSelectionInput {
  platform: NodeJS.Platform
  arch: string
  isPackaged: boolean
  env: NodeJS.ProcessEnv
  isMacDeveloperIdSigned?: boolean
}

export interface EngineSelection {
  kind: 'electron' | 'manual'
  manualReason?: UpdateManualReason
}

/**
 * Pick the update engine for the current host:
 * - electron-updater is used only where in-place installation is supported:
 *   packaged Windows (NSIS), packaged Linux AppImage, and packaged macOS
 *   signed with a Developer ID certificate.
 * - everything else (including unsigned macOS and unpacked/dev runs) uses
 *   the manual generic-feed downloader with post-download guidance.
 */
export function selectUpdateEngine(input: EngineSelectionInput): EngineSelection {
  const { platform, isPackaged, env } = input
  if (isPackaged && platform === 'win32') return { kind: 'electron' }
  if (isPackaged && platform === 'linux' && typeof env.APPIMAGE === 'string' && env.APPIMAGE.trim() !== '') {
    return { kind: 'electron' }
  }
  if (isPackaged && platform === 'darwin' && input.isMacDeveloperIdSigned === true) {
    return { kind: 'electron' }
  }
  let manualReason: UpdateManualReason = 'not-packaged'
  if (platform === 'darwin' && isPackaged) manualReason = 'unsigned-macos'
  else if (platform === 'linux' && isPackaged) manualReason = 'not-appimage'
  return { kind: 'manual', manualReason }
}

export function parseCodesignOutput(output: string): boolean {
  return /Authority=Developer ID Application/i.test(output)
}

/** Best-effort macOS Developer ID signature detection (always false elsewhere). */
export function isMacDeveloperIdSigned(executablePath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'darwin' || !executablePath) return false
  try {
    const result = spawnSync('codesign', ['-dv', '--verbose=2', executablePath], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    if (result.error) return false
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    return parseCodesignOutput(output)
  } catch {
    return false
  }
}

/** Validate that a string is a supported generic feed metadata URL. */
export function assertHttpUrl(url: string, label = '更新來源 URL'): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new UpdateError('INVALID_URL', `${label}格式無效`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UpdateError('INVALID_URL', `${label}僅支援 http:// 或 https://`)
  }
  return parsed.toString()
}

export function normalizeReleaseNotes(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  if (Array.isArray(value)) {
    const lines: string[] = []
    for (const entry of value) {
      if (typeof entry === 'string' && entry.trim() !== '') lines.push(entry.trim())
      else if (entry && typeof entry === 'object') {
        const note = (entry as { note?: unknown; version?: unknown }).note
        const version = (entry as { version?: unknown }).version
        if (typeof note === 'string' && note.trim() !== '') {
          lines.push(
            typeof version === 'string' && version.trim() !== ''
              ? `${version}: ${note.trim()}`
              : note.trim()
          )
        }
      }
    }
    return lines.length > 0 ? lines.join('\n') : undefined
  }
  return undefined
}

export function normalizeReleaseDate(value: unknown): string | undefined {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  return undefined
}

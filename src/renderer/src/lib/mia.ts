import type { AppError, MiaApi, Result } from '../../../shared/types'

/** Access the preload bridge (may be undefined in isolated component tests). */
export function getMia(): MiaApi | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { mia?: MiaApi }).mia
}

export function errorText(error: AppError | null | undefined, fallback = '操作失敗'): string {
  if (!error) return fallback
  return error.message || fallback
}

export function resultErrorMessage(res: Result<unknown> | null | undefined, fallback = '操作失敗'): string {
  if (!res) return fallback
  return res.ok ? '' : res.error.message || fallback
}

export function displayUnknown(value: string | null | undefined): string {
  if (typeof value !== 'string') return '未知'
  const trimmed = value.trim()
  return trimmed === '' ? '未知' : trimmed
}

export function basename(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const idx = normalized.lastIndexOf('/')
  const name = idx >= 0 ? normalized.slice(idx + 1) : normalized
  return name === '' ? path : name
}

export function dirname(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  if (idx < 0) return '.'
  if (idx === 0) return '/'
  return path.slice(0, path.replace(/\\/g, '/').lastIndexOf('/'))
}

/** Longest common directory prefix of a list of absolute paths. */
export function commonDir(paths: string[]): string {
  const dirs = paths.map((p) => dirname(p))
  if (dirs.length === 0) return ''
  const split = (p: string): string[] => p.replace(/\\/g, '/').split('/')
  let prefix = split(dirs[0] as string)
  for (const dir of dirs.slice(1)) {
    const parts = split(dir)
    let i = 0
    while (i < prefix.length && i < parts.length && prefix[i] === parts[i]) i++
    prefix = prefix.slice(0, i)
  }
  const joined = prefix.join('/')
  return joined === '' ? '/' : joined
}

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

export function formatSeconds(value: number): string {
  if (!Number.isFinite(value)) return '0.00'
  return value.toFixed(2)
}

export function formatMs(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${Math.round(value)} ms`
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-TW')
}

export function endpointLabel(profile: {
  protocol: string
  baseUrl?: string
  host?: string
  port?: number
}): string {
  if (profile.protocol === 'dicomweb') return profile.baseUrl ?? ''
  return profile.host && profile.port !== undefined ? `${profile.host}:${profile.port}` : (profile.host ?? '')
}

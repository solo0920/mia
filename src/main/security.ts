import { dirname, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface NavigationPolicy {
  /** Dev server URL (e.g. http://localhost:5173) when running in dev mode. */
  devServerUrl?: string | null
  /** Absolute path of the built renderer index.html. */
  rendererIndexPath?: string | null
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/')
}

/**
 * Only allow the app's own renderer content (dev server origin or files inside
 * the built renderer directory). Everything else must be blocked.
 */
export function isAllowedAppUrl(rawUrl: string, policy: NavigationPolicy): boolean {
  if (typeof rawUrl !== 'string' || rawUrl === '') return false
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return false
  }
  if (url.protocol === 'file:') {
    if (!policy.rendererIndexPath) return false
    let targetPath: string
    try {
      targetPath = normalizePath(fileURLToPath(url))
    } catch {
      return false
    }
    const indexPath = normalizePath(policy.rendererIndexPath)
    const root = normalizePath(dirname(indexPath))
    return targetPath === indexPath || targetPath.startsWith(root.endsWith(sep) ? root : root + '/')
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    if (!policy.devServerUrl) return false
    try {
      return url.origin === new URL(policy.devServerUrl).origin
    } catch {
      return false
    }
  }
  return false
}

const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

export function isExternalUrl(rawUrl: string): boolean {
  try {
    return EXTERNAL_PROTOCOLS.has(new URL(rawUrl).protocol)
  } catch {
    return false
  }
}

export { buildCsp } from '../shared/csp'

export interface NavigationGuardTarget {
  on(event: 'will-navigate' | 'will-redirect', listener: (event: { preventDefault(): void }, url: string) => void): unknown
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void
}

/**
 * Block navigation and new windows to anything outside the application's own
 * content. External http(s)/mailto links are handed to the OS browser instead
 * of opening inside the app.
 */
export function installNavigationGuards(
  target: NavigationGuardTarget,
  policy: NavigationPolicy,
  openExternal: (url: string) => void
): void {
  const handleUrl = (event: { preventDefault(): void }, rawUrl: string): void => {
    if (isAllowedAppUrl(rawUrl, policy)) return
    event.preventDefault()
    if (isExternalUrl(rawUrl)) {
      try {
        openExternal(rawUrl)
      } catch {
        /* ignore shell failures */
      }
    }
  }
  target.on('will-navigate', handleUrl)
  target.on('will-redirect', handleUrl)
  target.setWindowOpenHandler((details) => {
    if (isExternalUrl(details.url)) {
      try {
        openExternal(details.url)
      } catch {
        /* ignore shell failures */
      }
    }
    return { action: 'deny' }
  })
}

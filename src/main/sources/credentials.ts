/**
 * Resolve source credentials from explicit environment references only.
 *
 * Secrets are never stored in SQLite, manifests, lockfiles, activity logs or
 * preload responses. Only `authorizationHeadersForUrl` returns a header and it
 * enforces same-origin delivery against the descriptor base URL.
 */
export class SourceCredentialResolver {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  static parseRef(ref: string | null | undefined): string | null {
    if (typeof ref !== 'string') return null
    const trimmed = ref.trim()
    const match = /^env:([A-Z][A-Z0-9_]{2,64})$/.exec(trimmed)
    return match ? match[1]! : null
  }

  isConfigured(ref: string | null | undefined): boolean {
    const name = SourceCredentialResolver.parseRef(ref)
    if (!name) return false
    const value = this.env[name]
    return typeof value === 'string' && value.trim() !== ''
  }

  private secret(ref: string | null | undefined): string | null {
    const name = SourceCredentialResolver.parseRef(ref)
    if (!name) return null
    const value = this.env[name]
    if (typeof value !== 'string' || value.trim() === '') return null
    return value.trim()
  }

  authorizationHeadersForUrl(
    ref: string | null | undefined,
    targetUrl: string,
    baseUrl: string
  ): Record<string, string> {
    const token = this.secret(ref)
    if (!token) return {}
    try {
      const target = new URL(targetUrl)
      const base = new URL(baseUrl)
      if (target.origin !== base.origin) return {}
    } catch {
      return {}
    }
    return { Authorization: `Bearer ${token}` }
  }
}

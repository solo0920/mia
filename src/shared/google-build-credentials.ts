import { isRecord } from './validation'

export interface GoogleBuildCredentials {
  clientId: string
  clientSecret: string
}

/**
 * Resolve Google OAuth desktop-client credentials injected at build time.
 * Direct environment variables win; otherwise a downloaded client JSON file
 * path (installed/desktop or web shape) can be supplied.
 */
export function resolveGoogleBuildCredentials(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string = () => ''
): GoogleBuildCredentials {
  const clientId = env.MIA_GOOGLE_CLIENT_ID?.trim() ?? ''
  if (clientId !== '') {
    return { clientId, clientSecret: env.MIA_GOOGLE_CLIENT_SECRET?.trim() ?? '' }
  }
  const jsonPath = env.MIA_GOOGLE_OAUTH_CLIENT_JSON?.trim() ?? ''
  if (jsonPath !== '') {
    try {
      const parsed: unknown = JSON.parse(readFile(jsonPath))
      const root =
        isRecord(parsed) && isRecord(parsed.installed)
          ? parsed.installed
          : isRecord(parsed) && isRecord(parsed.web)
            ? parsed.web
            : isRecord(parsed)
              ? parsed
              : null
      if (root) {
        const id = typeof root.client_id === 'string' ? root.client_id.trim() : ''
        const secret = typeof root.client_secret === 'string' ? root.client_secret.trim() : ''
        if (id !== '') return { clientId: id, clientSecret: secret }
      }
    } catch {
      /* ignore unreadable/invalid build credential JSON */
    }
  }
  return { clientId: '', clientSecret: '' }
}

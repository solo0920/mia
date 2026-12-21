/**
 * Google OAuth desktop-client credentials injected at build time from the
 * build environment (MIA_GOOGLE_CLIENT_ID / MIA_GOOGLE_CLIENT_SECRET or
 * MIA_GOOGLE_OAUTH_CLIENT_JSON). Source files contain no real credentials.
 */
declare const __MIA_GOOGLE_CLIENT_ID__: string
declare const __MIA_GOOGLE_CLIENT_SECRET__: string

function readBuildCredential(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

export const BUNDLED_GOOGLE_OAUTH = {
  clientId: readBuildCredential(
    typeof __MIA_GOOGLE_CLIENT_ID__ === 'undefined' ? undefined : __MIA_GOOGLE_CLIENT_ID__
  ),
  clientSecret: readBuildCredential(
    typeof __MIA_GOOGLE_CLIENT_SECRET__ === 'undefined' ? undefined : __MIA_GOOGLE_CLIENT_SECRET__
  )
} as const

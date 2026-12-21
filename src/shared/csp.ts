/**
 * Content Security Policy for the renderer. Production builds get a strict
 * policy with no inline/eval scripts; development allows Vite HMR and React
 * Refresh inline preamble on the dev server origin only.
 */
export function buildCsp(options: { dev: boolean; devServerUrl?: string | null }): string {
  const base = [
    "default-src 'self'",
    "img-src 'self' data: blob: https://*.googleusercontent.com https://lh3.googleusercontent.com",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'"
  ]
  if (!options.dev || !options.devServerUrl) {
    return [
      ...base,
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "connect-src 'self'"
    ].join('; ')
  }
  let origin = ''
  let wsOrigin = ''
  try {
    const url = new URL(options.devServerUrl)
    origin = url.origin
    wsOrigin = `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`
  } catch {
    /* fall back to self-only connect-src */
  }
  const connect = ["'self'", origin, wsOrigin].filter((v) => v !== '').join(' ')
  return [
    ...base,
    "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    `connect-src ${connect}`
  ].join('; ')
}

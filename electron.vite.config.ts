import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin, loadEnv } from 'electron-vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { buildCsp } from './src/shared/csp'
import { resolveGoogleBuildCredentials } from './src/shared/google-build-credentials'

/**
 * Inject the strict production Content-Security-Policy as a meta tag in the
 * built renderer HTML. The main process also sends the CSP as a response
 * header for both dev-server and file:// loads.
 */
function cspMetaPlugin(): Plugin {
  return {
    name: 'mia-csp-meta',
    apply: 'build',
    transformIndexHtml(html) {
      // `frame-ancestors` is ignored in <meta>; it is still sent as a response
      // header by the main process, so omit it here to avoid console errors.
      const csp = buildCsp({ dev: false })
        .split('; ')
        .filter((directive) => !directive.startsWith('frame-ancestors'))
        .join('; ')
      return html.replace(
        '<head>',
        `<head>\n    <meta http-equiv="Content-Security-Policy" content="${csp}" />`
      )
    }
  }
}

export default defineConfig(({ mode }) => {
  const fileEnv = loadEnv(mode, process.cwd(), '')
  const googleCredentials = resolveGoogleBuildCredentials(
    { ...fileEnv, ...process.env },
    (path) => readFileSync(path, 'utf8')
  )

  return {
    main: {
      plugins: [externalizeDepsPlugin()],
      define: {
        __MIA_GOOGLE_CLIENT_ID__: JSON.stringify(googleCredentials.clientId),
        __MIA_GOOGLE_CLIENT_SECRET__: JSON.stringify(googleCredentials.clientSecret)
      },
      build: {
        rollupOptions: {
          input: { index: resolve(__dirname, 'src/main/index.ts') }
        }
      }
    },
    preload: {
      plugins: [externalizeDepsPlugin()],
      build: {
        rollupOptions: {
          input: { index: resolve(__dirname, 'src/preload/index.ts') }
        }
      }
    },
    renderer: {
      root: resolve(__dirname, 'src/renderer'),
      build: {
        rollupOptions: {
          input: { index: resolve(__dirname, 'src/renderer/index.html') }
        }
      },
      plugins: [react(), cspMetaPlugin()]
    }
  }
})

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { pathToFileURL } from 'node:url'
import {
  buildCsp,
  installNavigationGuards,
  isAllowedAppUrl,
  isExternalUrl,
  type NavigationGuardTarget
} from '../../src/main/security'
import { createMiaBridge } from '../../src/preload/bridge'
import { INVOKE_CHANNELS, EVENT_CHANNELS, IPC } from '../../src/shared/channels'

const policy = {
  devServerUrl: 'http://localhost:5173',
  rendererIndexPath: '/home/user/mia/out/renderer/index.html'
}

describe('isAllowedAppUrl', () => {
  it('allows files inside the built renderer directory only', () => {
    expect(isAllowedAppUrl(pathToFileURL(policy.rendererIndexPath).href, policy)).toBe(true)
    expect(isAllowedAppUrl(pathToFileURL('/home/user/mia/out/renderer/assets/app.js').href, policy)).toBe(true)
    expect(isAllowedAppUrl(pathToFileURL('/home/user/mia/out/main/index.js').href, policy)).toBe(false)
    expect(isAllowedAppUrl(pathToFileURL('/etc/passwd').href, policy)).toBe(false)
    expect(isAllowedAppUrl(pathToFileURL('/home/user/mia/out/renderer-evil/index.html').href, policy)).toBe(false)
  })

  it('allows the dev server origin when configured', () => {
    expect(isAllowedAppUrl('http://localhost:5173/', policy)).toBe(true)
    expect(isAllowedAppUrl('http://localhost:5173/src/main.tsx', policy)).toBe(true)
    expect(isAllowedAppUrl('https://evil.example.com/', policy)).toBe(false)
    expect(isAllowedAppUrl('http://localhost:5174/', policy)).toBe(false)
  })

  it('rejects dangerous and malformed URLs', () => {
    expect(isAllowedAppUrl('javascript:alert(1)', policy)).toBe(false)
    expect(isAllowedAppUrl('data:text/html,hi', policy)).toBe(false)
    expect(isAllowedAppUrl('not a url', policy)).toBe(false)
    expect(isAllowedAppUrl('', policy)).toBe(false)
    expect(isAllowedAppUrl('http://localhost:5173/', { rendererIndexPath: policy.rendererIndexPath })).toBe(false)
  })

  it('identifies external URLs', () => {
    expect(isExternalUrl('https://example.com')).toBe(true)
    expect(isExternalUrl('mailto:a@b.c')).toBe(true)
    expect(isExternalUrl('file:///etc/passwd')).toBe(false)
    expect(isExternalUrl('javascript:alert(1)')).toBe(false)
  })
})

describe('buildCsp', () => {
  it('produces a strict production policy without unsafe scripts', () => {
    const prod = buildCsp({ dev: false, devServerUrl: 'http://localhost:5173' })
    expect(prod).toContain("default-src 'self'")
    expect(prod).toContain("script-src 'self'")
    expect(prod).not.toContain('unsafe-eval')
    expect(prod).toContain("object-src 'none'")
    expect(prod).toContain("frame-ancestors 'none'")
    expect(prod).toContain("connect-src 'self'")
  })

  it('relaxes script/connect only for the dev server origin', () => {
    const dev = buildCsp({ dev: true, devServerUrl: 'http://localhost:5173' })
    expect(dev).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval'")
    expect(dev).toContain("connect-src 'self' http://localhost:5173 ws://localhost:5173")
    expect(dev).not.toContain('https://evil.example')
    const noUrl = buildCsp({ dev: true, devServerUrl: null })
    expect(noUrl).toContain("script-src 'self';")
    expect(noUrl).toContain("connect-src 'self'")
  })
})

describe('installNavigationGuards', () => {
  function setup() {
    const listeners: Record<string, Array<(event: { preventDefault(): void }, url: string) => void>> = {}
    let openHandler: ((details: { url: string }) => { action: 'deny' }) | null = null
    const target: NavigationGuardTarget = {
      on(event, listener) {
        ;(listeners[event] ??= []).push(listener)
      },
      setWindowOpenHandler(handler) {
        openHandler = handler
      }
    }
    const openExternal = vi.fn()
    installNavigationGuards(target, policy, openExternal)
    const navigate = (event: 'will-navigate' | 'will-redirect', url: string) => {
      const preventDefault = vi.fn()
      for (const fn of listeners[event] ?? []) fn({ preventDefault }, url)
      return preventDefault
    }
    return { navigate, openExternal, openHandler: () => openHandler }
  }

  it('allows in-app navigation and blocks external navigation, opening it externally', () => {
    const { navigate, openExternal } = setup()
    const allowed = navigate('will-navigate', 'http://localhost:5173/index.html')
    expect(allowed).not.toHaveBeenCalled()
    expect(openExternal).not.toHaveBeenCalled()

    const blocked = navigate('will-navigate', 'https://evil.example.com/phish')
    expect(blocked).toHaveBeenCalledTimes(1)
    expect(openExternal).toHaveBeenCalledWith('https://evil.example.com/phish')

    const js = navigate('will-redirect', 'javascript:alert(1)')
    expect(js).toHaveBeenCalledTimes(1)
    expect(openExternal).toHaveBeenCalledTimes(1)

    const fileOutside = navigate('will-navigate', 'file:///etc/passwd')
    expect(fileOutside).toHaveBeenCalledTimes(1)
    expect(openExternal).toHaveBeenCalledTimes(1)
  })

  it('denies all new windows and only hands http(s)/mailto URLs to the OS', () => {
    const { openHandler, openExternal } = setup()
    const handler = openHandler()
    expect(handler).not.toBeNull()
    expect(handler?.({ url: 'https://example.com/docs' })).toEqual({ action: 'deny' })
    expect(openExternal).toHaveBeenCalledWith('https://example.com/docs')
    expect(handler?.({ url: 'javascript:alert(1)' })).toEqual({ action: 'deny' })
    expect(openExternal).toHaveBeenCalledTimes(1)
  })
})


describe('local EEG streaming security boundary', () => {
  it('keeps the production CSP connect-src self-only without loopback/WebSocket exceptions', () => {
    const prod = buildCsp({ dev: false, devServerUrl: null })
    expect(prod).toContain("connect-src 'self'")
    expect(prod).not.toContain('ws:')
    expect(prod).not.toContain('wss:')
    expect(prod).not.toContain('127.0.0.1')
    expect(prod).not.toContain('localhost:')
  })

  it('exposes no network, credential or spawn capability through the preload bridge', () => {
    const bridge = createMiaBridge({
      invoke: async () => ({ ok: true, data: null }),
      on: () => () => {},
      getPathForFile: () => ''
    })
    const stream = bridge.eegStream as unknown as Record<string, unknown>
    expect(Object.keys(stream).sort()).toEqual([
      'dspChunk',
      'dspCreate',
      'dspDelete',
      'getStatus',
      'inferenceChunk',
      'inferenceCreateFromJob',
      'inferenceDelete',
      'onChunk',
      'onStatus',
      'pause',
      'resume',
      'setSpeed',
      'start',
      'stop'
    ])
    const surface = JSON.stringify(Object.keys(stream))
    for (const forbidden of ['url', 'port', 'token', 'ticket', 'path', 'spawn', 'invoke']) {
      expect(surface.toLowerCase()).not.toContain(forbidden)
    }
    expect(INVOKE_CHANNELS).toContain(IPC.eegStreamStart)
    expect(EVENT_CHANNELS).toContain(IPC.eegStreamStatus)
  })

  it('renderer streaming code has no direct networking, spawn or credential access', () => {
    const files = [
      join(__dirname, '..', '..', 'src', 'renderer', 'src', 'store', 'stream-store.ts'),
      join(__dirname, '..', '..', 'src', 'renderer', 'src', 'modules', 'EegStreamPanel.tsx'),
      join(__dirname, '..', '..', 'src', 'renderer', 'src', 'lib', 'eeg-draw.ts'),
      join(__dirname, '..', '..', 'src', 'renderer', 'src', 'modules', 'EegModule.tsx')
    ]
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      expect(source).not.toMatch(/\bnew\s+WebSocket\b/)
      expect(source).not.toMatch(/\b(fetch|spawn|execFile|exec)\s*\(/)
      expect(source).not.toMatch(/from\s+['"]node:(child_process|net|http|https)['"]/)
      expect(source).not.toContain('Authorization')
      expect(source).not.toContain('Bearer ')
      expect(source).not.toContain('mia-ticket')
      expect(source).not.toContain('127.0.0.1')
      expect(source).not.toMatch(/token\s*:|ticket\s*:/)
    }
  })
})

describe('local EEG analysis security boundary', () => {
  it('exposes fixed eegAnalysis bridge methods with no generic invoke, spawn, network or token surface', () => {
    const bridge = createMiaBridge({
      invoke: async () => ({ ok: true, data: null }),
      on: () => () => {},
      getPathForFile: () => ''
    })
    const analysis = bridge.eegAnalysis as unknown as Record<string, unknown>
    expect(Object.keys(analysis).sort()).toEqual([
      'cancelJob',
      'exportResult',
      'getJob',
      'getRun',
      'getRuntimeStatus',
      'getSourceInfo',
      'listJobs',
      'listRuns',
      'loadResult',
      'onJobEvent',
      'preview',
      'retryJob',
      'runFoundationTool',
      'saveReport',
      'startJob'
    ])
    const names = Object.keys(analysis).join(' ').toLowerCase()
    for (const forbidden of ['url', 'token', 'invoke', 'spawn', 'websocket', 'shell', 'exec']) {
      expect(names).not.toContain(forbidden)
    }
    expect(INVOKE_CHANNELS).toContain(IPC.eegAnalysisPreview)
    expect(INVOKE_CHANNELS).toContain(IPC.eegAnalysisStartJob)
    expect(INVOKE_CHANNELS).toContain(IPC.eegAnalysisLoadResult)
    expect(EVENT_CHANNELS).toContain(IPC.eegAnalysisJobEvent)
  })
})

describe('local EEG pattern security boundary', () => {
  it('keeps fixed pattern bridge methods and allowlisted channels without raw command, path or spawn surface', () => {
    const bridge = createMiaBridge({
      invoke: async () => ({ ok: true, data: null }),
      on: () => () => {},
      getPathForFile: () => ''
    })
    const eeg = bridge.eeg as unknown as Record<string, unknown>
    expect(Object.isFrozen(bridge.eeg)).toBe(true)
    for (const method of [
      'detectPatterns',
      'cancelPatternSearch',
      'getFileFingerprint',
      'onPatternEvent'
    ]) {
      expect(typeof eeg[method]).toBe('function')
    }
    expect(INVOKE_CHANNELS).toContain(IPC.eegPatternDetect)
    expect(INVOKE_CHANNELS).toContain(IPC.eegPatternCancel)
    expect(INVOKE_CHANNELS).toContain(IPC.eegPatternFingerprint)
    expect(EVENT_CHANNELS).toContain(IPC.eegPatternEvent)
    expect(INVOKE_CHANNELS).toContain(IPC.openspecAcceptanceRecords)
    expect(INVOKE_CHANNELS).toContain(IPC.openspecReadAcceptanceRecord)
    expect(INVOKE_CHANNELS).toContain(IPC.openspecReviewOverview)
    expect(INVOKE_CHANNELS).toContain(IPC.openspecReadReviewReport)
    expect(INVOKE_CHANNELS).toContain(IPC.openspecSetReviewDecision)
    expect(INVOKE_CHANNELS).toContain(IPC.openspecAcceptAllAcceptanceItems)
    for (const forbidden of [
      'eeg:pattern-spawn',
      'eeg:pattern-exec',
      'eeg:pattern-token',
      'eeg:pattern-url',
      'eeg:pattern-arbitrary'
    ]) {
      expect(INVOKE_CHANNELS).not.toContain(forbidden)
      expect(EVENT_CHANNELS).not.toContain(forbidden)
    }
  })
})

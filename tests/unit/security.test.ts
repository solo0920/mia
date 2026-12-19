import { describe, expect, it, vi } from 'vitest'
import { pathToFileURL } from 'node:url'
import {
  buildCsp,
  installNavigationGuards,
  isAllowedAppUrl,
  isExternalUrl,
  type NavigationGuardTarget
} from '../../src/main/security'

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

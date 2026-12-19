import { describe, expect, it } from 'vitest'
import { compareVersions, isNewerVersion, parseVersion } from '../../src/main/update/semver'

describe('semver comparison', () => {
  it('compares numeric parts correctly', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0)
    expect(compareVersions('0.9.9', '0.10.0')).toBeLessThan(0)
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
    expect(compareVersions('v0.2.0', '0.1.9')).toBeGreaterThan(0)
    expect(compareVersions('1.2.3', '1.2')).toBeGreaterThan(0)
    expect(compareVersions('1.2.0', '1.2')).toBe(0)
    expect(compareVersions('2.0.0', '1.99.99')).toBeGreaterThan(0)
    expect(isNewerVersion('0.2.0', '0.1.0')).toBe(true)
    expect(isNewerVersion('0.1.0', '0.1.0')).toBe(false)
    expect(isNewerVersion('0.0.9', '0.1.0')).toBe(false)
  })

  it('treats pre-releases as lower than the corresponding release', () => {
    expect(compareVersions('1.0.0', '1.0.0-beta.1')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBeLessThan(0)
    expect(compareVersions('1.0.0-alpha', '1.0.0-beta')).toBeLessThan(0)
    expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.10')).toBeLessThan(0)
    expect(compareVersions('1.0.0-1', '1.0.0-alpha')).toBeLessThan(0)
    expect(compareVersions('1.0.0-beta', '1.0.0-beta')).toBe(0)
    // Build metadata is ignored.
    expect(compareVersions('1.0.0+build.5', '1.0.0+build.6')).toBe(0)
  })

  it('rejects malformed versions', () => {
    for (const bad of ['', 'latest', '1.x.0', '1.2.3.4', '1..2', 'v', '1.0.0-']) {
      expect(parseVersion(bad)).toBeNull()
    }
    expect(() => compareVersions('bad', '1.0.0')).toThrow(/版本格式無效/)
    expect(() => compareVersions('1.0.0', 'bad')).toThrow(/版本格式無效/)
  })
})

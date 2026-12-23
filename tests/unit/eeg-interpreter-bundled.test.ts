import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolvePython } from '../../src/main/eeg/interpreter'

function makeExe(dir: string, relativePath: string): string {
  const file = join(dir, ...relativePath.split('/'))
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, '#!/bin/sh\nexit 0\n')
  chmodSync(file, 0o755)
  return file
}

describe('resolvePython bundled runtime', () => {
  it('prefers the bundled resources/python runtime over workspace .venv and PATH', () => {
    const resources = mkdtempSync(join(tmpdir(), 'mia-bundled-resources-'))
    const workspace = mkdtempSync(join(tmpdir(), 'mia-bundled-workspace-'))
    const bin = mkdtempSync(join(tmpdir(), 'mia-bundled-bin-'))
    const bundled = makeExe(resources, 'python/bin/python3')
    makeExe(workspace, '.venv/bin/python')
    makeExe(bin, 'python3')
    const res = resolvePython({
      configuredPath: null,
      env: { PATH: bin },
      projectRoot: resources,
      venvRoots: [workspace],
      platform: 'linux'
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.path).toBe(bundled)
      expect(res.source).toBe('bundled')
    }
  })

  it('keeps explicit setting and env higher priority than bundled runtime', () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-bundled-root-'))
    makeExe(root, 'python/bin/python3')
    const configured = makeExe(root, 'custom/python')
    const envPy = makeExe(root, 'env/python')
    const setting = resolvePython({
      configuredPath: configured,
      env: { MIA_PYTHON: envPy },
      projectRoot: root,
      platform: 'linux'
    })
    expect(setting.ok && setting.source).toBe('setting')
    const env = resolvePython({
      configuredPath: null,
      env: { MIA_PYTHON: envPy },
      projectRoot: root,
      platform: 'linux'
    })
    expect(env.ok && env.source).toBe('env')
  })

  it('supports explicit bundledPythonPath and MIA_BUNDLED_PYTHON', () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-bundled-explicit-'))
    const explicit = makeExe(root, 'custom-runtime/python3')
    const res = resolvePython({
      configuredPath: null,
      env: {},
      projectRoot: root,
      platform: 'linux',
      bundledPythonPath: explicit
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.path).toBe(explicit)
      expect(res.source).toBe('bundled')
    }
    const viaEnv = resolvePython({
      configuredPath: null,
      env: { MIA_BUNDLED_PYTHON: explicit },
      projectRoot: mkdtempSync(join(tmpdir(), 'mia-bundled-env-')),
      platform: 'linux'
    })
    expect(viaEnv.ok).toBe(true)
    if (viaEnv.ok) expect(viaEnv.source).toBe('bundled')
  })
})

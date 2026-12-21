import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolvePython, venvPythonPath } from '../../src/main/eeg/interpreter'

function makeExe(dir: string, relativePath: string): string {
  const parts = relativePath.split('/')
  const file = join(dir, ...parts)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, '#!/bin/sh\nexit 0\n')
  chmodSync(file, 0o755)
  return file
}

describe('venvPythonPath', () => {
  it('uses bin/python on POSIX and Scripts/python.exe on Windows', () => {
    expect(venvPythonPath('/opt/mia', 'linux')).toBe('/opt/mia/.venv/bin/python')
    expect(venvPythonPath('/opt/mia', 'darwin')).toBe('/opt/mia/.venv/bin/python')
    expect(venvPythonPath('C:\\mia', 'win32')).toBe('C:\\mia\\.venv\\Scripts\\python.exe')
  })
})

describe('resolvePython', () => {
  it('prefers the configured pythonPath over env, .venv and PATH', () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-py-root-'))
    const bin = mkdtempSync(join(tmpdir(), 'mia-py-bin-'))
    const configured = makeExe(root, 'custom/python')
    const envPy = makeExe(root, 'envpy/python3')
    const venv = makeExe(root, '.venv/bin/python')
    const pathPy = makeExe(bin, 'python3')
    const res = resolvePython({
      configuredPath: configured,
      env: { MIA_PYTHON: envPy, PATH: bin },
      projectRoot: root,
      platform: 'linux'
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.path).toBe(configured)
      expect(res.source).toBe('setting')
      expect(res.skipped).toEqual([])
    }
    expect(venv).toContain('.venv')
    expect(pathPy).toContain('python3')
  })

  it('uses MIA_PYTHON when pythonPath is null or empty', () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-py-root-'))
    const envPy = makeExe(root, 'env/python')
    makeExe(root, '.venv/bin/python')
    for (const configuredPath of [null, '', '   ']) {
      const res = resolvePython({
        configuredPath,
        env: { MIA_PYTHON: envPy, PATH: '' },
        projectRoot: root,
        platform: 'linux'
      })
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.path).toBe(envPy)
        expect(res.source).toBe('env')
      }
    }
  })

  it('falls back to the project .venv and then PATH', () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-py-root-'))
    const venv = makeExe(root, '.venv/bin/python')
    const resVenv = resolvePython({ configuredPath: null, env: {}, projectRoot: root, platform: 'linux' })
    expect(resVenv.ok).toBe(true)
    if (resVenv.ok) {
      expect(resVenv.path).toBe(venv)
      expect(resVenv.source).toBe('.venv')
    }

    const root2 = mkdtempSync(join(tmpdir(), 'mia-py-root2-'))
    const bin1 = mkdtempSync(join(tmpdir(), 'mia-py-bin1-'))
    const bin2 = mkdtempSync(join(tmpdir(), 'mia-py-bin2-'))
    const py2 = makeExe(bin2, 'python')
    const resPath = resolvePython({
      configuredPath: null,
      env: { PATH: `${bin1}:${bin2}` },
      projectRoot: root2,
      platform: 'linux'
    })
    expect(resPath.ok).toBe(true)
    if (resPath.ok) {
      expect(resPath.path).toBe(py2)
      expect(resPath.source).toBe('path')
    }
  })

  it('searches additional venvRoots before PATH for packaged workspaces', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'mia-py-resources-'))
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'mia-py-workspace-'))
    const pathBin = mkdtempSync(join(tmpdir(), 'mia-py-bin-'))
    const workspaceVenv = makeExe(workspaceRoot, '.venv/bin/python')
    const pathPy = makeExe(pathBin, 'python3')
    const res = resolvePython({
      configuredPath: null,
      env: { PATH: pathBin },
      projectRoot,
      venvRoots: [workspaceRoot, workspaceRoot],
      platform: 'darwin'
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.path).toBe(workspaceVenv)
      expect(res.source).toBe('.venv')
    }
    expect(pathPy).toContain('python3')
    // Duplicate roots do not produce duplicate skipped/candidate entries.
    if (res.ok) {
      const venvCandidates = res.skipped.filter((item) => item.source === '.venv')
      expect(venvCandidates).toHaveLength(1)
    }
  })

  it('skips missing configured/env candidates and reports them', () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-py-root-'))
    const venv = makeExe(root, '.venv/bin/python')
    const res = resolvePython({
      configuredPath: '/does/not/exist/python',
      env: { MIA_PYTHON: '/also/missing/python', PATH: '' },
      projectRoot: root,
      platform: 'linux'
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.path).toBe(venv)
      expect(res.source).toBe('.venv')
      expect(res.skipped.map((s) => s.source)).toEqual(['setting', 'env'])
      expect(res.skipped[0]?.candidate).toBe('/does/not/exist/python')
    }
  })

  it('rejects non-executable files and directories', () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-py-root-'))
    const notExec = join(root, 'not-exec')
    writeFileSync(notExec, 'plain file')
    const res = resolvePython({
      configuredPath: notExec,
      env: {},
      projectRoot: root,
      platform: 'linux',
      isExecutableFile: (p) => p === notExec
        ? false
        : (() => {
            try {
              require('node:fs').accessSync(p, require('node:fs').constants.X_OK)
              return true
            } catch {
              return false
            }
          })()
    })
    expect(res.ok).toBe(false)
  })

  it('returns a clear error listing attempts when every candidate fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-py-root-'))
    const res = resolvePython({
      configuredPath: '/missing/setting-python',
      env: { PATH: mkdtempSync(join(tmpdir(), 'mia-empty-bin-')) },
      projectRoot: root,
      platform: 'linux'
    })
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.message).toContain('找不到可用的 Python 解譯器')
    expect(res.message).toContain('/missing/setting-python')
    expect(res.message).toContain('MIA_PYTHON')
    expect(res.message).toContain('pip install mne')
    expect(res.skipped[0]?.candidate).toBe('/missing/setting-python')
    expect(res.candidates.length).toBeGreaterThanOrEqual(2)
  })

  it('handles Windows paths and PATH separators', () => {
    const existing = new Set(['C:\\Tools\\Python312\\python.exe'])
    const res = resolvePython({
      configuredPath: null,
      env: { PATH: 'C:\\Windows;"C:\\Tools\\Python312";C:\\Other' },
      projectRoot: 'C:\\mia',
      platform: 'win32',
      isExecutableFile: (p) => existing.has(p)
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.path).toBe('C:\\Tools\\Python312\\python.exe')
      expect(res.source).toBe('path')
    }

    // venv path uses Scripts/python.exe on Windows
    const resVenv = resolvePython({
      configuredPath: null,
      env: {},
      projectRoot: 'C:\\mia',
      platform: 'win32',
      isExecutableFile: (p) => p === 'C:\\mia\\.venv\\Scripts\\python.exe'
    })
    expect(resVenv.ok).toBe(true)
    if (resVenv.ok) {
      expect(resVenv.path).toBe('C:\\mia\\.venv\\Scripts\\python.exe')
      expect(resVenv.source).toBe('.venv')
    }
  })

  it('does not fall back when a strict candidate (engine test) is invalid', () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-py-root-'))
    makeExe(root, '.venv/bin/python')
    const res = resolvePython({
      configuredPath: '/bad/test/python',
      env: {},
      projectRoot: root,
      platform: 'linux',
      strictCandidate: '/bad/test/python'
    })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.message).toContain('/bad/test/python')
  })

  it('deduplicates identical candidates', () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-py-root-'))
    const venv = makeExe(root, '.venv/bin/python')
    const res = resolvePython({
      configuredPath: venv,
      env: { MIA_PYTHON: venv },
      projectRoot: root,
      platform: 'linux'
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.source).toBe('setting')
      expect(res.skipped).toEqual([])
    }
  })
})

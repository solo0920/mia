import { accessSync, constants, statSync } from 'node:fs'
import path from 'node:path'

export type PythonSource = 'setting' | 'env' | 'bundled' | '.venv' | 'path'

export interface SkippedPythonCandidate {
  source: PythonSource
  candidate: string
  reason: string
}

export type PythonResolution =
  | { ok: true; path: string; source: PythonSource; skipped: SkippedPythonCandidate[] }
  | { ok: false; message: string; skipped: SkippedPythonCandidate[]; candidates: string[] }

export interface ResolvePythonOptions {
  /** Saved settings.pythonPath (may be null). */
  configuredPath: string | null
  /** Environment variables (typically process.env). */
  env: Record<string, string | undefined>
  /** Project root that may contain a `.venv` directory. */
  projectRoot: string
  /** Optional explicit bundled Python interpreter path (packaged resources). */
  bundledPythonPath?: string | null
  /**
   * Additional workspace roots to search for `.venv` before falling back to
   * PATH. Used by the packaged app to reuse the workspace's dev venv.
   */
  venvRoots?: string[]
  platform?: NodeJS.Platform
  /** Override existence/executable check (for tests). Defaults to fs checks. */
  isExecutableFile?: (candidate: string) => boolean
  /**
   * When set, only this interpreter is considered. Used by "test engine" so a
   * broken explicit path fails instead of silently falling back.
   */
  strictCandidate?: string | null
}

function defaultIsExecutableFile(platform: NodeJS.Platform): (candidate: string) => boolean {
  return (candidate: string): boolean => {
    try {
      const stat = statSync(candidate)
      if (!stat.isFile()) return false
      if (platform !== 'win32') accessSync(candidate, constants.X_OK)
      return true
    } catch {
      return false
    }
  }
}

export function venvPythonPath(projectRoot: string, platform: NodeJS.Platform): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const root = platform === 'win32' ? projectRoot.replace(/\//g, '\\') : projectRoot
  return platform === 'win32'
    ? pathApi.join(root, '.venv', 'Scripts', 'python.exe')
    : pathApi.join(root, '.venv', 'bin', 'python')
}

/**
 * Resolve the Python interpreter for the EEG sidecar in priority order:
 *   1. settings.pythonPath
 *   2. MIA_PYTHON environment variable
 *   3. project `.venv` interpreter
 *   4. `python3` / `python` on PATH
 * Non-existent candidates are skipped with a reason; when all fail an
 * explicit error message listing the attempts is returned.
 */
export function resolvePython(options: ResolvePythonOptions): PythonResolution {
  const platform = options.platform ?? process.platform
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const isExecutable = options.isExecutableFile ?? defaultIsExecutableFile(platform)
  const skipped: SkippedPythonCandidate[] = []
  const candidates: string[] = []
  const seen = new Set<string>()
  const normalize = (p: string): string => {
    const trimmed = p.trim()
    // Keep absolute paths as-is; on win32 compare case-insensitively.
    return platform === 'win32' ? trimmed.toLowerCase() : trimmed
  }

  const tryCandidate = (source: PythonSource, raw: string, label: string): { path: string; source: PythonSource } | null => {
    const candidate = raw.trim()
    if (candidate === '') return null
    const key = normalize(candidate)
    if (seen.has(key)) return null
    seen.add(key)
    candidates.push(candidate)
    if (isExecutable(candidate)) return { path: candidate, source }
    skipped.push({ source, candidate, reason: `${label}不存在或不是可執行檔：${candidate}` })
    return null
  }

  if (typeof options.strictCandidate === 'string' && options.strictCandidate.trim() !== '') {
    const strict = options.strictCandidate.trim()
    candidates.push(strict)
    if (isExecutable(strict)) {
      return { ok: true, path: strict, source: 'setting', skipped: [] }
    }
    return {
      ok: false,
      message: `找不到指定的 Python 解譯器：${strict}`,
      skipped: [{ source: 'setting', candidate: strict, reason: '指定的解譯器不存在或不是可執行檔' }],
      candidates
    }
  }

  // 1. Settings pythonPath
  const configured = options.configuredPath?.trim() ?? ''
  if (configured !== '') {
    const hit = tryCandidate('setting', configured, '設定的 Python 解譯器')
    if (hit) return { ok: true, ...hit, skipped }
  }

  // 2. MIA_PYTHON environment variable
  const envPath = options.env['MIA_PYTHON']?.trim() ?? ''
  if (envPath !== '') {
    const hit = tryCandidate('env', envPath, 'MIA_PYTHON 指定的解譯器')
    if (hit) return { ok: true, ...hit, skipped }
  }

  // 2.5 Bundled standalone Python shipped inside packaged resources (no local Python dependency).
  const bundledCandidate =
    options.bundledPythonPath?.trim() ||
    options.env['MIA_BUNDLED_PYTHON']?.trim() ||
    (platform === 'win32'
      ? path.win32.join(options.projectRoot, 'python', 'python.exe')
      : path.posix.join(options.projectRoot, 'python', 'bin', 'python3'))
  if (bundledCandidate !== '' && !seen.has(normalize(bundledCandidate)) && isExecutable(bundledCandidate)) {
    seen.add(normalize(bundledCandidate))
    candidates.push(bundledCandidate)
    return { ok: true, path: bundledCandidate, source: 'bundled', skipped }
  }

  // 3. Project .venv (and additional workspace roots in packaged mode)
  const venvRoots: string[] = [options.projectRoot]
  for (const root of options.venvRoots ?? []) {
    const trimmed = root.trim()
    if (trimmed !== '' && !venvRoots.includes(trimmed)) venvRoots.push(trimmed)
  }
  for (const root of venvRoots) {
    const venv = venvPythonPath(root, platform)
    const label = root === options.projectRoot ? '專案 .venv 解譯器' : '工作區 .venv 解譯器'
    const venvHit = tryCandidate('.venv', venv, label)
    if (venvHit) return { ok: true, ...venvHit, skipped }
  }

  // 4. PATH python3 / python
  const pathVar = options.env['PATH'] ?? options.env['Path'] ?? options.env['path'] ?? ''
  const delimiter = platform === 'win32' ? ';' : ':'
  const names = platform === 'win32' ? ['python3.exe', 'python.exe', 'python3', 'python'] : ['python3', 'python']
  const dirs = pathVar.split(delimiter).map((d) => d.trim()).filter((d) => d !== '')
  for (const name of names) {
    for (const dir of dirs) {
      // Strip surrounding quotes that Windows PATH entries sometimes carry.
      const cleanDir = dir.replace(/^"|"$/g, '')
      const candidate = platform === 'win32' ? path.win32.join(cleanDir, name) : path.posix.join(cleanDir, name)
      const key = normalize(candidate)
      if (seen.has(key)) continue
      // PATH misses are not recorded individually to keep messages readable.
      seen.add(key)
      candidates.push(candidate)
      if (isExecutable(candidate)) {
        return { ok: true, path: candidate, source: 'path', skipped }
      }
    }
  }

  const skippedNote =
    skipped.length > 0 ? `已嘗試並略過：${skipped.map((s) => `${s.candidate}（${s.reason}）`).join('；')}。` : ''
  return {
    ok: false,
    message:
      `找不到可用的 Python 解譯器。${skippedNote}` +
      '請安裝 Python 3 與 MNE（pip install mne），或在「設定 > EEG 引擎」指定 Python 解譯器路徑（亦可設定環境變數 MIA_PYTHON）。',
    skipped,
    candidates
  }
}

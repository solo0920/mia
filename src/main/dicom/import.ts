import { readdirSync, statSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import type { DicomImportError, DicomImportResult } from '../../shared/types'

export const MAX_IMPORT_FILES = 5000
export const MAX_SCAN_DEPTH = 8

export function hasDicomMagic(buffer: Buffer): boolean {
  return (
    buffer.length >= 132 &&
    buffer[128] === 0x44 && // D
    buffer[129] === 0x49 && // I
    buffer[130] === 0x43 && // C
    buffer[131] === 0x4d // M
  )
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export interface ScanOptions {
  maxFiles?: number
  maxDepth?: number
}

export interface ScanResult {
  /** Files selected explicitly or discovered inside directories, in scan order. */
  files: string[]
  /** Subset of `files` discovered while walking a directory. */
  directoryFiles: Set<string>
  errors: DicomImportError[]
  truncated: boolean
}

/**
 * Resolve user-selected files and folders into a bounded list of candidate
 * files. Directories are walked recursively up to `maxDepth`; the total number
 * of files is capped at `maxFiles`. Unreadable inputs become error entries
 * without aborting the rest of the import.
 */
export function collectImportTargets(paths: string[], options: ScanOptions = {}): ScanResult {
  const maxFiles = options.maxFiles ?? MAX_IMPORT_FILES
  const maxDepth = options.maxDepth ?? MAX_SCAN_DEPTH
  const files: string[] = []
  const directoryFiles = new Set<string>()
  const errors: DicomImportError[] = []
  let truncated = false

  const addFile = (file: string, fromDirectory: boolean): void => {
    if (files.length >= maxFiles) {
      truncated = true
      return
    }
    files.push(file)
    if (fromDirectory) directoryFiles.add(file)
  }

  const walk = (dir: string, depth: number): void => {
    if (truncated || depth > maxDepth) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true }) as unknown as Dirent[]
    } catch (err) {
      errors.push({ path: dir, message: `無法讀取資料夾：${(err as Error).message}` })
      return
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)))
    for (const entry of entries) {
      if (truncated) return
      const full = join(dir, String(entry.name))
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (entry.isFile()) addFile(full, true)
    }
  }

  for (const input of paths) {
    if (typeof input !== 'string' || input.trim() === '') {
      errors.push({ path: String(input), message: '路徑無效' })
      continue
    }
    if (isDirectory(input)) {
      walk(input, 0)
    } else if (isFile(input)) {
      addFile(input, false)
    } else {
      errors.push({ path: input, message: '路徑不存在或不是檔案／資料夾' })
    }
  }
  if (truncated) {
    errors.push({ path: paths.join(', '), message: `檔案數量超過上限 ${maxFiles}，已停止掃描` })
  }
  return { files, directoryFiles, errors, truncated }
}

/** Human readable import summary, e.g. 「成功匯入 3 筆，1 筆失敗」. */
export function formatImportSummary(result: Pick<DicomImportResult, 'imported' | 'errors'>): string {
  const okCount = result.imported.length
  const errCount = result.errors.length
  if (errCount === 0) return `成功匯入 ${okCount} 筆`
  return `成功匯入 ${okCount} 筆，${errCount} 筆失敗`
}

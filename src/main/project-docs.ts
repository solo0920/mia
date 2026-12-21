import { lstatSync, readdirSync } from 'node:fs'
import { basename, join, sep } from 'node:path'
import type { ProjectDoc } from '../shared/types'

const MAX_DOCS = 200
const MAX_DEPTH = 6
const DOC_FILE = /\.(md|markdown|txt)$/i

function toPosix(value: string): string {
  return value.split(sep).join('/')
}

function isFile(absPath: string): boolean {
  try {
    return lstatSync(absPath).isFile()
  } catch {
    return false
  }
}

function walkMarkdown(rootDir: string, absDir: string, relDir: string, depth: number, docs: ProjectDoc[], seen: Set<string>): void {
  if (depth > MAX_DEPTH || docs.length >= MAX_DOCS) return
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(absDir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (docs.length >= MAX_DOCS) return
    const absPath = join(absDir, entry.name)
    const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`
    if (entry.isDirectory()) {
      walkMarkdown(rootDir, absPath, relPath, depth + 1, docs, seen)
      continue
    }
    if (!entry.isFile() || !DOC_FILE.test(entry.name)) continue
    let stats: ReturnType<typeof lstatSync>
    try {
      stats = lstatSync(absPath)
    } catch {
      continue
    }
    if (!stats.isFile()) continue
    const posixPath = toPosix(relPath)
    if (seen.has(posixPath)) continue
    seen.add(posixPath)
    docs.push({ path: posixPath, name: basename(posixPath) })
  }
}

/**
 * List project-related documentation files relative to the given root:
 * README.md, updates/README.md and openspec/specs/**\/*.md.
 */
export function listProjectDocs(rootDir: string): ProjectDoc[] {
  const docs: ProjectDoc[] = []
  const seen = new Set<string>()

  for (const fixed of ['README.md', 'updates/README.md']) {
    const absPath = join(rootDir, ...fixed.split('/'))
    if (!isFile(absPath) || seen.has(fixed)) continue
    seen.add(fixed)
    docs.push({ path: fixed, name: basename(fixed) })
  }

  walkMarkdown(rootDir, join(rootDir, 'openspec', 'specs'), 'openspec/specs', 0, docs, seen)
  return docs
}

/** Resolve a listed documentation path to an absolute path, rejecting traversal. */
export function resolveProjectDoc(rootDir: string, relativePath: string): string | null {
  if (typeof relativePath !== 'string') return null
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (normalized === '' || normalized.split('/').includes('..')) return null
  const match = listProjectDocs(rootDir).find((doc) => doc.path === normalized)
  if (!match) return null
  return join(rootDir, ...normalized.split('/'))
}

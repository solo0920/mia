import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  OpenSpecReviewDecision,
  OpenSpecReviewHistoryEntry,
  OpenSpecReviewKind,
  OpenSpecReviewRisk
} from '../../shared/types'

export const MAX_REVIEW_SIDECAR_BYTES = 256 * 1024
export const MAX_REVIEW_REPORT_BYTES = 2 * 1024 * 1024
export const MAX_REVIEW_ITEMS = 100
export const MAX_REVIEW_DECISION_NOTE = 2000
const MAX_REVIEW_SCAN_DEPTH = 4
const REVIEW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const REVIEW_DECISIONS: readonly OpenSpecReviewDecision[] = [
  'approved',
  'changes_requested',
  'deferred'
]
const REVIEW_KINDS: readonly OpenSpecReviewKind[] = ['report', 'spec']
const REVIEW_RISKS: readonly OpenSpecReviewRisk[] = ['none', 'info', 'warning', 'high']

export interface ScannedReviewItem {
  id: string
  kind: OpenSpecReviewKind
  title: string
  summary: string
  risk: OpenSpecReviewRisk
  requiresDecision: boolean
  reportPath: string
  reportName: string
  sidecarPath: string
  contentHash: string | null
  branch: string | null
  commit: string | null
  worktree: string | null
  error?: string
}

interface ReviewDecisionState {
  version: 1
  workspaces: Record<string, Record<string, OpenSpecReviewHistoryEntry[]>>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sha256Bytes(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex')
}

function isSafeRelativePath(value: string): boolean {
  if (value === '' || value.length > 1024 || value.startsWith('/') || value.includes('\u0000')) {
    return false
  }
  const normalized = value.replace(/\\/g, '/')
  if (normalized.startsWith('/') || normalized.split('/').some((part) => part === '..' || part === '')) {
    return false
  }
  return true
}

function isValidDecision(value: unknown): value is OpenSpecReviewDecision {
  return typeof value === 'string' && (REVIEW_DECISIONS as readonly string[]).includes(value)
}

function shortOptionalString(
  value: unknown,
  maxLength: number
): string | null | 'invalid' {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') return 'invalid'
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (trimmed.length > maxLength) return 'invalid'
  return trimmed
}

async function walkReviewSidecars(
  rootReal: string,
  reviewsRoot: string,
  depth: number,
  out: string[],
  seen: Set<string>
): Promise<void> {
  if (depth > MAX_REVIEW_SCAN_DEPTH || out.length >= MAX_REVIEW_ITEMS * 2) return
  let entries
  try {
    entries = await readdir(reviewsRoot, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (entry.isSymbolicLink()) continue
    const full = path.join(reviewsRoot, entry.name)
    if (entry.isDirectory()) {
      await walkReviewSidecars(rootReal, full, depth + 1, out, seen)
      continue
    }
    if (!entry.isFile() || entry.name !== 'review.json') continue
    if (!full.startsWith(`${rootReal}${path.sep}`)) continue
    if (seen.has(full)) continue
    seen.add(full)
    out.push(full)
  }
}

export async function scanReviewSidecars(rootReal: string): Promise<ScannedReviewItem[]> {
  const reviewsRoot = path.join(rootReal, 'openspec', 'reviews')
  const reviewsStat = await lstat(reviewsRoot).catch(() => null)
  if (!reviewsStat || reviewsStat.isSymbolicLink() || !reviewsStat.isDirectory()) return []

  const sidecarPaths: string[] = []
  await walkReviewSidecars(rootReal, reviewsRoot, 0, sidecarPaths, new Set())
  const byId = new Map<string, ScannedReviewItem>()
  for (const sidecarAbs of sidecarPaths.slice(0, MAX_REVIEW_ITEMS)) {
    const stat = await lstat(sidecarAbs).catch(() => null)
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue
    if (stat.size > MAX_REVIEW_SIDECAR_BYTES) continue
    let parsed: unknown
    let sidecarBytes: Buffer
    try {
      sidecarBytes = await readFile(sidecarAbs)
      parsed = JSON.parse(sidecarBytes.toString('utf8'))
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue
    if (parsed.schemaVersion !== 1) continue
    const id = typeof parsed.id === 'string' ? parsed.id.trim() : ''
    if (!REVIEW_ID_RE.test(id) || byId.has(id)) continue
    const kind = typeof parsed.kind === 'string' && (REVIEW_KINDS as readonly string[]).includes(parsed.kind)
      ? (parsed.kind as OpenSpecReviewKind)
      : null
    const title = typeof parsed.title === 'string' ? parsed.title.trim() : ''
    if (!kind || title === '' || title.length > 200) continue
    const rawSummary = parsed.summary
    if (rawSummary !== undefined && typeof rawSummary !== 'string') continue
    const summary = typeof rawSummary === 'string' ? rawSummary.trim().slice(0, 600) : ''
    const rawRisk = parsed.risk ?? 'none'
    if (typeof rawRisk !== 'string' || !(REVIEW_RISKS as readonly string[]).includes(rawRisk)) continue
    const risk = rawRisk as OpenSpecReviewRisk
    const requiresDecision = parsed.requiresDecision === undefined ? true : parsed.requiresDecision
    if (typeof requiresDecision !== 'boolean') continue
    const rawReport = typeof parsed.report === 'string' ? parsed.report.trim() : ''
    if (!isSafeRelativePath(rawReport)) continue
    const reportPath = rawReport.replace(/\\/g, '/').replace(/^\.\//, '')
    const branch = shortOptionalString(parsed.branch, 200)
    const commit = shortOptionalString(parsed.commit, 128)
    const worktree = shortOptionalString(parsed.worktree, 1024)
    if (branch === 'invalid' || commit === 'invalid' || worktree === 'invalid') continue
    const sidecarPath = path.relative(rootReal, sidecarAbs).split(path.sep).join('/')
    const reportAbs = path.resolve(rootReal, ...reportPath.split('/'))
    let reportError: string | undefined
    let reportBytes: Buffer | null = null
    if (!reportAbs.startsWith(`${rootReal}${path.sep}`)) {
      reportError = '無效的報告路徑'
    } else {
      const reportStat = await lstat(reportAbs).catch(() => null)
      const reportReal = await realpath(reportAbs).catch(() => null)
      if (!reportStat || reportStat.isSymbolicLink() || !reportStat.isFile()) {
        reportError = `找不到報告文件：${reportPath}`
      } else if (!reportReal || !reportReal.startsWith(`${rootReal}${path.sep}`)) {
        reportError = '無效的報告路徑'
      } else if (reportStat.size > MAX_REVIEW_REPORT_BYTES) {
        reportError = '報告文件過大'
      } else {
        try {
          reportBytes = await readFile(reportAbs)
        } catch {
          reportError = `無法讀取報告文件：${reportPath}`
        }
      }
    }
    const contentHash =
      reportBytes !== null
        ? sha256Bytes(
            JSON.stringify({
              sidecar: sha256Bytes(sidecarBytes),
              report: sha256Bytes(reportBytes)
            })
          )
        : null
    const item: ScannedReviewItem = {
      id,
      kind,
      title,
      summary,
      risk,
      requiresDecision,
      reportPath,
      reportName: path.posix.basename(reportPath),
      sidecarPath,
      contentHash,
      branch,
      commit,
      worktree,
      ...(reportError ? { error: reportError } : {})
    }
    byId.set(id, item)
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'))
}

export async function readReviewReportContent(
  rootReal: string,
  item: ScannedReviewItem
): Promise<{ content: string; hash: string }> {
  if (item.error || !item.contentHash) {
    throw new Error(item.error ?? 'REVIEW_REPORT_INVALID')
  }
  const reportAbs = path.resolve(rootReal, ...item.reportPath.split('/'))
  if (!reportAbs.startsWith(`${rootReal}${path.sep}`)) throw new Error('INVALID_REVIEW_REPORT_PATH')
  const stat = await lstat(reportAbs).catch(() => null)
  const reportReal = await realpath(reportAbs).catch(() => null)
  if (
    !stat ||
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    !reportReal ||
    !reportReal.startsWith(`${rootReal}${path.sep}`)
  ) {
    throw new Error('REVIEW_REPORT_NOT_FOUND')
  }
  if (stat.size > MAX_REVIEW_REPORT_BYTES) throw new Error('REVIEW_REPORT_TOO_LARGE')
  const content = await readFile(reportAbs, 'utf8')
  return {
    content,
    hash: sha256Bytes(
      JSON.stringify({
        sidecar: sha256Bytes(await readFile(path.resolve(rootReal, ...item.sidecarPath.split('/')))),
        report: sha256Bytes(Buffer.from(content, 'utf8'))
      })
    )
  }
}

export function isReviewDecision(value: unknown): value is OpenSpecReviewDecision {
  return isValidDecision(value)
}

export class ReviewDecisionStore {
  private readonly statePath: string | null
  private loadPromise: Promise<void> | null = null
  private state: ReviewDecisionState = { version: 1, workspaces: {} }
  private lock: Promise<void> = Promise.resolve()

  constructor(statePath?: string | null) {
    this.statePath = statePath ? path.resolve(statePath) : null
  }

  private async loadFromDisk(): Promise<void> {
    if (!this.statePath) return
    try {
      const raw = JSON.parse(await readFile(this.statePath, 'utf8')) as unknown
      if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.workspaces)) return
      const workspaces: Record<string, Record<string, OpenSpecReviewHistoryEntry[]>> = {}
      for (const [workspaceKey, itemMap] of Object.entries(raw.workspaces)) {
        if (!isRecord(itemMap)) continue
        const items: Record<string, OpenSpecReviewHistoryEntry[]> = {}
        for (const [itemId, history] of Object.entries(itemMap)) {
          if (!Array.isArray(history)) continue
          const clean: OpenSpecReviewHistoryEntry[] = []
          for (const entry of history) {
            if (
              !isRecord(entry) ||
              !isReviewDecision(entry.decision) ||
              typeof entry.note !== 'string' ||
              typeof entry.decidedAt !== 'string' ||
              typeof entry.contentHash !== 'string'
            ) {
              continue
            }
            clean.push({
              decision: entry.decision,
              note: entry.note.slice(0, MAX_REVIEW_DECISION_NOTE),
              decidedAt: entry.decidedAt,
              contentHash: entry.contentHash
            })
          }
          if (clean.length > 0) items[itemId] = clean
        }
        if (Object.keys(items).length > 0) workspaces[workspaceKey] = items
      }
      this.state = { version: 1, workspaces }
    } catch {
      /* ignore corrupt review decision state; items stay pending */
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loadPromise) this.loadPromise = this.loadFromDisk()
    await this.loadPromise
  }

  async historyFor(workspaceKey: string, itemId: string): Promise<OpenSpecReviewHistoryEntry[]> {
    await this.ensureLoaded()
    await this.lock
    const history = this.state.workspaces[workspaceKey]?.[itemId] ?? []
    return history.slice().reverse()
  }

  async record(
    workspaceKey: string,
    itemId: string,
    entry: OpenSpecReviewHistoryEntry
  ): Promise<void> {
    await this.ensureLoaded()
    const run = async (): Promise<void> => {
      const workspace = this.state.workspaces[workspaceKey] ?? {}
      const history = [...(workspace[itemId] ?? []), { ...entry }]
      const nextState: ReviewDecisionState = {
        version: 1,
        workspaces: {
          ...this.state.workspaces,
          [workspaceKey]: { ...workspace, [itemId]: history }
        }
      }
      if (this.statePath) {
        await mkdir(path.dirname(this.statePath), { recursive: true })
        const tmp = `${this.statePath}.mia-tmp-${process.pid}-${Date.now()}`
        await writeFile(tmp, JSON.stringify(nextState, null, 2) + '\n', 'utf8')
        await rename(tmp, this.statePath)
      }
      this.state = nextState
    }
    const next = this.lock.then(run, run)
    this.lock = next.then(
      () => undefined,
      () => undefined
    )
    await next
  }
}

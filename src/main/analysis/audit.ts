import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { sanitizeAnalysisMessage } from '../../shared/analysis'

export interface AuditEntry {
  timestamp: string
  event: string
  [key: string]: unknown
}

export interface AnalysisAuditLoggerOptions {
  dataRoot: string
  now?: () => Date
}

const ALLOWED_PAYLOAD_KEYS = new Set([
  'job_id',
  'run_id',
  'recipe_sha256',
  'input_sha256',
  'status',
  'reason',
  'duration_ms',
  'manifest_sha256',
  'artifact_sha256',
  'artifacts',
  'recovered',
  'staging_cleaned',
  'error_code',
  'retry_of',
  'jobId',
  'runId',
  'recipeSha256',
  'inputSha256',
  'manifestSha256',
  'artifactHashes',
  'durationMs',
  'recoveredFrom',
  'cleaned',
  'owner',
  'reason_code'
])

function sanitizePrimitive(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    if (typeof value === 'number' && !Number.isFinite(value)) return null
    return value
  }
  if (typeof value === 'string') return sanitizeAnalysisMessage(value)
  if (Array.isArray(value) && depth < 3) {
    return value
      .slice(0, 100)
      .map((item) => sanitizePrimitive(item, depth + 1))
      .filter((item) => item !== undefined)
  }
  if (typeof value === 'object' && value !== null && depth < 3) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'path' || key === 'absPath' || key === 'filePath') continue
      const safe = sanitizePrimitive(item, depth + 1)
      if (safe !== undefined) out[key] = safe
    }
    return out
  }
  return undefined
}

/**
 * Append-only JSONL audit logger compatible with backend AuditLogger layout:
 * `<dataRoot>/audit/audit-YYYY-MM.jsonl`.
 */
export class AnalysisAuditLogger {
  readonly dataRoot: string
  readonly auditDir: string
  private readonly now: () => Date

  constructor(options: AnalysisAuditLoggerOptions) {
    this.dataRoot = resolve(options.dataRoot)
    this.auditDir = join(this.dataRoot, 'audit')
    this.now = options.now ?? (() => new Date())
  }

  private logPath(when: Date): string {
    const year = when.getUTCFullYear()
    const month = String(when.getUTCMonth() + 1).padStart(2, '0')
    return join(this.auditDir, `audit-${year}-${month}.jsonl`)
  }

  record(event: string, payload: Record<string, unknown>): AuditEntry {
    const when = this.now()
    const entry: AuditEntry = {
      timestamp: when.toISOString(),
      event
    }
    for (const [key, value] of Object.entries(payload)) {
      if (!ALLOWED_PAYLOAD_KEYS.has(key)) continue
      if (value === undefined) continue
      const sanitized = sanitizePrimitive(value)
      if (sanitized !== undefined) entry[key] = sanitized
    }
    try {
      mkdirSync(this.auditDir, { recursive: true })
      appendFileSync(this.logPath(when), `${JSON.stringify(entry)}\n`, 'utf8')
    } catch {
      /* audit failures must not crash main; callers may inspect via list */
    }
    return entry
  }

  listEntries(): AuditEntry[] {
    if (!existsSync(this.auditDir)) return []
    let files: string[] = []
    try {
      files = readdirSync(this.auditDir)
        .filter((name) => /^audit-\d{4}-\d{2}\.jsonl$/.test(name))
        .sort()
    } catch {
      return []
    }
    const entries: AuditEntry[] = []
    for (const file of files) {
      try {
        const raw = readFileSync(join(this.auditDir, file), 'utf8')
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim()) continue
          try {
            const parsed = JSON.parse(line) as AuditEntry
            if (parsed && typeof parsed === 'object' && typeof parsed.event === 'string') {
              entries.push(parsed)
            }
          } catch {
            /* skip malformed line */
          }
        }
      } catch {
        /* skip unreadable file */
      }
    }
    return entries
  }

  private matchesRun(entry: AuditEntry, runId: string, manifestSha256?: string | null): boolean {
    const entryRun = entry.run_id ?? entry.runId
    const entryManifest = entry.manifest_sha256 ?? entry.manifestSha256
    if (manifestSha256 && entryManifest === manifestSha256) return true
    return entryRun === runId
  }

  hasCompletedForRun(runId: string, manifestSha256?: string | null): boolean {
    return this.listEntries().some(
      (entry) =>
        entry.event === 'eeg_analysis_job_completed' && this.matchesRun(entry, runId, manifestSha256)
    )
  }

  hasRecoveredAudit(runId: string, manifestSha256?: string | null): boolean {
    return this.listEntries().some(
      (entry) =>
        entry.event === 'eeg_analysis_job_completed' &&
        entry.recovered === true &&
        this.matchesRun(entry, runId, manifestSha256)
    )
  }
}

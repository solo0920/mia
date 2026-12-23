import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type Dirent,
  type FSWatcher
} from 'node:fs'
import { access, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import {
  createApplyTraceRecorder,
  parseOpenCodeEventLine
} from './apply-trace'
import {
  MAX_REVIEW_DECISION_NOTE,
  ReviewDecisionStore,
  isReviewDecision,
  readReviewReportContent,
  scanReviewSidecars,
  type ScannedReviewItem
} from './reviews'
import type {
  OpenSpecAcceptanceChange,
  OpenSpecAcceptanceDocument,
  OpenSpecAcceptanceItemContent,
  OpenSpecAcceptanceItemRequest,
  OpenSpecAcceptanceLocation,
  OpenSpecAcceptanceOverview,
  OpenSpecAcceptanceRecord,
  OpenSpecAcceptanceRecordDetail,
  OpenSpecAcceptAllAcceptanceItemsInput,
  OpenSpecAcceptAllAcceptanceItemsResult,
  OpenSpecAcceptanceRecordItem,
  OpenSpecAcceptanceRecordSummary,
  OpenSpecAcceptanceRecordsOverview,
  OpenSpecApplyBlocker,
  OpenSpecApplyCheckRecord,
  OpenSpecApplyCheckStatus,
  OpenSpecApplyPreflight,
  OpenSpecApplyRemainingTask,
  OpenSpecApplySpan,
  OpenSpecApplySpanStatus,
  OpenSpecApplyState,
  OpenSpecArchiveResult,
  OpenSpecChangeSummary,
  OpenSpecDocument,
  OpenSpecDocumentInfo,
  OpenSpecDocumentKind,
  OpenSpecOverview,
  OpenSpecReadAcceptanceRecordInput,
  OpenSpecReviewCounts,
  OpenSpecReviewHistoryEntry,
  OpenSpecReviewItem,
  OpenSpecReviewOverview,
  OpenSpecReviewReport,
  OpenSpecReviewReportRequest,
  OpenSpecSetAcceptanceItemInput,
  OpenSpecSetAcceptanceItemNoteInput,
  OpenSpecSetAcceptanceItemNoteResult,
  OpenSpecSetAcceptanceItemResult,
  OpenSpecSetAllTasksInput,
  OpenSpecSetDocumentAcceptanceInput,
  OpenSpecSetDocumentAcceptanceResult,
  OpenSpecSetReviewDecisionInput,
  OpenSpecSetReviewDecisionResult,
  OpenSpecSpecDeltaInfo,
  OpenSpecTask,
  OpenSpecTaskToggleInput,
  OpenSpecTaskToggleResult
} from '../../shared/types'

const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024
const MAX_OVERVIEW_FILES = 400
const MAX_APPLY_CHECKS = 20
const MAX_ACCEPTANCE_LOCATION_FILE_BYTES = 256 * 1024
const MAX_ACCEPTANCE_LOCATION_ENTRIES = 30
const MAX_ACCEPTANCE_ITEM_BYTES = 512 * 1024
const MAX_ACCEPTANCE_NOTE_LENGTH = 4000
const MAX_ACCEPTANCE_HISTORY_RECORDS = 200
const ACCEPTANCE_SETUP_ERROR =
  '缺少或無效的 acceptance-locations.json，需為 [使用者驗收] 任務設定至少 1 個驗收項目'
const ACCEPTANCE_SETUP_BLOCKER = `人工驗收項目尚未設定：${ACCEPTANCE_SETUP_ERROR}`

export class OpenSpecError extends Error {
  readonly code: string
  readonly details?: string

  constructor(message: string, code = 'OPENSPEC_ERROR', details?: string) {
    super(message)
    this.name = 'OpenSpecError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

export interface OpenspecCommandFailure {
  stdout: string
  stderr: string
}

class OpenspecCommandError extends Error {
  readonly stdout: string
  readonly stderr: string

  constructor(message: string, stdout: string, stderr: string) {
    super(message)
    this.name = 'OpenspecCommandError'
    this.stdout = stdout
    this.stderr = stderr
  }
}

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

export function resolveOpenspecRoot(candidates: Array<string | null | undefined>): string | null {
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (!candidate) continue
    const normalized = path.resolve(candidate)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    if (existsSync(path.join(normalized, 'openspec', 'changes'))) return normalized
  }
  return null
}

export function watchOpenSpecWorkspace(
  root: string | null,
  onChange: (event: { changedAt: string }) => void
): () => void {
  if (!root) return () => {}
  const target = path.join(root, 'openspec')
  if (!existsSync(target)) return () => {}
  let closed = false
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let watcher: FSWatcher | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null

  const emit = (): void => {
    if (closed) return
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (!closed) onChange({ changedAt: new Date().toISOString() })
    }, 350)
  }

  const fingerprint = (): string => {
    const digest = createHash('sha256')
    const walk = (dir: string, depth: number): void => {
      if (depth > 8) return
      let entries: Dirent[]
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (entry.name.includes('.mia-tmp')) continue
        const full = path.join(dir, entry.name)
        try {
          const stat = statSync(full)
          digest.update(`${full}\0${stat.size}\0${stat.mtimeMs}\n`)
        } catch {
          continue
        }
        if (entry.isDirectory()) walk(full, depth + 1)
      }
    }
    walk(target, 0)
    return digest.digest('hex')
  }

  try {
    watcher = watch(target, { recursive: true }, (_event, filename) => {
      if (filename && String(filename).includes('.mia-tmp')) return
      emit()
    })
    watcher.on('error', () => {
      /* ignore watcher error; user can still manually refresh */
    })
  } catch {
    // Recursive fs.watch is unavailable on some platforms (notably Linux);
    // fall back to a lightweight mtime/size fingerprint poll.
    let last = fingerprint()
    pollTimer = setInterval(() => {
      const next = fingerprint()
      if (next !== last) {
        last = next
        emit()
      }
    }, 1000)
  }

  return () => {
    closed = true
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    if (watcher) watcher.close()
    if (pollTimer) clearInterval(pollTimer)
  }
}

export async function resolveOpencodeBinary(): Promise<string> {
  const configured =
    process.env.MIA_OPENCODE_BIN?.trim() || process.env.OPENCODE_BIN?.trim() || ''
  if (configured) {
    try {
      await access(configured, fsConstants.X_OK)
      return configured
    } catch {
      throw new OpenSpecError(
        `找不到可執行的 OpenCode CLI：${configured}`,
        'OPENCODE_NOT_FOUND'
      )
    }
  }
  const candidates = [
    path.join(os.homedir(), '.opencode', 'bin', 'opencode'),
    '/opt/homebrew/bin/opencode',
    '/usr/local/bin/opencode',
    path.join(os.homedir(), '.local', 'bin', 'opencode')
  ]
  for (const candidate of candidates) {
    try {
      await access(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      /* try next */
    }
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, 'opencode')
    try {
      await access(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      /* try next */
    }
  }
  throw new OpenSpecError(
    '找不到 OpenCode CLI，請安裝 OpenCode 或設定 MIA_OPENCODE_BIN',
    'OPENCODE_NOT_FOUND'
  )
}

export function buildApplyPrompt(change: string, remainingTasks: string[]): string {
  const lines = [
    `請套用 OpenSpec change「${change}」：先執行 openspec instructions apply --change ${change} --json，並閱讀此 change 的 proposal、design、specs、tasks。依 tasks 順序實作所有未完成的實作任務，每完成一項且驗證通過後才勾選該項；不要擅自擴大變更範圍；遇到規格衝突或阻塞時停止並說明。`,
    '不得勾選、代勾或取消任何標示 [使用者驗收] 的 task；也不要執行 openspec archive。全部實作任務完成後停止，交給使用者人工驗收。',
    `完成實作後確認 openspec/changes/${change}/acceptance-locations.json 存在，且 tasks 中 [使用者驗收] 任務編號（例如 "6.1"）至少對應 1 個實際變更檔案項目；若缺少或為空，依實際變更補齊，不得留空或捏造項目。`
  ]
  if (remainingTasks.length > 0) {
    lines.push('目前未完成的實作 tasks：')
    for (const item of remainingTasks) lines.push(`- ${item}`)
  }
  return lines.join('\n')
}

function buildOpencodeEnv(binary: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.OPENCODE_SESSION_ID
  delete env.OPENCODE_TERMINAL
  const extraPaths = [
    path.dirname(binary),
    path.join(os.homedir(), '.opencode', 'bin'),
    path.join(os.homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]
  env.PATH = [...extraPaths, env.PATH ?? ''].filter(Boolean).join(path.delimiter)
  env.TERM = 'dumb'
  env.NO_COLOR = '1'
  return env
}

const IDLE_APPLY_STATE: OpenSpecApplyState = {
  change: null,
  status: 'idle',
  startedAt: null,
  finishedAt: null,
  message: '',
  outputTail: '',
  cancelling: false,
  trace: {
    sessionId: null,
    model: null,
    spans: [],
    steps: 0,
    toolCalls: 0,
    tokensIn: 0,
    tokensOut: 0,
    elapsedMs: 0
  }
}

function cloneApplyState(state: OpenSpecApplyState): OpenSpecApplyState {
  return {
    ...state,
    ...(state.checks ? { checks: state.checks.map((check) => ({ ...check })) } : {}),
    ...(state.remainingTasks
      ? { remainingTasks: state.remainingTasks.map((task) => ({ ...task })) }
      : {}),
    trace: {
      ...state.trace,
      spans: state.trace.spans.map((span) => ({ ...span }))
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeDependencyNames(value: unknown): string[] {
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
  const names: string[] = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed !== '' && !names.includes(trimmed)) names.push(trimmed)
  }
  return names
}

function extractTaskId(text: string): string | null {
  const match = text.trim().match(/^(\d+(?:\.\d+)+)(?:\s|$)/)
  return match ? match[1] : null
}

function extractTaskErrorFromReport(report: string, taskId: string | null): string | undefined {
  const cleanReport = report.trim()
  if (!cleanReport || !taskId) return undefined
  const lines = cleanReport.split(/\r?\n/)
  const escaped = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`(^|[^0-9.])${escaped}([^0-9.]|$)`)
  const matchingIndexes = lines
    .map((line, index) => (pattern.test(line) ? index : -1))
    .filter((index) => index >= 0)
  if (matchingIndexes.length === 0) return undefined
  const headingIndex = matchingIndexes.find((index) => /^#{1,6}\s/.test(lines[index]?.trim() ?? ''))
  const index = headingIndex ?? matchingIndexes[0]
  const firstLine = lines[index]?.trim() ?? ''
  const collected: string[] = []
  if (/^#{1,6}\s/.test(firstLine)) {
    collected.push(firstLine)
    for (let i = index + 1; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (/^#{1,6}\s/.test(line.trim())) break
      collected.push(line)
    }
  } else {
    collected.push(firstLine)
    for (let i = index + 1; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (line.trim() === '') break
      if (/^#{1,6}\s/.test(line.trim())) break
      if (/^\s*[-*]\s+/.test(line) && !/^\s{2,}/.test(line)) break
      collected.push(line)
    }
  }
  const text = collected.join('\n').trim()
  return text === '' ? undefined : text.slice(0, 1200)
}

function buildRemainingTaskDetails(
  tasks: OpenSpecTask[],
  report: string
): OpenSpecApplyRemainingTask[] {
  return tasks
    .filter((task) => !task.checked && !task.acceptance)
    .map((task) => {
      const id = extractTaskId(task.text)
      const error = extractTaskErrorFromReport(report, id)
      return {
        id,
        text: task.text,
        ...(error ? { error } : {})
      }
    })
}

function parsePersistedRemainingTasks(value: unknown): OpenSpecApplyRemainingTask[] {
  if (!Array.isArray(value)) return []
  const result: OpenSpecApplyRemainingTask[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.text !== 'string') continue
    const id = typeof item.id === 'string' ? item.id : null
    const error = typeof item.error === 'string' && item.error.trim() !== '' ? item.error : undefined
    result.push({ id, text: item.text, ...(error ? { error } : {}) })
  }
  return result
}

function parsePersistedApplyChecks(value: unknown): OpenSpecApplyCheckRecord[] {
  if (!Array.isArray(value)) return []
  const result: OpenSpecApplyCheckRecord[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    if (typeof item.checkedAt !== 'string' || !Number.isFinite(Date.parse(item.checkedAt))) continue
    if (item.status !== 'passed' && item.status !== 'failed') continue
    if (typeof item.message !== 'string' || item.message.trim() === '') continue
    const remainingTaskCount =
      typeof item.remainingTaskCount === 'number' &&
      Number.isFinite(item.remainingTaskCount) &&
      item.remainingTaskCount >= 0
        ? Math.floor(item.remainingTaskCount)
        : undefined
    result.push({
      checkedAt: new Date(item.checkedAt).toISOString(),
      status: item.status,
      message: item.message.trim().slice(0, 500),
      ...(remainingTaskCount !== undefined ? { remainingTaskCount } : {})
    })
  }
  return result.slice(-MAX_APPLY_CHECKS)
}

function extractAgentReportFromOutputTail(outputTail: string): string {
  const lines = outputTail.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim() ?? ''
    if (line.startsWith('> 回覆：')) return line.slice('> 回覆：'.length).trim()
  }
  return ''
}

function eventAssistantText(event: Record<string, unknown>): string {
  if (event.type !== 'text') return ''
  const part = isRecord(event.part) ? event.part : null
  if (!part || typeof part.text !== 'string') return ''
  return part.text.trim()
}

const APPLY_SPAN_KINDS = new Set<OpenSpecApplySpan['kind']>([
  'session',
  'step',
  'tool-read',
  'tool-search',
  'tool-edit',
  'tool-command',
  'tool-task',
  'tool-other',
  'output',
  'verify'
])

const APPLY_SPAN_STATUSES = new Set<OpenSpecApplySpan['status']>([
  'running',
  'completed',
  'failed',
  'cancelled'
])

function parsePersistedSpan(value: unknown): OpenSpecApplySpan | null {
  if (!isRecord(value)) return null
  if (typeof value.id !== 'string' || typeof value.label !== 'string' || typeof value.detail !== 'string') {
    return null
  }
  if (typeof value.kind !== 'string' || !APPLY_SPAN_KINDS.has(value.kind as OpenSpecApplySpan['kind'])) {
    return null
  }
  if (
    typeof value.status !== 'string' ||
    !APPLY_SPAN_STATUSES.has(value.status as OpenSpecApplySpan['status'])
  ) {
    return null
  }
  const startMs =
    typeof value.startMs === 'number' && Number.isFinite(value.startMs) ? value.startMs : 0
  const durationMs =
    typeof value.durationMs === 'number' && Number.isFinite(value.durationMs)
      ? value.durationMs
      : 0
  return {
    id: value.id,
    kind: value.kind as OpenSpecApplySpan['kind'],
    label: value.label,
    detail: value.detail,
    status: value.status as OpenSpecApplySpan['status'],
    startMs,
    durationMs,
    ...(typeof value.tokensIn === 'number' && Number.isFinite(value.tokensIn)
      ? { tokensIn: value.tokensIn }
      : {}),
    ...(typeof value.tokensOut === 'number' && Number.isFinite(value.tokensOut)
      ? { tokensOut: value.tokensOut }
      : {})
  }
}

export async function resolveOpenspecBinary(): Promise<string> {
  const configured = process.env.OPENSPEC_BIN?.trim()
  if (configured) return configured
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'openspec'),
    '/opt/homebrew/bin/openspec',
    '/usr/local/bin/openspec'
  ]
  for (const candidate of candidates) {
    try {
      await access(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      /* try next */
    }
  }
  return 'openspec'
}

function parseStdoutJson(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  const candidates = [trimmed]
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1))
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      /* try next candidate */
    }
  }
  return null
}

function parseErrorEntries(stdout: string): Array<{ code: string; message: string; fix: string }> {
  const record = parseStdoutJson(stdout)
  if (!record || !Array.isArray(record.status)) return []
  const entries: Array<{ code: string; message: string; fix: string }> = []
  for (const raw of record.status) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    const message = typeof item.message === 'string' ? item.message.trim() : ''
    if (!message) continue
    entries.push({
      code: typeof item.code === 'string' ? item.code.trim() : '',
      message,
      fix: typeof item.fix === 'string' ? item.fix.trim() : ''
    })
  }
  return entries
}

function commandErrorDetail(error: unknown, stdout: string, stderr: string): string {
  const entries = parseErrorEntries(stdout)
  if (entries.length > 0) {
    return entries
      .map((entry) => (entry.fix ? `${entry.message}；${entry.fix}` : entry.message))
      .join('；')
      .slice(0, 2000)
  }
  const out = stdout.trim()
  if (out) {
    const record = parseStdoutJson(out)
    if (record) {
      if (typeof record.error === 'string' && record.error.trim()) {
        return record.error.trim().slice(0, 2000)
      }
      if (typeof record.message === 'string' && record.message.trim()) {
        return record.message.trim().slice(0, 2000)
      }
    }
  }
  const err = stderr.trim()
  if (err) return err.slice(0, 2000)
  if (out) return out.slice(0, 2000)
  return error instanceof Error ? error.message : String(error)
}

async function runOpenspec(cwd: string, args: string[], timeout = 120_000): Promise<{ stdout: string; stderr: string }> {
  const binary = await resolveOpenspecBinary()
  return await new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      {
        cwd,
        timeout,
        maxBuffer: 10 * 1024 * 1024,
        encoding: 'utf8',
        env: { ...process.env, TERM: 'dumb', NO_COLOR: '1' }
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? '')
        const err = String(stderr ?? '')
        if (!error) {
          resolve({ stdout: out, stderr: err })
          return
        }
        reject(new OpenspecCommandError(error.message, out, err))
      }
    )
  })
}

function parseTaskLine(line: string): { checked: boolean; text: string; markerIndex: number } | null {
  const standard = /^(\s*)([-*+]|\d+\.)(\s+)\[([ xX])\](?:\s+(.*?))?\s*$/.exec(line)
  if (!standard) return null
  const markerIndex = standard[1].length + standard[2].length + standard[3].length
  return {
    checked: standard[4] === 'x' || standard[4] === 'X',
    text: (standard[5] ?? '').trim(),
    markerIndex
  }
}

/** Parse markdown task lines, skipping fenced code blocks. */
export function scanOpenSpecTasks(content: string): OpenSpecTask[] {
  const lines = content.split(/\r\n|\n|\r/)
  const tasks: OpenSpecTask[] = []
  let fence: { char: string; length: number } | null = null
  for (let index = 0; index < lines.length; index++) {
    const line = index === 0 && lines[index].startsWith('\uFEFF') ? lines[index].slice(1) : lines[index]
    if (fence) {
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line)
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null
      continue
    }
    const opening = /^\s*(`{3,}|~{3,})/.exec(line)
    if (opening) {
      fence = { char: opening[1][0], length: opening[1].length }
      continue
    }
    const parsed = parseTaskLine(line)
    if (!parsed) continue
    tasks.push({
      line: index + 1,
      checked: parsed.checked,
      text: parsed.text,
      acceptance: /^(?:\d+(?:\.\d+)*\s+)?\[使用者驗收\]/.test(parsed.text)
    })
  }
  return tasks
}

function cleanAcceptanceLocationString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.replace(/\s+/g, ' ').trim()
  if (!trimmed || trimmed.length > maxLength) return null
  return trimmed
}

function parseAcceptanceLocationEntries(raw: unknown): OpenSpecAcceptanceLocation[] {
  if (!Array.isArray(raw)) return []
  const entries: OpenSpecAcceptanceLocation[] = []
  for (const item of raw.slice(0, MAX_ACCEPTANCE_LOCATION_ENTRIES)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const locationPath = cleanAcceptanceLocationString(record.path, 512)
    if (!locationPath) continue
    const entry: OpenSpecAcceptanceLocation = {
      label: cleanAcceptanceLocationString(record.label, 200) ?? locationPath,
      path: locationPath
    }
    const symbol = cleanAcceptanceLocationString(record.symbol, 256)
    if (symbol) entry.symbol = symbol
    const note = cleanAcceptanceLocationString(record.note, 600)
    if (note) entry.note = note
    if (
      typeof record.line === 'number' &&
      Number.isInteger(record.line) &&
      record.line > 0 &&
      record.line <= 1000000
    ) {
      entry.line = record.line
    }
    entries.push(entry)
  }
  return entries
}

async function readAcceptanceLocationsMap(
  changeDirAbs: string
): Promise<Record<string, OpenSpecAcceptanceLocation[]> | null> {
  const filePath = path.join(changeDirAbs, 'acceptance-locations.json')
  const stat = await lstat(filePath).catch(() => null)
  if (
    !stat ||
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.size > MAX_ACCEPTANCE_LOCATION_FILE_BYTES
  ) {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(filePath, 'utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const tasksMap = (parsed as Record<string, unknown>).tasks
  if (!tasksMap || typeof tasksMap !== 'object' || Array.isArray(tasksMap)) return null
  const result: Record<string, OpenSpecAcceptanceLocation[]> = {}
  for (const [key, rawEntries] of Object.entries(tasksMap as Record<string, unknown>)) {
    const entries = parseAcceptanceLocationEntries(rawEntries)
    if (entries.length > 0) result[key] = entries
  }
  return Object.keys(result).length > 0 ? result : null
}

function acceptanceTaskNumber(text: string): string | null {
  return /^(\d+(?:\.\d+)*)/.exec(text.trim())?.[1] ?? null
}

function acceptanceItemKey(
  changePrefix: string,
  taskKey: string,
  index: number,
  itemPath: string
): string {
  return `${changePrefix}tasks.md#acceptance-item:${taskKey}:${index}:${itemPath}`
}

function acceptanceItemFingerprint(
  taskKey: string,
  index: number,
  item: OpenSpecAcceptanceLocation
): string {
  return sha256(
    JSON.stringify({
      task: taskKey,
      index,
      label: item.label,
      path: item.path,
      symbol: item.symbol ?? null,
      line: item.line ?? null,
      note: item.note ?? null
    })
  )
}

async function loadAcceptanceLocationsForTasks(
  changeDirAbs: string,
  tasks: OpenSpecTask[]
): Promise<OpenSpecTask[]> {
  if (!tasks.some((task) => task.acceptance)) return tasks
  const locationsMap = await readAcceptanceLocationsMap(changeDirAbs)
  if (!locationsMap) return tasks
  return tasks.map((task) => {
    if (!task.acceptance) return task
    const key = /^(\d+(?:\.\d+)*)/.exec(task.text.trim())?.[1]
    if (!key) return task
    const locations = locationsMap[key]
    return locations && locations.length > 0 ? { ...task, locations } : task
  })
}

function splitLinesPreservingTrailing(content: string): { lines: string[]; trailing: boolean } {
  const trailing = /(?:\r\n|\n|\r)$/.test(content)
  const lines = content.split(/\r\n|\n|\r/)
  if (trailing) lines.pop()
  return { lines, trailing }
}

function replaceTaskCheckbox(content: string, lineNumber: number, checked: boolean): string {
  const newline = content.includes('\r\n') ? '\r\n' : '\n'
  const { lines, trailing } = splitLinesPreservingTrailing(content)
  const index = lineNumber - 1
  if (index < 0 || index >= lines.length) {
    throw new OpenSpecError('任務行不存在', 'TASK_NOT_FOUND')
  }
  const line = lines[index]
  const parsed = parseTaskLine(line)
  if (!parsed) throw new OpenSpecError('目標行不是可互動的任務', 'TASK_NOT_FOUND')
  const replacement = checked ? 'x' : ' '
  lines[index] = `${line.slice(0, parsed.markerIndex)}[${replacement}]${line.slice(parsed.markerIndex + 3)}`
  return lines.join(newline) + (trailing ? newline : '')
}

function replaceAllTaskCheckboxes(content: string, checked: boolean): string {
  const newline = content.includes('\r\n') ? '\r\n' : '\n'
  const { lines, trailing } = splitLinesPreservingTrailing(content)
  let activeFence: { char: string; length: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const line = i === 0 && raw.startsWith('\uFEFF') ? raw.slice(1) : raw
    if (activeFence) {
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line)
      if (close && close[1][0] === activeFence.char && close[1].length >= activeFence.length) activeFence = null
      continue
    }
    const opening = /^\s*(`{3,}|~{3,})/.exec(line)
    if (opening) {
      activeFence = { char: opening[1][0], length: opening[1].length }
      continue
    }
    const parsed = parseTaskLine(raw)
    if (!parsed) continue
    // Bulk completion must never check/uncheck manual acceptance tasks.
    if (/^(?:\d+(?:\.\d+)*\s+)?\[使用者驗收\]/.test(parsed.text)) continue
    lines[i] = `${raw.slice(0, parsed.markerIndex)}[${checked ? 'x' : ' '}]${raw.slice(parsed.markerIndex + 3)}`
  }
  return lines.join(newline) + (trailing ? newline : '')
}

function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_>#-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractSummary(proposal: string | null): string {
  if (!proposal) return ''
  const lines = proposal.split(/\r\n|\n|\r/)
  let afterWhy = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^##\s+Why/i.test(trimmed)) {
      afterWhy = true
      continue
    }
    if (afterWhy && /^##\s+/.test(trimmed)) break
    if (afterWhy && trimmed && !trimmed.startsWith('#')) {
      const clean = stripMarkdown(trimmed)
      if (clean) return clean.length > 180 ? `${clean.slice(0, 177)}…` : clean
    }
  }
  const firstParagraph = lines.find((line) => {
    const trimmed = line.trim()
    return trimmed !== '' && !trimmed.startsWith('#') && !trimmed.startsWith('```')
  })
  const clean = stripMarkdown(firstParagraph ?? '')
  return clean.length > 180 ? `${clean.slice(0, 177)}…` : clean
}

function docKindFromName(name: string, relPath: string): OpenSpecDocumentKind {
  if (name === 'proposal.md') return 'proposal'
  if (name === 'design.md') return 'design'
  if (name === 'tasks.md') return 'tasks'
  if (relPath.split('/').includes('specs')) return 'spec'
  return 'other'
}

function docTitle(info: { name: string; path: string; kind: OpenSpecDocumentKind }): string {
  if (info.kind === 'proposal') return 'Proposal'
  if (info.kind === 'design') return 'Design'
  if (info.kind === 'tasks') return 'Tasks'
  if (info.kind === 'spec') {
    const normalized = info.path.replace(/\\/g, '/')
    const idx = normalized.indexOf('/specs/')
    if (idx >= 0) {
      const rest = normalized.slice(idx + '/specs/'.length)
      const slash = rest.indexOf('/')
      return slash > 0 ? `Spec · ${rest.slice(0, slash)}` : 'Spec'
    }
    return 'Spec'
  }
  return info.name
}

function sortDocumentInfos(docs: OpenSpecDocumentInfo[]): OpenSpecDocumentInfo[] {
  const order: Record<OpenSpecDocumentKind, number> = {
    proposal: 0,
    design: 1,
    tasks: 2,
    spec: 3,
    other: 4
  }
  return docs.sort(
    (a, b) => order[a.kind] - order[b.kind] || a.path.localeCompare(b.path)
  )
}

async function listFilesRecursive(directory: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  const files: string[] = []
  for (const entry of entries) {
    if (files.length >= MAX_OVERVIEW_FILES) break
    if (entry.isSymbolicLink()) continue
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(path.join(directory, entry.name), relative)))
      continue
    }
    if (entry.isFile()) files.push(relative)
  }
  return files
}

function countRequirementsBySection(content: string): { added: number; modified: number; removed: number; renamed: number } {
  const counts = { added: 0, modified: 0, removed: 0, renamed: 0 }
  let section: 'added' | 'modified' | 'removed' | 'renamed' | null = null
  for (const line of content.split(/\r\n|\n|\r/)) {
    const trimmed = line.trim()
    const header = /^##\s+(ADDED|MODIFIED|REMOVED|RENAMED)\s+Requirements\b/i.exec(trimmed)
    if (header) {
      section = header[1].toLowerCase() as 'added' | 'modified' | 'removed' | 'renamed'
      continue
    }
    if (/^##\s+/.test(trimmed)) {
      section = null
      continue
    }
    if (section && /^###\s+Requirement:/i.test(trimmed)) counts[section]++
  }
  return counts
}

function validateChangeName(change: unknown): asserts change is string {
  if (typeof change !== 'string' || change !== change.trim()) {
    throw new OpenSpecError('缺少或無效的 change 名稱', 'INVALID_CHANGE_NAME')
  }
  if (
    change === '' ||
    change === '.' ||
    change === '..' ||
    change === 'archive' ||
    /[\s/\\\0]/.test(change)
  ) {
    throw new OpenSpecError('無效的 change 名稱', 'INVALID_CHANGE_NAME')
  }
}

interface ValidateInfo {
  valid: boolean
  message: string
}

function parseValidateItems(stdout: string): Map<string, ValidateInfo> {
  const result = new Map<string, ValidateInfo>()
  const trimmed = stdout.trim()
  if (!trimmed) return result
  const candidates = [trimmed]
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1))
  let parsed: Record<string, unknown> | null = null
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate) as unknown
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>
        break
      }
    } catch {
      /* try next */
    }
  }
  if (!parsed || !Array.isArray(parsed.items)) return result
  for (const raw of parsed.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    if (typeof item.id !== 'string' || item.type !== 'change') continue
    const issues = Array.isArray(item.issues)
      ? item.issues
          .map((issue) => {
            if (typeof issue === 'string') return issue.trim()
            if (issue && typeof issue === 'object') {
              const record = issue as Record<string, unknown>
              for (const key of ['message', 'text', 'description']) {
                if (typeof record[key] === 'string' && record[key].trim()) return record[key].trim()
              }
            }
            return ''
          })
          .filter(Boolean)
      : []
    result.set(item.id, {
      valid: item.valid !== false,
      message: issues.join('；') || 'validate 失敗'
    })
  }
  return result
}

interface ListedChange {
  completedTasks: number
  totalTasks: number
  status: string
}

function parseListedChanges(stdout: string): Map<string, ListedChange> {
  const result = new Map<string, ListedChange>()
  const record = parseStdoutJson(stdout)
  if (!record || !Array.isArray(record.changes)) return result
  for (const raw of record.changes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    if (typeof item.name !== 'string') continue
    result.set(item.name, {
      completedTasks: Math.max(0, Math.floor(Number(item.completedTasks) || 0)),
      totalTasks: Math.max(0, Math.floor(Number(item.totalTasks) || 0)),
      status: typeof item.status === 'string' ? item.status : ''
    })
  }
  return result
}

interface AcceptanceRecord {
  hash: string
  acceptedAt: string
}

interface AcceptanceNoteRecord {
  note: string
  updatedAt: string
}

interface AcceptanceHistoryRecord extends OpenSpecAcceptanceRecord {
  /** Workspace-relative change directory, used to scope and clean up history. */
  changePath: string
}

function parseAcceptanceItemContent(value: unknown): OpenSpecAcceptanceItemContent | null {
  if (!isRecord(value)) return null
  if (
    typeof value.path !== 'string' ||
    typeof value.name !== 'string' ||
    (value.kind !== 'markdown' && value.kind !== 'source' && value.kind !== 'text') ||
    typeof value.content !== 'string' ||
    typeof value.sizeBytes !== 'number' ||
    !Number.isFinite(value.sizeBytes) ||
    typeof value.lineCount !== 'number' ||
    !Number.isFinite(value.lineCount)
  ) {
    return null
  }
  return {
    path: value.path,
    name: value.name,
    kind: value.kind,
    content: value.content,
    sizeBytes: value.sizeBytes,
    lineCount: value.lineCount
  }
}

function parseAcceptanceRecordItem(value: unknown): OpenSpecAcceptanceRecordItem | null {
  if (!isRecord(value)) return null
  const label = typeof value.label === 'string' ? value.label.trim() : ''
  const itemPath = typeof value.path === 'string' ? value.path.trim() : ''
  if (!label || !itemPath) return null
  const item: OpenSpecAcceptanceRecordItem = {
    label,
    path: itemPath,
    accepted: value.accepted === true,
    acceptedAt: typeof value.acceptedAt === 'string' ? value.acceptedAt : null
  }
  if (typeof value.symbol === 'string' && value.symbol.trim() !== '') item.symbol = value.symbol
  if (typeof value.line === 'number' && Number.isInteger(value.line) && value.line > 0) {
    item.line = value.line
  }
  if (typeof value.note === 'string' && value.note.trim() !== '') item.note = value.note
  if (typeof value.acceptanceNote === 'string' && value.acceptanceNote.trim() !== '') {
    item.acceptanceNote = value.acceptanceNote
  }
  if (typeof value.acceptanceNoteUpdatedAt === 'string') {
    item.acceptanceNoteUpdatedAt = value.acceptanceNoteUpdatedAt
  } else if (value.acceptanceNoteUpdatedAt === null) {
    item.acceptanceNoteUpdatedAt = null
  }
  if (value.content !== undefined) {
    const content = parseAcceptanceItemContent(value.content)
    if (content) item.content = content
  }
  return item
}

function parseAcceptanceDocumentRecord(value: unknown): OpenSpecAcceptanceDocument | null {
  if (!isRecord(value)) return null
  if (
    typeof value.path !== 'string' ||
    typeof value.name !== 'string' ||
    (value.kind !== 'proposal' &&
      value.kind !== 'design' &&
      value.kind !== 'tasks' &&
      value.kind !== 'spec' &&
      value.kind !== 'other') ||
    typeof value.title !== 'string' ||
    typeof value.hash !== 'string' ||
    typeof value.accepted !== 'boolean'
  ) {
    return null
  }
  return {
    path: value.path,
    name: value.name,
    kind: value.kind,
    title: value.title,
    hash: value.hash,
    accepted: value.accepted,
    acceptedAt: typeof value.acceptedAt === 'string' ? value.acceptedAt : null
  }
}

function parseAcceptanceSnapshotHistoryRecord(value: unknown): OpenSpecAcceptanceRecord | null {
  if (!isRecord(value)) return null
  if (value.kind !== 'item' && value.kind !== 'document') return null
  if (
    typeof value.change !== 'string' ||
    typeof value.path !== 'string' ||
    typeof value.label !== 'string' ||
    typeof value.accepted !== 'boolean' ||
    typeof value.at !== 'string'
  ) {
    return null
  }
  const record: OpenSpecAcceptanceRecord = {
    kind: value.kind,
    change: value.change,
    path: value.path,
    label: value.label,
    accepted: value.accepted,
    at: value.at
  }
  if (typeof value.index === 'number' && Number.isInteger(value.index) && value.index >= 0) {
    record.index = value.index
  }
  if (typeof value.taskKey === 'string' && value.taskKey !== '') record.taskKey = value.taskKey
  if (typeof value.note === 'string' && value.note.trim() !== '') {
    record.note = value.note.trim().slice(0, MAX_ACCEPTANCE_NOTE_LENGTH)
  }
  return record
}

function parseAcceptanceRecordDetail(value: unknown): OpenSpecAcceptanceRecordDetail | null {
  if (!isRecord(value)) return null
  if (
    typeof value.change !== 'string' ||
    value.change.trim() === '' ||
    typeof value.workspacePath !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.summary !== 'string' ||
    typeof value.updatedAt !== 'string'
  ) {
    return null
  }
  const archivedPath =
    typeof value.archivedPath === 'string' && value.archivedPath.trim() !== ''
      ? value.archivedPath
      : null
  const archivedAt = typeof value.archivedAt === 'string' ? value.archivedAt : null
  let acceptanceTask: OpenSpecAcceptanceRecordDetail['acceptanceTask'] = null
  if (
    isRecord(value.acceptanceTask) &&
    typeof value.acceptanceTask.line === 'number' &&
    Number.isInteger(value.acceptanceTask.line) &&
    value.acceptanceTask.line > 0 &&
    typeof value.acceptanceTask.checked === 'boolean' &&
    typeof value.acceptanceTask.text === 'string'
  ) {
    acceptanceTask = {
      line: value.acceptanceTask.line,
      checked: value.acceptanceTask.checked,
      text: value.acceptanceTask.text
    }
  }
  const items = Array.isArray(value.items)
    ? value.items
        .map(parseAcceptanceRecordItem)
        .filter((item): item is OpenSpecAcceptanceRecordItem => item !== null)
    : []
  const documents = Array.isArray(value.documents)
    ? value.documents
        .map(parseAcceptanceDocumentRecord)
        .filter((doc): doc is OpenSpecAcceptanceDocument => doc !== null)
    : []
  const history = Array.isArray(value.history)
    ? value.history
        .map(parseAcceptanceSnapshotHistoryRecord)
        .filter((record): record is OpenSpecAcceptanceRecord => record !== null)
    : []
  const numberOrZero = (input: unknown): number =>
    typeof input === 'number' && Number.isFinite(input) && input >= 0 ? Math.floor(input) : 0
  const acceptedItems = numberOrZero(value.acceptedItems)
  const totalItems = numberOrZero(value.totalItems)
  const acceptedCount = numberOrZero(value.acceptedCount)
  const totalDocuments = numberOrZero(value.totalDocuments)
  const completedTasks = numberOrZero(value.completedTasks)
  const totalTasks = numberOrZero(value.totalTasks)
  const validateValid =
    typeof value.validateValid === 'boolean' ? value.validateValid : null
  const archiveBlockers = Array.isArray(value.archiveBlockers)
    ? value.archiveBlockers.filter((entry): entry is string => typeof entry === 'string')
    : []
  return {
    change: value.change,
    workspacePath: value.workspacePath,
    title: value.title,
    summary: value.summary,
    archivedPath,
    archivedAt,
    updatedAt: value.updatedAt,
    acceptanceTask,
    items,
    documents,
    acceptedItems,
    totalItems,
    allItemsAccepted: value.allItemsAccepted === true,
    acceptedCount,
    totalDocuments,
    allDocumentsAccepted: value.allDocumentsAccepted === true,
    manualAcceptancePassed: value.manualAcceptancePassed === true,
    completedTasks,
    totalTasks,
    validateValid,
    validationMessage: typeof value.validationMessage === 'string' ? value.validationMessage : '',
    archiveReady: value.archiveReady === true,
    archiveBlocked: value.archiveBlocked === true,
    archiveBlockers,
    history
  }
}

function cloneAcceptanceRecordDetail(
  detail: OpenSpecAcceptanceRecordDetail
): OpenSpecAcceptanceRecordDetail {
  return JSON.parse(JSON.stringify(detail)) as OpenSpecAcceptanceRecordDetail
}

interface CurrentTaskCheck {
  status: OpenSpecApplyCheckStatus
  message: string
  remainingTasks: OpenSpecApplyRemainingTask[]
  fingerprint: string
  pendingAcceptance: boolean
}

function acceptanceStoreKey(root: string | null): string {
  return root ?? ''
}

export class OpenspecService {
  readonly root: string | null
  private readonly acceptancePath: string | null
  private readonly applyStatePath: string | null
  private readonly reviewDecisions: ReviewDecisionStore
  private acceptanceLoaded = false
  private acceptanceByWorkspace = new Map<string, Map<string, AcceptanceRecord>>()
  private acceptanceNotesByWorkspace = new Map<string, Map<string, AcceptanceNoteRecord>>()
  private acceptanceHistoryByWorkspace = new Map<string, AcceptanceHistoryRecord[]>()
  private acceptanceBackupsByWorkspace = new Map<
    string,
    Map<string, OpenSpecAcceptanceRecordDetail>
  >()

  private locks = new Map<string, Promise<void>>()
  private applyState: OpenSpecApplyState = {
    ...IDLE_APPLY_STATE,
    trace: { ...IDLE_APPLY_STATE.trace }
  }
  private applyChild: ChildProcess | null = null
  private applyListener: ((state: OpenSpecApplyState) => void) | null = null
  private applyOutputTimer: ReturnType<typeof setTimeout> | null = null
  private applyCancelRequested = false
  private applyKillTimer: ReturnType<typeof setTimeout> | null = null
  private lastApplyCheckFingerprint: string | null = null
  private disposed = false

  constructor(
    root: string | null,
    acceptancePath?: string | null,
    applyStatePath?: string | null,
    reviewStatePath?: string | null
  ) {
    this.root = root ? path.resolve(root) : null
    this.acceptancePath = acceptancePath ? path.resolve(acceptancePath) : null
    this.applyStatePath = applyStatePath ? path.resolve(applyStatePath) : null
    this.reviewDecisions = new ReviewDecisionStore(
      reviewStatePath
        ? path.resolve(reviewStatePath)
        : this.acceptancePath
          ? path.join(path.dirname(this.acceptancePath), 'mia-openspec-reviews.json')
          : null
    )
    this.loadPersistedApplyState()
  }

  private loadPersistedApplyState(): void {
    if (!this.applyStatePath || !existsSync(this.applyStatePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.applyStatePath, 'utf8')) as unknown
      if (!isRecord(parsed) || parsed.status !== 'failed' || typeof parsed.change !== 'string') {
        return
      }
      const trace = isRecord(parsed.trace) ? parsed.trace : {}
      const spans = Array.isArray(trace.spans)
        ? trace.spans
            .map(parsePersistedSpan)
            .filter((span): span is OpenSpecApplySpan => span !== null)
        : []
      const numberOrZero = (value: unknown): number =>
        typeof value === 'number' && Number.isFinite(value) ? value : 0
      const outputTail = typeof parsed.outputTail === 'string' ? parsed.outputTail.slice(-8000) : ''
      const agentReport =
        typeof parsed.agentReport === 'string' && parsed.agentReport.trim() !== ''
          ? parsed.agentReport.slice(0, 6000)
          : extractAgentReportFromOutputTail(outputTail)
      let remainingTasks = parsePersistedRemainingTasks(parsed.remainingTasks)
      if (remainingTasks.length === 0 && this.root) {
        try {
          const tasksPath = path.join(
            this.root,
            'openspec',
            'changes',
            parsed.change,
            'tasks.md'
          )
          if (existsSync(tasksPath)) {
            remainingTasks = buildRemainingTaskDetails(
              scanOpenSpecTasks(readFileSync(tasksPath, 'utf8')),
              agentReport
            )
          }
        } catch {
          /* best-effort enrichment for legacy persisted states */
        }
      }
      const startedAt = typeof parsed.startedAt === 'string' ? parsed.startedAt : null
      const finishedAt = typeof parsed.finishedAt === 'string' ? parsed.finishedAt : null
      const message = typeof parsed.message === 'string' ? parsed.message : '上次 Apply 失敗'
      let checks = parsePersistedApplyChecks(parsed.checks)
      if (checks.length === 0) {
        const recordedAt =
          (finishedAt && Number.isFinite(Date.parse(finishedAt)) && finishedAt) ||
          (startedAt && Number.isFinite(Date.parse(startedAt)) && startedAt) ||
          new Date().toISOString()
        checks = [
          {
            checkedAt: new Date(recordedAt).toISOString(),
            status: 'failed',
            message,
            ...(remainingTasks.length > 0 ? { remainingTaskCount: remainingTasks.length } : {})
          }
        ]
      }
      this.applyState = {
        change: parsed.change,
        status: 'failed',
        startedAt,
        finishedAt,
        message,
        outputTail,
        cancelling: false,
        trace: {
          sessionId: typeof trace.sessionId === 'string' ? trace.sessionId : null,
          model: typeof trace.model === 'string' ? trace.model : null,
          spans,
          steps: numberOrZero(trace.steps),
          toolCalls: numberOrZero(trace.toolCalls),
          tokensIn: numberOrZero(trace.tokensIn),
          tokensOut: numberOrZero(trace.tokensOut),
          elapsedMs: numberOrZero(trace.elapsedMs)
        },
        ...(remainingTasks.length > 0 ? { remainingTasks } : {}),
        ...(agentReport ? { agentReport } : {}),
        checks
      }
      this.lastApplyCheckFingerprint = null
      this.recheckFailedApplyState(true)
    } catch {
      /* ignore corrupt persisted failure state */
    }
  }

  private tasksPathForChange(change: string): string | null {
    if (!this.root) return null
    return path.join(this.root, 'openspec', 'changes', change, 'tasks.md')
  }

  private currentTasksFingerprint(change: string): string {
    const tasksPath = this.tasksPathForChange(change)
    if (!tasksPath) return 'unreadable'
    try {
      return sha256(readFileSync(tasksPath, 'utf8'))
    } catch {
      return 'unreadable'
    }
  }

  private evaluateCurrentTasks(change: string, report: string): CurrentTaskCheck {
    const tasksPath = this.tasksPathForChange(change)
    if (!tasksPath) {
      return {
        status: 'failed',
        message: '找不到 OpenSpec 工作區，無法檢查目前狀態',
        remainingTasks: [],
        fingerprint: 'unreadable:failed',
        pendingAcceptance: false
      }
    }
    let content: string
    try {
      content = readFileSync(tasksPath, 'utf8')
    } catch {
      return {
        status: 'failed',
        message: '無法讀取 tasks.md 確認目前狀態',
        remainingTasks: [],
        fingerprint: 'unreadable:failed',
        pendingAcceptance: false
      }
    }
    const fileHash = sha256(content)
    const tasks = scanOpenSpecTasks(content)
    if (tasks.length === 0) {
      return {
        status: 'failed',
        message: 'tasks.md 沒有可檢查的任務',
        remainingTasks: [],
        fingerprint: `${fileHash}:failed`,
        pendingAcceptance: false
      }
    }
    const remainingTasks = buildRemainingTaskDetails(tasks, report)
    const pendingAcceptance = tasks.some((task) => !task.checked && task.acceptance)
    if (remainingTasks.length === 0) {
      return {
        status: 'passed',
        message: pendingAcceptance
          ? '所有實作任務已完成，等待使用者驗收'
          : '所有實作任務與人工驗收已完成，可準備歸檔',
        remainingTasks: [],
        fingerprint: `${fileHash}:passed`,
        pendingAcceptance
      }
    }
    return {
      status: 'failed',
      message: `目前仍有 ${remainingTasks.length} 項實作任務未完成`,
      remainingTasks,
      fingerprint: `${fileHash}:failed`,
      pendingAcceptance
    }
  }

  private appendApplyCheck(
    state: OpenSpecApplyState,
    record: OpenSpecApplyCheckRecord,
    force = false
  ): OpenSpecApplyCheckRecord[] {
    const existing = state.checks ?? []
    const last = existing[existing.length - 1]
    if (
      !force &&
      last &&
      last.status === record.status &&
      last.message === record.message &&
      (last.remainingTaskCount ?? 0) === (record.remainingTaskCount ?? 0)
    ) {
      return existing
    }
    return [...existing, record].slice(-MAX_APPLY_CHECKS)
  }

  private recheckFailedApplyState(forceAppend = false): boolean {
    if (this.applyState.status !== 'failed' || !this.applyState.change) return false
    const change = this.applyState.change
    const check = this.evaluateCurrentTasks(change, this.applyState.agentReport ?? '')
    if (!forceAppend && check.fingerprint === this.lastApplyCheckFingerprint) return false
    this.lastApplyCheckFingerprint = check.fingerprint
    const record: OpenSpecApplyCheckRecord = {
      checkedAt: new Date().toISOString(),
      status: check.status,
      message: check.message,
      ...(check.status === 'failed' && check.remainingTasks.length > 0
        ? { remainingTaskCount: check.remainingTasks.length }
        : {})
    }
    const checks = this.appendApplyCheck(this.applyState, record, forceAppend)
    if (check.status === 'passed') {
      const nextState: OpenSpecApplyState = {
        ...this.applyState,
        status: 'completed',
        message: `先前的 Apply 失敗已解決：${check.message}`,
        cancelling: false,
        trace: { ...IDLE_APPLY_STATE.trace, spans: [] },
        checks
      }
      delete nextState.remainingTasks
      delete nextState.agentReport
      this.applyState = nextState
      this.lastApplyCheckFingerprint = null
      this.persistApplyFailure(nextState)
      return true
    }
    const nextState: OpenSpecApplyState = {
      ...this.applyState,
      checks,
      ...(check.remainingTasks.length > 0 ? { remainingTasks: check.remainingTasks } : {})
    }
    this.applyState = nextState
    this.persistApplyFailure(nextState)
    return true
  }

  private persistApplyFailure(state: OpenSpecApplyState): void {
    if (!this.applyStatePath) return
    try {
      if (state.status === 'failed') {
        mkdirSync(path.dirname(this.applyStatePath), { recursive: true })
        writeFileSync(this.applyStatePath, JSON.stringify(state, null, 2), 'utf8')
      } else if (state.status === 'completed') {
        rmSync(this.applyStatePath, { force: true })
      }
    } catch {
      /* persistence is best-effort and must not break Apply */
    }
  }

  private loadAcceptanceStore(): void {
    if (this.acceptanceLoaded) return
    this.acceptanceLoaded = true
    if (!this.acceptancePath || !existsSync(this.acceptancePath)) return
    try {
      const raw = JSON.parse(readFileSync(this.acceptancePath, 'utf8')) as unknown
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
      const parsed = raw as Record<string, unknown>
      const workspaces = parsed.workspaces
      if (workspaces && typeof workspaces === 'object' && !Array.isArray(workspaces)) {
        for (const [rootKey, docs] of Object.entries(workspaces as Record<string, unknown>)) {
          if (!docs || typeof docs !== 'object' || Array.isArray(docs)) continue
          const map = new Map<string, AcceptanceRecord>()
          for (const [docPath, value] of Object.entries(docs as Record<string, unknown>)) {
            if (!value || typeof value !== 'object' || Array.isArray(value)) continue
            const record = value as Record<string, unknown>
            if (typeof record.hash === 'string' && typeof record.acceptedAt === 'string') {
              map.set(docPath, { hash: record.hash, acceptedAt: record.acceptedAt })
            }
          }
          if (map.size > 0) this.acceptanceByWorkspace.set(rootKey, map)
        }
      }
      const notesByRoot = parsed.itemNotes
      if (notesByRoot && typeof notesByRoot === 'object' && !Array.isArray(notesByRoot)) {
        for (const [rootKey, rawNotes] of Object.entries(notesByRoot as Record<string, unknown>)) {
          if (!rawNotes || typeof rawNotes !== 'object' || Array.isArray(rawNotes)) continue
          const notes = new Map<string, AcceptanceNoteRecord>()
          for (const [itemKey, value] of Object.entries(rawNotes as Record<string, unknown>)) {
            if (!value || typeof value !== 'object' || Array.isArray(value)) continue
            const record = value as Record<string, unknown>
            if (
              typeof record.note === 'string' &&
              record.note.trim() !== '' &&
              typeof record.updatedAt === 'string'
            ) {
              notes.set(itemKey, { note: record.note.trim(), updatedAt: record.updatedAt })
            }
          }
          if (notes.size > 0) this.acceptanceNotesByWorkspace.set(rootKey, notes)
        }
      }
      const historyByRoot = parsed.history
      if (historyByRoot && typeof historyByRoot === 'object' && !Array.isArray(historyByRoot)) {
        for (const [rootKey, rawHistory] of Object.entries(historyByRoot as Record<string, unknown>)) {
          if (!Array.isArray(rawHistory)) continue
          const history: AcceptanceHistoryRecord[] = []
          for (const value of rawHistory) {
            const record = this.parseAcceptanceHistoryRecord(value)
            if (record) history.push(record)
          }
          if (history.length > 0) {
            this.acceptanceHistoryByWorkspace.set(
              rootKey,
              history.slice(-MAX_ACCEPTANCE_HISTORY_RECORDS)
            )
          }
        }
      }
      const backupsByRoot = parsed.acceptanceBackups
      if (backupsByRoot && typeof backupsByRoot === 'object' && !Array.isArray(backupsByRoot)) {
        for (const [rootKey, rawBackups] of Object.entries(
          backupsByRoot as Record<string, unknown>
        )) {
          if (!rawBackups || typeof rawBackups !== 'object' || Array.isArray(rawBackups)) continue
          const backups = new Map<string, OpenSpecAcceptanceRecordDetail>()
          for (const [changePath, rawDetail] of Object.entries(
            rawBackups as Record<string, unknown>
          )) {
            const detail = parseAcceptanceRecordDetail(rawDetail)
            if (detail) backups.set(changePath, detail)
          }
          if (backups.size > 0) this.acceptanceBackupsByWorkspace.set(rootKey, backups)
        }
      }
    } catch {
      /* ignore corrupt acceptance state; documents simply appear unaccepted */
    }
  }

  private parseAcceptanceHistoryRecord(value: unknown): AcceptanceHistoryRecord | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const record = value as Record<string, unknown>
    if (
      record.kind !== 'item' &&
      record.kind !== 'document'
    ) {
      return null
    }
    if (
      typeof record.changePath !== 'string' ||
      typeof record.change !== 'string' ||
      typeof record.path !== 'string' ||
      typeof record.label !== 'string' ||
      typeof record.accepted !== 'boolean' ||
      typeof record.at !== 'string'
    ) {
      return null
    }
    const parsed: AcceptanceHistoryRecord = {
      changePath: record.changePath,
      kind: record.kind,
      change: record.change,
      path: record.path,
      label: record.label,
      accepted: record.accepted,
      at: record.at
    }
    if (typeof record.index === 'number' && Number.isInteger(record.index) && record.index >= 0) {
      parsed.index = record.index
    }
    if (typeof record.taskKey === 'string' && record.taskKey !== '') parsed.taskKey = record.taskKey
    if (typeof record.note === 'string' && record.note.trim() !== '') {
      parsed.note = record.note.trim().slice(0, MAX_ACCEPTANCE_NOTE_LENGTH)
    }
    return parsed
  }

  private acceptanceForWorkspace(): Map<string, AcceptanceRecord> {
    this.loadAcceptanceStore()
    const key = acceptanceStoreKey(this.root)
    let map = this.acceptanceByWorkspace.get(key)
    if (!map) {
      map = new Map<string, AcceptanceRecord>()
      this.acceptanceByWorkspace.set(key, map)
    }
    return map
  }

  private acceptanceNotesForWorkspace(): Map<string, AcceptanceNoteRecord> {
    this.loadAcceptanceStore()
    const key = acceptanceStoreKey(this.root)
    let map = this.acceptanceNotesByWorkspace.get(key)
    if (!map) {
      map = new Map<string, AcceptanceNoteRecord>()
      this.acceptanceNotesByWorkspace.set(key, map)
    }
    return map
  }

  private acceptanceHistoryForWorkspace(): AcceptanceHistoryRecord[] {
    this.loadAcceptanceStore()
    const key = acceptanceStoreKey(this.root)
    let history = this.acceptanceHistoryByWorkspace.get(key)
    if (!history) {
      history = []
      this.acceptanceHistoryByWorkspace.set(key, history)
    }
    return history
  }

  private acceptanceBackupsForWorkspace(): Map<string, OpenSpecAcceptanceRecordDetail> {
    this.loadAcceptanceStore()
    const key = acceptanceStoreKey(this.root)
    let backups = this.acceptanceBackupsByWorkspace.get(key)
    if (!backups) {
      backups = new Map<string, OpenSpecAcceptanceRecordDetail>()
      this.acceptanceBackupsByWorkspace.set(key, backups)
    }
    return backups
  }

  private appendAcceptanceHistory(
    record: Omit<AcceptanceHistoryRecord, 'at'> & { at?: string }
  ): void {
    const history = this.acceptanceHistoryForWorkspace()
    const entry: AcceptanceHistoryRecord = {
      ...record,
      at: record.at ?? new Date().toISOString()
    }
    if (entry.note) entry.note = entry.note.trim().slice(0, MAX_ACCEPTANCE_NOTE_LENGTH)
    else delete entry.note
    history.push(entry)
    if (history.length > MAX_ACCEPTANCE_HISTORY_RECORDS) {
      history.splice(0, history.length - MAX_ACCEPTANCE_HISTORY_RECORDS)
    }
  }

  private async saveAcceptanceStore(): Promise<void> {
    if (!this.acceptancePath) return
    const workspaces: Record<string, Record<string, AcceptanceRecord>> = {}
    for (const [rootKey, map] of [...this.acceptanceByWorkspace.entries()].sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      if (map.size === 0) continue
      const docs: Record<string, AcceptanceRecord> = {}
      for (const [docPath, record] of [...map.entries()].sort(([a], [b]) =>
        a.localeCompare(b)
      )) {
        docs[docPath] = record
      }
      workspaces[rootKey] = docs
    }
    const itemNotes: Record<string, Record<string, AcceptanceNoteRecord>> = {}
    for (const [rootKey, map] of [...this.acceptanceNotesByWorkspace.entries()].sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      if (map.size === 0) continue
      const notes: Record<string, AcceptanceNoteRecord> = {}
      for (const [itemKey, record] of [...map.entries()].sort(([a], [b]) =>
        a.localeCompare(b)
      )) {
        notes[itemKey] = record
      }
      itemNotes[rootKey] = notes
    }
    const history: Record<string, AcceptanceHistoryRecord[]> = {}
    for (const [rootKey, records] of [...this.acceptanceHistoryByWorkspace.entries()].sort(
      ([a], [b]) => a.localeCompare(b)
    )) {
      if (records.length === 0) continue
      history[rootKey] = records
    }
    const acceptanceBackups: Record<string, Record<string, OpenSpecAcceptanceRecordDetail>> = {}
    for (const [rootKey, map] of [...this.acceptanceBackupsByWorkspace.entries()].sort(
      ([a], [b]) => a.localeCompare(b)
    )) {
      if (map.size === 0) continue
      const backups: Record<string, OpenSpecAcceptanceRecordDetail> = {}
      for (const [changePath, detail] of [...map.entries()].sort(([a], [b]) =>
        a.localeCompare(b)
      )) {
        backups[changePath] = detail
      }
      acceptanceBackups[rootKey] = backups
    }
    const payload = { version: 3, workspaces, itemNotes, history, acceptanceBackups }
    await mkdir(path.dirname(this.acceptancePath), { recursive: true })
    const tmp = `${this.acceptancePath}.mia-tmp-${process.pid}-${Date.now()}`
    try {
      await writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8')
      await rename(tmp, this.acceptancePath)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }

  setApplyStateListener(listener: ((state: OpenSpecApplyState) => void) | null): void {
    this.applyListener = listener
  }

  getApplyState(): OpenSpecApplyState {
    if (this.recheckFailedApplyState(false)) this.emitApplyState()
    return cloneApplyState(this.applyState)
  }

  private emitApplyState(): void {
    try {
      this.applyListener?.(cloneApplyState(this.applyState))
    } catch {
      /* listener errors must not break the apply process */
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.applyOutputTimer) {
      clearTimeout(this.applyOutputTimer)
      this.applyOutputTimer = null
    }
    if (this.applyKillTimer) {
      clearTimeout(this.applyKillTimer)
      this.applyKillTimer = null
    }
    const child = this.applyChild
    this.applyChild = null
    if (child) this.signalApplyTree(child, 'SIGTERM')
  }

  private signalApplyTree(child: ChildProcess, signal: NodeJS.Signals): void {
    const pid = child.pid
    if (!pid) return
    if (process.platform === 'win32') {
      if (signal === 'SIGKILL') {
        try {
          spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
        } catch {
          /* ignore */
        }
      }
      try {
        child.kill(signal)
      } catch {
        /* already exited */
      }
      return
    }
    try {
      process.kill(-pid, signal)
    } catch {
      try {
        child.kill(signal)
      } catch {
        /* already exited */
      }
    }
  }

  private requireRoot(): string {
    if (!this.root) throw new OpenSpecError('找不到 OpenSpec 工作區（openspec/changes）', 'NO_WORKSPACE')
    return this.root
  }

  private async withChangeLock<T>(change: string, task: () => Promise<T>): Promise<T> {
    const key = `${this.root ?? ''}:${change}`
    const previous = this.locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const chain = previous.then(() => current)
    this.locks.set(key, chain)
    await previous
    try {
      return await task()
    } finally {
      release()
      if (this.locks.get(key) === chain) this.locks.delete(key)
    }
  }

  private async changeDir(change: string, archived = false): Promise<{ rootReal: string; changesRoot: string; dir: string; workspacePath: string }> {
    const rootReal = await realpath(this.requireRoot()).catch(() => null)
    if (!rootReal) throw new OpenSpecError('OpenSpec 工作區不存在', 'NO_WORKSPACE')
    const changesRoot = await realpath(path.join(rootReal, 'openspec', 'changes')).catch(() => null)
    if (!changesRoot) throw new OpenSpecError('找不到 openspec/changes', 'NO_WORKSPACE')
    const base = archived ? path.join(changesRoot, 'archive') : changesRoot
    const candidate = path.join(base, change)
    const stat = await lstat(candidate).catch(() => null)
    if (!stat) throw new OpenSpecError(`找不到 change：${change}`, 'CHANGE_NOT_FOUND')
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new OpenSpecError(`change 不是有效的目錄：${change}`, 'INVALID_CHANGE')
    }
    const resolved = await realpath(candidate).catch(() => null)
    if (!resolved || path.dirname(resolved) !== base) {
      throw new OpenSpecError(`change 不在 openspec/changes 內：${change}`, 'INVALID_CHANGE')
    }
    const workspacePath = archived
      ? `openspec/changes/archive/${path.basename(base)}/${change}`.replace(/\/archive\/$/, '/archive')
      : `openspec/changes/${change}`
    return { rootReal, changesRoot, dir: resolved, workspacePath }
  }

  private async buildChangeSummary(
    rootReal: string,
    name: string,
    archived: boolean,
    archiveDate: string | null,
    listed: ListedChange | undefined,
    validation: ValidateInfo | undefined,
    cliAvailable: boolean,
    cliMessage: string | null
  ): Promise<OpenSpecChangeSummary> {
    const changesRoot = path.join(rootReal, 'openspec', 'changes')
    const dir = archived
      ? path.join(changesRoot, 'archive', name)
      : path.join(changesRoot, name)
    const workspacePath = archived
      ? `openspec/changes/archive/${name}`
      : `openspec/changes/${name}`
    const relPrefix = archived ? `openspec/changes/archive/${name}` : `openspec/changes/${name}`

    const files = (await listFilesRecursive(dir)).filter((file) => file.toLowerCase().endsWith('.md')).sort()
    const documents: OpenSpecDocumentInfo[] = []
    for (const file of files) {
      const base = path.posix.basename(file)
      const kind = docKindFromName(base, file)
      const relPath = `${relPrefix}/${file}`
      documents.push({
        path: relPath,
        name: base,
        kind,
        title: docTitle({ name: base, path: relPath, kind })
      })
    }
    sortDocumentInfos(documents)

    const proposal = files.includes('proposal.md')
      ? await readFile(path.join(dir, 'proposal.md'), 'utf8').catch(() => null)
      : null
    const tasksText = files.includes('tasks.md')
      ? await readFile(path.join(dir, 'tasks.md'), 'utf8').catch(() => null)
      : null
    const parsedTasks = tasksText ? scanOpenSpecTasks(tasksText) : []
    const localCompleted = parsedTasks.filter((task) => task.checked).length
    const localTotal = parsedTasks.length
    const totalTasks = listed ? listed.totalTasks : localTotal
    const completedTasks = listed ? listed.completedTasks : localCompleted
    const remainingTasks = parsedTasks.filter((task) => !task.checked).map((task) => task.text)

    const specDeltas: OpenSpecSpecDeltaInfo[] = []
    for (const doc of documents.filter((item) => item.kind === 'spec')) {
      const abs = path.join(dir, doc.path.slice(relPrefix.length + 1))
      const content = await readFile(abs, 'utf8').catch(() => '')
      const counts = countRequirementsBySection(content)
      const normalized = doc.path.replace(/\\/g, '/')
      const marker = '/specs/'
      const idx = normalized.indexOf(marker)
      const after = idx >= 0 ? normalized.slice(idx + marker.length) : doc.name
      const capParts = after.split('/')
      specDeltas.push({
        capability: capParts.length > 1 ? capParts.slice(0, -1).join('/') : doc.title.replace(/^Spec · /, ''),
        path: doc.path,
        ...counts
      })
    }
    specDeltas.sort((a, b) => a.capability.localeCompare(b.capability))

    let archiveBlocked = false
    const archiveBlockers: string[] = []
    if (!archived) {
      if (!(totalTasks > 0 && completedTasks === totalTasks)) {
        archiveBlocked = true
        archiveBlockers.push(
          totalTasks > 0
            ? `tasks 尚未完成：${completedTasks}/${totalTasks}`
            : '找不到 tasks.md（0/0），無法歸檔'
        )
      }
      const acceptanceTask = parsedTasks.find((task) => task.acceptance) ?? null
      if (acceptanceTask) {
        const taskKey = acceptanceTaskNumber(acceptanceTask.text)
        const locationsMap = await readAcceptanceLocationsMap(dir)
        const locations = taskKey ? locationsMap?.[taskKey] ?? [] : []
        if (!taskKey || locations.length === 0) {
          archiveBlocked = true
          archiveBlockers.push(ACCEPTANCE_SETUP_BLOCKER)
        }
      }
      if (!cliAvailable) {
        archiveBlocked = true
        archiveBlockers.push(`無法執行 openspec CLI：${cliMessage ?? '找不到 openspec 指令'}`)
      } else if (!validation) {
        archiveBlocked = true
        archiveBlockers.push('無法取得 validate 結果，請重新整理確認')
      } else if (!validation.valid) {
        archiveBlocked = true
        archiveBlockers.push(`validate 失敗：${validation.message}`)
      }
      const prerequisiteBlockers = await this.collectPrerequisiteBlockers(rootReal, name)
      if (prerequisiteBlockers.length > 0) {
        archiveBlocked = true
        archiveBlockers.push(
          `前置 change 尚未完成：${prerequisiteBlockers
            .map((blocker) => `${blocker.change}（${blocker.reason}）`)
            .join('；')}`
        )
      }
    }

    let status: OpenSpecChangeSummary['status']
    if (archived) status = 'archived'
    else if (totalTasks <= 0) status = 'no-tasks'
    else if (completedTasks >= totalTasks) status = 'complete'
    else status = 'in-progress'

    return {
      name,
      archived,
      archiveDate,
      workspacePath,
      title: name,
      summary: extractSummary(proposal),
      documents,
      specDeltas,
      completedTasks,
      totalTasks,
      remainingTasks,
      status,
      validateValid: archived ? true : validation ? validation.valid : cliAvailable ? null : false,
      validationMessage: archived ? '已歸檔' : validation?.message ?? (cliAvailable ? '' : cliMessage ?? ''),
      archiveBlocked,
      archiveBlockers
    }
  }

  async overview(): Promise<OpenSpecOverview> {
    const generatedAt = new Date().toISOString()
    if (!this.root) {
      return {
        workspaceRoot: null,
        workspaceFound: false,
        changes: [],
        archived: [],
        specs: [],
        generatedAt,
        cliAvailable: false,
        cliMessage: '找不到 OpenSpec 工作區（openspec/changes）'
      }
    }
    const rootReal = await realpath(this.root).catch(() => null)
    if (!rootReal) {
      return {
        workspaceRoot: this.root,
        workspaceFound: false,
        changes: [],
        archived: [],
        specs: [],
        generatedAt,
        cliAvailable: false,
        cliMessage: 'OpenSpec 工作區不存在'
      }
    }
    const changesRoot = path.join(rootReal, 'openspec', 'changes')
    const activeNames = (await readdir(changesRoot, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.') && entry.name !== 'archive')
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }))
    const archiveRoot = path.join(changesRoot, 'archive')
    const archivedNames = (await readdir(archiveRoot, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true, sensitivity: 'base' }))

    let cliAvailable = true
    let cliMessage: string | null = null
    let listed = new Map<string, ListedChange>()
    let validation = new Map<string, ValidateInfo>()
    try {
      const { stdout } = await runOpenspec(rootReal, ['list', '--json'])
      listed = parseListedChanges(stdout)
    } catch (error) {
      cliAvailable = false
      cliMessage = error instanceof OpenspecCommandError
        ? commandErrorDetail(error, error.stdout, error.stderr)
        : error instanceof Error
          ? error.message
          : String(error)
    }
    if (cliAvailable) {
      try {
        const { stdout } = await runOpenspec(rootReal, ['validate', '--changes', '--strict', '--json'])
        validation = parseValidateItems(stdout)
      } catch (error) {
        if (error instanceof OpenspecCommandError) {
          validation = parseValidateItems(error.stdout)
          if (validation.size === 0) {
            cliMessage = commandErrorDetail(error, error.stdout, error.stderr)
          }
        } else {
          cliMessage = error instanceof Error ? error.message : String(error)
        }
      }
    }

    const changes: OpenSpecChangeSummary[] = []
    for (const name of activeNames) {
      changes.push(
        await this.buildChangeSummary(
          rootReal,
          name,
          false,
          null,
          listed.get(name),
          validation.get(name),
          cliAvailable,
          cliAvailable ? null : cliMessage
        )
      )
    }
    const archived: OpenSpecChangeSummary[] = []
    for (const folder of archivedNames) {
      const match = /^(\d{4}-\d{2}-\d{2})-(.+)$/.exec(folder)
      const date = match ? match[1] : null
      archived.push(
        await this.buildChangeSummary(rootReal, folder, true, date, undefined, { valid: true, message: '' }, true, null)
      )
    }

    const specsRoot = path.join(rootReal, 'openspec', 'specs')
    const specs = (await readdir(specsRoot, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .filter((name) => existsSync(path.join(specsRoot, name, 'spec.md')))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }))

    return {
      workspaceRoot: rootReal,
      workspaceFound: true,
      changes,
      archived,
      specs,
      generatedAt,
      cliAvailable,
      cliMessage
    }
  }

  async readDocument(relativePath: string): Promise<OpenSpecDocument> {
    const rootReal = await realpath(this.requireRoot()).catch(() => null)
    if (!rootReal) throw new OpenSpecError('OpenSpec 工作區不存在', 'NO_WORKSPACE')
    const normalized = relativePath.replace(/\\/g, '/')
    if (
      normalized === '' ||
      normalized.startsWith('/') ||
      normalized.split('/').includes('..') ||
      !normalized.startsWith('openspec/changes/') ||
      !normalized.toLowerCase().endsWith('.md')
    ) {
      throw new OpenSpecError('無效的 OpenSpec 文件路徑', 'INVALID_PATH')
    }
    const changesRoot = await realpath(path.join(rootReal, 'openspec', 'changes')).catch(() => null)
    if (!changesRoot) throw new OpenSpecError('找不到 openspec/changes', 'NO_WORKSPACE')
    const candidate = path.join(rootReal, ...normalized.split('/'))
    const stat = await lstat(candidate).catch(() => null)
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw new OpenSpecError(`找不到文件：${normalized}`, 'DOC_NOT_FOUND')
    }
    const resolvedCandidate = await realpath(candidate).catch(() => null)
    if (!resolvedCandidate || !resolvedCandidate.startsWith(`${changesRoot}${path.sep}`)) {
      throw new OpenSpecError('無效的 OpenSpec 文件路徑', 'INVALID_PATH')
    }
    if (stat.size > MAX_DOCUMENT_BYTES) {
      throw new OpenSpecError('文件過大，無法顯示', 'DOC_TOO_LARGE')
    }
    const content = await readFile(candidate, 'utf8')
    const name = path.posix.basename(normalized)
    const kind = docKindFromName(name, normalized)
    const hash = sha256(content)
    const tasks =
      kind === 'tasks'
        ? await loadAcceptanceLocationsForTasks(
            path.dirname(candidate),
            scanOpenSpecTasks(content)
          )
        : []
    return {
      path: normalized,
      name,
      kind,
      title: docTitle({ name, path: normalized, kind }),
      content,
      hash,
      tasks
    }
  }

  async readAcceptanceItem(input: OpenSpecAcceptanceItemRequest): Promise<OpenSpecAcceptanceItemContent> {
    if (
      !input ||
      typeof input !== 'object' ||
      typeof input.change !== 'string' ||
      typeof input.path !== 'string'
    ) {
      throw new OpenSpecError('無效的驗收項目參數', 'VALIDATION_ERROR')
    }
    validateChangeName(input.change)
    const requested = input.path.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (
      requested === '' ||
      requested.length > 512 ||
      requested.startsWith('/') ||
      requested.split('/').includes('..') ||
      requested.includes('\u0000')
    ) {
      throw new OpenSpecError('無效的驗收項目檔案路徑', 'INVALID_PATH')
    }
    const { rootReal, dir } = await this.changeDir(input.change)
    const locationsMap = await readAcceptanceLocationsMap(dir)
    const allowedPaths: string[] = []
    for (const entries of Object.values(locationsMap ?? {})) {
      for (const entry of entries) {
        const normalizedEntryPath = entry.path.replace(/\\/g, '/').replace(/^\.\//, '')
        if (!allowedPaths.includes(normalizedEntryPath)) allowedPaths.push(normalizedEntryPath)
      }
    }
    if (!allowedPaths.includes(requested)) {
      throw new OpenSpecError('此檔案不在驗收項目位置清單中', 'ACCEPTANCE_ITEM_NOT_FOUND')
    }
    const candidate = path.join(rootReal, ...requested.split('/'))
    const stat = await lstat(candidate).catch(() => null)
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw new OpenSpecError(`找不到驗收項目檔案：${requested}`, 'ACCEPTANCE_ITEM_NOT_FOUND')
    }
    const resolved = await realpath(candidate).catch(() => null)
    if (!resolved || (resolved !== rootReal && !resolved.startsWith(`${rootReal}${path.sep}`))) {
      throw new OpenSpecError('驗收項目檔案路徑超出工作區', 'INVALID_PATH')
    }
    if (stat.size > MAX_ACCEPTANCE_ITEM_BYTES) {
      throw new OpenSpecError('驗收項目檔案過大，無法顯示', 'ACCEPTANCE_ITEM_TOO_LARGE')
    }
    const content = await readFile(resolved, 'utf8')
    if (content.includes('\u0000')) {
      throw new OpenSpecError('驗收項目檔案不是文字檔', 'ACCEPTANCE_ITEM_BINARY')
    }
    const extension = path.extname(resolved).toLowerCase()
    const kind: OpenSpecAcceptanceItemContent['kind'] =
      extension === '.md' || extension === '.markdown'
        ? 'markdown'
        : [
            '.py',
            '.ts',
            '.tsx',
            '.js',
            '.jsx',
            '.json',
            '.jsonc',
            '.css',
            '.yml',
            '.yaml',
            '.toml',
            '.html',
            '.sh',
            '.xml',
            '.txt'
          ].includes(extension)
          ? 'source'
          : 'text'
    const normalizedContent = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const lineCount = normalizedContent === '' ? 0 : normalizedContent.split('\n').length
    return {
      path: requested,
      name: path.posix.basename(requested),
      kind,
      content,
      sizeBytes: stat.size,
      lineCount
    }
  }

  private async buildAcceptanceChange(
    rootReal: string,
    summary: OpenSpecChangeSummary
  ): Promise<OpenSpecAcceptanceChange | null> {
    const changeDirAbs = path.join(rootReal, ...summary.workspacePath.split('/'))
    const tasksContent = await readFile(path.join(changeDirAbs, 'tasks.md'), 'utf8').catch(
      () => null
    )
    const parsedTasks = tasksContent
      ? await loadAcceptanceLocationsForTasks(
          changeDirAbs,
          scanOpenSpecTasks(tasksContent)
        )
      : []
    const acceptanceTask = parsedTasks.find((task) => task.acceptance) ?? null
    if (!acceptanceTask) return null

    const acceptance = this.acceptanceForWorkspace()
    const documents: OpenSpecAcceptanceDocument[] = []
    for (const doc of summary.documents) {
      const content = await readFile(
        path.join(rootReal, ...doc.path.split('/')),
        'utf8'
      ).catch(() => null)
      if (content === null) continue
      const hash = sha256(content)
      const record = acceptance.get(doc.path)
      const accepted = record?.hash === hash
      documents.push({
        path: doc.path,
        name: doc.name,
        kind: doc.kind,
        title: doc.title,
        hash,
        accepted,
        acceptedAt: accepted && record ? record.acceptedAt : null
      })
    }

    const totalDocuments = documents.length
    const acceptedCount = documents.filter((doc) => doc.accepted).length
    const allDocumentsAccepted = totalDocuments > 0 && acceptedCount === totalDocuments
    const taskKey = acceptanceTaskNumber(acceptanceTask.text)
    const changePrefix = `${summary.workspacePath}/`
    const rawLocations = acceptanceTask.locations ?? []
    const acceptanceSetupError =
      taskKey === null || rawLocations.length === 0 ? ACCEPTANCE_SETUP_ERROR : null
    const notes = this.acceptanceNotesForWorkspace()
    const locations = rawLocations.map((location, index) => {
      const itemPath = location.path.replace(/\\/g, '/').replace(/^\.\//, '')
      const key =
        taskKey !== null
          ? acceptanceItemKey(changePrefix, taskKey, index, itemPath)
          : null
      const record = key ? acceptance.get(key) : undefined
      const fingerprint =
        taskKey !== null ? acceptanceItemFingerprint(taskKey, index, location) : ''
      const accepted = Boolean(record && record.hash === fingerprint)
      const noteRecord = key ? notes.get(key) : undefined
      return {
        ...location,
        accepted,
        acceptedAt: accepted && record ? record.acceptedAt : null,
        ...(noteRecord
          ? {
              acceptanceNote: noteRecord.note,
              acceptanceNoteUpdatedAt: noteRecord.updatedAt
            }
          : {})
      }
    })
    const history = this.acceptanceHistoryForWorkspace()
      .filter((record) => record.changePath === summary.workspacePath)
      .slice()
      .reverse()
    const totalItems = locations.length
    const acceptedItems = locations.filter((location) => location.accepted).length
    const allItemsAccepted = totalItems > 0 && acceptedItems === totalItems
    const manualAcceptancePassed =
      acceptanceSetupError === null && allItemsAccepted && acceptanceTask.checked
    const archiveBlockers = [
      ...(acceptanceSetupError ? [ACCEPTANCE_SETUP_BLOCKER] : []),
      ...summary.archiveBlockers.filter((blocker) => blocker !== ACCEPTANCE_SETUP_BLOCKER)
    ]
    if (acceptanceSetupError === null) {
      if (!allItemsAccepted) {
        archiveBlockers.unshift(
          `尚有 ${totalItems - acceptedItems}/${totalItems} 項驗收項目未通過`
        )
      } else if (!acceptanceTask.checked) {
        archiveBlockers.unshift('人工驗收任務尚未勾選')
      }
    }
    const archiveReady =
      manualAcceptancePassed &&
      !summary.archiveBlocked &&
      summary.totalTasks > 0 &&
      summary.completedTasks >= summary.totalTasks &&
      summary.validateValid === true

    return {
      name: summary.name,
      workspacePath: summary.workspacePath,
      title: summary.title,
      summary: summary.summary,
      documents,
      acceptedCount,
      totalDocuments,
      allDocumentsAccepted,
      acceptedItems,
      totalItems,
      allItemsAccepted,
      acceptanceSetupError,
      acceptanceTask: {
        line: acceptanceTask.line,
        checked: acceptanceTask.checked,
        text: acceptanceTask.text,
        ...(locations.length > 0 ? { locations } : {})
      },
      history,
      manualAcceptancePassed,
      completedTasks: summary.completedTasks,
      totalTasks: summary.totalTasks,
      validateValid: summary.validateValid,
      validationMessage: summary.validationMessage,
      archiveReady,
      archiveBlocked: archiveBlockers.length > 0,
      archiveBlockers
    }
  }

  async reviewOverview(): Promise<OpenSpecReviewOverview> {
    const generatedAt = new Date().toISOString()
    const rootReal = this.root ? await realpath(this.root).catch(() => null) : null
    const items: OpenSpecReviewItem[] = []
    if (!rootReal) {
      return {
        workspaceRoot: this.root,
        workspaceFound: false,
        items: [],
        counts: { pendingReview: 0, pendingAcceptance: 0, totalPending: 0 },
        generatedAt
      }
    }
    const scanned = await scanReviewSidecars(rootReal)
    for (const entry of scanned) {
      const history = await this.reviewDecisions.historyFor(rootReal, entry.id)
      const latest =
        entry.contentHash !== null
          ? history.find((record) => record.contentHash === entry.contentHash) ?? null
          : null
      const status =
        entry.error || !entry.contentHash
          ? 'invalid'
          : latest
            ? latest.decision
            : 'pending'
      items.push({
        id: entry.id,
        kind: entry.kind,
        title: entry.title,
        summary: entry.summary,
        risk: entry.risk,
        requiresDecision: entry.requiresDecision,
        status,
        reportPath: entry.reportPath,
        reportName: entry.reportName,
        contentHash: entry.contentHash,
        sidecarPath: entry.sidecarPath,
        branch: entry.branch,
        commit: entry.commit,
        worktree: entry.worktree,
        decisionNote: latest?.note ?? null,
        decidedAt: latest?.decidedAt ?? null,
        history,
        ...(entry.error ? { error: entry.error } : {})
      })
    }
    items.sort((a, b) => {
      const aPending = a.status === 'pending' && a.requiresDecision ? 0 : 1
      const bPending = b.status === 'pending' && b.requiresDecision ? 0 : 1
      if (aPending !== bPending) return aPending - bPending
      return a.id.localeCompare(b.id, 'en')
    })
    let pendingAcceptance = 0
    try {
      const acceptance = await this.acceptanceOverview()
      for (const change of acceptance.changes) {
        pendingAcceptance +=
          change.totalItems > 0
            ? Math.max(0, change.totalItems - change.acceptedItems)
            : Math.max(0, change.totalDocuments - change.acceptedCount)
      }
    } catch {
      /* acceptance overview failures must not hide review items */
    }
    const pendingReview = items.filter(
      (item) => item.requiresDecision && item.status === 'pending'
    ).length
    const counts: OpenSpecReviewCounts = {
      pendingReview,
      pendingAcceptance,
      totalPending: pendingReview + pendingAcceptance
    }
    return {
      workspaceRoot: rootReal,
      workspaceFound: true,
      items,
      counts,
      generatedAt
    }
  }

  private async findReviewItem(rootReal: string, id: string): Promise<ScannedReviewItem> {
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(id)) {
      throw new OpenSpecError('無效的審核項目 id', 'INVALID_REVIEW_ID')
    }
    const scanned = await scanReviewSidecars(rootReal)
    const item = scanned.find((entry) => entry.id === id)
    if (!item) throw new OpenSpecError(`找不到審核項目：${id}`, 'REVIEW_NOT_FOUND')
    return item
  }

  async readReviewReport(input: OpenSpecReviewReportRequest): Promise<OpenSpecReviewReport> {
    if (!isRecord(input) || typeof input.id !== 'string') {
      throw new OpenSpecError('無效的審核報告查詢參數', 'VALIDATION_ERROR')
    }
    const rootReal = this.root ? await realpath(this.root).catch(() => null) : null
    if (!rootReal) throw new OpenSpecError('OpenSpec 工作區不存在', 'NO_WORKSPACE')
    const item = await this.findReviewItem(rootReal, input.id)
    if (item.error) throw new OpenSpecError(item.error, 'REVIEW_REPORT_INVALID')
    let content: string
    let hash: string
    try {
      const report = await readReviewReportContent(rootReal, item)
      content = report.content
      hash = report.hash
    } catch (error) {
      throw new OpenSpecError(
        error instanceof Error ? error.message : '無法讀取審核報告',
        'REVIEW_REPORT_INVALID'
      )
    }
    return {
      id: item.id,
      path: item.reportPath,
      title: item.title,
      content,
      hash
    }
  }

  async setReviewDecision(
    input: OpenSpecSetReviewDecisionInput
  ): Promise<OpenSpecSetReviewDecisionResult> {
    if (
      !isRecord(input) ||
      typeof input.id !== 'string' ||
      typeof input.contentHash !== 'string' ||
      !isReviewDecision(input.decision) ||
      typeof input.note !== 'string'
    ) {
      throw new OpenSpecError('無效的審核決策參數', 'VALIDATION_ERROR')
    }
    if (input.note.length > MAX_REVIEW_DECISION_NOTE) {
      throw new OpenSpecError(
        `審核註記過長（最多 ${MAX_REVIEW_DECISION_NOTE} 字元）`,
        'VALIDATION_ERROR'
      )
    }
    const rootReal = this.root ? await realpath(this.root).catch(() => null) : null
    if (!rootReal) throw new OpenSpecError('OpenSpec 工作區不存在', 'NO_WORKSPACE')
    const item = await this.findReviewItem(rootReal, input.id)
    if (item.error || !item.contentHash) {
      throw new OpenSpecError(item.error ?? '審核報告無效，無法決定', 'REVIEW_REPORT_INVALID')
    }
    if (item.contentHash !== input.contentHash) {
      throw new OpenSpecError('審核內容已變更，請重新載入後再決定', 'REVIEW_CONTENT_CHANGED')
    }
    const entry: OpenSpecReviewHistoryEntry = {
      decision: input.decision,
      note: input.note.trim(),
      decidedAt: new Date().toISOString(),
      contentHash: input.contentHash
    }
    await this.reviewDecisions.record(rootReal, item.id, entry)
    return { overview: await this.reviewOverview() }
  }

  async acceptanceOverview(): Promise<OpenSpecAcceptanceOverview> {
    const generatedAt = new Date().toISOString()
    const base = await this.overview()
    if (!base.workspaceFound || !base.workspaceRoot) {
      return {
        workspaceRoot: base.workspaceRoot,
        workspaceFound: false,
        changes: [],
        generatedAt,
        cliAvailable: base.cliAvailable,
        cliMessage: base.cliMessage
      }
    }
    const changes: OpenSpecAcceptanceChange[] = []
    for (const summary of base.changes) {
      const change = await this.buildAcceptanceChange(base.workspaceRoot, summary)
      if (change) changes.push(change)
    }
    return {
      workspaceRoot: base.workspaceRoot,
      workspaceFound: true,
      changes,
      generatedAt,
      cliAvailable: base.cliAvailable,
      cliMessage: base.cliMessage
    }
  }

  private async rebuildAcceptanceBackup(
    change: string,
    entry?: OpenSpecAcceptanceChange | null
  ): Promise<OpenSpecAcceptanceRecordDetail | null> {
    let target = entry
    if (target === undefined) {
      const overview = await this.acceptanceOverview()
      target = overview.changes.find((item) => item.name === change) ?? null
    }
    if (!target) return null

    const backups = this.acceptanceBackupsForWorkspace()
    const previous = backups.get(target.workspacePath) ?? null
    const previousContentByPath = new Map<string, OpenSpecAcceptanceItemContent>()
    for (const item of previous?.items ?? []) {
      if (!item.content) continue
      const normalized = item.path.replace(/\\/g, '/').replace(/^\.\//, '')
      if (normalized && !previousContentByPath.has(normalized)) {
        previousContentByPath.set(normalized, item.content)
      }
    }

    const items: OpenSpecAcceptanceRecordItem[] = []
    for (const location of target.acceptanceTask?.locations ?? []) {
      const normalizedPath = location.path.replace(/\\/g, '/').replace(/^\.\//, '')
      const item: OpenSpecAcceptanceRecordItem = { ...location }
      if (item.content !== undefined) delete item.content
      if (item.accepted && normalizedPath) {
        const cached = previousContentByPath.get(normalizedPath)
        if (cached) {
          item.content = cached
        } else {
          try {
            item.content = await this.readAcceptanceItem({
              change: target.name,
              path: normalizedPath
            })
          } catch {
            /* individual content failures must not block the snapshot */
          }
        }
      }
      items.push(item)
    }

    const history: OpenSpecAcceptanceRecord[] = (target.history ?? []).map((record) => {
      const clean: OpenSpecAcceptanceRecord = {
        kind: record.kind,
        change: record.change,
        path: record.path,
        label: record.label,
        accepted: record.accepted,
        at: record.at
      }
      if (record.index !== undefined) clean.index = record.index
      if (record.taskKey !== undefined) clean.taskKey = record.taskKey
      if (record.note !== undefined) clean.note = record.note
      return clean
    })

    const detail: OpenSpecAcceptanceRecordDetail = {
      change: target.name,
      workspacePath: target.workspacePath,
      title: target.title,
      summary: target.summary,
      archivedPath: previous?.archivedPath ?? null,
      archivedAt: previous?.archivedAt ?? null,
      updatedAt: new Date().toISOString(),
      acceptanceTask: target.acceptanceTask
        ? {
            line: target.acceptanceTask.line,
            checked: target.acceptanceTask.checked,
            text: target.acceptanceTask.text
          }
        : null,
      items,
      documents: target.documents.map((doc) => ({ ...doc })),
      acceptedItems: target.acceptedItems,
      totalItems: target.totalItems,
      allItemsAccepted: target.allItemsAccepted,
      acceptedCount: target.acceptedCount,
      totalDocuments: target.totalDocuments,
      allDocumentsAccepted: target.allDocumentsAccepted,
      manualAcceptancePassed: target.manualAcceptancePassed,
      completedTasks: target.completedTasks,
      totalTasks: target.totalTasks,
      validateValid: target.validateValid,
      validationMessage: target.validationMessage,
      archiveReady: target.archiveReady,
      archiveBlocked: target.archiveBlocked,
      archiveBlockers: [...target.archiveBlockers],
      history
    }
    backups.set(target.workspacePath, detail)
    return detail
  }

  async acceptanceRecords(): Promise<OpenSpecAcceptanceRecordsOverview> {
    const generatedAt = new Date().toISOString()
    const rootReal = this.root ? await realpath(this.root).catch(() => null) : null
    if (!rootReal) {
      return {
        workspaceRoot: this.root,
        workspaceFound: false,
        records: [],
        generatedAt
      }
    }
    const records: OpenSpecAcceptanceRecordSummary[] = [
      ...this.acceptanceBackupsForWorkspace().values()
    ]
      .map((detail) => ({
        change: detail.change,
        workspacePath: detail.workspacePath,
        title: detail.title,
        summary: detail.summary,
        archivedPath: detail.archivedPath,
        archivedAt: detail.archivedAt,
        updatedAt: detail.updatedAt,
        acceptedItems: detail.acceptedItems,
        totalItems: detail.totalItems,
        allItemsAccepted: detail.allItemsAccepted,
        acceptedCount: detail.acceptedCount,
        totalDocuments: detail.totalDocuments,
        allDocumentsAccepted: detail.allDocumentsAccepted,
        manualAcceptancePassed: detail.manualAcceptancePassed,
        completedTasks: detail.completedTasks,
        totalTasks: detail.totalTasks,
        recordCount:
          detail.items.length > 0 ? detail.items.length : detail.documents.length
      }))
      .sort(
        (a, b) =>
          b.updatedAt.localeCompare(a.updatedAt) ||
          a.change.localeCompare(b.change, 'en', { numeric: true, sensitivity: 'base' })
      )
    return {
      workspaceRoot: rootReal,
      workspaceFound: true,
      records,
      generatedAt
    }
  }

  async readAcceptanceRecord(
    input: OpenSpecReadAcceptanceRecordInput
  ): Promise<OpenSpecAcceptanceRecordDetail> {
    if (!isRecord(input)) {
      throw new OpenSpecError('無效的驗收記錄查詢參數', 'VALIDATION_ERROR')
    }
    validateChangeName(input.change)
    const backup = this.acceptanceBackupsForWorkspace().get(
      `openspec/changes/${input.change}`
    )
    if (!backup) {
      throw new OpenSpecError(`找不到驗收記錄：${input.change}`, 'ACCEPTANCE_RECORD_NOT_FOUND')
    }
    return cloneAcceptanceRecordDetail(backup)
  }

  private async updateAcceptanceTaskCheckbox(
    change: string,
    acceptance: Map<string, AcceptanceRecord>,
    line: number,
    checked: boolean
  ): Promise<OpenSpecAcceptanceOverview> {
    const file = await this.readTasksFile(change)
    const next = replaceTaskCheckbox(file.content, line, checked)
    await this.writeTasksFile(file.tasksPath, next)
    // Checking/unchecking [使用者驗收] updates tasks.md itself; keep an
    // existing acceptance record for tasks.md aligned with its new hash.
    const tasksKey = `openspec/changes/${change}/tasks.md`
    const existingTasks = acceptance.get(tasksKey)
    if (existingTasks) {
      acceptance.set(tasksKey, {
        hash: sha256(next),
        acceptedAt: existingTasks.acceptedAt
      })
    }
    return await this.acceptanceOverview()
  }

  async setAcceptanceItem(
    input: OpenSpecSetAcceptanceItemInput
  ): Promise<OpenSpecSetAcceptanceItemResult> {
    validateChangeName(input.change)
    if (typeof input.path !== 'string' || input.path.trim() === '' || input.path.length > 512) {
      throw new OpenSpecError('缺少或無效的驗收項目路徑', 'INVALID_PATH')
    }
    if (typeof input.index !== 'number' || !Number.isInteger(input.index) || input.index < 0) {
      throw new OpenSpecError('無效的驗收項目索引', 'VALIDATION_ERROR')
    }
    if (typeof input.accepted !== 'boolean') {
      throw new OpenSpecError('無效的驗收項目參數', 'VALIDATION_ERROR')
    }
    const normalizedPath = input.path.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    return await this.withChangeLock(input.change, async () => {
      const { dir, workspacePath } = await this.changeDir(input.change)
      const file = await this.readTasksFile(input.change)
      const tasks = scanOpenSpecTasks(file.content)
      const acceptanceTask = tasks.find((task) => task.acceptance) ?? null
      if (!acceptanceTask) {
        throw new OpenSpecError('此 change 沒有 [使用者驗收] 任務', 'TASKS_NOT_FOUND')
      }
      const taskKey = acceptanceTaskNumber(acceptanceTask.text)
      const locationsMap = await readAcceptanceLocationsMap(dir)
      const locations = taskKey ? locationsMap?.[taskKey] ?? [] : []
      if (!taskKey || locations.length === 0) {
        throw new OpenSpecError(ACCEPTANCE_SETUP_ERROR, 'ACCEPTANCE_ITEMS_NOT_FOUND')
      }
      if (input.index >= locations.length) {
        throw new OpenSpecError('無效的驗收項目索引', 'INVALID_ACCEPTANCE_ITEM')
      }
      const item = locations[input.index]
      if (!item || item.path.replace(/\\/g, '/').replace(/^\.\//, '') !== normalizedPath) {
        throw new OpenSpecError('驗收項目路徑與位置對照不符', 'ACCEPTANCE_ITEM_MISMATCH')
      }
      const acceptance = this.acceptanceForWorkspace()
      const key = acceptanceItemKey(
        `${workspacePath}/`,
        taskKey,
        input.index,
        normalizedPath
      )
      const at = new Date().toISOString()
      const note = this.acceptanceNotesForWorkspace().get(key)?.note
      if (input.accepted) {
        acceptance.set(key, {
          hash: acceptanceItemFingerprint(taskKey, input.index, item),
          acceptedAt: at
        })
      } else {
        acceptance.delete(key)
      }
      this.appendAcceptanceHistory({
        changePath: workspacePath,
        change: input.change,
        kind: 'item',
        path: normalizedPath,
        label: item.label || normalizedPath,
        accepted: input.accepted,
        at,
        index: input.index,
        taskKey,
        ...(note ? { note } : {})
      })

      let overview = await this.acceptanceOverview()
      let entry = overview.changes.find((change) => change.name === input.change) ?? null
      if (entry?.acceptanceTask) {
        const shouldCheck =
          input.accepted && entry.allItemsAccepted && !entry.acceptanceTask.checked
        const shouldUncheck =
          !input.accepted && !entry.allItemsAccepted && entry.acceptanceTask.checked
        if (shouldCheck || shouldUncheck) {
          overview = await this.updateAcceptanceTaskCheckbox(
            input.change,
            acceptance,
            entry.acceptanceTask.line,
            shouldCheck
          )
          entry = overview.changes.find((change) => change.name === input.change) ?? null
        }
      }
      if (entry) await this.rebuildAcceptanceBackup(input.change, entry)
      await this.saveAcceptanceStore()
      return {
        overview,
        change: input.change,
        index: input.index,
        path: normalizedPath,
        accepted: input.accepted,
        acceptedItems: entry?.acceptedItems ?? 0,
        totalItems: entry?.totalItems ?? locations.length,
        allItemsAccepted: entry?.allItemsAccepted ?? false,
        manualAcceptancePassed: entry?.manualAcceptancePassed ?? false,
        archiveReady: entry?.archiveReady ?? false
      }
    })
  }

  async acceptAllAcceptanceItems(
    input: OpenSpecAcceptAllAcceptanceItemsInput
  ): Promise<OpenSpecAcceptAllAcceptanceItemsResult> {
    validateChangeName(input.change)
    return await this.withChangeLock(input.change, async () => {
      const { dir, workspacePath } = await this.changeDir(input.change)
      const file = await this.readTasksFile(input.change)
      const tasks = scanOpenSpecTasks(file.content)
      const acceptanceTask = tasks.find((task) => task.acceptance) ?? null
      if (!acceptanceTask) {
        throw new OpenSpecError('此 change 沒有 [使用者驗收] 任務', 'TASKS_NOT_FOUND')
      }
      const taskKey = acceptanceTaskNumber(acceptanceTask.text)
      const locationsMap = await readAcceptanceLocationsMap(dir)
      const locations = taskKey ? locationsMap?.[taskKey] ?? [] : []
      if (!taskKey || locations.length === 0) {
        throw new OpenSpecError('此 change 沒有驗收項目位置對照', 'ACCEPTANCE_ITEMS_NOT_FOUND')
      }
      const acceptance = this.acceptanceForWorkspace()
      const notes = this.acceptanceNotesForWorkspace()
      const at = new Date().toISOString()
      const acceptedIndices: number[] = []
      const changePrefix = `${workspacePath}/`
      locations.forEach((item, index) => {
        const normalizedPath = item.path.replace(/\\/g, '/').replace(/^\.\//, '')
        const key = acceptanceItemKey(changePrefix, taskKey, index, normalizedPath)
        const fingerprint = acceptanceItemFingerprint(taskKey, index, item)
        if (acceptance.get(key)?.hash === fingerprint) return
        acceptance.set(key, { hash: fingerprint, acceptedAt: at })
        const note = notes.get(key)?.note
        this.appendAcceptanceHistory({
          changePath: workspacePath,
          change: input.change,
          kind: 'item',
          path: normalizedPath,
          label: item.label || normalizedPath,
          accepted: true,
          at,
          index,
          taskKey,
          ...(note ? { note } : {})
        })
        acceptedIndices.push(index)
      })

      let overview = await this.acceptanceOverview()
      let entry = overview.changes.find((change) => change.name === input.change) ?? null
      if (entry?.acceptanceTask && entry.allItemsAccepted && !entry.acceptanceTask.checked) {
        overview = await this.updateAcceptanceTaskCheckbox(
          input.change,
          acceptance,
          entry.acceptanceTask.line,
          true
        )
        entry = overview.changes.find((change) => change.name === input.change) ?? null
      }
      if (entry) await this.rebuildAcceptanceBackup(input.change, entry)
      await this.saveAcceptanceStore()
      return {
        overview,
        change: input.change,
        acceptedIndices,
        acceptedItems: entry?.acceptedItems ?? 0,
        totalItems: entry?.totalItems ?? locations.length,
        allItemsAccepted: entry?.allItemsAccepted ?? false,
        manualAcceptancePassed: entry?.manualAcceptancePassed ?? false,
        archiveReady: entry?.archiveReady ?? false
      }
    })
  }

  async setAcceptanceItemNote(
    input: OpenSpecSetAcceptanceItemNoteInput
  ): Promise<OpenSpecSetAcceptanceItemNoteResult> {
    validateChangeName(input.change)
    if (typeof input.path !== 'string' || input.path.trim() === '' || input.path.length > 512) {
      throw new OpenSpecError('缺少或無效的驗收項目路徑', 'INVALID_PATH')
    }
    if (typeof input.index !== 'number' || !Number.isInteger(input.index) || input.index < 0) {
      throw new OpenSpecError('無效的驗收項目索引', 'VALIDATION_ERROR')
    }
    if (typeof input.note !== 'string' || input.note.length > MAX_ACCEPTANCE_NOTE_LENGTH) {
      throw new OpenSpecError('無效的驗收註記', 'VALIDATION_ERROR')
    }
    if (input.note.includes('\u0000')) {
      throw new OpenSpecError('無效的驗收註記', 'VALIDATION_ERROR')
    }
    const normalizedPath = input.path.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    const note = input.note.trim()
    return await this.withChangeLock(input.change, async () => {
      const { dir, workspacePath } = await this.changeDir(input.change)
      const file = await this.readTasksFile(input.change)
      const tasks = scanOpenSpecTasks(file.content)
      const acceptanceTask = tasks.find((task) => task.acceptance) ?? null
      if (!acceptanceTask) {
        throw new OpenSpecError('此 change 沒有 [使用者驗收] 任務', 'TASKS_NOT_FOUND')
      }
      const taskKey = acceptanceTaskNumber(acceptanceTask.text)
      const locationsMap = await readAcceptanceLocationsMap(dir)
      const locations = taskKey ? locationsMap?.[taskKey] ?? [] : []
      if (!taskKey || locations.length === 0) {
        throw new OpenSpecError(ACCEPTANCE_SETUP_ERROR, 'ACCEPTANCE_ITEMS_NOT_FOUND')
      }
      if (input.index >= locations.length) {
        throw new OpenSpecError('無效的驗收項目索引', 'INVALID_ACCEPTANCE_ITEM')
      }
      const item = locations[input.index]
      if (!item || item.path.replace(/\\/g, '/').replace(/^\.\//, '') !== normalizedPath) {
        throw new OpenSpecError('驗收項目路徑與位置對照不符', 'ACCEPTANCE_ITEM_MISMATCH')
      }
      const notes = this.acceptanceNotesForWorkspace()
      const key = acceptanceItemKey(
        `${workspacePath}/`,
        taskKey,
        input.index,
        normalizedPath
      )
      const updatedAt = new Date().toISOString()
      if (note === '') {
        notes.delete(key)
      } else {
        notes.set(key, { note, updatedAt })
      }
      const overview = await this.acceptanceOverview()
      const entry = overview.changes.find((change) => change.name === input.change) ?? null
      if (entry) await this.rebuildAcceptanceBackup(input.change, entry)
      await this.saveAcceptanceStore()
      return {
        overview,
        change: input.change,
        index: input.index,
        path: normalizedPath,
        note
      }
    })
  }

  async setDocumentAcceptance(
    input: OpenSpecSetDocumentAcceptanceInput
  ): Promise<OpenSpecSetDocumentAcceptanceResult> {
    validateChangeName(input.change)
    if (typeof input.path !== 'string' || input.path.trim() === '' || input.path.length > 1024) {
      throw new OpenSpecError('缺少或無效的文件路徑', 'INVALID_PATH')
    }
    if (typeof input.accepted !== 'boolean' || typeof input.baseHash !== 'string' || input.baseHash === '') {
      throw new OpenSpecError('無效的驗收參數', 'VALIDATION_ERROR')
    }
    const normalized = input.path.replace(/\\/g, '/')
    const prefix = `openspec/changes/${input.change}/`
    if (
      !normalized.startsWith(prefix) ||
      normalized === prefix ||
      normalized.split('/').includes('..') ||
      !normalized.toLowerCase().endsWith('.md')
    ) {
      throw new OpenSpecError('無效的 OpenSpec 文件路徑', 'INVALID_PATH')
    }
    return await this.withChangeLock(input.change, async () => {
      const setupIssue = await this.acceptanceSetupIssueForChange(input.change)
      if (setupIssue) {
        throw new OpenSpecError(setupIssue, 'ACCEPTANCE_ITEMS_NOT_FOUND')
      }
      const document = await this.readDocument(normalized)
      if (document.hash !== input.baseHash) {
        throw new OpenSpecError('文件已變更，請重新載入後再驗收', 'DOC_CHANGED')
      }
      const acceptance = this.acceptanceForWorkspace()
      const at = new Date().toISOString()
      if (input.accepted) {
        acceptance.set(normalized, { hash: document.hash, acceptedAt: at })
      } else {
        acceptance.delete(normalized)
      }
      this.appendAcceptanceHistory({
        changePath: `openspec/changes/${input.change}`,
        change: input.change,
        kind: 'document',
        path: normalized,
        label: document.title || document.name,
        accepted: input.accepted,
        at
      })

      const overview = await this.acceptanceOverview()
      const entry = overview.changes.find((change) => change.name === input.change) ?? null
      if (entry) await this.rebuildAcceptanceBackup(input.change, entry)
      await this.saveAcceptanceStore()
      return {
        overview,
        change: input.change,
        path: normalized,
        accepted: input.accepted,
        manualAcceptancePassed: entry?.manualAcceptancePassed ?? false,
        archiveReady: entry?.archiveReady ?? false
      }
    })
  }

  private async acceptanceSetupIssueForChange(change: string): Promise<string | null> {
    const { dir } = await this.changeDir(change)
    const file = await this.readTasksFile(change)
    const tasks = scanOpenSpecTasks(file.content)
    const acceptanceTask = tasks.find((task) => task.acceptance) ?? null
    if (!acceptanceTask) return null
    const taskKey = acceptanceTaskNumber(acceptanceTask.text)
    const locationsMap = await readAcceptanceLocationsMap(dir)
    const locations = taskKey ? locationsMap?.[taskKey] ?? [] : []
    return !taskKey || locations.length === 0 ? ACCEPTANCE_SETUP_ERROR : null
  }

  private async readTasksFile(change: string): Promise<{ dir: string; tasksPath: string; content: string; hash: string }> {
    const { dir } = await this.changeDir(change)
    const tasksPath = path.join(dir, 'tasks.md')
    const stat = await lstat(tasksPath).catch(() => null)
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw new OpenSpecError(`找不到 tasks.md：${change}`, 'TASKS_NOT_FOUND')
    }
    const content = await readFile(tasksPath, 'utf8')
    return { dir, tasksPath, content, hash: sha256(content) }
  }

  private async writeTasksFile(tasksPath: string, content: string): Promise<void> {
    const tmp = `${tasksPath}.mia-tmp-${process.pid}-${Date.now()}`
    await writeFile(tmp, content, 'utf8')
    await rename(tmp, tasksPath)
  }

  async toggleTask(input: OpenSpecTaskToggleInput): Promise<OpenSpecTaskToggleResult> {
    validateChangeName(input.change)
    if (!Number.isInteger(input.line) || input.line < 1) {
      throw new OpenSpecError('無效的任務行號', 'VALIDATION_ERROR')
    }
    if (typeof input.checked !== 'boolean' || typeof input.baseHash !== 'string') {
      throw new OpenSpecError('無效的任務切換參數', 'VALIDATION_ERROR')
    }
    return await this.withChangeLock(input.change, async () => {
      const file = await this.readTasksFile(input.change)
      if (file.hash !== input.baseHash) {
        throw new OpenSpecError('tasks.md 已變更，請重新載入後再試', 'TASKS_CHANGED')
      }
      const target = scanOpenSpecTasks(file.content).find((task) => task.line === input.line)
      if (target?.acceptance) {
        throw new OpenSpecError(
          '人工驗收任務由驗收項目／文件驗收流程自動勾選，不支援手動點選',
          'ACCEPTANCE_TASK_MANAGED'
        )
      }
      const next = replaceTaskCheckbox(file.content, input.line, input.checked)
      await this.writeTasksFile(file.tasksPath, next)
      const verify = await readFile(file.tasksPath, 'utf8')
      return {
        change: input.change,
        content: verify,
        hash: sha256(verify),
        tasks: scanOpenSpecTasks(verify)
      }
    })
  }

  async setAllTasks(input: OpenSpecSetAllTasksInput): Promise<OpenSpecTaskToggleResult> {
    validateChangeName(input.change)
    if (typeof input.checked !== 'boolean' || typeof input.baseHash !== 'string') {
      throw new OpenSpecError('無效的任務設定參數', 'VALIDATION_ERROR')
    }
    return await this.withChangeLock(input.change, async () => {
      const file = await this.readTasksFile(input.change)
      if (file.hash !== input.baseHash) {
        throw new OpenSpecError('tasks.md 已變更，請重新載入後再試', 'TASKS_CHANGED')
      }
      const next = replaceAllTaskCheckboxes(file.content, input.checked)
      await this.writeTasksFile(file.tasksPath, next)
      const verify = await readFile(file.tasksPath, 'utf8')
      return {
        change: input.change,
        content: verify,
        hash: sha256(verify),
        tasks: scanOpenSpecTasks(verify)
      }
    })
  }

  private async readDeclaredDependencies(rootReal: string, change: string): Promise<string[]> {
    const metadataPath = path.join(rootReal, 'openspec', 'changes', change, '.openspec.yaml')
    const content = await readFile(metadataPath, 'utf8').catch(() => null)
    if (!content) return []
    try {
      const parsed = parseYaml(content) as unknown
      if (!isRecord(parsed)) return []
      for (const key of [
        'x-mia-dependsOn',
        'x-mia-depends_on',
        'x-dependsOn',
        'dependsOn',
        'depends_on'
      ]) {
        if (key in parsed) return normalizeDependencyNames(parsed[key])
      }
    } catch {
      /* malformed metadata adds no dependencies */
    }
    return []
  }

  private async prerequisiteBlockerReason(
    rootReal: string,
    dependency: string
  ): Promise<string | null> {
    if (
      dependency === '' ||
      dependency === '.' ||
      dependency === '..' ||
      dependency === 'archive' ||
      /[\s/\\\0]/.test(dependency)
    ) {
      return '依賴 change 名稱無效'
    }
    const changesRoot = path.join(rootReal, 'openspec', 'changes')
    const archiveRoot = path.join(changesRoot, 'archive')
    const archivedEntries = await readdir(archiveRoot, { withFileTypes: true }).catch(() => [])
    for (const entry of archivedEntries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
      const match = /^\d{4}-\d{2}-\d{2}-(.+)$/.exec(entry.name)
      const archivedName = match ? match[1] : entry.name
      if (archivedName === dependency) return null
    }
    const dependencyDir = path.join(changesRoot, dependency)
    const stat = await lstat(dependencyDir).catch(() => null)
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      return '找不到前置 change（尚未建立或已歸檔）'
    }
    const tasksPath = path.join(dependencyDir, 'tasks.md')
    const tasksStat = await lstat(tasksPath).catch(() => null)
    if (!tasksStat || tasksStat.isSymbolicLink() || !tasksStat.isFile()) return '缺少 tasks.md'
    const content = await readFile(tasksPath, 'utf8').catch(() => null)
    if (content === null) return '無法讀取 tasks.md'
    const tasks = scanOpenSpecTasks(content)
    if (tasks.length === 0) return 'tasks.md 沒有可驗證的任務'
    const completed = tasks.filter((task) => task.checked).length
    if (completed < tasks.length) return `尚未完成（${completed}/${tasks.length} 項）`
    return null
  }

  private async collectPrerequisiteBlockers(
    rootReal: string,
    change: string
  ): Promise<OpenSpecApplyBlocker[]> {
    const dependencies = await this.readDeclaredDependencies(rootReal, change)
    const blockers: OpenSpecApplyBlocker[] = []
    for (const dependency of dependencies) {
      if (dependency === change) {
        blockers.push({ change: dependency, reason: '不可依賴自身' })
        continue
      }
      const reason = await this.prerequisiteBlockerReason(rootReal, dependency)
      if (reason) blockers.push({ change: dependency, reason })
    }
    return blockers
  }

  async preflightApply(change: string): Promise<OpenSpecApplyPreflight> {
    validateChangeName(change)
    const { rootReal } = await this.changeDir(change)
    const file = await this.readTasksFile(change)
    const tasks = scanOpenSpecTasks(file.content)
    if (tasks.length === 0) {
      throw new OpenSpecError(`找不到可套用的 tasks：${change}`, 'TASKS_NOT_FOUND')
    }
    const setupIssue = await this.acceptanceSetupIssueForChange(change)
    if (setupIssue) {
      throw new OpenSpecError(setupIssue, 'ACCEPTANCE_ITEMS_NOT_FOUND')
    }
    const remaining = tasks.filter((task) => !task.checked && !task.acceptance)
    if (remaining.length === 0) {
      const pendingAcceptance = tasks.some((task) => !task.checked && task.acceptance)
      throw new OpenSpecError(
        pendingAcceptance
          ? '所有實作任務已完成，等待使用者驗收'
          : '所有實作任務已完成',
        'NOTHING_TO_APPLY'
      )
    }
    const blockers = await this.collectPrerequisiteBlockers(rootReal, change)
    return {
      change,
      canApply: blockers.length === 0,
      blockers,
      remainingTasks: remaining.map((task) => task.text)
    }
  }

  cancelApply(): OpenSpecApplyState {
    const child = this.applyChild
    if (!child || this.applyState.status !== 'running') return this.getApplyState()
    if (!this.applyCancelRequested) {
      this.applyCancelRequested = true
      this.applyState = {
        ...this.applyState,
        cancelling: true,
        message: '正在取消 Apply…'
      }
      this.emitApplyState()
      this.signalApplyTree(child, 'SIGTERM')
      if (!this.applyKillTimer) {
        this.applyKillTimer = setTimeout(() => {
          this.applyKillTimer = null
          if (this.applyChild && this.applyCancelRequested) {
            this.signalApplyTree(child, 'SIGKILL')
          }
        }, 1800)
        this.applyKillTimer.unref?.()
      }
    }
    return cloneApplyState(this.applyState)
  }

  async apply(change: string): Promise<OpenSpecApplyState> {
    validateChangeName(change)
    const { rootReal } = await this.changeDir(change)
    if (this.applyChild && this.applyState.status === 'running') {
      throw new OpenSpecError(
        `已有 Apply 正在執行：${this.applyState.change ?? '未知 change'}`,
        'APPLY_IN_PROGRESS'
      )
    }
    const file = await this.readTasksFile(change)
    const tasks = scanOpenSpecTasks(file.content)
    if (tasks.length === 0) {
      throw new OpenSpecError(`找不到可套用的 tasks：${change}`, 'TASKS_NOT_FOUND')
    }
    const setupIssue = await this.acceptanceSetupIssueForChange(change)
    if (setupIssue) {
      throw new OpenSpecError(setupIssue, 'ACCEPTANCE_ITEMS_NOT_FOUND')
    }
    const remaining = tasks.filter((task) => !task.checked && !task.acceptance)
    if (remaining.length === 0) {
      const pendingAcceptance = tasks.some((task) => !task.checked && task.acceptance)
      throw new OpenSpecError(
        pendingAcceptance
          ? '所有實作任務已完成，等待使用者驗收'
          : '所有實作任務已完成',
        'NOTHING_TO_APPLY'
      )
    }
    const blockers = await this.collectPrerequisiteBlockers(rootReal, change)
    if (blockers.length > 0) {
      throw new OpenSpecError(
        `無法套用 ${change}：前置 change 尚未完成：${blockers
          .map((blocker) => `${blocker.change}（${blocker.reason}）`)
          .join('；')}`,
        'PREREQUISITE_INCOMPLETE'
      )
    }
    const binary = await resolveOpencodeBinary()
    const prompt = buildApplyPrompt(
      change,
      remaining.map((task) => task.text)
    )
    const startedAtMs = Date.now()
    const startedAt = new Date(startedAtMs).toISOString()
    const recorder = createApplyTraceRecorder(startedAtMs, rootReal)
    this.applyCancelRequested = false
    this.lastApplyCheckFingerprint = null
    if (this.applyKillTimer) {
      clearTimeout(this.applyKillTimer)
      this.applyKillTimer = null
    }
    this.applyState = {
      change,
      status: 'running',
      startedAt,
      finishedAt: null,
      message: `套用 ${remaining.length} 項實作任務中…`,
      outputTail: '',
      cancelling: false,
      trace: recorder.snapshot(startedAtMs),
      checks: []
    }

    let child: ChildProcess
    try {
      child = spawn(
        binary,
        ['run', '--auto', '--format', 'json', '--title', `Apply ${change}`, prompt],
        {
          cwd: rootReal,
          env: buildOpencodeEnv(binary),
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32'
        }
      )
    } catch (error) {
      const message =
        error instanceof Error
          ? `無法啟動 OpenCode CLI：${error.message}`
          : '無法啟動 OpenCode CLI'
      const finishedAt = new Date().toISOString()
      recorder.finish('failed', Date.now(), {
        status: 'failed',
        detail: message,
        startMs: Date.now(),
        endMs: Date.now()
      })
      this.applyState = {
        ...this.applyState,
        status: 'failed',
        finishedAt,
        message,
        cancelling: false,
        trace: recorder.snapshot(),
        checks: this.appendApplyCheck(
          this.applyState,
          { checkedAt: finishedAt, status: 'failed', message },
          true
        )
      }
      this.lastApplyCheckFingerprint = `${this.currentTasksFingerprint(change)}:failed`
      this.persistApplyFailure(this.applyState)
      this.emitApplyState()
      throw new OpenSpecError(message, 'APPLY_START_FAILED')
    }
    this.applyChild = child
    this.emitApplyState()

    let settled = false
    let stdoutBuffer = ''
    let lastAssistantReport = ''
    const clearOutputTimer = (): void => {
      if (this.applyOutputTimer) {
        clearTimeout(this.applyOutputTimer)
        this.applyOutputTimer = null
      }
    }
    const clearKillTimer = (): void => {
      if (this.applyKillTimer) {
        clearTimeout(this.applyKillTimer)
        this.applyKillTimer = null
      }
    }
    const scheduleEmit = (): void => {
      if (this.applyOutputTimer) return
      this.applyOutputTimer = setTimeout(() => {
        this.applyOutputTimer = null
        if (this.disposed || this.applyState.status !== 'running') return
        this.applyState = { ...this.applyState, trace: recorder.snapshot(Date.now()) }
        this.emitApplyState()
      }, 120)
    }
    const appendLog = (text: string): void => {
      if (!text) return
      this.applyState = {
        ...this.applyState,
        outputTail: `${this.applyState.outputTail}${text}`.slice(-8000)
      }
      scheduleEmit()
    }
    const handleStdoutLine = (line: string): void => {
      const trimmed = line.trim()
      if (!trimmed) return
      const event = parseOpenCodeEventLine(trimmed)
      if (event) {
        const text = eventAssistantText(event)
        if (text) lastAssistantReport = text
        const summary = recorder.recordEvent(event, Date.now())
        if (summary) appendLog(`${summary}\n`)
        else scheduleEmit()
      } else {
        appendLog(`${trimmed}\n`)
      }
    }
    const handleStdout = (chunk: unknown): void => {
      const text = String(chunk ?? '')
      if (!text) return
      stdoutBuffer += text
      let newlineIndex = stdoutBuffer.indexOf('\n')
      while (newlineIndex >= 0) {
        const line = stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '')
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1)
        handleStdoutLine(line)
        newlineIndex = stdoutBuffer.indexOf('\n')
      }
      if (stdoutBuffer.length > 1024 * 1024) {
        appendLog(`${stdoutBuffer.slice(-8000)}\n`)
        stdoutBuffer = ''
      }
    }
    const handleStderr = (chunk: unknown): void => {
      const text = String(chunk ?? '')
      if (text) appendLog(text)
    }
    const failApply = (message: string): void => {
      if (settled) return
      settled = true
      this.applyChild = null
      this.applyCancelRequested = false
      clearOutputTimer()
      clearKillTimer()
      if (this.disposed) return
      const now = Date.now()
      const finishedAt = new Date(now).toISOString()
      recorder.finish('failed', now, {
        status: 'failed',
        detail: message,
        startMs: now,
        endMs: now
      })
      this.applyState = {
        ...this.applyState,
        status: 'failed',
        finishedAt,
        message,
        cancelling: false,
        trace: recorder.snapshot(),
        checks: this.appendApplyCheck(
          this.applyState,
          { checkedAt: finishedAt, status: 'failed', message },
          true
        )
      }
      this.lastApplyCheckFingerprint = `${this.currentTasksFingerprint(change)}:failed`
      this.persistApplyFailure(this.applyState)
      this.emitApplyState()
    }
    child.stdout?.on('data', handleStdout)
    child.stderr?.on('data', handleStderr)
    child.on('error', (error) => {
      const notFound = (error as NodeJS.ErrnoException).code === 'ENOENT'
      failApply(
        notFound
          ? '找不到 OpenCode CLI，請安裝 OpenCode 或設定 MIA_OPENCODE_BIN'
          : `無法啟動 OpenCode CLI：${error.message}`
      )
    })
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      this.applyChild = null
      const closeMs = Date.now()
      clearOutputTimer()
      clearKillTimer()
      if (stdoutBuffer.trim()) {
        const rest = stdoutBuffer.trim()
        stdoutBuffer = ''
        const event = parseOpenCodeEventLine(rest)
        if (event) {
          const summary = recorder.recordEvent(event, closeMs)
          if (summary) {
            this.applyState = {
              ...this.applyState,
              outputTail: `${this.applyState.outputTail}${summary}\n`.slice(-8000)
            }
          }
        } else {
          this.applyState = {
            ...this.applyState,
            outputTail: `${this.applyState.outputTail}${rest}\n`.slice(-8000)
          }
        }
      }
      const cancelled = this.applyCancelRequested
      this.applyCancelRequested = false
      void (async () => {
        if (this.disposed) return
        let status: OpenSpecApplyState['status'] = 'failed'
        let message = ''
        let verifyStatus: OpenSpecApplySpanStatus = 'failed'
        let verifyDetail = ''
        let verifyStart = closeMs
        let verifyEnd = closeMs
        let traceStatus: OpenSpecApplySpanStatus = 'failed'
        let remainingTaskDetails: OpenSpecApplyRemainingTask[] = []
        if (cancelled) {
          status = 'cancelled'
          message = 'Apply 已取消'
          verifyStatus = 'cancelled'
          verifyDetail = '使用者已取消執行；保留目前已完成的任務進度'
          verifyEnd = Date.now()
          traceStatus = 'cancelled'
        } else if (code === 0) {
          verifyStart = Date.now()
          const verify = await this.readTasksFile(change).catch(() => null)
          if (!verify) {
            status = 'failed'
            message = 'Apply 結束但無法讀取 tasks.md'
            verifyDetail = message
          } else {
            const after = scanOpenSpecTasks(verify.content)
            const remainingAfterTasks = after.filter((task) => !task.checked && !task.acceptance)
            const remainingAfter = remainingAfterTasks.length
            if (remainingAfter > 0) {
              status = 'failed'
              message = `Apply 結束但仍有 ${remainingAfter} 項實作任務未完成`
              verifyDetail = message
              remainingTaskDetails = buildRemainingTaskDetails(after, lastAssistantReport)
            } else {
              const setupIssue = await this.acceptanceSetupIssueForChange(change).catch(
                () => ACCEPTANCE_SETUP_ERROR
              )
              if (setupIssue) {
                status = 'failed'
                message = `Apply 完成但人工驗收項目尚未設定：${setupIssue}`
                verifyDetail = message
              } else {
                status = 'completed'
                message = 'Apply 完成，等待使用者驗收'
                verifyStatus = 'completed'
                verifyDetail = '所有實作任務已完成，等待使用者驗收'
                traceStatus = 'completed'
              }
            }
          }
          verifyEnd = Date.now()
        } else if (signal) {
          status = 'failed'
          message = `Apply 已中止（${signal}）`
          verifyDetail = message
          verifyEnd = Date.now()
          traceStatus = 'failed'
        } else {
          const tail =
            this.applyState.outputTail
              .trim()
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
              .slice(-1)[0] ?? ''
          message =
            `Apply 失敗（exit ${code ?? 'unknown'}）${tail ? `：${tail}` : ''}`.slice(0, 500)
          verifyDetail = message
          verifyEnd = Date.now()
          traceStatus = 'failed'
        }
        if (status === 'failed' && remainingTaskDetails.length === 0) {
          const latestTasks = await this.readTasksFile(change).catch(() => null)
          if (latestTasks) {
            remainingTaskDetails = buildRemainingTaskDetails(
              scanOpenSpecTasks(latestTasks.content),
              lastAssistantReport
            )
          }
        }
        const finalAgentReport = lastAssistantReport.trim().slice(0, 6000)
        if (this.disposed) return
        recorder.finish(traceStatus, closeMs, {
          status: verifyStatus,
          detail: verifyDetail,
          startMs: verifyStart,
          endMs: verifyEnd
        })
        const nextApplyState: OpenSpecApplyState = {
          ...this.applyState,
          status,
          finishedAt: new Date(Math.max(verifyEnd, closeMs)).toISOString(),
          message,
          cancelling: false,
          trace: recorder.snapshot(Math.max(verifyEnd, closeMs))
        }
        if (status === 'failed') {
          if (remainingTaskDetails.length > 0) nextApplyState.remainingTasks = remainingTaskDetails
          if (finalAgentReport) nextApplyState.agentReport = finalAgentReport
        } else {
          delete nextApplyState.remainingTasks
          delete nextApplyState.agentReport
        }
        if (status === 'failed' || status === 'completed') {
          const checkStatus: OpenSpecApplyCheckStatus = status === 'completed' ? 'passed' : 'failed'
          const checkedAt = nextApplyState.finishedAt ?? new Date().toISOString()
          nextApplyState.checks = this.appendApplyCheck(
            nextApplyState,
            {
              checkedAt,
              status: checkStatus,
              message: status === 'completed' ? verifyDetail || message : message,
              ...(status === 'failed' && remainingTaskDetails.length > 0
                ? { remainingTaskCount: remainingTaskDetails.length }
                : {})
            },
            true
          )
          this.lastApplyCheckFingerprint = `${this.currentTasksFingerprint(change)}:${checkStatus}`
        }
        this.applyState = nextApplyState
        this.persistApplyFailure(this.applyState)
        this.emitApplyState()
      })()
    })
    return cloneApplyState(this.applyState)
  }

  async archive(change: string): Promise<OpenSpecArchiveResult> {
    validateChangeName(change)
    const { rootReal } = await this.changeDir(change)
    return await this.withChangeLock(change, async () => {
      let listed: Map<string, ListedChange>
      try {
        const { stdout } = await runOpenspec(rootReal, ['list', '--json'])
        listed = parseListedChanges(stdout)
      } catch (error) {
        throw new OpenSpecError(
          error instanceof OpenspecCommandError
            ? commandErrorDetail(error, error.stdout, error.stderr)
            : error instanceof Error
              ? error.message
              : String(error),
          'OPENSPEC_CLI_FAILED'
        )
      }
      const entry = listed.get(change)
      const completed = entry?.completedTasks ?? 0
      const total = entry?.totalTasks ?? 0
      if (!(total > 0 && completed === total)) {
        throw new OpenSpecError(
          total > 0
            ? `tasks 尚未完成：${completed}/${total}，無法歸檔`
            : '找不到 tasks（0/0），無法歸檔',
          'TASKS_INCOMPLETE'
        )
      }
      try {
        await runOpenspec(rootReal, ['validate', change, '--strict', '--json'])
      } catch (error) {
        throw new OpenSpecError(
          error instanceof OpenspecCommandError
            ? commandErrorDetail(error, error.stdout, error.stderr) || 'openspec validate 執行失敗'
            : error instanceof Error
              ? error.message
              : String(error),
          'VALIDATE_FAILED'
        )
      }
      const prerequisiteBlockers = await this.collectPrerequisiteBlockers(rootReal, change)
      if (prerequisiteBlockers.length > 0) {
        throw new OpenSpecError(
          `前置 change 尚未完成：${prerequisiteBlockers
            .map((blocker) => `${blocker.change}（${blocker.reason}）`)
            .join('；')}`,
          'PREREQUISITE_INCOMPLETE'
        )
      }
      const finalOverview = await this.acceptanceOverview()
      const finalEntry =
        finalOverview.changes.find((item) => item.name === change) ?? null
      if (finalEntry?.acceptanceSetupError) {
        throw new OpenSpecError(ACCEPTANCE_SETUP_BLOCKER, 'ACCEPTANCE_ITEMS_NOT_FOUND')
      }
      if (finalEntry && !finalEntry.manualAcceptancePassed) {
        throw new OpenSpecError('人工驗收尚未完成，無法歸檔', 'ACCEPTANCE_INCOMPLETE')
      }
      if (finalEntry) await this.rebuildAcceptanceBackup(change, finalEntry)
      await this.saveAcceptanceStore()

      try {
        await runOpenspec(rootReal, ['archive', change, '--yes', '--json'])
      } catch (error) {
        throw new OpenSpecError(
          error instanceof OpenspecCommandError
            ? commandErrorDetail(error, error.stdout, error.stderr) || 'openspec archive 執行失敗'
            : error instanceof Error
              ? error.message
              : String(error),
          'ARCHIVE_FAILED'
        )
      }
      const archiveRoot = path.join(rootReal, 'openspec', 'changes', 'archive')
      const entries = await readdir(archiveRoot, { withFileTypes: true }).catch(() => [])
      const match = entries
        .filter((item) => item.isDirectory() && item.name.endsWith(`-${change}`))
        .map((item) => item.name)
        .sort()
        .reverse()[0]
      const archivedPath = match ? `openspec/changes/archive/${match}` : null
      const archivedAt = new Date().toISOString()
      const changePath = `openspec/changes/${change}`
      const backups = this.acceptanceBackupsForWorkspace()
      const latestBackup = backups.get(changePath)
      let backupUpdated = false
      if (latestBackup) {
        backups.set(changePath, {
          ...latestBackup,
          archivedPath,
          archivedAt,
          updatedAt: archivedAt
        })
        backupUpdated = true
      }
      const acceptance = this.acceptanceForWorkspace()
      const notes = this.acceptanceNotesForWorkspace()
      const history = this.acceptanceHistoryForWorkspace()
      let changed = backupUpdated
      const prefix = `${changePath}/`
      for (const key of [...acceptance.keys()]) {
        if (key.startsWith(prefix)) {
          acceptance.delete(key)
          changed = true
        }
      }
      for (const key of [...notes.keys()]) {
        if (key.startsWith(prefix)) {
          notes.delete(key)
          changed = true
        }
      }
      for (let i = history.length - 1; i >= 0; i -= 1) {
        if (history[i].changePath === changePath) {
          history.splice(i, 1)
          changed = true
        }
      }
      if (changed) await this.saveAcceptanceStore().catch(() => {})
      return {
        ok: true,
        change,
        archivedPath
      }
    })
  }
}

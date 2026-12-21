import path from 'node:path'
import type {
  OpenSpecApplySpan,
  OpenSpecApplySpanKind,
  OpenSpecApplySpanStatus,
  OpenSpecApplyTrace
} from '../../shared/types'

const MAX_DETAIL_CHARS = 180
const MAX_LOG_DETAIL_CHARS = 120

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as JsonRecord
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function truncate(text: string, max: number): string {
  const clean = oneLine(text)
  if (clean.length <= max) return clean
  return `${clean.slice(0, max - 1)}…`
}

function formatMs(ms: number): string {
  const value = Math.max(0, Math.round(ms))
  if (value < 1000) return `${value} ms`
  return `${(value / 1000).toFixed(2)} s`
}

export function parseOpenCodeEventLine(line: string): JsonRecord | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    return asRecord(JSON.parse(trimmed))
  } catch {
    return null
  }
}

function classifyTool(tool: string): OpenSpecApplySpanKind {
  const name = tool.toLowerCase()
  if (['read', 'read_file', 'list', 'list_dir'].includes(name)) return 'tool-read'
  if (['glob', 'grep', 'search', 'find', 'lsp', 'code_search'].includes(name)) return 'tool-search'
  if (['edit', 'write', 'apply_patch', 'patch', 'multiedit', 'write_file'].includes(name)) {
    return 'tool-edit'
  }
  if (['bash', 'shell', 'terminal', 'run_command'].includes(name)) return 'tool-command'
  if (['todo', 'todowrite', 'todoread', 'todo_write', 'todo_read'].includes(name)) return 'tool-task'
  return 'tool-other'
}

export function createApplyTraceRecorder(
  startedAtMs: number,
  rootDir: string
): ApplyTraceRecorder {
  return new ApplyTraceRecorder(startedAtMs, rootDir)
}

export class ApplyTraceRecorder {
  private readonly startedAtMs: number
  private readonly rootDir: string
  private readonly spansById = new Map<string, OpenSpecApplySpan>()
  private readonly stepByMessage = new Map<string, string>()
  private readonly trace: OpenSpecApplyTrace
  private lastStepId: string | null = null
  private stepSeq = 0
  private toolSeq = 0
  private textSeq = 0

  constructor(startedAtMs: number, rootDir: string) {
    this.startedAtMs = startedAtMs
    this.rootDir = rootDir
    this.trace = {
      sessionId: null,
      model: null,
      spans: [],
      steps: 0,
      toolCalls: 0,
      tokensIn: 0,
      tokensOut: 0,
      elapsedMs: 0
    }
    this.addSpan({
      id: 'session',
      kind: 'session',
      label: 'OpenCode CLI',
      detail: '啟動 OpenCode 並載入 OpenSpec 指示',
      status: 'running',
      startMs: 0,
      durationMs: 0
    })
  }

  private addSpan(span: OpenSpecApplySpan): void {
    this.trace.spans.push(span)
    this.spansById.set(span.id, span)
  }

  private offsetOf(rawTimestamp: number | null, nowMs: number): number {
    const reference = rawTimestamp ?? nowMs
    return Math.max(0, reference - this.startedAtMs)
  }

  private closeSession(offsetMs: number, status: OpenSpecApplySpanStatus = 'completed'): void {
    const session = this.spansById.get('session')
    if (!session || session.status !== 'running') return
    session.status = status
    session.durationMs = Math.max(session.durationMs, Math.max(0, offsetMs))
  }

  private describePath(rawPath: string): string {
    const normalized = rawPath.replace(/\\/g, '/')
    const relative = path.relative(this.rootDir, rawPath)
    const display =
      relative && !relative.startsWith('..') && !path.isAbsolute(relative)
        ? relative.replace(/\\/g, '/')
        : normalized
    return truncate(display, MAX_DETAIL_CHARS)
  }

  private describeToolInput(tool: string, input: JsonRecord): string {
    if (Array.isArray(input.todos)) return `${input.todos.length} 項待辦`
    if (typeof input.path === 'string' && input.path.trim() !== '') {
      return this.describePath(input.path)
    }
    if (typeof input.filePath === 'string' && input.filePath.trim() !== '') {
      return this.describePath(input.filePath)
    }
    if (typeof input.command === 'string' && input.command.trim() !== '') {
      return `$ ${truncate(input.command, MAX_DETAIL_CHARS)}`
    }
    if (typeof input.pattern === 'string' && input.pattern.trim() !== '') {
      const base = typeof input.path === 'string' ? ` @ ${this.describePath(input.path)}` : ''
      return `/${truncate(input.pattern, 120)}/${base}`
    }
    if (typeof input.query === 'string' && input.query.trim() !== '') {
      return truncate(input.query, MAX_DETAIL_CHARS)
    }
    if (typeof input.url === 'string' && input.url.trim() !== '') {
      return truncate(input.url, MAX_DETAIL_CHARS)
    }
    if (typeof input.description === 'string' && input.description.trim() !== '') {
      return truncate(input.description, MAX_DETAIL_CHARS)
    }
    if (typeof input.title === 'string' && input.title.trim() !== '') {
      return truncate(input.title, MAX_DETAIL_CHARS)
    }
    const keys = Object.keys(input)
    if (keys.length > 0) {
      return truncate(
        keys
          .slice(0, 3)
          .map((key) => `${key}=${truncate(String(input[key] ?? ''), 48)}`)
          .join(' · '),
        MAX_DETAIL_CHARS
      )
    }
    return truncate(tool, MAX_DETAIL_CHARS)
  }

  private resolveStepSpan(
    part: JsonRecord,
    offsetMs: number
  ): OpenSpecApplySpan | null {
    const messageId = asString(part.messageID)
    const partId = asString(part.id)
    const mappedId =
      (messageId ? this.stepByMessage.get(messageId) : null) ??
      (partId ? this.stepByMessage.get(partId) : null)
    if (mappedId) return this.spansById.get(mappedId) ?? null
    if (this.lastStepId) return this.spansById.get(this.lastStepId) ?? null
    this.stepSeq += 1
    const span: OpenSpecApplySpan = {
      id: `step:${messageId ?? partId ?? `seq-${this.stepSeq}`}`,
      kind: 'step',
      label: 'Agent 步驟',
      detail: '模型推理與工具選擇',
      status: 'running',
      startMs: offsetMs,
      durationMs: 0
    }
    this.addSpan(span)
    this.trace.steps += 1
    this.lastStepId = span.id
    return span
  }

  recordEvent(event: JsonRecord, nowMs: number = Date.now()): string | null {
    const part = asRecord(event.part)
    const timestamp = asNumber(event.timestamp)
    const offsetMs = this.offsetOf(timestamp, nowMs)
    const sessionId = asString(event.sessionID) ?? asString(part?.sessionID)
    if (sessionId) this.trace.sessionId = sessionId
    const model = asString(event.model) ?? asString(part?.model)
    if (model) this.trace.model = model

    const type = asString(event.type)
    if (!type) return null
    if (type === 'reasoning') return null

    this.closeSession(offsetMs)

    if (type === 'step_start') {
      this.stepSeq += 1
      const messageId = asString(part?.messageID)
      const partId = asString(part?.id)
      const key = messageId ?? partId ?? `seq-${this.stepSeq}`
      const id = `step:${key}`
      if (!this.spansById.has(id)) {
        const span: OpenSpecApplySpan = {
          id,
          kind: 'step',
          label: 'Agent 步驟',
          detail: '模型推理與工具選擇',
          status: 'running',
          startMs: offsetMs,
          durationMs: 0
        }
        this.addSpan(span)
        if (messageId) this.stepByMessage.set(messageId, id)
        if (partId) this.stepByMessage.set(partId, id)
        this.lastStepId = id
        this.trace.steps += 1
      }
      return `> 步驟 ${this.trace.steps} 開始（${formatMs(offsetMs)}）`
    }

    if (type === 'tool_use') {
      const tool = asString(part?.tool) ?? 'tool'
      const state = asRecord(part?.state)
      const input = asRecord(state?.input) ?? {}
      const timing = asRecord(state?.time)
      const startAbs = asNumber(timing?.start) ?? timestamp ?? nowMs
      const endAbs = asNumber(timing?.end) ?? timestamp ?? nowMs
      const startMs = Math.max(0, startAbs - this.startedAtMs)
      const durationMs = Math.max(0, endAbs - startAbs)
      const rawStatus = asString(state?.status)
      const status: OpenSpecApplySpanStatus =
        rawStatus === 'error' || rawStatus === 'failed'
          ? 'failed'
          : rawStatus === 'running' || rawStatus === 'pending'
            ? 'running'
            : 'completed'
      this.toolSeq += 1
      const id = `tool:${asString(part?.id) ?? asString(part?.partID) ?? `seq-${this.toolSeq}`}`
      const detail = this.describeToolInput(tool, input)
      const existing = this.spansById.get(id)
      if (existing) {
        existing.status = status
        existing.detail = detail
        existing.durationMs = Math.max(existing.durationMs, durationMs)
      } else {
        this.addSpan({
          id,
          kind: classifyTool(tool),
          label: truncate(tool, 48),
          detail: truncate(detail, MAX_DETAIL_CHARS),
          status,
          startMs,
          durationMs
        })
        this.trace.toolCalls += 1
      }
      return `> 工具 ${tool}：${truncate(detail, MAX_LOG_DETAIL_CHARS)}（${formatMs(durationMs)}）`
    }

    if (type === 'text') {
      const text = asString(part?.text)?.trim()
      if (!text) return null
      const timing = asRecord(part?.time)
      const startAbs = asNumber(timing?.start) ?? timestamp ?? nowMs
      const endAbs = asNumber(timing?.end) ?? timestamp ?? nowMs
      const startMs = Math.max(0, startAbs - this.startedAtMs)
      const durationMs = Math.max(0, endAbs - startAbs)
      const detail = truncate(text, MAX_DETAIL_CHARS)
      this.textSeq += 1
      const id = `text:${asString(part?.id) ?? `seq-${this.textSeq}`}`
      if (!this.spansById.has(id)) {
        this.addSpan({
          id,
          kind: 'output',
          label: 'Agent 回覆',
          detail,
          status: 'completed',
          startMs,
          durationMs
        })
      }
      return `> 回覆：${truncate(detail, MAX_LOG_DETAIL_CHARS)}`
    }

    if (type === 'step_finish') {
      const span = this.resolveStepSpan(part ?? {}, offsetMs)
      if (span) {
        span.status = 'completed'
        span.durationMs = Math.max(0, offsetMs - span.startMs)
        const tokens = asRecord(part?.tokens)
        const tokensIn = asNumber(tokens?.input) ?? 0
        const tokensOut = asNumber(tokens?.output) ?? 0
        span.tokensIn = tokensIn
        span.tokensOut = tokensOut
        this.trace.tokensIn += tokensIn
        this.trace.tokensOut += tokensOut
        const reason = asString(part?.reason)
        if (reason === 'stop') span.detail = '完成回覆'
        else if (reason === 'tool-calls') span.detail = '工具選擇與推理'
        if (this.lastStepId === span.id) this.lastStepId = null
        return `> 步驟完成（${formatMs(span.durationMs)}，tokens ${tokensIn}/${tokensOut}）`
      }
      return null
    }

    if (type === 'error') {
      const message =
        asString(part?.error) ??
        asString(event.error) ??
        asString(part?.message) ??
        'OpenCode 回報錯誤'
      if (this.lastStepId) {
        const span = this.spansById.get(this.lastStepId)
        if (span && span.status === 'running') {
          span.status = 'failed'
          span.durationMs = Math.max(0, offsetMs - span.startMs)
        }
      }
      return `> 錯誤：${truncate(message, MAX_LOG_DETAIL_CHARS)}`
    }

    return null
  }

  finish(
    status: OpenSpecApplySpanStatus,
    closeMs: number,
    verify?: {
      status: OpenSpecApplySpanStatus
      detail: string
      startMs: number
      endMs: number
    }
  ): void {
    const closeOffset = Math.max(0, closeMs - this.startedAtMs)
    if (this.spansById.get('session')?.status === 'running') {
      this.closeSession(
        closeOffset,
        status === 'cancelled' ? 'cancelled' : status === 'failed' ? 'failed' : 'completed'
      )
    }
    for (const span of this.trace.spans) {
      if (span.status !== 'running') continue
      span.durationMs = Math.max(span.durationMs, Math.max(0, closeOffset - span.startMs))
      span.status = status
    }
    if (verify) {
      const startMs = Math.max(0, verify.startMs - this.startedAtMs)
      const endMs = Math.max(verify.startMs, verify.endMs)
      this.trace.spans.push({
        id: 'verify',
        kind: 'verify',
        label: 'OpenSpec 驗證',
        detail: truncate(verify.detail, MAX_DETAIL_CHARS),
        status: verify.status,
        startMs,
        durationMs: Math.max(0, endMs - verify.startMs)
      })
      this.trace.elapsedMs = Math.max(closeOffset, endMs - this.startedAtMs)
    } else {
      this.trace.elapsedMs = closeOffset
    }
  }

  snapshot(nowMs?: number): OpenSpecApplyTrace {
    return {
      ...this.trace,
      spans: this.trace.spans.map((span) => ({ ...span })),
      elapsedMs:
        nowMs !== undefined
          ? Math.max(0, nowMs - this.startedAtMs)
          : this.trace.elapsedMs
    }
  }
}

import { useEffect, useId, useMemo, useState } from 'react'
import type {
  OpenSpecApplySpan,
  OpenSpecApplySpanKind,
  OpenSpecApplyState
} from '../../../shared/types'
import { useErrorTooltip } from './ErrorTooltip'
import {
  explainApplyState,
  explainSpanFailure,
  explainStageFailure
} from '../lib/error-explanations'

interface StageDefinition {
  kind: OpenSpecApplySpanKind
  name: string
  description: string
}

const STAGE_DEFINITIONS: StageDefinition[] = [
  {
    kind: 'session',
    name: 'OpenCode 啟動',
    description: '啟動 CLI、載入 OpenSpec 指示與工作區'
  },
  {
    kind: 'step',
    name: 'Agent 步驟',
    description: '模型規劃、工具選擇與回覆推理'
  },
  {
    kind: 'tool-search',
    name: '搜尋與定位',
    description: 'glob／grep／LSP 搜尋檔案與符號'
  },
  {
    kind: 'tool-read',
    name: '讀取檔案',
    description: '讀取 proposal、design、spec 與程式碼'
  },
  {
    kind: 'tool-edit',
    name: '修改檔案',
    description: '編輯程式碼、測試與 openspec 文件'
  },
  {
    kind: 'tool-command',
    name: '執行指令',
    description: '執行測試、驗證與 shell 指令'
  },
  {
    kind: 'tool-task',
    name: '任務清單',
    description: '更新 tasks 進度（不勾選人工驗收）'
  },
  {
    kind: 'tool-other',
    name: '其他工具',
    description: '其他 OpenCode 工具呼叫'
  },
  {
    kind: 'output',
    name: '回覆輸出',
    description: 'Agent 文字摘要與交接訊息'
  },
  {
    kind: 'verify',
    name: 'OpenSpec 驗證',
    description: '檢查實作任務完成度與人工驗收狀態'
  }
]

interface StageView {
  kind: OpenSpecApplySpanKind
  name: string
  description: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  spans: OpenSpecApplySpan[]
  totalMs: number
  latestDetail: string
  tokensIn: number
  tokensOut: number
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 ms'
  if (ms < 1) return '<1 ms'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(1)} s`
}

function formatCheckTime(value: string): string {
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return value
  return new Date(ms).toLocaleString('zh-TW', { hour12: false })
}

function formatSpanCount(count: number): string {
  return `${count} span${count === 1 ? '' : 's'}`
}

function badgeFor(
  state: OpenSpecApplyState,
  fallbackComplete: boolean,
  pendingAcceptance: boolean
): { label: string; status: string } {
  if (state.status === 'running') {
    return state.cancelling
      ? { label: '取消中…', status: 'cancelling' }
      : { label: '執行中', status: 'running' }
  }
  if (state.status === 'completed') return { label: '已完成', status: 'completed' }
  if (state.status === 'failed') return { label: '失敗', status: 'failed' }
  if (state.status === 'cancelled') return { label: '已取消', status: 'cancelled' }
  if (!fallbackComplete) return { label: '待執行', status: 'idle' }
  return pendingAcceptance
    ? { label: '等待驗收', status: 'completed' }
    : { label: '已驗收', status: 'completed' }
}

export interface OpenSpecApplyWaterfallProps {
  state: OpenSpecApplyState
  implementationDone?: number
  implementationTotal?: number
  pendingAcceptance?: boolean
}

function TraceSpanRow({ span }: { span: OpenSpecApplySpan }): React.JSX.Element {
  const tip = useErrorTooltip(span.status === 'failed' ? explainSpanFailure(span) : null)
  return (
    <li
      className={`openspec-trace-span status-${span.status}`}
      tabIndex={span.status === 'failed' ? 0 : undefined}
      {...(span.status === 'failed' ? tip.triggerProps : {})}
    >
      <span className="openspec-trace-span-time">+{formatDuration(span.startMs)}</span>
      <span className="openspec-trace-span-label mono">{span.label}</span>
      <span className="openspec-trace-span-detail">{span.detail}</span>
      <span className="openspec-trace-span-duration">{formatDuration(span.durationMs)}</span>
      {tip.tooltip}
    </li>
  )
}

function TraceStage({
  stage,
  timelineMs,
  expanded,
  onToggle
}: {
  stage: StageView
  timelineMs: number
  expanded: boolean
  onToggle: () => void
}): React.JSX.Element {
  const tip = useErrorTooltip(
    stage.status === 'failed'
      ? explainStageFailure(stage.kind, stage.name, stage.latestDetail)
      : null
  )
  return (
    <div className={`openspec-trace-stage kind-${stage.kind} status-${stage.status}`} role="listitem">
      <button
        type="button"
        className="openspec-trace-stage-head"
        aria-expanded={expanded}
        onClick={onToggle}
        {...(stage.status === 'failed' ? tip.triggerProps : {})}
      >
        <span className="openspec-trace-stage-main">
          <span className="openspec-trace-marker" aria-hidden="true" />
          <span className="openspec-trace-stage-copy">
            <span className="openspec-trace-stage-name">{stage.name}</span>
            <span className="openspec-trace-stage-desc">{stage.description}</span>
            <span className="openspec-trace-stage-detail">{stage.latestDetail}</span>
            {stage.tokensIn > 0 || stage.tokensOut > 0 ? (
              <span className="openspec-trace-stage-note">
                tokens {stage.tokensIn} in / {stage.tokensOut} out
              </span>
            ) : null}
          </span>
        </span>
        <span className="openspec-trace-stage-meta">
          <span>{formatDuration(stage.totalMs)}</span>
          <span aria-hidden="true">·</span>
          <span>{formatSpanCount(stage.spans.length)}</span>
          <span aria-hidden="true">{expanded ? '⌄' : '›'}</span>
        </span>
      </button>
      {tip.tooltip}
      <div className="openspec-trace-track" aria-hidden="true">
        {stage.spans.map((span) => {
          const left = Math.min(100, (span.startMs / timelineMs) * 100)
          const rawWidth = (Math.max(span.durationMs, timelineMs * 0.008) / timelineMs) * 100
          const width = Math.max(0.8, Math.min(100 - left, rawWidth))
          const explanation = span.status === 'failed' ? explainSpanFailure(span) : null
          const title = explanation
            ? `${span.label}：${span.detail}（${formatDuration(span.durationMs)}）\n原因：${explanation.cause}\n解決方法：${explanation.resolution}`
            : `${span.label}：${span.detail}（${formatDuration(span.durationMs)}）`
          return (
            <span
              key={span.id}
              className={`openspec-trace-segment status-${span.status}`}
              style={{ left: `${left}%`, width: `${width}%` }}
              title={title}
            />
          )
        })}
      </div>
      {expanded ? (
        <ul className="openspec-trace-span-list" aria-label={`${stage.name} spans`}>
          {stage.spans.map((span) => (
            <TraceSpanRow key={span.id} span={span} />
          ))}
        </ul>
      ) : null}
    </div>
  )
}

export function OpenSpecApplyWaterfall({
  state,
  implementationDone = 0,
  implementationTotal = 0,
  pendingAcceptance = false
}: OpenSpecApplyWaterfallProps): React.JSX.Element {
  const [now, setNow] = useState(() => Date.now())
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [collapsed, setCollapsed] = useState(false)
  const traceBodyId = useId()

  useEffect(() => {
    if (state.status !== 'running') return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 200)
    return () => clearInterval(timer)
  }, [state.status, state.startedAt])

  useEffect(() => {
    setExpanded({})
    setCollapsed(false)
  }, [state.startedAt, state.change])

  const stateTip = useErrorTooltip(state.status === 'failed' ? explainApplyState(state) : null)

  const startedMs = state.startedAt ? Date.parse(state.startedAt) : Number.NaN
  const hasStart = Number.isFinite(startedMs)
  const liveNow = state.status === 'running' ? Math.max(now, hasStart ? startedMs : now) : now

  const liveSpans = useMemo(() => {
    return state.trace.spans.map((span) => {
      if (state.status === 'running' && span.status === 'running' && hasStart) {
        const liveDuration = Math.max(
          span.durationMs,
          Math.max(0, liveNow - startedMs - span.startMs)
        )
        return { ...span, durationMs: liveDuration }
      }
      return span
    })
  }, [state.trace.spans, state.status, hasStart, startedMs, liveNow])

  const maxSpanEnd = liveSpans.reduce(
    (max, span) => Math.max(max, span.startMs + span.durationMs),
    0
  )
  const elapsedMs =
    state.status === 'running' && hasStart
      ? Math.max(0, liveNow - startedMs, state.trace.elapsedMs, maxSpanEnd)
      : Math.max(state.trace.elapsedMs, maxSpanEnd)
  const timelineMs = Math.max(elapsedMs, 1)

  const stages = useMemo<StageView[]>(() => {
    const result: StageView[] = []
    for (const def of STAGE_DEFINITIONS) {
      const spans = liveSpans
        .filter((span) => span.kind === def.kind)
        .sort((a, b) => a.startMs - b.startMs)
      if (spans.length === 0) continue
      const running = spans.some((span) => span.status === 'running')
      const failed = spans.some((span) => span.status === 'failed')
      const cancelled = spans.some((span) => span.status === 'cancelled')
      const status = running
        ? 'running'
        : failed
          ? 'failed'
          : cancelled
            ? 'cancelled'
            : 'completed'
      const latest = spans[spans.length - 1] as OpenSpecApplySpan
      result.push({
        kind: def.kind,
        name: def.name,
        description: def.description,
        status,
        spans,
        totalMs: spans.reduce((sum, span) => sum + Math.max(0, span.durationMs), 0),
        latestDetail: latest.detail,
        tokensIn: spans.reduce((sum, span) => sum + (span.tokensIn ?? 0), 0),
        tokensOut: spans.reduce((sum, span) => sum + (span.tokensOut ?? 0), 0)
      })
    }
    return result
  }, [liveSpans])

  const implementationComplete =
    implementationTotal > 0 && implementationDone >= implementationTotal
  const badge = badgeFor(state, implementationComplete, pendingAcceptance)
  const checks = state.checks ?? []
  const latestCheck = checks.length > 0 ? checks[checks.length - 1] : null
  const orderedChecks = [...checks].reverse()
  const emptyMessage =
    implementationComplete && pendingAcceptance
      ? '所有實作任務已完成，等待使用者驗收；本次工作階段尚無 OpenCode 執行追蹤。'
      : implementationComplete
        ? '所有實作任務與人工驗收已完成，可準備歸檔；本次工作階段尚無 OpenCode 執行追蹤。'
        : '按下 Apply 後會在此即時顯示模型步驟、工具呼叫、Token 與耗時的 waterfall，執行中可隨時取消。'

  const toggleLabel = collapsed ? '展開 OpenCode 處理流程' : '收合 OpenCode 處理流程'

  return (
    <section
      className={`openspec-trace${collapsed ? ' is-collapsed' : ''}`}
      aria-label="OpenCode 處理流程"
    >
      <header className="openspec-trace-header">
        <div className="openspec-trace-heading">
          <p className="openspec-trace-eyebrow">OPENCODE PIPELINE WATERFALL</p>
          <div className="openspec-trace-title-row">
            <h3>OpenCode 處理流程</h3>
            <span
              className={`openspec-trace-badge status-${badge.status}`}
              tabIndex={state.status === 'failed' ? 0 : undefined}
              {...(state.status === 'failed' ? stateTip.triggerProps : {})}
            >
              {badge.label}
            </span>
            {stateTip.tooltip}
          </div>
          <p className="openspec-trace-subtitle mono">
            {state.trace.sessionId ? `Session ${state.trace.sessionId}` : '等待 OpenCode session'}
            {state.startedAt
              ? ` · ${new Date(state.startedAt).toLocaleString('zh-TW')}`
              : ''}
          </p>
        </div>
        <div className="openspec-trace-header-side">
          <div className="openspec-trace-total">
            <span className="openspec-trace-total-label">總耗時</span>
            <strong className="openspec-trace-total-value">{formatDuration(elapsedMs)}</strong>
          </div>
          <button
            type="button"
            className="openspec-trace-toggle"
            aria-expanded={!collapsed}
            aria-controls={traceBodyId}
            aria-label={toggleLabel}
            title={toggleLabel}
            onClick={() => setCollapsed((value) => !value)}
          >
            <svg
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              {collapsed ? (
                <path d="M4 6.5 8 10.5 12 6.5" />
              ) : (
                <path d="M4 9.5 8 5.5 12 9.5" />
              )}
            </svg>
          </button>
        </div>
      </header>

      <div id={traceBodyId} className="openspec-trace-body" hidden={collapsed}>
        {checks.length > 0 ? (
          <section className="openspec-checks" aria-label="檢查記錄">
            <div className="openspec-checks-head">
              <h4 className="openspec-checks-title">檢查記錄</h4>
              {latestCheck ? (
                <p
                  className={`openspec-checks-latest status-${latestCheck.status}`}
                  role="status"
                >
                  <span className="openspec-check-badge">
                    {latestCheck.status === 'passed' ? '通過' : '失敗'}
                  </span>
                  <span>最新檢查：{latestCheck.message}</span>
                  <time dateTime={latestCheck.checkedAt}>
                    {formatCheckTime(latestCheck.checkedAt)}
                  </time>
                </p>
              ) : null}
            </div>
            <ol className="openspec-check-list">
              {orderedChecks.map((check, index) => (
                <li
                  key={`${check.checkedAt}-${index}`}
                  className={`openspec-check-item status-${check.status}`}
                >
                  <span className="openspec-check-badge">
                    {check.status === 'passed' ? '通過' : '失敗'}
                  </span>
                  <time className="openspec-check-time" dateTime={check.checkedAt}>
                    {formatCheckTime(check.checkedAt)}
                  </time>
                  {index === 0 ? <span className="openspec-check-latest-tag">最新</span> : null}
                  <span className="openspec-check-message">{check.message}</span>
                </li>
              ))}
            </ol>
          </section>
        ) : null}

        <div className="openspec-trace-summary">
          <span>
            <span className="muted">步驟</span> <strong>{state.trace.steps}</strong>
          </span>
          <span>
            <span className="muted">工具</span> <strong>{state.trace.toolCalls}</strong>
          </span>
          <span>
            <span className="muted">Token</span>{' '}
            <strong>
              {state.trace.tokensIn} in / {state.trace.tokensOut} out
            </strong>
          </span>
          {implementationTotal > 0 ? (
            <span
              className="openspec-trace-task-progress"
              role="progressbar"
              aria-label="Apply 進度"
              aria-valuemin={0}
              aria-valuemax={implementationTotal}
              aria-valuenow={implementationDone}
              aria-valuetext={`實作任務 ${implementationDone}/${implementationTotal}（${Math.round(
                (implementationDone / implementationTotal) * 100
              )}%）`}
            >
              <span className="muted">實作任務</span>{' '}
              <strong>
                {implementationDone}/{implementationTotal}
              </strong>{' '}
              <span className="muted">
                （{Math.round((implementationDone / implementationTotal) * 100)}%）
              </span>
            </span>
          ) : null}
          {state.trace.model ? (
            <span>
              <span className="muted">Model</span> <strong>{state.trace.model}</strong>
            </span>
          ) : null}
        </div>

        {stages.length > 0 ? (
          <div className="openspec-trace-stages" role="list">
            {stages.map((stage) => (
              <TraceStage
                key={stage.kind}
                stage={stage}
                timelineMs={timelineMs}
                expanded={Boolean(expanded[stage.kind])}
                onToggle={() =>
                  setExpanded((current) => ({
                    ...current,
                    [stage.kind]: !current[stage.kind]
                  }))
                }
              />
            ))}
          </div>
        ) : (
          <p className="openspec-trace-empty muted small">{emptyMessage}</p>
        )}
      </div>
    </section>
  )
}

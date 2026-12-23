import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { fontStyleToCss, highlightSource } from '../../../shared/code-theme'
import type { PyTorchCodeBlock } from '../../../shared/types'
import { formatDateTime, getMia } from '../lib/mia'
import { activePyTorchTheme, usePyTorchStore } from '../store/pytorch-store'
import { useAppStore } from '../store/app-store'
import { formatRecordDate } from '../lib/pytorch-format'
import {
  PYTORCH_TOOLTIP_WIDTH,
  computePyTorchTooltipPosition,
  type PyTorchTooltipPosition
} from '../lib/pytorch-tooltip-position'

interface TooltipAnchor extends PyTorchTooltipPosition {
  blockId: string
}

function BlockTooltipContent({ block }: { block: PyTorchCodeBlock }): React.JSX.Element {
  return (
    <>
      <div className="pytorch-tooltip-head">
        <span className="pytorch-tooltip-kind">{block.kind}</span>
        <strong className="pytorch-tooltip-title">{block.title}</strong>
        <span className="pytorch-tooltip-lines">
          L{block.lineStart}–L{block.lineEnd}
        </span>
      </div>
      <div className="pytorch-tooltip-row">
        <span className="pytorch-tooltip-label">設計意義</span>
        <span className="pytorch-tooltip-value">{block.summary}</span>
      </div>
      <div className="pytorch-tooltip-row">
        <span className="pytorch-tooltip-label">用途</span>
        <span className="pytorch-tooltip-value">{block.purpose}</span>
      </div>
      <div className="pytorch-tooltip-row">
        <span className="pytorch-tooltip-label">PyTorch 解析</span>
        <span className="pytorch-tooltip-value">{block.design}</span>
      </div>
      {block.apis.length > 0 ? (
        <div className="pytorch-tooltip-apis" aria-label="使用的 PyTorch API">
          {block.apis.map((api) => (
            <span key={api} className="pytorch-badge api">
              {api}
            </span>
          ))}
        </div>
      ) : null}
      {block.watches.length > 0 ? (
        <div className="pytorch-tooltip-row pytorch-tooltip-watch">
          <span className="pytorch-tooltip-label">留意</span>
          <span className="pytorch-tooltip-value">{block.watches.join(' ')}</span>
        </div>
      ) : null}
      {block.docs && block.docs.length > 0 ? (
        <div className="pytorch-tooltip-row" aria-label="PyTorch 官方文件連結">
          <span className="pytorch-tooltip-label">官方文件</span>
          <span className="pytorch-tooltip-value">
            <ul className="pytorch-doc-link-list">
              {block.docs.map((doc) => (
                <li key={doc.name} className="small">
                  <span>{doc.name}</span>{' '}
                  <span className="mono small break-all" data-doc-url={doc.url}>
                    {doc.url}
                  </span>
                </li>
              ))}
            </ul>
          </span>
        </div>
      ) : null}
      <p className="pytorch-tooltip-hint">雙擊此區塊可進入編輯模式</p>
    </>
  )
}

export function PyTorchCodeViewer(): React.JSX.Element {
  const pushToast = useAppStore((s) => s.pushToast)
  const selectedRecordId = usePyTorchStore((s) => s.selectedRecordId)
  const overview = usePyTorchStore((s) => s.overview)
  const selectedModelId = usePyTorchStore((s) => s.selectedModelId)
  const source = usePyTorchStore((s) => s.source)
  const sourceLoading = usePyTorchStore((s) => s.sourceLoading)
  const sourceError = usePyTorchStore((s) => s.sourceError)
  const analysis = usePyTorchStore((s) => s.analysis)
  const analysisLoading = usePyTorchStore((s) => s.analysisLoading)
  const analysisError = usePyTorchStore((s) => s.analysisError)
  const enterEdit = usePyTorchStore((s) => s.enterEdit)
  const analyzeCurrentSource = usePyTorchStore((s) => s.analyzeCurrentSource)
  const themeId = usePyTorchStore((s) => s.themeId)
  const importedTheme = usePyTorchStore((s) => s.importedTheme)
  const theme = activePyTorchTheme({ themeId, importedTheme })
  const explainBlock = usePyTorchStore((s) => s.explainBlock)
  const llmGuide = usePyTorchStore((s) => s.llmGuide)
  const llmGuideLoading = usePyTorchStore((s) => s.llmGuideLoading)
  const llmGuideError = usePyTorchStore((s) => s.llmGuideError)
  const clearLlmGuide = usePyTorchStore((s) => s.clearLlmGuide)

  const [tooltip, setTooltip] = useState<TooltipAnchor | null>(null)
  const [hoverBlockId, setHoverBlockId] = useState<string | null>(null)
  const [lastBlockId, setLastBlockId] = useState<string | null>(null)

  const model = overview?.models.find((item) => item.id === selectedModelId) ?? null
  const record = model?.records.find((item) => item.id === selectedRecordId) ?? null
  const highlighted = useMemo(
    () => (source ? highlightSource(source.content, source.language) : []),
    [source]
  )
  const blockMap = useMemo(() => {
    const map = new Map<string, PyTorchCodeBlock>()
    for (const block of analysis?.blocks ?? []) map.set(block.id, block)
    return map
  }, [analysis])
  const activeTooltipBlock = tooltip ? blockMap.get(tooltip.blockId) ?? null : null
  const tooltipId = tooltip ? `pytorch-block-tooltip-${tooltip.blockId}` : undefined

  const llmTargetBlockId = hoverBlockId ?? lastBlockId ?? analysis?.blocks[0]?.id ?? null
  const llmTargetBlock = llmTargetBlockId ? blockMap.get(llmTargetBlockId) ?? null : null
  const tooltipOpen = tooltip !== null
  useEffect(() => {
    if (!tooltipOpen) return
    const close = (): void => setTooltip(null)
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [tooltipOpen])

  useEffect(() => {
    setTooltip(null)
    setHoverBlockId(null)
  }, [source?.sha256])

  const buildTooltipAnchor = (
    blockId: string,
    element: HTMLElement,
    cursorX?: number
  ): TooltipAnchor | null => {
    if (!blockMap.has(blockId)) return null
    const rect = element.getBoundingClientRect()
    const viewportWidth = typeof window !== 'undefined' ? window.innerWidth || 1024 : 1024
    const viewportHeight = typeof window !== 'undefined' ? window.innerHeight || 768 : 768
    const anchorX = typeof cursorX === 'number' ? cursorX : rect.right
    return {
      blockId,
      ...computePyTorchTooltipPosition({
        anchorX,
        lineRect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
        viewportWidth,
        viewportHeight
      })
    }
  }

  const showTooltip = (blockId: string, element: HTMLElement, cursorX?: number): void => {
    const anchor = buildTooltipAnchor(blockId, element, cursorX)
    if (!anchor) return
    setTooltip(anchor)
    setHoverBlockId(blockId)
    setLastBlockId(blockId)
  }

  const moveTooltip = (blockId: string, element: HTMLElement, cursorX: number): void => {
    const next = buildTooltipAnchor(blockId, element, cursorX)
    if (!next) return
    setTooltip((current) => {
      if (!current || current.blockId !== blockId) return current
      if (
        current.left === next.left &&
        current.top === next.top &&
        current.bottom === next.bottom &&
        current.width === next.width &&
        current.maxHeight === next.maxHeight &&
        current.horizontal === next.horizontal &&
        current.vertical === next.vertical
      ) {
        return current
      }
      return next
    })
  }

  const hideTooltip = (): void => {
    setTooltip(null)
    setHoverBlockId(null)
  }

  const copySource = async (): Promise<void> => {
    if (!source) return
    const mia = getMia()
    if (!mia) return
    const res = await mia.clipboard.writeText(source.content)
    if (res.ok) pushToast('success', '已複製模型原始碼')
    else pushToast('error', res.error.message)
  }

  if (sourceLoading && !source) {
    return (
      <div className="pytorch-state">
        <p>正在載入 {model?.name ?? ''} 原始碼…</p>
      </div>
    )
  }
  if (sourceError) {
    return (
      <div className="pytorch-state">
        <div className="error-box" role="alert">
          {sourceError}
        </div>
        <button
          type="button"
          className="btn btn-small"
          onClick={() => {
            if (selectedModelId) void usePyTorchStore.getState().loadSource(selectedModelId, true)
          }}
        >
          重試
        </button>
      </div>
    )
  }
  if (!source) {
    return (
      <div className="pytorch-state">
        <p className="muted">此模型尚無可顯示的原始碼。</p>
      </div>
    )
  }

  return (
    <div className="pytorch-code-frame">
      <div className="pytorch-code-toolbar">
        <div className="pytorch-code-toolbar-info">
          <span className="mono">{source.path}</span>
          <span className="muted small">
            {source.language} · {source.lineCount} 行 · {source.sizeBytes} bytes · 主題 {theme.name}
          </span>
          {record ? (
            <span className="muted small">
              所選記錄：{record.title}（{formatRecordDate(record.createdAt)}）
            </span>
          ) : null}
          <span className="pytorch-analysis-status small" role="status" aria-label="原始碼分析狀態">
            {analysisLoading
              ? '正在分析原始碼區塊並產生 tooltip…'
              : analysis
                ? `${analysis.blockCount} 個程式碼區塊 · ${analysis.cacheHit ? '分析快取命中（沿用已儲存 tooltip）' : '已分析並儲存 tooltip 快取'}`
                : analysisError
                  ? '原始碼分析失敗'
                  : '尚未分析'}
          </span>
        </div>
        <div className="pytorch-code-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={analysisLoading}
            onClick={() => void analyzeCurrentSource(true)}
          >
            {analysisLoading ? '分析中…' : '重新分析'}
          </button>
          <button type="button" className="btn btn-small btn-primary" onClick={() => enterEdit()}>
            編輯原始碼
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={!llmTargetBlockId || llmGuideLoading}
            onClick={() => {
              if (selectedModelId && llmTargetBlockId) {
                void explainBlock(selectedModelId, llmTargetBlockId, source.sha256)
              }
            }}
          >
            {llmGuideLoading ? '本機 LLM 導讀中…' : '本機 LLM 導讀'}
          </button>
          <button type="button" className="btn btn-small" onClick={() => void copySource()}>
            複製原始碼
          </button>
        </div>
      </div>

      {analysisError ? (
        <div className="error-box pytorch-analysis-error" role="alert">
          {analysisError}
          <button
            type="button"
            className="btn btn-small"
            onClick={() => void analyzeCurrentSource(true)}
          >
            重試分析
          </button>
        </div>
      ) : null}
      {analysis && analysis.warnings.length > 0 ? (
        <div className="pytorch-analysis-warnings" role="status" aria-label="原始碼分析警告">
          <strong>解析提醒：</strong>
          <ul>
            {analysis.warnings.map((warning, index) => (
              <li key={`${warning}-${index}`} className="small">
                {warning}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {analysis && analysis.apiUsage.length > 0 ? (
        <div className="pytorch-api-summary" aria-label="PyTorch API 使用摘要">
          <span className="muted small">PyTorch API：</span>
          {analysis.apiUsage.slice(0, 8).map((usage) => (
            <span key={usage.name} className="pytorch-badge api" title={usage.note}>
              {usage.name} ×{usage.count}
            </span>
          ))}
        </div>
      ) : null}

      <div className="pytorch-llm-guide-bar" aria-label="本機 LLM 導讀">
        <span className="muted small">
          導讀區塊：{llmTargetBlock ? `${llmTargetBlock.title}（${llmTargetBlock.kind}，L${llmTargetBlock.lineStart}–L${llmTargetBlock.lineEnd}）` : '尚未選取（滑鼠移入或鍵盤聚焦程式碼行）'}
        </span>
        {llmGuide ? (
          <button type="button" className="btn btn-small" onClick={() => clearLlmGuide()}>
            清除 AI 導讀
          </button>
        ) : null}
      </div>
      {llmGuideError ? (
        <div className="error-box pytorch-llm-error" role="alert">
          {llmGuideError}
        </div>
      ) : null}
      {llmGuide ? (
        <section className="pytorch-llm-guide" aria-label="本機 LLM 導讀結果">
          <div className="pytorch-llm-guide-head">
            <span className="pytorch-badge api">AI 生成（本機 LLM）</span>
            <span className="muted small">
              模型 {llmGuide.model} · 區塊 {llmGuide.blockTitle}
              {llmGuide.cached ? ' · 快取命中' : ''} · {formatDateTime(llmGuide.generatedAt)}
            </span>
          </div>
          <p className="pytorch-llm-guide-text">{llmGuide.guide}</p>
          <p className="muted small" role="note">
            {llmGuide.disclaimer}
          </p>
        </section>
      ) : null}

      <div
        className="pytorch-code-scroll"
        role="region"
        aria-label="模型原始碼"
        tabIndex={0}
        data-theme={theme.id}
        onDoubleClick={(event) => {
          event.preventDefault()
          enterEdit()
        }}
        style={{
          backgroundColor: theme.colors.background,
          color: theme.colors.foreground,
          borderColor: theme.colors.border
        }}
      >
        <pre className="pytorch-code-pre">
          <code>
            {highlighted.map((line) => {
              const blockId = analysis?.lineToBlockId[line.number] ?? null
              const block = blockId ? blockMap.get(blockId) ?? null : null
              const hovered = hoverBlockId !== null && blockId === hoverBlockId
              const described = tooltip?.blockId === blockId && tooltipId ? tooltipId : undefined
              return (
                <span
                  key={line.number}
                  className={`pytorch-code-line${block ? ' has-analysis' : ''}${hovered ? ' block-hovered' : ''}`}
                  data-line={line.number}
                  data-block-id={block?.id}
                  tabIndex={block ? 0 : undefined}
                  aria-label={block ? `第 ${line.number} 行：${block.title}` : undefined}
                  aria-describedby={described}
                  onMouseEnter={(event) => {
                    if (blockId) showTooltip(blockId, event.currentTarget, event.clientX)
                  }}
                  onMouseMove={(event) => {
                    if (blockId) moveTooltip(blockId, event.currentTarget, event.clientX)
                  }}
                  onMouseLeave={hideTooltip}
                  onFocus={(event) => {
                    if (blockId) showTooltip(blockId, event.currentTarget)
                  }}
                  onBlur={hideTooltip}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') hideTooltip()
                  }}
                >
                  <span
                    className="pytorch-code-lineno"
                    style={{ color: theme.colors.lineNumber }}
                    aria-hidden="true"
                  >
                    {line.number}
                  </span>
                  <span className="pytorch-code-text">
                    {line.tokens.length === 0
                      ? ' '
                      : line.tokens.map((token, index) => (
                          <span
                            key={`${line.number}-${index}`}
                            className={`pytorch-token token-${token.type}`}
                            data-token-type={token.type}
                            style={{
                              color: theme.tokenStyles[token.type].color,
                              ...fontStyleToCss(theme.tokenStyles[token.type].fontStyle)
                            }}
                          >
                            {token.value}
                          </span>
                        ))}
                  </span>
                </span>
              )
            })}
          </code>
        </pre>
      </div>

      {tooltip && activeTooltipBlock
        ? createPortal(
            <div
              id={tooltipId}
              role="tooltip"
              className={`pytorch-block-tooltip pytorch-block-tooltip-${tooltip.vertical}`}
              data-horizontal={tooltip.horizontal}
              data-vertical={tooltip.vertical}
              style={{
                left: tooltip.left,
                top: tooltip.top,
                bottom: tooltip.bottom,
                width: tooltip.width ?? PYTORCH_TOOLTIP_WIDTH,
                maxHeight: tooltip.maxHeight
              }}
            >
              <BlockTooltipContent block={activeTooltipBlock} />
            </div>,
            document.body
          )
        : null}
    </div>
  )
}

import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  analyzeAcceptanceCode,
  languageForAcceptanceFile
} from '../../../shared/acceptance-code-analysis'
import { fontStyleToCss, highlightSource } from '../../../shared/code-theme'
import type { AcceptanceCodeBlock } from '../../../shared/types'
import {
  PYTORCH_TOOLTIP_WIDTH,
  computePyTorchTooltipPosition,
  type PyTorchTooltipPosition
} from '../lib/pytorch-tooltip-position'
import { activePyTorchTheme, usePyTorchStore } from '../store/pytorch-store'

interface TooltipAnchor extends PyTorchTooltipPosition {
  blockId: string
}

function CodeBlockTooltipContent({ block }: { block: AcceptanceCodeBlock }): React.JSX.Element {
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
        <span className="pytorch-tooltip-label">功能說明</span>
        <span className="pytorch-tooltip-value">{block.summary}</span>
      </div>
      <div className="pytorch-tooltip-row">
        <span className="pytorch-tooltip-label">用途</span>
        <span className="pytorch-tooltip-value">{block.purpose}</span>
      </div>
      <div className="pytorch-tooltip-row">
        <span className="pytorch-tooltip-label">區塊解析</span>
        <span className="pytorch-tooltip-value">{block.design}</span>
      </div>
      {block.watches.length > 0 ? (
        <div className="pytorch-tooltip-row pytorch-tooltip-watch">
          <span className="pytorch-tooltip-label">留意</span>
          <span className="pytorch-tooltip-value">{block.watches.join(' ')}</span>
        </div>
      ) : null}
      <p className="pytorch-tooltip-hint">驗收項目唯讀程式碼；移入或聚焦其他區塊可切換說明。</p>
    </>
  )
}

export function AcceptanceItemCode({
  name,
  content
}: {
  name: string
  content: string
}): React.JSX.Element {
  const themeId = usePyTorchStore((s) => s.themeId)
  const importedTheme = usePyTorchStore((s) => s.importedTheme)
  const theme = activePyTorchTheme({ themeId, importedTheme })
  const language = languageForAcceptanceFile(name)
  const highlighted = useMemo(() => highlightSource(content, language), [content, language])
  const analysis = useMemo(() => analyzeAcceptanceCode(content, name), [content, name])
  const blockMap = useMemo(() => {
    const map = new Map<string, AcceptanceCodeBlock>()
    for (const block of analysis.blocks) map.set(block.id, block)
    return map
  }, [analysis])

  const [tooltip, setTooltip] = useState<TooltipAnchor | null>(null)
  const [hoverBlockId, setHoverBlockId] = useState<string | null>(null)
  const activeTooltipBlock = tooltip ? blockMap.get(tooltip.blockId) ?? null : null
  const tooltipId = tooltip ? `acceptance-code-tooltip-${tooltip.blockId}` : undefined
  const tooltipOpen = tooltip !== null

  useEffect(() => {
    setTooltip(null)
    setHoverBlockId(null)
  }, [content, name])

  useEffect(() => {
    if (!tooltipOpen) return
    const close = (): void => {
      setTooltip(null)
      setHoverBlockId(null)
    }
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

  return (
    <>
      <pre
        className="acceptance-item-code"
        tabIndex={0}
        aria-label={`${name} 內容`}
        data-theme={theme.id}
        data-language={language}
        style={{ color: theme.colors.foreground, backgroundColor: theme.colors.background }}
      >
        <code>
          {highlighted.map((line) => {
            const blockId = analysis.lineToBlockId[line.number] ?? null
            const block = blockId ? blockMap.get(blockId) ?? null : null
            const hovered = hoverBlockId !== null && blockId === hoverBlockId
            const described = tooltip?.blockId === blockId && tooltipId ? tooltipId : undefined
            return (
              <span
                key={line.number}
                className={`acceptance-code-line${block ? ' has-analysis' : ''}${
                  hovered ? ' block-hovered' : ''
                }`}
                data-line-number={line.number}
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
                <span className="acceptance-code-line-number" aria-hidden="true">
                  {line.number}
                </span>
                <span className="acceptance-code-line-content">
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
      <p className="muted small acceptance-code-hint">
        將滑鼠移入程式碼區塊或聚焦該行，可查看此區塊的功能說明（Esc 關閉）。
      </p>
      {tooltip && activeTooltipBlock
        ? createPortal(
            <div
              id={tooltipId}
              role="tooltip"
              className={`pytorch-block-tooltip acceptance-code-tooltip pytorch-block-tooltip-${tooltip.vertical}`}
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
              <CodeBlockTooltipContent block={activeTooltipBlock} />
            </div>,
            document.body
          )
        : null}
    </>
  )
}

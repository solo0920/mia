import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useAnchoredTooltip, type AnchoredTooltipTriggerProps } from './AnchoredTooltip'

export interface HoverTooltipResult {
  triggerProps: AnchoredTooltipTriggerProps
  tooltip: ReactNode
}

export function useHoverTooltip(
  content: ReactNode | null | undefined,
  className = 'hover-tooltip'
): HoverTooltipResult {
  const hasContent = content !== null && content !== undefined && content !== false && content !== ''
  const { triggerProps, position, tooltipId, open, tooltipRef } = useAnchoredTooltip(hasContent, {
    followCursor: true
  })

  const tooltip =
    open && position
      ? createPortal(
          <div
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            className={`${className} ${className}-${position.placement}`}
            style={{
              left: position.left,
              top: position.top,
              bottom: position.bottom
            }}
          >
            {content}
          </div>,
          document.body
        )
      : null

  return { triggerProps, tooltip }
}

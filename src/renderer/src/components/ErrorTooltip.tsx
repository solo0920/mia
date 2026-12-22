import { createPortal } from 'react-dom'
import type { ReactNode } from 'react'
import type { ErrorExplanation } from '../lib/error-explanations'
import { useAnchoredTooltip, type AnchoredTooltipTriggerProps } from './AnchoredTooltip'

export type ErrorTooltipTriggerProps = AnchoredTooltipTriggerProps

export interface ErrorTooltipResult {
  triggerProps: ErrorTooltipTriggerProps
  tooltip: ReactNode
}

export function useErrorTooltip(explanation: ErrorExplanation | null | undefined): ErrorTooltipResult {
  const { triggerProps, position, tooltipId, open } = useAnchoredTooltip(Boolean(explanation))

  const tooltip =
    open && explanation && position
      ? createPortal(
          <div
            id={tooltipId}
            role="tooltip"
            className={`error-tooltip error-tooltip-${position.placement}`}
            style={{
              left: position.left,
              top: position.top,
              bottom: position.bottom
            }}
          >
            <div className="error-tooltip-row">
              <span className="error-tooltip-label">原因</span>
              <span className="error-tooltip-value">{explanation.cause}</span>
            </div>
            <div className="error-tooltip-row">
              <span className="error-tooltip-label">解決方法</span>
              <span className="error-tooltip-value">{explanation.resolution}</span>
            </div>
          </div>,
          document.body
        )
      : null

  return { triggerProps, tooltip }
}

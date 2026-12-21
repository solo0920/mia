import {
  useCallback,
  useEffect,
  useId,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import type { ErrorExplanation } from '../lib/error-explanations'

const TOOLTIP_MAX_WIDTH = 460
const VIEWPORT_MARGIN = 8
const TOOLTIP_ESTIMATED_HEIGHT = 220

interface TooltipPosition {
  left: number
  top?: number
  bottom?: number
  placement: 'top' | 'bottom'
}

export interface ErrorTooltipTriggerProps {
  'aria-describedby'?: string
  onMouseEnter: (event: ReactMouseEvent<HTMLElement>) => void
  onMouseLeave: () => void
  onFocus: (event: ReactFocusEvent<HTMLElement>) => void
  onBlur: () => void
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void
}

export interface ErrorTooltipResult {
  triggerProps: ErrorTooltipTriggerProps
  tooltip: ReactNode
}

export function useErrorTooltip(explanation: ErrorExplanation | null | undefined): ErrorTooltipResult {
  const tooltipId = useId()
  const [position, setPosition] = useState<TooltipPosition | null>(null)
  const open = Boolean(explanation && position)

  const hide = useCallback(() => setPosition(null), [])

  const show = useCallback(
    (element: HTMLElement) => {
      if (!explanation) return
      const rect = element.getBoundingClientRect()
      const viewportWidth = window.innerWidth || 1024
      const viewportHeight = window.innerHeight || 768
      const left = Math.min(
        Math.max(VIEWPORT_MARGIN, rect.left),
        Math.max(VIEWPORT_MARGIN, viewportWidth - TOOLTIP_MAX_WIDTH - VIEWPORT_MARGIN)
      )
      const placement =
        rect.bottom + TOOLTIP_ESTIMATED_HEIGHT > viewportHeight && rect.top > TOOLTIP_ESTIMATED_HEIGHT
          ? 'top'
          : 'bottom'
      setPosition(
        placement === 'top'
          ? {
              left,
              bottom: Math.max(VIEWPORT_MARGIN, viewportHeight - rect.top + VIEWPORT_MARGIN),
              placement
            }
          : {
              left,
              top: rect.bottom + VIEWPORT_MARGIN,
              placement
            }
      )
    },
    [explanation]
  )

  useEffect(() => {
    if (!position) return
    const closeOnViewportChange = (): void => setPosition(null)
    window.addEventListener('scroll', closeOnViewportChange, true)
    window.addEventListener('resize', closeOnViewportChange)
    return () => {
      window.removeEventListener('scroll', closeOnViewportChange, true)
      window.removeEventListener('resize', closeOnViewportChange)
    }
  }, [position])

  const triggerProps: ErrorTooltipTriggerProps = {
    'aria-describedby': open ? tooltipId : undefined,
    onMouseEnter: (event) => show(event.currentTarget),
    onMouseLeave: hide,
    onFocus: (event) => show(event.currentTarget),
    onBlur: hide,
    onKeyDown: (event) => {
      if (event.key === 'Escape') hide()
    }
  }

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

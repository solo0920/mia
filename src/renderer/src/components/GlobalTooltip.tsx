import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

interface TooltipState {
  text: string
  left: number
  top?: number
  bottom?: number
  placement: 'top' | 'bottom'
}

const VIEWPORT_MARGIN = 8
const TOOLTIP_MAX_WIDTH = 340
const TOOLTIP_ESTIMATED_HEIGHT = 140

/**
 * Single document-level tooltip layer for elements carrying `data-tooltip`.
 * Using a portal avoids clipping by scroll containers and keeps tooltips
 * consistent across every module without per-button hooks.
 */
export function GlobalTooltip(): React.JSX.Element | null {
  const [state, setState] = useState<TooltipState | null>(null)
  const tooltipRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const show = (target: Element): void => {
      const text = target.getAttribute('data-tooltip')
      if (!text) return
      const rect = target.getBoundingClientRect()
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
      setState(
        placement === 'top'
          ? {
              text,
              left,
              bottom: Math.max(VIEWPORT_MARGIN, viewportHeight - rect.top + VIEWPORT_MARGIN),
              placement
            }
          : {
              text,
              left,
              top: rect.bottom + VIEWPORT_MARGIN,
              placement
            }
      )
    }
    const hide = (): void => setState(null)
    const onMouseOver = (event: MouseEvent): void => {
      const target = event.target instanceof Element ? event.target.closest('[data-tooltip]') : null
      if (target) show(target)
    }
    const onMouseOut = (event: MouseEvent): void => {
      const target = event.target instanceof Element ? event.target.closest('[data-tooltip]') : null
      if (!target) return
      const related =
        event.relatedTarget instanceof Element ? event.relatedTarget.closest('[data-tooltip]') : null
      if (related !== target) hide()
    }
    const onFocusIn = (event: FocusEvent): void => {
      const target = event.target instanceof Element ? event.target.closest('[data-tooltip]') : null
      if (target) show(target)
    }
    const onFocusOut = (event: FocusEvent): void => {
      const target = event.target instanceof Element ? event.target.closest('[data-tooltip]') : null
      if (target) hide()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') hide()
    }
    document.addEventListener('mouseover', onMouseOver)
    document.addEventListener('mouseout', onMouseOut)
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', hide, true)
    window.addEventListener('resize', hide)
    return () => {
      document.removeEventListener('mouseover', onMouseOver)
      document.removeEventListener('mouseout', onMouseOut)
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('resize', hide)
    }
  }, [])

  useLayoutEffect(() => {
    if (!state) return
    const element = tooltipRef.current
    if (!element) return
    const rect = element.getBoundingClientRect()
    const viewportWidth = window.innerWidth || 1024
    const nextLeft = Math.min(
      Math.max(VIEWPORT_MARGIN, state.left),
      Math.max(VIEWPORT_MARGIN, viewportWidth - rect.width - VIEWPORT_MARGIN)
    )
    if (Math.abs(nextLeft - state.left) > 1) {
      setState((current) => (current ? { ...current, left: nextLeft } : current))
    }
  }, [state])

  if (!state) return null
  return createPortal(
    <div
      ref={tooltipRef}
      role="tooltip"
      className={`hover-tooltip global-tooltip global-tooltip-${state.placement}`}
      style={{ left: state.left, top: state.top, bottom: state.bottom }}
    >
      {state.text}
    </div>,
    document.body
  )
}

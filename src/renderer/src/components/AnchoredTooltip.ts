import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject
} from 'react'

const TOOLTIP_MAX_WIDTH = 460
const VIEWPORT_MARGIN = 8
const CURSOR_GAP = 14
const TOOLTIP_ESTIMATED_HEIGHT = 220

export interface AnchoredTooltipPosition {
  left: number
  top?: number
  bottom?: number
  placement: 'top' | 'bottom'
}

export interface AnchoredTooltipTriggerProps {
  'aria-describedby'?: string
  onMouseEnter: (event: ReactMouseEvent<HTMLElement>) => void
  onMouseMove: (event: ReactMouseEvent<HTMLElement>) => void
  onMouseLeave: () => void
  onFocus: (event: ReactFocusEvent<HTMLElement>) => void
  onBlur: () => void
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void
}

export interface AnchoredTooltipOptions {
  /** Anchor the tooltip to the right of the mouse cursor instead of the trigger element. */
  followCursor?: boolean
}

export interface AnchoredTooltipState {
  triggerProps: AnchoredTooltipTriggerProps
  position: AnchoredTooltipPosition | null
  tooltipId: string
  open: boolean
  tooltipRef: RefObject<HTMLDivElement | null>
}

interface AnchorRect {
  left: number
  right: number
  top: number
  bottom: number
}

type TooltipAnchor =
  | { kind: 'element'; rect: AnchorRect }
  | { kind: 'cursor'; cursorX: number; rect: AnchorRect }

interface TooltipSize {
  width: number
  height: number
}

function rectSnapshot(rect: DOMRect): AnchorRect {
  return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
}

function elementPosition(rect: AnchorRect): AnchoredTooltipPosition {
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
  return placement === 'top'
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
}

function cursorPosition(anchor: Extract<TooltipAnchor, { kind: 'cursor' }>, size: TooltipSize): AnchoredTooltipPosition {
  const viewportWidth = window.innerWidth || 1024
  const viewportHeight = window.innerHeight || 768
  let left = anchor.cursorX + CURSOR_GAP
  if (size.width > 0 && left + size.width > viewportWidth - VIEWPORT_MARGIN) {
    const leftCandidate = anchor.cursorX - CURSOR_GAP - size.width
    left =
      leftCandidate >= VIEWPORT_MARGIN
        ? leftCandidate
        : Math.max(VIEWPORT_MARGIN, viewportWidth - VIEWPORT_MARGIN - size.width)
  }
  const placement =
    anchor.rect.bottom + TOOLTIP_ESTIMATED_HEIGHT > viewportHeight &&
    anchor.rect.top > TOOLTIP_ESTIMATED_HEIGHT
      ? 'top'
      : 'bottom'
  return placement === 'top'
    ? {
        left,
        bottom: Math.max(VIEWPORT_MARGIN, viewportHeight - anchor.rect.top + VIEWPORT_MARGIN),
        placement
      }
    : {
        left,
        top: anchor.rect.bottom + VIEWPORT_MARGIN,
        placement
      }
}

export function useAnchoredTooltip(
  enabled: boolean,
  options: AnchoredTooltipOptions = {}
): AnchoredTooltipState {
  const followCursor = Boolean(options.followCursor)
  const tooltipId = useId()
  const tooltipRef = useRef<HTMLDivElement | null>(null)
  const [anchor, setAnchor] = useState<TooltipAnchor | null>(null)
  const [tooltipSize, setTooltipSize] = useState<TooltipSize>({ width: 0, height: 0 })
  const open = Boolean(enabled && anchor)

  const position = !anchor
    ? null
    : anchor.kind === 'cursor'
      ? cursorPosition(anchor, tooltipSize)
      : elementPosition(anchor.rect)

  useLayoutEffect(() => {
    if (!followCursor || !open) return
    const element = tooltipRef.current
    if (!element) return
    const rect = element.getBoundingClientRect()
    setTooltipSize((current) =>
      current.width === rect.width && current.height === rect.height
        ? current
        : { width: rect.width, height: rect.height }
    )
  }, [followCursor, open, anchor])

  useEffect(() => {
    if (!open) return
    const closeOnViewportChange = (): void => setAnchor(null)
    window.addEventListener('scroll', closeOnViewportChange, true)
    window.addEventListener('resize', closeOnViewportChange)
    return () => {
      window.removeEventListener('scroll', closeOnViewportChange, true)
      window.removeEventListener('resize', closeOnViewportChange)
    }
  }, [open])

  const hide = useCallback(() => setAnchor(null), [])

  const showFromMouse = useCallback(
    (element: HTMLElement, clientX: number) => {
      if (!enabled) return
      const rect = rectSnapshot(element.getBoundingClientRect())
      setAnchor(followCursor ? { kind: 'cursor', cursorX: clientX, rect } : { kind: 'element', rect })
    },
    [enabled, followCursor]
  )

  const moveFromMouse = useCallback(
    (clientX: number) => {
      if (!enabled || !followCursor) return
      setAnchor((current) => {
        if (!current || current.kind !== 'cursor' || current.cursorX === clientX) return current
        return { ...current, cursorX: clientX }
      })
    },
    [enabled, followCursor]
  )

  const showFromElement = useCallback(
    (element: HTMLElement) => {
      if (!enabled) return
      const rect = rectSnapshot(element.getBoundingClientRect())
      setAnchor((current) => {
        if (current) return current
        return followCursor ? { kind: 'cursor', cursorX: rect.right, rect } : { kind: 'element', rect }
      })
    },
    [enabled, followCursor]
  )

  const triggerProps: AnchoredTooltipTriggerProps = {
    'aria-describedby': open ? tooltipId : undefined,
    onMouseEnter: (event) => showFromMouse(event.currentTarget, event.clientX),
    onMouseMove: (event) => moveFromMouse(event.clientX),
    onMouseLeave: hide,
    onFocus: (event) => showFromElement(event.currentTarget),
    onBlur: hide,
    onKeyDown: (event) => {
      if (event.key === 'Escape') hide()
    }
  }

  return { triggerProps, position: open ? position : null, tooltipId, open, tooltipRef }
}

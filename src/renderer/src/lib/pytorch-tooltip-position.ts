export const PYTORCH_TOOLTIP_WIDTH = 420
export const PYTORCH_TOOLTIP_GAP = 14
export const PYTORCH_TOOLTIP_MARGIN = 8
export const PYTORCH_TOOLTIP_ESTIMATED_HEIGHT = 300

export interface PyTorchTooltipLineRect {
  left: number
  right: number
  top: number
  bottom: number
}

export interface PyTorchTooltipPositionInput {
  /** Mouse cursor X (or the hovered line's right edge for keyboard focus). */
  anchorX: number
  lineRect: PyTorchTooltipLineRect
  viewportWidth: number
  viewportHeight: number
  tooltipWidth?: number
  estimatedHeight?: number
  gap?: number
  margin?: number
}

export interface PyTorchTooltipPosition {
  left: number
  top?: number
  bottom?: number
  width: number
  maxHeight: number
  horizontal: 'right' | 'left' | 'clamped'
  vertical: 'above' | 'below'
}

/**
 * Place the explanation tooltip to the right of the pointer while ensuring its
 * box is vertically outside the hovered line (above or below it). This keeps
 * the hovered code line uncovered and clickable. If the right side has no
 * room it falls back to the left side, then clamps inside the viewport.
 */
export function computePyTorchTooltipPosition(input: PyTorchTooltipPositionInput): PyTorchTooltipPosition {
  const gap = input.gap ?? PYTORCH_TOOLTIP_GAP
  const margin = input.margin ?? PYTORCH_TOOLTIP_MARGIN
  const viewportWidth = Math.max(1, input.viewportWidth)
  const viewportHeight = Math.max(1, input.viewportHeight)
  const availableWidth = Math.max(40, viewportWidth - margin * 2)
  const width = Math.min(input.tooltipWidth ?? PYTORCH_TOOLTIP_WIDTH, availableWidth)
  const estimatedHeight = input.estimatedHeight ?? PYTORCH_TOOLTIP_ESTIMATED_HEIGHT

  let left = input.anchorX + gap
  let horizontal: PyTorchTooltipPosition['horizontal'] = 'right'
  if (left + width > viewportWidth - margin) {
    const leftCandidate = input.anchorX - gap - width
    if (leftCandidate >= margin) {
      left = leftCandidate
      horizontal = 'left'
    } else {
      left = Math.max(margin, Math.min(left, viewportWidth - margin - width))
      horizontal = 'clamped'
    }
  }

  // Keep the tooltip's vertical box entirely outside [lineRect.top, lineRect.bottom].
  const belowTop = input.lineRect.bottom + gap
  const belowSpace = Math.max(0, viewportHeight - margin - belowTop)
  const aboveBottomEdge = input.lineRect.top - gap
  const aboveSpace = Math.max(0, aboveBottomEdge - margin)
  const placeBelow = belowSpace >= estimatedHeight || belowSpace >= aboveSpace

  if (placeBelow) {
    return {
      left,
      top: belowTop,
      width,
      maxHeight: Math.max(80, belowSpace),
      horizontal,
      vertical: 'below'
    }
  }
  return {
    left,
    bottom: viewportHeight - aboveBottomEdge,
    width,
    maxHeight: Math.max(80, aboveSpace),
    horizontal,
    vertical: 'above'
  }
}

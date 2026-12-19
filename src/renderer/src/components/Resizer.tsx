import { useRef } from 'react'
import { clamp } from '../../../shared/layout'

export interface ResizerProps {
  label: string
  value: number
  min: number
  max: number
  onChange(next: number): void
  onReset(): void
  /** When true, dragging left increases the value (side pane left edge). */
  invertDrag?: boolean
}

export function Resizer({
  label,
  value,
  min,
  max,
  onChange,
  onReset,
  invertDrag = false
}: ResizerProps): React.JSX.Element {
  const dragRef = useRef<{ pointerId: number | undefined; startX: number; startValue: number } | null>(null)

  const apply = (next: number): void => {
    onChange(clamp(Math.round(next), min, max))
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      apply(value - 16)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      apply(value + 16)
    } else if (e.key === 'Home') {
      e.preventDefault()
      apply(min)
    } else if (e.key === 'End') {
      e.preventDefault()
      apply(max)
    }
  }

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    const pointerId = (e as unknown as { pointerId?: number }).pointerId
    dragRef.current = { pointerId, startX: e.clientX, startValue: value }
    try {
      if (typeof e.currentTarget.setPointerCapture === 'function' && pointerId !== undefined) {
        e.currentTarget.setPointerCapture(pointerId)
      }
    } catch {
      /* pointer capture is best-effort */
    }
  }

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag) return
    const pointerId = (e as unknown as { pointerId?: number }).pointerId
    if (drag.pointerId !== undefined && pointerId !== undefined && pointerId !== drag.pointerId) return
    const dx = e.clientX - drag.startX
    apply(drag.startValue + (invertDrag ? -dx : dx))
  }

  const endDrag = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!dragRef.current) return
    dragRef.current = null
    try {
      const pointerId = (e as unknown as { pointerId?: number }).pointerId
      if (typeof e.currentTarget.releasePointerCapture === 'function' && pointerId !== undefined) {
        e.currentTarget.releasePointerCapture(pointerId)
      }
    } catch {
      /* ignore */
    }
  }

  return (
    <div
      className="resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(value)}
      tabIndex={0}
      title={`${label}（拖曳或使用左右方向鍵調整，雙擊重設）`}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={onReset}
    />
  )
}

import { useMemo } from 'react'
import {
  computeEegPatternOverlayLayout,
  type EegPatternOverlayCandidate
} from '../lib/eeg-draw'

export interface EegPatternArrowRailProps {
  width: number
  t0: number
  t1: number
  candidates: EegPatternOverlayCandidate[]
  selectedCandidateId?: string | null
  labelWidth?: number
  onSelect(candidateId: string): void
}

export function EegPatternArrowRail({
  width,
  t0,
  t1,
  candidates,
  selectedCandidateId = null,
  labelWidth,
  onSelect
}: EegPatternArrowRailProps): React.JSX.Element {
  const layout = useMemo(
    () =>
      computeEegPatternOverlayLayout({
        width,
        t0,
        t1,
        candidates,
        selectedCandidateId,
        ...(labelWidth !== undefined ? { labelWidth } : {})
      }),
    [width, t0, t1, candidates, selectedCandidateId, labelWidth]
  )

  return (
    <div
      className="eeg-pattern-arrow-rail"
      data-testid="eeg-pattern-arrow-rail"
      data-lane-count={layout.laneCount}
      data-plot-left={layout.plotLeft}
      data-plot-width={layout.plotWidth}
      role="group"
      aria-label="候選事件箭頭軌"
      style={{ width: `${width}px`, height: `${layout.railHeight}px` }}
    >
      {layout.marks.map((mark, index) => (
        <button
          key={mark.candidateId}
          type="button"
          className={`eeg-pattern-arrow${mark.selected ? ' is-selected' : ''}`}
          data-candidate-id={mark.candidateId}
          data-lane={mark.lane}
          data-x={mark.x.toFixed(3)}
          data-onset={mark.onsetSec}
          aria-label={`選取候選 ${index + 1}：${mark.onsetSec.toFixed(2)} 秒`}
          aria-pressed={mark.selected}
          data-tooltip={`候選 ${index + 1}：${mark.onsetSec.toFixed(2)} 秒，持續 ${Math.max(0, mark.durationSec).toFixed(2)} 秒；點擊可選取並同步波形定位`}
          style={{
            left: `${mark.x}px`,
            top: `${layout.railPadding + mark.lane * layout.laneHeight}px`
          }}
          onClick={() => onSelect(mark.candidateId)}
        >
          <svg
            width="14"
            height="12"
            viewBox="0 0 14 12"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M1 1h12L7 11z" fill="currentColor" />
          </svg>
        </button>
      ))}
    </div>
  )
}

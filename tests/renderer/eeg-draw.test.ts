import { describe, expect, it } from 'vitest'
import {
  EEG_BOTTOM_PADDING,
  EEG_LABEL_WIDTH,
  EEG_PATTERN_ARROW_WIDTH,
  EEG_PATTERN_LANE_HEIGHT,
  EEG_PATTERN_RAIL_PADDING,
  EEG_RIGHT_PADDING,
  EEG_ROW_HEIGHT,
  EEG_TOP_PADDING,
  computeEegLayout,
  computeEegPatternOverlayLayout,
  drawEegWaveforms,
  eegCanvasHeight,
  eegTimeToX
} from '../../src/renderer/src/lib/eeg-draw'

interface FakeCall {
  method: string
  args: unknown[]
  style?: Record<string, unknown>
}

interface FakeCtx {
  ctx: CanvasRenderingContext2D
  calls: FakeCall[]
  fillTexts: string[]
  styles: Record<string, unknown>
  lines: Array<{ x: number; y: number }>
}

function createFakeCtx(): FakeCtx {
  const calls: FakeCall[] = []
  const fillTexts: string[] = []
  const styles: Record<string, unknown> = {}
  const lines: Array<{ x: number; y: number }> = []
  const snapshot = (): Record<string, unknown> => ({
    fillStyle: styles.fillStyle,
    strokeStyle: styles.strokeStyle,
    lineWidth: styles.lineWidth
  })
  const record = (method: string, args: unknown[]): void => {
    calls.push({ method, args, style: snapshot() })
  }
  const methods = [
    'save',
    'restore',
    'clearRect',
    'fillRect',
    'beginPath',
    'stroke',
    'closePath',
    'rect',
    'clip',
    'setTransform',
    'fillText',
    'setLineDash'
  ]
  const ctx: Record<string, unknown> = {
    calls,
    fillTexts,
    styles,
    moveTo: (x: number, y: number) => {
      record('moveTo', [x, y])
    },
    lineTo: (x: number, y: number) => {
      record('lineTo', [x, y])
      lines.push({ x, y })
    }
  }
  for (const name of methods) {
    ctx[name] = (...args: unknown[]) => {
      record(name, args)
      if (name === 'fillText') fillTexts.push(String(args[0]))
    }
  }
  for (const prop of ['fillStyle', 'strokeStyle', 'lineWidth', 'font', 'textBaseline']) {
    Object.defineProperty(ctx, prop, {
      get: () => styles[prop],
      set: (value: unknown) => {
        styles[prop] = value
      },
      configurable: true
    })
  }
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls, fillTexts, styles, lines }
}

function envelope(columns: number, min = -10, max = 10): number[] {
  const out: number[] = []
  for (let i = 0; i < columns; i++) out.push(min, max)
  return out
}

describe('drawEegWaveforms', () => {
  it('lays out one non-overlapping row per visible channel inside the canvas', () => {
    const channels = Array.from({ length: 19 }, (_, i) => ({
      channel: `Ch${i + 1}`,
      minMax: envelope(100, -5, 5)
    }))
    const height = eegCanvasHeight(19)
    expect(height).toBe(19 * EEG_ROW_HEIGHT + EEG_TOP_PADDING + EEG_BOTTOM_PADDING)

    const fake = createFakeCtx()
    const layout = drawEegWaveforms(fake.ctx, {
      width: 1200,
      height,
      dpr: 1,
      channels,
      t0: 0,
      t1: 10,
      amplitudeUv: 20,
      annotations: []
    })

    expect(layout.rowCount).toBe(19)
    expect(layout.rows).toHaveLength(19)
    expect(layout.rowHeight).toBe(EEG_ROW_HEIGHT)
    expect(layout.labelWidth).toBe(EEG_LABEL_WIDTH)
    expect(layout.plotWidth).toBe(1200 - EEG_LABEL_WIDTH - EEG_RIGHT_PADDING)
    expect(layout.backingWidth).toBe(1200)
    expect(layout.backingHeight).toBe(height)

    for (let i = 0; i < layout.rows.length; i++) {
      const row = layout.rows[i]!
      expect(row.top).toBeGreaterThanOrEqual(EEG_TOP_PADDING)
      expect(row.bottom - row.top).toBe(EEG_ROW_HEIGHT)
      expect(row.baseline).toBeGreaterThan(row.top)
      expect(row.baseline).toBeLessThan(row.bottom)
      expect(row.name).toBe(`Ch${i + 1}`)
      if (i > 0) expect(layout.rows[i - 1]!.bottom).toBeLessThanOrEqual(row.top)
    }
    const last = layout.rows[layout.rows.length - 1]!
    expect(last.bottom).toBeLessThanOrEqual(height - EEG_BOTTOM_PADDING)

    // Channel labels are drawn for every row.
    for (let i = 1; i <= 19; i++) expect(fake.fillTexts).toContain(`Ch${i}`)
    // Each row gets its waveform stroke (plus grid lines / annotations).
    const strokes = fake.calls.filter((c) => c.method === 'stroke')
    expect(strokes.length).toBeGreaterThanOrEqual(19)
    // Envelope data uses 2 points per column (min/max vertical segments).
    const lineCount = fake.calls.filter((c) => c.method === 'lineTo').length
    const basisLines = fake.calls.filter((c) => c.method === 'moveTo').length
    expect(basisLines).toBeGreaterThanOrEqual(19 * 101)
    expect(lineCount).toBeGreaterThanOrEqual(19 * 100)
  })

  it('applies one shared custom row height to every channel row', () => {
    const channels = Array.from({ length: 3 }, (_, i) => ({
      channel: `Ch${i + 1}`,
      minMax: envelope(10, -5, 5)
    }))
    expect(eegCanvasHeight(3, 96)).toBe(3 * 96 + EEG_TOP_PADDING + EEG_BOTTOM_PADDING)
    const fake = createFakeCtx()
    const layout = drawEegWaveforms(fake.ctx, {
      width: 800,
      height: eegCanvasHeight(3, 96),
      dpr: 2,
      channels,
      t0: 0,
      t1: 4,
      amplitudeUv: 20,
      annotations: [],
      rowHeight: 96
    })
    expect(layout.rowHeight).toBe(96)
    expect(layout.rows.map((row) => row.bottom - row.top)).toEqual([96, 96, 96])
    expect(layout.rows[0]!.top).toBe(EEG_TOP_PADDING)
    expect(layout.rows[1]!.top).toBe(layout.rows[0]!.bottom)
    expect(layout.rows[2]!.top).toBe(layout.rows[1]!.bottom)
    expect(layout.backingHeight).toBe(eegCanvasHeight(3, 96) * 2)
  })

  it('scales waveform amplitude according to the amplitude setting', () => {
    const draw = (amplitudeUv: number) => {
      const fake = createFakeCtx()
      drawEegWaveforms(fake.ctx, {
        width: 600,
        height: eegCanvasHeight(1),
        dpr: 1,
        channels: [{ channel: 'Cz', minMax: envelope(4, -10, 10) }],
        t0: 0,
        t1: 4,
        amplitudeUv,
        annotations: []
      })
      // The first waveform moveTo/lineTo pair for column 0 is (x, baseline - max*scale).
      const baseline = EEG_TOP_PADDING + EEG_ROW_HEIGHT / 2
      const move = fake.calls.find(
        (c) => c.method === 'moveTo' && c.args[0] !== EEG_LABEL_WIDTH && c.args[0] !== 0 && c.args[1] !== baseline
      )
      const line = fake.calls.find(
        (c) => c.method === 'lineTo' && move !== undefined && c.args[0] === move.args[0]
      )
      return {
        yMax: (move?.args[1] as number) - baseline,
        yMin: (line?.args[1] as number) - baseline
      }
    }
    const at20 = draw(20)
    const at50 = draw(50)
    // 10 µV at amplitude 20 spans more vertical distance than at 50.
    expect(Math.abs(at20.yMax)).toBeGreaterThan(Math.abs(at50.yMax))
    expect(Math.abs(at50.yMax)).toBeCloseTo((EEG_ROW_HEIGHT * 0.36) * (10 / 50), 5)
    // Min and max are mirrored around the baseline.
    expect(at20.yMin).toBeCloseTo(-at20.yMax, 5)
    expect(at50.yMin).toBeCloseTo(-at50.yMax, 5)
  })

  it('draws annotation lines and labels only for events inside the time window', () => {
    const fake = createFakeCtx()
    const annotations = [
      { onset: 1, duration: 0.2, description: 'blink' },
      { onset: 5, duration: 0.5, description: 'stim' },
      { onset: 9, duration: 0, description: 'marker' },
      { onset: 12, duration: 0, description: 'outside' }
    ]
    const width = 1000
    const layout = drawEegWaveforms(fake.ctx, {
      width,
      height: eegCanvasHeight(2),
      dpr: 1,
      channels: [
        { channel: 'Fz', minMax: envelope(10, -1, 1) },
        { channel: 'Cz', minMax: envelope(10, -1, 1) }
      ],
      t0: 0,
      t1: 10,
      amplitudeUv: 20,
      annotations
    })

    expect(layout.annotations.map((a) => a.description)).toEqual(['blink', 'stim', 'marker'])
    const xFor = (onset: number) => layout.plotLeft + (onset / 10) * layout.plotWidth
    expect(layout.annotations[0]?.x).toBeCloseTo(xFor(1), 5)
    expect(layout.annotations[1]?.x).toBeCloseTo(xFor(5), 5)
    expect(layout.annotations[2]?.x).toBeCloseTo(xFor(9), 5)
    expect(layout.annotations[2]?.x).toBeLessThanOrEqual(width - EEG_RIGHT_PADDING + 0.001)

    // Annotation labels are rendered; out-of-window label is not.
    expect(fake.fillTexts).toContain('blink')
    expect(fake.fillTexts).toContain('stim')
    expect(fake.fillTexts).toContain('marker')
    expect(fake.fillTexts).not.toContain('outside')

    // Annotation vertical lines were stroked at their x positions.
    expect(fake.calls.some((c) => c.method === 'moveTo' && Math.abs((c.args[0] as number) - xFor(5)) < 0.01)).toBe(true)
    expect(fake.calls.some((c) => c.method === 'strokeStyle' )).toBe(false)
    expect(fake.styles.strokeStyle).toBeDefined()
  })

  it('handles boundaries at t0/t1 and computes layout directly', () => {
    const layout = computeEegLayout({
      width: 500,
      rowCount: 1,
      channelNames: ['Pz'],
      t0: 10,
      t1: 20,
      annotations: [
        { onset: 10, duration: 0, description: 'start' },
        { onset: 20, duration: 0, description: 'end' },
        { onset: 9.9, duration: 0, description: 'before' },
        { onset: 20.1, duration: 0, description: 'after' }
      ]
    })
    expect(layout.annotations.map((a) => a.description)).toEqual(['start', 'end'])
    expect(layout.annotations[0]?.x).toBe(layout.plotLeft)
    expect(layout.annotations[1]?.x).toBeCloseTo(layout.plotLeft + layout.plotWidth, 5)
  })

  it('applies devicePixelRatio scaling and backing-store dimensions', () => {
    const fake = createFakeCtx()
    const layout = drawEegWaveforms(fake.ctx, {
      width: 300,
      height: 400,
      dpr: 2,
      channels: [{ channel: 'Fz', minMax: envelope(20, -2, 2) }],
      t0: 0,
      t1: 2,
      amplitudeUv: 20,
      annotations: []
    })
    expect(layout.backingWidth).toBe(600)
    expect(layout.backingHeight).toBe(800)
    const setTransform = fake.calls.find((c) => c.method === 'setTransform')
    expect(setTransform?.args).toEqual([2, 0, 0, 2, 0, 0])
    // Clear rect uses CSS pixel coordinates under the transform.
    const clear = fake.calls.find((c) => c.method === 'clearRect')
    expect(clear?.args).toEqual([0, 0, 300, 400])
  })

  it('shows a no-visible-channels message when there are zero rows', () => {
    const fake = createFakeCtx()
    const layout = drawEegWaveforms(fake.ctx, {
      width: 320,
      height: 200,
      dpr: 1,
      channels: [],
      t0: 0,
      t1: 10,
      amplitudeUv: 20,
      annotations: []
    })
    expect(layout.rowCount).toBe(0)
    expect(layout.rows).toEqual([])
    expect(fake.fillTexts).toContain('沒有可見的通道')
  })

  it('draws pattern duration blocks and the selected locator line aligned with plot x and time window', () => {
    const fake = createFakeCtx()
    const width = 1000
    const height = eegCanvasHeight(2)
    const candidates = [
      { id: 'candidate-a', onsetSec: 2.5, durationSec: 1.5 },
      { id: 'candidate-b', onsetSec: 9.5, durationSec: 2 },
      { id: 'candidate-outside', onsetSec: 12, durationSec: 0.5 }
    ]
    const layout = drawEegWaveforms(fake.ctx, {
      width,
      height,
      dpr: 1,
      channels: [
        { channel: 'Fz', minMax: envelope(10, -1, 1) },
        { channel: 'Cz', minMax: envelope(10, -1, 1) }
      ],
      t0: 0,
      t1: 10,
      amplitudeUv: 20,
      annotations: [],
      patternOverlay: { candidates, selectedCandidateId: 'candidate-a' }
    })

    const overlay = layout.patternOverlay!
    expect(overlay).toBeTruthy()
    expect(overlay.plotLeft).toBe(EEG_LABEL_WIDTH)
    expect(overlay.plotWidth).toBe(width - EEG_LABEL_WIDTH - EEG_RIGHT_PADDING)
    expect(overlay.marks.map((mark) => mark.candidateId)).toEqual(['candidate-a', 'candidate-b'])
    expect(overlay.marks[0]?.x).toBeCloseTo(
      eegTimeToX(2.5, 0, 10, overlay.plotLeft, overlay.plotWidth),
      5
    )
    expect(overlay.marks[0]?.width).toBeCloseTo((1.5 / 10) * overlay.plotWidth, 5)
    // Duration is clipped to the right edge of the visible time window.
    expect(overlay.marks[1]?.x).toBeCloseTo(
      eegTimeToX(9.5, 0, 10, overlay.plotLeft, overlay.plotWidth),
      5
    )
    expect(overlay.marks[1]?.width).toBeCloseTo((0.5 / 10) * overlay.plotWidth, 5)
    expect(overlay.marks[1]?.endX).toBeCloseTo(overlay.plotRight, 5)
    expect(overlay.selectedLineX).toBeCloseTo(overlay.marks[0]!.x, 5)
    expect(overlay.marks[0]?.selected).toBe(true)
    expect(overlay.marks[1]?.selected).toBe(false)

    const blockFills = fake.calls.filter((call) => call.method === 'fillRect')
    const selectedBlock = blockFills.find(
      (call) => Math.abs((call.args[0] as number) - overlay.marks[0]!.x) < 0.01
    )
    expect(selectedBlock).toBeTruthy()
    expect(selectedBlock?.args[1]).toBe(EEG_TOP_PADDING)
    expect(selectedBlock?.args[2]).toBeCloseTo(overlay.marks[0]!.drawWidth, 5)
    expect(selectedBlock?.args[3]).toBe(height - EEG_TOP_PADDING - EEG_BOTTOM_PADDING)
    expect(String(selectedBlock?.style?.fillStyle)).toContain('rgba(255, 180, 84, 0.22)')

    // Selected vertical locator line runs from top to bottom padding at the candidate x.
    const selectedLine = fake.calls.find(
      (call) =>
        call.method === 'moveTo' &&
        Math.abs((call.args[0] as number) - overlay.selectedLineX!) < 0.01 &&
        call.args[1] === EEG_TOP_PADDING &&
        call.style?.strokeStyle === '#ffb454'
    )
    expect(selectedLine).toBeTruthy()
    expect(
      fake.calls.some(
        (call) =>
          call.method === 'lineTo' &&
          Math.abs((call.args[0] as number) - overlay.selectedLineX!) < 0.01 &&
          call.args[1] === height - EEG_BOTTOM_PADDING
      )
    ).toBe(true)
  })

  it('assigns dense nearby pattern events to separate arrow lanes and clips boundary mapping', () => {
    const layout = computeEegPatternOverlayLayout({
      width: 500,
      t0: 0,
      t1: 10,
      selectedCandidateId: 'dense-2',
      candidates: [
        { id: 'dense-1', onsetSec: 1, durationSec: 0 },
        { id: 'dense-2', onsetSec: 1.05, durationSec: 0.1 },
        { id: 'dense-3', onsetSec: 1.1, durationSec: 0.1 },
        { id: 'far', onsetSec: 4, durationSec: 0.2 }
      ]
    })
    expect(layout.laneCount).toBe(3)
    expect(layout.marks.map((mark) => [mark.candidateId, mark.lane])).toEqual([
      ['dense-1', 0],
      ['dense-2', 1],
      ['dense-3', 2],
      ['far', 0]
    ])
    const xs = layout.marks.slice(0, 3).map((mark) => mark.x)
    expect(xs[1]! - xs[0]!).toBeLessThan(EEG_PATTERN_ARROW_WIDTH)
    expect(xs[2]! - xs[1]!).toBeLessThan(EEG_PATTERN_ARROW_WIDTH)
    expect(layout.railHeight).toBe(
      EEG_PATTERN_RAIL_PADDING * 2 + 3 * EEG_PATTERN_LANE_HEIGHT
    )
    expect(layout.selectedLineX).toBeCloseTo(xs[1]!, 5)
    // Zero-duration events still get a narrow band for visibility.
    expect(layout.marks[0]?.width).toBe(0)
    expect(layout.marks[0]?.drawWidth).toBe(2)

    expect(eegTimeToX(0, 0, 10, 64, 912)).toBe(64)
    expect(eegTimeToX(10, 0, 10, 64, 912)).toBe(976)
    expect(eegTimeToX(-5, 0, 10, 64, 912)).toBe(64)
    expect(eegTimeToX(20, 0, 10, 64, 912)).toBe(976)
    // Shifting the window moves the same event along the plot.
    const shifted = computeEegPatternOverlayLayout({
      width: 500,
      t0: 2,
      t1: 6,
      candidates: [{ id: 'event', onsetSec: 3, durationSec: 0.5 }]
    })
    expect(shifted.marks[0]?.x).toBeCloseTo(
      eegTimeToX(3, 2,6, shifted.plotLeft, shifted.plotWidth),
      5
    )
  })

  it('keeps overlay coordinates in CSS pixels under devicePixelRatio scaling', () => {
    const fake = createFakeCtx()
    const width = 400
    const height = eegCanvasHeight(2)
    const layout = drawEegWaveforms(fake.ctx, {
      width,
      height,
      dpr: 2,
      channels: [{ channel: 'Fz', minMax: envelope(10, -1, 1) }],
      t0: 2,
      t1: 6,
      amplitudeUv: 20,
      annotations: [],
      patternOverlay: {
        candidates: [{ id: 'p1', onsetSec: 4, durationSec: 1 }],
        selectedCandidateId: 'p1'
      }
    })
    expect(layout.backingWidth).toBe(800)
    expect(layout.backingHeight).toBe(height * 2)
    const setTransform = fake.calls.find((call) => call.method === 'setTransform')
    expect(setTransform?.args).toEqual([2, 0, 0, 2, 0, 0])
    const overlay = layout.patternOverlay!
    const expectedX = eegTimeToX(4, 2, 6, overlay.plotLeft, overlay.plotWidth)
    expect(overlay.marks[0]?.x).toBeCloseTo(expectedX, 5)
    expect(overlay.marks[0]?.x).toBeLessThan(width)
    const block = fake.calls.find(
      (call) => call.method === 'fillRect' && Math.abs((call.args[0] as number) - expectedX) < 0.01
    )
    expect(block).toBeTruthy()
    expect(block?.args[2]).toBeCloseTo((1 / 4) * overlay.plotWidth, 5)
    expect(overlay.selectedLineX).toBeCloseTo(expectedX, 5)
  })
})

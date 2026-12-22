import { describe, expect, it } from 'vitest'
import {
  EEG_BOTTOM_PADDING,
  EEG_LABEL_WIDTH,
  EEG_RIGHT_PADDING,
  EEG_ROW_HEIGHT,
  EEG_TOP_PADDING,
  computeEegLayout,
  drawEegWaveforms,
  eegCanvasHeight
} from '../../src/renderer/src/lib/eeg-draw'

interface FakeCtx {
  ctx: CanvasRenderingContext2D
  calls: Array<{ method: string; args: unknown[] }>
  fillTexts: string[]
  styles: Record<string, unknown>
  lines: Array<{ x: number; y: number }>
}

function createFakeCtx(): FakeCtx {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const fillTexts: string[] = []
  const styles: Record<string, unknown> = {}
  const lines: Array<{ x: number; y: number }> = []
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
    'fillText'
  ]
  const ctx: Record<string, unknown> = {
    calls,
    fillTexts,
    styles,
    moveTo: (x: number, y: number) => {
      calls.push({ method: 'moveTo', args: [x, y] })
    },
    lineTo: (x: number, y: number) => {
      calls.push({ method: 'lineTo', args: [x, y] })
      lines.push({ x, y })
    }
  }
  for (const name of methods) {
    ctx[name] = (...args: unknown[]) => {
      calls.push({ method: name, args })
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
})

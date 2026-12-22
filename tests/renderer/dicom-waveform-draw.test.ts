import { describe, expect, it } from 'vitest'
import {
  DICOM_WAVEFORM_BOTTOM_PADDING,
  DICOM_WAVEFORM_LABEL_WIDTH,
  DICOM_WAVEFORM_RIGHT_PADDING,
  DICOM_WAVEFORM_ROW_HEIGHT,
  DICOM_WAVEFORM_TOP_PADDING,
  computeDicomWaveformLayout,
  dicomWaveformCanvasHeight,
  drawDicomWaveforms
} from '../../src/renderer/src/lib/dicom-waveform-draw'

interface FakeCtx {
  ctx: CanvasRenderingContext2D
  calls: Array<{ method: string; args: unknown[] }>
  fillTexts: string[]
  styles: Record<string, unknown>
}

function createFakeCtx(): FakeCtx {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const fillTexts: string[] = []
  const styles: Record<string, unknown> = {}
  const methods = [
    'save',
    'restore',
    'clearRect',
    'fillRect',
    'beginPath',
    'moveTo',
    'lineTo',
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
    styles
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
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls, fillTexts, styles }
}

describe('computeDicomWaveformLayout', () => {
  it('lays out fixed-height non-overlapping rows and time-window annotations', () => {
    const width = 800
    const channels = [
      { channelIndex: 0, label: 'Fc5' },
      { channelIndex: 1, label: 'Cz' },
      { channelIndex: 2, label: '' }
    ]
    const layout = computeDicomWaveformLayout({
      width,
      channels,
      t0: 1,
      t1: 11,
      annotations: [
        { onsetSec: 0, durationSec: 1.5, text: 'overlap-start' },
        { onsetSec: 5, durationSec: 0.5, text: 'stim' },
        { onsetSec: 10.5, durationSec: 0, code: 'END' },
        { onsetSec: 0.1, durationSec: 0.5, text: 'ended-before' },
        { onsetSec: 12, durationSec: 0, text: 'outside' },
        { onsetSec: 6, durationSec: 0 }
      ]
    })

    expect(layout.rowCount).toBe(3)
    expect(layout.rowHeight).toBe(DICOM_WAVEFORM_ROW_HEIGHT)
    expect(layout.labelWidth).toBe(DICOM_WAVEFORM_LABEL_WIDTH)
    expect(layout.plotLeft).toBe(DICOM_WAVEFORM_LABEL_WIDTH)
    expect(layout.plotWidth).toBe(width - DICOM_WAVEFORM_LABEL_WIDTH - DICOM_WAVEFORM_RIGHT_PADDING)

    expect(layout.rows.map((row) => row.label)).toEqual(['Fc5', 'Cz', 'Channel 2'])
    for (let i = 0; i < layout.rows.length; i++) {
      const row = layout.rows[i]!
      expect(row.top).toBe(DICOM_WAVEFORM_TOP_PADDING + i * DICOM_WAVEFORM_ROW_HEIGHT)
      expect(row.bottom - row.top).toBe(DICOM_WAVEFORM_ROW_HEIGHT)
      expect(row.baseline).toBeCloseTo(row.top + DICOM_WAVEFORM_ROW_HEIGHT / 2, 5)
      if (i > 0) expect(layout.rows[i - 1]!.bottom).toBeLessThanOrEqual(row.top)
    }
    const last = layout.rows[layout.rows.length - 1]!
    expect(last.bottom).toBeLessThanOrEqual(
      dicomWaveformCanvasHeight(3) - DICOM_WAVEFORM_BOTTOM_PADDING
    )

    expect(layout.annotations.map((mark) => mark.label)).toEqual([
      'overlap-start',
      'stim',
      'END',
      'Annotation'
    ])
    // An annotation that starts before the window is clamped to the plot left edge.
    expect(layout.annotations[0]?.x).toBeCloseTo(layout.plotLeft, 5)
    expect(layout.annotations[1]?.x).toBeCloseTo(
      layout.plotLeft + (4 / 10) * layout.plotWidth,
      5
    )
    expect(layout.annotations[2]?.x).toBeCloseTo(
      layout.plotLeft + (9.5 / 10) * layout.plotWidth,
      5
    )
    expect(layout.annotations[3]?.x).toBeCloseTo(
      layout.plotLeft + (5 / 10) * layout.plotWidth,
      5
    )
  })

  it('supports 64 channels without rows overlapping and honors custom row height', () => {
    const channels = Array.from({ length: 64 }, (_, index) => ({
      channelIndex: index,
      label: `Ch${index + 1}`
    }))
    const height = dicomWaveformCanvasHeight(64)
    expect(height).toBe(64 * DICOM_WAVEFORM_ROW_HEIGHT + DICOM_WAVEFORM_TOP_PADDING + DICOM_WAVEFORM_BOTTOM_PADDING)
    const layout = computeDicomWaveformLayout({
      width: 1200,
      channels,
      t0: 0,
      t1: 10,
      annotations: [],
      rowHeight: 40
    })
    expect(layout.rowCount).toBe(64)
    expect(layout.rowHeight).toBe(40)
    for (let i = 1; i < layout.rows.length; i++) {
      expect(layout.rows[i]!.top).toBe(layout.rows[i - 1]!.bottom)
    }
  })
})

describe('drawDicomWaveforms', () => {
  it('draws enveloped channel rows, labels, time grid, annotations and DPR scaling', () => {
    const fake = createFakeCtx()
    const width = 600
    const channels = [
      {
        channelIndex: 0,
        label: 'Fc5',
        unit: 'uV',
        points: [
          { x: 0, min: -10, max: 10 },
          { x: 1, min: -5, max: 5 }
        ]
      },
      {
        channelIndex: 1,
        label: 'Cz',
        unit: 'uV',
        points: [
          { x: 0, min: -20, max: 20 },
          { x: 1, min: -1, max: 1 }
        ]
      }
    ]
    const height = dicomWaveformCanvasHeight(2)
    const annotations = [
      { onsetSec: 0.25, durationSec: 0.5, text: 'blink' },
      { onsetSec: 2, durationSec: 0, text: 'outside' }
    ]
    const layout = drawDicomWaveforms(fake.ctx, {
      width,
      height,
      dpr: 2,
      channels,
      envelopeWidthPx: 2,
      t0: 0,
      t1: 1,
      amplitude: 50,
      annotations,
      selectedChannelIndex: 1
    })

    expect(layout.backingWidth).toBe(1200)
    expect(layout.backingHeight).toBe(height * 2)
    expect(fake.calls.find((c) => c.method === 'setTransform')?.args).toEqual([2, 0, 0, 2, 0, 0])

    for (const label of ['Fc5', 'Cz']) expect(fake.fillTexts).toContain(label)
    expect(fake.fillTexts).toContain('blink')
    expect(fake.fillTexts).not.toContain('outside')
    expect(fake.fillTexts.filter((text) => text.endsWith('s')).length).toBeGreaterThan(0)

    // Selected row gets a full-width highlight before the waveform strokes.
    const selectedRow = layout.rows[1]!
    expect(
      fake.calls.some(
        (c) =>
          c.method === 'fillRect' &&
          c.args[0] === 0 &&
          c.args[1] === selectedRow.top &&
          c.args[2] === width &&
          c.args[3] === DICOM_WAVEFORM_ROW_HEIGHT
      )
    ).toBe(true)

    // First envelope column of Fc5: x = plotLeft + (0.5 / 2) * plotWidth.
    const row = layout.rows[0]!
    const expectedX = layout.plotLeft + 0.25 * layout.plotWidth
    const scale = (DICOM_WAVEFORM_ROW_HEIGHT * 0.36) / 50
    const move = fake.calls.find(
      (c) =>
        c.method === 'moveTo' &&
        Math.abs((c.args[0] as number) - expectedX) < 0.001 &&
        Math.abs((c.args[1] as number) - (row.baseline - 10 * scale)) < 0.001
    )
    expect(move).toBeDefined()
    expect(
      fake.calls.some(
        (c) =>
          c.method === 'lineTo' &&
          Math.abs((c.args[0] as number) - expectedX) < 0.001 &&
          Math.abs((c.args[1] as number) - (row.baseline + 10 * scale)) < 0.001
      )
    ).toBe(true)

    // Annotation line and duration band are drawn at the expected x position.
    const annotationX = layout.plotLeft + 0.25 * layout.plotWidth
    expect(
      fake.calls.some(
        (c) =>
          c.method === 'moveTo' &&
          Math.abs((c.args[0] as number) - annotationX) < 0.001 &&
          c.args[1] === DICOM_WAVEFORM_TOP_PADDING
      )
    ).toBe(true)
    expect(
      fake.calls.some(
        (c) =>
          c.method === 'fillRect' &&
          Math.abs((c.args[0] as number) - annotationX) < 0.001
      )
    ).toBe(true)
  })

  it('shows an empty-state message when there are no visible channels', () => {
    const fake = createFakeCtx()
    const layout = drawDicomWaveforms(fake.ctx, {
      width: 400,
      height: dicomWaveformCanvasHeight(0),
      dpr: 1,
      channels: [],
      envelopeWidthPx: 100,
      t0: 0,
      t1: 10,
      amplitude: 50,
      annotations: []
    })
    expect(layout.rowCount).toBe(0)
    expect(fake.fillTexts).toContain('沒有可見的通道')
  })
})

import { describe, expect, it } from 'vitest'
import {
  EEG_RESEARCH_DISCLAIMER,
  buildEegReportJson,
  downsampleSamples,
  previewToSvg,
  waveformToSvg
} from '../../src/renderer/src/lib/eeg-report'
import type { AnalysisPreviewResult } from '../../src/shared/analysis'
import type { AnalysisSourceBinding } from '../../src/renderer/src/store/eeg-analysis-store'

const source: AnalysisSourceBinding = {
  fileId: 'f1',
  path: '/data/original.edf',
  name: 'original.edf',
  format: 'EDF',
  sfreq: 256,
  nChannels: 2,
  durationSec: 10,
  channels: [
    { name: 'Fz', type: 'eeg', unit: 'µV' },
    { name: 'Cz', type: 'eeg', unit: 'µV' }
  ],
  sha256: 'a'.repeat(64)
}

function preview(overrides: Partial<AnalysisPreviewResult> = {}): AnalysisPreviewResult {
  return {
    kind: 'preview',
    formal: false,
    is_formal: false,
    preview: true,
    recipe: {
      schema_version: 1,
      operator_catalog_version: 'eeg-analysis-foundation-2',
      input: { sha256: 'a'.repeat(64), format: 'EDF', kind: 'local-file' },
      excluded_channels: [],
      steps: []
    },
    recipe_sha256: 'b'.repeat(64),
    input_sha256: 'a'.repeat(64),
    sfreq: 256,
    target_range: { t0: 0, t1: 1 },
    read_range: { t0: 0, t1: 1, start_sample: 0, end_sample: 256 },
    padding_before_samples: 0,
    padding_after_samples: 128,
    boundary_limited: true,
    boundary_sides: ['start'],
    channels: [{ name: 'Fz', type: 'eeg', unit: 'µV', samples: [0, 1, -1, 2] }],
    ...overrides
  }
}

describe('EEG report helpers', () => {
  it('downsamples long samples deterministically and escapes SVG text', () => {
    expect(downsampleSamples([0, 1, 2, 3, 4], 3)).toEqual([0, 2, 4])
    expect(downsampleSamples([0, Number.NaN, 2], 3)).toEqual([0, 0, 2])
    expect(downsampleSamples([1, 2, 3], 10)).toEqual([1, 2, 3])
    const svg = waveformToSvg({
      title: 'Title <danger>',
      channels: [{ name: 'Fz<&', samples: [0, 1, -1, 0] }],
      width: 520,
      note: 'note <x>'
    })
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"')
    expect(svg).toContain('Title &lt;danger&gt;')
    expect(svg).toContain('Fz&lt;&amp;')
    expect(svg).toContain('<polyline')
    expect(svg).toContain('note &lt;x&gt;')
    expect(svg).not.toContain('<danger>')
  })

  it('builds preview SVG with boundary_limited and research disclaimer notes', () => {
    const svg = previewToSvg(preview())
    expect(svg).toContain('EEG Preview 波形')
    expect(svg).toContain('boundary_limited (start)')
    expect(svg.length).toBeGreaterThan(200)
  })

  it('builds a research-only JSON report with sanitized finite values and omitted binary payload', () => {
    const content = buildEegReportJson({
      source,
      recipeSha256: 'b'.repeat(64),
      recipe: { steps: [] },
      preview: preview(),
      toolResults: {
        snirf: { base64: 'AAAA', sha256: 'c'.repeat(64) },
        causal: { bad: Number.NaN, nested: { value: Infinity }, ok: [1, Number.POSITIVE_INFINITY] }
      },
      generatedAt: '2026-12-23T00:00:00Z'
    })
    const parsed = JSON.parse(content) as Record<string, unknown>
    expect(parsed.schema_version).toBe(1)
    expect(parsed.report_version).toBe('eeg-workbench-report-1')
    expect(parsed.research_only).toBe(true)
    expect(parsed.disclaimer).toBe(EEG_RESEARCH_DISCLAIMER)
    expect(parsed.generated_at).toBe('2026-12-23T00:00:00Z')
    expect(parsed.source).toMatchObject({ name: 'original.edf', sha256: 'a'.repeat(64) })
    expect(parsed.preview).toMatchObject({
      boundary_limited: true,
      boundary_sides: ['start'],
      padding_before_samples: 0,
      padding_after_samples: 128
    })
    const tools = parsed.tool_results as Record<string, Record<string, unknown>>
    expect(tools.snirf?.base64).toBe('<omitted-binary-payload>')
    expect(tools.causal?.bad).toBeNull()
    expect((tools.causal?.nested as Record<string, unknown>).value).toBeNull()
    expect((tools.causal?.ok as unknown[])[1]).toBeNull()
    expect(content).not.toContain('NaN')
  })
})

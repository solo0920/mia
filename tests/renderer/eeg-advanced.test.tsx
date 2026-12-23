// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AnalysisFoundationOperation,
  AnalysisFoundationRequest,
  AnalysisFoundationToolResult,
  AnalysisRuntimeStatus
} from '../../src/shared/analysis'
import type { EegMetadata } from '../../src/shared/types'
import { EegAnalysisWorkbench } from '../../src/renderer/src/modules/EegAnalysisWorkbench'
import { useEegAnalysisStore } from '../../src/renderer/src/store/eeg-analysis-store'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  removeMia,
  sampleEegMeta,
  uninstallCanvasMock,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

const SOURCE_SHA = 'a'.repeat(64)

function originalMeta(): EegMetadata {
  return sampleEegMeta({
    fileId: 'f-orig',
    path: '/data/original.edf',
    name: 'original.edf',
    format: 'EDF',
    sfreq: 256,
    nChannels: 4,
    durationSec: 10,
    channels: [
      { name: 'Fz', type: 'eeg', unit: 'µV' },
      { name: 'Cz', type: 'eeg', unit: 'µV' },
      { name: 'Pz', type: 'eeg', unit: 'µV' },
      { name: 'STI 014', type: 'stim', unit: 'a.u.' }
    ],
    sha256: SOURCE_SHA
  })
}

function sampleRuntime(): AnalysisRuntimeStatus {
  return {
    available: true,
    state: 'available',
    pythonPath: '/fake/python',
    resolvedFrom: 'setting',
    versions: {
      python: '3.11.18',
      mne: '1.13.2',
      numpy: '2.4.6',
      scipy: '1.17.1',
      matplotlib: '3.11.2',
      platform: 'test-x64',
      app_version: '0.2.4'
    },
    code: null,
    message: null,
    guidance: null
  }
}

function resultFor(
  request: AnalysisFoundationRequest
): Record<string, unknown> {
  switch (request.operation) {
    case 'montage': {
      const params = request.params
      const base = {
        montage: 'standard_1005',
        available_channels: ['Fz', 'Cz', 'Pz'],
        missing_channels: [],
        positions_2d: { Fz: [0, 0.4], Cz: [0, 0], Pz: [0, -0.4] },
        coordinate_sha256: 'c'.repeat(64)
      }
      if (typeof params.mode === 'string') {
        const type = params.mode as 'average' | 'channels' | 'bipolar'
        return {
          ...base,
          reference_plan: {
            op: 'reference',
            params: {
              type,
              channels: Array.isArray(params.referenceChannels) ? params.referenceChannels : [],
              pairs: Array.isArray(params.pairs) ? params.pairs : []
            }
          },
          reference_plan_sha256: 'p'.repeat(64)
        }
      }
      return base
    }
    case 'erp':
      return {
        n_times: 4,
        tmin_sec: 0,
        tmax_sec: 0.8,
        skipped_edges: 1,
        epochs_sha256: 'e'.repeat(64),
        labels: [
          {
            label: 'T1',
            trialCount: 2,
            channels: [
              {
                name: 'Fz',
                mean_amplitude_uv: 1.25,
                peak_amplitude_uv: 2.5,
                peak_latency_sec: 0.2,
                mean: [0, 1.2, -1.4, 0.2]
              }
            ]
          }
        ],
        research_note: 'ERP 研究預覽，非臨床診斷。'
      }
    case 'tfr':
      return {
        channel: 'Fz',
        power_db: [
          [0, 1, 2],
          [1, 2, 3]
        ],
        peak_frequency_hz: 10,
        peak_time_sec: 1,
        peak_power_db: 3,
        tfr_sha256: 't'.repeat(64),
        research_note: 'TFR 研究預覽。'
      }
    case 'topomap':
      return {
        band: 'alpha',
        grid_values: [
          [0, 1],
          [2, 3]
        ],
        fmin_hz: 8,
        fmax_hz: 12,
        peak_channel: 'Cz',
        missing_channels: [],
        coordinate_sha256: 'o'.repeat(64),
        research_note: '地形圖研究預覽。'
      }
    case 'ica':
      return {
        review: {
          components: [
            { component: 0, variance: 2.1, kurtosis: 0.5, max_eog_correlation: 0.1, reasons: [] },
            { component: 1, variance: 1.3, kurtosis: 4.2, max_eog_correlation: 0.8, reasons: ['eog_correlation', 'high_kurtosis'] }
          ],
          flagged_components: [1],
          review_sha256: 'r'.repeat(64)
        }
      }
    case 'ica_apply':
      return {
        channel_names: ['Fz', 'Cz'],
        before: [
          [0, 1, 2, 1],
          [0.1, 0.2, 0.1, 0]
        ],
        after: [
          [0, 0.5, 0.4, 0.1],
          [0, 0.1, 0.05, 0]
        ],
        excluded_components: [0],
        before_rms: 2,
        after_rms: 1,
        clean_sha256: 'cleanhash',
        research_note: 'ICA 清理研究預覽。'
      }
    case 'source_localization':
      return {
        peak: { x: 0.1, y: -0.2, z: 0.3, activation: 0.8 },
        available_channels: ['Fz', 'Cz', 'Pz'],
        leadfield_sha256: 'l'.repeat(64),
        sources: [{ x: 0.1, y: -0.2, z: 0.3, activation: 0.8 }],
        research_note: '研究性 minimum-norm，非臨床定位。'
      }
    case 'causal':
      return {
        filter: { family: 'iir', phase: 'causal', sos_sections: 2 },
        chunks: 4,
        reset_count: 1,
        max_chunk_parity_diff: 0.000001,
        causal_sha256: 'k'.repeat(64),
        channel_names: ['Fz', 'Cz'],
        before: [
          [0, 1, 2, 1],
          [0.1, 0.2, 0.1, 0]
        ],
        after: [
          [0, 0.5, 0.4, 0.1],
          [0, 0.1, 0.05, 0]
        ],
        research_note: 'causal IIR 研究預覽。'
      }
    case 'snirf':
      return {
        format: 'SNIRF',
        format_version: '1.0',
        source_channel_count: 3,
        channel_count: 6,
        samples: 512,
        sfreq: 256,
        size_bytes: 2048,
        base64: 'aGVsbG8=',
        sha256: 's'.repeat(64)
      }
    case 'fnirs':
      return {
        channel_count: 6,
        samples: 512,
        sfreq: 256,
        channels: [{ name: 'S1_D1 760', type: 'fnirs_cw_amplitude', mean: 1.2, std: 0.3 }],
        hb_summary: { available: true, hbo_channels: 2 }
      }
    default:
      return {}
  }
}

function setup(): { controller: MockMiaController; meta: EegMetadata } {
  resetAllStores()
  const controller = createMockMia()
  installMia(controller.api)
  installCanvasMock()
  const meta = originalMeta()
  vi.mocked(controller.api.eegAnalysis.getRuntimeStatus).mockResolvedValue({
    ok: true,
    data: sampleRuntime()
  })
  vi.mocked(controller.api.eegAnalysis.runFoundationTool).mockImplementation(
    async (request: AnalysisFoundationRequest) => {
      const operation: AnalysisFoundationOperation = request.operation
      const data: AnalysisFoundationToolResult = {
        tool_version: 'b1b2-workbench-tools-1',
        operation,
        research_only: true,
        disclaimer: '研究用途，非臨床診斷。',
        sfreq: 256,
        channel_count: 4,
        result: resultFor(request)
      }
      return { ok: true, data }
    }
  )
  useEegStore.setState({
    files: [meta],
    activeFileId: meta.fileId,
    visibleChannels: Object.fromEntries(meta.channels.map((channel) => [channel.name, true])),
    selectedChannel: meta.channels[0]?.name ?? null,
    t0: 0,
    windowSec: 4,
    amplitudeUv: 20,
    signal: null,
    signalLoading: false,
    signalError: null,
    psd: null,
    psdLoading: false,
    psdError: null,
    openError: null,
    opening: false
  })
  return { controller, meta }
}

async function renderWorkbench(): Promise<void> {
  render(<EegAnalysisWorkbench />)
  await waitFor(() => expect(useEegAnalysisStore.getState().runtime).not.toBeNull())
  await waitFor(() => expect(useEegAnalysisStore.getState().source?.sha256).toBe(SOURCE_SHA))
}

beforeEach(() => {
  installCanvasMock()
})

afterEach(() => {
  cleanup()
  resetAllStores()
  removeMia()
  uninstallCanvasMock()
})

describe('EEG Montage interactive editor and reference plan export', () => {
  it('loads electrode coordinates, selects pairs, adds validated reference step and exports Montage JSON', async () => {
    const { controller } = setup()
    await renderWorkbench()
    const montage = screen.getByRole('region', { name: 'Montage 互動編輯器' })
    fireEvent.click(within(montage).getByRole('button', { name: '載入 Montage 座標' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'montage',
        params: { montage: 'standard_1005' }
      })
    )
    await within(montage).findByRole('img', { name: 'Montage 互動電極畫布' })
    fireEvent.click(within(montage).getByRole('button', { name: '電極 Fz' }))
    expect(montage).toHaveTextContent('等待第二個電極（起點 Fz）')
    fireEvent.click(within(montage).getByRole('button', { name: '電極 Cz' }))
    expect(montage).toHaveTextContent('Bipolar pairs：Fz-Cz')

    fireEvent.click(within(montage).getByRole('button', { name: '驗證 Montage 並產生 Reference 計畫' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'montage',
        params: { montage: 'standard_1005', mode: 'bipolar', referenceChannels: [], pairs: [['Fz', 'Cz']] }
      })
    )
    const plan = await within(montage).findByLabelText('Montage Reference 計畫')
    expect(plan).toHaveTextContent('bipolar（Fz-Cz）')
    expect(plan).toHaveTextContent('pppppppp')
    fireEvent.click(within(plan).getByRole('button', { name: '加入 Recipe Reference 步驟' }))
    expect(
      useEegAnalysisStore
        .getState()
        .recipeDraft.steps.some(
          (step) =>
            step.op === 'reference' && step.referenceType === 'bipolar' && step.bipolarPairs === 'Fz-Cz'
        )
    ).toBe(true)

    fireEvent.click(within(plan).getByRole('button', { name: '匯出編輯後 Montage JSON' }))
    await waitFor(() => expect(controller.api.eegAnalysis.saveReport).toHaveBeenCalledTimes(1))
    const saved = vi.mocked(controller.api.eegAnalysis.saveReport).mock.calls[0]![0] as {
      suggestedName: string
      mimeType: string
      contentText: string
    }
    expect(saved.suggestedName).toBe('montage-plan.json')
    expect(saved.mimeType).toBe('application/json')
    const exported = JSON.parse(saved.contentText) as {
      research_only: boolean
      mode: string
      pairs: string[][]
      reference_plan: { type: string; pairs: string[][] }
    }
    expect(exported.research_only).toBe(true)
    expect(exported.mode).toBe('bipolar')
    expect(exported.pairs).toEqual([['Fz', 'Cz']])
    expect(exported.reference_plan.type).toBe('bipolar')
    expect(exported.reference_plan.pairs).toEqual([['Fz', 'Cz']])
    expect(await within(montage).findByText(/已匯出 Montage JSON/)).toBeInTheDocument()
  })
})

describe('EEG advanced analysis tools UI', () => {
  it('runs ERP, TFR and topomap tools and renders plots, tables and research notes', async () => {
    const { controller } = setup()
    await renderWorkbench()
    const erp = screen.getByRole('region', { name: 'ERP 分析' })
    fireEvent.change(within(erp).getByLabelText('ERP tmax'), { target: { value: '0.8' } })
    fireEvent.click(within(erp).getByRole('button', { name: '計算 ERP' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'erp',
        params: { tminSec: 0, tmaxSec: 0.8, maxEvents: 100, maxChannels: 8, maxPoints: 160 }
      })
    )
    const erpResult = await within(erp).findByLabelText('ERP 結果')
    expect(erpResult).toHaveTextContent('T1')
    expect(erpResult).toHaveTextContent('Fz')
    expect(erpResult).toHaveTextContent('1.250')
    expect(within(erp).getByRole('img', { name: 'ERP 平均波形圖' })).toBeInTheDocument()
    expect(within(erp).getByRole('table', { name: 'ERP 各 label 峰值' })).toHaveTextContent('T1')

    const tfrTopo = screen.getByRole('region', { name: '時頻與地形圖分析' })
    fireEvent.click(within(tfrTopo).getByRole('button', { name: '計算 TFR' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'tfr',
        params: {
          channel: 'Fz',
          tminSec: 0,
          tmaxSec: 20,
          fminHz: 1,
          fmaxHz: 40,
          windowSec: 0.5,
          maxPoints: 48,
          maxFreqs: 24
        }
      })
    )
    const tfrResult = await within(tfrTopo).findByLabelText('TFR 結果')
    expect(tfrResult).toHaveTextContent('10.00 Hz')
    expect(within(tfrTopo).getByRole('img', { name: 'TFR 時頻圖' })).toBeInTheDocument()

    fireEvent.click(within(tfrTopo).getByRole('button', { name: '計算地形圖' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'topomap',
        params: { band: 'alpha', gridResolution: 24, montage: 'standard_1005' }
      })
    )
    const topoResult = await within(tfrTopo).findByLabelText('Topography 結果')
    expect(topoResult).toHaveTextContent('Cz')
    expect(topoResult).toHaveTextContent('8.0–12.0 Hz')
    expect(within(tfrTopo).getByRole('img', { name: 'Topography 地形圖' })).toBeInTheDocument()
  })

  it('manages ICA components manually, previews source localization and causal preprocessing', async () => {
    const { controller } = setup()
    await renderWorkbench()
    const ica = screen.getByRole('region', { name: 'ICA 元件管理' })
    fireEvent.click(within(ica).getByRole('button', { name: '取得 ICA 元件' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'ica',
        params: { maxSeconds: 30, nComponents: 4, seed: 42 }
      })
    )
    const component0 = await within(ica).findByLabelText('排除 ICA 元件 0')
    const component1 = within(ica).getByLabelText('排除 ICA 元件 1')
    expect(component1).toBeChecked()
    expect(component0).not.toBeChecked()
    fireEvent.click(component1)
    fireEvent.click(component0)
    expect(component1).not.toBeChecked()
    expect(component0).toBeChecked()
    fireEvent.click(within(ica).getByRole('button', { name: '套用選取元件清理（預覽）' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'ica_apply',
        params: { maxSeconds: 30, nComponents: 4, seed: 42, exclude: [0], maxPoints: 120, maxChannels: 4 }
      })
    )
    const icaResult = await within(ica).findByLabelText('ICA 清理結果')
    expect(icaResult).toHaveTextContent('RMS 2.0000 → 1.0000')
    expect(icaResult).toHaveTextContent('cleanhash')
    expect(within(ica).getByRole('img', { name: 'ICA 清理前後波形圖' })).toBeInTheDocument()

    const source = screen.getByRole('region', { name: 'Source localization 研究預覽' })
    fireEvent.click(within(source).getByRole('button', { name: '執行 Source localization' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'source_localization',
        params: { band: 'alpha', lambdaReg: 0.1, gridResolution: 5, montage: 'standard_1005', maxSources: 24 }
      })
    )
    const sourceResult = await within(source).findByLabelText('Source localization 結果')
    expect(sourceResult).toHaveTextContent('activation 0.800')
    expect(sourceResult).toHaveTextContent('非臨床定位')

    const causal = screen.getByRole('region', { name: 'Causal EEG 前處理' })
    fireEvent.change(within(causal).getByLabelText('Causal notchHz'), { target: { value: '50' } })
    fireEvent.change(within(causal).getByLabelText('Causal resetAtSec'), { target: { value: '2.5' } })
    fireEvent.click(within(causal).getByRole('button', { name: '執行 Causal 前處理預覽' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'causal',
        params: {
          lowHz: 1,
          highHz: 40,
          notchHz: 50,
          order: 4,
          chunkSamples: 64,
          maxSeconds: 10,
          resetAtSec: 2.5
        }
      })
    )
    const causalResult = await within(causal).findByLabelText('Causal 前處理結果')
    expect(causalResult).toHaveTextContent('iir/causal')
    expect(causalResult).toHaveTextContent('chunks 4')
    expect(causalResult).toHaveTextContent('reset 1')
    expect(within(causal).getByRole('img', { name: 'Causal 前處理前後波形圖' })).toBeInTheDocument()
  })

  it('exports SNIRF and fNIRS summaries and builds a research JSON report', async () => {
    const { controller } = setup()
    await renderWorkbench()
    const section = screen.getByRole('region', { name: 'SNIRF 與 fNIRS' })
    fireEvent.click(within(section).getByRole('button', { name: '產生 SNIRF 研究容器' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'snirf',
        params: { maxSeconds: 5 }
      })
    )
    const snirf = await within(section).findByLabelText('SNIRF 匯出摘要')
    expect(snirf).toHaveTextContent('3 來源通道 → 6 NIRS 通道')
    expect(snirf).toHaveTextContent('ssssssss')

    fireEvent.click(within(section).getByRole('button', { name: '另存 SNIRF 檔案' }))
    await waitFor(() => expect(controller.api.eegAnalysis.saveReport).toHaveBeenCalledTimes(1))
    expect(controller.api.eegAnalysis.saveReport).toHaveBeenCalledWith({
      suggestedName: 'original-research.snirf',
      mimeType: 'application/x-hdf5',
      contentBase64: 'aGVsbG8='
    })
    expect(await within(section).findByText(/已匯出 SNIRF 研究容器/)).toBeInTheDocument()

    fireEvent.click(within(section).getByRole('button', { name: 'fNIRS 通道摘要' }))
    await waitFor(() =>
      expect(controller.api.eegAnalysis.runFoundationTool).toHaveBeenCalledWith({
        sourcePath: '/data/original.edf',
        operation: 'fnirs',
        params: { maxSeconds: 5 }
      })
    )
    const fnirs = await within(section).findByLabelText('fNIRS 摘要結果')
    expect(fnirs).toHaveTextContent('fNIRS 通道 6')
    expect(within(section).getByRole('table', { name: 'fNIRS 通道摘要' })).toHaveTextContent('S1_D1 760')
    expect(fnirs).toHaveTextContent('hbo_channels')

    const reportSection = screen.getByRole('region', { name: '研究報告與圖形匯出' })
    expect(reportSection).toHaveTextContent('snirf、fnirs')
    fireEvent.click(within(reportSection).getByRole('button', { name: '匯出 JSON 報告' }))
    await waitFor(() => expect(controller.api.eegAnalysis.saveReport).toHaveBeenCalledTimes(2))
    const saved = vi.mocked(controller.api.eegAnalysis.saveReport).mock.calls[1]![0] as {
      suggestedName: string
      mimeType: string
      contentText: string
    }
    expect(saved.suggestedName).toBe('original-eeg-report.json')
    expect(saved.mimeType).toBe('application/json')
    const report = JSON.parse(saved.contentText) as {
      report_version: string
      research_only: boolean
      source: { name: string; sha256: string }
      tool_results: { snirf: { base64: string; sha256: string }; fnirs: { channel_count: number } }
    }
    expect(report.report_version).toBe('eeg-workbench-report-1')
    expect(report.research_only).toBe(true)
    expect(report.source).toMatchObject({ name: 'original.edf', sha256: SOURCE_SHA })
    expect(report.tool_results.snirf.base64).toBe('<omitted-binary-payload>')
    expect(report.tool_results.snirf.sha256).toBe('s'.repeat(64))
    expect(report.tool_results.fnirs.channel_count).toBe(6)
    expect(await within(reportSection).findByText(/已匯出：\/tmp\/original-eeg-report.json/)).toBeInTheDocument()
  })
})

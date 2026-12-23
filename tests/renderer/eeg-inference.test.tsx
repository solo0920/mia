// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  EegStreamInferenceChunkResult,
  PyTorchTrainingJob
} from '../../src/shared/types'
import { EegInferencePanel } from '../../src/renderer/src/modules/EegInferencePanel'
import { useStreamStore } from '../../src/renderer/src/store/stream-store'
import {
  createMockMia,
  installMia,
  removeMia,
  sampleStreamChunk,
  sampleTrainingJob,
  sampleWorkbenchContext,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

const job: PyTorchTrainingJob = sampleTrainingJob()

function setup(contextOverrides: Parameters<typeof sampleWorkbenchContext>[0] = {}): MockMiaController {
  resetAllStores()
  const mia = createMockMia({
    pytorchWorkbenchContext: sampleWorkbenchContext({ jobs: [job], ...contextOverrides })
  })
  installMia(mia.api)
  return mia
}

function seededChunks() {
  return [
    sampleStreamChunk({
      session_id: 'sess-live',
      sequence: 0,
      sampling_rate: 256,
      samples: Array.from({ length: 4 }, (_, ch) =>
        Array.from({ length: 32 }, (_, i) => ch * 0.1 + i * 0.01)
      )
    })
  ]
}

function chunkResult(
  overrides: Partial<EegStreamInferenceChunkResult> = {}
): EegStreamInferenceChunkResult {
  return {
    ready: true,
    prediction: 1,
    predictedLabel: 'T2',
    probs: [0.2, 0.8],
    label: 1,
    labelSimulated: true,
    correct: true,
    windowCount: 12,
    labeledWindowCount: 11,
    totalSamples: 384,
    resetForGap: false,
    resetCount: 0,
    modelSha256: 'e'.repeat(64),
    labelSource: 'simulated',
    processingMode: 'offline_window_emulation',
    preprocessingWarning: '視窗模擬前處理僅供即時流程測試，非正式 zero-phase FIR 前處理。',
    classNames: ['T1', 'T2'],
    recentPredictions: [
      { index: 11, prediction: 1, predictedLabel: 'T2', label: 1, labelSimulated: true, correct: true, probs: [0.2, 0.8] }
    ],
    slidingBalancedAccuracy: 0.9167,
    slidingAccuracy: 0.9091,
    perClassRecall: { T1: 0.8333, T2: 1 },
    insufficientMetrics: false,
    ...overrides
  }
}

beforeEach(() => {
  resetAllStores()
})

afterEach(() => {
  cleanup()
  resetAllStores()
  removeMia()
})

describe('EegInferencePanel streaming inference dashboard', () => {
  it('lists completed jobs, creates a session, sends stream chunks and shows sliding-window metrics', async () => {
    const mia = setup()
    vi.mocked(mia.api.eegStream.inferenceChunk).mockResolvedValue({
      ok: true,
      data: chunkResult()
    })
    useStreamStore.setState({
      sessionId: 'sess-live',
      channels: ['Fz', 'Cz', 'Pz', 'Oz'],
      samplingRate: 256,
      chunks: seededChunks()
    })

    render(<EegInferencePanel active />)
    const panel = screen.getByRole('region', { name: '即時串流推論與滑動窗看板' })
    await waitFor(() =>
      expect(within(panel).getByLabelText('即時推論模型工作')).toHaveValue('PTJOB-0001')
    )
    expect(mia.api.pytorch.workbenchContext).toHaveBeenCalled()
    expect(within(panel).getByLabelText('即時推論模型工作')).toHaveTextContent('PTJOB-0001 · EEGNet v0.1.0')

    fireEvent.click(within(panel).getByRole('button', { name: '載入 ONNX 並建立推論工作階段' }))
    await waitFor(() =>
      expect(mia.api.eegStream.inferenceCreateFromJob).toHaveBeenCalledWith({
        jobId: 'PTJOB-0001',
        labelSource: 'simulated',
        historySize: 64
      })
    )
    await waitFor(() =>
      expect(mia.api.eegStream.inferenceChunk).toHaveBeenCalledWith(
        expect.objectContaining({
          inferenceSessionId: 'inf-0123456789abcdef',
          samples: expect.arrayContaining([expect.any(Array)]),
          timestamp: 0,
          samplingRate: 256
        })
      )
    )
    const chunkCall = vi.mocked(mia.api.eegStream.inferenceChunk).mock.calls[0]![0]
    expect(chunkCall).not.toHaveProperty('truth')

    const sessionInfo = await within(panel).findByLabelText('推論工作階段資訊')
    expect(sessionInfo).toHaveTextContent('視窗模擬 zero-phase FIR／resample')
    expect(sessionInfo).toHaveTextContent('視窗模擬前處理。')
    expect(sessionInfo).toHaveTextContent('目前使用模擬標註')
    expect(sessionInfo).toHaveTextContent('已送 chunks 1')

    const dashboard = await within(panel).findByLabelText('即時推論滑動窗看板')
    expect(dashboard).toHaveTextContent('0.9167')
    expect(dashboard).toHaveTextContent('11 個已標註視窗')
    expect(dashboard).toHaveTextContent('90.9% accuracy')
    expect(dashboard).toHaveTextContent('T2 80.0%')
    expect(within(dashboard).getByRole('table', { name: '即時推論歷史' })).toHaveTextContent('T2（模擬）')
    expect(panel).toHaveTextContent('研究用途、非臨床診斷')

    fireEvent.click(within(panel).getByRole('button', { name: '清除推論工作階段' }))
    await waitFor(() =>
      expect(mia.api.eegStream.inferenceDelete).toHaveBeenCalledWith('inf-0123456789abcdef')
    )
    await waitFor(() => expect(within(panel).queryByLabelText('即時推論滑動窗看板')).not.toBeInTheDocument())
  })

  it('applies manual truth labels only to the next ready window', async () => {
    const mia = setup()
    vi.mocked(mia.api.eegStream.inferenceChunk).mockResolvedValue({
      ok: true,
      data: chunkResult({
        label: null,
        labelSimulated: false,
        labelSource: 'manual',
        recentPredictions: [],
        slidingBalancedAccuracy: null,
        slidingAccuracy: null,
        perClassRecall: { T1: null, T2: null },
        insufficientMetrics: true
      })
    })
    useStreamStore.setState({
      sessionId: 'sess-live',
      channels: ['Fz', 'Cz', 'Pz', 'Oz'],
      samplingRate: 256,
      chunks: []
    })

    render(<EegInferencePanel active />)
    const panel = screen.getByRole('region', { name: '即時串流推論與滑動窗看板' })
    await waitFor(() =>
      expect(within(panel).getByLabelText('即時推論模型工作')).toHaveValue('PTJOB-0001')
    )
    fireEvent.change(within(panel).getByLabelText('即時推論標註來源'), { target: { value: 'manual' } })
    fireEvent.click(within(panel).getByRole('button', { name: '載入 ONNX 並建立推論工作階段' }))
    await waitFor(() =>
      expect(mia.api.eegStream.inferenceCreateFromJob).toHaveBeenCalledWith({
        jobId: 'PTJOB-0001',
        labelSource: 'manual',
        historySize: 64
      })
    )
    const labelButton = await within(panel).findByRole('button', { name: '下一個視窗標註 T2' })
    fireEvent.click(labelButton)
    expect(within(panel).getByText('等待視窗就緒：T2')).toBeInTheDocument()

    act(() => {
      useStreamStore.setState({ chunks: seededChunks() })
    })
    await waitFor(() => expect(mia.api.eegStream.inferenceChunk).toHaveBeenCalledTimes(1))
    expect(vi.mocked(mia.api.eegStream.inferenceChunk).mock.calls[0]![0]).toMatchObject({
      inferenceSessionId: 'inf-0123456789abcdef',
      truth: 1
    })
    await waitFor(() =>
      expect(within(panel).queryByText('等待視窗就緒：T2')).not.toBeInTheDocument()
    )

    // A later chunk no longer carries the consumed manual label.
    act(() => {
      useStreamStore.setState({
        chunks: [
          ...useStreamStore.getState().chunks,
          sampleStreamChunk({
            session_id: 'sess-live',
            sequence: 1,
            sampling_rate: 256,
            samples: Array.from({ length: 4 }, () => Array.from({ length: 32 }, () => 0.1))
          })
        ]
      })
    })
    await waitFor(() => expect(mia.api.eegStream.inferenceChunk).toHaveBeenCalledTimes(2))
    expect(vi.mocked(mia.api.eegStream.inferenceChunk).mock.calls[1]![0]).not.toHaveProperty('truth')
  })
})

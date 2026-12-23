// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { usePyTorchStore } from '../../src/renderer/src/store/pytorch-store'
import type {
  PyTorchArtifactRecord,
  PyTorchEvaluationReport,
  PyTorchTrainingJob
} from '../../src/shared/types'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  mockFns,
  removeMia,
  sampleComparisonReport,
  sampleEvaluationReport,
  samplePyTorchOverview,
  samplePyTorchSource,
  sampleTrainingJob,
  sampleWorkbenchContext,
  setWindowWidth,
  uninstallCanvasMock,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  installCanvasMock()
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
})

async function openPyTorch(mia: MockMiaController = createMockMia()) {
  installMia(mia.api)
  render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  const nav = screen.getByRole('navigation', { name: '模組導覽' })
  fireEvent.click(within(nav).getByRole('button', { name: 'PyTorch' }))
  await waitFor(() => expect(usePyTorchStore.getState().overview).not.toBeNull())
  await waitFor(() => expect(usePyTorchStore.getState().source).not.toBeNull())
  return { mia, main: screen.getByRole('main'), sidePane: screen.getByRole('complementary', { name: '右側資訊面板' }) }
}

async function openAcceptance(overrides: Parameters<typeof sampleWorkbenchContext>[0] = {}) {
  const job = sampleTrainingJob()
  const evaluation = sampleEvaluationReport({
    jobId: job.id,
    modelId: job.modelId,
    modelName: job.modelName,
    version: job.version
  })
  const mia = createMockMia({
    pytorchWorkbenchContext: sampleWorkbenchContext({
      jobs: [job],
      evaluations: [evaluation],
      comparison: sampleComparisonReport([evaluation]),
      workerRuntime: 'local',
      ...overrides
    })
  })
  const { main, sidePane } = await openPyTorch(mia)
  fireEvent.click(within(main).getByRole('tab', { name: '模型驗收' }))
  await waitFor(() => expect(usePyTorchStore.getState().mode).toBe('acceptance'))
  await waitFor(() => expect(within(main).getByRole('heading', { name: '模型驗收（實際 EEG 資料）' })).toBeInTheDocument())
  return { mia, main, sidePane, job, evaluation }
}

function evaluationWithCalibration(overrides: Partial<PyTorchEvaluationReport> = {}): PyTorchEvaluationReport {
  return sampleEvaluationReport({
    calibration: {
      binCount: 2,
      bins: [
        { bin: 0, lower: 0.1, upper: 0.3, count: 4, confidence: 0.2, accuracy: 0.25, gap: 0.05 },
        { bin: 1, lower: 0.7, upper: 0.9, count: 6, confidence: 0.8, accuracy: 0.67, gap: -0.13 }
      ],
      ece: 0.1234,
      brierScore: 0.2345,
      sampleCount: 10
    },
    confusionMatrixNormalized: {
      labels: ['T1', 'T2'],
      matrix: [
        [0.75, 0.25],
        [0.2, 0.8]
      ]
    },
    ...overrides
  })
}

describe('PyTorch advanced training and resume UI', () => {
  it('sends all advanced training options and records them on the training job', async () => {
    const mia = createMockMia({ pytorchWorkbenchContext: sampleWorkbenchContext() })
    const { main, sidePane } = await openPyTorch(mia)
    fireEvent.click(within(main).getByRole('tab', { name: '後端訓練' }))
    await waitFor(() => expect(within(main).getByRole('heading', { name: '交付後端執行訓練' })).toBeInTheDocument())

    const advanced = within(main).getByLabelText('進階訓練選項')
    fireEvent.change(within(advanced).getByLabelText('進階訓練 LR scheduler'), { target: { value: 'step' } })
    fireEvent.change(within(advanced).getByLabelText('進階訓練 scheduler step'), { target: { value: '2' } })
    fireEvent.change(within(advanced).getByLabelText('進階訓練 scheduler gamma'), { target: { value: '0.5' } })
    fireEvent.change(within(advanced).getByLabelText('進階訓練 early stopping patience'), { target: { value: '3' } })
    fireEvent.change(within(advanced).getByLabelText('進階訓練 early stopping min delta'), { target: { value: '0.01' } })
    fireEvent.change(within(advanced).getByLabelText('進階訓練 class weight'), { target: { value: 'balanced' } })
    fireEvent.change(within(advanced).getByLabelText('進階訓練 gradient accumulation steps'), { target: { value: '2' } })
    fireEvent.change(within(advanced).getByLabelText('進階訓練 gradient clip norm'), { target: { value: '1.5' } })
    fireEvent.click(within(advanced).getByLabelText('進階訓練 AMP'))
    fireEvent.click(within(advanced).getByLabelText('進階訓練 torch.compile'))

    fireEvent.click(within(main).getByRole('button', { name: '交付後端訓練' }))
    await waitFor(() => expect(mia.api.pytorch.submitTraining).toHaveBeenCalledTimes(1))
    expect(mia.api.pytorch.submitTraining).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          lrScheduler: 'step',
          lrSchedulerStepSize: 2,
          lrSchedulerGamma: 0.5,
          earlyStoppingPatience: 3,
          earlyStoppingMinDelta: 0.01,
          classWeight: 'balanced',
          gradientAccumulationSteps: 2,
          gradientClipNorm: 1.5,
          amp: true,
          torchCompile: true
        })
      })
    )
    const history = await within(sidePane).findByRole('region', { name: '後端訓練歷史' })
    await waitFor(() => expect(history).toHaveTextContent('PTJOB-0001'))
  })

  it('shows effective options in history and resumes a completed job from checkpoint', async () => {
    const job = sampleTrainingJob({
      effectiveTrainingOptions: {
        lrScheduler: 'step',
        earlyStoppingPatience: 3,
        classWeight: 'balanced',
        ampRequested: true,
        ampEffective: false,
        ampReason: 'requires_cuda',
        gradientAccumulationSteps: 2,
        gradientClipNorm: 1.5,
        torchCompileEffective: false,
        epochsCompleted: 2,
        resumedFromEpoch: 0
      }
    })
    const mia = createMockMia({
      pytorchWorkbenchContext: sampleWorkbenchContext({ jobs: [job] })
    })
    const { main, sidePane } = await openPyTorch(mia)
    fireEvent.click(within(main).getByRole('tab', { name: '後端訓練' }))
    const history = await within(sidePane).findByRole('region', { name: '後端訓練歷史' })
    const card = history.querySelector('[data-job-id="PTJOB-0001"]') as HTMLElement
    expect(card).not.toBeNull()
    expect(within(card).getByText(/scheduler step/)).toBeInTheDocument()
    expect(within(card).getByText(/AMP off/)).toBeInTheDocument()
    expect(within(card).getByText(/requires_cuda/)).toBeInTheDocument()

    fireEvent.click(within(card).getByRole('button', { name: '從 checkpoint 續訓' }))
    await waitFor(() => expect(mia.api.pytorch.resumeTraining).toHaveBeenCalledWith('PTJOB-0001'))
    await waitFor(() => expect(history).toHaveTextContent('自 PTJOB-0001 checkpoint 續訓'))
    expect(usePyTorchStore.getState().workbench?.jobs.some((item) => item.resumedFromJobId === 'PTJOB-0001')).toBe(true)
  })
})

describe('PyTorch code docs and local LLM guide UI', () => {
  it('shows official docs in tooltip and renders a local LLM guide with AI badge and disclaimer', async () => {
    const mia = createMockMia()
    const { main } = await openPyTorch(mia)
    await waitFor(() => expect(usePyTorchStore.getState().analysis).not.toBeNull())
    const codeRegion = within(main).getByRole('region', { name: '模型原始碼' })
    const lines = Array.from(codeRegion.querySelectorAll('.pytorch-code-line')) as HTMLElement[]
    const classifierLine = lines.find((line) => line.textContent?.includes('nn.Linear'))!
    fireEvent.mouseEnter(classifierLine)
    const tooltip = await screen.findByRole('tooltip')
    const docs = within(tooltip).getByLabelText('PyTorch 官方文件連結')
    expect(docs).toHaveTextContent('nn.Linear')
    expect(docs.querySelector('[data-doc-url]')?.getAttribute('data-doc-url')).toBe(
      'https://pytorch.org/docs/stable/generated/torch.nn.Linear.html'
    )

    const guideButton = within(main).getByRole('button', { name: '本機 LLM 導讀' })
    expect(guideButton).toBeEnabled()
    fireEvent.click(guideButton)
    await waitFor(() =>
      expect(mia.api.pytorch.explainBlock).toHaveBeenCalledWith(
        'eegnet',
        expect.any(String),
        'b'.repeat(64)
      )
    )
    const guide = await within(main).findByRole('region', { name: '本機 LLM 導讀結果' })
    expect(guide).toHaveTextContent('AI 生成（本機 LLM）')
    expect(guide).toHaveTextContent('本機 LLM 導讀：此區塊定義 EEGNet 模型類別。')
    expect(guide).toHaveTextContent('AI 生成導讀僅供教學參考。')
    expect(within(main).getByRole('button', { name: '清除 AI 導讀' })).toBeInTheDocument()
  })

  it('shows an LLM guide error readably and keeps rule tooltips usable', async () => {
    const mia = createMockMia()
    const fns = mockFns(mia.api) as {
      pytorchExplainBlock?: () => Promise<unknown>
    }
    fns.pytorchExplainBlock = async () => ({
      ok: false,
      error: { code: 'LOCAL_LLM_REQUEST_FAILED', message: '本機 LLM 端點無回應' }
    })
    const { main } = await openPyTorch(mia)
    await waitFor(() => expect(usePyTorchStore.getState().analysis).not.toBeNull())
    fireEvent.click(within(main).getByRole('button', { name: '本機 LLM 導讀' }))
    await waitFor(() => expect(within(main).getByRole('alert')).toHaveTextContent('本機 LLM 端點無回應'))
    // Rule-based tooltip remains available after the optional LLM failure.
    const lines = Array.from(within(main).getByRole('region', { name: '模型原始碼' }).querySelectorAll('.pytorch-code-line')) as HTMLElement[]
    const line = lines.find((item) => item.textContent?.includes('nn.Linear'))!
    fireEvent.mouseEnter(line)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('nn.Linear')
  })
})

describe('PyTorch sweep experiment, calibration visualization and runtime governance UI', () => {
  it('submits a single-hyperparameter sweep and renders paired statistics with Holm correction', async () => {
    const { mia, main } = await openAcceptance()
    const region = within(main).getByRole('region', { name: '研究實驗與消融' })
    fireEvent.change(within(region).getByLabelText('研究實驗類型'), { target: { value: 'sweep' } })
    fireEvent.change(within(region).getByLabelText('掃描超參數'), { target: { value: 'dropout' } })
    fireEvent.change(within(region).getByLabelText('掃描數值'), { target: { value: '0.1,0.2' } })
    fireEvent.click(within(region).getByRole('button', { name: '建立研究實驗' }))
    await waitFor(() =>
      expect(mia.api.pytorch.submitExperiment).toHaveBeenCalledWith({
        jobId: 'PTJOB-0001',
        kind: 'sweep',
        seeds: [42],
        sweepParameter: 'dropout',
        sweepValues: [0.1, 0.2]
      })
    )
    const card = await within(region).findByRole('article', { name: '研究實驗 PTEXP-0001' })
    expect(card).toHaveTextContent('單一超參數掃描（paired 顯著性）')
    expect(card).toHaveTextContent('單一超參數掃描：dropout')
    expect(card).toHaveTextContent('holm_bonferroni')
    const summary = within(card).getByLabelText('超參數掃描結果 PTEXP-0001')
    expect(within(summary).getByText('0.1（基準）')).toBeInTheDocument()
    expect(within(summary).getByText('0.2')).toBeInTheDocument()
    expect(summary).toHaveTextContent('paired t-test')
    expect(summary).toHaveTextContent('Holm')
  })

  it('rejects invalid sweep value input before submitting', async () => {
    const { mia, main } = await openAcceptance()
    const region = within(main).getByRole('region', { name: '研究實驗與消融' })
    fireEvent.change(within(region).getByLabelText('研究實驗類型'), { target: { value: 'sweep' } })
    fireEvent.change(within(region).getByLabelText('掃描數值'), { target: { value: '0.1,0.1' } })
    expect(within(region).getByRole('button', { name: '建立研究實驗' })).toBeDisabled()
    fireEvent.change(within(region).getByLabelText('掃描超參數'), { target: { value: 'epochs' } })
    fireEvent.change(within(region).getByLabelText('掃描數值'), { target: { value: '2,3.5' } })
    expect(within(region).getByRole('button', { name: '建立研究實驗' })).toBeDisabled()
    expect(mia.api.pytorch.submitExperiment).not.toHaveBeenCalled()
  })

  it('renders reliability calibration chart, normalized confusion matrix and runtime operations', async () => {
    const evaluation = evaluationWithCalibration()
    const job = sampleTrainingJob()
    const artifact: PyTorchArtifactRecord = {
      artifact_id: 'ART-eeeeeeeeeeee',
      artifact_type: 'model_artifact',
      format: 'onnx',
      sha256: 'f'.repeat(64),
      sizeBytes: 2048,
      jobId: job.id,
      modelId: 'eegnet',
      version: '0.1.0',
      registeredBy: 'reviewer',
      classification: { distribution: 'local_only', privacy_classification: 'restricted_governance' },
      created_at: '2026-12-23T04:00:00Z',
      record_sha256: '1'.repeat(64)
    }
    const { mia, main } = await openAcceptance({
      jobs: [job],
      evaluations: [evaluation],
      comparison: sampleComparisonReport([evaluation]),
      artifacts: [artifact],
      serviceDeployment: {
        role: 'training',
        availableRoles: ['all', 'training', 'evaluation'],
        roles: { training: true, evaluation: false },
        trainingTokenConfigured: true,
        evaluationTokenConfigured: true,
        globalTokenConfigured: true,
        artifactCount: 1,
        workerRuntime: 'local'
      }
    })

    const chart = within(main).getByTestId('pytorch-calibration-chart')
    expect(chart).toHaveAttribute('aria-label', '校準可靠度圖（ECE 0.1234）')
    expect(within(main).getByRole('table', { name: '列正規化混淆矩陣' })).toHaveTextContent('75.0%')
    expect(main).toHaveTextContent('ECE 0.1234 · Brier 0.2345')

    const runtime = within(main).getByRole('region', { name: '匯出、效能量測與部署治理' })
    expect(runtime).toHaveTextContent('training · training 啟用 · evaluation 停用')
    expect(runtime).toHaveTextContent('global token 已設定')
    expect(within(runtime).getByLabelText('Artifact Registry 清單')).toHaveTextContent('ART-eeeeeeeeeeee')
    expect(runtime).toHaveTextContent('restricted／local_only')

    // Export ONNX and TorchScript with parity and artifact registry result.
    fireEvent.click(within(runtime).getByRole('button', { name: '匯出 ONNX 並驗證一致性' }))
    await waitFor(() =>
      expect(mia.api.pytorch.exportModel).toHaveBeenCalledWith('PTJOB-0001', { format: 'onnx', atol: 1e-3 })
    )
    const exportResult = await within(runtime).findByLabelText('模型匯出結果')
    expect(exportResult).toHaveTextContent('一致 (passed)')
    expect(exportResult).toHaveTextContent('[1,1,4,384]')
    expect(exportResult).toHaveTextContent('ART-eeeeeeeeeeee')
    expect(exportResult).toHaveTextContent('restricted／local_only')

    fireEvent.click(within(runtime).getByRole('button', { name: '匯出 TorchScript 並驗證一致性' }))
    await waitFor(() =>
      expect(mia.api.pytorch.exportModel).toHaveBeenCalledWith('PTJOB-0001', { format: 'torchscript', atol: 1e-3 })
    )

    // Benchmark validates and renders CPU latency / memory peaks.
    fireEvent.change(within(runtime).getByLabelText('量測 iterations'), { target: { value: '0' } })
    fireEvent.click(within(runtime).getByRole('button', { name: '量測模型大小、latency 與記憶體峰值' }))
    expect(await within(runtime).findByRole('alert')).toHaveTextContent('量測 iterations 必須是 1–200 整數')
    fireEvent.change(within(runtime).getByLabelText('量測 iterations'), { target: { value: '3' } })
    fireEvent.change(within(runtime).getByLabelText('量測 warmup'), { target: { value: '1' } })
    fireEvent.click(within(runtime).getByRole('button', { name: '量測模型大小、latency 與記憶體峰值' }))
    await waitFor(() =>
      expect(mia.api.pytorch.benchmarkModel).toHaveBeenCalledWith('PTJOB-0001', { iterations: 3, warmup: 1 })
    )
    const benchmarkResult = await within(runtime).findByLabelText('效能量測結果')
    expect(benchmarkResult).toHaveTextContent('1,234')
    expect(benchmarkResult).toHaveTextContent('1.250 ms')
    expect(benchmarkResult).toHaveTextContent('cuda_unavailable')
    expect(benchmarkResult).toHaveTextContent('process RSS 117.74 MiB')

    // Cross-subject calibration UI (AdaBN / fine-tune) never mutates source model.
    fireEvent.change(within(runtime).getByLabelText('校準方法'), { target: { value: 'finetune' } })
    fireEvent.change(within(runtime).getByLabelText('校準 steps'), { target: { value: '2' } })
    fireEvent.change(within(runtime).getByLabelText('校準 learning rate'), { target: { value: '0.001' } })
    fireEvent.change(within(runtime).getByLabelText('校準 freeze prefixes'), { target: { value: 'block1, block2' } })
    fireEvent.change(within(runtime).getByLabelText('校準受試者'), { target: { value: 'S003, S004' } })
    fireEvent.click(within(runtime).getByRole('button', { name: '執行 AdaBN／fine-tune 校準' }))
    await waitFor(() =>
      expect(mia.api.pytorch.adaptModel).toHaveBeenCalledWith('PTJOB-0001', {
        method: 'finetune',
        steps: 2,
        learningRate: 0.001,
        momentum: 0.1,
        freezePrefixes: ['block1', 'block2'],
        calibrationSubjects: ['S003', 'S004']
      })
    )
    const adaptResult = await within(runtime).findByLabelText('跨受試者校準結果')
    expect(adaptResult).toHaveTextContent('ADAPT-0001')
    expect(adaptResult).toHaveTextContent('0.7500 → 0.8000')
    expect(adaptResult).toHaveTextContent('來源模型未修改')
    expect(adaptResult).toHaveTextContent('校準僅供研究')
  })
})

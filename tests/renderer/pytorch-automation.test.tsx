// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { usePyTorchStore } from '../../src/renderer/src/store/pytorch-store'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  mockFns,
  removeMia,
  sampleAutomationContext,
  sampleAutomationEvaluationReport,
  sampleComparisonReport,
  sampleEvaluationReport,
  sampleHpoStudy,
  sampleRetrainTriggerReport,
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

async function openAcceptance(
  mia: MockMiaController = createMockMia({
    pytorchWorkbenchContext: sampleWorkbenchContext({ jobs: [sampleTrainingJob()] })
  })
) {
  installMia(mia.api)
  render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  const nav = screen.getByRole('navigation', { name: '模組導覽' })
  fireEvent.click(within(nav).getByRole('button', { name: 'PyTorch' }))
  await waitFor(() => expect(usePyTorchStore.getState().overview).not.toBeNull())
  await waitFor(() => expect(usePyTorchStore.getState().source).not.toBeNull())
  const main = screen.getByRole('main')
  fireEvent.click(within(main).getByRole('tab', { name: '模型驗收' }))
  await waitFor(() => expect(usePyTorchStore.getState().mode).toBe('acceptance'))
  await waitFor(() =>
    expect(within(main).getByRole('heading', { name: '模型驗收（實際 EEG 資料）' })).toBeInTheDocument()
  )
  return { mia, main, panel: await within(main).findByRole('region', { name: '自動化訓練與評測' }) }
}

describe('PyTorch automation governance panel', () => {
  it('records provenance, checks quality, runs HPO/evaluation, promotes and reloads', async () => {
    const job = sampleTrainingJob()
    const mia = createMockMia({
      pytorchWorkbenchContext: sampleWorkbenchContext({
        jobs: [job],
        automation: sampleAutomationContext()
      })
    })
    const { panel } = await openAcceptance(mia)

    expect(mia.api.pytorch.automationContext).toHaveBeenCalled()
    expect(panel).toHaveTextContent('研究用途')
    expect(panel).toHaveTextContent('formalA1Gate not_executed')
    expect(panel).toHaveTextContent('externalValidation blocked')
    expect(within(panel).getByText(/尚無 provenance 快照/)).toBeInTheDocument()

    fireEvent.click(within(panel).getByRole('button', { name: '記錄 provenance／鎖定 holdout' }))
    await waitFor(() =>
      expect(mia.api.pytorch.recordAutomationProvenance).toHaveBeenCalledWith({
        datasetId: 'eegmmidb',
        version: '1.0.0',
        holdoutSubjects: ['S004']
      })
    )
    await waitFor(() => expect(within(panel).getByLabelText('Provenance 快照清單')).toBeInTheDocument())
    expect(within(panel).getByLabelText('Golden Holdout 清單')).toHaveTextContent('S004')
    expect(within(panel).getByLabelText('Provenance 記錄結果')).toHaveTextContent('eegmmidb@1.0.0')

    fireEvent.click(within(panel).getByRole('button', { name: '驗證逐檔 SHA-256 provenance' }))
    await waitFor(() =>
      expect(mia.api.pytorch.verifyAutomationProvenance).toHaveBeenCalledWith({
        datasetId: 'eegmmidb',
        version: '1.0.0'
      })
    )
    await waitFor(() => expect(within(panel).getByLabelText('Provenance 驗證結果')).toHaveTextContent('驗證結果：通過'))

    fireEvent.click(within(panel).getByRole('button', { name: '檢查 channel 品質與 IQR 髒 epochs' }))
    await waitFor(() =>
      expect(mia.api.pytorch.checkAutomationQuality).toHaveBeenCalledWith({
        jobId: 'PTJOB-0001',
        iqrK: 3
      })
    )
    const quality = await within(panel).findByLabelText('資料品質摘要')
    expect(quality).toHaveTextContent('eegmmidb@1.0.0')
    expect(quality).toHaveTextContent('IQR 剔除 0')

    fireEvent.click(within(panel).getByRole('button', { name: '執行多階段 HPO' }))
    await waitFor(() =>
      expect(mia.api.pytorch.runAutomationHpo).toHaveBeenCalledWith({
        jobId: 'PTJOB-0001',
        parameterSpace: { dropout: [0.1, 0.25] },
        maxTrials: 2,
        stages: 2,
        epochsPerStage: [1, 1]
      })
    )
    const hpoResult = await within(panel).findByLabelText('HPO Study 結果')
    expect(hpoResult).toHaveTextContent('PTHPO-0001')
    expect(hpoResult).toHaveTextContent('best trial #1')
    const trialTable = within(panel).getByRole('table', { name: 'HPO 試驗清單' })
    expect(trialTable).toHaveTextContent('pruned')
    expect(trialTable).toHaveTextContent('0.72')

    fireEvent.click(within(panel).getByRole('button', { name: '執行 golden holdout 自動化評測與閘門' }))
    await waitFor(() =>
      expect(mia.api.pytorch.evaluateAutomation).toHaveBeenCalledWith({
        jobId: 'PTJOB-0001',
        operator: 'ui-reviewer'
      })
    )
    const evaluation = await within(panel).findByLabelText('自動化評測結果')
    expect(evaluation).toHaveTextContent('PTEVAL-0001')
    expect(evaluation).toHaveTextContent('balancedAccuracy 0.7500')
    expect(evaluation).toHaveTextContent('logLoss 0.4200')
    expect(evaluation).toHaveTextContent('P10 0.7000')
    expect(evaluation).toHaveTextContent('最差 S004')
    expect(within(panel).getByLabelText('自動化閘門檢查')).toHaveTextContent('provenance_binding')
    expect(within(panel).getByLabelText('自動化閘門檢查')).toHaveTextContent('passed')
    const ladder = within(panel).getByRole('table', { name: 'Baseline Ladder 清單' })
    expect(ladder).toHaveTextContent('dummy')
    expect(ladder).toHaveTextContent('csp_lda')
    expect(ladder).toHaveTextContent('champion')
    expect(within(panel).getByText(/channel masking true/)).toBeInTheDocument()

    fireEvent.click(within(panel).getByRole('button', { name: '晉升 Champion（Champion vs Challenger）' }))
    await waitFor(() =>
      expect(mia.api.pytorch.promoteAutomation).toHaveBeenCalledWith({
        evaluationId: 'PTEVAL-0001',
        minImprovement: 0,
        autoReload: true,
        operator: 'ui-reviewer'
      })
    )
    const champion = await within(panel).findByLabelText('Champion 與 Challenger 狀態')
    expect(champion).toHaveTextContent('EEGNet v0.1.0')
    expect(champion).toHaveTextContent('PTPROM-0001')
    expect(champion).toHaveTextContent('pendingReload false')

    fireEvent.click(within(panel).getByRole('button', { name: '安全 reload 目前 Champion' }))
    await waitFor(() =>
      expect(mia.api.pytorch.reloadAutomation).toHaveBeenCalledWith({ operator: 'ui-reviewer' })
    )
    await waitFor(() => {
      const state = within(panel).getByLabelText('Champion 與 Challenger 狀態')
      expect(state).toHaveTextContent('最近安全 reload／rollback')
      expect(state).toHaveTextContent('reload · completed')
    })
  })

  it('renders existing automation state and exposes rollback/reload/trigger controls', async () => {
    const job = sampleTrainingJob()
    const evaluation = sampleAutomationEvaluationReport({
      id: 'PTEVAL-0002',
      jobId: 'PTJOB-0002',
      modelId: 'eegnet',
      modelName: 'EEGNet',
      version: '0.2.0'
    })
    const champion = {
      jobId: 'PTJOB-0002',
      evaluationId: 'PTEVAL-0002',
      modelId: 'eegnet',
      modelName: 'EEGNet',
      version: '0.2.0',
      balancedAccuracy: 0.75,
      promotedAt: '2026-12-23T00:02:00Z'
    }
    const previous = {
      jobId: 'PTJOB-0000',
      evaluationId: 'PTEVAL-0000',
      modelId: 'eegnet',
      modelName: 'EEGNet',
      version: '0.1.0',
      balancedAccuracy: 0.6,
      promotedAt: '2026-12-22T00:02:00Z'
    }
    const automation = sampleAutomationContext({
      provenance: [
        {
          datasetId: 'eegmmidb',
          version: '1.0.0',
          manifestSha256: 'a'.repeat(64),
          fileCount: 60,
          subjectCount: 10,
          subjects: ['S001', 'S009', 'S010'],
          createdAt: '2026-12-23T00:00:00Z'
        }
      ],
      holdouts: [
        {
          datasetId: 'eegmmidb',
          version: '1.0.0',
          subjectIds: ['S009', 'S010'],
          lockSha256: 'b'.repeat(64),
          provenanceSha256: 'a'.repeat(64)
        }
      ],
      quality: {
        datasetId: 'eegmmidb',
        version: '1.0.0',
        epochCount: 48,
        iqrRemovedCount: 2,
        flatlineChannels: ['Fp2'],
        reportSha256: 'c'.repeat(64)
      },
      hpoStudies: [sampleHpoStudy()],
      evaluations: [evaluation],
      gateEvaluations: [evaluation],
      champion,
      challenger: { jobId: 'PTJOB-0003', version: '0.3.0', balancedAccuracy: 0.8 },
      deployment: {
        champion,
        active: champion,
        previous,
        pendingReload: true,
        reloadHistory: [],
        updatedAt: '2026-12-23T00:02:00Z'
      },
      promotions: [
        {
          promotionId: 'PTPROM-0002',
          evaluationId: 'PTEVAL-0002',
          version: '0.2.0',
          reloadStatus: 'pending'
        }
      ],
      ledger: { valid: true, eventCount: 12, headHash: 'e'.repeat(64) },
      triggers: sampleRetrainTriggerReport({
        triggered: true,
        triggers: ['data_drift'],
        triggerJobId: 'PTJOB-0009',
        recommendation: '偵測到 data_drift；建議重新訓練。',
        newData: { triggered: false, addedCount: 0, changedCount: 1 },
        dataDrift: { executed: true, triggered: true }
      })
    })
    const mia = createMockMia({
      pytorchWorkbenchContext: sampleWorkbenchContext({
        jobs: [job],
        evaluations: [sampleEvaluationReport({ id: 'PTEVAL-0001' })],
        comparison: sampleComparisonReport([sampleEvaluationReport({ id: 'PTEVAL-0001' })]),
        automation
      })
    })
    const { panel } = await openAcceptance(mia)

    expect(within(panel).getByLabelText('Provenance 快照清單')).toHaveTextContent('eegmmidb@1.0.0')
    expect(within(panel).getByLabelText('Provenance 快照清單')).toHaveTextContent('60 檔案／10 受試者')
    expect(within(panel).getByLabelText('Golden Holdout 清單')).toHaveTextContent('S009、S010')
    const quality = within(panel).getByLabelText('資料品質摘要')
    expect(quality).toHaveTextContent('48 epochs')
    expect(quality).toHaveTextContent('IQR 剔除 2')
    expect(quality).toHaveTextContent('Fp2')
    expect(within(panel).getByLabelText('自動化評測結果')).toHaveTextContent('PTEVAL-0002')
    expect(within(panel).getByLabelText('自動化評測結果')).toHaveTextContent('0.7500')
    expect(within(panel).getByLabelText('Baseline Ladder')).toHaveTextContent('Dummy → 傳統 baseline → Champion → Challenger')

    const championState = within(panel).getByLabelText('Champion 與 Challenger 狀態')
    expect(championState).toHaveTextContent('EEGNet v0.2.0')
    expect(championState).toHaveTextContent('v0.3.0')
    expect(championState).toHaveTextContent('pendingReload true')
    expect(championState).toHaveTextContent('上一個 v0.1.0')
    expect(within(panel).getByText(/Ledger：有效（12 events/)).toBeInTheDocument()

    const trigger = within(panel).getByLabelText('重訓觸發報告')
    expect(trigger).toHaveTextContent('是（data_drift）')
    expect(trigger).toHaveTextContent('PTJOB-0009')

    fireEvent.click(within(panel).getByRole('button', { name: '安全 reload 目前 Champion' }))
    await waitFor(() =>
      expect(mia.api.pytorch.reloadAutomation).toHaveBeenCalledWith({ operator: 'ui-reviewer' })
    )
    fireEvent.click(within(panel).getByRole('button', { name: 'Rollback 至上一個 Champion' }))
    await waitFor(() =>
      expect(mia.api.pytorch.rollbackAutomation).toHaveBeenCalledWith({ operator: 'ui-reviewer' })
    )

    fireEvent.click(within(panel).getByLabelText('觸發時自動提交重訓'))
    fireEvent.click(within(panel).getByRole('button', { name: '檢查新資料／漂移並觸發重訓' }))
    await waitFor(() =>
      expect(mia.api.pytorch.checkAutomationTriggers).toHaveBeenCalledWith({
        jobId: 'PTJOB-0001',
        autoSubmit: true
      })
    )
  })

  it('disables job-dependent controls without a completed job and shows action errors', async () => {
    const mia = createMockMia({
      pytorchWorkbenchContext: sampleWorkbenchContext({
        jobs: [],
        automation: sampleAutomationContext()
      })
    })
    const fns = mockFns(mia.api) as {
      pytorchAutomationRecordProvenance?: () => Promise<unknown>
    }
    fns.pytorchAutomationRecordProvenance = async () => ({
      ok: false,
      error: { code: 'PROVENANCE_FILE_MISSING', message: '資料檔案不存在：S004R04.edf' }
    })
    const { panel } = await openAcceptance(mia)
    expect(within(panel).getByRole('button', { name: '執行多階段 HPO' })).toBeDisabled()
    expect(within(panel).getByRole('button', { name: '執行 golden holdout 自動化評測與閘門' })).toBeDisabled()
    expect(within(panel).getByRole('button', { name: '檢查新資料／漂移並觸發重訓' })).toBeDisabled()
    expect(within(panel).getByRole('button', { name: '安全 reload 目前 Champion' })).toBeDisabled()
    expect(within(panel).getByRole('button', { name: 'Rollback 至上一個 Champion' })).toBeDisabled()

    fireEvent.click(within(panel).getByRole('button', { name: '記錄 provenance／鎖定 holdout' }))
    expect(await within(panel).findByRole('alert')).toHaveTextContent('資料檔案不存在：S004R04.edf')
  })
})

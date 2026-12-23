// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { usePyTorchStore } from '../../src/renderer/src/store/pytorch-store'
import type { PyTorchGateReport } from '../../src/shared/types'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  removeMia,
  sampleComparisonReport,
  sampleEvaluationReport,
  sampleLifecycleVersion,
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

const DIGEST = `sha256:${'a'.repeat(64)}`

function passedGateReport(overrides: Partial<PyTorchGateReport> = {}): PyTorchGateReport {
  return {
    report_id: 'A1REPORT-0001',
    report_sha256: 'a'.repeat(64),
    report_version: 'a1-report-1',
    generated_at: '2026-12-23T00:00:00Z',
    report_scope: 'formal',
    disclaimer: '研究用途，非臨床診斷',
    overall: { status: 'passed', reason: null },
    threshold_status: 'confirmed',
    threshold_policy_version: 'a1-threshold-policy-1',
    threshold_policy_sha256: 'b'.repeat(64),
    contract_sha256: 'c'.repeat(64),
    stats_sha256: 'd'.repeat(64),
    seeds: [42, 43, 44, 45, 46],
    checks: [
      {
        check_id: 'contract_binding',
        status: 'passed',
        reason: null,
        threshold_status: 'confirmed'
      }
    ],
    ...overrides
  }
}

function baseWorkbench(overrides: Parameters<typeof sampleWorkbenchContext>[0] = {}) {
  const job = sampleTrainingJob()
  const evaluation = sampleEvaluationReport({
    jobId: job.id,
    modelId: job.modelId,
    modelName: job.modelName,
    version: job.version,
    status: 'completed'
  })
  return sampleWorkbenchContext({
    jobs: [job],
    evaluations: [evaluation],
    comparison: sampleComparisonReport([evaluation]),
    workerRuntime: 'docker',
    workerImageDigest: DIGEST,
    gateReports: [passedGateReport()],
    ...overrides
  })
}

async function openAcceptance(mia: MockMiaController) {
  installMia(mia.api)
  render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  const nav = screen.getByRole('navigation', { name: '模組導覽' })
  fireEvent.click(within(nav).getByRole('button', { name: 'PyTorch' }))
  await waitFor(() => expect(usePyTorchStore.getState().overview).not.toBeNull())
  const main = screen.getByRole('main')
  fireEvent.click(within(main).getByRole('tab', { name: '模型驗收' }))
  await waitFor(() => expect(usePyTorchStore.getState().mode).toBe('acceptance'))
  return main
}

describe('PyTorch experiments and model lifecycle UI', () => {
  it('shows worker runtime/digest and creates multi-seed, k-fold and ablation experiments', async () => {
    const mia = createMockMia({ pytorchWorkbenchContext: baseWorkbench() })
    const main = await openAcceptance(mia)
    const runtime = within(main).getByLabelText('後端 worker runtime')
    expect(runtime).toHaveTextContent('Docker 固定 digest')
    expect(runtime).toHaveTextContent('sha256:aaaaa')
    expect(runtime).toHaveAttribute('title', expect.stringContaining(DIGEST))

    const region = within(main).getByRole('region', { name: '研究實驗與消融' })
    expect(region).toHaveTextContent('研究診斷用途，非臨床診斷')
    expect(region).toHaveTextContent('PTJOB-0001')
    expect(region).toHaveTextContent('尚無研究實驗')

    fireEvent.change(within(region).getByLabelText('研究實驗類型'), {
      target: { value: 'k_fold' }
    })
    fireEvent.change(within(region).getByLabelText('實驗 seeds'), {
      target: { value: '42,43' }
    })
    fireEvent.change(within(region).getByLabelText('k-fold 折數'), {
      target: { value: '2' }
    })
    fireEvent.click(within(region).getByRole('button', { name: '建立研究實驗' }))
    await waitFor(() =>
      expect(mia.api.pytorch.submitExperiment).toHaveBeenCalledWith({
        jobId: 'PTJOB-0001',
        kind: 'k_fold',
        seeds: [42, 43],
        folds: 2
      })
    )
    const kfoldCard = await within(region).findByRole('article', { name: '研究實驗 PTEXP-0001' })
    expect(kfoldCard).toHaveTextContent('受試者 k-fold')
    expect(kfoldCard).toHaveTextContent('0.7800')
    expect(kfoldCard).toHaveTextContent('95% CI 0.7200–0.8400')
    expect(kfoldCard).toHaveTextContent('研究用途，非臨床診斷')

    fireEvent.change(within(region).getByLabelText('研究實驗類型'), {
      target: { value: 'ablation' }
    })
    fireEvent.change(within(region).getByLabelText('實驗 seeds'), {
      target: { value: '42' }
    })
    fireEvent.change(within(region).getByLabelText('消融通道'), {
      target: { value: 'EEG1,EEG2' }
    })
    fireEvent.click(within(region).getByRole('button', { name: '建立研究實驗' }))
    await waitFor(() =>
      expect(mia.api.pytorch.submitExperiment).toHaveBeenCalledWith({
        jobId: 'PTJOB-0001',
        kind: 'ablation',
        seeds: [42],
        ablationChannels: ['EEG1', 'EEG2']
      })
    )
    const ablationCard = await within(region).findByRole('article', { name: '研究實驗 PTEXP-0002' })
    expect(ablationCard).toHaveTextContent('通道消融')
    expect(ablationCard).toHaveTextContent('Channel ablation 平均差異')
    expect(ablationCard).toHaveTextContent('0.0800')
    expect(ablationCard).toHaveTextContent('不代表因果或臨床效果')
  })

  it('validates experiment seeds before submitting', async () => {
    const mia = createMockMia({ pytorchWorkbenchContext: baseWorkbench() })
    const main = await openAcceptance(mia)
    const region = within(main).getByRole('region', { name: '研究實驗與消融' })
    fireEvent.change(within(region).getByLabelText('實驗 seeds'), {
      target: { value: '42,42' }
    })
    expect(within(region).getByRole('button', { name: '建立研究實驗' })).toBeDisabled()
    expect(mia.api.pytorch.submitExperiment).not.toHaveBeenCalled()
  })

  it('creates candidate and transitions candidate → reviewed → promoted → retired manually', async () => {
    const mia = createMockMia({
      pytorchWorkbenchContext: baseWorkbench(),
      modelLifecycleVersions: []
    })
    const main = await openAcceptance(mia)
    await waitFor(() => expect(mia.api.pytorch.modelLifecycleVersions).toHaveBeenCalled())
    const region = within(main).getByRole('region', { name: '模型版本生命週期' })
    expect(region).toHaveTextContent('candidate → reviewed → promoted → retired')
    expect(region).toHaveTextContent('狀態轉換需人工填寫操作者與理由')
    const createButton = within(region).getByRole('button', { name: '建立候選模型版本' })
    expect(createButton).toBeDisabled()

    fireEvent.change(within(region).getByLabelText('建立模型版本操作者'), {
      target: { value: 'reviewer' }
    })
    fireEvent.change(within(region).getByLabelText('引用 A1 Gate 報告'), {
      target: { value: 'A1REPORT-0001' }
    })
    expect(createButton).toBeEnabled()
    fireEvent.click(createButton)
    await waitFor(() =>
      expect(mia.api.pytorch.createModelLifecycleVersion).toHaveBeenCalledWith({
        jobId: 'PTJOB-0001',
        evaluationId: 'PTEVAL-0001',
        intendedUse: '研究用途模型驗證；非臨床診斷',
        actor: 'reviewer',
        gateReportId: 'A1REPORT-0001'
      })
    )
    const card = await within(region).findByRole('article', { name: '模型版本 PTMVER-0001' })
    expect(card).toHaveAttribute('data-lifecycle-status', 'candidate')
    expect(card).toHaveTextContent('候選（candidate）')
    expect(card).toHaveTextContent('A1 Gate 狀態')
    expect(card).toHaveTextContent('passed')
    expect(card).toHaveTextContent('研究用途，非臨床診斷')
    expect(card).toHaveTextContent('歷史報告不可由 UI 修改')

    const reviewButton = within(card).getByRole('button', { name: '標記已人工審閱（reviewed）' })
    expect(reviewButton).toBeDisabled()
    fireEvent.change(within(card).getByLabelText('PTMVER-0001 轉換操作者'), {
      target: { value: 'reviewer' }
    })
    fireEvent.change(within(card).getByLabelText('PTMVER-0001 轉換理由'), {
      target: { value: '人工審閱完成' }
    })
    fireEvent.click(reviewButton)
    await waitFor(() =>
      expect(mia.api.pytorch.transitionModelLifecycleVersion).toHaveBeenCalledWith('PTMVER-0001', {
        toStatus: 'reviewed',
        actor: 'reviewer',
        reason: '人工審閱完成'
      })
    )
    await waitFor(() => expect(card).toHaveAttribute('data-lifecycle-status', 'reviewed'))
    const promoteButton = within(card).getByRole('button', { name: '核准上線（promoted）' })
    expect(promoteButton).toBeDisabled()
    fireEvent.change(within(card).getByLabelText('PTMVER-0001 轉換理由'), {
      target: { value: '核准上線' }
    })
    expect(promoteButton).toBeEnabled()
    fireEvent.click(promoteButton)
    await waitFor(() =>
      expect(mia.api.pytorch.transitionModelLifecycleVersion).toHaveBeenLastCalledWith('PTMVER-0001', {
        toStatus: 'promoted',
        actor: 'reviewer',
        reason: '核准上線'
      })
    )
    await waitFor(() => expect(card).toHaveAttribute('data-lifecycle-status', 'promoted'))
    const retireButton = within(card).getByRole('button', { name: '淘汰版本（retired）' })
    fireEvent.change(within(card).getByLabelText('PTMVER-0001 轉換理由'), {
      target: { value: '新版取代' }
    })
    expect(retireButton).toBeEnabled()
    fireEvent.click(retireButton)
    await waitFor(() => expect(card).toHaveAttribute('data-lifecycle-status', 'retired'))
    expect(card).toHaveTextContent('已 retired；不可再轉換狀態')
    expect(card).toHaveTextContent('rev 4')
  })

  it('blocks promoted when the lifecycle version has no passed A1 gate', async () => {
    const mia = createMockMia({
      pytorchWorkbenchContext: baseWorkbench(),
      modelLifecycleVersions: [
        sampleLifecycleVersion({
          status: 'reviewed',
          revision: 2,
          gate_status: 'not_executed'
        })
      ]
    })
    const main = await openAcceptance(mia)
    const region = within(main).getByRole('region', { name: '模型版本生命週期' })
    const card = await within(region).findByRole('article', { name: '模型版本 PTMVER-0001' })
    expect(card).toHaveTextContent('需要 A1 Gate 報告 status=passed 才能 promoted')
    fireEvent.change(within(card).getByLabelText('PTMVER-0001 轉換操作者'), {
      target: { value: 'approver' }
    })
    fireEvent.change(within(card).getByLabelText('PTMVER-0001 轉換理由'), {
      target: { value: '嘗試上線' }
    })
    expect(within(card).getByRole('button', { name: '核准上線（promoted）' })).toBeDisabled()
  })

  it('shows the local worker runtime in backend training mode', async () => {
    const mia = createMockMia({
      pytorchWorkbenchContext: sampleWorkbenchContext({ workerRuntime: 'local', workerImageDigest: null })
    })
    installMia(mia.api)
    render(<App />)
    await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    fireEvent.click(within(nav).getByRole('button', { name: 'PyTorch' }))
    await waitFor(() => expect(usePyTorchStore.getState().overview).not.toBeNull())
    const main = screen.getByRole('main')
    fireEvent.click(within(main).getByRole('tab', { name: '後端訓練' }))
    await waitFor(() => expect(usePyTorchStore.getState().mode).toBe('training'))
    const runtime = await within(main).findByLabelText('後端 worker runtime')
    expect(runtime).toHaveTextContent('本機受限子程序')
  })
})

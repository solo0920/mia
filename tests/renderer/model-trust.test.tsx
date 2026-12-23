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
  sampleTrainingJob,
  sampleWorkbenchContext,
  setWindowWidth,
  uninstallCanvasMock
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

function sampleGateReport(overrides: Partial<PyTorchGateReport> = {}): PyTorchGateReport {
  const base: PyTorchGateReport = {
    report_id: 'A1REPORT-0001',
    report_sha256: 'a'.repeat(64),
    report_version: 'a1-report-1',
    generated_at: '2026-12-22T00:00:00Z',
    report_scope: 'formal',
    disclaimer: '研究用途，非臨床診斷',
    overall: { status: 'failed', reason: 'ablation_drop' },
    threshold_status: 'provisional',
    threshold_policy_version: 'a1-threshold-policy-1',
    threshold_policy_sha256: 'b'.repeat(64),
    contract_sha256: 'c'.repeat(64),
    stats_sha256: 'd'.repeat(64),
    seeds: [42, 43, 44, 45, 46],
    final_holdout: {
      holdout_name: '同資料集 subject-independent final holdout',
      selected_subjects: ['S011', 'S012', 'S013', 'S014', 'S015', 'S016', 'S017', 'S018', 'S019', 'S020'],
      split_hash: 'e'.repeat(64)
    },
    checks: [
      {
        check_id: 'contract_binding',
        status: 'passed',
        reason: null,
        metric: 'contract_binding',
        metrics: { contract_sha256: 'c'.repeat(64) },
        threshold_status: 'confirmed'
      },
      {
        check_id: 'channel_ablation',
        status: 'failed',
        reason: 'ablation_drop',
        metric: 'ablation_delta_mean',
        metrics: { subject_mean: 0.2 },
        ci: { point: 0.2, low: 0.16, high: 0.26 },
        threshold_status: 'confirmed'
      },
      {
        check_id: 'frequency_stress',
        status: 'inconclusive',
        reason: 'ci_uncertain',
        metric: 'stress_probability',
        metrics: { probability: 0.65 },
        ci: { point: 0.65, low: 0.58, high: 0.7 },
        threshold_status: 'confirmed'
      },
      {
        check_id: 'final_holdout',
        status: 'not_executed',
        reason: 'insufficient_final_holdout',
        metric: 'final_holdout',
        threshold_status: 'confirmed'
      }
    ]
  }
  return { ...base, ...overrides }
}

async function openAcceptance(mia = createMockMia()) {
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

describe('A1 Model Trust Gate UI', () => {
  it('shows four distinct statuses, pilot/formal scope, threshold status and non-clinical disclaimer', async () => {
    const report = sampleGateReport()
    const pilotReport = sampleGateReport({
      report_id: 'A1REPORT-0002',
      report_scope: 'pilot',
      overall: { status: 'not_executed', reason: 'pilot_only' },
      threshold_status: 'confirmed',
      checks: [
        { check_id: 'contract_binding', status: 'passed', reason: null, threshold_status: 'confirmed' },
        { check_id: 'final_holdout', status: 'not_executed', reason: 'pilot_only', threshold_status: 'confirmed' }
      ]
    })
    const mia = createMockMia({
      pytorchWorkbenchContext: sampleWorkbenchContext({
        jobs: [],
        evaluations: [],
        comparison: sampleComparisonReport([]),
        gateReports: [report, pilotReport],
        gateReportsError: null
      })
    })
    const main = await openAcceptance(mia)
    const region = within(main).getByRole('region', { name: 'A1 Model Trust Gate 報告' })
    expect(region).toHaveTextContent('研究用途、非臨床診斷')
    expect(region).toHaveTextContent('門檻 provisional（未確認）')
    expect(region).toHaveTextContent('正式')
    expect(region).toHaveTextContent('pilot（非正式）')
    expect(region).toHaveTextContent('同資料集 subject-independent final holdout')
    expect(region).toHaveTextContent('通過 (passed)')
    expect(region).toHaveTextContent('未通過 (failed)')
    expect(region).toHaveTextContent('未定 (inconclusive)')
    expect(region).toHaveTextContent('未執行 (not_executed)')
    expect(region).not.toHaveTextContent('external validation')
    const failedCard = within(region).getByRole('article', { name: 'A1 Gate 報告 A1REPORT-0001' })
    expect(failedCard).toHaveAttribute('data-report-scope', 'formal')
    expect(failedCard).toHaveAttribute('data-threshold-status', 'provisional')
    expect(failedCard).toBeVisible()
    const failedCheck = failedCard.querySelector('li[data-status="failed"]') as HTMLElement
    const inconclusiveCheck = failedCard.querySelector('li[data-status="inconclusive"]') as HTMLElement
    const notExecutedCheck = failedCard.querySelector('li[data-status="not_executed"]') as HTMLElement
    expect(within(failedCheck).getByText('原因：ablation_drop')).toBeVisible()
    expect(within(inconclusiveCheck).getByText('原因：ci_uncertain')).toBeVisible()
    expect(within(notExecutedCheck).getByText('原因：insufficient_final_holdout')).toBeVisible()
    const pilotCard = within(region).getByRole('article', { name: 'A1 Gate 報告 A1REPORT-0002' })
    expect(pilotCard).toHaveAttribute('data-report-scope', 'pilot')
    expect(pilotCard).toHaveTextContent('pilot（非正式）')
  })

  it('shows an empty state without hiding the research disclaimer', async () => {
    const mia = createMockMia({
      pytorchWorkbenchContext: sampleWorkbenchContext({
        jobs: [],
        evaluations: [],
        comparison: sampleComparisonReport([]),
        gateReports: [],
        gateReportsError: null
      })
    })
    const main = await openAcceptance(mia)
    const region = within(main).getByRole('region', { name: 'A1 Model Trust Gate 報告' })
    expect(region).toHaveTextContent('尚無 A1 Gate 報告')
    expect(region).toHaveTextContent('研究用途、非臨床診斷')
    expect(region).toHaveTextContent('not_executed')
  })

  it('shows provisional threshold policy, model cards, audit and only enables manual freeze confirmation after explicit input', async () => {
    const mia = createMockMia({
      pytorchWorkbenchContext: sampleWorkbenchContext({
        jobs: [],
        evaluations: [],
        comparison: sampleComparisonReport([]),
        gateReports: []
      })
    })
    const fns = (
      mia.api as unknown as {
        __renderFns: {
          pytorchModelTrustPolicy: () => Promise<{
            ok: true
            data: ReturnType<typeof import('./helpers/mock-mia').sampleThresholdPolicy>
          }>
          pytorchConfirmModelTrustPolicy: (input: {
            baselineModelId: string
            baselineEvidenceSha256: string
            confirmedBy: string
            confirmedAt: string
          }) => Promise<{
            ok: true
            data: ReturnType<typeof import('./helpers/mock-mia').sampleThresholdPolicy>
          }>
          pytorchModelCards: () => Promise<{
            ok: true
            data: ReturnType<typeof import('./helpers/mock-mia').sampleModelCard>[]
          }>
          pytorchModelTrustAudit: () => Promise<{
            ok: true
            data: ReturnType<typeof import('./helpers/mock-mia').sampleTrustAudit>[]
          }>
        }
      }
    ).__renderFns
    const { sampleThresholdPolicy, sampleModelCard, sampleTrustAudit } = await import('./helpers/mock-mia')
    let confirmedPolicy: ReturnType<typeof sampleThresholdPolicy> | null = null
    fns.pytorchModelTrustPolicy = async () => ({
      ok: true,
      data: confirmedPolicy ?? sampleThresholdPolicy()
    })
    fns.pytorchConfirmModelTrustPolicy = async (input) => {
      confirmedPolicy = sampleThresholdPolicy({
        threshold_status: 'confirmed',
        threshold_policy_sha256: 'e'.repeat(64),
        confirmation: {
          baseline_model_id: input.baselineModelId,
          baseline_evidence_sha256: input.baselineEvidenceSha256,
          confirmed_by: input.confirmedBy,
          confirmed_at: input.confirmedAt
        }
      })
      return { ok: true, data: confirmedPolicy }
    }
    fns.pytorchModelCards = async () => ({ ok: true, data: [sampleModelCard({ a1_gate: { status: 'not_executed', report: null } })] })
    fns.pytorchModelTrustAudit = async () => ({ ok: true, data: [sampleTrustAudit()] })
    const main = await openAcceptance(mia)
    const region = await within(main).findByRole('region', { name: 'A1 門檻政策與模型卡' })
    await waitFor(() => expect(region).toHaveTextContent('門檻 provisional（未確認）'))
    expect(region).toHaveTextContent('not_executed（thresholds_not_confirmed')
    expect(region).toHaveTextContent('模型卡（1）')
    expect(region).toHaveTextContent('eegnet')
    expect(region).toHaveTextContent('a1_report_created')
    const confirmButton = within(region).getByRole('button', { name: '人工確認並凍結門檻' })
    expect(confirmButton).toBeDisabled()
    fireEvent.change(within(region).getByLabelText('基準模型 id'), { target: { value: 'eegnet' } })
    fireEvent.change(within(region).getByLabelText('baseline evidence SHA-256'), {
      target: { value: 'a'.repeat(64) }
    })
    fireEvent.change(within(region).getByLabelText('門檻確認人'), { target: { value: 'reviewer' } })
    fireEvent.change(within(region).getByLabelText('門檻確認時間'), {
      target: { value: '2026-12-23T00:00:00Z' }
    })
    expect(confirmButton).toBeDisabled()
    fireEvent.click(within(region).getByLabelText('確認凍結 provisional 門檻'))
    expect(confirmButton).toBeEnabled()
    fireEvent.click(confirmButton)
    await waitFor(() =>
      expect(mia.api.pytorch.confirmModelTrustPolicy).toHaveBeenCalledWith({
        baselineModelId: 'eegnet',
        baselineEvidenceSha256: 'a'.repeat(64),
        confirmedBy: 'reviewer',
        confirmedAt: '2026-12-23T00:00:00Z'
      })
    )
    await waitFor(() => expect(region).toHaveTextContent('門檻 confirmed（已凍結）'))
    expect(region).toHaveTextContent('已由人工確認並凍結')
  })

  it('generates and shows an A2 interpretability report for a completed job', async () => {
    const job = sampleTrainingJob()
    const mia = createMockMia({
      pytorchWorkbenchContext: sampleWorkbenchContext({
        jobs: [job],
        evaluations: [],
        comparison: sampleComparisonReport([]),
        gateReports: []
      })
    })
    const main = await openAcceptance(mia)
    const region = within(main).getByRole('region', { name: 'A2 可解釋性分析' })
    expect(region).toHaveTextContent('非臨床診斷')
    fireEvent.click(within(region).getByRole('button', { name: '產生可解釋性報告' }))
    await waitFor(() => expect(mia.api.pytorch.interpretabilityForJob).toHaveBeenCalledWith(job.id))
    const report = await within(main).findByRole('article', { name: 'A2 可解釋性報告' })
    expect(report).toHaveTextContent('峰值 Cz')
    expect(report).toHaveTextContent('filter 0')
    expect(report).toHaveTextContent('Haufe 活化模式')
    expect(report).toHaveTextContent('研究／模型設計參考，非臨床診斷')
  })
})

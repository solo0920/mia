// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import type { DatasetGateDecision, DatasetSummary } from '../../src/shared/types'
import { clickNav } from './helpers/app'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  removeMia,
  setWindowWidth,
  uninstallCanvasMock
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

function sampleDataset(overrides: Partial<DatasetSummary> = {}): DatasetSummary {
  return {
    dataset_id: 't0-synthetic-demo',
    version: '1.0.0',
    title: 'MIA T0 Synthetic Demo',
    modality: 'synthetic',
    tier: 'T0',
    license_id: 'CC0-1.0',
    license_url: 'https://creativecommons.org/publicdomain/zero/1.0/',
    license_snapshot_path: 'datasets/license-snapshots/t0-synthetic-demo/1.0.0.txt',
    license_snapshot_sha256: 'c'.repeat(64),
    license_verified: true,
    source_name: 'MIA T0 Synthetic Generator',
    source_url: 'synthetic://t0-synthetic-demo',
    source_doi: null,
    citation: null,
    attribution: 'MIA T0 Synthetic Demo（CC0-1.0）',
    non_clinical_notice: '僅供研究與工程示範，非臨床診斷用途；不宣稱情緒辨識能力。',
    usage_records: [
      {
        timestamp: '2026-12-20T00:00:00Z',
        event: 'download_completed',
        action: 'download',
        allowed: true,
        reason_codes: [],
        manifest_sha256: 'a'.repeat(64)
      }
    ],
    approval_present: true,
    approved_for: {
      download: true,
      training: true,
      demo: true,
      redistribution: false,
      remote_transfer: false
    },
    commercial_use: 'allowed',
    redistribution: 'allowed',
    obligations: ['attribution: 需標示 CC-BY-4.0 來源與作者'],
    license_ids: ['CC0-1.0'],
    manifest_sha256: 'a'.repeat(64),
    manifest_hash_matches: true,
    snapshot_hash_matches: true,
    entries_count: 3,
    materialized: false,
    issues: [],
    privacy_notice: '通過指定自動檢查，非去識別化保證。此檢查僅為輔助過濾，T1 公開資料重點是異常偵測。',
    privacy_reviews_count: 0,
    ...overrides
  }
}

function sampleDecision(overrides: Partial<DatasetGateDecision> = {}): DatasetGateDecision {
  return {
    dataset_id: 't0-synthetic-demo',
    version: '1.0.0',
    action: 'demo',
    allowed: true,
    reason_codes: [],
    reasons: [],
    obligations: ['attribution: 需標示 CC-BY-4.0 來源與作者'],
    manifest_sha256: 'a'.repeat(64),
    approval_sha256: 'b'.repeat(64),
    license_id: 'CC0-1.0',
    tier: 'T0',
    context: { commercial: false },
    ...overrides
  }
}

async function openDatasetsSettings(mia: ReturnType<typeof createMockMia>) {
  installMia(mia.api)
  render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  clickNav('設定')
  const aside = document.querySelector('aside.module-aside') as HTMLElement
  fireEvent.click(within(aside).getByRole('button', { name: /^資料集/ }))
  await waitFor(() =>
    expect(within(document.querySelector('[data-module="settings"]') as HTMLElement).getByRole('heading', { name: '資料集治理' })).toBeInTheDocument()
  )
  return document.querySelector('[data-module="settings"]') as HTMLElement
}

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

describe('Dataset governance settings', () => {
  it('lists backend dataset status and obligations, and displays backend gate decisions', async () => {
    const mia = createMockMia()
    const dataset = sampleDataset()
    const list = vi.fn(async () => ({ ok: true as const, data: [dataset] }))
    const verify = vi.fn(async () => ({ ok: true as const, data: sampleDecision() }))
    mia.api.datasets.list = list
    mia.api.datasets.verify = verify
    const main = await openDatasetsSettings(mia)

    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    expect(await within(main).findByText('/workspace/mia/var/mia-data')).toBeInTheDocument()
    expect(within(main).getByText(/synthetic_t0\.edf/)).toBeInTheDocument()
    fireEvent.click(within(main).getByRole('button', { name: '在 Finder 顯示' }))
    await waitFor(() => expect(mia.api.app.revealDataRoot).toHaveBeenCalledTimes(1))
    expect(within(main).getByText('MIA T0 Synthetic Demo')).toBeInTheDocument()
    expect(within(main).getByText(/attribution: 需標示 CC-BY-4.0/)).toBeInTheDocument()
    expect(within(main).getByText('T0')).toBeInTheDocument()
    expect(within(main).getByText('synthetic')).toBeInTheDocument()
    expect(within(main).getByText(/CC0-1\.0（已人工查核）/)).toBeInTheDocument()
    expect(within(main).getAllByText(/通過指定自動檢查，非去識別化保證/).length).toBeGreaterThan(0)
    expect(within(main).getAllByText(/非去識別化保證/).length).toBeGreaterThan(0)
    expect(within(main).getAllByText(/非臨床診斷用途/).length).toBeGreaterThan(0)
    expect(within(main).getAllByText(/不宣稱情緒辨識能力/).length).toBeGreaterThan(0)
    expect(within(main).getByText('MIA T0 Synthetic Generator')).toBeInTheDocument()
    expect(within(main).getByText('MIA T0 Synthetic Demo（CC0-1.0）')).toBeInTheDocument()
    expect(within(main).getByText('https://creativecommons.org/publicdomain/zero/1.0/')).toBeInTheDocument()
    expect(within(main).getByText(/download_completed.*download/)).toBeInTheDocument()

    fireEvent.click(within(main).getByRole('button', { name: '檢查 Demo 權限' }))
    await waitFor(() =>
      expect(verify).toHaveBeenCalledWith({
        datasetId: 't0-synthetic-demo',
        version: '1.0.0',
        action: 'demo'
      })
    )
    expect(await within(main).findByText('demo：允許')).toBeInTheDocument()
  })

  it('shows denied gate reasons and backend errors without bypassing the backend', async () => {
    const mia = createMockMia()
    mia.api.datasets.list = vi.fn(async () => ({ ok: true as const, data: [sampleDataset()] }))
    mia.api.datasets.verify = vi.fn(async () => ({
      ok: true as const,
      data: sampleDecision({
        action: 'training',
        allowed: false,
        reason_codes: ['NOT_APPROVED:training'],
        reasons: ['NOT_APPROVED:training: 未核准此用途']
      })
    }))
    const main = await openDatasetsSettings(mia)
    fireEvent.click(within(main).getByRole('button', { name: '檢查 Training 權限' }))
    expect(await within(main).findByText('training：拒絕')).toBeInTheDocument()
    expect(within(main).getByText('NOT_APPROVED:training: 未核准此用途')).toBeInTheDocument()

    mia.api.datasets.list = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'BACKEND_NOT_CONFIGURED', message: '尚未設定遠端後端 URL' }
    }))
    fireEvent.click(within(main).getByRole('button', { name: '重新整理' }))
    expect(await within(main).findByText('尚未設定遠端後端 URL')).toBeInTheDocument()
  })
})

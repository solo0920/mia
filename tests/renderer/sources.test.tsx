// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import type { SourceRegistryOverview } from '../../src/shared/types'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  removeMia,
  setWindowWidth,
  uninstallCanvasMock
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

function makeOverview(health: 'unknown' | 'available' = 'unknown'): SourceRegistryOverview {
  return {
    generatedAt: '2026-12-21T00:00:00Z',
    registryPath: '/tmp/mia/var/mia-data/registry/registry.sqlite3',
    counts: { total: 2, enabled: 1, needsAuthentication: 1, issues: health === 'available' ? 0 : 0 },
    warnings: [],
    sources: [
      {
        providerId: 'physionet',
        sourceId: 'physionet-public',
        key: 'physionet/physionet-public',
        name: 'PhysioNet Public',
        description: '公開資料集入口',
        adapterId: 'physionet-public',
        adapterVersion: '0.1.0',
        baseUrl: 'https://physionet.org/',
        protocol: 'https',
        apiVersion: 'web-reference',
        accessMode: 'public',
        enabled: true,
        disabledReason: null,
        credentialRef: null,
        credentialConfigured: false,
        capabilities: {
          search: true,
          browse: true,
          subsetDownload: true,
          recordSelection: true,
          runSelection: true,
          resumable: true,
          remoteChecksum: true,
          pagination: true
        },
        policy: {
          rateLimitPerMinute: 30,
          maxConcurrency: 2,
          maxFileBytes: null,
          maxDatasetBytes: null,
          resumePolicy: 'http-range',
          checksumPolicy: 'source-when-available',
          subsetPolicy: 'subject-or-run',
          transferPolicy: 'governance-required'
        },
        health,
        healthMessage: health === 'available' ? 'HTTP 200' : null,
        lastCheckedAt: health === 'available' ? '2026-12-21T00:01:00Z' : null,
        lastError: null,
        terms: {
          id: 1,
          termsVersion: null,
          termsUrl: 'https://physionet.org/content/',
          contentHash: null,
          retrievedAt: null,
          effectiveAt: null,
          checkedAt: null,
          checkedBy: null,
          nextReviewAt: null,
          reviewStatus: 'unverified',
          note: '尚未完成人工條款查核'
        },
        notes: '只支援公開、免登入資料',
        activity: [
          {
            id: 1,
            timestamp: '2026-12-21T00:00:00Z',
            kind: 'source_registered',
            message: '來源 descriptor 已登錄'
          }
        ]
      },
      {
        providerId: 'physionet',
        sourceId: 'physionet-credentialed',
        key: 'physionet/physionet-credentialed',
        name: 'PhysioNet Credentialed Access',
        description: '需要帳號認證與協議',
        adapterId: 'physionet-credentialed',
        adapterVersion: '0.1.0',
        baseUrl: 'https://physionet.org/content/',
        protocol: 'https',
        apiVersion: 'credentialed-reference',
        accessMode: 'credentialed',
        enabled: false,
        disabledReason: '需完成 PhysioNet 認證與資料使用協議',
        credentialRef: null,
        credentialConfigured: false,
        capabilities: {
          search: false,
          browse: false,
          subsetDownload: false,
          recordSelection: false,
          runSelection: false,
          resumable: false,
          remoteChecksum: false,
          pagination: false
        },
        policy: {
          rateLimitPerMinute: null,
          maxConcurrency: 1,
          maxFileBytes: null,
          maxDatasetBytes: null,
          resumePolicy: 'provider-defined',
          checksumPolicy: 'provider-defined',
          subsetPolicy: 'disabled',
          transferPolicy: 'restricted-no-third-party-sharing'
        },
        health: 'unknown',
        healthMessage: null,
        lastCheckedAt: null,
        lastError: null,
        terms: {
          id: 2,
          termsVersion: null,
          termsUrl: 'https://physionet.org/content/',
          contentHash: null,
          retrievedAt: null,
          effectiveAt: null,
          checkedAt: null,
          checkedBy: null,
          nextReviewAt: null,
          reviewStatus: 'unverified',
          note: null
        },
        notes: null,
        activity: []
      }
    ]
  }
}

async function openSources(overview = makeOverview()) {
  const mia = createMockMia()
  mia.api.sources.overview = vi.fn(async () => ({ ok: true as const, data: overview }))
  mia.api.sources.refresh = vi.fn(async () => ({ ok: true as const, data: overview }))
  mia.api.sources.checkHealth = vi.fn(async () => ({
    ok: true as const,
    data: makeOverview('available')
  }))
  installMia(mia.api)
  render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  const nav = screen.getByRole('navigation', { name: '模組導覽' })
  fireEvent.click(within(nav).getByRole('button', { name: '設定' }))
  const aside = screen.getByRole('complementary', { name: '模組面板' })
  fireEvent.click(within(aside).getByRole('button', { name: /^資料來源/ }))
  await screen.findByRole('heading', { name: '資料來源管理' })
  return mia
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

describe('Settings data sources (Source Registry)', () => {
  it('shows read-only source registry metadata, policies, terms and health checks', async () => {
    const mia = await openSources()
    const main = screen.getByRole('main')
    expect(within(main).getByText('PhysioNet Public')).toBeInTheDocument()
    expect(within(main).getByText('PhysioNet Credentialed Access')).toBeInTheDocument()
    expect(within(main).getByText('已啟用')).toBeInTheDocument()
    expect(within(main).getAllByText('停用').length).toBeGreaterThan(0)
    expect(within(main).getByText('公開')).toBeInTheDocument()
    expect(within(main).getByText('需認證')).toBeInTheDocument()
    expect(within(main).getAllByText('尚未檢查').length).toBeGreaterThan(0)
    expect(within(main).getByText(/搜尋、瀏覽、子集下載/)).toBeInTheDocument()
    expect(within(main).getByText(/transferPolicy|governance-required/)).toBeInTheDocument()
    expect(within(main).getAllByText(/未查核/).length).toBeGreaterThan(0)
    expect(within(main).getByText(/需完成 PhysioNet 認證與資料使用協議/)).toBeInTheDocument()
    expect(within(main).getByText('來源 descriptor 已登錄')).toBeInTheDocument()
    expect(within(main).getAllByText(/尚未完成人工條款查核|registry\.sqlite3/).length).toBeGreaterThan(0)

    const checkButtons = within(main).getAllByRole('button', { name: '檢查可用性' })
    expect(checkButtons[1]).toBeDisabled()
    fireEvent.click(checkButtons[0] as HTMLElement)
    await waitFor(() =>
      expect(mia.api.sources.checkHealth).toHaveBeenCalledWith({
        sourceKey: 'physionet/physionet-public'
      })
    )
    expect(await screen.findByText('PhysioNet Public：可用')).toBeInTheDocument()
    expect(within(main).getAllByText(/可用/).length).toBeGreaterThan(0)
  })
})

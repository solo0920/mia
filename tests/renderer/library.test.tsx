// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import type { LibraryCatalog, QualityReport, QualityReportSummary } from '../../src/shared/types'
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

const catalog: LibraryCatalog = {
  generatedAt: '2026-12-21T00:00:00Z',
  workspaceRoot: '/tmp/mia',
  dataRoot: '/tmp/mia/var/mia-data',
  registryPath: '/tmp/mia/var/mia-data/registry/registry.sqlite3',
  warnings: [],
  sources: [
    {
      id: 'demo-eeg@1.0.0',
      datasetId: 'demo-eeg',
      version: '1.0.0',
      title: 'Demo EEG Dataset',
      provider: 'Demo Provider',
      sourceUrl: 'https://example.org/demo',
      sourceDoi: '10.0000/demo',
      licenseId: 'CC0-1.0',
      licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
      licenseAttribution: 'Demo attribution',
      licenseCitation: 'Demo citation',
      tier: 'T1',
      modality: 'eeg',
      derived: false,
      origin: 'legacy-v1',
      sourceRegistryStatus: 'legacy_unregistered',
      approval: {
        present: true,
        manifestSha256: 'a'.repeat(64),
        approvalSha256: 'b'.repeat(64),
        reviewedAt: '2026-12-20T00:00:00Z',
        reviewNote: 'demo',
        approvedFor: { download: true, training: false }
      },
      materialization: {
        id: 'legacy:demo-eeg@1.0.0',
        status: 'available',
        health: 'unverified',
        rawPath: '/tmp/mia/var/mia-data/raw/demo-eeg/1.0.0',
        lockfilePath: '/tmp/mia/var/mia-data/lockfiles/demo-eeg/1.0.0.json',
        lockfileModifiedAt: '2026-12-20T00:00:00Z',
        fileCount: 2,
        totalBytes: 12,
        migratedAt: '2026-12-21T00:00:00Z'
      },
      records: [
        {
          id: 'demo-eeg@1.0.0:S001',
          label: 'S001',
          secondaryLabel: '',
          category: 'table',
          derived: false,
          files: [
            {
              id: 'demo-eeg@1.0.0:S001/info.json',
              relativePath: 'S001/info.json',
              name: 'info.json',
              category: 'table',
              previewKind: 'json',
              role: 'document',
              format: 'JSON',
              sizeBytes: 12,
              actualSha256: 'c'.repeat(64),
              sourceSha256: null,
              present: true,
              sizeMatches: true,
              localPath: '/tmp/mia/var/mia-data/raw/demo-eeg/1.0.0/S001/info.json',
              createdAt: '2026-12-20T00:00:00Z',
              modifiedAt: '2026-12-20T01:00:00Z'
            },
            {
              id: 'demo-eeg@1.0.0:S001/notes.txt',
              relativePath: 'S001/notes.txt',
              name: 'notes.txt',
              category: 'document',
              previewKind: 'text',
              role: 'document',
              format: 'TXT',
              sizeBytes: 5,
              actualSha256: 'd'.repeat(64),
              sourceSha256: null,
              present: true,
              sizeMatches: true,
              localPath: '/tmp/mia/var/mia-data/raw/demo-eeg/1.0.0/S001/notes.txt',
              createdAt: null,
              modifiedAt: '2026-12-20T01:00:00Z'
            }
          ]
        }
      ],
      activity: [
        {
          id: 'demo-eeg@1.0.0:migration',
          timestamp: '2026-12-21T00:00:00Z',
          kind: 'legacy_migrated',
          message: '既有 v1 資料登錄至本機 Registry（未重新下載）'
        }
      ],
      lineage: {
        upstream: [],
        downstream: [
          {
            edgeId: 'edge-demo',
            origin: 'manifest-derivation',
            source: {
              datasetId: 'demo-eeg',
              version: '1.0.0',
              path: 'S001/info.json',
              sha256: 'e'.repeat(64)
            },
            target: {
              datasetId: 'derived-demo',
              version: '1.0.0',
              path: 'dicom/out.dcm',
              sha256: 'f'.repeat(64),
              kind: 'dataset-output',
              derivativeId: null
            },
            converter: { name: 'demo-converter', version: '1.0', options: null },
            createdAt: null
          }
        ]
      }
    }
  ]
}

async function renderLibrary(configure?: (mia: ReturnType<typeof createMockMia>) => void) {
  const mia = createMockMia()
  mia.api.library.catalog = vi.fn(async () => ({ ok: true as const, data: catalog }))
  mia.api.library.refresh = vi.fn(async () => ({ ok: true as const, data: catalog }))
  mia.api.library.readText = vi.fn(async (input) => ({
    ok: true as const,
    data: {
      sourceId: input.sourceId,
      relativePath: input.relativePath,
      name: input.relativePath.split('/').at(-1) ?? 'file',
      sizeBytes: 20,
      truncated: false,
      content: input.relativePath.endsWith('.json')
        ? '{"hello":"world"}'
        : 'note content'
    }
  }))
  configure?.(mia)
  installMia(mia.api)
  render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  fireEvent.click(screen.getByRole('button', { name: '資料庫' }))
  await screen.findByText('Demo EEG Dataset')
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

describe('Local data library module', () => {
  it('shows source folders, fuzzy search, tabs, preview and side-pane provenance', async () => {
    const mia = await renderLibrary()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    expect(within(aside).getByText('Demo EEG Dataset')).toBeInTheDocument()
    expect(within(aside).getByRole('tab', { name: /表格/ })).toBeInTheDocument()

    // First source is expanded by default in the store load.
    const record = await within(aside).findByRole('button', { name: /S001/ })
    expect(within(aside).getByText(/健康未驗證/)).toBeInTheDocument()

    // Folder collapse hides records.
    fireEvent.click(within(aside).getByRole('button', { name: /Demo EEG Dataset/ }))
    expect(within(aside).queryByRole('button', { name: /S001/ })).not.toBeInTheDocument()
    fireEvent.click(within(aside).getByRole('button', { name: /Demo EEG Dataset/ }))
    expect(await within(aside).findByRole('button', { name: /S001/ })).toBeInTheDocument()

    // Type tab filtering.
    fireEvent.click(within(aside).getByRole('tab', { name: /DICOM/ }))
    expect(within(aside).getByText('找不到符合篩選或搜尋條件的資料。')).toBeInTheDocument()
    fireEvent.click(within(aside).getByRole('tab', { name: /全部/ }))

    // Fuzzy search.
    const search = within(aside).getByRole('searchbox', { name: '搜尋本機資料' })
    fireEvent.change(search, { target: { value: 's01 json' } })
    expect(within(aside).queryByText('找不到符合篩選或搜尋條件的資料。')).not.toBeInTheDocument()
    fireEvent.change(search, { target: { value: 'zzzz-no-match' } })
    expect(within(aside).getByText('找不到符合篩選或搜尋條件的資料。')).toBeInTheDocument()
    fireEvent.change(search, { target: { value: '' } })

    fireEvent.click(await within(aside).findByRole('button', { name: /S001/ }))
    expect(await screen.findByText(/"hello": "world"/)).toBeInTheDocument()
    await waitFor(() =>
      expect(mia.api.library.readText).toHaveBeenCalledWith({
        sourceId: 'demo-eeg@1.0.0',
        relativePath: 'S001/info.json'
      })
    )

    // File tabs switch previews.
    fireEvent.click(screen.getByRole('tab', { name: 'notes.txt' }))
    expect(await screen.findByText('note content')).toBeInTheDocument()

    // Side-pane shows provenance, approval, file metadata and activity in separate sections.
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(within(sidePane).getByText('來源與授權')).toBeInTheDocument()
    expect(within(sidePane).getByText('Demo Provider')).toBeInTheDocument()
    expect(within(sidePane).getByText('CC0-1.0')).toBeInTheDocument()
    expect(within(sidePane).getByText(/legacy_unregistered/)).toBeInTheDocument()
    expect(within(sidePane).getByText('檔案資訊')).toBeInTheDocument()
    expect(within(sidePane).getByText('本機建立時間')).toBeInTheDocument()
    expect(within(sidePane).getByText('本機修改時間')).toBeInTheDocument()
    expect(within(sidePane).getByText('活動與歷程')).toBeInTheDocument()
    expect(within(sidePane).getByText('資料血緣')).toBeInTheDocument()
    expect(within(sidePane).getByText('衍生輸出（1）')).toBeInTheDocument()
    expect(within(sidePane).getByText('demo-converter@1.0')).toBeInTheDocument()
    expect(within(sidePane).getByText('→ dicom/out.dcm')).toBeInTheDocument()
    expect(
      within(sidePane).getByText('既有 v1 資料登錄至本機 Registry（未重新下載）')
    ).toBeInTheDocument()
    expect(within(sidePane).getByText(/未驗證（legacy v1 遷移）/)).toBeInTheDocument()
  })

  it('loads quality reports and runs quick and full SHA-256 checks from the side pane', async () => {
    const source = catalog.sources[0]!
    const summary: QualityReportSummary = {
      reportId: 'QR-STORED',
      sourceId: 'demo-eeg@1.0.0',
      datasetId: 'demo-eeg',
      version: '1.0.0',
      generatedAt: '2026-12-21T00:00:00Z',
      status: 'warnings',
      completeness: 'complete',
      verifyHashes: false,
      passed: 8,
      warnings: 1,
      failed: 0
    }
    const storedReport: QualityReport = {
      reportId: 'QR-STORED',
      sourceId: 'demo-eeg@1.0.0',
      datasetId: 'demo-eeg',
      version: '1.0.0',
      generatedAt: '2026-12-21T00:00:00Z',
      status: 'warnings',
      completeness: 'complete',
      verifyHashes: false,
      summary: { passed: 8, warnings: 1, failed: 0 },
      checks: [
        {
          id: 'integrity-lockfile',
          category: 'integrity',
          name: 'Lockfile 狀態',
          status: 'warning',
          message: '缺少 lockfile，僅依 manifest 與磁碟檔案進行檢查'
        },
        {
          id: 'metadata-required',
          category: 'metadata',
          name: '必要中繼資料',
          status: 'pass',
          message: 'title、source.name、license.id 皆已填寫'
        }
      ],
      files: [
        {
          path: 'S001/info.json',
          format: 'JSON',
          sizeBytes: 12,
          status: 'pass',
          checks: [
            {
              id: 'file-present',
              category: 'integrity',
              name: '檔案存在',
              status: 'pass',
              message: '檔案存在'
            },
            {
              id: 'file-format',
              category: 'format',
              name: '檔案格式',
              status: 'pass',
              message: 'JSON 格式有效'
            }
          ]
        },
        {
          path: 'S001/notes.txt',
          format: 'TEXT',
          sizeBytes: 5,
          status: 'warning',
          checks: [
            {
              id: 'file-size',
              category: 'integrity',
              name: '檔案大小',
              status: 'warning',
              message: '檔案大小待確認'
            }
          ]
        }
      ]
    }
    const quickReport: QualityReport = { ...storedReport, reportId: 'QR-QUICK' }
    const fullReport: QualityReport = {
      ...storedReport,
      reportId: 'QR-FULL',
      generatedAt: '2026-12-21T00:05:00Z',
      status: 'ok',
      verifyHashes: true,
      summary: { passed: 10, warnings: 0, failed: 0 },
      checks: storedReport.checks.map((item) => ({
        ...item,
        status: 'pass',
        message: 'lockfile schema v1（2 檔）'
      })),
      files: storedReport.files.map((file) => ({
        ...file,
        status: 'pass',
        checks: file.checks.map((item) => ({
          ...item,
          status: 'pass',
          message: item.id === 'file-format' ? 'JSON 格式有效' : '檢查通過'
        }))
      }))
    }
    const qualityCatalog: LibraryCatalog = {
      ...catalog,
      sources: [{ ...source, quality: summary }]
    }
    const mia = await renderLibrary((mock) => {
      mock.api.library.catalog = vi.fn(async () => ({ ok: true as const, data: qualityCatalog }))
      mock.api.library.refresh = vi.fn(async () => ({ ok: true as const, data: qualityCatalog }))
      mock.api.library.qualityReport = vi.fn(async () => ({ ok: true as const, data: storedReport }))
      mock.api.library.inspectQuality = vi.fn(async (_sourceId, verifyHashes) => ({
        ok: true as const,
        data: verifyHashes ? fullReport : quickReport
      }))
    })

    const aside = screen.getByRole('complementary', { name: '模組面板' })
    expect(within(aside).getByText(/品質有警告/)).toBeInTheDocument()
    fireEvent.click(await within(aside).findByRole('button', { name: /S001/ }))
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    const qualitySection = within(sidePane).getByRole('region', { name: '品質檢查' })
    await waitFor(() =>
      expect(mia.api.library.qualityReport).toHaveBeenCalledWith('demo-eeg@1.0.0')
    )
    expect(await within(qualitySection).findByText('QR-STORED')).toBeInTheDocument()
    expect(within(qualitySection).getByText('有警告')).toBeInTheDocument()
    expect(within(qualitySection).getByText('8 通過 · 1 警告 · 0 失敗')).toBeInTheDocument()
    expect(within(qualitySection).getByText('資料集檢查')).toBeInTheDocument()
    expect(
      within(qualitySection).getByText('缺少 lockfile，僅依 manifest 與磁碟檔案進行檢查')
    ).toBeInTheDocument()
    expect(within(qualitySection).getByText('檔案檢查（2）')).toBeInTheDocument()
    expect(within(qualitySection).getByText('JSON 格式有效')).toBeInTheDocument()

    fireEvent.click(within(qualitySection).getByRole('button', { name: '快速檢查' }))
    await waitFor(() =>
      expect(mia.api.library.inspectQuality).toHaveBeenCalledWith('demo-eeg@1.0.0', false)
    )
    expect(await within(qualitySection).findByText('QR-QUICK')).toBeInTheDocument()

    fireEvent.click(within(qualitySection).getByRole('button', { name: '重算 SHA-256' }))
    await waitFor(() =>
      expect(mia.api.library.inspectQuality).toHaveBeenCalledWith('demo-eeg@1.0.0', true)
    )
    expect(await within(qualitySection).findByText('QR-FULL')).toBeInTheDocument()
    expect(within(qualitySection).getByText('已重算 SHA-256')).toBeInTheDocument()
    expect(within(qualitySection).getByText('10 通過 · 0 警告 · 0 失敗')).toBeInTheDocument()
    expect(within(aside).getByText(/品質通過/)).toBeInTheDocument()
  })
})

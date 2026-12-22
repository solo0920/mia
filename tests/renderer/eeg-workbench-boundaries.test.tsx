// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LibraryCatalog } from '../../src/shared/types'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import { useEegAnalysisStore } from '../../src/renderer/src/store/eeg-analysis-store'
import { useEegWorkbenchStore } from '../../src/renderer/src/store/eeg-workbench-store'
import { renderHydratedApp } from './helpers/app'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  mockFns,
  removeMia,
  sampleEegMeta,
  sampleEegSignal,
  samplePsd,
  setWindowWidth,
  uninstallCanvasMock
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

const EEG_LIBRARY_PATH = '/tmp/mia/var/mia-data/raw/demo-eeg/1.0.0/S001/S001R04.edf'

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
      sourceDoi: null,
      licenseId: 'CC0-1.0',
      licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
      licenseAttribution: null,
      licenseCitation: null,
      tier: 'T1',
      modality: 'eeg',
      derived: false,
      origin: 'legacy-v1',
      sourceRegistryStatus: 'legacy_unregistered',
      approval: {
        present: true,
        manifestSha256: 'a'.repeat(64),
        approvalSha256: 'b'.repeat(64),
        reviewedAt: null,
        reviewNote: null,
        approvedFor: { download: true, training: false }
      },
      materialization: {
        id: 'legacy:demo-eeg@1.0.0',
        status: 'available',
        health: 'unverified',
        rawPath: '/tmp/mia/var/mia-data/raw/demo-eeg/1.0.0',
        lockfilePath: '/tmp/mia/var/mia-data/lockfiles/demo-eeg/1.0.0.json',
        lockfileModifiedAt: null,
        fileCount: 1,
        totalBytes: 100,
        migratedAt: '2026-12-21T00:00:00Z'
      },
      records: [
        {
          id: 'demo-eeg@1.0.0:S001',
          label: 'S001',
          secondaryLabel: '',
          category: 'eeg',
          derived: false,
          files: [
            {
              id: 'demo-eeg@1.0.0:S001/S001R04.edf',
              relativePath: 'S001/S001R04.edf',
              name: 'S001R04.edf',
              category: 'eeg',
              previewKind: 'eeg',
              role: 'primary',
              format: 'EDF',
              sizeBytes: 100,
              actualSha256: null,
              sourceSha256: null,
              present: true,
              sizeMatches: true,
              localPath: EEG_LIBRARY_PATH,
              createdAt: null,
              modifiedAt: null
            }
          ]
        }
      ],
      activity: [],
      lineage: { upstream: [], downstream: [] }
    }
  ]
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
  resetAllStores()
})

describe('library preview and analysis result loading bypass workbench routing', () => {
  it('previews an EEG library file via low-level loadPath without changing tab or leaving the library module', async () => {
    const controller = createMockMia()
    const fns = mockFns(controller.api)
    controller.api.library.catalog = vi.fn(async () => ({ ok: true as const, data: catalog }))
    controller.api.library.refresh = vi.fn(async () => ({ ok: true as const, data: catalog }))
    fns.eegLoad = async (path: string) => ({
      ok: true as const,
      data: sampleEegMeta({ fileId: 'library-preview', path, name: 'S001R04.edf' })
    })
    fns.eegSignal = async (request: Parameters<typeof sampleEegSignal>[0]) => ({
      ok: true as const,
      data: sampleEegSignal(request)
    })
    fns.eegPsd = async (fileId: string, channel: string) => ({
      ok: true as const,
      data: samplePsd(fileId, channel)
    })
    installMia(controller.api)
    await renderHydratedApp()
    useEegWorkbenchStore.setState({ tab: 'live-stream', fileViewerMode: 'analysis' })
    fireEvent.click(screen.getByRole('button', { name: '資料庫' }))
    await screen.findByText('Demo EEG Dataset')
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    fireEvent.click(await within(aside).findByRole('button', { name: /S001/ }))

    await waitFor(() => expect(controller.api.eeg.load).toHaveBeenCalledWith(EEG_LIBRARY_PATH))
    const libraryModule = document.querySelector('[data-module="library"]') as HTMLElement
    expect(libraryModule).not.toHaveAttribute('hidden')
    expect(await within(libraryModule).findByRole('region', { name: 'EEG 波形檢視器' })).toBeInTheDocument()
    expect(useEegStore.getState().activeFileId).toBe('library-preview')
    expect(useAppStore.getState().activeModule).toBe('library')
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('analysis')
  })

  it('loads analysis result meta/path through low-level APIs without changing workbench tab or active module', async () => {
    const controller = createMockMia()
    const fns = mockFns(controller.api)
    const derived = sampleEegMeta({
      fileId: 'derived-result',
      path: '/data/runs/run-1/derived.fif',
      name: 'derived.fif'
    })
    fns.eegLoad = async (path: string) => ({
      ok: true as const,
      data: sampleEegMeta({ fileId: 'path-result', path, name: 'path.fif' })
    })
    fns.eegPsd = async (fileId: string, channel: string) => ({
      ok: true as const,
      data: samplePsd(fileId, channel)
    })
    vi.mocked(controller.api.eegAnalysis.loadResult).mockResolvedValueOnce({
      ok: true,
      data: { runId: 'run-meta', artifactRole: 'derived_fif', path: derived.path, meta: derived }
    })
    vi.mocked(controller.api.eegAnalysis.loadResult).mockResolvedValueOnce({
      ok: true,
      data: { runId: 'run-path', artifactRole: 'derived_fif', path: '/data/runs/run-2/derived.fif' }
    })
    installMia(controller.api)
    useEegWorkbenchStore.setState({ tab: 'live-stream', fileViewerMode: 'analysis' })
    useAppStore.getState().setActiveModule('library')

    expect(await useEegAnalysisStore.getState().loadRunResult('run-meta')).toBe(true)
    expect(useEegStore.getState().activeFileId).toBe('derived-result')
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('analysis')
    expect(useAppStore.getState().activeModule).toBe('library')

    expect(await useEegAnalysisStore.getState().loadRunResult('run-path')).toBe(true)
    expect(controller.api.eeg.load).toHaveBeenCalledWith('/data/runs/run-2/derived.fif')
    expect(useEegStore.getState().activeFileId).toBe('path-result')
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('analysis')
    expect(useAppStore.getState().activeModule).toBe('library')
  })
})

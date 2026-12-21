// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import type { DataSourceCatalog, DownloadJob } from '../../src/shared/types'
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

function makeCatalog(): DataSourceCatalog {
  const entries = [
    {
      path: 'S001/S001R04.edf',
      sizeBytes: 100,
      sourceSha256: null,
      recordKey: 'S001',
      recordLabel: 'S001',
      runLabel: 'R04',
      format: 'EDF',
      localPresent: true,
      localSizeMatches: true
    },
    {
      path: 'S001/S001R08.edf',
      sizeBytes: 120,
      sourceSha256: null,
      recordKey: 'S001',
      recordLabel: 'S001',
      runLabel: 'R08',
      format: 'EDF',
      localPresent: false,
      localSizeMatches: false
    },
    {
      path: 'S002/S002R04.edf',
      sizeBytes: 130,
      sourceSha256: null,
      recordKey: 'S002',
      recordLabel: 'S002',
      runLabel: 'R04',
      format: 'EDF',
      localPresent: false,
      localSizeMatches: false
    }
  ]
  return {
    generatedAt: '2026-12-21T00:00:00Z',
    warnings: [],
    datasets: [
      {
        id: 'physionet/physionet-public:eegmmidb@1.0.0',
        sourceKey: 'physionet/physionet-public',
        providerId: 'physionet',
        sourceId: 'physionet-public',
        sourceName: 'PhysioNet Public',
        datasetId: 'eegmmidb',
        version: '1.0.0',
        title: 'EEGMMIDB 1.0.0',
        description: 'EEG motor imagery dataset',
        modality: 'eeg',
        tier: 'T1',
        licenseId: 'ODC-By-1.0',
        licenseUrl: 'https://opendatacommons.org/licenses/by/1-0/',
        citation: 'Demo citation',
        attribution: 'Demo attribution',
        sourceUrl: 'https://physionet.org/files/eegmmidb/1.0.0/',
        sourceDoi: '10.13026/C28G6P',
        totalFiles: 3,
        totalBytes: 350,
        recordCount: 2,
        localFiles: 1,
        localStatus: 'partial',
        runColumns: ['R04', 'R08'],
        records: [
          {
            key: 'S001',
            label: 'S001',
            entries: entries.slice(0, 2),
            totalBytes: 220,
            downloadedCount: 1
          },
          {
            key: 'S002',
            label: 'S002',
            entries: entries.slice(2),
            totalBytes: 130,
            downloadedCount: 0
          }
        ],
        downloadable: true,
        disabledReason: null,
        sourceEnabled: true,
        sourceAccessMode: 'public',
        sourceHealth: 'unknown',
        sourceTermsStatus: 'unverified'
      },
      {
        id: 'tcia-idc/tcia-idc-controlled:qin@1.0.0',
        sourceKey: 'tcia-idc/tcia-idc-controlled',
        providerId: 'tcia-idc',
        sourceId: 'tcia-idc-controlled',
        sourceName: 'TCIA / IDC',
        datasetId: 'qin',
        version: '1.0.0',
        title: 'Controlled Imaging Dataset',
        description: '受限資料集',
        modality: 'dicom',
        tier: 'T1',
        licenseId: 'CC-BY-3.0',
        licenseUrl: '',
        citation: null,
        attribution: null,
        sourceUrl: 'https://portal.imaging.datacommons.cancer.gov/',
        sourceDoi: null,
        totalFiles: 0,
        totalBytes: 0,
        recordCount: 0,
        localFiles: 0,
        localStatus: 'not_downloaded',
        runColumns: [],
        records: [],
        downloadable: false,
        disabledReason: '受控影像需經 NCI CRDC／dbGaP 外部申請',
        sourceEnabled: false,
        sourceAccessMode: 'controlled',
        sourceHealth: 'unknown',
        sourceTermsStatus: 'unverified'
      }
    ]
  }
}

function makeJob(): DownloadJob {
  return {
    jobId: 'DL-0001',
    sourceKey: 'physionet/physionet-public',
    datasetId: 'eegmmidb',
    version: '1.0.0',
    status: 'queued',
    selection: ['S001/S001R08.edf', 'S002/S002R04.edf'],
    addedCompanionPaths: [],
    totalFiles: 2,
    totalBytes: 250,
    completedFiles: 0,
    downloadedBytes: 0,
    stagingDir: '/tmp/staging/DL-0001',
    materializationId: 'download:eegmmidb@1.0.0',
    error: null,
    createdAt: '2026-12-21T00:00:00Z',
    startedAt: null,
    finishedAt: null,
    updatedAt: '2026-12-21T00:00:00Z',
    items: []
  }
}

async function renderDownloads() {
  const mia = createMockMia()
  const catalog = makeCatalog()
  mia.api.downloads.catalog = vi.fn(async () => ({ ok: true as const, data: catalog }))
  let jobs: DownloadJob[] = []
  mia.api.downloads.listJobs = vi.fn(async () => ({ ok: true as const, data: jobs }))
  const job = makeJob()
  mia.api.downloads.createJob = vi.fn(async () => {
    jobs = [job]
    return { ok: true as const, data: job }
  })
  installMia(mia.api)
  render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  const nav = screen.getByRole('navigation', { name: '模組導覽' })
  fireEvent.click(within(nav).getByRole('button', { name: '資料下載' }))
  await screen.findByRole('button', { name: '開啟資料集 EEGMMIDB 1.0.0' })
  return { mia, catalog }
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

describe('Data downloads catalog UI', () => {
  it('filters datasets, selects subset matrix entries, and queues a download job', async () => {
    const { mia } = await renderDownloads()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    expect(within(aside).getByText('符合 2 個資料集')).toBeInTheDocument()
    const jobsPane = within(aside).getByRole('region', { name: '下載中心' })
    expect(within(jobsPane).getByText('目前沒有下載工作。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /下載中心/ })).not.toBeInTheDocument()

    // Search filters cards.
    const search = within(aside).getByRole('searchbox', { name: '搜尋可下載資料集' })
    fireEvent.change(search, { target: { value: 'openneuro-no-match' } })
    expect(await screen.findByRole('heading', { name: '找不到符合條件的資料集' })).toBeInTheDocument()
    fireEvent.change(search, { target: { value: 'eegmmidb' } })
    expect(await screen.findByRole('button', { name: '開啟資料集 EEGMMIDB 1.0.0' })).toBeInTheDocument()
    fireEvent.change(search, { target: { value: '' } })

    // Status filter shows restricted dataset only.
    fireEvent.change(within(aside).getByLabelText('下載狀態篩選'), { target: { value: 'restricted' } })
    expect(await screen.findByRole('button', { name: '開啟資料集 Controlled Imaging Dataset' })).toBeInTheDocument()
    fireEvent.change(within(aside).getByLabelText('下載狀態篩選'), { target: { value: 'all' } })

    // Open dataset detail and inspect side-pane before selection.
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    fireEvent.click(screen.getByRole('button', { name: '開啟資料集 EEGMMIDB 1.0.0' }))
    expect(
      await screen.findByRole('heading', { level: 2, name: 'EEGMMIDB 1.0.0' })
    ).toBeInTheDocument()
    expect(within(sidePane).getByText('10.13026/C28G6P')).toBeInTheDocument()
    expect(within(sidePane).getByText('R04、R08')).toBeInTheDocument()
    expect(document.querySelector('.downloads-entry-local')).toHaveTextContent('已在本機')

    // Local S001R04 checkbox is replaced by 已在本機 and cannot be selected.
    expect(screen.queryByRole('checkbox', { name: '選取下載 S001 R04' })).not.toBeInTheDocument()
    const first = screen.getByRole('checkbox', { name: '選取下載 S001 R08' })
    const second = screen.getByRole('checkbox', { name: '選取下載 S002 R04' })
    fireEvent.click(first)
    fireEvent.click(second)
    expect(document.querySelector('.downloads-selection-summary')).toHaveTextContent('已選 2 檔')
    expect(within(sidePane).getByText(/250 B/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '下載所選' }))
    await waitFor(() =>
      expect(mia.api.downloads.createJob).toHaveBeenCalledWith({
        sourceKey: 'physionet/physionet-public',
        datasetId: 'eegmmidb',
        version: '1.0.0',
        entryPaths: ['S001/S001R08.edf', 'S002/S002R04.edf']
      })
    )
    expect(await screen.findByText('已建立下載工作 DL-0001')).toBeInTheDocument()
    const updatedJobsPane = within(aside).getByRole('region', { name: '下載中心' })
    expect(within(updatedJobsPane).getByText('DL-0001')).toBeInTheDocument()
    expect(within(updatedJobsPane).getByText('等待中')).toBeInTheDocument()
    expect(within(updatedJobsPane).getByRole('status')).toHaveTextContent('進行中 1 個')

    // Download jobs pane is dedicated to the downloads aside, not a top-bar popup.
    fireEvent.click(screen.getByRole('button', { name: '資料庫' }))
    expect(screen.queryByRole('button', { name: /下載中心/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '下載中心' })).not.toBeInTheDocument()

    // Back to list and restricted dataset disables download.
    fireEvent.click(screen.getByRole('button', { name: '資料下載' }))
    fireEvent.click(await screen.findByRole('button', { name: '← 所有資料集' }))
    fireEvent.click(screen.getByRole('button', { name: '開啟資料集 Controlled Imaging Dataset' }))
    expect(await screen.findByText(/無法下載：受控影像需經 NCI CRDC／dbGaP 外部申請/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '下載所選' })).toBeDisabled()
  })

  it('keeps the main catalog in sync with provider, modality, license, and status filters', async () => {
    await renderDownloads()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    const main = screen.getByLabelText('資料下載模組')
    const providerFilter = within(aside).getByLabelText('Provider 篩選')
    const licenseFilter = within(aside).getByLabelText('授權篩選')
    const statusFilter = within(aside).getByLabelText('下載狀態篩選')

    // Provider filter updates the list to only the matching dataset.
    fireEvent.change(providerFilter, { target: { value: 'physionet' } })
    expect(within(aside).getByText('符合 1 個資料集')).toBeInTheDocument()
    expect(
      within(main).getByRole('button', { name: '開啟資料集 EEGMMIDB 1.0.0' })
    ).toBeInTheDocument()
    expect(
      within(main).queryByRole('button', { name: '開啟資料集 Controlled Imaging Dataset' })
    ).not.toBeInTheDocument()
    fireEvent.change(providerFilter, { target: { value: 'all' } })
    expect(within(aside).getByText('符合 2 個資料集')).toBeInTheDocument()

    // Modality tab updates the main list.
    fireEvent.click(within(aside).getByRole('button', { name: 'DICOM' }))
    expect(
      within(main).getByRole('button', { name: '開啟資料集 Controlled Imaging Dataset' })
    ).toBeInTheDocument()
    expect(
      within(main).queryByRole('button', { name: '開啟資料集 EEGMMIDB 1.0.0' })
    ).not.toBeInTheDocument()
    fireEvent.click(within(aside).getByRole('button', { name: 'EEG' }))
    expect(
      within(main).getByRole('button', { name: '開啟資料集 EEGMMIDB 1.0.0' })
    ).toBeInTheDocument()
    expect(
      within(main).queryByRole('button', { name: '開啟資料集 Controlled Imaging Dataset' })
    ).not.toBeInTheDocument()
    fireEvent.click(within(aside).getByRole('button', { name: '全部' }))

    // License filter updates the main list.
    fireEvent.change(licenseFilter, { target: { value: 'CC-BY-3.0' } })
    expect(
      within(main).getByRole('button', { name: '開啟資料集 Controlled Imaging Dataset' })
    ).toBeInTheDocument()
    expect(
      within(main).queryByRole('button', { name: '開啟資料集 EEGMMIDB 1.0.0' })
    ).not.toBeInTheDocument()
    fireEvent.change(licenseFilter, { target: { value: 'all' } })

    // Status filter updates the main list.
    fireEvent.change(statusFilter, { target: { value: 'partial' } })
    expect(
      within(main).getByRole('button', { name: '開啟資料集 EEGMMIDB 1.0.0' })
    ).toBeInTheDocument()
    expect(
      within(main).queryByRole('button', { name: '開啟資料集 Controlled Imaging Dataset' })
    ).not.toBeInTheDocument()
    fireEvent.change(statusFilter, { target: { value: 'restricted' } })
    expect(
      within(main).getByRole('button', { name: '開啟資料集 Controlled Imaging Dataset' })
    ).toBeInTheDocument()
    fireEvent.change(statusFilter, { target: { value: 'all' } })

    // Opening a dataset detail, then changing a filter, exits detail and
    // shows the filtered catalog while clearing the inspector selection.
    fireEvent.click(within(main).getByRole('button', { name: '開啟資料集 EEGMMIDB 1.0.0' }))
    expect(
      await within(main).findByRole('heading', { level: 2, name: 'EEGMMIDB 1.0.0' })
    ).toBeInTheDocument()
    expect(within(sidePane).getByText('已選未下載檔案')).toBeInTheDocument()

    fireEvent.change(statusFilter, { target: { value: 'restricted' } })
    expect(
      within(main).getByRole('button', { name: '開啟資料集 Controlled Imaging Dataset' })
    ).toBeInTheDocument()
    expect(
      within(main).queryByRole('heading', { level: 2, name: 'EEGMMIDB 1.0.0' })
    ).not.toBeInTheDocument()
    expect(within(sidePane).getByText('尚未選取資料集。')).toBeInTheDocument()

    // Clearing filters restores the full tree and both datasets.
    fireEvent.click(screen.getByRole('button', { name: '清除篩選' }))
    expect(within(aside).getByText('符合 2 個資料集')).toBeInTheDocument()
    expect(
      within(main).getByRole('button', { name: '開啟資料集 EEGMMIDB 1.0.0' })
    ).toBeInTheDocument()
    expect(
      within(main).getByRole('button', { name: '開啟資料集 Controlled Imaging Dataset' })
    ).toBeInTheDocument()
  })
})

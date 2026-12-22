// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  EegMetadata,
  EegSignalRequest,
  LibraryCatalog,
  LibraryCategory,
  LibraryPreviewKind,
  LibrarySourceFolder
} from '../../src/shared/types'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useDicomStore } from '../../src/renderer/src/store/dicom-store'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import { useEegWorkbenchStore } from '../../src/renderer/src/store/eeg-workbench-store'
import { useLibraryStore } from '../../src/renderer/src/store/library-store'
import { clickNav, renderHydratedApp } from './helpers/app'
import {
  createMockMia,
  defaultSnapshot,
  installCanvasMock,
  installMia,
  removeMia,
  sampleDicomMeta,
  sampleEegMeta,
  sampleEegSignal,
  samplePsd,
  setWindowWidth,
  uninstallCanvasMock,
  type MockCanvasContext,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

let mia: MockMiaController
let fns: Record<string, unknown>
let canvasMock: MockCanvasContext

function lastSignalCall(): EegSignalRequest | undefined {
  const spy = mia.api.eeg.signal as unknown as ReturnType<typeof vi.fn>
  return spy.mock.calls.at(-1)?.[0] as EegSignalRequest | undefined
}

function signalCallCount(): number {
  return (mia.api.eeg.signal as unknown as ReturnType<typeof vi.fn>).mock.calls.length
}

function labelsSinceLastClear(): string[] {
  const calls = canvasMock.calls
  let start = 0
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i]?.method === 'clearRect') {
      start = i
      break
    }
  }
  return calls
    .slice(start)
    .filter((c) => c.method === 'fillText')
    .map((c) => String(c.args[0]))
}

function summaryValue(root: HTMLElement, label: string): string | null {
  const dt = Array.from(root.querySelectorAll('dt')).find((el) => el.textContent === label)
  return dt?.nextElementSibling?.textContent ?? null
}

function pickerSource(params: {
  id: string
  datasetId: string
  title: string
  records: Array<{
    id: string
    label: string
    category: LibraryCategory
    files: Array<{
      id: string
      name: string
      category: LibraryCategory
      previewKind: LibraryPreviewKind
      localPath: string
      present?: boolean
    }>
  }>
}): LibrarySourceFolder {
  const version = params.id.split('@')[1] ?? '1.0.0'
  return {
    id: params.id,
    datasetId: params.datasetId,
    version,
    title: params.title,
    provider: 'Test Provider',
    sourceUrl: 'https://example.org',
    sourceDoi: null,
    licenseId: 'CC0-1.0',
    licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
    licenseAttribution: null,
    licenseCitation: null,
    tier: 'T1',
    modality: null,
    derived: false,
    origin: 'legacy-v1',
    sourceRegistryStatus: 'legacy_unregistered',
    approval: {
      present: true,
      manifestSha256: 'a'.repeat(64),
      approvalSha256: 'b'.repeat(64),
      reviewedAt: null,
      reviewNote: null,
      approvedFor: {}
    },
    materialization: {
      id: `legacy:${params.id}`,
      status: 'available',
      health: 'unverified',
      rawPath: `/tmp/raw/${params.datasetId}/${version}`,
      lockfilePath: `/tmp/lock/${params.datasetId}/${version}.json`,
      lockfileModifiedAt: null,
      fileCount: params.records.reduce((sum, record) => sum + record.files.length, 0),
      totalBytes: 100,
      migratedAt: '2026-12-21T00:00:00Z'
    },
    records: params.records.map((record) => ({
      id: record.id,
      label: record.label,
      secondaryLabel: '',
      category: record.category,
      derived: false,
      files: record.files.map((file) => ({
        id: file.id,
        relativePath: `${record.label}/${file.name}`,
        name: file.name,
        category: file.category,
        previewKind: file.previewKind,
        role: 'primary' as const,
        format: file.name.split('.').pop()?.toUpperCase() ?? 'FILE',
        sizeBytes: 100,
        actualSha256: 'c'.repeat(64),
        sourceSha256: null,
        present: file.present ?? true,
        sizeMatches: true,
        localPath: file.localPath,
        createdAt: null,
        modifiedAt: null
      }))
    })),
    activity: [],
    lineage: { upstream: [], downstream: [] }
  }
}

function pickerCatalog(): LibraryCatalog {
  return {
    generatedAt: '2026-12-21T00:00:00Z',
    workspaceRoot: '/tmp/mia',
    dataRoot: '/tmp/mia/var/mia-data',
    registryPath: '/tmp/mia/var/mia-data/registry/registry.sqlite3',
    warnings: [],
    sources: [
      pickerSource({
        id: 'eegmmidb@1.0.0',
        datasetId: 'eegmmidb',
        title: 'EEGMMIDB',
        records: [
          {
            id: 'eegmmidb@1.0.0:S001',
            label: 'S001',
            category: 'eeg',
            files: [
              {
                id: 'eegmmidb@1.0.0:S001/S001R04.edf',
                name: 'S001R04.edf',
                category: 'eeg',
                previewKind: 'eeg',
                localPath: '/tmp/mia/var/mia-data/raw/eegmmidb/1.0.0/S001/S001R04.edf'
              }
            ]
          },
          {
            id: 'eegmmidb@1.0.0:S002',
            label: 'S002',
            category: 'eeg',
            files: [
              {
                id: 'eegmmidb@1.0.0:S002/S002R04.edf',
                name: 'S002R04.edf',
                category: 'eeg',
                previewKind: 'eeg',
                localPath: '/tmp/mia/var/mia-data/raw/eegmmidb/1.0.0/S002/S002R04.edf'
              }
            ]
          }
        ]
      }),
      pickerSource({
        id: 't0-pacs-demo@1.0.0',
        datasetId: 't0-pacs-demo',
        title: 'T0 PACS Demo',
        records: [
          {
            id: 't0-pacs-demo@1.0.0:cr/chest',
            label: 'cr/chest',
            category: 'dicom',
            files: [
              {
                id: 't0-pacs-demo@1.0.0:cr/chest/instance-01.dcm',
                name: 'instance-01.dcm',
                category: 'dicom',
                previewKind: 'dicom',
                localPath:
                  '/tmp/mia/var/mia-data/raw/t0-pacs-demo/1.0.0/dicom/cr/chest/series-01/instance-01.dcm'
              }
            ]
          }
        ]
      }),
      pickerSource({
        id: 'notes@1.0.0',
        datasetId: 'notes',
        title: 'Document Notes',
        records: [
          {
            id: 'notes@1.0.0:notes',
            label: 'notes',
            category: 'table',
            files: [
              {
                id: 'notes@1.0.0:notes/info.json',
                name: 'info.json',
                category: 'table',
                previewKind: 'json',
                localPath: '/tmp/mia/var/mia-data/raw/notes/1.0.0/notes/info.json'
              }
            ]
          }
        ]
      })
    ]
  }
}

function install(windowSec = 10, loadMap?: Record<string, EegMetadata | 'error'>) {
  const snapshot = defaultSnapshot()
  snapshot.settings.eegDefaultWindowSec = windowSec
  mia = createMockMia({ snapshot })
  fns = (mia.api as unknown as { __renderFns: Record<string, unknown> }).__renderFns
  if (loadMap) {
    fns.eegLoad = async (path: string) => {
      const entry = loadMap[path]
      if (!entry || entry === 'error') {
        return { ok: false as const, error: { code: 'LOAD_FAILED', message: '模擬損毀檔案' } }
      }
      return { ok: true as const, data: entry }
    }
  }
  installMia(mia.api)
}

async function renderEeg() {
  await renderHydratedApp()
  clickNav('EEG')
  const main = document.querySelector('[data-module="eeg"]') as HTMLElement
  const aside = document.querySelector('aside.module-aside') as HTMLElement
  const sidePane = document.querySelector('aside.side-pane') as HTMLElement
  await waitFor(() => expect(main).not.toHaveAttribute('hidden'))
  return { main, aside, sidePane }
}

async function openFile(meta: EegMetadata, options: { useMap?: boolean } = {}) {
  const ctx = await renderEeg()
  if (!options.useMap) {
    fns.eegLoad = async (path: string) => ({
      ok: true as const,
      data: { ...meta, path, name: path.split('/').pop() ?? meta.name }
    })
  }
  mia.eegPickPath = meta.path
  const loadBefore = (mia.api.eeg.load as unknown as ReturnType<typeof vi.fn>).mock.calls.length
  fireEvent.click(within(ctx.main).getByRole('button', { name: '開啟 EEG 檔案' }))
  await waitFor(() => {
    const calls = (mia.api.eeg.load as unknown as ReturnType<typeof vi.fn>).mock.calls.length
    expect(calls).toBeGreaterThan(loadBefore)
  })
  await waitFor(() => expect(useEegStore.getState().activeFileId).toBe(meta.fileId))
  await waitFor(() => expect(within(ctx.main).getByRole('region', { name: 'EEG 波形檢視器' })).toBeInTheDocument())
  return ctx
}

const CHANNEL_NAMES = new Set(['Fz', 'Cz', 'Pz', 'O1', 'O2'])
function channelLabelsSinceLastClear(): string[] {
  return labelsSinceLastClear().filter((t) => CHANNEL_NAMES.has(t))
}

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  canvasMock = installCanvasMock()
  fns = {}
  Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true, writable: true })
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
})

describe('EEG opening, waveform canvas & metadata', () => {
  it('shows empty guidance and opens a file via the main button', async () => {
    install()
    const { main, aside } = await renderEeg()
    expect(within(main).getByRole('heading', { name: '尚未開啟 EEG 檔案' })).toBeInTheDocument()
    expect(within(aside).getByText(/尚未開啟 EEG 檔案/)).toBeInTheDocument()

    // Cancel in the picker does nothing.
    fireEvent.click(within(main).getByRole('button', { name: '開啟 EEG 檔案' }))
    await waitFor(() => expect(mia.api.eeg.pickFile).toHaveBeenCalledTimes(1))
    expect(useEegStore.getState().files).toHaveLength(0)
  })

  it('shows the default data root and loads the T0 synthetic EEG sample', async () => {
    install()
    const meta = sampleEegMeta()
    const samplePath = '/workspace/mia/var/mia-data/raw/t0-synthetic-demo/1.0.0/eeg/synthetic_t0.edf'
    fns.eegLoad = async (path: string) => ({
      ok: true as const,
      data: { ...meta, path, name: path.split('/').pop() ?? meta.name }
    })
    const { main, aside } = await renderEeg()
    expect(await within(main).findByText(`預設資料位置：/workspace/mia/var/mia-data`)).toBeInTheDocument()
    expect(await within(aside).findByText(samplePath)).toBeInTheDocument()
    fireEvent.click(within(main).getByRole('button', { name: '載入 T0 合成 EEG' }))
    await waitFor(() =>
      expect(mia.api.eeg.load).toHaveBeenCalledWith(samplePath)
    )
    await waitFor(() =>
      expect(within(main).getByRole('region', { name: 'EEG 波形檢視器' })).toBeInTheDocument()
    )
  })

  it('loads an EDF file, draws channels on canvas, shows metadata and requests PSD for the selected channel', async () => {
    install(10)
    const meta = sampleEegMeta()
    const { main, aside, sidePane } = await openFile(meta)

    await waitFor(() => expect(mia.api.eeg.signal).toHaveBeenCalled())
    expect(lastSignalCall()).toEqual({
      fileId: 'f1',
      channels: ['Fz', 'Cz', 'Pz'],
      t0: 0,
      t1: 10,
      widthPx: 800
    })

    // Canvas backing store matches width × rows and labels all channels + events.
    const canvas = within(main).getByRole('img', { name: 'EEG 波形畫布' }) as HTMLCanvasElement
    expect(canvas.width).toBe(800)
    expect(canvas.height).toBe(3 * 64 + 16)
    expect(canvas.style.width).toBe('800px')
    expect(canvas.style.height).toBe(`${3 * 64 + 16}px`)
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['Fz', 'Cz', 'Pz']))
    const labels = labelsSinceLastClear()
    expect(labels).toContain('blink')
    expect(labels).toContain('stim')
    expect(labels).toContain('marker')

    // File list and channel list in aside.
    const fileRow = within(aside).getByRole('button', { name: /sub-01_task\.edf/ })
    expect(fileRow).toHaveAttribute('aria-current', 'true')
    for (const name of ['Fz', 'Cz', 'Pz']) {
      expect(within(aside).getByLabelText(`顯示通道 ${name}`)).toBeChecked()
    }
    expect(within(aside).getAllByText('eeg · µV').length).toBe(3)

    // Recording metadata and engine status in side pane.
    expect(summaryValue(sidePane, '檔名')).toBe('sub-01_task.edf')
    expect(summaryValue(sidePane, '格式')).toBe('EDF')
    expect(summaryValue(sidePane, '取樣率')).toBe('256 Hz')
    expect(summaryValue(sidePane, '通道數')).toBe('3')
    expect(summaryValue(sidePane, '訊號長度')).toBe('10.00 秒')
    expect(summaryValue(sidePane, '記錄起始時間')).toBe('2026-01-15T08:30:00+00:00')
    expect(summaryValue(sidePane, '高通濾波')).toBe('0.1 Hz')
    expect(summaryValue(sidePane, '低通濾波')).toBe('75 Hz')
    expect(summaryValue(sidePane, '註記數量')).toBe('3')
    expect(within(sidePane).getByText('未啟動')).toBeInTheDocument()

    // Selected channel info & PSD chart with peak frequency.
    expect(summaryValue(sidePane, '名稱')).toBe('Fz')
    expect(summaryValue(sidePane, '類型')).toBe('eeg')
    expect(summaryValue(sidePane, '單位')).toBe('µV')
    await waitFor(() => expect(within(sidePane).getByRole('img', { name: /功率譜密度圖/ })).toBeInTheDocument())
    expect(sidePane.querySelector('.psd-summary')?.textContent).toContain('峰值頻率：10.00 Hz')
    expect(mia.api.eeg.psd).toHaveBeenCalledWith('f1', 'Fz')
  })

  it('scales the canvas backing store by devicePixelRatio', async () => {
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true, writable: true })
    install(10)
    const { main } = await openFile(sampleEegMeta())
    const canvas = within(main).getByRole('img', { name: 'EEG 波形畫布' }) as HTMLCanvasElement
    expect(canvas.width).toBe(1600)
    expect(canvas.height).toBe((3 * 64 + 16) * 2)
    expect(canvas.style.width).toBe('800px')
    expect(canvas.style.height).toBe(`${3 * 64 + 16}px`)
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['Fz', 'Cz', 'Pz']))
  })

  it('switches between multiple loaded files, keeps the current file on failure, and accepts drops', async () => {
    const f1 = sampleEegMeta({ fileId: 'f1', path: '/data/a.edf', name: 'a.edf', durationSec: 10 })
    const f2 = sampleEegMeta({
      fileId: 'f2',
      path: '/data/b.bdf',
      name: 'b.bdf',
      format: 'BDF',
      durationSec: 20,
      channels: [
        { name: 'O1', type: 'eeg', unit: 'µV' },
        { name: 'O2', type: 'seeg', unit: 'mV' }
      ],
      annotations: [],
      nAnnotations: 0
    })
    const f3 = sampleEegMeta({ fileId: 'f3', path: '/drop/drop.edf', name: 'drop.edf', durationSec: 10 })
    install(5, { '/data/a.edf': f1, '/data/b.bdf': f2, '/data/bad.edf': 'error', '/drop/drop.edf': f3 })
    const { main, aside, sidePane } = await openFile(f1, { useMap: true })

    // Open a second file from the aside button.
    mia.eegPickPath = '/data/b.bdf'
    fireEvent.click(within(aside).getByRole('button', { name: '開啟 EEG 檔案' }))
    await waitFor(() => expect(useEegStore.getState().activeFileId).toBe('f2'))
    await waitFor(() => expect(mia.api.eeg.signal).toHaveBeenLastCalledWith({
      fileId: 'f2',
      channels: ['O1', 'O2'],
      t0: 0,
      t1: 5,
      widthPx: 800
    }))
    expect(summaryValue(sidePane, '檔名')).toBe('b.bdf')
    expect(summaryValue(sidePane, '格式')).toBe('BDF')
    expect(sidePane.textContent).toContain('無事件')
    expect(within(aside).getByRole('button', { name: /a\.edf/ })).toBeInTheDocument()
    expect(within(aside).getByRole('button', { name: /b\.bdf/ })).toHaveAttribute('aria-current', 'true')
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['O1', 'O2']))

    // Switch back to the first file by clicking it in the aside list.
    fireEvent.click(within(aside).getByRole('button', { name: /a\.edf/ }))
    await waitFor(() => expect(useEegStore.getState().activeFileId).toBe('f1'))
    expect(summaryValue(sidePane, '檔名')).toBe('a.edf')
    await waitFor(() => expect(mia.api.eeg.signal).toHaveBeenLastCalledWith(expect.objectContaining({ fileId: 'f1', channels: ['Fz', 'Cz', 'Pz'] })))
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['Fz', 'Cz', 'Pz']))

    // Switch to f2, then attempt to open a corrupt file: error shown, f2 stays active.
    fireEvent.click(within(aside).getByRole('button', { name: /b\.bdf/ }))
    await waitFor(() => expect(useEegStore.getState().activeFileId).toBe('f2'))
    const signalCallsBeforeFail = signalCallCount()
    const statusCallsBefore = (mia.api.eeg.getStatus as unknown as ReturnType<typeof vi.fn>).mock.calls.length
    mia.eegPickPath = '/data/bad.edf'
    fireEvent.click(within(aside).getByRole('button', { name: '開啟 EEG 檔案' }))
    await waitFor(() => expect(within(aside).getByRole('alert')).toHaveTextContent('開啟失敗：模擬損毀檔案'))
    expect(useEegStore.getState().activeFileId).toBe('f2')
    expect(useEegStore.getState().files).toHaveLength(2)
    expect(summaryValue(sidePane, '檔名')).toBe('b.bdf')
    expect(signalCallCount()).toBe(signalCallsBeforeFail)
    expect((mia.api.eeg.getStatus as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(statusCallsBefore)
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['O1', 'O2']))

    // Dropping an EEG file onto the module loads it.
    const moduleEl = main.querySelector('.eeg-module') as HTMLElement
    const dropped = new File(['x'], 'drop.edf')
    Object.defineProperty(dropped, 'path', { value: '/drop/drop.edf' })
    fireEvent.drop(moduleEl, { dataTransfer: { files: [dropped] } })
    await waitFor(() => expect(mia.api.eeg.load).toHaveBeenCalledWith('/drop/drop.edf'))
    await waitFor(() => expect(useEegStore.getState().activeFileId).toBe('f3'))
    expect(summaryValue(sidePane, '檔名')).toBe('drop.edf')
  })
})

describe('EEG channel controls & PSD', () => {
  it('excludes hidden channels, hides/shows all with overlay, and updates canvas rows', async () => {
    install(10)
    const { main, aside } = await openFile(sampleEegMeta())
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['Fz', 'Cz', 'Pz']))

    // Hide Fz.
    fireEvent.click(within(aside).getByLabelText('顯示通道 Fz'))
    await waitFor(() =>
      expect(mia.api.eeg.signal).toHaveBeenLastCalledWith(expect.objectContaining({ channels: ['Cz', 'Pz'] }))
    )
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['Cz', 'Pz']))
    expect(within(aside).getByLabelText('顯示通道 Fz')).not.toBeChecked()

    // Hide all.
    fireEvent.click(within(aside).getByRole('button', { name: '全部隱藏' }))
    await waitFor(() =>
      expect(within(main).getByText(/沒有可見的通道/)).toBeInTheDocument()
    )
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual([]))
    const callsAfterHideAll = signalCallCount()
    expect(useEegStore.getState().signal).toBeNull()
    expect(within(aside).getByLabelText('顯示通道 Fz')).not.toBeChecked()
    expect(within(aside).getByLabelText('顯示通道 Cz')).not.toBeChecked()

    // Show all restores every channel and requests signal again.
    fireEvent.click(within(aside).getByRole('button', { name: '全部顯示' }))
    await waitFor(() =>
      expect(mia.api.eeg.signal).toHaveBeenLastCalledWith(expect.objectContaining({ channels: ['Fz', 'Cz', 'Pz'] }))
    )
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['Fz', 'Cz', 'Pz']))
    expect(within(main).queryByText(/沒有可見的通道/)).not.toBeInTheDocument()
    expect(signalCallCount()).toBeGreaterThan(callsAfterHideAll)
  })

  it('selects channels, recomputes PSD, and keeps the waveform usable when PSD fails', async () => {
    install(10)
    fns.eegPsd = vi.fn(async (fileId: string, channel: string) => ({
      ok: true as const,
      data: samplePsd(fileId, channel, channel === 'Cz' ? 8 : channel === 'Pz' ? 12 : 6)
    }))
    const { main, aside, sidePane } = await openFile(sampleEegMeta())

    await waitFor(() => expect(sidePane.querySelector('.psd-summary')?.textContent).toContain('峰值頻率：6.00 Hz'))

    // Select Cz.
    fireEvent.click(within(aside).getByRole('button', { name: /Cz/ }))
    await waitFor(() => expect(mia.api.eeg.psd).toHaveBeenLastCalledWith('f1', 'Cz'))
    expect(within(aside).getByRole('button', { name: /Cz/ })).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(sidePane.querySelector('.psd-summary')?.textContent).toContain('峰值頻率：8.00 Hz'))
    expect(summaryValue(sidePane, '名稱')).toBe('Cz')

    // Switch to Pz -> recompute.
    fireEvent.click(within(aside).getByRole('button', { name: /Pz/ }))
    await waitFor(() => expect(sidePane.querySelector('.psd-summary')?.textContent).toContain('峰值頻率：12.00 Hz'))
    expect(mia.api.eeg.psd).toHaveBeenCalledTimes(3)

    // PSD failure is shown as an error but the waveform and controls keep working.
    fns.eegPsd = async () => ({
      ok: false as const,
      error: { code: 'PSD_FAILED', message: 'Welch 計算失敗' }
    })
    fireEvent.click(within(aside).getByRole('button', { name: /Fz/ }))
    await waitFor(() => expect(within(sidePane).getByRole('alert')).toHaveTextContent('頻譜計算失敗：Welch 計算失敗'))
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['Fz', 'Cz', 'Pz']))
    const viewer = within(main).getByRole('region', { name: 'EEG 波形檢視器' })
    expect(viewer).toBeInTheDocument()

    // Timeline control still changes the requested signal range.
    fireEvent.change(within(main).getByLabelText('視窗長度（秒）'), { target: { value: '4' } })
    await waitFor(() =>
      expect(mia.api.eeg.signal).toHaveBeenLastCalledWith(expect.objectContaining({ t0: 0, t1: 4 }))
    )
    // Modality/domain info of selected channel present.
    expect(summaryValue(sidePane, '類型')).toBe('eeg')
    expect(summaryValue(sidePane, '單位')).toBe('µV')
  })

  it('changes the amplitude scale slider and redraws while showing the numeric value', async () => {
    install(10)
    const { main } = await openFile(sampleEegMeta())
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['Fz', 'Cz', 'Pz']))
    const slider = within(main).getByLabelText('振幅刻度')
    expect(slider).toHaveAttribute('type', 'range')
    expect(slider).toHaveAttribute('min', '10')
    expect(slider).toHaveAttribute('max', '500')
    expect(slider).toHaveValue('20')
    expect(within(main).getByLabelText('目前振幅刻度')).toHaveTextContent('20 µV')
    expect(within(main).getByText(/振幅刻度：20 µV/)).toBeInTheDocument()
    const drawCallsBefore = canvasMock.calls.filter((c) => c.method === 'clearRect').length
    fireEvent.change(slider, { target: { value: '50' } })
    await waitFor(() => expect(within(main).getByText(/振幅刻度：50 µV/)).toBeInTheDocument())
    expect(slider).toHaveValue('50')
    expect(within(main).getByLabelText('目前振幅刻度')).toHaveTextContent('50 µV')
    await waitFor(() =>
      expect(canvasMock.calls.filter((c) => c.method === 'clearRect').length).toBeGreaterThan(drawCallsBefore)
    )
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['Fz', 'Cz', 'Pz']))
  })

  it('resizes every channel row together by dragging a row boundary or using the row height slider', async () => {
    install(10)
    const { main } = await openFile(sampleEegMeta())
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['Fz', 'Cz', 'Pz']))
    const canvas = within(main).getByRole('img', { name: 'EEG 波形畫布' })
    expect(canvas.style.height).toBe(`${3 * 64 + 16}px`)
    expect(within(main).getByText(/每列 64px/)).toBeInTheDocument()

    const signalCallsBefore = signalCallCount()
    // The separator between rows 1 and 2 sits at topPadding (8) + rowHeight (64).
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 72, pointerId: 1 })
    expect(canvas).toHaveClass('row-hover')
    fireEvent.pointerDown(canvas, { button: 0, clientX: 300, clientY: 72, pointerId: 1 })
    expect(canvas).toHaveClass('resizing')
    expect(canvas).not.toHaveClass('dragging')
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 92, pointerId: 1 })
    await waitFor(() => expect(within(main).getByText(/每列 84px/)).toBeInTheDocument())
    expect(canvas.style.height).toBe(`${3 * 84 + 16}px`)
    expect(useEegStore.getState().rowHeight).toBe(84)
    // Resizing rows must not pan the time axis or refetch the signal.
    expect(signalCallCount()).toBe(signalCallsBefore)
    expect(lastSignalCall()).toMatchObject({ t0: 0, t1: 10 })

    // Clamps to the minimum and maximum row height while dragging.
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: -1000, pointerId: 1 })
    await waitFor(() => expect(canvas.style.height).toBe(`${3 * 24 + 16}px`))
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 1000, pointerId: 1 })
    await waitFor(() => expect(canvas.style.height).toBe(`${3 * 160 + 16}px`))
    expect(within(main).getByText(/每列 160px/)).toBeInTheDocument()
    fireEvent.pointerUp(canvas, { clientX: 300, clientY: 1000, pointerId: 1 })
    expect(canvas).not.toHaveClass('resizing')

    const slider = within(main).getByLabelText('通道列高')
    expect(slider).toHaveAttribute('type', 'range')
    expect(slider).toHaveAttribute('min', '24')
    expect(slider).toHaveAttribute('max', '160')
    expect(slider).toHaveValue('160')
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 20, pointerId: 1 })
    expect(canvas).not.toHaveClass('row-hover')

    const clearsBefore = canvasMock.calls.filter((c) => c.method === 'clearRect').length
    fireEvent.change(slider, { target: { value: '48' } })
    await waitFor(() => expect(within(main).getByText(/每列 48px/)).toBeInTheDocument())
    expect(slider).toHaveValue('48')
    expect(within(main).getByLabelText('目前通道列高')).toHaveTextContent('48 px')
    expect(canvas.style.height).toBe(`${3 * 48 + 16}px`)
    expect(useEegStore.getState().rowHeight).toBe(48)
    await waitFor(() =>
      expect(canvasMock.calls.filter((c) => c.method === 'clearRect').length).toBeGreaterThan(clearsBefore)
    )
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['Fz', 'Cz', 'Pz']))
  })
})

describe('EEG timeline, annotations & engine status', () => {
  it('navigates and zooms the time window via controls and keyboard with clamping at boundaries', async () => {
    install(5)
    const { main } = await openFile(sampleEegMeta({ durationSec: 10 }))
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 0, t1: 5 }))
    expect(within(main).getByText(/目前範圍：0\.00 – 5\.00 秒 \/ 總長 10\.00 秒/)).toBeInTheDocument()

    // Window length input: 4s.
    const windowInput = within(main).getByLabelText('視窗長度（秒）')
    fireEvent.change(windowInput, { target: { value: '4' } })
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 0, t1: 4 }))
    expect(within(main).getByText(/目前範圍：0\.00 – 4\.00 秒/)).toBeInTheDocument()

    // Below minimum clamps to 0.25s; above maximum clamps to recording duration (10s).
    fireEvent.change(windowInput, { target: { value: '0.2' } })
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 0, t1: 0.25 }))
    expect(windowInput).toHaveValue(0.25)
    fireEvent.change(windowInput, { target: { value: '99' } })
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 0, t1: 10 }))
    expect(windowInput).toHaveValue(10)
    expect(within(main).getByText(/目前範圍：0\.00 – 10\.00 秒/)).toBeInTheDocument()

    // Back to a 4s window, then move the position slider.
    fireEvent.change(windowInput, { target: { value: '4' } })
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 0, t1: 4 }))
    const positionSlider = within(main).getByLabelText('時間位置滑桿')
    fireEvent.change(positionSlider, { target: { value: '5' } })
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 5, t1: 9 }))
    expect(within(main).getByText(/目前範圍：5\.00 – 9\.00 秒/)).toBeInTheDocument()

    // Jump to end and start.
    fireEvent.click(within(main).getByRole('button', { name: '結尾' }))
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 6, t1: 10 }))
    expect(within(main).getByText(/目前範圍：6\.00 – 10\.00 秒/)).toBeInTheDocument()
    fireEvent.click(within(main).getByRole('button', { name: '開頭' }))
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 0, t1: 4 }))

    // Keyboard: ArrowRight/ArrowLeft pan by 10% of the window; +/- zoom.
    const viewer = within(main).getByRole('region', { name: 'EEG 波形檢視器' })
    viewer.focus()
    fireEvent.keyDown(viewer, { key: 'ArrowRight' })
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 0.4, t1: 4.4 }))
    fireEvent.keyDown(viewer, { key: 'ArrowLeft' })
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 0, t1: 4 }))

    fireEvent.keyDown(viewer, { key: '+' })
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 0, t1: 3.2 }))
    expect(within(main).getByText(/目前範圍：0\.00 – 3\.20 秒/)).toBeInTheDocument()
    fireEvent.keyDown(viewer, { key: '-' })
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 0, t1: 4 }))

    // At the end of the recording, panning right does not move past the boundary.
    fireEvent.click(within(main).getByRole('button', { name: '結尾' }))
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 6, t1: 10 }))
    fireEvent.keyDown(viewer, { key: 'ArrowRight' })
    expect(within(main).getByText(/目前範圍：6\.00 – 10\.00 秒/)).toBeInTheDocument()
    // Zooming in at the end shrinks the window while keeping it clamped inside the recording.
    fireEvent.keyDown(viewer, { key: '+' })
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 6, t1: 9.2 }))
    expect(within(main).getByText(/目前範圍：6\.00 – 9\.20 秒/)).toBeInTheDocument()

    // Zoom out repeatedly clamps window length to the recording duration.
    for (let i = 0; i < 8; i++) fireEvent.keyDown(viewer, { key: '-' })
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 0, t1: 10 }))
    expect(within(main).getByText(/目前範圍：0\.00 – 10\.00 秒/)).toBeInTheDocument()
  })

  it('keeps zoom, jump, pan and window slider functional on a one-second recording', async () => {
    install(10)
    const meta = sampleEegMeta({
      durationSec: 1,
      sfreq: 16,
      nChannels: 1,
      channels: [{ name: 'EEG1', type: 'eeg', unit: 'µV' }],
      annotations: [],
      nAnnotations: 0
    })
    const { main } = await openFile(meta)
    const windowInput = within(main).getByLabelText('視窗長度（秒）')
    const windowSlider = within(main).getByLabelText('視窗長度滑桿')
    expect(windowInput).toHaveAttribute('min', '0.25')
    expect(windowInput).toHaveAttribute('max', '1')
    expect(windowInput).toHaveValue(1)
    expect(windowSlider).toHaveAttribute('min', '0.25')
    expect(windowSlider).toHaveAttribute('max', '1')
    expect(within(main).getByText(/目前範圍：0\.00 – 1\.00 秒 \/ 總長 1\.00 秒/)).toBeInTheDocument()

    fireEvent.click(within(main).getByRole('button', { name: '放大' }))
    await waitFor(() => {
      expect(lastSignalCall()?.t0).toBeCloseTo(0, 5)
      expect(lastSignalCall()?.t1).toBeCloseTo(0.8, 5)
    })
    expect(windowInput).toHaveValue(0.8)
    expect(within(main).getByText(/目前範圍：0\.00 – 0\.80 秒/)).toBeInTheDocument()

    fireEvent.click(within(main).getByRole('button', { name: '結尾' }))
    await waitFor(() => {
      expect(lastSignalCall()?.t0).toBeCloseTo(0.2, 5)
      expect(lastSignalCall()?.t1).toBeCloseTo(1, 5)
    })
    expect(within(main).getByText(/目前範圍：0\.20 – 1\.00 秒/)).toBeInTheDocument()

    fireEvent.click(within(main).getByRole('button', { name: '開頭' }))
    await waitFor(() => expect(lastSignalCall()?.t0).toBeCloseTo(0, 5))

    fireEvent.click(within(main).getByRole('button', { name: '向右平移' }))
    await waitFor(() => expect(lastSignalCall()?.t0).toBeCloseTo(0.08, 5))
    expect(within(main).getByText(/目前範圍：0\.08 – 0\.88 秒/)).toBeInTheDocument()

    fireEvent.click(within(main).getByRole('button', { name: '縮小' }))
    await waitFor(() => {
      expect(lastSignalCall()?.t0).toBeCloseTo(0, 5)
      expect(lastSignalCall()?.t1).toBeCloseTo(1, 5)
    })

    fireEvent.change(windowSlider, { target: { value: '0.25' } })
    await waitFor(() => {
      expect(lastSignalCall()?.t0).toBeCloseTo(0, 5)
      expect(lastSignalCall()?.t1).toBeCloseTo(0.25, 5)
    })
    expect(windowInput).toHaveValue(0.25)

    const positionSlider = within(main).getByLabelText('時間位置滑桿')
    expect(positionSlider).toHaveAttribute('max', '0.75')
    fireEvent.change(positionSlider, { target: { value: '0.5' } })
    await waitFor(() => {
      expect(lastSignalCall()?.t0).toBeCloseTo(0.5, 5)
      expect(lastSignalCall()?.t1).toBeCloseTo(0.75, 5)
    })
    expect(within(main).getByText(/目前範圍：0\.50 – 0\.75 秒/)).toBeInTheDocument()
  })

  it('pans the waveform by dragging horizontally on the canvas', async () => {
    install(4)
    const { main } = await openFile(sampleEegMeta({ durationSec: 10 }))
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 0, t1: 4 }))
    const canvas = within(main).getByRole('img', { name: 'EEG 波形畫布' })
    expect(canvas.style.width).toBe('800px')

    // Dragging 200px left on an 800px-wide canvas shifts a 4s window by 1s forward.
    fireEvent.pointerDown(canvas, { button: 0, clientX: 400, pointerId: 1 })
    expect(canvas).toHaveClass('dragging')
    fireEvent.pointerMove(canvas, { clientX: 200, pointerId: 1 })
    await waitFor(() => {
      expect(lastSignalCall()?.t0).toBeCloseTo(1, 5)
      expect(lastSignalCall()?.t1).toBeCloseTo(5, 5)
    })
    expect(within(main).getByText(/目前範圍：1\.00 – 5\.00 秒/)).toBeInTheDocument()

    // Clamps at the recording end and start while dragging.
    fireEvent.pointerMove(canvas, { clientX: -2000, pointerId: 1 })
    await waitFor(() => expect(lastSignalCall()?.t0).toBeCloseTo(6, 5))
    fireEvent.pointerMove(canvas, { clientX: 400, pointerId: 1 })
    await waitFor(() => expect(lastSignalCall()?.t0).toBeCloseTo(0, 5))
    fireEvent.pointerMove(canvas, { clientX: 300, pointerId: 1 })
    await waitFor(() => expect(lastSignalCall()?.t0).toBeCloseTo(0.5, 5))

    fireEvent.pointerUp(canvas, { clientX: 300, pointerId: 1 })
    expect(canvas).not.toHaveClass('dragging')
    fireEvent.pointerMove(canvas, { clientX: 0, pointerId: 1 })
    await waitFor(() => expect(lastSignalCall()?.t0).toBeCloseTo(0.5, 5))
  })

  it('lists annotations sorted by onset, draws event markers and jumps to clicked events', async () => {
    install(5)
    const meta = sampleEegMeta({
      annotations: [
        { onset: 9, duration: 0, description: 'marker' },
        { onset: 1, duration: 0.2, description: 'blink' },
        { onset: 5.5, duration: 0.5, description: 'stim' }
      ]
    })
    const { main, sidePane } = await openFile(meta)
    await waitFor(() => expect(channelLabelsSinceLastClear()).toEqual(['Fz', 'Cz', 'Pz']))
    // Only blink (1s) falls inside 0–5s window.
    expect(labelsSinceLastClear()).toContain('blink')
    expect(labelsSinceLastClear()).not.toContain('stim')
    expect(labelsSinceLastClear()).not.toContain('marker')

    const annotationButtons = within(sidePane).getAllByRole('button', { name: /秒/ })
    expect(annotationButtons).toHaveLength(3)
    expect(annotationButtons[0]).toHaveTextContent('1.00 秒')
    expect(annotationButtons[0]).toHaveTextContent('blink')
    expect(annotationButtons[0]).toHaveTextContent('持續 0.20 秒')
    expect(annotationButtons[1]).toHaveTextContent('5.50 秒')
    expect(annotationButtons[1]).toHaveTextContent('stim')
    expect(annotationButtons[2]).toHaveTextContent('9.00 秒')
    expect(annotationButtons[2]).toHaveTextContent('marker')

    // Clicking the marker at 9s moves the window to include it (clamped at recording end).
    fireEvent.click(annotationButtons[2] as HTMLElement)
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 5, t1: 10 }))
    expect(within(main).getByText(/目前範圍：5\.00 – 10\.00 秒/)).toBeInTheDocument()
    await waitFor(() => expect(labelsSinceLastClear()).toContain('marker'))
    expect(labelsSinceLastClear()).toContain('stim')
    expect(labelsSinceLastClear()).not.toContain('blink')

    // Clicking blink jumps back to the start.
    fireEvent.click(within(sidePane).getAllByRole('button', { name: /秒/ })[0] as HTMLElement)
    await waitFor(() => expect(lastSignalCall()).toMatchObject({ t0: 0, t1: 5 }))
    await waitFor(() => expect(labelsSinceLastClear()).toContain('blink'))
  })

  it('shows 無事件 when the file has no annotations', async () => {
    install(10)
    const { sidePane } = await openFile(sampleEegMeta({ annotations: [], nAnnotations: 0 }))
    await waitFor(() => expect(within(sidePane).getByText('無事件')).toBeInTheDocument())
  })

  it('renders engine status updates from bridge events in the side pane', async () => {
    install(10)
    mia.engineStatus = {
      state: 'ready',
      mneVersion: '1.13.2',
      pythonVersion: '3.12.16',
      pythonPath: '/project/.venv/bin/python',
      resolvedFrom: '.venv'
    }
    const { sidePane } = await openFile(sampleEegMeta())
    await waitFor(() => expect(within(sidePane).getByText('就緒')).toBeInTheDocument())
    expect(within(sidePane).getByText(/MNE 1\.13\.2/)).toBeInTheDocument()
    expect(sidePane.textContent).toContain('/project/.venv/bin/python（專案 .venv）')

    act(() => {
      mia.emitEngineStatus({ state: 'restarting', message: '子程序結束，重新啟動中' })
    })
    await waitFor(() => expect(within(sidePane).getByText('重新連線中')).toBeInTheDocument())
    expect(within(sidePane).getByText('子程序結束，重新啟動中')).toBeInTheDocument()

    act(() => {
      mia.emitEngineStatus({ state: 'unavailable', message: '找不到可用的 Python 解譯器' })
    })
    await waitFor(() => expect(within(sidePane).getByText('不可用')).toBeInTheDocument())
    expect(within(sidePane).getByText('找不到可用的 Python 解譯器')).toBeInTheDocument()
  })
})


describe('EEG library picker', () => {
  it('filters library data with source and category chips and previews/opens an EEG item', async () => {
    install(10)
    mia.api.library.catalog = vi.fn(async () => ({ ok: true as const, data: pickerCatalog() }))
    fns.eegLoad = vi.fn(async (path: string) => ({
      ok: true as const,
      data: sampleEegMeta({
        fileId: 'library-eeg',
        path,
        name: path.split('/').at(-1) ?? 'S001R04.edf'
      })
    }))
    fns.importPaths = vi.fn(async (paths: string[]) => ({
      ok: true as const,
      data: {
        imported: [sampleDicomMeta({ instanceId: 'library-dicom-preview', sourcePath: paths[0] })],
        errors: [],
        scanned: 1
      }
    }))
    const { main } = await renderEeg()
    const pickerButton = within(main).getByRole('button', { name: '從資料庫選擇' })
    expect(pickerButton).toHaveAttribute('aria-haspopup', 'dialog')
    fireEvent.click(pickerButton)

    const dialog = await screen.findByRole('dialog', { name: '從資料庫選擇資料' })
    const sourceGroup = await within(dialog).findByRole('group', { name: '資料來源' })
    await within(sourceGroup).findByRole('button', { name: 'EEGMMIDB' })
    const categoryGroup = within(dialog).getByRole('group', { name: '種類' })
    await within(categoryGroup).findByRole('button', { name: 'DICOM' })
    expect(within(sourceGroup).getByRole('button', { name: '全部來源' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    for (const name of ['EEGMMIDB', 'T0 PACS Demo', 'Document Notes']) {
      expect(within(sourceGroup).getByRole('button', { name })).toBeInTheDocument()
    }
    expect(within(categoryGroup).getByRole('button', { name: 'EEG' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(within(categoryGroup).getByRole('button', { name: 'DICOM' })).toBeInTheDocument()
    expect(within(dialog).getByRole('status')).toHaveTextContent(
      '2/4 項目 · 1 個來源 · 全部來源 · EEG'
    )

    const cases = within(dialog).getByRole('complementary', { name: '資料項目清單' })
    expect(within(cases).getByRole('button', { name: /S001/ })).toBeInTheDocument()
    expect(within(cases).getByRole('button', { name: /S002/ })).toBeInTheDocument()
    const preview = within(dialog).getByRole('region', { name: '資料預覽' })
    const s001Path = '/tmp/mia/var/mia-data/raw/eegmmidb/1.0.0/S001/S001R04.edf'
    const s002Path = '/tmp/mia/var/mia-data/raw/eegmmidb/1.0.0/S002/S002R04.edf'
    await waitFor(() => expect(mia.api.eeg.load).toHaveBeenCalledWith(s001Path))
    expect(preview).toHaveTextContent('S001R04.edf')

    fireEvent.click(within(cases).getByRole('button', { name: /S002/ }))
    await waitFor(() => expect(mia.api.eeg.load).toHaveBeenCalledWith(s002Path))
    expect(preview).toHaveTextContent('S002R04.edf')

    fireEvent.click(within(categoryGroup).getByRole('button', { name: 'DICOM' }))
    await waitFor(() =>
      expect(within(dialog).getByRole('status')).toHaveTextContent(
        '1/4 項目 · 1 個來源 · 全部來源 · DICOM'
      )
    )
    expect(within(cases).getByRole('button', { name: /cr\/chest/ })).toBeInTheDocument()

    fireEvent.click(within(sourceGroup).getByRole('button', { name: 'EEGMMIDB' }))
    expect(within(cases).getByText('找不到符合篩選條件的項目。')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '開啟所選資料' })).toBeDisabled()

    fireEvent.click(within(categoryGroup).getByRole('button', { name: 'EEG' }))
    expect(within(dialog).getByRole('status')).toHaveTextContent(
      '2/4 項目 · 1 個來源 · EEGMMIDB · EEG'
    )
    fireEvent.click(within(cases).getByRole('button', { name: /S002/ }))
    await waitFor(() => expect(preview).toHaveTextContent('S002R04.edf'))
    fireEvent.click(within(dialog).getByRole('button', { name: '開啟所選資料' }))

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '從資料庫選擇資料' })).not.toBeInTheDocument()
    )
    expect(await within(main).findByRole('region', { name: 'EEG 波形檢視器' })).toBeInTheDocument()
    expect(useAppStore.getState().activeModule).toBe('eeg')
  })

  it('opens a selected DICOM library item in the DICOM module from the aside picker', async () => {
    install(10)
    mia.api.library.catalog = vi.fn(async () => ({ ok: true as const, data: pickerCatalog() }))
    const dicomPath =
      '/tmp/mia/var/mia-data/raw/t0-pacs-demo/1.0.0/dicom/cr/chest/series-01/instance-01.dcm'
    fns.importPaths = vi.fn(async (paths: string[]) => ({
      ok: true as const,
      data: {
        imported: [sampleDicomMeta({ instanceId: 'library-dicom', sourcePath: paths[0] })],
        errors: [],
        scanned: 1
      }
    }))
    const { aside } = await renderEeg()
    fireEvent.click(within(aside).getByRole('button', { name: '從資料庫選擇' }))

    const dialog = await screen.findByRole('dialog', { name: '從資料庫選擇資料' })
    const categoryGroup = await within(dialog).findByRole('group', { name: '種類' })
    fireEvent.click(await within(categoryGroup).findByRole('button', { name: 'DICOM' }))
    await waitFor(() =>
      expect(within(dialog).getByRole('status')).toHaveTextContent(
        '1/4 項目 · 1 個來源 · 全部來源 · DICOM'
      )
    )
    const preview = within(dialog).getByRole('region', { name: '資料預覽' })
    await waitFor(() => expect(within(preview).getByText('cr/chest')).toBeInTheDocument())
    await waitFor(() => expect(mia.api.dicom.importPaths).toHaveBeenCalledWith([dicomPath]))

    fireEvent.click(within(dialog).getByRole('button', { name: '開啟所選資料' }))
    await waitFor(() => expect(mia.api.dicom.importPaths).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(useAppStore.getState().activeModule).toBe('dicom'))
    expect(
      useDicomStore.getState().instances.some((instance) => instance.instanceId === 'library-dicom')
    ).toBe(true)
  })

  it('previews a table library item and routes it to the library module', async () => {
    install(10)
    mia.api.library.catalog = vi.fn(async () => ({ ok: true as const, data: pickerCatalog() }))
    mia.api.library.readText = vi.fn(async (input) => ({
      ok: true as const,
      data: {
        sourceId: input.sourceId,
        relativePath: input.relativePath,
        name: 'info.json',
        sizeBytes: 17,
        truncated: false,
        content: '{"hello":"world"}'
      }
    }))
    const { main } = await renderEeg()
    fireEvent.click(within(main).getByRole('button', { name: '從資料庫選擇' }))

    const dialog = await screen.findByRole('dialog', { name: '從資料庫選擇資料' })
    const categoryGroup = await within(dialog).findByRole('group', { name: '種類' })
    fireEvent.click(await within(categoryGroup).findByRole('button', { name: '表格' }))
    await waitFor(() =>
      expect(within(dialog).getByRole('status')).toHaveTextContent(
        '1/4 項目 · 1 個來源 · 全部來源 · 表格'
      )
    )
    const preview = within(dialog).getByRole('region', { name: '資料預覽' })
    await waitFor(() => expect(within(preview).getByText('notes')).toBeInTheDocument())
    await waitFor(() =>
      expect(mia.api.library.readText).toHaveBeenCalledWith({
        sourceId: 'notes@1.0.0',
        relativePath: 'notes/info.json'
      })
    )
    expect(await within(preview).findByText(/"hello": "world"/)).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: '開啟所選資料' }))
    await waitFor(() => expect(useAppStore.getState().activeModule).toBe('library'))
    expect(useLibraryStore.getState().selectedFileId).toBe('notes@1.0.0:notes/info.json')
  })

  it('keeps live-stream tab during EEG library preview and switches to file-viewer waveform only after opening', async () => {
    install(10)
    mia.api.library.catalog = vi.fn(async () => ({ ok: true as const, data: pickerCatalog() }))
    fns.eegLoad = vi.fn(async (path: string) => ({
      ok: true as const,
      data: sampleEegMeta({
        fileId: 'library-eeg-open',
        path,
        name: path.split('/').at(-1) ?? 'S001R04.edf'
      })
    }))
    const { main, aside } = await renderEeg()
    fireEvent.click(within(main).getByRole('tab', { name: '即時串流' }))
    useEegWorkbenchStore.setState({ fileViewerMode: 'analysis' })
    fireEvent.click(within(aside).getByRole('button', { name: '從資料庫選擇' }))

    const dialog = await screen.findByRole('dialog', { name: '從資料庫選擇資料' })
    const preview = within(dialog).getByRole('region', { name: '資料預覽' })
    const s001Path = '/tmp/mia/var/mia-data/raw/eegmmidb/1.0.0/S001/S001R04.edf'
    await waitFor(() => expect(mia.api.eeg.load).toHaveBeenCalledWith(s001Path))
    await waitFor(() => expect(preview).toHaveTextContent('S001R04.edf'))
    // Preview uses low-level loadPath and does not alter the workbench route.
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('analysis')
    expect(useAppStore.getState().activeModule).toBe('eeg')

    fireEvent.click(within(dialog).getByRole('button', { name: '開啟所選資料' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '從資料庫選擇資料' })).not.toBeInTheDocument()
    )
    expect(useEegWorkbenchStore.getState().tab).toBe('file-viewer')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('waveform')
    expect(useAppStore.getState().activeModule).toBe('eeg')
    expect(await within(main).findByRole('region', { name: 'EEG 波形檢視器' })).toBeInTheDocument()
    expect(useEegStore.getState().activeFileId).toBe('library-eeg-open')
  })
})

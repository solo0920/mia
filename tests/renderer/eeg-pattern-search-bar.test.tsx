// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  EegMetadata,
  EegPatternGroup,
  EegPatternKind,
  EegPatternSearchRequest,
  EegPatternSearchResult,
  LibraryCatalog,
  Result
} from '../../src/shared/types'
import { EegPatternSearchBar } from '../../src/renderer/src/components/EegPatternSearchBar'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import { useEegWorkbenchStore } from '../../src/renderer/src/store/eeg-workbench-store'
import { useLibraryStore } from '../../src/renderer/src/store/library-store'
import { clickNav, renderHydratedApp } from './helpers/app'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  mockFns,
  removeMia,
  sampleEegFingerprint,
  sampleEegMeta,
  sampleEegSignal,
  samplePatternCandidate,
  samplePatternGroup,
  samplePatternResult,
  samplePsd,
  setWindowWidth,
  uninstallCanvasMock,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

const EEG_PATH = '/tmp/mia/var/mia-data/raw/demo-eeg/1.0.0/S001/S001R04.edf'
const OTHER_EEG_PATH = '/data/other.edf'

const ok = <T,>(data: T): Promise<Result<T>> => Promise.resolve({ ok: true, data })

function makeCatalog(path: string): LibraryCatalog {
  return {
    generatedAt: '2026-12-22T00:00:00Z',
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
          migratedAt: '2026-12-22T00:00:00Z'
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
                localPath: path,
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
}

function eegMetaFor(path: string, fileId: string): EegMetadata {
  return sampleEegMeta({
    fileId,
    path,
    name: path.split('/').pop() ?? path,
    dataFingerprint: sampleEegFingerprint({
      sizeBytes: path === EEG_PATH ? 4096 : 2048,
      mtimeMs: path === EEG_PATH ? 1_700_000_000_000 : 1_700_000_100_000
    })
  })
}

function barResult(
  request: EegPatternSearchRequest,
  fingerprint: NonNullable<EegMetadata['dataFingerprint']>,
  overrides: Partial<EegPatternSearchResult> = {}
): EegPatternSearchResult {
  const candidates = (kind: EegPatternKind, count: number) =>
    Array.from({ length: Math.min(count, 2) }, (_, index) =>
      samplePatternCandidate(kind, {
        id: `${kind}-${index + 1}`,
        onsetSec: index + 1,
        peakTimeSec: index + 1.1
      })
    )
  const groups: EegPatternGroup[] = [
    {
      ...samplePatternGroup('spike_sharp', candidates('spike_sharp', 143)),
      totalCount: 143,
      returnedCount: 2,
      truncated: true
    },
    {
      ...samplePatternGroup('focal_delta', candidates('focal_delta', 1)),
      totalCount: 1,
      returnedCount: 1
    },
    {
      ...samplePatternGroup('generalized_slow', []),
      totalCount: 0,
      returnedCount: 0
    },
    {
      ...samplePatternGroup('low_voltage_flat', []),
      totalCount: 0,
      returnedCount: 0
    },
    {
      ...samplePatternGroup('spike_wave_3hz', candidates('spike_wave_3hz', 4)),
      totalCount: 4,
      returnedCount: 1,
      truncated: true
    },
    {
      ...samplePatternGroup('burst_suppression', candidates('burst_suppression', 1)),
      totalCount: 1,
      returnedCount: 1
    }
  ]
  return samplePatternResult({
    searchId: request.searchId,
    fileId: request.fileId,
    dataFingerprint: fingerprint,
    parameters: { topN: request.topN ?? 50 },
    results: groups,
    ...overrides
  })
}

function installSetup(): { controller: MockMiaController; fns: Record<string, unknown> } {
  const controller = createMockMia()
  const fns = mockFns(controller.api)
  const catalog = makeCatalog(EEG_PATH)
  controller.api.library.catalog = vi.fn(async () => ({ ok: true as const, data: catalog }))
  controller.api.library.refresh = vi.fn(async () => ({ ok: true as const, data: catalog }))
  controller.api.library.readText = vi.fn(async (input) => ({
    ok: true as const,
    data: {
      sourceId: input.sourceId,
      relativePath: input.relativePath,
      name: input.relativePath.split('/').at(-1) ?? 'file',
      sizeBytes: 20,
      truncated: false,
      content: ''
    }
  }))
  fns.eegLoad = async (path: string) => ({
    ok: true as const,
    data: eegMetaFor(path, path === EEG_PATH ? 'f-lib' : 'f-other')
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
  return { controller, fns }
}

function buttonFor(scope: HTMLElement, kind: EegPatternKind): HTMLButtonElement {
  const button = scope.querySelector<HTMLButtonElement>(`.eeg-pattern-button[data-kind="${kind}"]`)
  if (!button) throw new Error(`pattern button not found: ${kind}`)
  return button
}

function countFor(scope: HTMLElement, kind: EegPatternKind): string {
  return buttonFor(scope, kind).querySelector('.eeg-pattern-count')?.textContent?.trim() ?? ''
}

function expectConsistentBar(bar: HTMLElement): void {
  expect(within(bar).getByText('異常波形候選搜尋')).toBeInTheDocument()
  expect(within(bar).getByText('僅供研究／教學參考')).toBeInTheDocument()
  const buttons = Array.from(bar.querySelectorAll<HTMLButtonElement>('.eeg-pattern-button'))
  expect(buttons).toHaveLength(6)
  const labels = [
    '棘波／尖波',
    '局部 Delta 慢波',
    '廣泛慢波',
    '低電位／平坦候選區段',
    '3 Hz 棘-慢波',
    '爆發-抑制'
  ]
  expect(buttons.map((button) => button.querySelector('.eeg-pattern-button-label')?.textContent)).toEqual(
    labels
  )
  for (const button of buttons) {
    expect(button.querySelector('svg')).toBeTruthy()
    const count = button.querySelector('.eeg-pattern-count')
    expect(count).toBeTruthy()
    expect(count?.textContent?.trim()).not.toBe('')
  }
  const experimental = buttons.filter(
    (button) => button.getAttribute('data-experimental') === 'true'
  )
  expect(experimental).toHaveLength(2)
  expect(experimental.map((button) => button.getAttribute('data-kind'))).toEqual([
    'spike_wave_3hz',
    'burst_suppression'
  ])
  for (const button of experimental) {
    expect(within(button).getByText('實驗性')).toBeInTheDocument()
  }
  for (const button of buttons) {
    if (button.getAttribute('data-experimental') !== 'true') {
      expect(within(button).queryByText('實驗性')).not.toBeInTheDocument()
    }
  }
  expect(bar.textContent).toContain('低電位／平坦候選區段')
  expect(bar.textContent).not.toContain('三相波')
  expect(bar.textContent).not.toContain('腦死')
  expect(bar.textContent).not.toContain('腦波平坦')
}

function registerActive(meta: EegMetadata): void {
  useEegStore.getState().registerFile(meta, true)
}

interface DeferredDetect {
  request: EegPatternSearchRequest
  resolve: (result: Result<EegPatternSearchResult>) => void
}

function installDeferredDetect(fns: Record<string, unknown>): DeferredDetect[] {
  const pending: DeferredDetect[] = []
  fns.eegDetectPatterns = (request: EegPatternSearchRequest) =>
    new Promise<Result<EegPatternSearchResult>>((resolve) => {
      pending.push({ request, resolve })
    })
  return pending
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

describe('EegPatternSearchBar shared UI', () => {
  it('shows searching progress, switches pending kind without a second search and confirms cancellation', async () => {
    const { controller, fns } = installSetup()
    const meta = eegMetaFor('/data/a.edf', 'f1')
    registerActive(meta)
    const pending = installDeferredDetect(fns)

    render(<EegPatternSearchBar expectedPath={meta.path} />)
    const bar = screen.getByTestId('eeg-pattern-search-bar')
    expectConsistentBar(bar)
    expect(bar).toHaveAttribute('data-state', 'idle')
    expect(within(bar).getByText('尚未搜尋。')).toBeInTheDocument()

    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'searching'))
    expect(pending).toHaveLength(1)
    expect(buttonFor(bar, 'spike_sharp')).toBeDisabled()
    expect(buttonFor(bar, 'spike_sharp')).toHaveAttribute('aria-busy', 'true')
    expect(within(bar).getByText('搜尋中…（棘波／尖波）')).toBeInTheDocument()
    expect(buttonFor(bar, 'focal_delta')).not.toBeDisabled()

    fireEvent.click(buttonFor(bar, 'focal_delta'))
    expect(pending).toHaveLength(1)
    await waitFor(() => expect(within(bar).getByText('搜尋中…（局部 Delta 慢波）')).toBeInTheDocument())
    expect(buttonFor(bar, 'focal_delta')).toBeDisabled()
    expect(buttonFor(bar, 'spike_sharp')).not.toBeDisabled()
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)

    fireEvent.click(within(bar).getByRole('button', { name: '取消搜尋' }))
    expect(controller.api.eeg.cancelPatternSearch).toHaveBeenCalledWith(
      pending[0]!.request.searchId
    )
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'cancelling'))
    expect(within(bar).getByText('正在取消搜尋…')).toBeInTheDocument()
    expect(within(bar).getByRole('button', { name: '取消搜尋' })).toBeDisabled()

    act(() => {
      pending[0]!.resolve({
        ok: true,
        data: barResult(pending[0]!.request, meta.dataFingerprint!, { status: 'cancelled' })
      })
    })
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'cancelled'))
    expect(within(bar).getByText('已取消搜尋。')).toBeInTheDocument()
    expect(buttonFor(bar, 'focal_delta')).not.toBeDisabled()
    expect(countFor(bar, 'spike_sharp')).toBe('—')
  })

  it('shows dedicated error copy and retries the last clicked pattern', async () => {
    const { controller, fns } = installSetup()
    const meta = eegMetaFor('/data/a.edf', 'f1')
    registerActive(meta)
    let attempts = 0
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) => {
      attempts += 1
      if (attempts === 1) {
        return {
          ok: false as const,
          error: {
            code: 'PATTERN_INPUT_TOO_LARGE',
            message: '所需快照 300 MiB，可用上限 256 MiB'
          }
        }
      }
      return ok(
        barResult(request, meta.dataFingerprint!, {
          quality: {
            channels: [{ channel: 'Fz', status: 'bad', reasons: ['lead-off'] }],
            warnings: ['低取樣率：建議 128 Hz 以上']
          }
        })
      )
    }

    render(<EegPatternSearchBar expectedPath={meta.path} />)
    const bar = screen.getByTestId('eeg-pattern-search-bar')
    fireEvent.click(buttonFor(bar, 'focal_delta'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'error'))
    expect(
      within(bar).getByText(
        '檔案超過可分段搜尋的記憶體上限，請確認檔案格式或通道數後重試。'
      )
    ).toBeInTheDocument()
    expect(within(bar).getByText('所需快照 300 MiB，可用上限 256 MiB')).toBeInTheDocument()
    const retry = within(bar).getByRole('button', { name: '重試' })
    expect(retry).not.toBeDisabled()

    fireEvent.click(retry)
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))
    expect(attempts).toBe(2)
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(2)
    expect(countFor(bar, 'spike_sharp')).toBe('143')
    expect(countFor(bar, 'spike_wave_3hz')).toBe('4')
    expect(within(bar).getByText(/品質警告：低取樣率：建議 128 Hz 以上/)).toBeInTheDocument()
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'focal_delta',
      candidateId: 'focal_delta-1'
    })
  })

  it('shows dedicated memory-insufficient copy', async () => {
    const { fns } = installSetup()
    const meta = eegMetaFor('/data/a.edf', 'f1')
    registerActive(meta)
    fns.eegDetectPatterns = async () => ({
      ok: false,
      error: {
        code: 'PATTERN_MEMORY_INSUFFICIENT',
        message: '估算需求 520 MiB，可用 300 MiB'
      }
    })

    render(<EegPatternSearchBar expectedPath={meta.path} />)
    const bar = screen.getByTestId('eeg-pattern-search-bar')
    fireEvent.click(buttonFor(bar, 'burst_suppression'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'error'))
    expect(
      within(bar).getByText('可用記憶體不足，無法啟動搜尋；請關閉其他檔案或釋放記憶體後重試。')
    ).toBeInTheDocument()
    expect(within(bar).getByText('估算需求 520 MiB，可用 300 MiB')).toBeInTheDocument()
  })

  it('shows fingerprint change notices and dismisses them', async () => {
    const { controller, fns } = installSetup()
    const meta = eegMetaFor('/data/a.edf', 'f1')
    registerActive(meta)
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(barResult(request, meta.dataFingerprint!))

    render(<EegPatternSearchBar expectedPath={meta.path} />)
    const bar = screen.getByTestId('eeg-pattern-search-bar')
    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(countFor(bar, 'spike_sharp')).toBe('143'))

    const message = '檔案已變更，已重新載入，原搜尋結果已清除'
    act(() => {
      controller.emitPatternEvent({
        event: 'file_changed',
        fileId: 'f1',
        path: '/data/a.edf',
        reason: 'fingerprint-changed',
        message
      })
    })
    expect(await within(bar).findByText(message)).toBeInTheDocument()
    expect(countFor(bar, 'spike_sharp')).toBe('—')

    fireEvent.click(within(bar).getByRole('button', { name: '關閉提示' }))
    await waitFor(() => expect(within(bar).queryByText(message)).not.toBeInTheDocument())
  })

  it('switches to a compact responsive layout without hiding names, counts or experimental badges', async () => {
    installSetup()
    const meta = eegMetaFor('/data/a.edf', 'f1')
    registerActive(meta)
    render(<EegPatternSearchBar expectedPath={meta.path} />)
    const bar = screen.getByTestId('eeg-pattern-search-bar')
    expect(bar).toHaveAttribute('data-compact', 'false')

    Object.defineProperty(bar, 'clientWidth', { value: 360, configurable: true })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    await waitFor(() => expect(bar).toHaveAttribute('data-compact', 'true'))
    expect(bar).toHaveClass('is-narrow')
    expectConsistentBar(bar)
    for (const kind of [
      'spike_sharp',
      'focal_delta',
      'generalized_slow',
      'low_voltage_flat',
      'spike_wave_3hz',
      'burst_suppression'
    ] as EegPatternKind[]) {
      expect(countFor(bar, kind)).not.toBe('')
    }

    Object.defineProperty(bar, 'clientWidth', { value: 900, configurable: true })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    await waitFor(() => expect(bar).toHaveAttribute('data-compact', 'false'))
  })

  it('mounts in the Library module and reuses the completed cache in the EEG workbench', async () => {
    const { controller, fns } = installSetup()
    const meta = eegMetaFor(EEG_PATH, 'f-lib')
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(barResult(request, meta.dataFingerprint!))

    await renderHydratedApp()
    clickNav('資料庫')
    await screen.findByText('Demo EEG Dataset')
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    fireEvent.click(await within(aside).findByRole('button', { name: /S001/ }))
    await waitFor(() => expect(controller.api.eeg.load).toHaveBeenCalledWith(EEG_PATH))

    const libraryModule = document.querySelector('[data-module="library"]') as HTMLElement
    const bar = await within(libraryModule).findByTestId('eeg-pattern-search-bar')
    expect(within(libraryModule).getAllByTestId('eeg-pattern-search-bar')).toHaveLength(1)
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-loaded-status')).toHaveTextContent('已載入')
    )
    expect(bar).toHaveAttribute('data-state', 'idle')
    expectConsistentBar(bar)

    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))
    expect(countFor(bar, 'spike_sharp')).toBe('143')
    expect(countFor(bar, 'spike_wave_3hz')).toBe('4')
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)
    const amplitudeBefore = useEegStore.getState().amplitudeUv
    const annotationsBefore = useEegStore
      .getState()
      .files.find((file) => file.fileId === 'f-lib')?.annotations

    await act(async () => {
      await useEegWorkbenchStore.getState().openEegForViewing({ paths: [EEG_PATH] })
    })
    expect(useAppStore.getState().activeModule).toBe('eeg')
    const eegSection = document.querySelector('[data-module="eeg"]') as HTMLElement
    const eegBar = await within(eegSection).findByTestId('eeg-pattern-search-bar')
    expect(within(eegSection).getAllByTestId('eeg-pattern-search-bar')).toHaveLength(1)
    await waitFor(() =>
      expect(within(eegBar).getByTestId('eeg-pattern-loaded-status')).toHaveTextContent('已載入')
    )
    expectConsistentBar(eegBar)
    expect(countFor(eegBar, 'spike_sharp')).toBe('143')
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)

    fireEvent.click(buttonFor(eegBar, 'focal_delta'))
    await waitFor(() => expect(useEegStore.getState().selectedPattern?.kind).toBe('focal_delta'))
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)
    expect(useEegStore.getState().amplitudeUv).toBe(amplitudeBefore)
    expect(
      useEegStore.getState().files.find((file) => file.fileId === 'f-lib')?.annotations
    ).toEqual(annotationsBefore)
  })

  it('mounts in the Library picker, disables while waiting or mismatched and enables once loaded', async () => {
    const { controller, fns } = installSetup()
    const metaA = eegMetaFor(OTHER_EEG_PATH, 'f-other')
    const metaB = eegMetaFor(EEG_PATH, 'f-lib')
    registerActive(metaA)
    let resolveLoad!: (result: Result<EegMetadata>) => void
    fns.eegLoad = () =>
      new Promise<Result<EegMetadata>>((resolve) => {
        resolveLoad = resolve
      })
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(barResult(request, metaB.dataFingerprint!))

    await renderHydratedApp()
    act(() => {
      useLibraryStore.getState().openLibraryPicker('eeg')
    })
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(controller.api.eeg.load).toHaveBeenCalledWith(EEG_PATH))
    const bar = await within(dialog).findByTestId('eeg-pattern-search-bar')
    expect(bar).toHaveAttribute('data-path', EEG_PATH)
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'loading'))
    expectConsistentBar(bar)
    expect(within(bar).getByText('正在載入 EEG 檔案…')).toBeInTheDocument()
    expect(within(bar).getByTestId('eeg-pattern-loaded-status')).toHaveTextContent('等待載入')
    for (const button of Array.from(bar.querySelectorAll<HTMLButtonElement>('.eeg-pattern-button'))) {
      expect(button).toBeDisabled()
    }

    act(() => {
      resolveLoad({ ok: true, data: metaB })
    })
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-loaded-status')).toHaveTextContent('已載入')
    )
    expect(buttonFor(bar, 'spike_sharp')).not.toBeDisabled()

    fireEvent.click(buttonFor(bar, 'spike_wave_3hz'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))
    expect(countFor(bar, 'spike_sharp')).toBe('143')
    expect(countFor(bar, 'spike_wave_3hz')).toBe('4')
    expect(
      within(bar).getByRole('button', { name: /3 Hz 棘-慢波.*實驗性/ })
    ).toBeInTheDocument()
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)

    act(() => {
      useEegStore.getState().selectFile('f-other')
    })
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'loading'))
    expect(within(bar).getByTestId('eeg-pattern-loaded-status')).toHaveTextContent('等待載入')
    expect(buttonFor(bar, 'spike_sharp')).toBeDisabled()

    act(() => {
      useEegStore.getState().selectFile('f-lib')
    })
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-loaded-status')).toHaveTextContent('已載入')
    )
    expect(buttonFor(bar, 'spike_sharp')).not.toBeDisabled()
    expect(countFor(bar, 'spike_sharp')).toBe('143')
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)
  })

  it('mounts in the EEG workbench viewer meta area and shows zero-result messages', async () => {
    const { controller, fns } = installSetup()
    const meta = eegMetaFor(EEG_PATH, 'viewer-file')
    fns.eegLoad = async () => ok(meta)
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(barResult(request, meta.dataFingerprint!))

    await renderHydratedApp()
    await act(async () => {
      await useEegStore.getState().loadPath(EEG_PATH)
    })
    clickNav('EEG')
    const eegSection = document.querySelector('[data-module="eeg"]') as HTMLElement
    const viewer = await within(eegSection).findByRole('region', { name: 'EEG 波形檢視器' })
    const bar = await within(viewer).findByTestId('eeg-pattern-search-bar')
    expect(within(viewer).getAllByTestId('eeg-pattern-search-bar')).toHaveLength(1)
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-loaded-status')).toHaveTextContent('已載入')
    )
    expect(bar).toHaveAttribute('data-state', 'idle')
    expectConsistentBar(bar)

    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)
    expect(countFor(bar, 'spike_sharp')).toBe('143')
    expect(countFor(bar, 'focal_delta')).toBe('1')
    expect(countFor(bar, 'generalized_slow')).toBe('0')
    expect(countFor(bar, 'low_voltage_flat')).toBe('0')
    expect(countFor(bar, 'spike_wave_3hz')).toBe('4')
    expect(countFor(bar, 'burst_suppression')).toBe('1')
    expect(within(bar).getByText('目前結果共 149 筆候選。')).toBeInTheDocument()

    fireEvent.click(buttonFor(bar, 'generalized_slow'))
    await waitFor(() =>
      expect(
        within(bar).getByText('廣泛慢波：目前沒有符合條件的候選（0 筆）。')
      ).toBeInTheDocument()
    )
    expect(useEegStore.getState().selectedPattern).toBeNull()
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)
  })
})

describe('EEG pattern result summary and candidate list', () => {
  it('shows the candidate summary, truncation note, list selection and previous/next navigation in sync', async () => {
    const { fns } = installSetup()
    const meta = eegMetaFor('/data/a.edf', 'f1')
    registerActive(meta)
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) => {
      const base = barResult(request, meta.dataFingerprint!)
      const results = base.results.map((group) => {
        if (group.kind !== 'spike_sharp') return group
        return {
          ...group,
          candidates: group.candidates.map((candidate, index) =>
            index === 0
              ? {
                  ...candidate,
                  onsetSec: 1.25,
                  durationSec: 0.3,
                  channels: ['Fz', 'Cz'],
                  peakChannel: 'Fz',
                  peakTimeSec: 1.35,
                  score: 0.82,
                  qualityWarnings: []
                }
              : {
                  ...candidate,
                  onsetSec: 2.25,
                  durationSec: 0.45,
                  channels: ['Cz', 'Pz'],
                  peakChannel: 'Cz',
                  peakTimeSec: 2.4,
                  score: 0.76,
                  qualityWarnings: ['單通道陡峭波']
                }
          )
        }
      })
      return ok({ ...base, results })
    }

    render(<EegPatternSearchBar expectedPath={meta.path} />)
    const bar = screen.getByTestId('eeg-pattern-search-bar')
    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))

    const results = within(bar).getByTestId('eeg-pattern-results')
    expect(within(results).getByTestId('eeg-pattern-results-title')).toHaveTextContent(
      '棘波／尖波 · 1/2'
    )
    expect(within(results).getByTestId('eeg-pattern-truncated')).toHaveTextContent(
      '顯示前 2／共 143 筆'
    )
    let summary = within(results).getByTestId('eeg-pattern-candidate-summary')
    expect(summary).toHaveTextContent('時間：1.25 秒')
    expect(summary).toHaveTextContent('峰值 1.35 秒')
    expect(summary).toHaveTextContent('通道：Fz、Cz（峰值通道 Fz）')
    expect(summary).toHaveTextContent('持續時間：0.30 秒')
    expect(summary).toHaveTextContent('候選分數：0.82（非機率，僅供同一 pattern 排序）')
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'spike_sharp-1'
    })

    const list = within(results).getByRole('list', { name: '候選清單' })
    const rows = within(list).getAllByRole('button')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(rows[1]!)
    await waitFor(() =>
      expect(within(results).getByTestId('eeg-pattern-results-title')).toHaveTextContent(
        '棘波／尖波 · 2/2'
      )
    )
    summary = within(results).getByTestId('eeg-pattern-candidate-summary')
    expect(summary).toHaveTextContent('時間：2.25 秒')
    expect(summary).toHaveTextContent('峰值 2.40 秒')
    expect(summary).toHaveTextContent('通道：Cz、Pz（峰值通道 Cz）')
    expect(summary).toHaveTextContent('持續時間：0.45 秒')
    expect(summary).toHaveTextContent('候選分數：0.76（非機率，僅供同一 pattern 排序）')
    expect(summary).toHaveTextContent('品質警告：單通道陡峭波')
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'spike_sharp-2'
    })
    expect(
      within(within(results).getByRole('list', { name: '候選清單' })).getAllByRole('button')[1]
    ).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(within(results).getByRole('button', { name: '下一個' }))
    await waitFor(() =>
      expect(within(results).getByTestId('eeg-pattern-results-title')).toHaveTextContent(
        '棘波／尖波 · 1/2'
      )
    )
    expect(useEegStore.getState().selectedPattern?.candidateId).toBe('spike_sharp-1')

    fireEvent.click(within(results).getByRole('button', { name: '上一個' }))
    await waitFor(() =>
      expect(within(results).getByTestId('eeg-pattern-results-title')).toHaveTextContent(
        '棘波／尖波 · 2/2'
      )
    )
    expect(useEegStore.getState().selectedPattern?.candidateId).toBe('spike_sharp-2')

    fireEvent.click(within(results).getByRole('button', { name: '收合候選清單' }))
    expect(within(results).queryByRole('list', { name: '候選清單' })).not.toBeInTheDocument()
    expect(within(results).getByTestId('eeg-pattern-candidate-summary')).toBeInTheDocument()
    fireEvent.click(within(results).getByRole('button', { name: '展開候選清單' }))
    expect(within(results).getByRole('list', { name: '候選清單' })).toBeInTheDocument()

    fireEvent.click(buttonFor(bar, 'focal_delta'))
    await waitFor(() =>
      expect(within(results).getByTestId('eeg-pattern-results-title')).toHaveTextContent(
        '局部 Delta 慢波 · 1/1'
      )
    )
    expect(within(results).queryByTestId('eeg-pattern-truncated')).not.toBeInTheDocument()
    expect(within(results).getByRole('list', { name: '候選清單' })).toBeInTheDocument()
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'focal_delta',
      candidateId: 'focal_delta-1'
    })
  })

  it('loads more candidates in pages, updates truncation and cycles within the returned list', async () => {
    const { controller, fns } = installSetup()
    const meta = eegMetaFor('/data/a.edf', 'f1')
    registerActive(meta)
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) => {
      const topN = request.topN ?? 50
      const returned = topN >= 100 ? 70 : 50
      const base = barResult(request, meta.dataFingerprint!)
      return ok({
        ...base,
        parameters: { ...base.parameters, topN },
        results: base.results.map((group) =>
          group.kind === 'spike_sharp'
            ? {
                ...group,
                totalCount: 143,
                returnedCount: returned,
                truncated: returned < 143,
                candidates: Array.from({ length: returned }, (_, index) =>
                  samplePatternCandidate('spike_sharp', {
                    id: `spike_sharp-${index + 1}`,
                    onsetSec: index + 1,
                    peakTimeSec: index + 1.1
                  })
                )
              }
            : group
        )
      })
    }

    render(<EegPatternSearchBar expectedPath={meta.path} />)
    const bar = screen.getByTestId('eeg-pattern-search-bar')
    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))
    let results = within(bar).getByTestId('eeg-pattern-results')
    expect(within(results).getByTestId('eeg-pattern-truncated')).toHaveTextContent(
      '顯示前 50／共 143 筆'
    )
    fireEvent.click(within(results).getByRole('button', { name: '下一個' }))
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'spike_sharp-2'
    })

    fireEvent.click(within(results).getByRole('button', { name: '載入更多候選' }))
    await waitFor(() => expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(2))
    expect(controller.api.eeg.detectPatterns).toHaveBeenLastCalledWith(
      expect.objectContaining({ topN: 100 })
    )
    await waitFor(() =>
      expect(bar).toHaveAttribute('data-state', 'completed')
    )
    results = await within(bar).findByTestId('eeg-pattern-results')
    expect(within(results).getByTestId('eeg-pattern-truncated')).toHaveTextContent(
      '顯示前 70／共 143 筆'
    )
    expect(within(results).getByTestId('eeg-pattern-results-title')).toHaveTextContent(
      '棘波／尖波 · 2/70'
    )
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'spike_sharp-2'
    })
    expect(results.querySelectorAll('.eeg-pattern-candidate-row')).toHaveLength(70)

    fireEvent.click(within(results).getByRole('button', { name: '下一個' }))
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'spike_sharp-3'
    })
    expect(within(results).getByTestId('eeg-pattern-results-title')).toHaveTextContent(
      '棘波／尖波 · 3/70'
    )
  })

  it('shows an explicit zero-result message, disabled navigation and result quality warnings', async () => {
    const { controller, fns } = installSetup()
    const meta = eegMetaFor('/data/a.edf', 'f1')
    registerActive(meta)
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(
        barResult(request, meta.dataFingerprint!, {
          quality: {
            channels: [{ channel: 'Fz', status: 'bad', reasons: ['lead-off'] }],
            warnings: ['低取樣率：建議 128 Hz 以上']
          }
        })
      )

    render(<EegPatternSearchBar expectedPath={meta.path} />)
    const bar = screen.getByTestId('eeg-pattern-search-bar')
    fireEvent.click(buttonFor(bar, 'generalized_slow'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))

    const results = within(bar).getByTestId('eeg-pattern-results')
    expect(within(results).getByTestId('eeg-pattern-results-title')).toHaveTextContent(
      '廣泛慢波 · 0/0'
    )
    expect(
      within(results).getByText('廣泛慢波：目前沒有符合條件的候選（0 筆）。')
    ).toBeInTheDocument()
    expect(within(results).getByTestId('eeg-pattern-result-quality-warning')).toHaveTextContent(
      '品質警告：低取樣率：建議 128 Hz 以上'
    )
    expect(within(results).getByRole('button', { name: '上一個' })).toBeDisabled()
    expect(within(results).getByRole('button', { name: '下一個' })).toBeDisabled()
    expect(within(results).queryByRole('list', { name: '候選清單' })).not.toBeInTheDocument()
    expect(within(results).queryByTestId('eeg-pattern-candidate-summary')).not.toBeInTheDocument()
    expect(countFor(bar, 'generalized_slow')).toBe('0')
    expect(controller.api.eeg.detectPatterns).toHaveBeenCalledTimes(1)
  })

  it('does not add workbench root tabs or analysis entries for search results', async () => {
    const { fns } = installSetup()
    const meta = eegMetaFor(EEG_PATH, 'viewer-file')
    fns.eegLoad = async () => ok(meta)
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(barResult(request, meta.dataFingerprint!))

    await renderHydratedApp()
    await act(async () => {
      await useEegStore.getState().loadPath(EEG_PATH)
    })
    clickNav('EEG')
    const eegSection = document.querySelector('[data-module="eeg"]') as HTMLElement
    const viewer = await within(eegSection).findByRole('region', { name: 'EEG 波形檢視器' })
    const bar = await within(viewer).findByTestId('eeg-pattern-search-bar')
    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(within(bar).getByTestId('eeg-pattern-results')).toBeInTheDocument())
    expect(within(bar).getByRole('list', { name: '候選清單' })).toBeInTheDocument()

    const rootTabs = Array.from(
      eegSection.querySelectorAll<HTMLButtonElement>('.eeg-workbench-tabs [role="tab"]')
    )
    expect(rootTabs.map((tab) => tab.getAttribute('aria-label'))).toEqual([
      '檔案檢視',
      '即時串流'
    ])
    const viewTabs = Array.from(
      eegSection.querySelectorAll<HTMLButtonElement>('.eeg-view-switch [role="tab"]')
    )
    expect(viewTabs.map((tab) => tab.textContent?.trim())).toEqual(['波形檢視', '分析工作台'])
    expect(bar.querySelectorAll('[role="tab"]')).toHaveLength(0)
  })

  it('requires explicit confirmation before writing derived annotations or JSON export', async () => {
    const { controller, fns } = installSetup()
    const meta = eegMetaFor('/data/a.edf', 'f1')
    registerActive(meta)
    const initialAnnotations = meta.annotations.map((annotation) => ({ ...annotation }))
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(barResult(request, meta.dataFingerprint!))

    render(<EegPatternSearchBar expectedPath={meta.path} />)
    const bar = screen.getByTestId('eeg-pattern-search-bar')
    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))
    const results = within(bar).getByTestId('eeg-pattern-results')

    // Cancelling either confirmation must not write anything.
    fireEvent.click(within(results).getByRole('button', { name: '匯出 JSON' }))
    let dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('匯出搜尋結果 JSON？')
    expect(dialog).toHaveTextContent('不會修改原始檔案')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(controller.api.eeg.savePatternArtifact).not.toHaveBeenCalled()

    fireEvent.click(within(results).getByRole('button', { name: '轉為 Annotation' }))
    dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('轉為衍生 Annotation？')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(controller.api.eeg.savePatternArtifact).not.toHaveBeenCalled()

    // Confirming derived annotations writes through the dedicated artifact API.
    fireEvent.click(within(results).getByRole('button', { name: '轉為 Annotation' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '確認轉為 Annotation' }))
    await waitFor(() => expect(controller.api.eeg.savePatternArtifact).toHaveBeenCalledTimes(1))
    expect(controller.api.eeg.savePatternArtifact).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'annotations',
        fileId: 'f1',
        sourcePath: '/data/a.edf',
        result: expect.objectContaining({ fileId: 'f1' })
      })
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(within(bar).getByTestId('eeg-pattern-artifact-notice')).toHaveTextContent(
      '已儲存衍生 Annotation（原始檔案未修改）'
    )

    // Confirming JSON export writes the full result through the same API.
    fireEvent.click(within(results).getByRole('button', { name: '匯出 JSON' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '確認匯出 JSON' }))
    await waitFor(() => expect(controller.api.eeg.savePatternArtifact).toHaveBeenCalledTimes(2))
    expect(controller.api.eeg.savePatternArtifact).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'export',
        fileId: 'f1',
        sourcePath: '/data/a.edf'
      })
    )
    await waitFor(() =>
      expect(within(bar).getByTestId('eeg-pattern-artifact-notice')).toHaveTextContent(
        '已匯出 JSON（原始檔案未修改）'
      )
    )

    // Original annotations and store metadata stay untouched.
    expect(meta.annotations).toEqual(initialAnnotations)
    expect(
      useEegStore.getState().files.find((file) => file.fileId === 'f1')?.annotations
    ).toEqual(initialAnnotations)
  })

  it('keeps search results out of original annotations, file metadata and amplitude', async () => {
    const { controller, fns } = installSetup()
    const meta = eegMetaFor('/data/a.edf', 'f1')
    registerActive(meta)
    const initialAmplitude = useEegStore.getState().amplitudeUv
    const initialAnnotations = meta.annotations.map((annotation) => ({ ...annotation }))
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(barResult(request, meta.dataFingerprint!))

    render(<EegPatternSearchBar expectedPath={meta.path} />)
    const bar = screen.getByTestId('eeg-pattern-search-bar')
    fireEvent.click(buttonFor(bar, 'spike_sharp'))
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'completed'))
    const results = within(bar).getByTestId('eeg-pattern-results')
    fireEvent.click(within(results).getByRole('button', { name: '下一個' }))
    fireEvent.click(
      within(within(results).getByRole('list', { name: '候選清單' })).getAllByRole('button')[1]!
    )
    await waitFor(() =>
      expect(useEegStore.getState().selectedPattern?.candidateId).toBe('spike_sharp-2')
    )

    const state = useEegStore.getState()
    const stored = state.files.find((file) => file.fileId === 'f1')
    expect(state.amplitudeUv).toBe(initialAmplitude)
    expect(state.analysis).toBeNull()
    expect(meta.annotations).toEqual(initialAnnotations)
    expect(stored?.annotations).toEqual(initialAnnotations)
    expect(stored?.nAnnotations).toBe(initialAnnotations.length)
    expect(stored?.channels).toEqual(meta.channels)
    expect(stored?.path).toBe(meta.path)
    expect(stored?.name).toBe(meta.name)
    expect('patternResults' in (stored ?? {})).toBe(false)
    expect(
      (stored?.annotations ?? []).some(
        (annotation) => annotation.description.includes('spike') || annotation.description.includes('候選')
      )
    ).toBe(false)
    expect(controller.api.eeg.signal).not.toHaveBeenCalled()
    expect('saveAnnotations' in controller.api.eeg).toBe(false)
    expect('writeFile' in controller.api.eeg).toBe(false)
  })
})

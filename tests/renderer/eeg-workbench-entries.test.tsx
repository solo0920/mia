// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { EegSignalRequest } from '../../src/shared/types'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import { useEegWorkbenchStore } from '../../src/renderer/src/store/eeg-workbench-store'
import { clickNav, renderHydratedApp } from './helpers/app'
import {
  createMockMia,
  defaultSnapshot,
  installCanvasMock,
  installMia,
  mockFns,
  removeMia,
  sampleEegMeta,
  sampleEegSignal,
  samplePsd,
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
  resetAllStores()
})

function setup(options: Parameters<typeof createMockMia>[0] = {}): MockMiaController {
  const controller = createMockMia(options)
  const fns = mockFns(controller.api)
  const loadMap = new Map<string, ReturnType<typeof sampleEegMeta>>()
  fns.eegLoad = async (path: string) => {
    const existing = loadMap.get(path)
    const meta =
      existing ??
      sampleEegMeta({
        fileId: `f-${path.split('/').at(-1)?.replace(/\W/g, '-') ?? 'file'}`,
        path,
        name: path.split('/').at(-1) ?? path
      })
    loadMap.set(path, meta)
    return { ok: true as const, data: meta }
  }
  fns.eegSignal = async (request: EegSignalRequest) => ({
    ok: true as const,
    data: sampleEegSignal(request)
  })
  fns.eegPsd = async (fileId: string, channel: string) => ({
    ok: true as const,
    data: samplePsd(fileId, channel)
  })
  installMia(controller.api)
  return controller
}

function eegSection(): HTMLElement {
  return document.querySelector('[data-module="eeg"]') as HTMLElement
}

function assertViewingFileViewer(): void {
  expect(useEegWorkbenchStore.getState().tab).toBe('file-viewer')
  expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('waveform')
  expect(within(eegSection()).getByRole('tabpanel', { name: '檔案檢視' })).not.toHaveAttribute('hidden')
  expect(within(eegSection()).getByRole('region', { name: 'EEG 波形檢視器' })).toBeInTheDocument()
}

function primeLiveAnalysis(): void {
  useEegWorkbenchStore.setState({ tab: 'live-stream', fileViewerMode: 'analysis' })
}

describe('user EEG open entry points switch back to the file viewer', () => {
  it('App menu open-eeg-file switches from live stream/analysis to waveform on success and stays put on cancel', async () => {
    const controller = setup()
    await renderHydratedApp()
    primeLiveAnalysis()
    useAppStore.getState().setActiveModule('home')
    controller.eegPickPath = '/data/menu.edf'
    act(() => {
      controller.emitMenu({ type: 'open-eeg-file' })
    })
    await waitFor(() => expect(useEegStore.getState().activeFileId).not.toBeNull())
    expect(useAppStore.getState().activeModule).toBe('eeg')
    expect(controller.api.eeg.pickFile).toHaveBeenCalledTimes(1)
    assertViewingFileViewer()

    primeLiveAnalysis()
    controller.eegPickPath = null
    useAppStore.getState().setActiveModule('home')
    act(() => {
      controller.emitMenu({ type: 'open-eeg-file' })
    })
    await waitFor(() => expect(controller.api.eeg.pickFile).toHaveBeenCalledTimes(2))
    expect(useAppStore.getState().activeModule).toBe('home')
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('analysis')
  })

  it('Home shortcut and recent item switch to file viewer on success; failed recent item keeps current view', async () => {
    const snapshot = defaultSnapshot()
    snapshot.settings.recentItems = [
      {
        id: 'recent-eeg-1',
        kind: 'eeg',
        label: 'recent.edf',
        path: '/data/recent.edf',
        openedAt: '2026-12-21T00:00:00Z',
        available: true
      }
    ]
    const controller = setup({ snapshot })
    await renderHydratedApp()
    clickNav('首頁')
    await waitFor(() => expect(useAppStore.getState().activeModule).toBe('home'))
    primeLiveAnalysis()
    controller.eegPickPath = '/data/home.edf'
    fireEvent.click(within(document.querySelector('[data-module="home"]') as HTMLElement).getByRole('button', { name: /開啟 EEG/ }))
    await waitFor(() => expect(useEegStore.getState().activeFileId).not.toBeNull())
    expect(useAppStore.getState().activeModule).toBe('eeg')
    assertViewingFileViewer()

    clickNav('首頁')
    await waitFor(() => expect(useAppStore.getState().activeModule).toBe('home'))
    primeLiveAnalysis()
    const recent = await waitFor(() => {
      const button = Array.from(document.querySelectorAll('.recent-open')).find((node) =>
        node.textContent?.includes('recent.edf')
      ) as HTMLButtonElement | undefined
      expect(button).toBeDefined()
      return button as HTMLButtonElement
    })
    fireEvent.click(recent)
    await waitFor(() => expect(useEegStore.getState().activeFileId).toBe('f-recent-edf'))
    expect(useAppStore.getState().activeModule).toBe('eeg')
    assertViewingFileViewer()

    clickNav('首頁')
    await waitFor(() => expect(useAppStore.getState().activeModule).toBe('home'))
    primeLiveAnalysis()
    const fns = mockFns(controller.api)
    fns.eegLoad = async () => ({
      ok: false as const,
      error: { code: 'LOAD_FAILED', message: '損毀檔案' }
    })
    fireEvent.click(
      Array.from(document.querySelectorAll('.recent-open')).find((node) =>
        node.textContent?.includes('recent.edf')
      ) as HTMLButtonElement
    )
    await waitFor(() => expect(useEegStore.getState().openError).toBe('損毀檔案'))
    expect(useAppStore.getState().activeModule).toBe('home')
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
  })

  it('GlobalSearch open-eeg-file action switches to file viewer on success', async () => {
    const controller = setup()
    await renderHydratedApp()
    primeLiveAnalysis()
    controller.eegPickPath = '/data/search.edf'
    const input = screen.getByRole('combobox', { name: '全域搜尋' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '開啟 EEG' } })
    const option = await screen.findByRole('option', { name: /開啟 EEG 檔案…/ })
    fireEvent.click(option)
    await waitFor(() => expect(useEegStore.getState().activeFileId).not.toBeNull())
    expect(useAppStore.getState().activeModule).toBe('eeg')
    assertViewingFileViewer()
  })

  it('EEG aside open/T0/loaded-file entries route to file viewer and ignore cancelled dialog', async () => {
    const controller = setup()
    await renderHydratedApp()
    clickNav('EEG')
    await waitFor(() => expect(useAppStore.getState().activeModule).toBe('eeg'))
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    primeLiveAnalysis()

    controller.eegPickPath = null
    fireEvent.click(within(aside).getByRole('button', { name: '開啟 EEG 檔案' }))
    await waitFor(() => expect(controller.api.eeg.pickFile).toHaveBeenCalledTimes(1))
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')

    primeLiveAnalysis()
    fireEvent.click(within(aside).getByRole('button', { name: '載入 T0 合成 EEG' }))
    await waitFor(() => expect(useEegStore.getState().activeFileId).not.toBeNull())
    assertViewingFileViewer()

    // Load a second file through the action, then switch back to live and use the loaded-file row.
    primeLiveAnalysis()
    controller.eegPickPath = '/data/second-aside.edf'
    fireEvent.click(within(aside).getByRole('button', { name: '開啟 EEG 檔案' }))
    await waitFor(() =>
      expect(useEegStore.getState().files).toHaveLength(2)
    )
    assertViewingFileViewer()
    primeLiveAnalysis()
    const firstRow = within(aside).getByRole('button', { name: /synthetic_t0\.edf/ })
    fireEvent.click(firstRow)
    expect(useEegWorkbenchStore.getState().tab).toBe('file-viewer')
    expect(useEegStore.getState().activeFileId).toBe('f-synthetic_t0-edf')
    assertViewingFileViewer()
  })

  it('EEG module empty-state button routes to file viewer', async () => {
    const controller = setup()
    await renderHydratedApp()
    clickNav('EEG')
    await waitFor(() => expect(useAppStore.getState().activeModule).toBe('eeg'))
    const main = eegSection()
    primeLiveAnalysis()
    controller.eegPickPath = '/data/empty-button.edf'
    fireEvent.click(
      within(main).getByRole('button', { name: '開啟 EEG 檔案', hidden: true })
    )
    await waitFor(() => expect(useEegStore.getState().activeFileId).not.toBeNull())
    assertViewingFileViewer()
  })

  it('EEG module drop and T0 sample route to file viewer even when some files fail', async () => {
    const dropController = setup()
    await renderHydratedApp()
    clickNav('EEG')
    await waitFor(() => expect(useAppStore.getState().activeModule).toBe('eeg'))
    primeLiveAnalysis()
    const moduleEl = eegSection().querySelector('.eeg-module') as HTMLElement
    fireEvent.drop(moduleEl, {
      dataTransfer: {
        files: [new File(['x'], 'one.edf'), new File(['y'], 'two.edf')]
      }
    })
    await waitFor(() => expect(useEegStore.getState().files).toHaveLength(2))
    assertViewingFileViewer()
    expect(dropController.api.eeg.load).toHaveBeenCalledWith('/drop/one.edf')
    expect(dropController.api.eeg.load).toHaveBeenCalledWith('/drop/two.edf')

    // T0 sample from empty state after resetting EEG data.
    act(() => {
      useEegStore.setState({ files: [], activeFileId: null })
      useEegWorkbenchStore.setState({ tab: 'live-stream', fileViewerMode: 'waveform' })
    })
    fireEvent.click(
      within(eegSection()).getByRole('button', { name: '載入 T0 合成 EEG', hidden: true })
    )
    await waitFor(() => expect(useEegStore.getState().activeFileId).toBe('f-synthetic_t0-edf'))
    assertViewingFileViewer()
  })

  it('does not switch tabs when all files in a path request fail', async () => {
    const controller = setup()
    const fns = mockFns(controller.api)
    await renderHydratedApp()
    clickNav('EEG')
    await waitFor(() => expect(useAppStore.getState().activeModule).toBe('eeg'))
    primeLiveAnalysis()
    fns.eegLoad = async () => ({
      ok: false as const,
      error: { code: 'LOAD_FAILED', message: '全部失敗' }
    })
    const moduleEl = eegSection().querySelector('.eeg-module') as HTMLElement
    fireEvent.drop(moduleEl, {
      dataTransfer: { files: [new File(['x'], 'bad.edf')] }
    })
    await waitFor(() => expect(useEegStore.getState().openError).toBe('全部失敗'))
    expect(useEegWorkbenchStore.getState().tab).toBe('live-stream')
    expect(useEegWorkbenchStore.getState().fileViewerMode).toBe('analysis')
  })
})

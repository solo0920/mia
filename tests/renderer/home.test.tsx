// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useDicomStore } from '../../src/renderer/src/store/dicom-store'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import {
  createMockMia,
  defaultSnapshot,
  installCanvasMock,
  installMia,
  removeMia,
  sampleEegMeta,
  setWindowWidth,
  uninstallCanvasMock,
  type MockMiaController
} from './helpers/mock-mia'
import { clickNav, renderHydratedApp } from './helpers/app'
import { resetAllStores } from './helpers/reset'

let mia: MockMiaController
let fns: ReturnType<typeof import('./helpers/mock-mia').mockFns>

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  installCanvasMock()
  mia = createMockMia()
  fns = (mia.api as unknown as { __renderFns: Record<string, unknown> }).__renderFns
  installMia(mia.api)
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
})

async function renderHome() {
  const utils = await renderHydratedApp()
  clickNav('首頁')
  return utils
}

describe('Home dashboard', () => {
  it('shows guidance when there are no recent items', async () => {
    await renderHome()
    expect(screen.getByRole('heading', { name: '歡迎使用 MIA 工作台' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '最近開啟項目' })).toBeInTheDocument()
    expect(screen.getByText(/尚無最近開啟的項目/)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '捷徑' })).toBeInTheDocument()
    const home = document.querySelector('[data-module="home"]') as HTMLElement
    expect(within(home).getByRole('button', { name: /匯入 DICOM/ })).toBeInTheDocument()
    expect(within(home).getByRole('button', { name: /開啟 EEG/ })).toBeInTheDocument()
    expect(within(home).getByRole('button', { name: /PACS 查詢/ })).toBeInTheDocument()
    expect(within(home).getByRole('button', { name: /^設定/ })).toBeInTheDocument()
  })

  it('switches to DICOM module and opens the file dialog from the import shortcut', async () => {
    await renderHome()
    fireEvent.click(screen.getByRole('button', { name: /匯入 DICOM/ }))
    await waitFor(() => expect(mia.api.dicom.pickFiles).toHaveBeenCalledTimes(1))
    expect(useAppStore.getState().activeModule).toBe('dicom')
    expect(document.querySelector('[data-module="dicom"]')).not.toHaveAttribute('hidden')
    expect(screen.getByRole('heading', { name: 'Study / Series 清單' })).toBeInTheDocument()
  })

  it('opens the EEG dialog from the EEG shortcut and navigates to PACS/settings shortcuts', async () => {
    await renderHome()
    mia.eegPickPath = '/data/eeg/home-shortcut.edf'
    fireEvent.click(screen.getByRole('button', { name: /開啟 EEG/ }))
    await waitFor(() => expect(mia.api.eeg.pickFile).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(useAppStore.getState().activeModule).toBe('eeg'))
    expect(useEegStore.getState().activeFileId).not.toBeNull()
    expect(screen.getByRole('heading', { name: 'EEG 檔案與通道' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '首頁' }))
    fireEvent.click(screen.getByRole('button', { name: /PACS 查詢/ }))
    expect(useAppStore.getState().activeModule).toBe('pacs')
    expect(screen.getByRole('heading', { name: 'PACS 伺服器' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '首頁' }))
    fireEvent.click(within(document.querySelector('[data-module="home"]') as HTMLElement).getByRole('button', { name: /^設定/ }))
    expect(useAppStore.getState().activeModule).toBe('settings')
    expect(screen.getByRole('heading', { name: '一般設定' })).toBeInTheDocument()
  })

  it('shows the EEG engine warning with readable reason and link to settings when unavailable', async () => {
    mia.engineStatus = {
      state: 'unavailable',
      message: '找不到可用的 Python 解譯器；請安裝 Python 3 與 MNE（pip install mne）',
      resolvedFrom: 'path'
    }
    await renderHome()
    const home = document.querySelector('[data-module="home"]') as HTMLElement
    await waitFor(() => expect(within(home).getByText(/不可用/)).toBeInTheDocument())
    expect(within(home).getByText(/找不到可用的 Python 解譯器/)).toBeInTheDocument()
    expect(within(home).getByText(/pip install mne/)).toBeInTheDocument()

    fireEvent.click(within(home).getByRole('button', { name: '前往設定' }))
    expect(useAppStore.getState().activeModule).toBe('settings')
    expect(useAppStore.getState().settingsCategory).toBe('eeg')
    await waitFor(() => expect(screen.getByRole('heading', { name: 'EEG 引擎設定' })).toBeInTheDocument())
  })

  it('shows ready engine status with MNE version on home', async () => {
    mia.engineStatus = { state: 'ready', mneVersion: '1.13.2', pythonVersion: '3.12.16', pythonPath: '/venv/bin/python' }
    await renderHome()
    const home = document.querySelector('[data-module="home"]') as HTMLElement
    await waitFor(() => expect(within(home).getByText('狀態：就緒')).toBeInTheDocument())
    expect(within(home).getByText(/MNE 1.13.2/)).toBeInTheDocument()
  })

  it('lists recent items, reopens available ones, rejects unavailable ones and removes/clears them', async () => {
    const snapshot = defaultSnapshot()
    snapshot.settings.recentItems = [
      {
        id: 'r1',
        kind: 'dicom',
        label: 'ct_gray_1.dcm',
        path: '/data/dicom/ct_gray_1.dcm',
        openedAt: '2026-01-16T10:00:00.000Z',
        available: true
      },
      {
        id: 'r2',
        kind: 'eeg',
        label: 'sub-01.edf',
        path: '/data/eeg/sub-01.edf',
        openedAt: '2026-01-15T10:00:00.000Z',
        available: true
      },
      {
        id: 'r3',
        kind: 'dicom',
        label: 'missing.dcm',
        path: '/data/dicom/missing.dcm',
        openedAt: '2026-01-14T10:00:00.000Z',
        available: true
      }
    ]
    mia = createMockMia({ snapshot })
    fns = (mia.api as unknown as { __renderFns: Record<string, unknown> }).__renderFns
    mia.recentAvailability['/data/dicom/missing.dcm'] = false
    installMia(mia.api)

    const { settingsUpdate } = { settingsUpdate: null }
    void settingsUpdate

    await renderHome()
    const home = document.querySelector('[data-module="home"]') as HTMLElement
    await waitFor(() => expect(within(home).getByText('missing.dcm')).toBeInTheDocument())
    expect(mia.api.settings.refreshRecentAvailability).toHaveBeenCalled()

    // Unavailable item is marked and clicking it shows an error toast without importing.
    const missingRow = within(home).getByText('missing.dcm').closest('li') as HTMLElement
    expect(within(missingRow).getByText('不可用')).toBeInTheDocument()
    fireEvent.click(within(missingRow).getByText('missing.dcm'))
    await waitFor(() => expect(useAppStore.getState().toasts.some((t) => t.kind === 'error')).toBe(true))
    expect(useAppStore.getState().toasts.at(-1)?.message).toMatch(/不可用/)
    expect(mia.api.dicom.importPaths).not.toHaveBeenCalled()
    expect(useAppStore.getState().activeModule).toBe('home')

    // Available DICOM recent item navigates to DICOM and imports the saved path.
    fns.importPaths = async (paths: string[]) => ({
      ok: true,
      data: { imported: [], errors: [], scanned: paths.length }
    })
    fireEvent.click(within(home).getByText('ct_gray_1.dcm'))
    await waitFor(() => expect(mia.api.dicom.importPaths).toHaveBeenCalledWith(['/data/dicom/ct_gray_1.dcm']))
    expect(useAppStore.getState().activeModule).toBe('dicom')

    // Back on home, reopen an EEG recent item -> EEG module + load path.
    useAppStore.getState().setActiveModule('home')
    fns.eegLoad = async (path: string) => ({
      ok: true,
      data: sampleEegMeta({ fileId: 'recent-f1', path, name: path.split('/').pop() ?? path })
    })
    const homeAgain = document.querySelector('[data-module="home"]') as HTMLElement
    fireEvent.click(within(homeAgain).getByText('sub-01.edf'))
    await waitFor(() => expect(mia.api.eeg.load).toHaveBeenCalledWith('/data/eeg/sub-01.edf'))
    expect(useAppStore.getState().activeModule).toBe('eeg')
    await waitFor(() => expect(useEegStore.getState().files).toHaveLength(1))

    // Remove a single recent item.
    act(() => {
      useAppStore.getState().setActiveModule('home')
    })
    const homeForRemove = document.querySelector('[data-module="home"]') as HTMLElement
    await waitFor(() => expect(homeForRemove).not.toHaveAttribute('hidden'))
    fireEvent.click(within(homeForRemove).getByRole('button', { name: '移除 missing.dcm' }))
    await waitFor(() => expect(mia.api.settings.removeRecent).toHaveBeenCalledWith('r3'))
    await waitFor(() => expect(within(homeForRemove).queryByText('missing.dcm')).not.toBeInTheDocument())

    // Clear all.
    fireEvent.click(within(homeForRemove).getByRole('button', { name: '清除全部' }))
    await waitFor(() => expect(mia.api.settings.clearRecent).toHaveBeenCalled())
    await waitFor(() => expect(within(homeForRemove).getByText(/尚無最近開啟的項目/)).toBeInTheDocument())
  })

  it('records a recent item after a successful EEG load', async () => {
    fns.eegPickFile = async () => ({ ok: true, data: { path: '/data/eeg/fixture.edf' } })
    fns.eegLoad = async (path: string) => ({
      ok: true,
      data: sampleEegMeta({ fileId: 'f9', path, name: 'fixture.edf' })
    })
    await renderHome()
    fireEvent.click(screen.getByRole('button', { name: /開啟 EEG/ }))
    await waitFor(() => expect(mia.api.eeg.load).toHaveBeenCalledWith('/data/eeg/fixture.edf'))
    await waitFor(() => expect(mia.api.settings.addRecent).toHaveBeenCalledWith({ kind: 'eeg', label: 'fixture.edf', path: '/data/eeg/fixture.edf' }))
    expect(useAppStore.getState().recentItems.some((item) => item.path === '/data/eeg/fixture.edf')).toBe(true)
  })

  it('records recent DICOM files after importing via dialog', async () => {
    fns.pickFiles = async () => ({
      ok: true,
      data: {
        imported: [
          {
            instanceId: 'a1',
            source: 'local',
            sourcePath: '/data/dicom/ct_gray_1.dcm',
            sopInstanceUid: '1.1',
            sopClassUid: '1.2',
            studyInstanceUid: '1.3',
            seriesInstanceUid: '1.4',
            modality: 'CT',
            patientName: 'DOE',
            patientId: 'P1',
            studyDate: '20260115',
            studyDescription: 'CT',
            seriesNumber: '1',
            seriesDescription: 'Axial',
            instanceNumber: 1,
            rows: 64,
            columns: 64,
            transferSyntaxUid: '1.2.840.10008.1.2.1',
            bitsAllocated: 16,
            numberOfFrames: 1,
            windowPresets: [],
            rescaleSlope: 1,
            rescaleIntercept: 0,
            hasPixelData: true,
            isColor: false,
            tags: []
          }
        ],
        errors: [],
        scanned: 1
      }
    })
    await renderHome()
    fireEvent.click(screen.getByRole('button', { name: /匯入 DICOM/ }))
    await waitFor(() => expect(mia.api.settings.addRecent).toHaveBeenCalledWith({ kind: 'dicom', label: 'ct_gray_1.dcm', path: '/data/dicom/ct_gray_1.dcm' }))
    expect(useDicomStore.getState().instances).toHaveLength(1)
    expect(useAppStore.getState().recentItems).toHaveLength(1)
  })
})

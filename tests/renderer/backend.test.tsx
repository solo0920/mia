// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  BackendConnectionStatus,
  BackendEegAnalysisResult,
  EegMetadata,
  Result,
  SettingsSnapshot
} from '../../src/shared/types'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import { clickNav, renderHydratedApp } from './helpers/app'
import {
  createMockMia,
  defaultSnapshot,
  installCanvasMock,
  installMia,
  removeMia,
  sampleBackendAnalysis,
  sampleEegMeta,
  setWindowWidth,
  uninstallCanvasMock,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

let mia: MockMiaController
let fns: Record<string, unknown>
let canvasMock: ReturnType<typeof installCanvasMock>

function install(options: { backend?: { url: string | null; hasToken: boolean; tokenWeakStorage?: boolean } } = {}) {
  const snapshot = defaultSnapshot()
  if (options.backend) snapshot.backend = options.backend
  mia = createMockMia({ snapshot })
  fns = (mia.api as unknown as { __renderFns: Record<string, unknown> }).__renderFns
  installMia(mia.api)
}

function summaryValue(root: HTMLElement, label: string): string | null {
  const dt = Array.from(root.querySelectorAll('dt')).find((el) => el.textContent === label)
  return dt?.nextElementSibling?.textContent ?? null
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function openBackendSettings() {
  await renderHydratedApp()
  clickNav('設定')
  const main = document.querySelector('[data-module="settings"]') as HTMLElement
  const aside = document.querySelector('aside.module-aside') as HTMLElement
  const sidePane = document.querySelector('aside.side-pane') as HTMLElement
  await waitFor(() => expect(within(main).getByRole('heading', { name: '一般設定' })).toBeInTheDocument())
  fireEvent.click(within(aside).getByRole('button', { name: /^遠端後端/ }))
  await waitFor(() => expect(within(main).getByRole('heading', { name: '遠端後端設定' })).toBeInTheDocument())
  return { main, aside, sidePane }
}

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  canvasMock = installCanvasMock()
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
  removeMia()
  uninstallCanvasMock()
})

describe('Remote backend settings form', () => {
  it('shows the backend category fields and side pane summary', async () => {
    install()
    const { main, aside, sidePane } = await openBackendSettings()
    expect(within(aside).getByRole('button', { name: /^遠端後端/ })).toHaveAttribute('aria-current', 'page')
    expect(within(main).getByLabelText('Backend URL')).toHaveValue('')
    expect(within(main).getByLabelText('API Token')).toHaveAttribute('type', 'password')
    expect(within(main).getByRole('button', { name: '儲存' })).toBeDisabled()
    expect(within(main).getByRole('button', { name: '還原' })).toBeDisabled()
    expect(within(main).getByRole('button', { name: '測試連線' })).toBeEnabled()
    expect(within(main).queryByText('未儲存變更')).not.toBeInTheDocument()
    expect(within(main).queryByText('未設定')).not.toBeInTheDocument()

    expect(summaryValue(sidePane, '遠端後端')).toBe('未設定')
    expect(summaryValue(sidePane, '後端 Token')).toBe('未儲存')
  })

  it('validates URL live, saves URL and token, keeps drafts across categories, allows restore and clearing the token', async () => {
    install()
    const { main, aside, sidePane } = await openBackendSettings()
    const urlInput = within(main).getByLabelText('Backend URL') as HTMLInputElement
    const tokenInput = within(main).getByLabelText('API Token') as HTMLInputElement

    // Invalid URL: live field error, save disabled, dirty indicator shown.
    fireEvent.change(urlInput, { target: { value: 'ftp://x570' } })
    expect(await within(main).findByText('Backend URL 僅支援 http:// 或 https://')).toBeInTheDocument()
    expect(within(main).getByRole('button', { name: '儲存' })).toBeDisabled()
    expect(within(main).getByText('未儲存變更')).toBeInTheDocument()
    const savesBefore = (mia.api.backend.saveConfig as unknown as ReturnType<typeof vi.fn>).mock.calls.length
    expect(savesBefore).toBe(0)

    // Missing protocol is also rejected.
    fireEvent.change(urlInput, { target: { value: 'x570:8787' } })
    expect(await within(main).findByText(/Backend URL (格式無效|僅支援)/)).toBeInTheDocument()
    expect(within(main).getByRole('button', { name: '儲存' })).toBeDisabled()

    // Valid URL enables save.
    fireEvent.change(urlInput, { target: { value: 'http://x570:8787/' } })
    expect(within(main).queryByText(/Backend URL (格式無效|僅支援)/)).not.toBeInTheDocument()
    expect(within(main).getByRole('button', { name: '儲存' })).toBeEnabled()
    fireEvent.click(within(main).getByRole('button', { name: '儲存' }))
    await waitFor(() =>
      expect(mia.api.backend.saveConfig).toHaveBeenCalledWith({ url: 'http://x570:8787/' })
    )
    expect(await within(main).findByText('已儲存遠端後端設定')).toBeInTheDocument()
    expect(within(main).queryByText('未儲存變更')).not.toBeInTheDocument()
    expect(summaryValue(sidePane, '遠端後端')).toBe('http://x570:8787')
    expect(summaryValue(sidePane, '後端 Token')).toBe('未儲存')
    expect(within(main).getByText('尚未儲存 Token。')).toBeInTheDocument()
    expect(useAppStore.getState().snapshot?.backend).toEqual({ url: 'http://x570:8787', hasToken: false })

    // Draft (URL + token) survives switching categories.
    fireEvent.change(urlInput, { target: { value: 'http://x570:8788' } })
    fireEvent.change(tokenInput, { target: { value: 'secret-token-1' } })
    expect(within(main).getByText('未儲存變更')).toBeInTheDocument()
    fireEvent.click(within(aside).getByRole('button', { name: /^EEG 引擎/ }))
    expect(within(main).getByRole('heading', { name: 'EEG 引擎設定' })).toBeInTheDocument()
    fireEvent.click(within(aside).getByRole('button', { name: /^遠端後端/ }))
    expect(within(main).getByLabelText('Backend URL')).toHaveValue('http://x570:8788')
    expect(within(main).getByLabelText('API Token')).toHaveValue('secret-token-1')
    expect(within(main).getByText('未儲存變更')).toBeInTheDocument()

    // Restore resets the draft to the saved values.
    fireEvent.click(within(main).getByRole('button', { name: '還原' }))
    expect(within(main).getByLabelText('Backend URL')).toHaveValue('http://x570:8787')
    expect(within(main).getByLabelText('API Token')).toHaveValue('')
    expect(within(main).queryByText('未儲存變更')).not.toBeInTheDocument()

    // Save a token: it is sent once, cleared from the form and masked in the UI.
    fireEvent.change(within(main).getByLabelText('API Token'), { target: { value: 'secret-token-1' } })
    fireEvent.click(within(main).getByRole('button', { name: '儲存' }))
    await waitFor(() =>
      expect(mia.api.backend.saveConfig).toHaveBeenLastCalledWith({
        url: 'http://x570:8787',
        token: 'secret-token-1'
      })
    )
    expect(await within(main).findByText('已儲存 Token（已遮蔽）')).toBeInTheDocument()
    expect(within(main).getByLabelText('API Token')).toHaveValue('')
    expect(main.textContent).not.toContain('secret-token-1')
    expect(summaryValue(sidePane, '後端 Token')).toBe('已儲存（已遮蔽）')
    expect(within(main).getByLabelText('清除已儲存的 Token')).not.toBeChecked()

    // Saving a new URL without a token keeps the existing token.
    fireEvent.change(within(main).getByLabelText('Backend URL'), { target: { value: 'http://x570:9999' } })
    fireEvent.click(within(main).getByRole('button', { name: '儲存' }))
    await waitFor(() =>
      expect(mia.api.backend.saveConfig).toHaveBeenLastCalledWith({ url: 'http://x570:9999' })
    )
    expect(useAppStore.getState().snapshot?.backend).toEqual({ url: 'http://x570:9999', hasToken: true })

    // Checking "clear token" disables the token field and saves clearToken.
    fireEvent.click(within(main).getByLabelText('清除已儲存的 Token'))
    expect(within(main).getByLabelText('API Token')).toBeDisabled()
    fireEvent.click(within(main).getByRole('button', { name: '儲存' }))
    await waitFor(() =>
      expect(mia.api.backend.saveConfig).toHaveBeenLastCalledWith({
        url: 'http://x570:9999',
        clearToken: true
      })
    )
    await waitFor(() => expect(within(main).getByText('尚未儲存 Token。')).toBeInTheDocument())
    expect(within(main).queryByLabelText('清除已儲存的 Token')).not.toBeInTheDocument()
    expect(useAppStore.getState().snapshot?.backend).toEqual({ url: 'http://x570:9999', hasToken: false })
    expect(summaryValue(sidePane, '後端 Token')).toBe('未儲存')
  })

  it('shows weak storage warning and surfaces save errors without discarding the draft', async () => {
    install({ backend: { url: 'http://x570:8787', hasToken: true, tokenWeakStorage: true } })
    const { main, sidePane } = await openBackendSettings()
    expect(within(main).getByText(/已儲存 Token（已遮蔽；系統金鑰儲存較弱）/)).toBeInTheDocument()
    expect(summaryValue(sidePane, '遠端後端')).toBe('http://x570:8787')
    expect(summaryValue(sidePane, '後端 Token')).toBe('已儲存（已遮蔽；弱儲存）')

    fns.backendSaveConfig = async () => ({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: '設定無效',
        details: JSON.stringify([{ field: 'url', message: '後端拒絕此 URL' }])
      }
    })
    fireEvent.change(within(main).getByLabelText('Backend URL'), { target: { value: 'http://x570:9999' } })
    fireEvent.click(within(main).getByRole('button', { name: '儲存' }))
    expect(await within(main).findByText('儲存失敗：後端拒絕此 URL')).toBeInTheDocument()
    expect(within(main).getByLabelText('Backend URL')).toHaveValue('http://x570:9999')
    expect(within(main).getByText('未儲存變更')).toBeInTheDocument()
    expect(useAppStore.getState().snapshot?.backend.url).toBe('http://x570:8787')
  })

  it('tests the saved connection: pending, success details and failure messages', async () => {
    install({ backend: { url: 'http://x570:8787', hasToken: true } })
    const { main, sidePane } = await openBackendSettings()
    expect(summaryValue(sidePane, '後端 Token')).toBe('已儲存（已遮蔽）')

    const pending = deferred<Result<BackendConnectionStatus>>()
    fns.backendTestConnection = vi.fn(() => pending.promise)
    fireEvent.click(within(main).getByRole('button', { name: '測試連線' }))
    await waitFor(() => expect(within(main).getByRole('button', { name: '測試中…' })).toBeDisabled())
    expect(fns.backendTestConnection).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending.resolve({
        ok: true,
        data: {
          state: 'success',
          latencyMs: 42,
          info: {
            service: 'mia-backend',
            version: '0.1.0',
            pythonVersion: '3.12.16',
            mneVersion: '1.13.2',
            torchVersion: '2.14.1+cu130',
            cudaAvailable: true,
            deviceName: 'NVIDIA GeForce RTX 4090'
          }
        }
      })
    })
    const success = await within(main).findByRole('status', { name: '後端連線狀態' })
    expect(success).toHaveTextContent('連線成功（42 ms）')
    expect(summaryValue(success, '服務')).toBe('mia-backend 0.1.0')
    expect(summaryValue(success, 'PyTorch')).toBe('2.14.1+cu130')
    expect(summaryValue(success, 'CUDA')).toBe('可用')
    expect(summaryValue(success, '裝置')).toBe('NVIDIA GeForce RTX 4090')
    expect(summaryValue(success, 'MNE')).toBe('1.13.2')
    expect(summaryValue(success, 'Python')).toBe('3.12.16')
    expect(within(main).getByRole('button', { name: '測試連線' })).toBeEnabled()

    fns.backendTestConnection = vi.fn(async () => ({
      ok: true,
      data: { state: 'error', message: '連線逾時（5 秒內未回應）' }
    }))
    fireEvent.click(within(main).getByRole('button', { name: '測試連線' }))
    const failure = await within(main).findByRole('alert', { name: '後端連線狀態' })
    expect(failure).toHaveTextContent('連線失敗')
    expect(failure).toHaveTextContent('連線逾時（5 秒內未回應）')

    // Connection failure message is readable for unconfigured backends too.
    fns.backendTestConnection = vi.fn(async () => ({
      ok: false,
      error: { code: 'HTTP_ERROR', message: '後端回應 HTTP 500' }
    }))
    fireEvent.click(within(main).getByRole('button', { name: '測試連線' }))
    await waitFor(() =>
      expect(within(main).getByRole('alert', { name: '後端連線狀態' })).toHaveTextContent('後端回應 HTTP 500')
    )
  })
})

describe('EEG remote GPU analysis', () => {
  const meta1 = sampleEegMeta({ fileId: 'f1', path: '/data/first.edf', name: 'first.edf' })
  const meta2 = sampleEegMeta({
    fileId: 'f2',
    path: '/data/second.edf',
    name: 'second.edf',
    durationSec: 8,
    channels: [
      { name: 'C3', type: 'eeg', unit: 'µV' },
      { name: 'C4', type: 'eeg', unit: 'µV' }
    ]
  })

  async function openEegFile(meta: EegMetadata) {
    await renderHydratedApp()
    clickNav('EEG')
    const main = document.querySelector('[data-module="eeg"]') as HTMLElement
    const aside = document.querySelector('aside.module-aside') as HTMLElement
    const sidePane = document.querySelector('aside.side-pane') as HTMLElement
    await waitFor(() => expect(main).not.toHaveAttribute('hidden'))
    fns.eegLoad = async (path: string) => {
      if (path === meta1.path) return { ok: true as const, data: meta1 }
      if (path === meta2.path) return { ok: true as const, data: meta2 }
      return { ok: true as const, data: { ...meta, path } }
    }
    mia.eegPickPath = meta.path
    fireEvent.click(within(main).getByRole('button', { name: '開啟 EEG 檔案' }))
    await waitFor(() => expect(useEegStore.getState().activeFileId).toBe(meta.fileId))
    await waitFor(() => expect(within(main).getByRole('region', { name: 'EEG 波形檢視器' })).toBeInTheDocument())
    return { main, aside, sidePane }
  }

  it('shows setup guidance when no backend URL is configured and links to settings', async () => {
    install()
    const { sidePane } = await openEegFile(meta1)
    const section = within(sidePane).getByRole('region', { name: '遠端 GPU 分析' })
    expect(section).toHaveTextContent('尚未設定遠端後端')
    expect(within(section).queryByRole('button', { name: '執行遠端分析' })).not.toBeInTheDocument()
    fireEvent.click(within(section).getByRole('button', { name: '前往設定' }))
    await waitFor(() => expect(useAppStore.getState().activeModule).toBe('settings'))
    expect(useAppStore.getState().settingsCategory).toBe('backend')
    expect(screen.getByRole('heading', { name: '遠端後端設定' })).toBeInTheDocument()
  })

  it('runs analysis, displays device and channel table, reports errors without breaking waveform, and clears on file switch', async () => {
    install({ backend: { url: 'http://x570:8787', hasToken: true } })
    const pending = deferred<Result<BackendEegAnalysisResult>>()
    fns.backendAnalyzeEeg = vi.fn(() => pending.promise)
    const { main, aside, sidePane } = await openEegFile(meta1)
    await waitFor(() => expect(within(main).getByRole('img', { name: 'EEG 波形畫布' })).toBeInTheDocument())

    const section = within(sidePane).getByRole('region', { name: '遠端 GPU 分析' })
    expect(section).toHaveTextContent('後端：http://x570:8787')
    const runButton = within(section).getByRole('button', { name: '執行遠端分析' })
    fireEvent.click(runButton)
    await waitFor(() => expect(within(section).getByRole('button', { name: '分析中…' })).toBeDisabled())
    expect(fns.backendAnalyzeEeg).toHaveBeenCalledWith('/data/first.edf')

    const analysis = sampleBackendAnalysis({
      engine: {
        name: 'torch-welch-bandpower',
        version: '0.1.0',
        device: 'cuda:0',
        torchVersion: '2.14.1+cu130',
        cudaAvailable: true,
        deviceName: 'NVIDIA GeForce RTX 4090',
        mneVersion: '1.13.2',
        pythonVersion: '3.12.16'
      }
    })
    await act(async () => {
      pending.resolve({ ok: true, data: analysis })
    })

    const table = await within(section).findByRole('table', { name: '遠端分析結果' })
    expect(section.textContent).toContain('CUDA（NVIDIA GeForce RTX 4090）')
    expect(section.textContent).toContain('PyTorch 2.14.1+cu130')
    expect(section.textContent).toContain('MNE 1.13.2')
    expect(section.textContent).toContain('耗時 123 ms')
    expect(section.textContent).toContain('分析長度 10.00 秒')
    expect(within(table).getAllByRole('row')).toHaveLength(5)
    const pzRow = within(table).getByRole('row', { name: /Pz/ })
    expect(pzRow).toHaveTextContent('10.0')
    expect(pzRow).toHaveTextContent('50')
    const fzRow = within(table).getByRole('row', { name: /Fz/ })
    expect(fzRow).toHaveTextContent('6.0')
    expect(within(section).getByRole('button', { name: '執行遠端分析' })).toBeEnabled()

    // Failure: readable error, previous result cleared, waveform & local controls keep working.
    fns.backendAnalyzeEeg = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'BACKEND_UNAUTHORIZED', message: '後端驗證失敗（HTTP 401）：請檢查 API Token' }
    }))
    fireEvent.click(within(section).getByRole('button', { name: '執行遠端分析' }))
    await waitFor(() =>
      expect(within(section).getByRole('alert')).toHaveTextContent(
        '遠端分析失敗：後端驗證失敗（HTTP 401）：請檢查 API Token'
      )
    )
    expect(within(section).queryByRole('table', { name: '遠端分析結果' })).not.toBeInTheDocument()
    expect(within(main).getByRole('img', { name: 'EEG 波形畫布' })).toBeInTheDocument()
    expect(within(sidePane).getByRole('img', { name: /功率譜密度圖/ })).toBeInTheDocument()
    const signalCallsBefore = (mia.api.eeg.signal as unknown as ReturnType<typeof vi.fn>).mock.calls.length
    fireEvent.change(within(main).getByLabelText('視窗長度（秒）'), { target: { value: '4' } })
    await waitFor(() =>
      expect((mia.api.eeg.signal as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(signalCallsBefore)
    )
    expect(within(section).getByRole('button', { name: '執行遠端分析' })).toBeEnabled()

    // A successful re-run works again.
    fns.backendAnalyzeEeg = vi.fn(async () => ({ ok: true as const, data: analysis }))
    fireEvent.click(within(section).getByRole('button', { name: '執行遠端分析' }))
    await within(section).findByRole('table', { name: '遠端分析結果' })
    expect(within(section).queryByRole('alert')).not.toBeInTheDocument()

    // Opening another file clears the previous analysis result.
    fns.eegLoad = async (path: string) => ({ ok: true as const, data: path === meta2.path ? meta2 : meta1 })
    mia.eegPickPath = meta2.path
    fireEvent.click(within(aside).getByRole('button', { name: '開啟 EEG 檔案' }))
    await waitFor(() => expect(useEegStore.getState().activeFileId).toBe('f2'))
    await waitFor(() =>
      expect(within(sidePane).queryByRole('table', { name: '遠端分析結果' })).not.toBeInTheDocument()
    )
    expect(useEegStore.getState().analysis).toBeNull()
    expect(useEegStore.getState().analysisError).toBeNull()

    // Switching back to the first file keeps the cleared state (no stale analysis).
    fireEvent.click(within(aside).getByRole('button', { name: /first\.edf/ }))
    await waitFor(() => expect(useEegStore.getState().activeFileId).toBe('f1'))
    expect(within(sidePane).queryByRole('table', { name: '遠端分析結果' })).not.toBeInTheDocument()
  })

  it('ignores analysis results that arrive after switching to another file', async () => {
    install({ backend: { url: 'http://x570:8787', hasToken: true } })
    const pending = deferred<Result<BackendEegAnalysisResult>>()
    fns.backendAnalyzeEeg = vi.fn(() => pending.promise)
    const { aside, sidePane } = await openEegFile(meta1)
    const section = within(sidePane).getByRole('region', { name: '遠端 GPU 分析' })
    fireEvent.click(within(section).getByRole('button', { name: '執行遠端分析' }))
    await waitFor(() => expect(within(section).getByRole('button', { name: '分析中…' })).toBeDisabled())

    fns.eegLoad = async (path: string) => ({ ok: true as const, data: path === meta2.path ? meta2 : meta1 })
    mia.eegPickPath = meta2.path
    fireEvent.click(within(aside).getByRole('button', { name: '開啟 EEG 檔案' }))
    await waitFor(() => expect(useEegStore.getState().activeFileId).toBe('f2'))

    await act(async () => {
      pending.resolve({ ok: true, data: sampleBackendAnalysis() })
    })
    expect(useEegStore.getState().analysis).toBeNull()
    expect(within(sidePane).queryByRole('table', { name: '遠端分析結果' })).not.toBeInTheDocument()
  })
})

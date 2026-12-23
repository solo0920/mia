// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { usePyTorchStore } from '../../src/renderer/src/store/pytorch-store'
import { clickNav, renderHydratedApp } from './helpers/app'
import {
  createMockMia,
  defaultSnapshot,
  installMia,
  removeMia,
  sampleImportedVsCodeTheme,
  setWindowWidth,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

let mia: MockMiaController
let fns: Record<string, unknown>

function install(options: { timeout?: number; windowSec?: number; pythonPath?: string | null; warning?: string | null } = {}) {
  const snapshot = defaultSnapshot()
  if (options.timeout !== undefined) snapshot.settings.pacsTimeoutMs = options.timeout
  if (options.windowSec !== undefined) snapshot.settings.eegDefaultWindowSec = options.windowSec
  if (options.pythonPath !== undefined) snapshot.settings.pythonPath = options.pythonPath
  snapshot.warning = options.warning ?? null
  mia = createMockMia({ snapshot })
  fns = (mia.api as unknown as { __renderFns: Record<string, unknown> }).__renderFns
  installMia(mia.api)
}

function summaryValue(root: HTMLElement, label: string): string | null {
  const dt = Array.from(root.querySelectorAll('dt')).find((el) => el.textContent === label)
  return dt?.nextElementSibling?.textContent ?? null
}

async function openSettings(category?: '一般' | 'EEG 引擎' | '遠端後端' | 'PyTorch 主題' | '資料集' | '關於') {
  await renderHydratedApp()
  clickNav('設定')
  const main = document.querySelector('[data-module="settings"]') as HTMLElement
  const aside = document.querySelector('aside.module-aside') as HTMLElement
  const sidePane = document.querySelector('aside.side-pane') as HTMLElement
  await waitFor(() => expect(within(main).getByRole('heading', { name: '一般設定' })).toBeInTheDocument())
  if (category) {
    fireEvent.click(within(aside).getByRole('button', { name: new RegExp(`^${category}`) }))
  }
  return { main, aside, sidePane }
}

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  install()
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
  removeMia()
})

describe('Settings navigation, summary and general form', () => {
  it('shows categories, effective settings side pane and populated general fields', async () => {
    const { main, aside, sidePane } = await openSettings()
    const categories = within(aside).getAllByRole('button')
    expect(categories).toHaveLength(8)
    expect(categories[0]).toHaveTextContent('一般')
    expect(categories[1]).toHaveTextContent('EEG 引擎')
    expect(categories[2]).toHaveTextContent('遠端後端')
    expect(categories[3]).toHaveTextContent('PyTorch 主題')
    expect(categories[4]).toHaveTextContent('資料集')
    expect(categories[5]).toHaveTextContent('資料來源')
    expect(categories[6]).toHaveTextContent('外部驗證')
    expect(categories[7]).toHaveTextContent('關於')
    expect(categories[0]).toHaveAttribute('aria-current', 'page')

    // Backend settings summary in the side pane.
    expect(summaryValue(sidePane, '遠端後端')).toBe('未設定')
    expect(summaryValue(sidePane, '後端 Token')).toBe('未儲存')

    expect(within(main).getByLabelText('PACS 逾時（毫秒）')).toHaveValue(10000)
    expect(within(main).getByLabelText('EEG 預設時間視窗（秒）')).toHaveValue(10)
    expect(within(main).getByRole('button', { name: '儲存' })).toBeDisabled()
    expect(within(main).getByRole('button', { name: '還原' })).toBeDisabled()
    expect(within(main).queryByText('未儲存變更')).not.toBeInTheDocument()

    expect(within(sidePane).getByRole('heading', { name: '目前生效設定' })).toBeInTheDocument()
    expect(summaryValue(sidePane, 'PACS 逾時')).toBe('10000 ms')
    expect(summaryValue(sidePane, 'EEG 預設時間視窗')).toBe('10 秒')
    expect(summaryValue(sidePane, 'Python 解譯器')).toBe('自動解析')
    expect(summaryValue(sidePane, '應用程式版本')).toBe('0.1.0')
    expect(summaryValue(sidePane, 'Electron')).toBe('45.8.2')
    expect(summaryValue(sidePane, '平台 / 架構')).toBe('linux / x64')
    expect(summaryValue(sidePane, '使用者資料目錄')).toBe('/tmp/mia-user-data')

    // Switch categories via aside.
    fireEvent.click(within(aside).getByRole('button', { name: /^EEG 引擎/ }))
    expect(within(aside).getByRole('button', { name: /^EEG 引擎/ })).toHaveAttribute('aria-current', 'page')
    expect(within(main).getByRole('heading', { name: 'EEG 引擎設定' })).toBeInTheDocument()
    fireEvent.click(within(aside).getByRole('button', { name: /^關於/ }))
    expect(within(main).getByRole('heading', { name: '關於 MIA' })).toBeInTheDocument()
  })

  it('validates live, keeps unsaved drafts across categories, restores, saves and updates the summary', async () => {
    const { main, aside, sidePane } = await openSettings()
    const timeoutInput = within(main).getByLabelText('PACS 逾時（毫秒）') as HTMLInputElement
    const windowInput = within(main).getByLabelText('EEG 預設時間視窗（秒）') as HTMLInputElement

    // Invalid timeout: live field error, save disabled, dirty indicator visible.
    fireEvent.change(timeoutInput, { target: { value: '50' } })
    expect(await within(main).findByText(/PACS 逾時必須是 1000–120000 之間的整數/)).toBeInTheDocument()
    expect(within(main).getByRole('button', { name: '儲存' })).toBeDisabled()
    expect(within(main).getByText('未儲存變更')).toBeInTheDocument()
    const updateCalls = (mia.api.settings.update as unknown as ReturnType<typeof vi.fn>).mock.calls
    expect(updateCalls.some((call) => call[0] && 'pacsTimeoutMs' in (call[0] as object))).toBe(false)

    // Draft survives switching to another category and back.
    fireEvent.click(within(aside).getByRole('button', { name: /^EEG 引擎/ }))
    expect(within(main).getByRole('heading', { name: 'EEG 引擎設定' })).toBeInTheDocument()
    fireEvent.click(within(aside).getByRole('button', { name: /^一般/ }))
    expect(within(main).getByLabelText('PACS 逾時（毫秒）')).toHaveValue(50)
    expect(within(main).getByText(/PACS 逾時必須是 1000–120000 之間的整數/)).toBeInTheDocument()
    expect(within(main).getByText('未儲存變更')).toBeInTheDocument()
    expect(within(sidePane).getByText('10000 ms')).toBeInTheDocument()

    // 還原 resets to saved values and clears dirty state.
    fireEvent.click(within(main).getByRole('button', { name: '還原' }))
    expect(within(main).getByLabelText('PACS 逾時（毫秒）')).toHaveValue(10000)
    expect(within(main).queryByText('未儲存變更')).not.toBeInTheDocument()
    expect(within(main).getByRole('button', { name: '儲存' })).toBeDisabled()

    // Valid timeout: save calls the bridge, shows success, clears dirty indicator.
    fireEvent.change(within(main).getByLabelText('PACS 逾時（毫秒）'), { target: { value: '20000' } })
    expect(within(main).getByText('未儲存變更')).toBeInTheDocument()
    expect(within(main).getByRole('button', { name: '儲存' })).toBeEnabled()
    fireEvent.click(within(main).getByRole('button', { name: '儲存' }))
    await waitFor(() =>
      expect(mia.api.settings.update).toHaveBeenCalledWith({ pacsTimeoutMs: 20000, eegDefaultWindowSec: 10 })
    )
    expect(await within(main).findByText('已儲存設定')).toBeInTheDocument()
    expect(within(main).queryByText('未儲存變更')).not.toBeInTheDocument()
    expect(within(main).getByLabelText('PACS 逾時（毫秒）')).toHaveValue(20000)
    expect(within(sidePane).getByText('20000 ms')).toBeInTheDocument()
    expect(useAppStore.getState().snapshot?.settings.pacsTimeoutMs).toBe(20000)

    // EEG default window bounds are validated live as well.
    fireEvent.change(within(main).getByLabelText('EEG 預設時間視窗（秒）'), { target: { value: '120' } })
    expect(await within(main).findByText(/EEG 預設時間視窗必須介於 1–60 秒/)).toBeInTheDocument()
    expect(within(main).getByRole('button', { name: '儲存' })).toBeDisabled()
    fireEvent.change(within(main).getByLabelText('EEG 預設時間視窗（秒）'), { target: { value: '5' } })
    expect(within(main).queryByText(/EEG 預設時間視窗必須/)).not.toBeInTheDocument()
    fireEvent.click(within(main).getByRole('button', { name: '儲存' }))
    await waitFor(() =>
      expect(mia.api.settings.update).toHaveBeenLastCalledWith({ pacsTimeoutMs: 20000, eegDefaultWindowSec: 5 })
    )
    await waitFor(() => expect(within(sidePane).getByText('5 秒')).toBeInTheDocument())
    expect(within(main).getByLabelText('EEG 預設時間視窗（秒）')).toHaveValue(5)
  })

  it('shows save failures without discarding the draft', async () => {
    const { main } = await openSettings()
    fns.settingsUpdate = async () => ({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: '設定儲存失敗',
        details: JSON.stringify([{ field: 'pacsTimeoutMs', message: '伺服器拒絕此逾時值' }])
      }
    })
    fireEvent.change(within(main).getByLabelText('PACS 逾時（毫秒）'), { target: { value: '15000' } })
    fireEvent.click(within(main).getByRole('button', { name: '儲存' }))
    expect(await within(main).findByText('儲存失敗：伺服器拒絕此逾時值')).toBeInTheDocument()
    expect(within(main).getByLabelText('PACS 逾時（毫秒）')).toHaveValue(15000)
    expect(within(main).getByText('未儲存變更')).toBeInTheDocument()
    expect(useAppStore.getState().snapshot?.settings.pacsTimeoutMs).toBe(10000)
  })

  it('resets general settings to defaults immediately after confirmation', async () => {
    install({ timeout: 30000, windowSec: 25, pythonPath: '/venv/bin/python' })
    const { main, sidePane } = await openSettings()
    expect(within(main).getByLabelText('PACS 逾時（毫秒）')).toHaveValue(30000)
    expect(within(main).getByLabelText('EEG 預設時間視窗（秒）')).toHaveValue(25)

    const confirm = window.confirm as unknown as ReturnType<typeof vi.fn>
    confirm.mockReturnValueOnce(false)
    fireEvent.click(within(main).getByRole('button', { name: '重設為預設值' }))
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(mia.api.settings.resetDefaults).not.toHaveBeenCalled()
    expect(within(main).getByLabelText('PACS 逾時（毫秒）')).toHaveValue(30000)

    confirm.mockReturnValueOnce(true)
    fireEvent.click(within(main).getByRole('button', { name: '重設為預設值' }))
    await waitFor(() => expect(mia.api.settings.resetDefaults).toHaveBeenCalledTimes(1))
    expect(await within(main).findByText('已重設為預設值')).toBeInTheDocument()
    expect(within(main).getByLabelText('PACS 逾時（毫秒）')).toHaveValue(10000)
    expect(within(main).getByLabelText('EEG 預設時間視窗（秒）')).toHaveValue(10)
    expect(within(sidePane).getByText('10000 ms')).toBeInTheDocument()
    expect(within(sidePane).getByText('10 秒')).toBeInTheDocument()
    expect(summaryValue(sidePane, 'Python 解譯器')).toBe('自動解析')
    expect(within(main).queryByText('未儲存變更')).not.toBeInTheDocument()
  })

  it('shows a warning banner when the settings file was corrupted and recovered', async () => {
    install({ warning: '設定檔內容損毀，已備份為 mia-settings.json.bak 並以預設值啟動。' })
    const { main } = await openSettings()
    const alert = within(main).getByRole('alert')
    expect(alert).toHaveTextContent('設定檔警示：')
    expect(alert).toHaveTextContent('設定檔內容損毀，已備份為 mia-settings.json.bak')
  })
})

describe('EEG engine settings', () => {
  it('shows not-started engine state and candidate path, tests the saved engine with success/failure feedback', async () => {
    mia.engineStatus = { state: 'not-started', candidate: '/project/.venv/bin/python', resolvedFrom: '.venv' }
    const { main } = await openSettings('EEG 引擎')
    expect(within(main).getByRole('heading', { name: 'EEG 引擎設定' })).toBeInTheDocument()
    await waitFor(() => expect(within(main).getByText('未啟動')).toBeInTheDocument())
    expect(summaryValue(main, '解析到的解譯器')).toBe('/project/.venv/bin/python')
    expect(summaryValue(main, '解析來源')).toBe('專案 .venv')
    expect(within(main).queryByText('MNE 版本')).not.toBeInTheDocument()
    expect(within(main).getByLabelText('Python 解譯器路徑')).toHaveValue('')

    // Test engine (uses the saved setting, no argument).
    const testEngine = mia.api.eeg.testEngine as unknown as ReturnType<typeof vi.fn>
    fns.eegTestEngine = vi.fn(async () => ({
      ok: true,
      data: {
        state: 'ready',
        pythonVersion: '3.12.16',
        mneVersion: '1.13.2',
        pythonPath: '/project/.venv/bin/python'
      }
    }))
    fireEvent.click(within(main).getByRole('button', { name: '測試引擎' }))
    await waitFor(() => expect(within(main).getByRole('status', { name: '引擎測試結果' })).toBeInTheDocument())
    expect(testEngine).toHaveBeenCalledTimes(1)
    expect(testEngine.mock.calls[0]).toEqual([])
    const success = within(main).getByRole('status', { name: '引擎測試結果' })
    expect(success).toHaveTextContent('測試成功')
    expect(success).toHaveTextContent('Python 3.12.16')
    expect(success).toHaveTextContent('MNE 1.13.2')

    // Failure feedback is readable and the rest of the page remains usable.
    fns.eegTestEngine = vi.fn(async () => ({
      ok: true,
      data: { state: 'unavailable', message: '無法執行 Python：ENOENT（找不到檔案）' }
    }))
    fireEvent.click(within(main).getByRole('button', { name: '測試引擎' }))
    await waitFor(() => expect(within(main).getByRole('alert', { name: '引擎測試結果' })).toBeInTheDocument())
    const failure = within(main).getByRole('alert', { name: '引擎測試結果' })
    expect(failure).toHaveTextContent('測試失敗')
    expect(failure).toHaveTextContent('無法執行 Python：ENOENT（找不到檔案）')
    expect(within(main).getByLabelText('Python 解譯器路徑')).toBeEnabled()
    expect(within(main).getByRole('button', { name: '測試引擎' })).toBeEnabled()
  })

  it('saves a new pythonPath, restores drafts, and reflects engine status changes from events', async () => {
    mia.engineStatus = {
      state: 'ready',
      mneVersion: '1.13.2',
      pythonVersion: '3.12.16',
      pythonPath: '/venv/bin/python',
      resolvedFrom: 'setting'
    }
    const { main, sidePane } = await openSettings('EEG 引擎')
    await waitFor(() => expect(within(main).getByText('就緒')).toBeInTheDocument())
    expect(summaryValue(main, 'MNE 版本')).toBe('1.13.2')
    expect(summaryValue(main, 'Python 版本')).toBe('3.12.16')
    expect(summaryValue(main, '解析來源')).toBe('應用程式設定')
    expect(summaryValue(main, '解析到的解譯器')).toBe('/venv/bin/python')

    const input = within(main).getByLabelText('Python 解譯器路徑') as HTMLInputElement
    fireEvent.change(input, { target: { value: '/opt/python3/bin/python3' } })
    expect(within(main).getByText('未儲存變更')).toBeInTheDocument()
    expect(within(main).getByRole('button', { name: '儲存' })).toBeEnabled()

    // Revert restores saved value.
    fireEvent.click(within(main).getByRole('button', { name: '還原' }))
    expect(input).toHaveValue('')
    expect(within(main).queryByText('未儲存變更')).not.toBeInTheDocument()

    // Save new path.
    fireEvent.change(input, { target: { value: '/opt/python3/bin/python3' } })
    fireEvent.click(within(main).getByRole('button', { name: '儲存' }))
    await waitFor(() => expect(mia.api.settings.update).toHaveBeenCalledWith({ pythonPath: '/opt/python3/bin/python3' }))
    expect(await within(main).findByText('已儲存 Python 解譯器設定')).toBeInTheDocument()
    expect(within(main).queryByText('未儲存變更')).not.toBeInTheDocument()
    expect(within(main).getByLabelText('Python 解譯器路徑')).toHaveValue('/opt/python3/bin/python3')
    expect(summaryValue(sidePane, 'Python 解譯器')).toBe('/opt/python3/bin/python3')

    // Clearing the field saves null (auto-resolve).
    fireEvent.change(within(main).getByLabelText('Python 解譯器路徑'), { target: { value: '   ' } })
    expect(within(main).getByText('未儲存變更')).toBeInTheDocument()
    fireEvent.click(within(main).getByRole('button', { name: '儲存' }))
    await waitFor(() => expect(mia.api.settings.update).toHaveBeenLastCalledWith({ pythonPath: null }))
    await waitFor(() => expect(summaryValue(sidePane, 'Python 解譯器')).toBe('自動解析'))

    // Engine status updates pushed from the main process are reflected live.
    act(() => {
      mia.emitEngineStatus({ state: 'restarting', message: '以新解譯器重新啟動中' })
    })
    await waitFor(() => expect(within(main).getAllByText('重新連線中').length).toBeGreaterThan(0))
    expect(within(main).getByText('以新解譯器重新啟動中')).toBeInTheDocument()
    act(() => {
      mia.emitEngineStatus({ state: 'unavailable', message: '新解譯器缺少 MNE' })
    })
    await waitFor(() => expect(within(main).getAllByText('不可用').length).toBeGreaterThan(0))
    expect(within(main).getByText('新解譯器缺少 MNE')).toBeInTheDocument()
  })
})

describe('About & diagnostics', () => {
  it('lists version/environment info and copies diagnostics to the clipboard', async () => {
    const { main } = await openSettings('關於')
    expect(within(main).getByRole('heading', { name: '關於 MIA' })).toBeInTheDocument()
    expect(summaryValue(main, '應用程式名稱')).toBe('MIA Workstation')
    expect(summaryValue(main, '應用程式版本')).toBe('0.1.0')
    expect(summaryValue(main, 'Electron')).toBe('45.8.2')
    expect(summaryValue(main, 'Chromium')).toBe('140.0.0.0')
    expect(summaryValue(main, 'Node.js')).toBe('22.0.0')
    expect(summaryValue(main, '平台')).toBe('linux')
    expect(summaryValue(main, '架構')).toBe('x64')
    expect(summaryValue(main, '使用者資料目錄')).toBe('/tmp/mia-user-data')

    fireEvent.click(within(main).getByRole('button', { name: '複製診斷資訊' }))
    await waitFor(() => expect(mia.api.clipboard.writeText).toHaveBeenCalledTimes(1))
    const text = (mia.api.clipboard.writeText as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string
    expect(text).toContain('MIA Workstation 0.1.0')
    expect(text).toContain('Electron 45.8.2')
    expect(text).toContain('Chromium 140.0.0.0')
    expect(text).toContain('Node.js 22.0.0')
    expect(text).toContain('linux (x64)')
    expect(text).toContain('/tmp/mia-user-data')
    expect(await within(main).findByText('已複製診斷資訊到剪貼簿')).toBeInTheDocument()

    // Clipboard failure is surfaced.
    ;(mia.api.clipboard.writeText as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      error: { code: 'CLIPBOARD_ERROR', message: '剪貼簿無法使用' }
    })
    fireEvent.click(within(main).getByRole('button', { name: '複製診斷資訊' }))
    expect(await within(main).findByText('複製失敗：剪貼簿無法使用')).toBeInTheDocument()
  })
})

describe('PyTorch syntax theme settings', () => {
  it('moves theme selection and VS Code theme import into Settings and reflects the active theme in the side pane', async () => {
    const themeFile = sampleImportedVsCodeTheme()
    fns.pytorchImportTheme = async () => ({ ok: true, data: themeFile })
    const { main, aside, sidePane } = await openSettings('PyTorch 主題')
    expect(within(main).getByRole('heading', { name: 'PyTorch 語法主題設定' })).toBeInTheDocument()
    const select = within(main).getByRole('combobox', { name: 'PyTorch 語法高亮主題' })
    expect(select).toHaveValue('vscode-dark-plus')
    expect(summaryValue(sidePane, 'PyTorch 語法主題')).toBe('Dark+ (default dark)')
    expect(within(aside).getByRole('button', { name: /^PyTorch 主題/ })).toHaveAttribute('aria-current', 'page')

    fireEvent.change(select, { target: { value: 'vscode-light-plus' } })
    expect(usePyTorchStore.getState().themeId).toBe('vscode-light-plus')
    expect(within(main).getByRole('combobox', { name: 'PyTorch 語法高亮主題' })).toHaveValue('vscode-light-plus')
    expect(summaryValue(sidePane, 'PyTorch 語法主題')).toBe('Light+ (default light)')
    const preview = main.querySelector('.pytorch-theme-preview') as HTMLElement
    expect(preview).toHaveAttribute('data-theme', 'vscode-light-plus')
    expect(preview).toHaveStyle({ backgroundColor: '#ffffff' })

    fireEvent.click(within(main).getByRole('button', { name: '匯入 VS Code 主題…' }))
    await waitFor(() => expect(usePyTorchStore.getState().themeId).toBe('custom'))
    expect(mia.api.pytorch.importTheme).toHaveBeenCalledTimes(1)
    expect(within(main).getByRole('combobox', { name: 'PyTorch 語法高亮主題' })).toHaveValue('custom')
    expect(summaryValue(sidePane, 'PyTorch 語法主題')).toBe('My VS Code Theme')
    expect(main.querySelector('.pytorch-theme-preview')).toHaveAttribute('data-theme', 'vscode-file:/tmp/my-theme.json')

    // PyTorch module no longer owns theme controls; it only renders source/analysis modes.
    clickNav('PyTorch')
    const pytorchMain = document.querySelector('[data-module="pytorch"]') as HTMLElement
    await waitFor(() => expect(within(pytorchMain).getByRole('region', { name: '模型原始碼' })).toBeInTheDocument())
    expect(within(pytorchMain).queryByRole('combobox', { name: /語法高亮主題/ })).not.toBeInTheDocument()
    expect(within(pytorchMain).queryByRole('button', { name: '匯入 VS Code 主題…' })).not.toBeInTheDocument()
    expect(pytorchMain.querySelector('.pytorch-context-strip')).toBeNull()
    expect(screen.queryByText(/主題設定已移至/)).not.toBeInTheDocument()
    const codeRegion = within(pytorchMain).getByRole('region', { name: '模型原始碼' })
    expect(codeRegion).toHaveAttribute('data-theme', 'vscode-file:/tmp/my-theme.json')
    expect(codeRegion).toHaveStyle({ backgroundColor: '#102030' })
  })

  it('shows a theme import error in Settings and keeps the previous theme', async () => {
    fns.pytorchImportTheme = async () => ({
      ok: false,
      error: { code: 'THEME_INVALID', message: 'VS Code 主題 JSON 格式無效' }
    })
    const { main } = await openSettings('PyTorch 主題')
    fireEvent.click(within(main).getByRole('button', { name: '匯入 VS Code 主題…' }))
    await waitFor(() => expect(within(main).getByRole('alert')).toHaveTextContent('VS Code 主題 JSON 格式無效'))
    expect(usePyTorchStore.getState().themeId).toBe('vscode-dark-plus')
  })
})

describe('Optional local LLM guide settings', () => {
  it('loads, validates and saves loopback local LLM configuration from Settings', async () => {
    fns.pytorchGetLocalLlmConfig = async () => ({
      ok: true as const,
      data: {
        enabled: false,
        endpoint: null,
        model: null,
        configured: false,
        envOverride: false,
        guidance: '選填本機 LLM 導讀設定；未設定不影響規則 tooltip。'
      }
    })
    const { main } = await openSettings('PyTorch 主題')
    const section = within(main).getByRole('region', { name: '本機 LLM 導讀設定' })
    await waitFor(() =>
      expect(within(section).getByLabelText('本機 LLM endpoint')).toHaveValue('')
    )
    expect(section).toHaveTextContent('未設定不影響規則 tooltip')
    fireEvent.change(within(section).getByLabelText('本機 LLM endpoint'), {
      target: { value: 'http://127.0.0.1:11434/v1/chat/completions' }
    })
    fireEvent.change(within(section).getByLabelText('本機 LLM 模型名稱'), {
      target: { value: 'qwen2.5:3b' }
    })
    fireEvent.click(within(section).getByLabelText('啟用本機 LLM 導讀'))
    fireEvent.click(within(section).getByRole('button', { name: '儲存本機 LLM 設定' }))
    await waitFor(() =>
      expect(mia.api.pytorch.saveLocalLlmConfig).toHaveBeenCalledWith({
        enabled: true,
        endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
        model: 'qwen2.5:3b'
      })
    )
    expect(await within(section).findByText('已儲存本機 LLM 設定。')).toBeInTheDocument()

    // Server-side validation errors are shown and keep the draft for correction.
    fns.pytorchSaveLocalLlmConfig = async () => ({
      ok: false as const,
      error: { code: 'VALIDATION_ERROR', message: '本機 LLM 端點僅允許 loopback' }
    })
    fireEvent.click(within(section).getByRole('button', { name: '儲存本機 LLM 設定' }))
    await waitFor(() =>
      expect(within(section).getByRole('alert')).toHaveTextContent('本機 LLM 端點僅允許 loopback')
    )
    expect(within(section).getByLabelText('本機 LLM endpoint')).toHaveValue(
      'http://127.0.0.1:11434/v1/chat/completions'
    )
  })
})

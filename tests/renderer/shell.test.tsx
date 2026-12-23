// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { NAV_MODULES, NAV_TOOLTIP_DELAY_MS } from '../../src/renderer/src/components/NavRail'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useLayoutStore } from '../../src/renderer/src/store/layout-store'
import { fitLayoutToWindow, DEFAULT_LAYOUT } from '../../src/shared/layout'
import {
  createMockMia,
  defaultSnapshot,
  installCanvasMock,
  installMia,
  removeMia,
  setWindowWidth,
  uninstallCanvasMock
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

let canvasMock: ReturnType<typeof installCanvasMock>

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  installCanvasMock()
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  removeMia()
  uninstallCanvasMock()
})

async function renderHydrated() {
  const utils = render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  return utils
}

function landmarkOrder(): string[] {
  const nav = document.querySelector('nav')
  const asides = Array.from(document.querySelectorAll('aside'))
  const main = document.querySelector('main')
  const elements: Array<Element | null> = [nav, asides[0] ?? null, main, asides[1] ?? null]
  return elements
    .filter((el): el is Element => el !== null)
    .map((el) => el.tagName.toLowerCase() + (el.getAttribute('aria-label') ? `[${el.getAttribute('aria-label')}]` : ''))
}

describe('workbench shell & layout', () => {
  it('renders the four landmarks left-to-right with aside & side pane widths at 1440px', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    render(<App />)

    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    expect(nav).toBeInTheDocument()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const main = screen.getByRole('main')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })

    expect(landmarkOrder()).toEqual([
      'nav[模組導覽]',
      'aside[模組面板]',
      'main',
      'aside[右側資訊面板]'
    ])

    // DOM order matches visual left-to-right order via flex layout.
    expect(nav.compareDocumentPosition(aside) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(aside.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(main.compareDocumentPosition(sidePane) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    expect(aside.style.width).toBe('260px')
    expect(sidePane.style.width).toBe('296px')

    // Top modules are reorderable; account login and settings stay pinned bottom-left.
    const buttons = within(nav).getAllByRole('button')
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'OpenSpec',
      '驗收記錄',
      '首頁',
      'DICOM',
      'PACS',
      '資料下載',
      '資料庫',
      'EEG',
      'PyTorch',
      'Docker',
      '帳號登入',
      '設定'
    ])
    const bottom = nav.querySelector('.nav-bottom') as HTMLElement
    expect(within(bottom).getByRole('button', { name: '帳號登入' })).toHaveAttribute('aria-haspopup', 'dialog')
    expect(within(bottom).getByRole('button', { name: '設定' })).not.toHaveAttribute('draggable', 'true')
    expect(within(nav).getByRole('button', { name: 'OpenSpec' })).toHaveAttribute('draggable', 'true')
    expect(within(nav).getByRole('button', { name: 'OpenSpec' })).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByRole('button', { name: 'EEG' })).not.toHaveAttribute('aria-current')
    await waitFor(() => expect(mia.api.settings.get).toHaveBeenCalled())
  })

  it('keeps the EEG nav button label while describing the switched workbench tooltip', async () => {
    expect(NAV_MODULES.find((module) => module.id === 'eeg')).toEqual({
      id: 'eeg',
      label: 'EEG',
      description: 'EEG：檔案檢視、即時串流（模擬資料）與分析功能'
    })
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydrated()
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    const eegButton = nav.querySelector('button[aria-label="EEG"]') as HTMLButtonElement
    expect(eegButton).toBeInTheDocument()
    expect(eegButton).toHaveAttribute('draggable', 'true')
    vi.useFakeTimers()
    fireEvent.mouseEnter(eegButton)
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'EEG：檔案檢視、即時串流（模擬資料）與分析功能'
    )
    fireEvent.mouseLeave(eegButton)
    vi.useRealTimers()
  })

  it('shows nav button tooltips after a 100ms delay with each page description', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydrated()

    expect(NAV_TOOLTIP_DELAY_MS).toBe(100)
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    expect(NAV_MODULES).toHaveLength(11)
    expect(NAV_MODULES.find((module) => module.id === 'acceptance-records')).toEqual({
      id: 'acceptance-records',
      label: '驗收記錄',
      description: '驗收記錄：唯讀檢視已備份的驗收快照、註記與事件歷史'
    })
    for (const module of NAV_MODULES) {
      const button = within(nav).getByRole('button', { name: module.label })
      expect(button).not.toHaveAttribute('title')
      expect(button).not.toHaveAttribute('aria-describedby')

      vi.useFakeTimers()
      fireEvent.mouseEnter(button)
      act(() => {
        vi.advanceTimersByTime(99)
      })
      expect(screen.queryByRole('tooltip')).toBeNull()

      act(() => {
        vi.advanceTimersByTime(1)
      })
      const tooltip = screen.getByRole('tooltip')
      expect(tooltip).toHaveTextContent(module.description)
      expect(tooltip).toHaveClass('nav-tooltip')
      expect(button).toHaveAttribute('aria-describedby', tooltip.id)

      fireEvent.mouseLeave(button)
      expect(screen.queryByRole('tooltip')).toBeNull()
      expect(button).not.toHaveAttribute('aria-describedby')
      vi.useRealTimers()
    }
  })

  it('shows nav tooltips on keyboard focus and hides them on Escape or blur', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydrated()

    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    const settingsButton = within(nav).getByRole('button', { name: '設定' })
    const pacsButton = within(nav).getByRole('button', { name: 'PACS' })
    vi.useFakeTimers()

    fireEvent.focus(settingsButton)
    act(() => {
      vi.advanceTimersByTime(100)
    })
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip).toHaveTextContent('設定：調整遠端後端、PACS 逾時、EEG 引擎與版本資訊')
    expect(settingsButton).toHaveAttribute('aria-describedby', tooltip.id)

    // Escape dismisses the tooltip without switching modules.
    fireEvent.keyDown(settingsButton, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(settingsButton).not.toHaveAttribute('aria-describedby')
    expect(useAppStore.getState().activeModule).toBe('openspec')

    // Blur before the delay expires cancels the pending tooltip.
    fireEvent.focus(pacsButton)
    act(() => {
      vi.advanceTimersByTime(50)
    })
    fireEvent.blur(pacsButton)
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(pacsButton).not.toHaveAttribute('aria-describedby')

    // Only one nav tooltip is shown at a time.
    const homeButton = within(nav).getByRole('button', { name: '首頁' })
    fireEvent.focus(homeButton)
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(screen.getByRole('tooltip')).toHaveTextContent('首頁：查看捷徑、EEG 引擎狀態與最近開啟項目')
    fireEvent.mouseEnter(pacsButton)
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(screen.getAllByRole('tooltip')).toHaveLength(1)
    expect(screen.getByRole('tooltip')).toHaveTextContent('PACS：設定 DICOMweb／DIMSE 伺服器，查詢並擷取影像')
    expect(homeButton).not.toHaveAttribute('aria-describedby')
    expect(pacsButton).toHaveAttribute('aria-describedby')

    // Leaving with the pointer hides immediately even if the button kept focus after a click.
    fireEvent.mouseLeave(pacsButton)
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(pacsButton).not.toHaveAttribute('aria-describedby')
  })

  it('hides a clicked nav tooltip immediately on mouse leave while focus remains', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydrated()

    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    const settingsButton = within(nav).getByRole('button', { name: '設定' })
    vi.useFakeTimers()

    fireEvent.mouseEnter(settingsButton)
    act(() => {
      settingsButton.focus()
    })
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(screen.getByRole('tooltip')).toHaveTextContent('設定：調整遠端後端、PACS 逾時、EEG 引擎與版本資訊')

    fireEvent.mouseLeave(settingsButton)
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(settingsButton).not.toHaveAttribute('aria-describedby')
    expect(settingsButton).toHaveFocus()
  })

  it('reorders nav buttons by drag and drop and persists the order', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    const first = await renderHydrated()

    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    const labels = (): Array<string | null> =>
      within(nav)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label'))
    const rect = {
      x: 0,
      y: 100,
      top: 100,
      left: 0,
      right: 56,
      bottom: 150,
      width: 56,
      height: 50,
      toJSON: () => ({})
    } as DOMRect

    const eegButton = within(nav).getByRole('button', { name: 'EEG' })
    const openspecItem = within(nav).getByRole('button', { name: 'OpenSpec' }).closest('.nav-item') as HTMLElement
    vi.spyOn(openspecItem, 'getBoundingClientRect').mockReturnValue(rect)

    const dragEvent = (type: string, target: Element, clientY: number): void => {
      fireEvent(target, new MouseEvent(type, { bubbles: true, cancelable: true, clientY }))
    }

    fireEvent.dragStart(eegButton)
    expect(eegButton.closest('.nav-item')).toHaveClass('dragging')
    dragEvent('dragover', openspecItem, 110)
    expect(openspecItem).toHaveClass('drop-before')

    dragEvent('drop', openspecItem, 110)
    fireEvent.dragEnd(eegButton)
    expect(labels()).toEqual([
      'EEG',
      'OpenSpec',
      '驗收記錄',
      '首頁',
      'DICOM',
      'PACS',
      '資料下載',
      '資料庫',
      'PyTorch',
      'Docker',
      '帳號登入',
      '設定'
    ])
    expect(eegButton.closest('.nav-item')).not.toHaveClass('dragging')
    expect(openspecItem).not.toHaveClass('drop-before')
    expect(useAppStore.getState().activeModule).toBe('openspec')
    await waitFor(() =>
      expect(mia.api.settings.update).toHaveBeenLastCalledWith({
        ui: {
          navOrder: ['eeg', 'openspec', 'acceptance-records', 'home', 'dicom', 'pacs', 'downloads', 'library', 'pytorch', 'docker', 'settings']
        }
      })
    )

    // Drop the OpenSpec button after PACS to move it to the end of the top list.
    const pacsItem = within(nav).getByRole('button', { name: 'PACS' }).closest('.nav-item') as HTMLElement
    vi.spyOn(pacsItem, 'getBoundingClientRect').mockReturnValue({ ...rect, top: 400, y: 400, bottom: 450 })
    const openspecButton = within(nav).getByRole('button', { name: 'OpenSpec' })
    fireEvent.dragStart(openspecButton)
    dragEvent('dragover', pacsItem, 440)
    expect(pacsItem).toHaveClass('drop-after')
    dragEvent('drop', pacsItem, 440)
    fireEvent.dragEnd(openspecButton)
    expect(labels()).toEqual([
      'EEG',
      '驗收記錄',
      '首頁',
      'DICOM',
      'PACS',
      'OpenSpec',
      '資料下載',
      '資料庫',
      'PyTorch',
      'Docker',
      '帳號登入',
      '設定'
    ])
    await waitFor(() =>
      expect(mia.api.settings.update).toHaveBeenLastCalledWith({
        ui: {
          navOrder: ['eeg', 'acceptance-records', 'home', 'dicom', 'pacs', 'openspec', 'downloads', 'library', 'pytorch', 'docker', 'settings']
        }
      })
    )

    // Simulate app reload: fresh stores read the persisted order from the snapshot.
    first.unmount()
    resetAllStores()
    await renderHydrated()
    const reloadedNav = screen.getByRole('navigation', { name: '模組導覽' })
    expect(
      within(reloadedNav)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label'))
    ).toEqual(['EEG', '驗收記錄', '首頁', 'DICOM', 'PACS', 'OpenSpec', '資料下載', '資料庫', 'PyTorch', 'Docker', '帳號登入', '設定'])
  })

  it('has no top header or bottom toolbar and places the side pane toggle at the window top-right', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydrated()
    expect(document.querySelector('header')).toBeNull()
    expect(document.querySelector('.title-bar')).toBeNull()
    expect(screen.queryByRole('toolbar', { name: '工作台工具列' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Inspect' })).not.toBeInTheDocument()
    const statusBar = document.querySelector('footer.status-bar') as HTMLElement
    expect(within(statusBar).queryAllByRole('button')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: '右側面板' })).not.toBeInTheDocument()

    expect(document.querySelector('.window-drag-region')).not.toBeNull()
    const paneToggle = screen.getByRole('button', { name: '切換右側面板' })
    expect(paneToggle.closest('.app-shell')).not.toBeNull()
    expect(paneToggle).toHaveClass('side-pane-toggle')
    expect(paneToggle.querySelector('svg')).not.toBeNull()
    expect(paneToggle).toHaveAttribute('aria-controls', 'side-pane')
    expect(paneToggle).toHaveAttribute('aria-expanded', 'true')
    expect(paneToggle).toHaveAttribute('title', '收合右側面板（Ctrl/Cmd+B）')
    fireEvent.click(paneToggle)
    expect(paneToggle).toHaveAttribute('aria-expanded', 'false')
    expect(paneToggle).toHaveAttribute('title', '展開右側面板（Ctrl/Cmd+B）')
    expect(document.querySelector('aside.side-pane')).toHaveAttribute('hidden')
    // Page still starts with the drag region (macOS hidden title bar) and workbench landmarks.
    const shell = document.querySelector('.app-shell') as HTMLElement
    expect(shell.firstElementChild?.classList.contains('window-drag-region')).toBe(true)
    expect(shell.querySelector('.window-drag-region + .workbench')).not.toBeNull()
  })

  it('fits the layout at 1024x640 keeping main ≥ 400px and aside ≥ 200px', () => {
    const fitted = fitLayoutToWindow({ asideWidth: 260, sidePaneWidth: 296, sidePaneCollapsed: false }, 1024)
    const mainWidth = 1024 - 56 - fitted.asideWidth - fitted.sidePaneWidth - 12
    expect(mainWidth).toBeGreaterThanOrEqual(400)
    expect(fitted.asideWidth).toBeGreaterThanOrEqual(200)
    expect(fitted.sidePaneWidth).toBeGreaterThanOrEqual(240)

    setWindowWidth(1024)
    expect(mainWidth).toBe(400)
    expect(fitted.asideWidth).toBe(260)
    expect(fitted.sidePaneWidth).toBe(296)

    // Narrower window yields side pane first, then aside.
    const tiny = fitLayoutToWindow({ asideWidth: 420, sidePaneWidth: 480, sidePaneCollapsed: false }, 1024)
    expect(tiny.sidePaneWidth).toBeGreaterThanOrEqual(240)
    expect(tiny.asideWidth).toBeGreaterThanOrEqual(200)
    expect(1024 - 56 - tiny.asideWidth - tiny.sidePaneWidth - 12).toBeGreaterThanOrEqual(400)
  })

  it('switches modules by click, Enter and Space, updating aria-current, aside and main', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydrated()

    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    const eegButton = within(nav).getByRole('button', { name: 'EEG' })
    fireEvent.click(eegButton)
    expect(eegButton).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByRole('button', { name: '首頁' })).not.toHaveAttribute('aria-current')
    expect(screen.getByRole('heading', { name: 'EEG 檔案與通道' })).toBeInTheDocument()
    expect(screen.getByLabelText('EEG 模組').closest('section')).not.toHaveAttribute('hidden')

    const pacsButton = within(nav).getByRole('button', { name: 'PACS' })
    fireEvent.keyDown(pacsButton, { key: 'Enter' })
    expect(pacsButton).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('heading', { name: 'PACS 伺服器' })).toBeInTheDocument()

    const dicomButton = within(nav).getByRole('button', { name: 'DICOM' })
    fireEvent.keyDown(dicomButton, { key: ' ' })
    expect(dicomButton).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('heading', { name: 'Study / Series 清單' })).toBeInTheDocument()
    expect(document.querySelector('[data-module="eeg"]')).toHaveAttribute('hidden')
    expect(document.querySelector('[data-module="dicom"]')).not.toHaveAttribute('hidden')

    const recordsButton = within(nav).getByRole('button', { name: '驗收記錄' })
    fireEvent.click(recordsButton)
    expect(recordsButton).toHaveAttribute('aria-current', 'page')
    expect(recordsButton.compareDocumentPosition(dicomButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(document.querySelector('[data-module="acceptance-records"]')).not.toHaveAttribute('hidden')
    expect(document.querySelector('[data-module="dicom"]')).toHaveAttribute('hidden')
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    expect(within(aside).getByRole('heading', { name: '驗收記錄' })).toBeInTheDocument()
    expect(screen.getByLabelText('驗收記錄模組')).toBeInTheDocument()
  })

  it('keeps modules mounted so their state survives module switches', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    render(<App />)
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    const eegHost = document.querySelector('[data-module="eeg"]') as HTMLElement
    const dicomHost = document.querySelector('[data-module="dicom"]') as HTMLElement
    expect(eegHost.hidden).toBe(true)
    expect(dicomHost.hidden).toBe(true)

    fireEvent.click(within(nav).getByRole('button', { name: 'DICOM' }))
    expect(dicomHost.hidden).toBe(false)
    const instanceRowBefore = document.querySelector('[data-module="dicom"]')
    fireEvent.click(within(nav).getByRole('button', { name: 'EEG' }))
    expect(dicomHost.hidden).toBe(true)
    fireEvent.click(within(nav).getByRole('button', { name: 'DICOM' }))
    expect(document.querySelector('[data-module="dicom"]')).toBe(instanceRowBefore)
    expect(dicomHost.hidden).toBe(false)
  })

  it('toggles the side pane from the top-right button, Ctrl/Cmd+B, and expands main after collapsing', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydrated()

    const toggle = screen.getByRole('button', { name: '切換右側面板' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(toggle).toHaveAttribute('aria-controls', 'side-pane')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(sidePane).not.toHaveAttribute('hidden')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(sidePane).toHaveAttribute('hidden')
    // Resizer for the side pane disappears while collapsed; aside resizer stays.
    expect(screen.queryByRole('separator', { name: '調整右側面板寬度' })).not.toBeInTheDocument()
    expect(screen.getByRole('separator', { name: '調整模組面板寬度' })).toBeInTheDocument()
    // Toggle button remains visible and operable while collapsed.
    expect(toggle).toBeVisible()
    expect(toggle).toBeEnabled()

    // Ctrl+B expands again.
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(sidePane).not.toHaveAttribute('hidden')

    // Cmd+B collapses (macOS).
    fireEvent.keyDown(window, { key: 'B', metaKey: true })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens the side pane by default on reload even when old settings stored it collapsed, while preserving width', async () => {
    const snapshot = defaultSnapshot()
    snapshot.settings.layout = { ...DEFAULT_LAYOUT, sidePaneCollapsed: true, sidePaneWidth: 312 }
    const mia = createMockMia({ snapshot })
    installMia(mia.api)
    await renderHydrated()

    expect(screen.getByRole('button', { name: '切換右側面板' })).toHaveAttribute('aria-expanded', 'true')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(sidePane).not.toHaveAttribute('hidden')
    expect(sidePane.style.width).toBe('312px')
    expect(screen.getByRole('separator', { name: '調整右側面板寬度' })).toHaveAttribute(
      'aria-valuenow',
      '312'
    )

    // Collapsing remains a session-only state and does not overwrite persisted layout.
    fireEvent.click(screen.getByRole('button', { name: '切換右側面板' }))
    expect(screen.getByRole('button', { name: '切換右側面板' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    expect(mia.api.settings.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        layout: expect.objectContaining({ sidePaneCollapsed: true })
      })
    )
  })

  it('persists side pane width changes across reload and reopens the pane', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    const first = await renderHydrated()

    const sideResizer = screen.getByRole('separator', { name: '調整右側面板寬度' })
    expect(sideResizer).toHaveAttribute('aria-valuenow', '296')
    fireEvent.keyDown(sideResizer, { key: 'ArrowRight' })
    expect(sideResizer).toHaveAttribute('aria-valuenow', '312')
    fireEvent.click(screen.getByRole('button', { name: '切換右側面板' }))
    expect(screen.getByRole('button', { name: '切換右側面板' })).toHaveAttribute('aria-expanded', 'false')

    await waitFor(() => {
      const layouts = (mia.api.settings.update as unknown as ReturnType<typeof vi.fn>).mock.calls.map(
        (call) => (call[0] as { layout?: { sidePaneWidth?: number } }).layout
      )
      expect(layouts.some((l) => l?.sidePaneWidth === 312)).toBe(true)
    })
    first.unmount()

    // Simulate app reload: fresh stores, snapshot persisted by the mock.
    resetAllStores()
    await renderHydrated()
    expect(screen.getByRole('button', { name: '切換右側面板' })).toHaveAttribute('aria-expanded', 'true')
    const reopened = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(reopened).not.toHaveAttribute('hidden')
    const restored = screen.getByRole('separator', { name: '調整右側面板寬度' })
    expect(restored).toHaveAttribute('aria-valuenow', '312')
  })

  it('clamps keyboard and pointer resizing and resets on double-click', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    render(<App />)

    const asideResizer = screen.getByRole('separator', { name: '調整模組面板寬度' })
    expect(asideResizer).toHaveAttribute('role', 'separator')
    expect(asideResizer).toHaveAttribute('aria-orientation', 'vertical')
    expect(asideResizer).toHaveAttribute('tabindex', '0')
    expect(asideResizer).toHaveAttribute('aria-valuemin', '200')
    expect(asideResizer).toHaveAttribute('aria-valuemax', '420')
    expect(asideResizer).toHaveAttribute('aria-valuenow', '260')

    fireEvent.keyDown(asideResizer, { key: 'ArrowRight' })
    expect(asideResizer).toHaveAttribute('aria-valuenow', '276')
    fireEvent.keyDown(asideResizer, { key: 'ArrowLeft' })
    expect(asideResizer).toHaveAttribute('aria-valuenow', '260')

    // Clamp at minimum (200) and maximum (420).
    for (let i = 0; i < 10; i++) fireEvent.keyDown(asideResizer, { key: 'ArrowLeft' })
    expect(asideResizer).toHaveAttribute('aria-valuenow', '200')
    expect(screen.getByRole('complementary', { name: '模組面板' }).style.width).toBe('200px')
    for (let i = 0; i < 20; i++) fireEvent.keyDown(asideResizer, { key: 'ArrowRight' })
    expect(asideResizer).toHaveAttribute('aria-valuenow', '420')

    // Pointer drag: 30px right from 420 stays clamped at 420, then double-click resets to 260.
    fireEvent.pointerDown(asideResizer, { pointerId: 1, clientX: 100 })
    fireEvent.pointerMove(asideResizer, { pointerId: 1, clientX: 130 })
    fireEvent.pointerUp(asideResizer, { pointerId: 1, clientX: 130 })
    expect(asideResizer).toHaveAttribute('aria-valuenow', '420')
    fireEvent.doubleClick(asideResizer)
    expect(asideResizer).toHaveAttribute('aria-valuenow', '260')

    const sideResizer = screen.getByRole('separator', { name: '調整右側面板寬度' })
    expect(sideResizer).toHaveAttribute('aria-valuemin', '240')
    expect(sideResizer).toHaveAttribute('aria-valuemax', '480')
    fireEvent.keyDown(sideResizer, { key: 'ArrowRight' })
    expect(sideResizer).toHaveAttribute('aria-valuenow', '312')
    fireEvent.keyDown(sideResizer, { key: 'ArrowLeft' })
    expect(sideResizer).toHaveAttribute('aria-valuenow', '296')
    for (let i = 0; i < 10; i++) fireEvent.keyDown(sideResizer, { key: 'ArrowLeft' })
    expect(sideResizer).toHaveAttribute('aria-valuenow', '240')
    fireEvent.doubleClick(sideResizer)
    expect(sideResizer).toHaveAttribute('aria-valuenow', '296')

    // Dragging the side pane resizer left increases its width.
    fireEvent.pointerDown(sideResizer, { pointerId: 2, clientX: 500 })
    fireEvent.pointerMove(sideResizer, { pointerId: 2, clientX: 460 })
    fireEvent.pointerUp(sideResizer, { pointerId: 2, clientX: 460 })
    expect(sideResizer).toHaveAttribute('aria-valuenow', '336')
    expect(screen.getByRole('complementary', { name: '右側資訊面板' }).style.width).toBe('336px')
  })

  it('persists aside width changes through the bridge', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydrated()
    expect(useLayoutStore.getState().asideWidth).toBe(260)
    const asideResizer = screen.getByRole('separator', { name: '調整模組面板寬度' })
    for (let i = 0; i < 4; i++) fireEvent.keyDown(asideResizer, { key: 'ArrowRight' })
    expect(asideResizer).toHaveAttribute('aria-valuenow', '324')
    await waitFor(() =>
      expect(mia.api.settings.update).toHaveBeenCalledWith(
        expect.objectContaining({ layout: expect.objectContaining({ asideWidth: 324 }) })
      )
    )
  })
})

describe('Chrome DevTools controls without an Inspect button', () => {
  it('does not render an Inspect button in the workbench or status bar', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydrated()

    expect(screen.queryByRole('button', { name: 'Inspect' })).not.toBeInTheDocument()
    expect(screen.queryByRole('toolbar', { name: '工作台工具列' })).not.toBeInTheDocument()
    // The bridge still exposes DevTools for the menu, shortcuts and context menu.
    expect(mia.api.devtools.getState).toBeDefined()
    expect(mia.api.devtools.toggle).toBeDefined()
  })
})

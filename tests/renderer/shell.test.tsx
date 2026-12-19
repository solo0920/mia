// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useLayoutStore } from '../../src/renderer/src/store/layout-store'
import { fitLayoutToWindow } from '../../src/shared/layout'
import {
  createMockMia,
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

    // Five nav module buttons with 首頁 current by default.
    const buttons = within(nav).getAllByRole('button')
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['首頁', 'DICOM', 'PACS', 'EEG', '設定'])
    expect(within(nav).getByRole('button', { name: '首頁' })).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByRole('button', { name: 'EEG' })).not.toHaveAttribute('aria-current')
    await waitFor(() => expect(mia.api.settings.get).toHaveBeenCalled())
  })

  it('has no top header and keeps Inspect / side pane controls in the bottom toolbar', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydrated()
    expect(document.querySelector('header')).toBeNull()
    expect(document.querySelector('.title-bar')).toBeNull()
    const toolbar = screen.getByRole('toolbar', { name: '工作台工具列' })
    expect(within(toolbar).getByRole('button', { name: 'Inspect' })).toHaveAttribute('aria-pressed', 'false')
    const paneToggle = within(toolbar).getByRole('button', { name: '切換右側面板' })
    expect(paneToggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(paneToggle)
    expect(paneToggle).toHaveAttribute('aria-expanded', 'false')
    // Page still starts directly with the workbench landmarks.
    const shell = document.querySelector('.app-shell') as HTMLElement
    expect(shell.firstElementChild?.classList.contains('workbench')).toBe(true)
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

  it('toggles the side pane from the toolbar, Ctrl/Cmd+B, and expands main after collapsing', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydrated()

    const toggle = screen.getByRole('button', { name: '切換右側面板' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(sidePane).not.toHaveAttribute('hidden')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(sidePane).toHaveAttribute('hidden')
    // Resizer for the side pane disappears while collapsed; aside resizer stays.
    expect(screen.queryByRole('separator', { name: '調整右側面板寬度' })).not.toBeInTheDocument()
    expect(screen.getByRole('separator', { name: '調整模組面板寬度' })).toBeInTheDocument()
    // Toggle button remains operable while collapsed.
    expect(toggle).toBeEnabled()

    // Ctrl+B expands again.
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(sidePane).not.toHaveAttribute('hidden')

    // Cmd+B collapses (macOS).
    fireEvent.keyDown(window, { key: 'B', metaKey: true })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    await waitFor(() =>
      expect(mia.api.settings.update).toHaveBeenCalledWith(
        expect.objectContaining({ layout: expect.objectContaining({ sidePaneCollapsed: true }) })
      )
    )
  })

  it('persists side pane collapsed state and width across reload', async () => {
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
        (call) => (call[0] as { layout?: { sidePaneCollapsed?: boolean; sidePaneWidth?: number } }).layout
      )
      expect(layouts.some((l) => l?.sidePaneCollapsed === true && l?.sidePaneWidth === 312)).toBe(true)
    })
    first.unmount()

    // Simulate app reload: fresh stores, snapshot persisted by the mock.
    resetAllStores()
    await renderHydrated()
    expect(screen.getByRole('button', { name: '切換右側面板' })).toHaveAttribute('aria-expanded', 'false')
    const hiddenPane = document.querySelector('aside.side-pane')
    expect(hiddenPane).toHaveAttribute('hidden')

    fireEvent.keyDown(window, { key: 'b', ctrlKey: true })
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

describe('Chrome DevTools Inspect button', () => {
  it('toggles DevTools and keeps aria-pressed in sync with external state changes', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    render(<App />)

    const button = screen.getByRole('button', { name: 'Inspect' })
    expect(button).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(button)
    await waitFor(() => expect(button).toHaveAttribute('aria-pressed', 'true'))
    expect(mia.api.devtools.toggle).toHaveBeenCalledTimes(1)

    // DevTools closed externally (e.g., via its own close button or shortcut).
    act(() => {
      mia.emitDevTools({ open: false })
    })
    await waitFor(() => expect(button).toHaveAttribute('aria-pressed', 'false'))

    // External open keeps button state in sync too.
    act(() => {
      mia.emitDevTools({ open: true })
    })
    await waitFor(() => expect(button).toHaveAttribute('aria-pressed', 'true'))
    expect(button).toBeEnabled()
  })
})

// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { renderHydratedApp } from './helpers/app'
import { createMockMia, installMia, removeMia, setWindowWidth, type MockMiaController } from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

let mia: MockMiaController

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  mia = createMockMia()
  installMia(mia.api)
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
  removeMia()
})

function summaryValue(root: HTMLElement, label: string): string | null {
  const dt = Array.from(root.querySelectorAll('dt')).find((el) => el.textContent === label)
  return dt?.nextElementSibling?.textContent ?? null
}

describe('About dialog from native menu', () => {
  it('opens directly from show-about without changing module and shows environment info', async () => {
    await renderHydratedApp()
    expect(useAppStore.getState().activeModule).toBe('openspec')
    expect(screen.queryByRole('dialog', { name: /關於/ })).not.toBeInTheDocument()

    act(() => mia.emitMenu({ type: 'show-about' }))
    const dialog = await screen.findByRole('dialog', { name: '關於 MIA Workstation' })
    expect(useAppStore.getState().activeModule).toBe('openspec')
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(summaryValue(dialog, '應用程式名稱')).toBe('MIA Workstation')
    expect(summaryValue(dialog, '應用程式版本')).toBe('0.1.0')
    expect(summaryValue(dialog, 'Electron')).toBe('45.8.2')
    expect(summaryValue(dialog, 'Chromium')).toBe('140.0.0.0')
    expect(summaryValue(dialog, 'Node.js')).toBe('22.0.0')
    expect(summaryValue(dialog, '平台')).toBe('linux')
    expect(summaryValue(dialog, '架構')).toBe('x64')
    expect(summaryValue(dialog, '使用者資料目錄')).toBe('/tmp/mia-user-data')

    fireEvent.click(within(dialog).getByRole('button', { name: '複製診斷資訊' }))
    await waitFor(() => expect(mia.api.clipboard.writeText).toHaveBeenCalledTimes(1))
    const text = (mia.api.clipboard.writeText as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string
    expect(text).toContain('MIA Workstation 0.1.0')
    expect(text).toContain('Electron 45.8.2')
    expect(text).toContain('/tmp/mia-user-data')
    expect(await within(dialog).findByText('已複製診斷資訊到剪貼簿')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: '關閉關於對話框' }))
    expect(screen.queryByRole('dialog', { name: /關於/ })).not.toBeInTheDocument()
  })

  it('closes with Escape and keeps the current settings category untouched', async () => {
    await renderHydratedApp()
    act(() => {
      useAppStore.getState().setActiveModule('settings')
      useAppStore.getState().setSettingsCategory('backend')
      mia.emitMenu({ type: 'show-about' })
    })
    const dialog = await screen.findByRole('dialog', { name: '關於 MIA Workstation' })
    expect(within(dialog).getByRole('button', { name: '關閉' })).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: /關於/ })).not.toBeInTheDocument()
    expect(useAppStore.getState().activeModule).toBe('settings')
    expect(useAppStore.getState().settingsCategory).toBe('backend')
  })
})

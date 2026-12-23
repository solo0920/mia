// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { buildSearchEntries, fuzzyScore, searchEntries } from '../../src/renderer/src/lib/global-search'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useLayoutStore } from '../../src/renderer/src/store/layout-store'
import { useReviewWorkspaceStore } from '../../src/renderer/src/store/review-workspace-store'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  removeMia,
  setWindowWidth,
  uninstallCanvasMock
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
})

async function renderHydrated(mia = createMockMia()) {
  installMia(mia.api)
  const utils = render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  return { ...utils, mia }
}

function searchInput(): HTMLElement {
  return screen.getByRole('combobox', { name: '全域搜尋' })
}

describe('global fuzzy search', () => {
  it('matches subsequences and ranks exact matches first', () => {
    expect(fuzzyScore('dcm', 'DICOM 影像檢視')).not.toBeNull()
    expect(fuzzyScore('zzz', 'DICOM 影像檢視')).toBeNull()
    const results = searchEntries(buildSearchEntries([]), 'dcm')
    expect(results[0]?.id).toBe('page-dicom')
  })

  it('renders the top search input and fuzzy-filters pages, settings, features and project docs', async () => {
    const { mia } = await renderHydrated()
    const input = searchInput()
    expect(input.closest('.window-drag-region')).not.toBeNull()
    expect(mia.api.app.listProjectDocs).toHaveBeenCalledTimes(1)

    fireEvent.focus(input)
    expect(screen.getByRole('listbox', { name: '搜尋結果' })).toBeInTheDocument()

    fireEvent.change(input, { target: { value: 'eeg' } })
    let options = within(screen.getByRole('listbox', { name: '搜尋結果' })).getAllByRole('option')
    expect(options.some((option) => option.textContent?.includes('EEG 波形與頻譜'))).toBe(true)
    expect(options.some((option) => option.textContent?.includes('EEG 引擎設定'))).toBe(true)
    expect(options.some((option) => option.textContent?.includes('開啟 EEG 檔案…'))).toBe(true)

    fireEvent.change(input, { target: { value: 'readme' } })
    options = within(screen.getByRole('listbox', { name: '搜尋結果' })).getAllByRole('option')
    expect(options.some((option) => option.textContent?.includes('README.md'))).toBe(true)

    fireEvent.change(input, { target: { value: 'workbench' } })
    options = within(screen.getByRole('listbox', { name: '搜尋結果' })).getAllByRole('option')
    expect(
      options.some((option) =>
        option.textContent?.includes('openspec/specs/workbench-layout/spec.md')
      )
    ).toBe(true)
  })

  it('navigates to pages and settings from search results', async () => {
    await renderHydrated()
    const input = searchInput()

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '遠端後端' } })
    const backendOptions = within(screen.getByRole('listbox', { name: '搜尋結果' })).getAllByRole('option')
    expect(backendOptions[0]).toHaveTextContent('遠端後端設定')
    fireEvent.click(backendOptions[0] as HTMLElement)
    expect(useAppStore.getState().activeModule).toBe('settings')
    expect(useAppStore.getState().settingsCategory).toBe('backend')
    expect(input).toHaveValue('')
    expect(screen.queryByRole('listbox', { name: '搜尋結果' })).not.toBeInTheDocument()

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'dcm' } })
    expect(
      screen.getByRole('option', { name: /DICOM 影像檢視/ })
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: /DICOM 影像檢視/ }))
    expect(useAppStore.getState().activeModule).toBe('dicom')
  })

  it('opens the acceptance tab of the OpenSpec workspace from search', async () => {
    await renderHydrated()
    const input = searchInput()
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '人工驗收' } })
    const option = screen
      .getAllByRole('option')
      .find((candidate) => candidate.textContent?.includes('逐份審閱人工驗收文件'))
    expect(option).toBeDefined()
    fireEvent.click(option as HTMLElement)
    expect(useAppStore.getState().activeModule).toBe('openspec')
    expect(useReviewWorkspaceStore.getState().activeTab).toBe('acceptance')
  })

  it('executes actions and opens project documents', async () => {
    const { mia } = await renderHydrated()
    const input = searchInput()

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '右側面板' } })
    fireEvent.click(screen.getByRole('option', { name: /切換右側面板/ }))
    expect(useLayoutStore.getState().sidePaneCollapsed).toBe(true)

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '開發者工具' } })
    fireEvent.click(screen.getByRole('option', { name: /切換開發者工具/ }))
    await waitFor(() => expect(mia.api.devtools.toggle).toHaveBeenCalledTimes(1))

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'workbench' } })
    fireEvent.click(screen.getByRole('option', { name: /spec\.md/ }))
    await waitFor(() =>
      expect(mia.api.app.openProjectDoc).toHaveBeenCalledWith(
        'openspec/specs/workbench-layout/spec.md'
      )
    )
    expect(await screen.findByText('已開啟 spec.md')).toBeInTheDocument()
  })

  it('supports keyboard selection with Arrow keys, Enter and Escape', async () => {
    await renderHydrated()
    const input = searchInput()
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'eeg' } })
    const list = screen.getByRole('listbox', { name: '搜尋結果' })
    const options = within(list).getAllByRole('option')
    expect(options[0]).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(within(list).getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(within(list).getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('listbox', { name: '搜尋結果' })).not.toBeInTheDocument()

    fireEvent.change(input, { target: { value: '首頁' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(useAppStore.getState().activeModule).toBe('home')
    expect(screen.queryByRole('listbox', { name: '搜尋結果' })).not.toBeInTheDocument()
  })

  it('closes the dropdown when the pointer leaves the search area', async () => {
    await renderHydrated()
    const input = searchInput()
    fireEvent.focus(input)
    expect(screen.getByRole('listbox', { name: '搜尋結果' })).toBeInTheDocument()

    const root = input.closest('.top-search') as HTMLElement
    fireEvent.mouseLeave(root)
    expect(screen.queryByRole('listbox', { name: '搜尋結果' })).not.toBeInTheDocument()

    fireEvent.change(input, { target: { value: 'eeg' } })
    expect(screen.getByRole('listbox', { name: '搜尋結果' })).toBeInTheDocument()
  })
})

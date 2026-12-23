// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { createMockMia, installCanvasMock, installMia, removeMia, setWindowWidth, uninstallCanvasMock } from './helpers/mock-mia'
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

async function openExternalValidation() {
  const mia = createMockMia()
  installMia(mia.api)
  render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  const nav = screen.getByRole('navigation', { name: '模組導覽' })
  fireEvent.click(within(nav).getByRole('button', { name: '設定' }))
  const aside = screen.getByRole('complementary', { name: '模組面板' })
  fireEvent.click(within(aside).getByRole('button', { name: /^外部驗證/ }))
  const main = screen.getByRole('main')
  await waitFor(() => expect(within(main).getByRole('heading', { name: '外部驗證' })).toBeInTheDocument())
  return { mia, main }
}

describe('External validation settings', () => {
  it('requires explicit local input/approval selection before running governed evaluation', async () => {
    const { mia, main } = await openExternalValidation()
    expect(within(main).getByText(/不自動下載、不呼叫外部網路/)).toBeInTheDocument()
    const runButton = within(main).getByRole('button', { name: '執行受治理外部驗證' })
    expect(runButton).toBeDisabled()
    expect(within(main).getByLabelText('已選評估輸入')).toHaveTextContent('尚未選擇')
    expect(within(main).getByLabelText('已選授權紀錄')).toHaveTextContent('尚未選擇')

    fireEvent.click(within(main).getByRole('button', { name: '選擇評估輸入 JSON' }))
    await waitFor(() =>
      expect(within(main).getByLabelText('已選評估輸入')).toHaveTextContent('validation-input.json')
    )
    expect(runButton).toBeDisabled()
    fireEvent.click(within(main).getByRole('button', { name: '選擇授權紀錄 JSON' }))
    await waitFor(() =>
      expect(within(main).getByLabelText('已選授權紀錄')).toHaveTextContent('approval.json')
    )
    expect(mia.api.externalValidation.pick).toHaveBeenNthCalledWith(1, 'input')
    expect(mia.api.externalValidation.pick).toHaveBeenNthCalledWith(2, 'approval')

    fireEvent.change(within(main).getByLabelText('外部驗證匹配容差（秒）'), {
      target: { value: '0.25' }
    })
    expect(runButton).toBeEnabled()
    fireEvent.click(runButton)
    await waitFor(() => expect(mia.api.externalValidation.run).toHaveBeenCalledWith(0.25))
    const report = await within(main).findByRole('region', { name: '外部驗證報告' })
    expect(report).toHaveTextContent('eeg-pattern-external-eval-1')
    expect(report).toHaveTextContent('approved-external@1.0.0')
    expect(report).toHaveTextContent('AUTH-2026-001')
    expect(report).toHaveTextContent('spike_like')
    expect(report).toHaveTextContent('不宣稱臨床準確度')
    expect(report).toHaveTextContent('e'.repeat(64))
  })

  it('shows readable errors for invalid tolerance and backend rejection', async () => {
    const { mia, main } = await openExternalValidation()
    fireEvent.click(within(main).getByRole('button', { name: '選擇評估輸入 JSON' }))
    await waitFor(() =>
      expect(within(main).getByLabelText('已選評估輸入')).toHaveTextContent('validation-input.json')
    )
    fireEvent.click(within(main).getByRole('button', { name: '選擇授權紀錄 JSON' }))
    await waitFor(() => expect(within(main).getByLabelText('已選授權紀錄')).toHaveTextContent('approval.json'))
    fireEvent.change(within(main).getByLabelText('外部驗證匹配容差（秒）'), {
      target: { value: '99' }
    })
    expect(within(main).getByRole('alert')).toHaveTextContent('0.01–60')
    expect(within(main).getByRole('button', { name: '執行受治理外部驗證' })).toBeDisabled()
    fireEvent.change(within(main).getByLabelText('外部驗證匹配容差（秒）'), {
      target: { value: '0.5' }
    })
    vi.mocked(mia.api.externalValidation.run).mockResolvedValue({
      ok: false,
      error: { code: 'EXTERNAL_VALIDATION_REJECTED', message: '尚未取得外部評估授權' }
    })
    fireEvent.click(within(main).getByRole('button', { name: '執行受治理外部驗證' }))
    expect(await within(main).findByRole('alert')).toHaveTextContent('尚未取得外部評估授權')
    expect(within(main).queryByRole('region', { name: '外部驗證報告' })).not.toBeInTheDocument()
  })
})

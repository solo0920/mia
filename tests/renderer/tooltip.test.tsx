// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  removeMia,
  setWindowWidth,
  uninstallCanvasMock
} from './helpers/mock-mia'
import { clickNav, renderHydratedApp } from './helpers/app'
import { resetAllStores } from './helpers/reset'

let canvasMock: ReturnType<typeof installCanvasMock>

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  canvasMock = installCanvasMock()
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
})

describe('global data-tooltip layer', () => {
  it('shows Docker container tooltips on hover and hides them on mouse out / Escape', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydratedApp()
    clickNav('Docker')
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const row = await within(aside).findByRole('button', { name: '容器 mia-eeg-demo' })
    expect(row).toHaveAttribute('data-tooltip', expect.stringContaining('容器 mia-eeg-demo：執行中'))

    fireEvent.mouseOver(row)
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip).toHaveTextContent('容器 mia-eeg-demo：執行中')
    expect(tooltip).toHaveClass('global-tooltip')

    fireEvent.mouseOut(row, { relatedTarget: document.body })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    fireEvent.mouseOver(row)
    expect(await screen.findByRole('tooltip')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('shows EEG channel meaning tooltips in the channel list and waveform controls', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydratedApp()
    clickNav('EEG')
    const main = screen.getByRole('main')
    fireEvent.click(within(main).getByRole('button', { name: '載入 T0 合成 EEG' }))
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const czButton = await within(aside).findByRole('button', { name: /Cz/ })
    expect(czButton).toHaveAttribute('data-tooltip', expect.stringContaining('中央中線'))
    fireEvent.mouseOver(czButton)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Cz：中央中線')

    const zoomButton = within(main).getByRole('button', { name: '放大' })
    expect(zoomButton).toHaveAttribute('data-tooltip', expect.stringContaining('縮小時間視窗長度'))
    fireEvent.mouseOver(zoomButton)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('放大：縮小時間視窗長度')
    expect(useAppStore.getState().activeModule).toBe('eeg')
  })
})

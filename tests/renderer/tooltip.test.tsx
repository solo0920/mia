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

  it('updates the canvas tooltip with the hovered EEG channel meaning', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydratedApp()
    clickNav('EEG')
    const main = screen.getByRole('main')
    fireEvent.click(within(main).getByRole('button', { name: '載入 T0 合成 EEG' }))
    const canvas = (await within(main).findByRole('img', { name: 'EEG 波形畫布' })) as HTMLCanvasElement
    canvas.getBoundingClientRect = () =>
      ({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 800,
        bottom: 208,
        width: 800,
        height: 208,
        toJSON: () => ({})
      }) as DOMRect

    // sampleEegMeta channels: Fz (row 0), Cz (row 1), Pz (row 2), rowHeight 64, top padding 8.
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 100, pointerId: 1 })
    await waitFor(() =>
      expect(canvas).toHaveAttribute('data-tooltip', expect.stringContaining('Cz：中央中線'))
    )
    fireEvent.mouseOver(canvas, { clientX: 300, clientY: 100 })
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Cz：中央中線')

    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 20, pointerId: 1 })
    await waitFor(() =>
      expect(canvas).toHaveAttribute('data-tooltip', expect.stringContaining('Fz：額葉中線'))
    )
    fireEvent.mouseMove(canvas, { clientX: 300, clientY: 20 })
    await waitFor(() =>
      expect(screen.getByRole('tooltip')).toHaveTextContent('Fz：額葉中線')
    )
  })
})

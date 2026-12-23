// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  removeMia,
  sampleDockerOverview,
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

async function openDocker(mia = createMockMia()) {
  installMia(mia.api)
  const utils = await renderHydratedApp()
  clickNav('Docker')
  return { ...utils, mia }
}

describe('Docker module', () => {
  it('shows the Docker whale nav icon, lists containers in the aside and details in main', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydratedApp()

    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    const dockerButton = within(nav).getByRole('button', { name: 'Docker' })
    expect(dockerButton.querySelector('svg')).not.toBeNull()
    expect(dockerButton.querySelector('circle')).not.toBeNull()

    fireEvent.click(dockerButton)
    expect(useAppStore.getState().activeModule).toBe('docker')
    expect(dockerButton).toHaveAttribute('aria-current', 'page')

    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const main = screen.getByRole('main')
    await waitFor(() => expect(within(aside).getByRole('heading', { name: '容器（2）' })).toBeInTheDocument())
    expect(mia.api.docker.overview).toHaveBeenCalled()

    const demoRow = within(aside).getByRole('button', { name: '容器 mia-eeg-demo' })
    const orthancRow = within(aside).getByRole('button', { name: '容器 mia-demo-orthanc-1' })
    expect(demoRow).toHaveAttribute('aria-pressed', 'true')
    expect(orthancRow).toHaveAttribute('aria-pressed', 'false')
    expect(demoRow).toHaveTextContent('執行中')
    expect(orthancRow).toHaveTextContent('已停止')
    expect(demoRow).toHaveTextContent('127.0.0.1:8000 → 8000/tcp')

    await waitFor(() =>
      expect(within(main).getByRole('heading', { name: 'mia-eeg-demo', level: 2 })).toBeInTheDocument()
    )
    const demoCard = within(main).getByLabelText('EEG Demo 快速啟動')
    expect(within(demoCard).getByRole('heading', { name: 'MIA EEG Research Demo' })).toBeInTheDocument()
    expect(within(demoCard).getByText('http://127.0.0.1:8000')).toBeInTheDocument()
    expect(within(demoCard).getByRole('button', { name: '開啟 Demo 網頁' })).toBeInTheDocument()

    expect(within(main).getByText('127.0.0.1:8000 → 8000/tcp')).toBeInTheDocument()
    expect(within(main).getByText('mia-eeg-demo_eeg-demo-data → /data')).toBeInTheDocument()
    expect(within(main).getByText('MIA_EEG_DEMO_DATA_ROOT')).toBeInTheDocument()
    expect(within(main).getAllByText('••••••••').length).toBeGreaterThan(0)
    expect(within(main).getByLabelText('容器日誌內容')).toHaveTextContent(
      'Uvicorn running on http://0.0.0.0:8000'
    )

    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(within(sidePane).getByText('已連線')).toBeInTheDocument()
    expect(within(sidePane).getByText('29.10.1')).toBeInTheDocument()
  })

  it('selects another container from the aside and loads its detail', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    await renderHydratedApp()
    clickNav('Docker')
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const main = screen.getByRole('main')
    const orthancRow = await within(aside).findByRole('button', { name: '容器 mia-demo-orthanc-1' })
    fireEvent.click(orthancRow)
    expect(orthancRow).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() =>
      expect(within(main).getByRole('heading', { name: 'mia-demo-orthanc-1', level: 2 })).toBeInTheDocument()
    )
    expect(mia.api.docker.inspect).toHaveBeenCalledWith('b'.repeat(64))
    expect(mia.api.docker.logs).toHaveBeenCalledWith({ containerId: 'b'.repeat(64), tail: 200 })
  })

  it('starts, stops and restarts the selected container and refreshes its state', async () => {
    const { mia } = await openDocker()
    const main = screen.getByRole('main')
    await waitFor(() =>
      expect(within(main).getByRole('heading', { name: 'mia-eeg-demo', level: 2 })).toBeInTheDocument()
    )
    fireEvent.click(within(main).getByRole('button', { name: '停止' }))
    await waitFor(() =>
      expect(mia.api.docker.action).toHaveBeenCalledWith({
        containerId: 'a'.repeat(64),
        action: 'stop'
      })
    )
    await waitFor(() => expect(within(main).getByRole('button', { name: '啟動' })).toBeInTheDocument())
    expect(within(main).getAllByText('已停止').length).toBeGreaterThan(0)

    fireEvent.click(within(main).getByRole('button', { name: '啟動' }))
    await waitFor(() =>
      expect(mia.api.docker.action).toHaveBeenLastCalledWith({
        containerId: 'a'.repeat(64),
        action: 'start'
      })
    )
    await waitFor(() => expect(within(main).getByRole('button', { name: '重啟' })).toBeInTheDocument())
    fireEvent.click(within(main).getByRole('button', { name: '重啟' }))
    await waitFor(() =>
      expect(mia.api.docker.action).toHaveBeenLastCalledWith({
        containerId: 'a'.repeat(64),
        action: 'restart'
      })
    )
  })

  it('quick-starts and stops the EEG demo container and opens its loopback URL', async () => {
    const { mia } = await openDocker()
    const main = screen.getByRole('main')
    const demoCard = await within(main).findByLabelText('EEG Demo 快速啟動')
    fireEvent.click(within(demoCard).getByRole('button', { name: '開啟 Demo 網頁' }))
    await waitFor(() => expect(mia.api.docker.openUrl).toHaveBeenCalledWith('http://127.0.0.1:8000'))

    fireEvent.click(within(demoCard).getByRole('button', { name: '停止容器' }))
    await waitFor(() => expect(mia.api.docker.eegDemo).toHaveBeenCalledWith({ action: 'stop' }))
    await waitFor(() =>
      expect(within(demoCard).getByRole('button', { name: '啟動 EEG Demo 容器' })).toBeInTheDocument()
    )
    expect(within(demoCard).getByText('已停止')).toBeInTheDocument()

    fireEvent.click(within(demoCard).getByRole('button', { name: '啟動 EEG Demo 容器' }))
    await waitFor(() => expect(mia.api.docker.eegDemo).toHaveBeenLastCalledWith({ action: 'start' }))
    await waitFor(() =>
      expect(within(demoCard).getByRole('button', { name: '開啟 Demo 網頁' })).toBeInTheDocument()
    )

    fireEvent.click(within(demoCard).getByRole('button', { name: '重建映像' }))
    await waitFor(() => expect(mia.api.docker.eegDemo).toHaveBeenLastCalledWith({ action: 'rebuild' }))
  })

  it('shows a clear error state when Docker is unavailable', async () => {
    const base = sampleDockerOverview()
    const mia = createMockMia({
      dockerOverview: sampleDockerOverview({
        available: false,
        serverVersion: null,
        error: { code: 'DOCKER_UNAVAILABLE', message: '請先啟動 Docker Desktop' },
        containers: [],
        eegDemo: {
          ...base.eegDemo,
          containerId: null,
          containerName: null,
          state: 'not_created',
          imagePresent: false
        }
      })
    })
    installMia(mia.api)
    await renderHydratedApp()
    clickNav('Docker')
    const main = screen.getByRole('main')
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    await waitFor(() =>
      expect(within(main).getByRole('heading', { name: 'Docker 目前無法使用' })).toBeInTheDocument()
    )
    expect(within(main).getByText('請先啟動 Docker Desktop')).toBeInTheDocument()
    expect(within(aside).getByText('請先啟動 Docker Desktop')).toBeInTheDocument()
    expect(within(aside).queryByRole('button', { name: '啟動 EEG Demo' })).not.toBeInTheDocument()
  })
})

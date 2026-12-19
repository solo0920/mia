// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Result, UpdateState } from '../../src/shared/types'
import { sampleUpdateState, installMia, createMockMia, removeMia, setWindowWidth, type MockMiaController } from './helpers/mock-mia'
import { renderHydratedApp } from './helpers/app'
import { resetAllStores } from './helpers/reset'

let mia: MockMiaController
let fns: Record<string, unknown>

function install() {
  mia = createMockMia()
  fns = (mia.api as unknown as { __renderFns: Record<string, unknown> }).__renderFns
  installMia(mia.api)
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

async function openViaEvent(state: UpdateState) {
  await act(async () => {
    mia.emitUpdateState(state)
  })
  return screen.getByRole('dialog', { name: '檢查更新' })
}

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  install()
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
  removeMia()
})

describe('Update dialog flow', () => {
  it('opens from main-process update events, shows up-to-date status, and closes via button or Escape', async () => {
    await renderHydratedApp()
    expect(screen.queryByRole('dialog', { name: '檢查更新' })).not.toBeInTheDocument()

    const checking = await openViaEvent(sampleUpdateState({ status: 'checking' }))
    expect(checking).toHaveAttribute('data-status', 'checking')
    expect(within(checking).getByText('檢查更新中…')).toBeInTheDocument()
    expect(within(checking).getByText('目前版本 v0.1.0')).toBeInTheDocument()
    expect(within(checking).getByText('主機：Linux (x64)')).toBeInTheDocument()

    await act(async () => {
      mia.emitUpdateState(
        sampleUpdateState({
          status: 'up-to-date',
          feed: { feedUrl: 'https://updates.example.com/mia', source: 'settings' }
        })
      )
    })
    const dialog = screen.getByRole('dialog', { name: '檢查更新' })
    expect(within(dialog).getByRole('heading', { name: '已是最新版本' })).toBeInTheDocument()
    expect(within(dialog).getByText(/目前版本 v0\.1\.0 已是最新版本/)).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '立即更新' })).not.toBeInTheDocument()
    expect(within(dialog).getByLabelText('更新來源 URL')).toHaveValue('https://updates.example.com/mia')

    fireEvent.click(within(dialog).getByRole('button', { name: '關閉更新對話框' }))
    expect(screen.queryByRole('dialog', { name: '檢查更新' })).not.toBeInTheDocument()

    // Reopen via event, then close with Escape.
    await openViaEvent(sampleUpdateState({ status: 'checking' }))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '檢查更新' })).not.toBeInTheDocument()
  })

  it('shows available update, downloads with progress, keeps downloading in background and prompts restart when done', async () => {
    await renderHydratedApp()
    const available = sampleUpdateState({
      status: 'available',
      latestVersion: '0.2.0',
      releaseNotes: '新功能\n修正錯誤',
      releaseDate: '2026-02-01T00:00:00.000Z',
      feed: { feedUrl: 'https://updates.example.com/mia', source: 'settings' }
    })
    const dialog = await openViaEvent(available)
    expect(within(dialog).getByRole('heading', { name: '發現新版本 v0.2.0' })).toBeInTheDocument()
    expect(within(dialog).getByText('新功能 修正錯誤')).toBeInTheDocument()
    expect(within(dialog).getByText(/發佈日期：2026-02-01/)).toBeInTheDocument()

    const pending = deferred<Result<UpdateState>>()
    fns.updateDownload = vi.fn(() => pending.promise)
    fireEvent.click(within(dialog).getByRole('button', { name: '立即更新' }))
    await waitFor(() => expect(within(dialog).getByRole('button', { name: '準備下載…' })).toBeDisabled())
    expect(fns.updateDownload).toHaveBeenCalledTimes(1)

    await act(async () => {
      mia.emitUpdateState({
        ...available,
        status: 'downloading',
        progress: { percent: 40, transferred: 400, total: 1000 }
      })
    })
    expect(within(dialog).getByText('正在下載更新… 40%')).toBeInTheDocument()
    const progressbar = within(dialog).getByRole('progressbar', { name: '更新下載進度' })
    expect(progressbar).toHaveAttribute('aria-valuenow', '40')
    expect(within(dialog).getByText(/400 B \/ 1000 B/)).toBeInTheDocument()

    // Closing while downloading keeps the download running; progress events do not reopen the dialog.
    fireEvent.click(within(dialog).getByRole('button', { name: '關閉更新對話框' }))
    expect(screen.queryByRole('dialog', { name: '檢查更新' })).not.toBeInTheDocument()
    await act(async () => {
      mia.emitUpdateState({
        ...available,
        status: 'downloading',
        progress: { percent: 70, transferred: 700, total: 1000 }
      })
    })
    expect(screen.queryByRole('dialog', { name: '檢查更新' })).not.toBeInTheDocument()

    // Completion reopens the dialog with the restart prompt.
    const downloaded = {
      ...available,
      status: 'downloaded' as const,
      downloadedPath: '/tmp/updates/0.2.0/app.bin',
      manualInstall: true,
      manualReason: 'not-packaged' as const,
      progress: { percent: 100, transferred: 1000, total: 1000 }
    }
    await act(async () => {
      mia.emitUpdateState(downloaded)
    })
    const reopened = screen.getByRole('dialog', { name: '檢查更新' })
    expect(within(reopened).getByRole('heading', { name: '下載完成（v0.2.0）' })).toBeInTheDocument()
    expect(within(reopened).getByText(/開發／未封裝模式不會自動安裝更新/)).toBeInTheDocument()

    await act(async () => {
      pending.resolve({ ok: true, data: downloaded })
    })
    await waitFor(() => expect(within(reopened).getByRole('button', { name: '重新啟動' })).toBeEnabled())
    fns.updateInstall = vi.fn(async () => ({ ok: true as const, data: downloaded }))
    fireEvent.click(within(reopened).getByRole('button', { name: '重新啟動' }))
    await waitFor(() => expect(fns.updateInstall).toHaveBeenCalledTimes(1))
  })

  it('prompts immediate restart for auto-install updates and supports 稍後', async () => {
    await renderHydratedApp()
    const downloaded = sampleUpdateState({
      status: 'downloaded',
      platform: 'win32',
      arch: 'x64',
      latestVersion: '0.3.0',
      downloadedPath: '',
      manualInstall: false,
      feed: { feedUrl: 'https://updates.example.com/mia', source: 'settings' }
    })
    const dialog = await openViaEvent(downloaded)
    expect(within(dialog).getByText('主機：Windows (x64)')).toBeInTheDocument()
    expect(within(dialog).getByText('更新已下載完成，請重新啟動應用程式以完成更新。')).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '開啟下載位置' })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '立即重新啟動' })).toBeInTheDocument()

    const install = vi.fn(async () => ({ ok: true as const, data: downloaded }))
    fns.updateInstall = install
    fireEvent.click(within(dialog).getByRole('button', { name: '立即重新啟動' }))
    await waitFor(() => expect(install).toHaveBeenCalledTimes(1))

    // 稍後 closes the dialog.
    fireEvent.click(within(dialog).getByRole('button', { name: '稍後' }))
    expect(screen.queryByRole('dialog', { name: '檢查更新' })).not.toBeInTheDocument()
  })

  it('guides unsigned macOS users to the downloaded file and restart', async () => {
    await renderHydratedApp()
    const downloaded = sampleUpdateState({
      status: 'downloaded',
      platform: 'darwin',
      arch: 'arm64',
      latestVersion: '0.2.0',
      downloadedPath: '/Users/me/Downloads/MIA-Workstation-0.2.0-arm64-mac.zip',
      manualInstall: true,
      manualReason: 'unsigned-macos',
      feed: { feedUrl: 'https://updates.example.com/mia', source: 'settings' }
    })
    const dialog = await openViaEvent(downloaded)
    expect(within(dialog).getByText('主機：macOS (arm64)')).toBeInTheDocument()
    expect(
      within(dialog).getByText(/macOS 未簽章版本無法自動安裝更新：請按「開啟下載位置」/)
    ).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '立即重新啟動' })).not.toBeInTheDocument()

    fns.updateOpenDownloaded = vi.fn(async () => ({ ok: true as const, data: null }))
    fns.updateInstall = vi.fn(async () => ({ ok: true as const, data: downloaded }))
    fireEvent.click(within(dialog).getByRole('button', { name: '開啟下載位置' }))
    await waitFor(() => expect(fns.updateOpenDownloaded).toHaveBeenCalledTimes(1))
    fireEvent.click(within(dialog).getByRole('button', { name: '重新啟動' }))
    await waitFor(() => expect(fns.updateInstall).toHaveBeenCalledTimes(1))
  })

  it('shows check/download errors with retry actions', async () => {
    await renderHydratedApp()
    const checkError = sampleUpdateState({
      status: 'error',
      error: { stage: 'check', message: '取得更新資訊失敗：HTTP 500' },
      feed: { feedUrl: 'https://updates.example.com/mia', source: 'settings' }
    })
    const dialog = await openViaEvent(checkError)
    const alert = within(dialog).getByRole('alert')
    expect(alert).toHaveTextContent('更新失敗')
    expect(alert).toHaveTextContent('取得更新資訊失敗：HTTP 500')

    const upToDate = sampleUpdateState({
      status: 'up-to-date',
      feed: checkError.feed
    })
    fns.updateCheck = vi.fn(async () => ({ ok: true as const, data: upToDate }))
    fireEvent.click(within(alert).getByRole('button', { name: '重試' }))
    await waitFor(() => expect(fns.updateCheck).toHaveBeenCalledTimes(1))
    await within(dialog).findByRole('heading', { name: '已是最新版本' })

    // Download failure offers 重試下載.
    const downloadError = sampleUpdateState({
      status: 'error',
      latestVersion: '0.2.0',
      error: { stage: 'download', message: '下載中斷' },
      feed: checkError.feed
    })
    fns.updateCheck = vi.fn(async () => ({ ok: true as const, data: downloadError }))
    await act(async () => {
      mia.emitUpdateState(downloadError)
    })
    const downloadAlert = within(dialog).getByRole('alert')
    expect(downloadAlert).toHaveTextContent('下載中斷')
    fns.updateDownload = vi.fn(async () => ({ ok: true as const, data: upToDate }))
    fireEvent.click(within(downloadAlert).getByRole('button', { name: '重試下載' }))
    await waitFor(() => expect(fns.updateDownload).toHaveBeenCalledTimes(1))
  })
})

describe('Update feed URL configuration in the dialog', () => {
  it('validates, saves and checks a self-hosted feed URL when none is configured', async () => {
    await renderHydratedApp()
    const unset = sampleUpdateState({
      status: 'error',
      error: {
        stage: 'check',
        message: '尚未設定更新來源 URL，請先設定更新來源網址（例如 GitHub Releases）。'
      }
    })
    const dialog = await openViaEvent(unset)
    expect(within(dialog).getAllByText(/尚未設定更新來源/).length).toBeGreaterThanOrEqual(1)
    expect(within(dialog).getByText(/GitHub Releases 的更新來源 URL/)).toBeInTheDocument()
    const input = within(dialog).getByLabelText('更新來源 URL') as HTMLInputElement
    expect(input).toHaveValue('')

    // Invalid URL is rejected locally; no IPC call is made.
    fireEvent.change(input, { target: { value: 'ftp://updates.example.com' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '儲存並檢查' }))
    expect(await within(dialog).findByText('更新來源 URL 僅支援 http:// 或 https://')).toBeInTheDocument()
    expect(mia.api.update.setFeedUrl).not.toHaveBeenCalled()

    // Valid URL saves, normalizes and runs a check.
    const upToDate = sampleUpdateState({
      status: 'up-to-date',
      feed: { feedUrl: 'https://updates.example.com/mia', source: 'settings' }
    })
    fns.updateCheck = vi.fn(async () => ({ ok: true as const, data: upToDate }))
    fireEvent.change(input, { target: { value: 'https://updates.example.com/mia/' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '儲存並檢查' }))
    await waitFor(() =>
      expect(mia.api.update.setFeedUrl).toHaveBeenCalledWith('https://updates.example.com/mia/')
    )
    await waitFor(() => expect(fns.updateCheck).toHaveBeenCalledTimes(1))
    await within(dialog).findByRole('heading', { name: '已是最新版本' })
    expect(within(dialog).getByLabelText('更新來源 URL')).toHaveValue('https://updates.example.com/mia')
    expect(within(dialog).queryByText(/僅支援/)).not.toBeInTheDocument()
  })


  it('shows the packaged GitHub Releases source and allows overriding it', async () => {
    await renderHydratedApp()
    const githubFeed = sampleUpdateState({
      status: 'up-to-date',
      feed: {
        feedUrl: 'https://github.com/example-org/mia-workstation/releases/latest/download',
        source: 'github'
      }
    })
    const dialog = await openViaEvent(githubFeed)
    expect(within(dialog).getByText(/封裝內建的 GitHub Releases 更新來源/)).toBeInTheDocument()
    const input = within(dialog).getByLabelText('更新來源 URL') as HTMLInputElement
    expect(input).toHaveValue('https://github.com/example-org/mia-workstation/releases/latest/download')
    expect(within(dialog).queryByText(/由環境變數/)).not.toBeInTheDocument()

    const customFeed = { feedUrl: 'https://updates.example.com/mia', source: 'settings' as const }
    fns.updateCheck = vi.fn(async () => ({
      ok: true as const,
      data: sampleUpdateState({ status: 'up-to-date', feed: customFeed })
    }))
    fireEvent.change(input, { target: { value: 'https://updates.example.com/mia' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '儲存並檢查' }))
    await waitFor(() =>
      expect(mia.api.update.setFeedUrl).toHaveBeenCalledWith('https://updates.example.com/mia')
    )
    await waitFor(() => expect(fns.updateCheck).toHaveBeenCalled())
    expect(within(dialog).getByText('目前使用應用程式內儲存的更新來源。')).toBeInTheDocument()
  })

  it('shows the x570 backend-derived /updates source and allows overriding it', async () => {
    await renderHydratedApp()
    const backendFeed = sampleUpdateState({
      status: 'up-to-date',
      feed: { feedUrl: 'http://100.67.216.108:8787/updates', source: 'backend' }
    })
    const dialog = await openViaEvent(backendFeed)
    expect(within(dialog).getByText(/自動使用遠端後端（x570）的 \/updates 目錄/)).toBeInTheDocument()
    const input = within(dialog).getByLabelText('更新來源 URL') as HTMLInputElement
    expect(input).toHaveValue('http://100.67.216.108:8787/updates')
    expect(within(dialog).queryByText(/由環境變數/)).not.toBeInTheDocument()

    const customFeed = {
      feedUrl: 'https://updates.example.com/mia',
      source: 'settings' as const
    }
    fns.updateCheck = vi.fn(async () => ({
      ok: true as const,
      data: sampleUpdateState({ status: 'up-to-date', feed: customFeed })
    }))
    fireEvent.change(input, { target: { value: 'https://updates.example.com/mia' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '儲存並檢查' }))
    await waitFor(() =>
      expect(mia.api.update.setFeedUrl).toHaveBeenCalledWith('https://updates.example.com/mia')
    )
    await waitFor(() => expect(fns.updateCheck).toHaveBeenCalled())
    expect(within(dialog).getByText('目前使用應用程式內儲存的更新來源。')).toBeInTheDocument()
  })

  it('shows the environment feed URL as read-only and surfaces save errors', async () => {
    await renderHydratedApp()
    const envState = sampleUpdateState({
      status: 'up-to-date',
      feed: { feedUrl: 'https://env.example.com/mia', source: 'env' }
    })
    const dialog = await openViaEvent(envState)
    expect(within(dialog).getByText(/MIA_UPDATE_FEED_URL/)).toBeInTheDocument()
    expect(within(dialog).getByText('https://env.example.com/mia')).toBeInTheDocument()
    expect(within(dialog).queryByLabelText('更新來源 URL')).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '儲存並檢查' })).not.toBeInTheDocument()

    // Back to settings source: server-side validation errors are shown near the field.
    const settingsState = sampleUpdateState({
      status: 'up-to-date',
      feed: { feedUrl: 'https://saved.example.com/mia', source: 'settings' }
    })
    fns.updateSetFeedUrl = vi.fn(async () => ({
      ok: false as const,
      error: {
        code: 'VALIDATION_ERROR',
        message: '更新來源無效',
        details: JSON.stringify([{ field: 'url', message: '後端拒絕此更新來源 URL' }])
      }
    }))
    await act(async () => {
      mia.emitUpdateState(settingsState)
    })
    const input = within(dialog).getByLabelText('更新來源 URL')
    fireEvent.change(input, { target: { value: 'https://other.example.com/mia' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '儲存並檢查' }))
    expect(await within(dialog).findByText('後端拒絕此更新來源 URL')).toBeInTheDocument()
    expect(input).toHaveValue('https://other.example.com/mia')
  })
})

describe('Startup update check', () => {
  it('automatically opens the dialog when startup finds a newer version', async () => {
    const available = sampleUpdateState({
      status: 'available',
      latestVersion: '0.3.0',
      releaseNotes: '啟動提示測試',
      feed: { feedUrl: 'http://100.67.216.108:8787/updates', source: 'backend' }
    })
    fns.updateCheckStartup = vi.fn(async () => ({ ok: true as const, data: available }))
    await renderHydratedApp()
    const dialog = await screen.findByRole('dialog', { name: '檢查更新' })
    expect(within(dialog).getByRole('heading', { name: '發現新版本 v0.3.0' })).toBeInTheDocument()
    expect(within(dialog).getByText('啟動提示測試')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '立即更新' })).toBeInTheDocument()
    expect(fns.updateCheckStartup).toHaveBeenCalledTimes(1)
  })

  it('stays silent on startup when up-to-date, unconfigured or failing', async () => {
    const upToDate = sampleUpdateState({ status: 'up-to-date', feed: { feedUrl: null, source: 'none' } })
    fns.updateCheckStartup = vi.fn(async () => ({ ok: true as const, data: upToDate }))
    await renderHydratedApp()
    await waitFor(() => expect(fns.updateCheckStartup).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('dialog', { name: '檢查更新' })).not.toBeInTheDocument()

    // A silent error (main returns an error state or failed Result) never opens the dialog.
    fns.updateCheckStartup = vi.fn(async () => ({
      ok: true as const,
      data: sampleUpdateState({
        status: 'error',
        error: { stage: 'check', message: '後端離線' }
      })
    }))
    cleanup()
    await renderHydratedApp()
    await waitFor(() => expect(fns.updateCheckStartup).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('dialog', { name: '檢查更新' })).not.toBeInTheDocument()

    fns.updateCheckStartup = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'UNKNOWN_CHANNEL', message: 'not available' }
    }))
    cleanup()
    await renderHydratedApp()
    await waitFor(() => expect(fns.updateCheckStartup).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('dialog', { name: '檢查更新' })).not.toBeInTheDocument()
  })
})

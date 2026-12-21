// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHydratedApp } from './helpers/app'
import { createMockMia, installMia, removeMia, setWindowWidth, type MockMiaController } from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

let mia: MockMiaController

const configuredGoogle = {
  clientId: 'test-client.apps.googleusercontent.com',
  hasClientSecret: false,
  configured: true,
  source: 'env' as const
}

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

describe('Google account login in the nav rail', () => {
  it('pins settings and account login at the bottom-left', async () => {
    await renderHydratedApp()
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    const bottom = nav.querySelector('.nav-bottom') as HTMLElement
    expect(bottom).not.toBeNull()
    expect(within(bottom).getByRole('button', { name: '設定' })).toBeInTheDocument()
    expect(within(bottom).getByRole('button', { name: '帳號登入' })).toBeInTheDocument()
    expect(within(bottom).getByRole('button', { name: '帳號登入' })).toHaveAttribute('aria-haspopup', 'dialog')
    await waitFor(() => expect(mia.api.account.getState).toHaveBeenCalled())
  })

  it('signs in with Google, shows the Google profile, and logs out', async () => {
    mia = createMockMia({ googleConfig: configuredGoogle })
    installMia(mia.api)
    await renderHydratedApp()
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    fireEvent.click(within(nav).getByRole('button', { name: '帳號登入' }))

    const dialog = await screen.findByRole('dialog', { name: '帳號登入' })
    const googleButton = within(dialog).getByRole('button', { name: '使用 Google 登入' })
    expect(googleButton).toBeEnabled()
    fireEvent.click(googleButton)

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(mia.api.account.signInWithGoogle).toHaveBeenCalled()
    expect(within(nav).getByRole('button', { name: '帳號：Alice Chen' })).toBeInTheDocument()
    expect(within(nav).getByText('Alice Chen')).toBeInTheDocument()

    fireEvent.click(within(nav).getByRole('button', { name: '帳號：Alice Chen' }))
    const accountDialog = await screen.findByRole('dialog', { name: '帳號' })
    expect(within(accountDialog).getByText('Alice Chen')).toBeInTheDocument()
    expect(within(accountDialog).getByText('alice@gmail.com')).toBeInTheDocument()
    fireEvent.click(within(accountDialog).getByRole('button', { name: '登出' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(within(nav).getByRole('button', { name: '帳號登入' })).toBeInTheDocument()
    expect(within(nav).queryByText('Alice Chen')).not.toBeInTheDocument()
  })

  it('saves Google OAuth credentials in the dialog and then enables sign-in', async () => {
    await renderHydratedApp()
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    fireEvent.click(within(nav).getByRole('button', { name: '帳號登入' }))
    const dialog = await screen.findByRole('dialog', { name: '帳號登入' })

    expect(await within(dialog).findByRole('status')).toHaveTextContent('尚未設定 Google OAuth')
    const googleButton = within(dialog).getByRole('button', { name: '使用 Google 登入' })
    expect(googleButton).toBeDisabled()

    fireEvent.click(within(dialog).getByRole('button', { name: '儲存 Google OAuth 設定' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('請輸入 Google OAuth Client ID')

    fireEvent.change(within(dialog).getByLabelText('Google OAuth Client ID'), {
      target: { value: 'abc.apps.googleusercontent.com' }
    })
    fireEvent.change(within(dialog).getByLabelText('Google OAuth Client Secret'), {
      target: { value: 'secret-value' }
    })
    fireEvent.click(within(dialog).getByRole('button', { name: '儲存 Google OAuth 設定' }))
    await waitFor(() =>
      expect(mia.api.account.saveGoogleConfig).toHaveBeenCalledWith({
        clientId: 'abc.apps.googleusercontent.com',
        clientSecret: 'secret-value'
      })
    )
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: '使用 Google 登入' })).toBeEnabled()
    )

    fireEvent.click(within(dialog).getByRole('button', { name: '使用 Google 登入' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(within(nav).getByRole('button', { name: '帳號：Alice Chen' })).toBeInTheDocument()
  })

  it('shows bundled Google OAuth config as read-only', async () => {
    mia = createMockMia({
      googleConfig: {
        clientId: 'bundled-client.apps.googleusercontent.com',
        hasClientSecret: true,
        configured: true,
        source: 'bundled'
      }
    })
    installMia(mia.api)
    await renderHydratedApp()
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    fireEvent.click(within(nav).getByRole('button', { name: '帳號登入' }))
    const dialog = await screen.findByRole('dialog', { name: '帳號登入' })
    expect(within(dialog).getByRole('button', { name: '使用 Google 登入' })).toBeEnabled()
    fireEvent.click(within(dialog).getByText('Google OAuth 設定'))
    expect(await within(dialog).findByText(/已內建於應用程式/)).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '儲存 Google OAuth 設定' })).not.toBeInTheDocument()
  })

  it('shows Google sign-in errors and closes with Escape', async () => {
    mia = createMockMia({ googleConfig: configuredGoogle })
    installMia(mia.api)
    vi.mocked(mia.api.account.signInWithGoogle).mockResolvedValueOnce({
      ok: false,
      error: { code: 'GOOGLE_AUTH_CANCELLED', message: '已取消 Google 登入' }
    } as never)
    await renderHydratedApp()
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    fireEvent.click(within(nav).getByRole('button', { name: '帳號登入' }))
    const dialog = await screen.findByRole('dialog', { name: '帳號登入' })
    fireEvent.click(within(dialog).getByRole('button', { name: '使用 Google 登入' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('已取消 Google 登入')

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

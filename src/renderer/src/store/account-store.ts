import { create } from 'zustand'
import type {
  AccountState,
  GoogleAuthConfigInput,
  GoogleAuthConfigState
} from '../../../shared/types'
import { getMia } from '../lib/mia'
import { useAppStore } from './app-store'

export interface AccountActionResult {
  ok: boolean
  error?: string
}

export interface AccountStoreState {
  account: AccountState
  googleConfig: GoogleAuthConfigState | null
  hydrated: boolean
  dialogOpen: boolean
  load(): Promise<void>
  loadGoogleConfig(): Promise<void>
  saveGoogleConfig(input: GoogleAuthConfigInput): Promise<AccountActionResult>
  signInWithGoogle(): Promise<AccountActionResult>
  logout(): Promise<void>
  openDialog(): void
  closeDialog(): void
}

const EMPTY_ACCOUNT: AccountState = { currentUser: null, googleConfigured: false }

function errorText(err: unknown): string {
  return err instanceof Error && err.message !== '' ? err.message : '操作失敗，請稍後再試'
}

export const useAccountStore = create<AccountStoreState>((set) => ({
  account: { ...EMPTY_ACCOUNT },
  googleConfig: null,
  hydrated: false,
  dialogOpen: false,

  async load() {
    const mia = getMia()
    if (!mia) return
    try {
      const res = await mia.account.getState()
      if (res.ok) set({ account: res.data, hydrated: true })
    } catch {
      /* bridge unavailable: keep signed-out state */
    }
  },

  async loadGoogleConfig() {
    const mia = getMia()
    if (!mia) return
    try {
      const res = await mia.account.getGoogleConfig()
      if (res.ok) set({ googleConfig: res.data })
    } catch {
      /* keep previous config state */
    }
  },

  openDialog() {
    set({ dialogOpen: true })
  },

  closeDialog() {
    set({ dialogOpen: false })
  },

  async saveGoogleConfig(input) {
    const mia = getMia()
    if (!mia) return { ok: false, error: '無法連線至主程序' }
    try {
      const res = await mia.account.saveGoogleConfig(input)
      if (!res.ok) return { ok: false, error: res.error.message }
      set((state) => ({
        googleConfig: res.data,
        account: { ...state.account, googleConfigured: res.data.configured }
      }))
      useAppStore.getState().pushToast('success', '已儲存 Google OAuth 設定')
      return { ok: true }
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  },

  async signInWithGoogle() {
    const mia = getMia()
    if (!mia) return { ok: false, error: '無法連線至主程序' }
    try {
      const res = await mia.account.signInWithGoogle()
      if (!res.ok) return { ok: false, error: res.error.message }
      set({ account: res.data, dialogOpen: false })
      const name = res.data.currentUser?.name ?? 'Google 帳號'
      useAppStore.getState().pushToast('success', `已登入：${name}`)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  },

  async logout() {
    const mia = getMia()
    if (!mia) return
    try {
      const res = await mia.account.logout()
      if (res.ok) {
        set({ account: res.data, dialogOpen: false })
        useAppStore.getState().pushToast('info', '已登出')
      }
    } catch {
      /* keep current session if main process is unavailable */
    }
  }
}))

export function resetAccountStoreForTests(): void {
  useAccountStore.setState({
    account: { ...EMPTY_ACCOUNT },
    googleConfig: null,
    hydrated: false,
    dialogOpen: false
  })
}

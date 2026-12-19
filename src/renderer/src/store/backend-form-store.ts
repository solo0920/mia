import { create } from 'zustand'
import type { BackendConfigState } from '../../../shared/types'

export interface SavedBackendValues {
  url: string | null
  hasToken: boolean
  tokenWeakStorage?: boolean
}

export interface BackendFormState {
  url: string
  token: string
  clearToken: boolean
  saved: SavedBackendValues
  setUrl(value: string): void
  setToken(value: string): void
  setClearToken(value: boolean): void
  loadFromConfig(config: BackendConfigState): void
  reset(): void
}

const DEFAULT_SAVED: SavedBackendValues = { url: null, hasToken: false }

function fieldsFromSaved(saved: SavedBackendValues): { url: string; token: string; clearToken: boolean } {
  return { url: saved.url ?? '', token: '', clearToken: false }
}

export const useBackendFormStore = create<BackendFormState>((set, get) => ({
  ...fieldsFromSaved(DEFAULT_SAVED),
  saved: { ...DEFAULT_SAVED },

  setUrl(value) {
    set({ url: value })
  },

  setToken(value) {
    if (value !== '') set({ clearToken: false })
    set({ token: value })
  },

  setClearToken(value) {
    set({ clearToken: value, ...(value ? { token: '' } : {}) })
  },

  loadFromConfig(config) {
    const saved: SavedBackendValues = {
      url: config.url,
      hasToken: config.hasToken,
      ...(config.tokenWeakStorage ? { tokenWeakStorage: true } : {})
    }
    set({ saved, ...fieldsFromSaved(saved) })
  },

  reset() {
    set(fieldsFromSaved(get().saved))
  }
}))

export function isBackendDirty(state: Pick<BackendFormState, 'url' | 'token' | 'clearToken' | 'saved'>): boolean {
  if (state.url.trim() !== (state.saved.url ?? '')) return true
  if (state.token.trim() !== '') return true
  if (state.clearToken) return true
  return false
}

export function backendFieldErrors(state: Pick<BackendFormState, 'url' | 'token' | 'clearToken'>): {
  url?: string
  token?: string
} {
  const errors: { url?: string; token?: string } = {}
  const rawUrl = state.url.trim()
  if (rawUrl !== '') {
    if (rawUrl.length > 2048) {
      errors.url = 'Backend URL 不可超過 2048 個字元'
    } else {
      try {
        const parsed = new URL(rawUrl)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          errors.url = 'Backend URL 僅支援 http:// 或 https://'
        }
      } catch {
        errors.url =
          'Backend URL 格式無效，需以 http:// 或 https:// 開頭，例如 http://x570:8787'
      }
    }
  }
  if (state.clearToken && state.token.trim() !== '') {
    errors.token = '不可同時提供新 Token 與清除 Token'
  }
  return errors
}

export function resetBackendFormForTests(): void {
  useBackendFormStore.setState({
    ...fieldsFromSaved(DEFAULT_SAVED),
    saved: { ...DEFAULT_SAVED }
  })
}

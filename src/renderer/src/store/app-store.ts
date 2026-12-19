import { create } from 'zustand'
import type {
  AppInfo,
  ModuleId,
  RecentItem,
  RecentItemKind,
  SettingsSnapshot
} from '../../../shared/types'
import { getMia } from '../lib/mia'

export type ToastKind = 'info' | 'success' | 'error'
export interface Toast {
  id: string
  kind: ToastKind
  message: string
}

export type SettingsCategory = 'general' | 'eeg' | 'backend' | 'about'

let toastSeq = 0

export interface AppState {
  activeModule: ModuleId
  hydrated: boolean
  snapshot: SettingsSnapshot | null
  appInfo: AppInfo | null
  recentItems: RecentItem[]
  toasts: Toast[]
  settingsCategory: SettingsCategory
  aboutOpen: boolean
  setAboutOpen(open: boolean): void
  setActiveModule(moduleId: ModuleId): void
  hydrate(snapshot: SettingsSnapshot, info: AppInfo | null): void
  setSnapshot(snapshot: SettingsSnapshot): void
  setRecentItems(items: RecentItem[]): void
  setAppInfo(info: AppInfo): void
  setSettingsCategory(category: SettingsCategory): void
  pushToast(kind: ToastKind, message: string): void
  dismissToast(id: string): void
  clearToasts(): void
}

export const useAppStore = create<AppState>((set, get) => ({
  activeModule: 'home',
  hydrated: false,
  snapshot: null,
  appInfo: null,
  recentItems: [],
  toasts: [],
  settingsCategory: 'general',
  aboutOpen: false,

  setActiveModule(moduleId) {
    if (!['home', 'dicom', 'pacs', 'eeg', 'settings'].includes(moduleId)) return
    if (get().activeModule === moduleId) return
    set({ activeModule: moduleId })
    const mia = getMia()
    if (mia) {
      void mia.settings.update({ ui: { lastModule: moduleId } }).catch(() => {})
    }
  },

  hydrate(snapshot, info) {
    set({
      snapshot,
      appInfo: info,
      recentItems: snapshot.settings.recentItems,
      hydrated: true
    })
  },

  setSnapshot(snapshot) {
    set({ snapshot, recentItems: snapshot.settings.recentItems })
  },

  setRecentItems(items) {
    set({ recentItems: items })
  },

  setAppInfo(info) {
    set({ appInfo: info })
  },

  setSettingsCategory(category) {
    set({ settingsCategory: category })
  },

  setAboutOpen(open) {
    set({ aboutOpen: open })
  },

  pushToast(kind, message) {
    const id = `toast-${++toastSeq}`
    set((state) => ({ toasts: [...state.toasts.slice(-4), { id, kind, message }] }))
  },

  dismissToast(id) {
    set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) }))
  },

  clearToasts() {
    set({ toasts: [] })
  }
}))

/** Record a recently opened local source and keep the UI list in sync. */
export async function recordRecent(kind: RecentItemKind, label: string, path: string): Promise<void> {
  const mia = getMia()
  if (!mia || path.trim() === '') return
  try {
    const res = await mia.settings.addRecent({ kind, label: label.trim() === '' ? path : label, path })
    if (res.ok) useAppStore.getState().setRecentItems(res.data)
  } catch {
    /* recents are best-effort */
  }
}

export function resetAppStoreForTests(): void {
  toastSeq = 0
  useAppStore.setState({
    activeModule: 'home',
    hydrated: false,
    snapshot: null,
    appInfo: null,
    recentItems: [],
    toasts: [],
    settingsCategory: 'general',
    aboutOpen: false
  })
}

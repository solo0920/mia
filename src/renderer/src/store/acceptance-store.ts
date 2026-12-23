import { create } from 'zustand'
import type {
  OpenSpecAcceptanceChange,
  OpenSpecAcceptanceItemContent,
  OpenSpecAcceptanceOverview
} from '../../../shared/types'
import { getMia } from '../lib/mia'
import { useReviewInboxStore } from './review-inbox-store'

export interface AcceptanceState {
  overview: OpenSpecAcceptanceOverview | null
  loading: boolean
  error: string | null
  selectedChangePath: string | null
  selectedItemIndex: number | null
  itemContent: OpenSpecAcceptanceItemContent | null
  itemLoading: boolean
  itemError: string | null
  actionBusy: boolean
  actionError: string | null
  externalUpdatedAt: string | null
  load(force?: boolean): Promise<void>
  refreshFromExternalChange(): Promise<void>
  selectChange(workspacePath: string): Promise<void>
  selectAcceptanceItem(index: number | null): Promise<void>
  setAcceptanceItem(
    index: number,
    accepted: boolean
  ): Promise<{ ok: boolean; message?: string }>
  acceptAllItems(): Promise<{ ok: boolean; acceptedCount?: number; message?: string }>
  setAcceptanceItemNote(
    index: number,
    note: string
  ): Promise<{ ok: boolean; message?: string }>
  acceptSelectedItemAndAdvance(): Promise<void>
  archiveCurrent(): Promise<{ ok: boolean; message?: string }>
  clearActionError(): void
}

let loadPromise: Promise<void> | null = null

function findChange(
  overview: OpenSpecAcceptanceOverview | null,
  key: string | null
): OpenSpecAcceptanceChange | null {
  if (!overview || !key) return null
  return overview.changes.find((change) => change.workspacePath === key) ?? null
}

function firstItemIndex(change: OpenSpecAcceptanceChange): number | null {
  const locations = change.acceptanceTask?.locations ?? []
  if (locations.length === 0) return null
  const pending = locations.findIndex((item) => !item.accepted)
  return pending >= 0 ? pending : 0
}

const EMPTY_ITEM_STATE = {
  selectedItemIndex: null,
  itemContent: null,
  itemLoading: false,
  itemError: null
} as const

export const useAcceptanceStore = create<AcceptanceState>((set, get) => ({
  overview: null,
  loading: false,
  error: null,
  selectedChangePath: null,
  ...EMPTY_ITEM_STATE,
  actionBusy: false,
  actionError: null,
  externalUpdatedAt: null,

  async load(_force = false) {
    if (loadPromise) return await loadPromise
    const run = (async () => {
      const mia = getMia()
      if (!mia) return
      set({ loading: true, error: null })
      try {
        const res = await mia.openspec.acceptanceOverview()
        if (!res.ok) {
          set({ loading: false, error: res.error.message, overview: null })
          return
        }
        const overview = res.data
        const previousKey = get().selectedChangePath
        const previousItemIndex = get().selectedItemIndex
        set({ overview, loading: false })
        if (!overview.workspaceFound) return
        const change = findChange(overview, previousKey) ?? overview.changes[0] ?? null
        if (!change) {
          set({
            selectedChangePath: null,
            ...EMPTY_ITEM_STATE
          })
          return
        }
        set({ selectedChangePath: change.workspacePath })
        const locations = change.acceptanceTask?.locations ?? []
        const keepItem =
          previousKey === change.workspacePath &&
          previousItemIndex !== null &&
          previousItemIndex < locations.length
        const targetIndex = keepItem ? previousItemIndex : firstItemIndex(change)
        if (targetIndex !== null) {
          await get().selectAcceptanceItem(targetIndex)
        } else {
          set({ ...EMPTY_ITEM_STATE })
        }
      } catch (err) {
        set({
          loading: false,
          error: err instanceof Error ? err.message : '無法載入人工驗收資料'
        })
      }
    })()
    loadPromise = run
    try {
      await run
    } finally {
      if (loadPromise === run) loadPromise = null
    }
  },

  async refreshFromExternalChange() {
    const mia = getMia()
    if (!mia) return
    if (get().actionBusy) {
      setTimeout(() => {
        void get().refreshFromExternalChange()
      }, 250)
      return
    }
    try {
      const res = await mia.openspec.acceptanceOverview()
      if (!res.ok) return
      const overview = res.data
      const previousKey = get().selectedChangePath
      const previousItemIndex = get().selectedItemIndex
      const change = findChange(overview, previousKey) ?? overview.changes[0] ?? null
      set({ overview })
      if (!change) {
        set({ selectedChangePath: null, ...EMPTY_ITEM_STATE })
      } else {
        set({ selectedChangePath: change.workspacePath })
        const locations = change.acceptanceTask?.locations ?? []
        const keepItem =
          change.workspacePath === previousKey &&
          previousItemIndex !== null &&
          previousItemIndex < locations.length
        const targetIndex = keepItem ? previousItemIndex : firstItemIndex(change)
        if (targetIndex !== null) {
          await get().selectAcceptanceItem(targetIndex)
        } else {
          set({ ...EMPTY_ITEM_STATE })
        }
      }
      set({ externalUpdatedAt: new Date().toISOString() })
    } catch {
      /* external refresh is best-effort */
    }
  },

  async selectChange(workspacePath) {
    const change = findChange(get().overview, workspacePath)
    if (!change) return
    set({
      selectedChangePath: workspacePath,
      ...EMPTY_ITEM_STATE,
      actionError: null
    })
    const targetIndex = firstItemIndex(change)
    if (targetIndex !== null) {
      await get().selectAcceptanceItem(targetIndex)
    }
  },

  async selectAcceptanceItem(index) {
    if (index === null) {
      set({ ...EMPTY_ITEM_STATE })
      return
    }
    const change = findChange(get().overview, get().selectedChangePath)
    const locations = change?.acceptanceTask?.locations ?? []
    const item = locations[index]
    if (!change || !item) {
      set({ ...EMPTY_ITEM_STATE })
      return
    }
    const mia = getMia()
    if (!mia) {
      set({
        selectedItemIndex: index,
        itemContent: null,
        itemLoading: false,
        itemError: 'OpenSpec 服務尚未啟用'
      })
      return
    }
    set({
      selectedItemIndex: index,
      itemContent: null,
      itemLoading: true,
      itemError: null,
      actionError: null
    })
    try {
      const res = await mia.openspec.readAcceptanceItem({
        change: change.name,
        path: item.path
      })
      if (get().selectedItemIndex !== index || get().selectedChangePath !== change.workspacePath) {
        return
      }
      if (!res.ok) {
        set({ itemLoading: false, itemError: res.error.message, itemContent: null })
        return
      }
      set({ itemLoading: false, itemError: null, itemContent: res.data })
    } catch (err) {
      if (get().selectedItemIndex !== index || get().selectedChangePath !== change.workspacePath) {
        return
      }
      set({
        itemLoading: false,
        itemContent: null,
        itemError: err instanceof Error && err.message ? err.message : '無法讀取驗收項目內容'
      })
    }
  },

  async setAcceptanceItem(index, accepted) {
    const mia = getMia()
    const change = findChange(get().overview, get().selectedChangePath)
    const locations = change?.acceptanceTask?.locations ?? []
    const item = locations[index]
    if (!mia || !change || !item) {
      return { ok: false, message: '目前沒有可驗收的項目' }
    }
    if (get().actionBusy) return { ok: false, message: '目前有其他操作進行中' }
    set({ actionBusy: true, actionError: null })
    try {
      const res = await mia.openspec.setAcceptanceItem({
        change: change.name,
        index,
        path: item.path,
        accepted
      })
      if (!res.ok) {
        set({ actionBusy: false, actionError: res.error.message })
        return { ok: false, message: res.error.message }
      }
      set({ actionBusy: false, overview: res.data.overview, actionError: null })
      void useReviewInboxStore.getState().refreshSummary()
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : '無法更新驗收項目狀態'
      set({ actionBusy: false, actionError: message })
      return { ok: false, message }
    }
  },

  async acceptAllItems() {
    const mia = getMia()
    const change = findChange(get().overview, get().selectedChangePath)
    const locations = change?.acceptanceTask?.locations ?? []
    if (!mia || !change) {
      return { ok: false, message: '目前沒有待驗收的 change' }
    }
    if (locations.length === 0) {
      return { ok: false, message: '此 change 沒有可驗收的項目' }
    }
    if (get().actionBusy) return { ok: false, message: '目前有其他操作進行中' }
    const pendingCount = locations.filter((item) => !item.accepted).length
    if (pendingCount === 0) return { ok: true, acceptedCount: 0 }
    set({ actionBusy: true, actionError: null })
    try {
      const res = await mia.openspec.acceptAllAcceptanceItems({ change: change.name })
      if (!res.ok) {
        set({ actionBusy: false, actionError: res.error.message })
        return { ok: false, message: res.error.message }
      }
      set({ actionBusy: false, overview: res.data.overview, actionError: null })
      void useReviewInboxStore.getState().refreshSummary()
      return { ok: true, acceptedCount: res.data.acceptedIndices.length }
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : '無法全部驗收通過'
      set({ actionBusy: false, actionError: message })
      return { ok: false, message }
    }
  },

  async setAcceptanceItemNote(index, note) {
    const mia = getMia()
    const change = findChange(get().overview, get().selectedChangePath)
    const locations = change?.acceptanceTask?.locations ?? []
    const item = locations[index]
    if (!mia || !change || !item) {
      return { ok: false, message: '目前沒有可註記的項目' }
    }
    if (get().actionBusy) return { ok: false, message: '目前有其他操作進行中' }
    set({ actionBusy: true, actionError: null })
    try {
      const res = await mia.openspec.setAcceptanceItemNote({
        change: change.name,
        index,
        path: item.path,
        note
      })
      if (!res.ok) {
        set({ actionBusy: false, actionError: res.error.message })
        return { ok: false, message: res.error.message }
      }
      set({ actionBusy: false, overview: res.data.overview, actionError: null })
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : '無法儲存驗收註記'
      set({ actionBusy: false, actionError: message })
      return { ok: false, message }
    }
  },

  async acceptSelectedItemAndAdvance() {
    const state = get()
    if (state.actionBusy) return
    const change = findChange(state.overview, state.selectedChangePath)
    const locations = change?.acceptanceTask?.locations ?? []
    const index = state.selectedItemIndex
    if (!change || index === null) return
    const current = locations[index]
    if (!current) return
    if (!current.accepted) {
      const result = await state.setAcceptanceItem(index, true)
      if (!result.ok) return
    }
    const latest = get()
    const latestChange = findChange(latest.overview, latest.selectedChangePath)
    const latestLocations = latestChange?.acceptanceTask?.locations ?? []
    for (let offset = 1; offset < latestLocations.length; offset += 1) {
      const nextIndex = (index + offset) % latestLocations.length
      if (!latestLocations[nextIndex]?.accepted) {
        await latest.selectAcceptanceItem(nextIndex)
        return
      }
    }
  },

  async archiveCurrent() {
    const mia = getMia()
    const change = findChange(get().overview, get().selectedChangePath)
    if (!mia || !change) return { ok: false, message: '目前沒有可歸檔的 change' }
    if (get().actionBusy) return { ok: false, message: '目前有其他操作進行中' }
    set({ actionBusy: true, actionError: null })
    try {
      const res = await mia.openspec.archive(change.name)
      if (!res.ok) {
        set({ actionBusy: false, actionError: res.error.message })
        return { ok: false, message: res.error.message }
      }
      set({
        actionBusy: false,
        selectedChangePath: null,
        ...EMPTY_ITEM_STATE
      })
      await get().load(true)
      void useReviewInboxStore.getState().refreshSummary()
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : '歸檔失敗'
      set({ actionBusy: false, actionError: message })
      return { ok: false, message }
    }
  },

  clearActionError() {
    set({ actionError: null })
  }
}))

export function resetAcceptanceStoreForTests(): void {
  loadPromise = null
  useAcceptanceStore.setState({
    overview: null,
    loading: false,
    error: null,
    selectedChangePath: null,
    ...EMPTY_ITEM_STATE,
    actionBusy: false,
    actionError: null,
    externalUpdatedAt: null
  })
}

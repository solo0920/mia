import { create } from 'zustand'
import type {
  OpenSpecReviewDecision,
  OpenSpecReviewItem,
  OpenSpecReviewOverview,
  OpenSpecReviewReport
} from '../../../shared/types'
import { getMia } from '../lib/mia'

export interface ReviewInboxState {
  overview: OpenSpecReviewOverview | null
  loading: boolean
  error: string | null
  selectedId: string | null
  report: OpenSpecReviewReport | null
  reportLoading: boolean
  reportError: string | null
  actionBusy: boolean
  actionError: string | null
  externalUpdatedAt: string | null
  load(force?: boolean): Promise<void>
  refreshSummary(): Promise<void>
  refreshFromExternalChange(): Promise<void>
  selectItem(id: string): Promise<void>
  decide(decision: OpenSpecReviewDecision, note: string): Promise<{ ok: boolean; message?: string }>
  clearActionError(): void
}

let loadPromise: Promise<void> | null = null
let summaryPromise: Promise<void> | null = null

export function reviewItemFromOverview(
  overview: OpenSpecReviewOverview | null,
  id: string | null
): OpenSpecReviewItem | null {
  if (!overview || !id) return null
  return overview.items.find((item) => item.id === id) ?? null
}

function pickInitialItem(overview: OpenSpecReviewOverview): OpenSpecReviewItem | null {
  return (
    overview.items.find((item) => item.requiresDecision && item.status === 'pending') ??
    overview.items[0] ??
    null
  )
}

export const useReviewInboxStore = create<ReviewInboxState>((set, get) => ({
  overview: null,
  loading: false,
  error: null,
  selectedId: null,
  report: null,
  reportLoading: false,
  reportError: null,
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
        const res = await mia.openspec.reviewOverview()
        if (!res.ok) {
          set({ loading: false, error: res.error.message, overview: null })
          return
        }
        const overview = res.data
        const previousId = get().selectedId
        const current = previousId
          ? overview.items.find((item) => item.id === previousId) ?? null
          : null
        const next = current ?? pickInitialItem(overview)
        set({ overview, loading: false, selectedId: next?.id ?? null })
        if (next) await get().selectItem(next.id)
        else set({ report: null, reportError: null, reportLoading: false })
      } catch (err) {
        set({
          loading: false,
          error: err instanceof Error ? err.message : '無法載入審核收件匣'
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

  async refreshSummary() {
    if (summaryPromise) return await summaryPromise
    const run = (async () => {
      const mia = getMia()
      if (!mia) return
      try {
        const res = await mia.openspec.reviewOverview()
        if (!res.ok) return
        const overview = res.data
        const selectedId = get().selectedId
        const current = selectedId
          ? overview.items.find((item) => item.id === selectedId) ?? null
          : null
        set({
          overview,
          selectedId: current ? selectedId : null,
          ...(current ? {} : { report: null, reportError: null, reportLoading: false })
        })
      } catch {
        /* summary refresh is best-effort */
      }
    })()
    summaryPromise = run
    try {
      await run
    } finally {
      if (summaryPromise === run) summaryPromise = null
    }
  },

  async refreshFromExternalChange() {
    if (get().actionBusy) {
      setTimeout(() => {
        void get().refreshFromExternalChange()
      }, 250)
      return
    }
    await get().refreshSummary()
    const selectedId = get().selectedId
    if (selectedId && get().overview?.items.some((item) => item.id === selectedId)) {
      await get().selectItem(selectedId)
    }
    set({ externalUpdatedAt: new Date().toISOString() })
  },

  async selectItem(id) {
    const mia = getMia()
    const item = reviewItemFromOverview(get().overview, id)
    if (!item) {
      set({ selectedId: null, report: null, reportError: null, reportLoading: false })
      return
    }
    set({
      selectedId: id,
      report: null,
      reportLoading: true,
      reportError: null,
      actionError: null
    })
    if (!mia) {
      set({
        reportLoading: false,
        reportError: 'OpenSpec 服務尚未啟用'
      })
      return
    }
    try {
      const res = await mia.openspec.readReviewReport({ id })
      if (get().selectedId !== id) return
      if (!res.ok) {
        set({ reportLoading: false, reportError: res.error.message, report: null })
        return
      }
      set({ reportLoading: false, reportError: null, report: res.data })
    } catch (err) {
      if (get().selectedId !== id) return
      set({
        reportLoading: false,
        reportError: err instanceof Error && err.message ? err.message : '無法讀取審核報告'
      })
    }
  },

  async decide(decision, note) {
    const mia = getMia()
    const item = reviewItemFromOverview(get().overview, get().selectedId)
    if (!mia || !item) {
      return { ok: false, message: '目前沒有可決定的審核項目' }
    }
    if (!item.contentHash || item.status === 'invalid') {
      return { ok: false, message: '審核內容無效，無法決定' }
    }
    if (get().actionBusy) return { ok: false, message: '目前有其他操作進行中' }
    set({ actionBusy: true, actionError: null })
    try {
      const res = await mia.openspec.setReviewDecision({
        id: item.id,
        contentHash: item.contentHash,
        decision,
        note
      })
      if (!res.ok) {
        set({ actionBusy: false, actionError: res.error.message })
        return { ok: false, message: res.error.message }
      }
      const overview = res.data.overview
      const updated = overview.items.find((candidate) => candidate.id === item.id) ?? null
      set({
        actionBusy: false,
        actionError: null,
        overview,
        selectedId: updated?.id ?? null
      })
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : '無法儲存審核決策'
      set({ actionBusy: false, actionError: message })
      return { ok: false, message }
    }
  },

  clearActionError() {
    set({ actionError: null })
  }
}))

export function resetReviewInboxStoreForTests(): void {
  loadPromise = null
  summaryPromise = null
  useReviewInboxStore.setState({
    overview: null,
    loading: false,
    error: null,
    selectedId: null,
    report: null,
    reportLoading: false,
    reportError: null,
    actionBusy: false,
    actionError: null,
    externalUpdatedAt: null
  })
}

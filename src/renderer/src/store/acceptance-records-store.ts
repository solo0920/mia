import { create } from 'zustand'
import type {
  OpenSpecAcceptanceRecordDetail,
  OpenSpecAcceptanceRecordSummary,
  OpenSpecAcceptanceRecordsOverview
} from '../../../shared/types'
import { getMia } from '../lib/mia'

export interface AcceptanceRecordsState {
  overview: OpenSpecAcceptanceRecordsOverview | null
  loading: boolean
  error: string | null
  selectedChangePath: string | null
  detail: OpenSpecAcceptanceRecordDetail | null
  detailLoading: boolean
  detailError: string | null
  selectedItemIndex: number | null
  externalUpdatedAt: string | null
  load(force?: boolean): Promise<void>
  refreshFromExternalChange(): Promise<void>
  selectChange(workspacePath: string): Promise<void>
  selectRecordItem(index: number | null): void
}

let loadPromise: Promise<void> | null = null
let detailRequestSeq = 0

function findRecord(
  overview: OpenSpecAcceptanceRecordsOverview | null,
  workspacePath: string | null
): OpenSpecAcceptanceRecordSummary | null {
  if (!overview || !workspacePath || !overview.workspaceFound) return null
  return overview.records.find((record) => record.workspacePath === workspacePath) ?? null
}

export const useAcceptanceRecordsStore = create<AcceptanceRecordsState>((set, get) => {
  const fetchDetail = async (
    record: OpenSpecAcceptanceRecordSummary,
    preserveItemIndex: number | null
  ): Promise<void> => {
    const mia = getMia()
    if (!mia) return
    const token = ++detailRequestSeq
    set({
      selectedChangePath: record.workspacePath,
      detail: null,
      detailLoading: true,
      detailError: null,
      selectedItemIndex: null
    })
    try {
      const res = await mia.openspec.readAcceptanceRecord({ change: record.change })
      if (token !== detailRequestSeq) return
      if (get().selectedChangePath !== record.workspacePath) return
      if (!res.ok) {
        set({
          detail: null,
          detailLoading: false,
          detailError: res.error.message,
          selectedItemIndex: null
        })
        return
      }
      const detail = res.data
      const keep =
        preserveItemIndex !== null &&
        preserveItemIndex >= 0 &&
        preserveItemIndex < detail.items.length
      const selectedItemIndex =
        detail.items.length === 0 ? null : keep ? preserveItemIndex : 0
      set({
        detail,
        detailLoading: false,
        detailError: null,
        selectedItemIndex
      })
    } catch (err) {
      if (token !== detailRequestSeq) return
      if (get().selectedChangePath !== record.workspacePath) return
      set({
        detail: null,
        detailLoading: false,
        detailError:
          err instanceof Error && err.message ? err.message : '無法載入驗收記錄',
        selectedItemIndex: null
      })
    }
  }

  return {
    overview: null,
    loading: false,
    error: null,
    selectedChangePath: null,
    detail: null,
    detailLoading: false,
    detailError: null,
    selectedItemIndex: null,
    externalUpdatedAt: null,

    async load(_force = false) {
      if (loadPromise) return await loadPromise
      const run = (async () => {
        const mia = getMia()
        if (!mia) return
        set({ loading: true, error: null })
        try {
          const res = await mia.openspec.acceptanceRecords()
          if (!res.ok) {
            detailRequestSeq += 1
            set({
              loading: false,
              error: res.error.message,
              overview: null,
              selectedChangePath: null,
              detail: null,
              detailLoading: false,
              detailError: null,
              selectedItemIndex: null
            })
            return
          }
          const overview = res.data
          const previousPath = get().selectedChangePath
          const previousItemIndex = get().selectedItemIndex
          const records = overview.workspaceFound ? overview.records : []
          const record =
            records.find((item) => item.workspacePath === previousPath) ??
            records[0] ??
            null
          if (!record) {
            detailRequestSeq += 1
            set({
              overview,
              loading: false,
              error: null,
              selectedChangePath: null,
              detail: null,
              detailLoading: false,
              detailError: null,
              selectedItemIndex: null
            })
            return
          }
          set({ overview, loading: false, error: null })
          await fetchDetail(
            record,
            previousPath === record.workspacePath ? previousItemIndex : null
          )
        } catch (err) {
          set({
            loading: false,
            error: err instanceof Error && err.message ? err.message : '無法載入驗收記錄'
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
      try {
        const res = await mia.openspec.acceptanceRecords()
        if (!res.ok) return
        const overview = res.data
        const previousPath = get().selectedChangePath
        const previousItemIndex = get().selectedItemIndex
        const records = overview.workspaceFound ? overview.records : []
        const record =
          records.find((item) => item.workspacePath === previousPath) ??
          records[0] ??
          null
        if (!record) {
          detailRequestSeq += 1
          set({
            overview,
            selectedChangePath: null,
            detail: null,
            detailLoading: false,
            detailError: null,
            selectedItemIndex: null,
            externalUpdatedAt: new Date().toISOString()
          })
          return
        }
        set({ overview })
        await fetchDetail(
          record,
          previousPath === record.workspacePath ? previousItemIndex : null
        )
        set({ externalUpdatedAt: new Date().toISOString() })
      } catch {
        /* external refresh is best-effort */
      }
    },

    async selectChange(workspacePath) {
      const record = findRecord(get().overview, workspacePath)
      if (!record) return
      if (get().selectedChangePath === workspacePath && get().detail) return
      await fetchDetail(record, null)
    },

    selectRecordItem(index) {
      if (index === null) {
        set({ selectedItemIndex: null })
        return
      }
      const items = get().detail?.items ?? []
      if (index < 0 || index >= items.length) return
      set({ selectedItemIndex: index })
    }
  }
})

export function resetAcceptanceRecordsStoreForTests(): void {
  loadPromise = null
  detailRequestSeq = 0
  useAcceptanceRecordsStore.setState({
    overview: null,
    loading: false,
    error: null,
    selectedChangePath: null,
    detail: null,
    detailLoading: false,
    detailError: null,
    selectedItemIndex: null,
    externalUpdatedAt: null
  })
}

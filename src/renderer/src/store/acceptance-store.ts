import { create } from 'zustand'
import type {
  OpenSpecAcceptanceChange,
  OpenSpecAcceptanceOverview,
  OpenSpecDocument
} from '../../../shared/types'
import { getMia } from '../lib/mia'

export interface AcceptanceState {
  overview: OpenSpecAcceptanceOverview | null
  loading: boolean
  error: string | null
  selectedChangePath: string | null
  selectedDocPath: string | null
  doc: OpenSpecDocument | null
  docLoading: boolean
  docError: string | null
  actionBusy: boolean
  actionError: string | null
  externalUpdatedAt: string | null
  load(force?: boolean): Promise<void>
  refreshFromExternalChange(): Promise<void>
  selectChange(workspacePath: string): Promise<void>
  selectDocument(path: string): Promise<void>
  acceptCurrent(): Promise<{ ok: boolean; message?: string }>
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

function defaultDocPath(change: OpenSpecAcceptanceChange): string | null {
  return (
    change.documents.find((doc) => !doc.accepted)?.path ??
    change.documents[0]?.path ??
    null
  )
}

export const useAcceptanceStore = create<AcceptanceState>((set, get) => ({
  overview: null,
  loading: false,
  error: null,
  selectedChangePath: null,
  selectedDocPath: null,
  doc: null,
  docLoading: false,
  docError: null,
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
        set({ overview, loading: false })
        if (!overview.workspaceFound) return
        const currentKey = get().selectedChangePath
        let change = findChange(overview, currentKey)
        if (!change) change = overview.changes[0] ?? null
        if (!change) {
          set({
            selectedChangePath: null,
            selectedDocPath: null,
            doc: null,
            docLoading: false,
            docError: null
          })
          return
        }
        const previousDocPath = get().selectedDocPath
        const keepDoc =
          previousDocPath && change.documents.some((doc) => doc.path === previousDocPath)
            ? previousDocPath
            : null
        set({ selectedChangePath: change.workspacePath })
        const nextDoc = keepDoc ?? defaultDocPath(change)
        if (nextDoc) {
          await get().selectDocument(nextDoc)
        } else {
          set({
            selectedDocPath: null,
            doc: null,
            docLoading: false,
            docError: null
          })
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
      const previousDocPath = get().selectedDocPath
      const change =
        findChange(overview, previousKey) ?? overview.changes[0] ?? null
      set({ overview })
      if (!change) {
        set({
          selectedChangePath: null,
          selectedDocPath: null,
          doc: null,
          docError: null
        })
      } else if (change.workspacePath !== previousKey) {
        set({
          selectedChangePath: change.workspacePath,
          selectedDocPath: null,
          doc: null,
          docError: null
        })
        const nextDoc = defaultDocPath(change)
        if (nextDoc) await get().selectDocument(nextDoc)
      } else if (
        previousDocPath &&
        change.documents.some((doc) => doc.path === previousDocPath)
      ) {
        await get().selectDocument(previousDocPath)
      } else {
        const nextDoc = defaultDocPath(change)
        if (nextDoc) await get().selectDocument(nextDoc)
        else set({ selectedDocPath: null, doc: null, docError: null })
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
      selectedDocPath: null,
      doc: null,
      docError: null,
      actionError: null
    })
    const nextDoc = defaultDocPath(change)
    if (nextDoc) await get().selectDocument(nextDoc)
  },

  async selectDocument(path) {
    const mia = getMia()
    if (!mia) return
    const sameDoc = get().selectedDocPath === path && get().doc?.path === path
    set({
      selectedDocPath: path,
      docLoading: true,
      docError: null,
      ...(sameDoc ? {} : { doc: null })
    })
    try {
      const res = await mia.openspec.readDocument(path)
      if (get().selectedDocPath !== path) return
      if (!res.ok) {
        set({ docLoading: false, docError: res.error.message, doc: null })
        return
      }
      set({ doc: res.data, docLoading: false })
    } catch (err) {
      if (get().selectedDocPath !== path) return
      set({
        docLoading: false,
        doc: null,
        docError: err instanceof Error ? err.message : '無法讀取文件'
      })
    }
  },

  async acceptCurrent() {
    const mia = getMia()
    const change = findChange(get().overview, get().selectedChangePath)
    const doc = get().doc
    if (!mia || !change || !doc) {
      return { ok: false, message: '目前沒有可驗收的文件' }
    }
    if (get().actionBusy) return { ok: false, message: '目前有其他操作進行中' }
    set({ actionBusy: true, actionError: null })
    try {
      const res = await mia.openspec.setDocumentAcceptance({
        change: change.name,
        path: doc.path,
        accepted: true,
        baseHash: doc.hash
      })
      if (!res.ok) {
        set({ actionBusy: false, actionError: res.error.message })
        return { ok: false, message: res.error.message }
      }
      const overview = res.data.overview
      const nextChange =
        findChange(overview, change.workspacePath) ??
        overview.changes.find((item) => item.name === change.name) ??
        null
      set({ actionBusy: false, overview })
      if (nextChange) {
        set({ selectedChangePath: nextChange.workspacePath })
        if (!nextChange.documents.some((item) => item.path === doc.path)) {
          const nextDoc = defaultDocPath(nextChange)
          if (nextDoc) await get().selectDocument(nextDoc)
          else set({ selectedDocPath: null, doc: null, docError: null })
        }
      } else {
        const first = overview.changes[0] ?? null
        if (first) {
          set({ selectedChangePath: first.workspacePath, selectedDocPath: null, doc: null })
          const nextDoc = defaultDocPath(first)
          if (nextDoc) await get().selectDocument(nextDoc)
        } else {
          set({ selectedChangePath: null, selectedDocPath: null, doc: null })
        }
      }
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : '無法更新驗收狀態'
      set({ actionBusy: false, actionError: message })
      return { ok: false, message }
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
      set({ actionBusy: false, selectedChangePath: null, selectedDocPath: null, doc: null })
      await get().load(true)
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : '歸檔失敗'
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
    selectedDocPath: null,
    doc: null,
    docLoading: false,
    docError: null,
    actionBusy: false,
    actionError: null,
    externalUpdatedAt: null
  })
}

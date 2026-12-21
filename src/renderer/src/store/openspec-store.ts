import { create } from 'zustand'
import type {
  OpenSpecApplyState,
  OpenSpecChangeSummary,
  OpenSpecDocument,
  OpenSpecOverview
} from '../../../shared/types'
import { getMia } from '../lib/mia'

export interface OpenSpecState {
  overview: OpenSpecOverview | null
  loading: boolean
  error: string | null
  selectedKey: string | null
  doc: OpenSpecDocument | null
  docLoading: boolean
  docError: string | null
  actionBusy: boolean
  actionError: string | null
  externalUpdatedAt: string | null
  applyState: OpenSpecApplyState
  load(force?: boolean): Promise<void>
  refreshFromExternalChange(): Promise<void>
  refreshApplyState(): Promise<void>
  setApplyState(state: OpenSpecApplyState): void
  selectChange(key: string): Promise<void>
  openDocument(path: string): Promise<void>
  toggleTask(line: number, checked: boolean): Promise<void>
  setAllTasks(checked: boolean): Promise<void>
  applySelected(): Promise<{ ok: boolean; message?: string }>
  cancelApply(): Promise<{ ok: boolean; message?: string }>
  archiveSelected(): Promise<{ ok: boolean; archivedPath?: string | null; message?: string }>
  clearActionError(): void
}

let loadPromise: Promise<void> | null = null

export const IDLE_APPLY_STATE: OpenSpecApplyState = {
  change: null,
  status: 'idle',
  startedAt: null,
  finishedAt: null,
  message: '',
  outputTail: '',
  cancelling: false,
  trace: {
    sessionId: null,
    model: null,
    spans: [],
    steps: 0,
    toolCalls: 0,
    tokensIn: 0,
    tokensOut: 0,
    elapsedMs: 0
  }
}

function allChanges(overview: OpenSpecOverview | null): OpenSpecChangeSummary[] {
  if (!overview) return []
  return [...overview.changes, ...overview.archived]
}

function findChange(overview: OpenSpecOverview | null, key: string | null): OpenSpecChangeSummary | null {
  if (!key) return null
  return allChanges(overview).find((change) => change.workspacePath === key) ?? null
}

function defaultDocPath(change: OpenSpecChangeSummary | null): string | null {
  if (!change) return null
  const preferred = ['tasks.md', 'proposal.md', 'design.md']
  for (const name of preferred) {
    const found = change.documents.find((doc) => doc.name === name)
    if (found) return found.path
  }
  return change.documents[0]?.path ?? null
}

export const useOpenSpecStore = create<OpenSpecState>((set, get) => ({
  overview: null,
  loading: false,
  error: null,
  selectedKey: null,
  doc: null,
  docLoading: false,
  docError: null,
  actionBusy: false,
  actionError: null,
  externalUpdatedAt: null,
  applyState: {
    ...IDLE_APPLY_STATE,
    trace: { ...IDLE_APPLY_STATE.trace, spans: [] }
  },

  async load(_force = false) {
    if (loadPromise) return await loadPromise
    const run = (async () => {
      const mia = getMia()
      if (!mia) return
      set({ loading: true, error: null, actionError: null })
      try {
        const res = await mia.openspec.overview()
        if (!res.ok) {
          set({ loading: false, error: res.error.message, overview: null })
          return
        }
        const overview = res.data
        set({ overview, loading: false })
        if (!overview.workspaceFound) return
        const currentKey = get().selectedKey
        const existing = findChange(overview, currentKey)
        if (existing) {
          // Keep current selection; if document disappeared, reopen default.
          if (!get().doc || !existing.documents.some((doc) => doc.path === get().doc?.path)) {
            await get().selectChange(existing.workspacePath)
          }
          return
        }
        const nextKey =
          overview.changes[0]?.workspacePath ?? overview.archived[0]?.workspacePath ?? null
        if (nextKey) await get().selectChange(nextKey)
        else set({ selectedKey: null, doc: null, docError: null })
      } catch (err) {
        set({
          loading: false,
          error: err instanceof Error ? err.message : '無法載入 OpenSpec 工作區'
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
      const res = await mia.openspec.overview()
      if (!res.ok) return
      const overview = res.data
      const previousKey = get().selectedKey
      const previousDocPath = get().doc?.path ?? null
      set({ overview })
      if (!overview.workspaceFound) {
        set({ externalUpdatedAt: new Date().toISOString() })
        return
      }
      let nextKey = previousKey
      if (!findChange(overview, nextKey)) {
        nextKey = overview.changes[0]?.workspacePath ?? overview.archived[0]?.workspacePath ?? null
      }
      if (!nextKey) {
        set({ selectedKey: null, doc: null, docError: null, externalUpdatedAt: new Date().toISOString() })
        return
      }
      if (nextKey !== previousKey) {
        await get().selectChange(nextKey)
        set({ externalUpdatedAt: new Date().toISOString() })
        return
      }
      const change = findChange(overview, nextKey)
      const targetDoc =
        previousDocPath && change?.documents.some((item) => item.path === previousDocPath)
          ? previousDocPath
          : defaultDocPath(change)
      if (targetDoc) await get().openDocument(targetDoc)
      set({ externalUpdatedAt: new Date().toISOString() })
    } catch {
      /* external refresh is best-effort */
    }
  },

  async refreshApplyState() {
    const mia = getMia()
    if (!mia) return
    try {
      const res = await mia.openspec.getApplyState()
      if (res.ok) set({ applyState: res.data })
    } catch {
      /* apply state is best-effort */
    }
  },

  setApplyState(state) {
    const previous = get().applyState
    set({ applyState: state })
    if (
      state.status !== previous.status &&
      (state.status === 'completed' ||
        state.status === 'failed' ||
        state.status === 'cancelled')
    ) {
      void get().refreshFromExternalChange()
    }
  },

  async selectChange(key) {
    const change = findChange(get().overview, key)
    set({ selectedKey: key, doc: null, docError: null, actionError: null })
    if (!change) {
      set({ doc: null })
      return
    }
    const nextDoc = defaultDocPath(change)
    if (nextDoc) await get().openDocument(nextDoc)
  },

  async openDocument(path) {
    const mia = getMia()
    if (!mia) return
    set({ docLoading: true, docError: null })
    try {
      const res = await mia.openspec.readDocument(path)
      if (!res.ok) {
        set({ docLoading: false, docError: res.error.message, doc: null })
        return
      }
      set({ doc: res.data, docLoading: false })
    } catch (err) {
      set({
        docLoading: false,
        docError: err instanceof Error ? err.message : '無法讀取文件'
      })
    }
  },

  async toggleTask(line, checked) {
    const mia = getMia()
    const change = findChange(get().overview, get().selectedKey)
    const doc = get().doc
    if (!mia || !change || change.archived || !doc || doc.kind !== 'tasks' || get().actionBusy) return
    set({ actionBusy: true, actionError: null })
    try {
      const res = await mia.openspec.toggleTask({
        change: change.name,
        line,
        checked,
        baseHash: doc.hash
      })
      if (!res.ok) {
        set({ actionBusy: false, actionError: res.error.message })
        return
      }
      set({
        actionBusy: false,
        doc: { ...doc, content: res.data.content, hash: res.data.hash, tasks: res.data.tasks }
      })
      const overviewRes = await mia.openspec.overview()
      if (overviewRes.ok) set({ overview: overviewRes.data })
    } catch (err) {
      set({
        actionBusy: false,
        actionError: err instanceof Error ? err.message : '無法更新任務'
      })
    }
  },

  async setAllTasks(checked) {
    const mia = getMia()
    const change = findChange(get().overview, get().selectedKey)
    const doc = get().doc
    if (!mia || !change || change.archived || !doc || doc.kind !== 'tasks' || get().actionBusy) return
    set({ actionBusy: true, actionError: null })
    try {
      const res = await mia.openspec.setAllTasks({
        change: change.name,
        checked,
        baseHash: doc.hash
      })
      if (!res.ok) {
        set({ actionBusy: false, actionError: res.error.message })
        return
      }
      set({
        actionBusy: false,
        doc: { ...doc, content: res.data.content, hash: res.data.hash, tasks: res.data.tasks }
      })
      const overviewRes = await mia.openspec.overview()
      if (overviewRes.ok) set({ overview: overviewRes.data })
    } catch (err) {
      set({
        actionBusy: false,
        actionError: err instanceof Error ? err.message : '無法更新任務'
      })
    }
  },

  async applySelected() {
    const mia = getMia()
    const change = findChange(get().overview, get().selectedKey)
    if (!mia || !change || change.archived) {
      return { ok: false, message: '目前沒有可套用的 change' }
    }
    if (get().actionBusy) return { ok: false, message: '目前有其他操作進行中' }
    set({ actionBusy: true, actionError: null })
    try {
      const res = await mia.openspec.apply(change.name)
      if (!res.ok) {
        set({ actionBusy: false, actionError: res.error.message })
        return { ok: false, message: res.error.message }
      }
      set({ actionBusy: false, applyState: res.data })
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : '無法啟動 Apply'
      set({ actionBusy: false, actionError: message })
      return { ok: false, message }
    }
  },

  async cancelApply() {
    const mia = getMia()
    if (!mia) return { ok: false, message: '無法存取 OpenSpec' }
    try {
      const res = await mia.openspec.cancelApply()
      if (!res.ok) {
        set({ actionError: res.error.message })
        return { ok: false, message: res.error.message }
      }
      set({ applyState: res.data, actionError: null })
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : '無法取消 Apply'
      set({ actionError: message })
      return { ok: false, message }
    }
  },

  async archiveSelected() {
    const mia = getMia()
    const change = findChange(get().overview, get().selectedKey)
    if (!mia || !change || change.archived || get().actionBusy) {
      return { ok: false, message: '目前沒有可歸檔的 change' }
    }
    set({ actionBusy: true, actionError: null })
    try {
      const res = await mia.openspec.archive(change.name)
      if (!res.ok) {
        set({ actionBusy: false, actionError: res.error.message })
        return { ok: false, message: res.error.message }
      }
      const overviewRes = await mia.openspec.overview()
      if (overviewRes.ok) {
        const overview = overviewRes.data
        const archivedKey =
          res.data.archivedPath ?? overview.archived[0]?.workspacePath ?? null
        const nextKey =
          overview.changes.find((item) => item.name === change.name)?.workspacePath ??
          overview.changes[0]?.workspacePath ??
          archivedKey
        set({ overview, actionBusy: false })
        if (nextKey) await get().selectChange(nextKey)
      } else {
        set({ actionBusy: false })
      }
      return { ok: true, archivedPath: res.data.archivedPath }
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

export function selectedChangeFromState(
  overview: OpenSpecOverview | null,
  selectedKey: string | null
): OpenSpecChangeSummary | null {
  return findChange(overview, selectedKey)
}

export function resetOpenSpecStoreForTests(): void {
  loadPromise = null
  useOpenSpecStore.setState({
    overview: null,
    loading: false,
    error: null,
    selectedKey: null,
    doc: null,
    docLoading: false,
    docError: null,
    actionBusy: false,
    actionError: null,
    externalUpdatedAt: null,
    applyState: {
      ...IDLE_APPLY_STATE,
      trace: { ...IDLE_APPLY_STATE.trace, spans: [] }
    }
  })
}

import { create } from 'zustand'
import type {
  DockerAction,
  DockerContainerDetail,
  DockerLogsResult,
  DockerOverview
} from '../../../shared/types'
import { getMia } from '../lib/mia'

export interface DockerState {
  overview: DockerOverview | null
  loading: boolean
  refreshing: boolean
  error: string | null
  selectedContainerId: string | null
  detail: DockerContainerDetail | null
  detailLoading: boolean
  detailError: string | null
  logs: DockerLogsResult | null
  logsLoading: boolean
  logsError: string | null
  logsTail: number
  actionPending: string | null
  actionError: string | null
  refresh(silent?: boolean): Promise<void>
  selectContainer(containerId: string | null): Promise<void>
  loadDetail(): Promise<void>
  loadLogs(): Promise<void>
  setLogsTail(tail: number): Promise<void>
  runAction(action: DockerAction): Promise<boolean>
  runEegDemo(action: 'start' | 'stop' | 'rebuild'): Promise<boolean>
  openUrl(url: string): Promise<boolean>
  clearActionError(): void
  reset(): void
}

let refreshSeq = 0
let detailSeq = 0
let logsSeq = 0

const initialState = {
  overview: null as DockerOverview | null,
  loading: false,
  refreshing: false,
  error: null as string | null,
  selectedContainerId: null as string | null,
  detail: null as DockerContainerDetail | null,
  detailLoading: false,
  detailError: null as string | null,
  logs: null as DockerLogsResult | null,
  logsLoading: false,
  logsError: null as string | null,
  logsTail: 200,
  actionPending: null as string | null,
  actionError: null as string | null
}

export const useDockerStore = create<DockerState>((set, get) => {
  const loadDetailFor = async (containerId: string): Promise<void> => {
    const mia = getMia()
    if (!mia) return
    const seq = ++detailSeq
    set({ detailLoading: true, detailError: null })
    const res = await mia.docker.inspect(containerId)
    if (seq !== detailSeq || get().selectedContainerId !== containerId) return
    if (res.ok) {
      set({ detail: res.data, detailLoading: false, detailError: null })
    } else {
      set({ detail: null, detailLoading: false, detailError: res.error.message })
    }
  }

  const loadLogsFor = async (containerId: string): Promise<void> => {
    const mia = getMia()
    if (!mia) return
    const seq = ++logsSeq
    const tail = get().logsTail
    set({ logsLoading: true, logsError: null })
    const res = await mia.docker.logs({ containerId, tail })
    if (seq !== logsSeq || get().selectedContainerId !== containerId) return
    if (res.ok) {
      set({ logs: res.data, logsLoading: false, logsError: null })
    } else {
      set({ logs: null, logsLoading: false, logsError: res.error.message })
    }
  }

  const applyOverview = (overview: DockerOverview, preferredId?: string | null): void => {
    const current = get().selectedContainerId
    const exists = (id: string | null): id is string =>
      id !== null && overview.containers.some((container) => container.id === id)
    let selected = exists(current) ? current : null
    if (preferredId && exists(preferredId)) selected = preferredId
    if (!selected) {
      const demoId = overview.eegDemo.containerId
      selected = exists(demoId) ? demoId : (overview.containers[0]?.id ?? null)
    }
    const changed = selected !== current
    const currentDetail = get().detail
    const selectedSummary = selected
      ? overview.containers.find((container) => container.id === selected) ?? null
      : null
    set({
      overview,
      loading: false,
      refreshing: false,
      error: overview.available ? null : (overview.error?.message ?? 'Docker 無法使用'),
      selectedContainerId: selected
    })
    if (selected === null) {
      if (changed || currentDetail !== null) {
        detailSeq += 1
        logsSeq += 1
        set({ detail: null, logs: null, detailError: null, logsError: null, detailLoading: false, logsLoading: false })
      }
      return
    }
    if (changed || currentDetail?.id !== selected) {
      set({ detail: null, logs: null, detailError: null, logsError: null })
      void get().selectContainer(selected)
      return
    }
    if (selectedSummary && currentDetail && currentDetail.state !== selectedSummary.state) {
      void get().loadDetail()
      void get().loadLogs()
    }
  }

  return {
    ...initialState,

    async refresh(silent = false) {
      const mia = getMia()
      if (!mia) return
      const seq = ++refreshSeq
      if (silent) set({ refreshing: true })
      else set({ loading: true, error: null })
      const res = await mia.docker.overview()
      if (seq !== refreshSeq) return
      if (!res.ok) {
        set({ loading: false, refreshing: false, error: res.error.message })
        return
      }
      applyOverview(res.data)
    },

    async selectContainer(containerId) {
      if (containerId === null) {
        detailSeq += 1
        logsSeq += 1
        set({
          selectedContainerId: null,
          detail: null,
          detailLoading: false,
          detailError: null,
          logs: null,
          logsLoading: false,
          logsError: null
        })
        return
      }
      detailSeq += 1
      logsSeq += 1
      set({
        selectedContainerId: containerId,
        detail: null,
        detailLoading: true,
        detailError: null,
        logs: null,
        logsLoading: true,
        logsError: null
      })
      await Promise.all([loadDetailFor(containerId), loadLogsFor(containerId)])
    },

    async loadDetail() {
      const id = get().selectedContainerId
      if (id) await loadDetailFor(id)
    },

    async loadLogs() {
      const id = get().selectedContainerId
      if (id) await loadLogsFor(id)
    },

    async setLogsTail(tail) {
      set({ logsTail: tail })
      await get().loadLogs()
    },

    async runAction(action) {
      const mia = getMia()
      const id = get().selectedContainerId
      if (!mia || !id) return false
      set({ actionPending: `${action}:${id}`, actionError: null })
      const res = await mia.docker.action({ containerId: id, action })
      if (!res.ok) {
        set({ actionPending: null, actionError: res.error.message })
        return false
      }
      applyOverview(res.data, id)
      set({ actionPending: null })
      const selected = get().selectedContainerId
      if (selected) {
        await Promise.all([get().loadDetail(), get().loadLogs()])
      }
      return true
    },

    async runEegDemo(action) {
      const mia = getMia()
      if (!mia) return false
      set({ actionPending: `demo:${action}`, actionError: null })
      const res = await mia.docker.eegDemo({ action })
      if (!res.ok) {
        set({ actionPending: null, actionError: res.error.message })
        return false
      }
      applyOverview(res.data, res.data.eegDemo.containerId)
      set({ actionPending: null })
      const selected = get().selectedContainerId
      if (selected) {
        await Promise.all([get().loadDetail(), get().loadLogs()])
      }
      return true
    },

    async openUrl(url) {
      const mia = getMia()
      if (!mia) return false
      const res = await mia.docker.openUrl(url)
      if (!res.ok) {
        set({ actionError: res.error.message })
        return false
      }
      return true
    },

    clearActionError() {
      set({ actionError: null })
    },

    reset() {
      refreshSeq += 1
      detailSeq += 1
      logsSeq += 1
      set({ ...initialState })
    }
  }
})

export function resetDockerStoreForTests(): void {
  refreshSeq += 1
  detailSeq += 1
  logsSeq += 1
  useDockerStore.setState({ ...initialState })
}

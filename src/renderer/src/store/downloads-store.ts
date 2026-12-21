import { create } from 'zustand'
import type {
  DataSourceCatalog,
  DownloadCatalogDataset,
  DownloadJob
} from '../../../shared/types'
import { fuzzyScore } from '../../../shared/fuzzy'
import { getMia } from '../lib/mia'

export type DownloadStatusFilter =
  | 'all'
  | 'not_downloaded'
  | 'partial'
  | 'complete'
  | 'restricted'

export interface DownloadFilters {
  modality: string
  provider: string
  license: string
  status: DownloadStatusFilter
}

export const DEFAULT_DOWNLOAD_FILTERS: DownloadFilters = {
  modality: 'all',
  provider: 'all',
  license: 'all',
  status: 'all'
}

export function filterCatalogDatasets(
  catalog: DataSourceCatalog | null,
  query: string,
  filters: DownloadFilters
): DownloadCatalogDataset[] {
  if (!catalog) return []
  const result: Array<{ dataset: DownloadCatalogDataset; score: number; index: number }> = []
  catalog.datasets.forEach((dataset, index) => {
    if (filters.modality !== 'all' && dataset.modality !== filters.modality) return
    if (filters.provider !== 'all' && dataset.providerId !== filters.provider) return
    if (filters.license !== 'all' && dataset.licenseId !== filters.license) return
    if (filters.status === 'restricted') {
      if (dataset.downloadable) return
    } else if (filters.status !== 'all' && dataset.localStatus !== filters.status) {
      return
    }
    if (query.trim() === '') {
      result.push({ dataset, score: 0, index })
      return
    }
    const score = fuzzyScore(query, [
      { text: dataset.title, weight: 1.3 },
      { text: dataset.datasetId, weight: 1.2 },
      { text: dataset.sourceName, weight: 1.0 },
      { text: dataset.providerId, weight: 0.9 },
      { text: dataset.modality, weight: 0.8 },
      { text: dataset.licenseId, weight: 0.6 },
      { text: dataset.description, weight: 0.5 }
    ])
    if (score !== null) result.push({ dataset, score, index })
  })
  result.sort((a, b) => b.score - a.score || a.index - b.index)
  return result.map((entry) => entry.dataset)
}

export function selectedEntryCount(dataset: DownloadCatalogDataset, selected: string[]): number {
  const available = new Set(
    dataset.records.flatMap((record) =>
      record.entries.filter((entry) => !(entry.localPresent && entry.localSizeMatches)).map((entry) => entry.path)
    )
  )
  return selected.filter((path) => available.has(path)).length
}

export function selectedTotalBytes(dataset: DownloadCatalogDataset, selected: string[]): number {
  const set = new Set(selected)
  let total = 0
  for (const record of dataset.records) {
    for (const entry of record.entries) {
      if (set.has(entry.path) && !(entry.localPresent && entry.localSizeMatches)) {
        total += entry.sizeBytes
      }
    }
  }
  return total
}

export interface DownloadsState {
  catalog: DataSourceCatalog | null
  loading: boolean
  error: string | null
  query: string
  filters: DownloadFilters
  selectedDatasetId: string | null
  selections: Record<string, string[]>
  jobs: DownloadJob[]
  jobsLoading: boolean
  actionError: string | null
  load(force?: boolean): Promise<void>
  refreshJobs(): Promise<void>
  setQuery(query: string): void
  setFilter<K extends keyof DownloadFilters>(key: K, value: DownloadFilters[K]): void
  resetFilters(): void
  selectDataset(id: string | null): void
  toggleEntry(datasetId: string, path: string): void
  setRecordSelected(datasetId: string, dataset: DownloadCatalogDataset, recordKey: string, selected: boolean): void
  selectAllEntries(datasetId: string, dataset: DownloadCatalogDataset, selected: boolean): void
  clearSelection(datasetId: string): void
  startDownload(dataset: DownloadCatalogDataset): Promise<DownloadJob | null>
  cancelJob(jobId: string): Promise<void>
  resumeJob(jobId: string): Promise<void>
  clearActionError(): void
}

let loadPromise: Promise<void> | null = null

export const useDownloadsStore = create<DownloadsState>((set, get) => ({
  catalog: null,
  loading: false,
  error: null,
  query: '',
  filters: { ...DEFAULT_DOWNLOAD_FILTERS },
  selectedDatasetId: null,
  selections: {},
  jobs: [],
  jobsLoading: false,
  actionError: null,

  async load(force = false) {
    if (loadPromise) return await loadPromise
    const mia = getMia()
    if (!mia) {
      set({ loading: false, error: '無法使用資料來源目錄服務' })
      return
    }
    set({ loading: true, error: null })
    const run = (async () => {
      try {
        const res = await mia.downloads.catalog()
        if (!res.ok) {
          set({ loading: false, error: res.error.message, catalog: null })
          return
        }
        set({ loading: false, error: null, catalog: force ? res.data : res.data })
        await get().refreshJobs()
      } catch (err) {
        set({
          loading: false,
          catalog: null,
          error: err instanceof Error ? err.message : '無法載入資料下載目錄'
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

  async refreshJobs() {
    const mia = getMia()
    if (!mia) return
    set({ jobsLoading: true })
    try {
      const res = await mia.downloads.listJobs()
      if (res.ok) set({ jobs: res.data, jobsLoading: false })
      else set({ jobsLoading: false })
    } catch {
      set({ jobsLoading: false })
    }
  },

  setQuery(query) {
    // Changing any catalog condition returns to the filtered catalog list and
    // clears the detail selection so the main area always follows the aside.
    set({ query, selectedDatasetId: null, actionError: null })
  },

  setFilter(key, value) {
    set((state) => ({
      filters: { ...state.filters, [key]: value },
      selectedDatasetId: null,
      actionError: null
    }))
  },

  resetFilters() {
    set({
      filters: { ...DEFAULT_DOWNLOAD_FILTERS },
      query: '',
      selectedDatasetId: null,
      actionError: null
    })
  },

  selectDataset(id) {
    set({ selectedDatasetId: id, actionError: null })
  },

  toggleEntry(datasetId, path) {
    set((state) => {
      const current = new Set(state.selections[datasetId] ?? [])
      if (current.has(path)) current.delete(path)
      else current.add(path)
      return { selections: { ...state.selections, [datasetId]: [...current].sort() } }
    })
  },

  setRecordSelected(datasetId, dataset, recordKey, selected) {
    const record = dataset.records.find((item) => item.key === recordKey)
    if (!record) return
    const entryPaths = record.entries
      .filter((entry) => !(entry.localPresent && entry.localSizeMatches))
      .map((entry) => entry.path)
    set((state) => {
      const current = new Set(state.selections[datasetId] ?? [])
      for (const path of entryPaths) {
        if (selected) current.add(path)
        else current.delete(path)
      }
      return { selections: { ...state.selections, [datasetId]: [...current].sort() } }
    })
  },

  selectAllEntries(datasetId, dataset, selected) {
    const paths = dataset.records.flatMap((record) =>
      record.entries
        .filter((entry) => !(entry.localPresent && entry.localSizeMatches))
        .map((entry) => entry.path)
    )
    set((state) => ({
      selections: {
        ...state.selections,
        [datasetId]: selected ? [...new Set(paths)].sort() : []
      }
    }))
  },

  clearSelection(datasetId) {
    set((state) => ({
      selections: { ...state.selections, [datasetId]: [] }
    }))
  },

  async startDownload(dataset) {
    const mia = getMia()
    if (!mia) {
      set({ actionError: '無法使用下載服務' })
      return null
    }
    const selected = (get().selections[dataset.id] ?? []).filter((path) => {
      for (const record of dataset.records) {
        const entry = record.entries.find((item) => item.path === path)
        if (entry) return !(entry.localPresent && entry.localSizeMatches)
      }
      return false
    })
    if (selected.length === 0) {
      set({ actionError: '請先選取要下載的檔案' })
      return null
    }
    set({ actionError: null })
    try {
      const res = await mia.downloads.createJob({
        sourceKey: dataset.sourceKey,
        datasetId: dataset.datasetId,
        version: dataset.version,
        entryPaths: selected
      })
      if (!res.ok) {
        set({ actionError: res.error.message })
        return null
      }
      set((state) => ({
        jobs: [res.data, ...state.jobs.filter((job) => job.jobId !== res.data.jobId)]
      }))
      void get().refreshJobs()
      void get().load(true)
      return res.data
    } catch (err) {
      set({ actionError: err instanceof Error ? err.message : '啟動下載失敗' })
      return null
    }
  },

  async cancelJob(jobId) {
    const mia = getMia()
    if (!mia) return
    try {
      const res = await mia.downloads.cancelJob(jobId)
      if (res.ok) {
        set((state) => ({
          jobs: state.jobs.map((job) => (job.jobId === jobId ? res.data : job))
        }))
      } else {
        set({ actionError: res.error.message })
      }
    } catch (err) {
      set({ actionError: err instanceof Error ? err.message : '取消下載失敗' })
    }
  },

  async resumeJob(jobId) {
    const mia = getMia()
    if (!mia) return
    try {
      const res = await mia.downloads.resumeJob(jobId)
      if (res.ok) {
        set((state) => ({
          jobs: state.jobs.map((job) => (job.jobId === jobId ? res.data : job))
        }))
        void get().refreshJobs()
      } else {
        set({ actionError: res.error.message })
      }
    } catch (err) {
      set({ actionError: err instanceof Error ? err.message : '續傳失敗' })
    }
  },

  clearActionError() {
    set({ actionError: null })
  }
}))

export function resetDownloadsStoreForTests(): void {
  loadPromise = null
  useDownloadsStore.setState({
    catalog: null,
    loading: false,
    error: null,
    query: '',
    filters: { ...DEFAULT_DOWNLOAD_FILTERS },
    selectedDatasetId: null,
    selections: {},
    jobs: [],
    jobsLoading: false,
    actionError: null
  })
}

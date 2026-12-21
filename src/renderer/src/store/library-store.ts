import { create } from 'zustand'
import type {
  LibraryCatalog,
  LibraryCategory,
  LibraryFile,
  LibraryRecord,
  LibrarySourceFolder,
  QualityReport,
  QualityReportSummary
} from '../../../shared/types'
import { fuzzyScore } from '../../../shared/fuzzy'
import { getMia } from '../lib/mia'

export type LibraryTab = 'all' | 'eeg' | 'dicom' | 'table' | 'document' | 'derived'

export const LIBRARY_TABS: Array<{ id: LibraryTab; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'eeg', label: 'EEG' },
  { id: 'dicom', label: 'DICOM' },
  { id: 'table', label: '表格' },
  { id: 'document', label: '文件' },
  { id: 'derived', label: '衍生' }
]

export interface FilteredLibrarySource {
  source: LibrarySourceFolder
  records: LibraryRecord[]
}

export function recordMatchesTab(record: LibraryRecord, source: LibrarySourceFolder, tab: LibraryTab): boolean {
  if (tab === 'all') return true
  if (tab === 'derived') return record.derived || source.derived
  return record.category === tab
}

function scoreRecord(record: LibraryRecord, query: string): number | null {
  const fields: Array<{ text: string; weight?: number }> = [
    { text: record.label, weight: 1.4 },
    { text: record.secondaryLabel, weight: 1.2 },
    { text: record.category, weight: 0.8 }
  ]
  for (const file of record.files) {
    fields.push({ text: file.name, weight: 1.1 }, { text: file.relativePath, weight: 0.9 })
  }
  return fuzzyScore(query, fields)
}

function scoreSource(source: LibrarySourceFolder, query: string): number | null {
  return fuzzyScore(query, [
    { text: source.title, weight: 1.2 },
    { text: source.id, weight: 1.2 },
    { text: source.provider, weight: 1.0 },
    { text: source.licenseId, weight: 0.6 },
    { text: source.datasetId, weight: 1.0 }
  ])
}

export function filterLibrarySources(
  sources: LibrarySourceFolder[],
  tab: LibraryTab,
  query: string
): FilteredLibrarySource[] {
  const trimmed = query.trim()
  const result: Array<{ item: FilteredLibrarySource; score: number; index: number }> = []
  sources.forEach((source, index) => {
    const recordsForTab = source.records.filter((record) => recordMatchesTab(record, source, tab))
    if (recordsForTab.length === 0) return
    if (trimmed === '') {
      result.push({ item: { source, records: recordsForTab }, score: 0, index })
      return
    }
    const sourceScore = scoreSource(source, trimmed)
    const matchedRecords: Array<{ record: LibraryRecord; score: number }> = []
    for (const record of recordsForTab) {
      const recordScore = scoreRecord(record, trimmed)
      if (recordScore !== null) matchedRecords.push({ record, score: recordScore })
    }
    if (matchedRecords.length > 0) {
      matchedRecords.sort((a, b) => b.score - a.score)
      const best = Math.max(...matchedRecords.map((entry) => entry.score), sourceScore ?? 0)
      result.push({
        item: { source, records: matchedRecords.map((entry) => entry.record) },
        score: best,
        index
      })
    } else if (sourceScore !== null) {
      result.push({ item: { source, records: recordsForTab }, score: sourceScore, index })
    }
  })
  result.sort((a, b) => b.score - a.score || a.index - b.index)
  return result.map((entry) => entry.item)
}

export function tabCounts(sources: LibrarySourceFolder[]): Record<LibraryTab, number> {
  const counts: Record<LibraryTab, number> = {
    all: 0,
    eeg: 0,
    dicom: 0,
    table: 0,
    document: 0,
    derived: 0
  }
  for (const source of sources) {
    for (const record of source.records) {
      counts.all += 1
      if (record.category !== 'other') counts[record.category] += 1
      if (record.derived || source.derived) counts.derived += 1
    }
  }
  return counts
}

export function findSelectedFile(
  catalog: LibraryCatalog | null,
  sourceId: string | null,
  recordId: string | null,
  fileId: string | null
): { source: LibrarySourceFolder; record: LibraryRecord; file: LibraryFile } | null {
  if (!catalog || !sourceId || !recordId || !fileId) return null
  const source = catalog.sources.find((item) => item.id === sourceId)
  const record = source?.records.find((item) => item.id === recordId)
  const file = record?.files.find((item) => item.id === fileId)
  if (!source || !record || !file) return null
  return { source, record, file }
}

function qualitySummaryFromReport(report: QualityReport): QualityReportSummary {
  return {
    reportId: report.reportId,
    sourceId: report.sourceId,
    datasetId: report.datasetId,
    version: report.version,
    generatedAt: report.generatedAt,
    status: report.status,
    completeness: report.completeness,
    verifyHashes: report.verifyHashes,
    passed: report.summary.passed,
    warnings: report.summary.warnings,
    failed: report.summary.failed
  }
}

export interface LibraryState {
  catalog: LibraryCatalog | null
  loading: boolean
  error: string | null
  activeTab: LibraryTab
  query: string
  expandedSources: Record<string, boolean>
  selectedSourceId: string | null
  selectedRecordId: string | null
  selectedFileId: string | null
  qualityReports: Record<string, QualityReport | null>
  qualityLoaded: Record<string, boolean>
  qualityErrors: Record<string, string | null>
  inspectingQuality: string | null
  pickerOpen: boolean
  pickerCategory: LibraryCategory | 'all'
  load(force?: boolean): Promise<void>
  openLibraryPicker(category?: LibraryCategory | 'all'): void
  closeLibraryPicker(): void
  loadQualityReport(sourceId: string): Promise<void>
  inspectQuality(sourceId: string, verifyHashes?: boolean): Promise<void>
  setActiveTab(tab: LibraryTab): void
  setQuery(query: string): void
  toggleSource(sourceId: string): void
  selectRecord(sourceId: string, recordId: string): void
  selectFile(sourceId: string, recordId: string, fileId: string): void
  clearSelection(): void
}

let inFlight: Promise<void> | null = null

export const useLibraryStore = create<LibraryState>((set, get) => ({
  catalog: null,
  loading: false,
  error: null,
  activeTab: 'all',
  query: '',
  expandedSources: {},
  selectedSourceId: null,
  selectedRecordId: null,
  selectedFileId: null,
  qualityReports: {},
  qualityLoaded: {},
  qualityErrors: {},
  inspectingQuality: null,
  pickerOpen: false,
  pickerCategory: 'all',

  openLibraryPicker(category = 'all') {
    set({ pickerOpen: true, pickerCategory: category })
  },

  closeLibraryPicker() {
    set({ pickerOpen: false })
  },

  async load(force = false) {
    if (inFlight) return await inFlight
    const mia = getMia()
    if (!mia) {
      set({ loading: false, error: '無法使用本機資料庫服務' })
      return
    }
    set({ loading: true, error: null })
    const run = (async () => {
      try {
        const res = force ? await mia.library.refresh() : await mia.library.catalog()
        if (!res.ok) {
          set({ loading: false, error: res.error.message, catalog: null })
          return
        }
        const catalog = res.data
        set((state) => {
          const nextExpanded = { ...state.expandedSources }
          if (Object.keys(nextExpanded).length === 0 && catalog.sources[0]) {
            nextExpanded[catalog.sources[0].id] = true
          }
          const selectedSource = state.selectedSourceId
            ? catalog.sources.find((source) => source.id === state.selectedSourceId)
            : null
          const selectedRecord = selectedSource?.records.find(
            (record) => record.id === state.selectedRecordId
          )
          const selectedFile = selectedRecord?.files.find(
            (file) => file.id === state.selectedFileId
          )
          if (selectedSource && selectedRecord && selectedFile) {
            return { loading: false, catalog, error: null, expandedSources: nextExpanded }
          }
          return {
            loading: false,
            catalog,
            error: null,
            expandedSources: nextExpanded,
            selectedSourceId: null,
            selectedRecordId: null,
            selectedFileId: null
          }
        })
      } catch (err) {
        set({
          loading: false,
          catalog: null,
          error: err instanceof Error ? err.message : '無法載入本機資料庫'
        })
      }
    })()
    inFlight = run
    try {
      await run
    } finally {
      if (inFlight === run) inFlight = null
    }
  },

  setActiveTab(tab) {
    set({ activeTab: tab })
  },

  setQuery(query) {
    set({ query })
  },

  toggleSource(sourceId) {
    set((state) => ({
      expandedSources: {
        ...state.expandedSources,
        [sourceId]: !state.expandedSources[sourceId]
      }
    }))
  },

  selectRecord(sourceId, recordId) {
    const state = get()
    const source = state.catalog?.sources.find((item) => item.id === sourceId)
    const record = source?.records.find((item) => item.id === recordId)
    if (!source || !record) return
    const preferred =
      record.files.find((file) => file.role === 'primary' && file.present) ??
      record.files.find((file) => file.present) ??
      record.files[0] ??
      null
    set((current) => ({
      selectedSourceId: sourceId,
      selectedRecordId: recordId,
      selectedFileId: preferred?.id ?? null,
      expandedSources: { ...current.expandedSources, [sourceId]: true }
    }))
  },

  selectFile(sourceId, recordId, fileId) {
    set({ selectedSourceId: sourceId, selectedRecordId: recordId, selectedFileId: fileId })
  },

  clearSelection() {
    set({ selectedSourceId: null, selectedRecordId: null, selectedFileId: null })
  },

  async loadQualityReport(sourceId) {
    if (get().qualityLoaded[sourceId]) return
    set((state) => ({
      qualityLoaded: { ...state.qualityLoaded, [sourceId]: true }
    }))
    const mia = getMia()
    if (!mia) return
    try {
      const res = await mia.library.qualityReport(sourceId)
      if (!res.ok) {
        set((state) => ({
          qualityErrors: { ...state.qualityErrors, [sourceId]: res.error.message }
        }))
        return
      }
      set((state) => ({
        qualityReports: { ...state.qualityReports, [sourceId]: res.data },
        qualityErrors: { ...state.qualityErrors, [sourceId]: null }
      }))
    } catch (err) {
      set((state) => ({
        qualityErrors: {
          ...state.qualityErrors,
          [sourceId]: err instanceof Error ? err.message : '無法載入品質報告'
        }
      }))
    }
  },

  async inspectQuality(sourceId, verifyHashes = false) {
    if (get().inspectingQuality === sourceId) return
    const mia = getMia()
    if (!mia) {
      set((state) => ({
        qualityErrors: { ...state.qualityErrors, [sourceId]: '無法使用本機資料庫服務' }
      }))
      return
    }
    set((state) => ({
      inspectingQuality: sourceId,
      qualityErrors: { ...state.qualityErrors, [sourceId]: null }
    }))
    try {
      const res = await mia.library.inspectQuality(sourceId, verifyHashes)
      if (!res.ok) {
        set((state) => ({
          inspectingQuality: null,
          qualityErrors: { ...state.qualityErrors, [sourceId]: res.error.message }
        }))
        return
      }
      const report = res.data
      const summary = qualitySummaryFromReport(report)
      set((state) => ({
        inspectingQuality: null,
        qualityLoaded: { ...state.qualityLoaded, [sourceId]: true },
        qualityReports: { ...state.qualityReports, [sourceId]: report },
        qualityErrors: { ...state.qualityErrors, [sourceId]: null },
        catalog: state.catalog
          ? {
              ...state.catalog,
              sources: state.catalog.sources.map((source) =>
                source.id === sourceId ? { ...source, quality: summary } : source
              )
            }
          : state.catalog
      }))
    } catch (err) {
      set((state) => ({
        inspectingQuality: null,
        qualityErrors: {
          ...state.qualityErrors,
          [sourceId]: err instanceof Error ? err.message : '品質檢查失敗'
        }
      }))
    }
  }
}))

export function resetLibraryStoreForTests(): void {
  inFlight = null
  useLibraryStore.setState({
    catalog: null,
    loading: false,
    error: null,
    activeTab: 'all',
    query: '',
    expandedSources: {},
    selectedSourceId: null,
    selectedRecordId: null,
    selectedFileId: null,
    qualityReports: {},
    qualityLoaded: {},
    qualityErrors: {},
    inspectingQuality: null,
    pickerOpen: false,
    pickerCategory: 'all'
  })
}

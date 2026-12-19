import { create } from 'zustand'
import type { DicomImportError, DicomImportResult, DicomInstanceMeta } from '../../../shared/types'
import { basename, commonDir, getMia } from '../lib/mia'
import { recordRecent, useAppStore } from './app-store'

export interface DicomSeriesGroup {
  studyInstanceUid: string
  seriesInstanceUid: string
  modality: string
  seriesDescription: string
  seriesNumber: string
  instances: DicomInstanceMeta[]
}

export interface DicomStudyGroup {
  studyInstanceUid: string
  patientName: string
  patientId: string
  studyDate: string
  studyDescription: string
  series: DicomSeriesGroup[]
}

export function compareInstanceNumber(a: DicomInstanceMeta, b: DicomInstanceMeta): number {
  const an = a.instanceNumber
  const bn = b.instanceNumber
  if (an === null && bn === null) return a.sopInstanceUid.localeCompare(b.sopInstanceUid)
  if (an === null) return 1
  if (bn === null) return -1
  if (an !== bn) return an - bn
  return a.sopInstanceUid.localeCompare(b.sopInstanceUid)
}

function seriesNumberValue(seriesNumber: string): number {
  const parsed = Number.parseInt(seriesNumber, 10)
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER
}

/** Group instances into Study → Series → sorted instances. */
export function groupDicomInstances(instances: DicomInstanceMeta[]): DicomStudyGroup[] {
  const studies = new Map<string, { group: DicomStudyGroup; series: Map<string, DicomSeriesGroup> }>()
  for (const instance of instances) {
    const studyUid = instance.studyInstanceUid || 'unknown-study'
    const seriesUid = instance.seriesInstanceUid || 'unknown-series'
    let studyEntry = studies.get(studyUid)
    if (!studyEntry) {
      studyEntry = {
        group: {
          studyInstanceUid: studyUid,
          patientName: instance.patientName,
          patientId: instance.patientId,
          studyDate: instance.studyDate,
          studyDescription: instance.studyDescription,
          series: []
        },
        series: new Map()
      }
      studies.set(studyUid, studyEntry)
    }
    let seriesEntry = studyEntry.series.get(seriesUid)
    if (!seriesEntry) {
      seriesEntry = {
        studyInstanceUid: studyUid,
        seriesInstanceUid: seriesUid,
        modality: instance.modality,
        seriesDescription: instance.seriesDescription,
        seriesNumber: instance.seriesNumber,
        instances: []
      }
      studyEntry.series.set(seriesUid, seriesEntry)
    }
    seriesEntry.instances.push(instance)
  }
  const result: DicomStudyGroup[] = []
  for (const { group, series } of studies.values()) {
    group.series = [...series.values()]
      .map((s) => ({ ...s, instances: [...s.instances].sort(compareInstanceNumber) }))
      .sort((a, b) => {
        const diff = seriesNumberValue(a.seriesNumber) - seriesNumberValue(b.seriesNumber)
        return diff !== 0 ? diff : a.seriesInstanceUid.localeCompare(b.seriesInstanceUid)
      })
    result.push(group)
  }
  result.sort((a, b) => {
    if (a.studyDate !== b.studyDate) return b.studyDate.localeCompare(a.studyDate)
    return a.studyInstanceUid.localeCompare(b.studyInstanceUid)
  })
  return result
}

export interface DicomImportSummary {
  ok: number
  failed: number
  errors: DicomImportError[]
  scanned: number
}

export interface DicomState {
  instances: DicomInstanceMeta[]
  expandedStudies: Record<string, boolean>
  expandedSeries: Record<string, boolean>
  selectedStudyUid: string | null
  selectedSeriesUid: string | null
  selectedInstanceId: string | null
  importing: boolean
  lastImport: DicomImportSummary | null
  addResult(result: DicomImportResult): void
  importViaDialog(kind: 'files' | 'folder'): Promise<void>
  importPaths(paths: string[]): Promise<void>
  importPacsInstances(instances: DicomInstanceMeta[]): void
  toggleStudy(studyUid: string): void
  toggleSeries(seriesUid: string): void
  selectSeries(studyUid: string, seriesUid: string): void
  selectInstance(instanceId: string): void
  clearImportSummary(): void
}

function selectStateFor(
  instances: DicomInstanceMeta[],
  instanceId: string
): Pick<DicomState, 'selectedStudyUid' | 'selectedSeriesUid' | 'selectedInstanceId' | 'expandedStudies' | 'expandedSeries'> | null {
  const meta = instances.find((i) => i.instanceId === instanceId)
  if (!meta) return null
  return {
    selectedStudyUid: meta.studyInstanceUid,
    selectedSeriesUid: meta.seriesInstanceUid,
    selectedInstanceId: meta.instanceId,
    expandedStudies: { [meta.studyInstanceUid]: true },
    expandedSeries: { [meta.seriesInstanceUid]: true }
  }
}

export const useDicomStore = create<DicomState>((set, get) => ({
  instances: [],
  expandedStudies: {},
  expandedSeries: {},
  selectedStudyUid: null,
  selectedSeriesUid: null,
  selectedInstanceId: null,
  importing: false,
  lastImport: null,

  addResult(result) {
    const existing = get().instances
    const byId = new Map(existing.map((i) => [i.instanceId, i]))
    for (const meta of result.imported) byId.set(meta.instanceId, meta)
    const instances = [...byId.values()]
    const state = get()
    const expandedStudies = { ...state.expandedStudies }
    const expandedSeries = { ...state.expandedSeries }
    for (const meta of result.imported) {
      expandedStudies[meta.studyInstanceUid] = true
      expandedSeries[meta.seriesInstanceUid] = true
    }
    let selection: Partial<DicomState> = {}
    if (!state.selectedInstanceId && result.imported.length > 0) {
      const picked = selectStateFor(instances, result.imported[0]!.instanceId)
      if (picked) {
        selection = {
          selectedStudyUid: picked.selectedStudyUid,
          selectedSeriesUid: picked.selectedSeriesUid,
          selectedInstanceId: picked.selectedInstanceId
        }
      }
    } else if (state.selectedInstanceId && !byId.has(state.selectedInstanceId)) {
      selection = { selectedStudyUid: null, selectedSeriesUid: null, selectedInstanceId: null }
    }
    set({
      instances,
      expandedStudies: { ...expandedStudies, ...(selection.selectedStudyUid ? { [selection.selectedStudyUid]: true } : {}) },
      expandedSeries: { ...expandedSeries, ...(selection.selectedSeriesUid ? { [selection.selectedSeriesUid]: true } : {}) },
      selectedStudyUid: selection.selectedStudyUid ?? state.selectedStudyUid,
      selectedSeriesUid: selection.selectedSeriesUid ?? state.selectedSeriesUid,
      selectedInstanceId: selection.selectedInstanceId ?? state.selectedInstanceId,
      lastImport: {
        ok: result.imported.length,
        failed: result.errors.length,
        errors: result.errors,
        scanned: result.scanned
      }
    })
  },

  async importViaDialog(kind) {
    const mia = getMia()
    if (!mia || get().importing) return
    set({ importing: true })
    try {
      const res = kind === 'files' ? await mia.dicom.pickFiles() : await mia.dicom.pickFolder()
      if (!res.ok) {
        useAppStore.getState().pushToast('error', res.error.message)
        return
      }
      if (!res.data) return
      get().addResult(res.data)
      const sourcePaths = res.data.imported.map((m) => m.sourcePath).filter((p): p is string => typeof p === 'string' && p !== '')
      if (kind === 'files') {
        const seen = new Set<string>()
        for (const path of sourcePaths) {
          if (seen.has(path)) continue
          seen.add(path)
          await recordRecent('dicom', basename(path), path)
        }
      } else if (sourcePaths.length > 0) {
        const folder = commonDir(sourcePaths)
        if (folder !== '') await recordRecent('dicom', basename(folder), folder)
      }
    } finally {
      set({ importing: false })
    }
  },

  async importPaths(paths) {
    const mia = getMia()
    if (!mia || paths.length === 0) return
    set({ importing: true })
    try {
      const res = await mia.dicom.importPaths(paths)
      if (!res.ok) {
        useAppStore.getState().pushToast('error', res.error.message)
        return
      }
      get().addResult(res.data)
      const seen = new Set<string>()
      for (const path of paths) {
        if (seen.has(path)) continue
        seen.add(path)
        await recordRecent('dicom', basename(path), path)
      }
    } finally {
      set({ importing: false })
    }
  },

  importPacsInstances(instances) {
    if (instances.length === 0) return
    const existing = get().instances
    const byId = new Map(existing.map((i) => [i.instanceId, i]))
    for (const meta of instances) byId.set(meta.instanceId, meta)
    const merged = [...byId.values()]
    set({
      instances: merged,
      lastImport: {
        ok: instances.length,
        failed: 0,
        errors: [],
        scanned: instances.length
      }
    })
  },

  toggleStudy(studyUid) {
    const current = get().expandedStudies[studyUid] ?? false
    set({ expandedStudies: { ...get().expandedStudies, [studyUid]: !current } })
  },

  toggleSeries(seriesUid) {
    const current = get().expandedSeries[seriesUid] ?? false
    set({ expandedSeries: { ...get().expandedSeries, [seriesUid]: !current } })
  },

  selectSeries(studyUid, seriesUid) {
    const state = get()
    const groups = groupDicomInstances(state.instances)
    const study = groups.find((s) => s.studyInstanceUid === studyUid)
    const series = study?.series.find((s) => s.seriesInstanceUid === seriesUid)
    const first = series?.instances[0]
    if (!first) return
    set({
      selectedStudyUid: studyUid,
      selectedSeriesUid: seriesUid,
      selectedInstanceId: first.instanceId,
      expandedStudies: { ...state.expandedStudies, [studyUid]: true },
      expandedSeries: { ...state.expandedSeries, [seriesUid]: true }
    })
  },

  selectInstance(instanceId) {
    const picked = selectStateFor(get().instances, instanceId)
    if (!picked) return
    const state = get()
    set({
      selectedStudyUid: picked.selectedStudyUid,
      selectedSeriesUid: picked.selectedSeriesUid,
      selectedInstanceId: picked.selectedInstanceId,
      expandedStudies: { ...state.expandedStudies, ...picked.expandedStudies },
      expandedSeries: { ...state.expandedSeries, ...picked.expandedSeries }
    })
  },

  clearImportSummary() {
    set({ lastImport: null })
  }
}))

export function resetDicomStoreForTests(): void {
  useDicomStore.setState({
    instances: [],
    expandedStudies: {},
    expandedSeries: {},
    selectedStudyUid: null,
    selectedSeriesUid: null,
    selectedInstanceId: null,
    importing: false,
    lastImport: null
  })
}

export function importSummaryText(summary: DicomImportSummary): string {
  return summary.failed > 0
    ? `成功匯入 ${summary.ok} 筆，${summary.failed} 筆失敗`
    : `成功匯入 ${summary.ok} 筆`
}

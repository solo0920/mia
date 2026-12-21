import { create } from 'zustand'
import type {
  DicomInstanceMeta,
  FieldError,
  PacsAuthType,
  PacsConnectionStatus,
  PacsInstance,
  PacsProfile,
  PacsProfileInput,
  PacsProtocol,
  PacsQuery,
  PacsSeries,
  PacsStudy,
  PacsTransferProgress
} from '../../../shared/types'
import { fieldErrorsFromError } from '../../../shared/errors'
import {
  validatePacsProfileInput,
  validatePacsQuery
} from '../../../shared/validation'
import { getMia } from '../lib/mia'
import { recordRecent, useAppStore } from './app-store'

export interface ProfileFormValues {
  id?: string
  name: string
  protocol: PacsProtocol
  baseUrl: string
  authType: PacsAuthType
  username: string
  secret: string
  verifyTls: boolean
  host: string
  port: string
  calledAeTitle: string
  callingAeTitle: string
}

export interface QueryFormValues {
  patientName: string
  patientId: string
  studyDateFrom: string
  studyDateTo: string
  modality: string
  accessionNumber: string
  studyDescription: string
}

export interface ViewerTab {
  key: string
  label: string
  meta: DicomInstanceMeta
}

export interface DimseSummary {
  completed: number
  failures: number
  warnings: number
  message?: string
  level: 'study' | 'series'
}

export function emptyProfileForm(): ProfileFormValues {
  return {
    name: '',
    protocol: 'dicomweb',
    baseUrl: '',
    authType: 'none',
    username: '',
    secret: '',
    verifyTls: true,
    host: '',
    port: '11112',
    calledAeTitle: 'PACS',
    callingAeTitle: 'MIA_SCU'
  }
}

export function profileToForm(profile: PacsProfile): ProfileFormValues {
  return {
    id: profile.id,
    name: profile.name,
    protocol: profile.protocol,
    baseUrl: profile.baseUrl ?? '',
    authType: profile.authType ?? 'none',
    username: profile.username ?? '',
    secret: '',
    verifyTls: profile.verifyTls !== false,
    host: profile.host ?? '',
    port: profile.port !== undefined ? String(profile.port) : '11112',
    calledAeTitle: profile.calledAeTitle ?? '',
    callingAeTitle: profile.callingAeTitle ?? ''
  }
}

export function emptyQueryForm(): QueryFormValues {
  return {
    patientName: '',
    patientId: '',
    studyDateFrom: '',
    studyDateTo: '',
    modality: '',
    accessionNumber: '',
    studyDescription: ''
  }
}

export function buildQueryFromForm(form: QueryFormValues): PacsQuery {
  const query: PacsQuery = {}
  const textKeys = ['patientName', 'patientId', 'modality', 'accessionNumber', 'studyDescription'] as const
  for (const key of textKeys) {
    const value = form[key].trim()
    if (value !== '') query[key] = value
  }
  for (const key of ['studyDateFrom', 'studyDateTo'] as const) {
    const value = form[key].trim()
    if (value !== '') query[key] = value
  }
  return query
}

function formRawInput(values: ProfileFormValues): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    name: values.name,
    protocol: values.protocol
  }
  if (values.id) raw.id = values.id
  if (values.protocol === 'dicomweb') {
    raw.baseUrl = values.baseUrl
    raw.authType = values.authType
    raw.username = values.username
    raw.verifyTls = values.verifyTls
    if (values.secret !== '') raw.secret = values.secret
  } else {
    raw.host = values.host
    const portText = values.port.trim()
    raw.port = /^\d+$/.test(portText) ? Number(portText) : Number.NaN
    raw.calledAeTitle = values.calledAeTitle
    raw.callingAeTitle = values.callingAeTitle
  }
  return raw
}

function fieldErrorMap(errors: FieldError[]): Record<string, string> {
  const map: Record<string, string> = {}
  for (const error of errors) {
    if (error.field && !(error.field in map)) map[error.field] = error.message
  }
  return map
}

function seriesKey(studyUid: string, seriesUid: string): string {
  return `${studyUid}|${seriesUid}`
}

export function instanceRefKey(studyUid: string, seriesUid: string, sopUid: string): string {
  return `${studyUid}|${seriesUid}|${sopUid}`
}

export function connectionStateLabel(status: PacsConnectionStatus | undefined): string {
  switch (status?.state ?? 'untested') {
    case 'testing':
      return '測試中…'
    case 'success':
      return `連線成功${status?.latencyMs !== undefined ? `（${Math.round(status.latencyMs)} ms）` : ''}`
    case 'error':
      return `連線失敗：${status?.message ?? '未知錯誤'}`
    default:
      return '未測試'
  }
}

let wadoSeq = 0
let querySeq = 0

export interface PacsState {
  profiles: PacsProfile[]
  activeProfileId: string | null
  profilesLoaded: boolean
  profilesError: string | null

  formOpen: boolean
  formValues: ProfileFormValues
  formErrors: Record<string, string>
  formError: string | null
  savingProfile: boolean
  deleteConfirmId: string | null

  connectionStatuses: Record<string, PacsConnectionStatus>

  queryForm: QueryFormValues
  queryErrors: Record<string, string>
  lastQuery: PacsQuery | null
  studies: PacsStudy[]
  studiesLoading: boolean
  studiesError: string | null
  hasQueried: boolean

  expandedStudies: Record<string, boolean>
  studySeries: Record<string, PacsSeries[]>
  studySeriesLoading: Record<string, boolean>
  studySeriesError: Record<string, string>
  expandedSeries: Record<string, boolean>
  seriesInstances: Record<string, PacsInstance[]>
  seriesInstancesLoading: Record<string, boolean>
  seriesInstancesError: Record<string, string>
  selectedStudyUid: string | null
  selectedInstance: PacsInstance | null

  viewerTabs: ViewerTab[]
  activeViewerKey: string | null
  retrievingKey: string | null
  retrieveError: string | null

  dimseRetrieving: boolean
  dimseProgress: PacsTransferProgress | null
  retrievedInstances: DicomInstanceMeta[]
  lastDimseSummary: DimseSummary | null

  init(): Promise<void>
  selectProfile(id: string): Promise<void>
  openNewProfileForm(): void
  openLocalOrthancForm(baseUrl?: string): void
  openEditProfileForm(id: string): void
  closeProfileForm(): void
  setFormField<K extends keyof ProfileFormValues>(field: K, value: ProfileFormValues[K]): void
  saveProfileForm(): Promise<void>
  requestDelete(id: string): void
  cancelDelete(): void
  confirmDelete(): Promise<void>
  testConnection(profileId?: string): Promise<void>

  setQueryField(field: keyof QueryFormValues, value: string): void
  runQuery(overrideQuery?: PacsQuery): Promise<void>
  retryQuery(): Promise<void>
  toggleStudy(studyUid: string): void
  loadSeries(studyUid: string): Promise<void>
  toggleSeries(studyUid: string, seriesUid: string): void
  loadInstances(studyUid: string, seriesUid: string): Promise<void>
  selectInstance(instance: PacsInstance): void

  retrieveDimse(level: 'study' | 'series', studyUid: string, seriesUid?: string): Promise<void>
  applyProgress(progress: PacsTransferProgress): void
  openViewerMeta(meta: DicomInstanceMeta, keyOverride?: string, labelOverride?: string): void
  selectViewerTab(key: string): void
  closeViewerTab(key: string): void
  clearRetrieveError(): void
}

function applyState(
  set: (partial: Partial<PacsState>) => void,
  state: { profiles: PacsProfile[]; activeProfileId: string | null }
): void {
  set({
    profiles: state.profiles,
    activeProfileId: state.activeProfileId,
    profilesLoaded: true,
    profilesError: null
  })
}

function clearedSelection(): Partial<PacsState> {
  return {
    studies: [],
    studiesError: null,
    studiesLoading: false,
    hasQueried: false,
    lastQuery: null,
    expandedStudies: {},
    studySeries: {},
    studySeriesLoading: {},
    studySeriesError: {},
    expandedSeries: {},
    seriesInstances: {},
    seriesInstancesLoading: {},
    seriesInstancesError: {},
    selectedStudyUid: null,
    selectedInstance: null,
    viewerTabs: [],
    activeViewerKey: null,
    retrievingKey: null,
    retrieveError: null,
    dimseRetrieving: false,
    dimseProgress: null,
    retrievedInstances: [],
    lastDimseSummary: null
  }
}

export const usePacsStore = create<PacsState>((set, get) => ({
  profiles: [],
  activeProfileId: null,
  profilesLoaded: false,
  profilesError: null,

  formOpen: false,
  formValues: emptyProfileForm(),
  formErrors: {},
  formError: null,
  savingProfile: false,
  deleteConfirmId: null,

  connectionStatuses: {},

  queryForm: emptyQueryForm(),
  queryErrors: {},
  lastQuery: null,
  studies: [],
  studiesLoading: false,
  studiesError: null,
  hasQueried: false,

  expandedStudies: {},
  studySeries: {},
  studySeriesLoading: {},
  studySeriesError: {},
  expandedSeries: {},
  seriesInstances: {},
  seriesInstancesLoading: {},
  seriesInstancesError: {},
  selectedStudyUid: null,
  selectedInstance: null,

  viewerTabs: [],
  activeViewerKey: null,
  retrievingKey: null,
  retrieveError: null,

  dimseRetrieving: false,
  dimseProgress: null,
  retrievedInstances: [],
  lastDimseSummary: null,

  async init() {
    const mia = getMia()
    if (!mia) return
    const res = await mia.pacs.listProfiles()
    if (res.ok) applyState(set, res.data)
    else set({ profilesLoaded: true, profilesError: res.error.message })
  },

  async selectProfile(id) {
    const mia = getMia()
    if (!mia) return
    if (get().activeProfileId === id) return
    const res = await mia.pacs.setActiveProfile(id)
    if (!res.ok) {
      useAppStore.getState().pushToast('error', res.error.message)
      return
    }
    applyState(set, res.data)
    set({ ...clearedSelection(), deleteConfirmId: null })
  },

  openNewProfileForm() {
    set({
      formOpen: true,
      formValues: emptyProfileForm(),
      formErrors: {},
      formError: null,
      deleteConfirmId: null
    })
  },

  openLocalOrthancForm(baseUrl) {
    set({
      formOpen: true,
      formValues: {
        ...emptyProfileForm(),
        name: '本機 Orthanc Demo',
        protocol: 'dicomweb',
        baseUrl: baseUrl ?? 'http://127.0.0.1:8042/dicom-web/',
        authType: 'basic',
        username: 'orthanc',
        verifyTls: false
      },
      formErrors: {},
      formError: null,
      deleteConfirmId: null
    })
  },

  openEditProfileForm(id) {
    const profile = get().profiles.find((p) => p.id === id)
    if (!profile) return
    set({
      formOpen: true,
      formValues: profileToForm(profile),
      formErrors: {},
      formError: null,
      deleteConfirmId: null
    })
  },

  closeProfileForm() {
    set({ formOpen: false, formErrors: {}, formError: null })
  },

  setFormField(field, value) {
    const formErrors = { ...get().formErrors }
    delete formErrors[field]
    set({ formValues: { ...get().formValues, [field]: value }, formErrors, formError: null })
  },

  async saveProfileForm() {
    const state = get()
    const mia = getMia()
    if (!mia || state.savingProfile) return
    const editing = state.formValues.id
      ? state.profiles.find((p) => p.id === state.formValues.id)
      : undefined
    const validation = validatePacsProfileInput(formRawInput(state.formValues), {
      hasExistingSecret: Boolean(editing?.hasSecret)
    })
    if (!validation.ok) {
      set({ formErrors: fieldErrorMap(validation.errors), formError: null })
      return
    }
    set({ savingProfile: true, formErrors: {}, formError: null })
    const input: PacsProfileInput = validation.value.input
    const res = await mia.pacs.saveProfile(input)
    if (!res.ok) {
      const fieldErrors = fieldErrorsFromError(res.error)
      const mapped = fieldErrorMap(fieldErrors)
      set({
        savingProfile: false,
        formErrors: mapped,
        formError: Object.keys(mapped).length === 0 ? res.error.message : null
      })
      return
    }
    applyState(set, res.data)
    set({ savingProfile: false, formOpen: false, formErrors: {}, formError: null })
  },

  requestDelete(id) {
    set({ deleteConfirmId: id })
  },

  cancelDelete() {
    set({ deleteConfirmId: null })
  },

  async confirmDelete() {
    const id = get().deleteConfirmId
    if (!id) return
    const mia = getMia()
    if (!mia) return
    const res = await mia.pacs.deleteProfile(id)
    if (!res.ok) {
      useAppStore.getState().pushToast('error', res.error.message)
      set({ deleteConfirmId: null })
      return
    }
    const statuses = { ...get().connectionStatuses }
    delete statuses[id]
    const activeChanged = get().activeProfileId === id
    applyState(set, res.data)
    set({
      connectionStatuses: statuses,
      deleteConfirmId: null,
      ...(activeChanged ? clearedSelection() : {})
    })
  },

  async testConnection(profileId) {
    const id = profileId ?? get().activeProfileId
    if (!id) return
    const mia = getMia()
    if (!mia) return
    set({
      connectionStatuses: {
        ...get().connectionStatuses,
        [id]: { profileId: id, state: 'testing' }
      }
    })
    const res = await mia.pacs.testConnection(id)
    const status: PacsConnectionStatus = res.ok
      ? res.data
      : { profileId: id, state: 'error', message: res.error.message }
    set({ connectionStatuses: { ...get().connectionStatuses, [id]: status } })
  },

  setQueryField(field, value) {
    const queryErrors = { ...get().queryErrors }
    delete queryErrors[field]
    if (field === 'studyDateFrom' || field === 'studyDateTo') delete queryErrors.studyDate
    set({ queryForm: { ...get().queryForm, [field]: value }, queryErrors })
  },

  async runQuery(overrideQuery) {
    const state = get()
    const mia = getMia()
    const profileId = state.activeProfileId
    if (!mia || !profileId) return
    let query: PacsQuery
    if (overrideQuery) {
      query = overrideQuery
      set({ queryErrors: {} })
    } else {
      const raw = buildQueryFromForm(state.queryForm)
      const validation = validatePacsQuery(raw)
      if (!validation.ok) {
        set({ queryErrors: fieldErrorMap(validation.errors) })
        return
      }
      query = validation.value
      set({ queryErrors: {} })
    }
    const mySeq = ++querySeq
    set({ studiesLoading: true, studiesError: null, lastQuery: query })
    const res = await mia.pacs.queryStudies(profileId, query)
    if (mySeq !== querySeq || get().activeProfileId !== profileId) return
    if (!res.ok) {
      const mapped = fieldErrorMap(fieldErrorsFromError(res.error))
      set({
        studiesLoading: false,
        studiesError: res.error.message,
        hasQueried: true,
        ...(Object.keys(mapped).length > 0 ? { queryErrors: mapped } : {})
      })
      return
    }
    set({
      studiesLoading: false,
      studiesError: null,
      hasQueried: true,
      studies: res.data,
      expandedStudies: {},
      studySeries: {},
      studySeriesLoading: {},
      studySeriesError: {},
      expandedSeries: {},
      seriesInstances: {},
      seriesInstancesLoading: {},
      seriesInstancesError: {},
      selectedStudyUid: null,
      selectedInstance: null
    })
  },

  async retryQuery() {
    const last = get().lastQuery
    if (last) await get().runQuery(last)
    else await get().runQuery()
  },

  toggleStudy(studyUid) {
    const state = get()
    const expanded = !(state.expandedStudies[studyUid] ?? false)
    set({
      expandedStudies: { ...state.expandedStudies, [studyUid]: expanded },
      selectedStudyUid: studyUid
    })
    if (expanded && !state.studySeries[studyUid] && !state.studySeriesLoading[studyUid] && !state.studySeriesError[studyUid]) {
      void get().loadSeries(studyUid)
    }
  },

  async loadSeries(studyUid) {
    const mia = getMia()
    const profileId = get().activeProfileId
    if (!mia || !profileId) return
    set({
      studySeriesLoading: { ...get().studySeriesLoading, [studyUid]: true },
      studySeriesError: { ...get().studySeriesError, [studyUid]: '' }
    })
    const res = await mia.pacs.querySeries(profileId, studyUid)
    if (get().activeProfileId !== profileId) return
    if (!res.ok) {
      set({
        studySeriesLoading: { ...get().studySeriesLoading, [studyUid]: false },
        studySeriesError: { ...get().studySeriesError, [studyUid]: res.error.message }
      })
      return
    }
    set({
      studySeries: { ...get().studySeries, [studyUid]: res.data },
      studySeriesLoading: { ...get().studySeriesLoading, [studyUid]: false },
      studySeriesError: { ...get().studySeriesError, [studyUid]: '' }
    })
  },

  toggleSeries(studyUid, seriesUid) {
    const state = get()
    const key = seriesKey(studyUid, seriesUid)
    const expanded = !(state.expandedSeries[key] ?? false)
    set({
      expandedSeries: { ...state.expandedSeries, [key]: expanded },
      selectedStudyUid: studyUid
    })
    if (
      expanded &&
      !state.seriesInstances[key] &&
      !state.seriesInstancesLoading[key] &&
      !state.seriesInstancesError[key]
    ) {
      void get().loadInstances(studyUid, seriesUid)
    }
  },

  async loadInstances(studyUid, seriesUid) {
    const mia = getMia()
    const profileId = get().activeProfileId
    if (!mia || !profileId) return
    const key = seriesKey(studyUid, seriesUid)
    set({
      seriesInstancesLoading: { ...get().seriesInstancesLoading, [key]: true },
      seriesInstancesError: { ...get().seriesInstancesError, [key]: '' }
    })
    const res = await mia.pacs.queryInstances(profileId, studyUid, seriesUid)
    if (get().activeProfileId !== profileId) return
    if (!res.ok) {
      set({
        seriesInstancesLoading: { ...get().seriesInstancesLoading, [key]: false },
        seriesInstancesError: { ...get().seriesInstancesError, [key]: res.error.message }
      })
      return
    }
    set({
      seriesInstances: { ...get().seriesInstances, [key]: res.data },
      seriesInstancesLoading: { ...get().seriesInstancesLoading, [key]: false },
      seriesInstancesError: { ...get().seriesInstancesError, [key]: '' }
    })
  },

  selectInstance(instance) {
    const state = get()
    const profile = state.profiles.find((p) => p.id === state.activeProfileId)
    set({ selectedInstance: instance, selectedStudyUid: instance.studyInstanceUid })
    if (!profile) return
    if (profile.protocol === 'dicomweb') {
      void openDicomwebInstance(get, set, instance)
    }
  },

  async retrieveDimse(level, studyUid, seriesUid) {
    const mia = getMia()
    const profileId = get().activeProfileId
    if (!mia || !profileId || get().dimseRetrieving) return
    set({
      dimseRetrieving: true,
      retrieveError: null,
      dimseProgress: null,
      lastDimseSummary: null,
      selectedStudyUid: studyUid
    })
    const res = await mia.pacs.retrieveDimse(profileId, level, studyUid, seriesUid)
    if (get().activeProfileId !== profileId) return
    if (!res.ok) {
      set({ dimseRetrieving: false, retrieveError: res.error.message })
      return
    }
    const result = res.data
    const existing = get().retrievedInstances
    const byId = new Map(existing.map((m) => [m.instanceId, m]))
    for (const meta of result.instances) byId.set(meta.instanceId, meta)
    set({
      dimseRetrieving: false,
      retrievedInstances: [...byId.values()],
      lastDimseSummary: {
        completed: result.instances.length,
        failures: result.failures,
        warnings: result.warnings,
        ...(result.message !== undefined ? { message: result.message } : {}),
        level
      }
    })
  },

  applyProgress(progress) {
    if (progress.profileId !== get().activeProfileId) return
    set({ dimseProgress: progress })
  },

  openViewerMeta(meta, keyOverride, labelOverride) {
    const key = keyOverride ?? meta.instanceId
    const label =
      labelOverride ??
      `${meta.seriesDescription || meta.modality}${meta.instanceNumber !== null ? ` #${meta.instanceNumber}` : ''}`
    const tabs = [...get().viewerTabs]
    const existingIndex = tabs.findIndex((t) => t.key === key)
    const tab: ViewerTab = { key, label, meta }
    if (existingIndex >= 0) tabs[existingIndex] = tab
    else tabs.push(tab)
    set({ viewerTabs: tabs, activeViewerKey: key })
  },

  selectViewerTab(key) {
    if (get().viewerTabs.some((t) => t.key === key)) set({ activeViewerKey: key })
  },

  closeViewerTab(key) {
    const tabs = get().viewerTabs.filter((t) => t.key !== key)
    let active = get().activeViewerKey
    if (active === key) active = tabs.length > 0 ? (tabs[tabs.length - 1]?.key ?? null) : null
    set({ viewerTabs: tabs, activeViewerKey: active })
  },

  clearRetrieveError() {
    set({ retrieveError: null })
  }
}))

async function openDicomwebInstance(
  get: () => PacsState,
  set: (partial: Partial<PacsState>) => void,
  instance: PacsInstance
): Promise<void> {
  const mia = getMia()
  const profileId = get().activeProfileId
  if (!mia || !profileId) return
  const key = instanceRefKey(instance.studyInstanceUid, instance.seriesInstanceUid, instance.sopInstanceUid)
  const mySeq = ++wadoSeq
  set({ retrievingKey: key, retrieveError: null })
  const res = await mia.pacs.retrieveDicomwebInstance(profileId, {
    studyInstanceUid: instance.studyInstanceUid,
    seriesInstanceUid: instance.seriesInstanceUid,
    sopInstanceUid: instance.sopInstanceUid
  })
  if (mySeq !== wadoSeq || get().activeProfileId !== profileId) return
  if (!res.ok) {
    // Failure keeps the previously displayed image and query results intact.
    set({ retrievingKey: null, retrieveError: res.error.message })
    return
  }
  const meta = res.data
  const label = `${meta.seriesDescription || meta.modality}${instance.instanceNumber !== null ? ` #${instance.instanceNumber}` : ''}`
  get().openViewerMeta(meta, key, label)
  set({ retrievingKey: null, retrieveError: null })
}

/** Record a PACS-retrieved series/study recent item is not required; helper for tests. */
export function resetPacsStoreForTests(): void {
  wadoSeq = 0
  querySeq = 0
  usePacsStore.setState({
    profiles: [],
    activeProfileId: null,
    profilesLoaded: false,
    profilesError: null,
    formOpen: false,
    formValues: emptyProfileForm(),
    formErrors: {},
    formError: null,
    savingProfile: false,
    deleteConfirmId: null,
    connectionStatuses: {},
    queryForm: emptyQueryForm(),
    queryErrors: {},
    lastQuery: null,
    studies: [],
    studiesLoading: false,
    studiesError: null,
    hasQueried: false,
    expandedStudies: {},
    studySeries: {},
    studySeriesLoading: {},
    studySeriesError: {},
    expandedSeries: {},
    seriesInstances: {},
    seriesInstancesLoading: {},
    seriesInstancesError: {},
    selectedStudyUid: null,
    selectedInstance: null,
    viewerTabs: [],
    activeViewerKey: null,
    retrievingKey: null,
    retrieveError: null,
    dimseRetrieving: false,
    dimseProgress: null,
    retrievedInstances: [],
    lastDimseSummary: null
  })
}

export { recordRecent }

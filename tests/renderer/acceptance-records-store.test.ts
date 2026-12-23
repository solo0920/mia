// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  OpenSpecAcceptanceRecordDetail,
  OpenSpecAcceptanceRecordSummary,
  OpenSpecAcceptanceRecordsOverview
} from '../../src/shared/types'
import { useAcceptanceRecordsStore } from '../../src/renderer/src/store/acceptance-records-store'
import {
  createMockMia,
  installMia,
  removeMia,
  sampleAcceptanceRecordDetail,
  sampleAcceptanceRecordSummary,
  sampleAcceptanceRecordsOverview
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

function summary(overrides: Partial<OpenSpecAcceptanceRecordSummary> = {}): OpenSpecAcceptanceRecordSummary {
  const change = overrides.change ?? 'add-alpha'
  return {
    change,
    workspacePath: `openspec/changes/${change}`,
    title: change,
    summary: '摘要',
    archivedPath: null,
    archivedAt: null,
    updatedAt: '2026-12-20T10:00:00.000Z',
    acceptedItems: 1,
    totalItems: 2,
    allItemsAccepted: false,
    acceptedCount: 0,
    totalDocuments: 0,
    allDocumentsAccepted: false,
    manualAcceptancePassed: false,
    completedTasks: 1,
    totalTasks: 3,
    recordCount: 2,
    ...overrides
  }
}

function detail(change: string, overrides: Partial<OpenSpecAcceptanceRecordDetail> = {}): OpenSpecAcceptanceRecordDetail {
  return {
    change,
    workspacePath: `openspec/changes/${change}`,
    title: change,
    summary: '摘要',
    archivedPath: null,
    archivedAt: null,
    updatedAt: '2026-12-20T10:00:00.000Z',
    acceptanceTask: { line: 4, checked: false, text: '6.1 [使用者驗收]' },
    items: [
      {
        label: '項目一',
        path: 'src/one.ts',
        accepted: true,
        acceptedAt: '2026-12-20T11:00:00.000Z',
        acceptanceNote: '註記一'
      },
      {
        label: '項目二',
        path: 'src/two.ts',
        accepted: false,
        acceptedAt: null
      }
    ],
    documents: [],
    acceptedItems: 1,
    totalItems: 2,
    allItemsAccepted: false,
    acceptedCount: 0,
    totalDocuments: 0,
    allDocumentsAccepted: false,
    manualAcceptancePassed: false,
    completedTasks: 1,
    totalTasks: 3,
    validateValid: true,
    validationMessage: '',
    archiveReady: false,
    archiveBlocked: true,
    archiveBlockers: [],
    history: [],
    ...overrides
  }
}

function overview(records: OpenSpecAcceptanceRecordSummary[]): OpenSpecAcceptanceRecordsOverview {
  return {
    workspaceRoot: '/tmp/mia',
    workspaceFound: true,
    records,
    generatedAt: '2026-12-20T00:00:00.000Z'
  }
}

beforeEach(() => {
  resetAllStores()
})

afterEach(() => {
  removeMia()
})

describe('acceptance records store', () => {
  it('loads records, selects the first change and item, and switches changes', async () => {
    const mia = createMockMia()
    const records = [
      summary({ change: 'add-alpha' }),
      summary({
        change: '2026-12-19-add-old',
        workspacePath: 'openspec/changes/archive/2026-12-19-add-old',
        archivedPath: 'openspec/changes/archive/2026-12-19-add-old',
        archivedAt: '2026-12-19T00:00:00.000Z'
      })
    ]
    const details: Record<string, OpenSpecAcceptanceRecordDetail> = {
      'add-alpha': detail('add-alpha'),
      '2026-12-19-add-old': detail('2026-12-19-add-old', {
        archivedPath: 'openspec/changes/archive/2026-12-19-add-old',
        archivedAt: '2026-12-19T00:00:00.000Z'
      })
    }
    mia.api.openspec.acceptanceRecords = vi.fn(async () => ({
      ok: true as const,
      data: overview(records)
    }))
    mia.api.openspec.readAcceptanceRecord = vi.fn(async (input: { change: string }) => ({
      ok: true as const,
      data: details[input.change]!
    }))
    installMia(mia.api)

    await useAcceptanceRecordsStore.getState().load(true)
    const state = useAcceptanceRecordsStore.getState()
    expect(state.loading).toBe(false)
    expect(state.error).toBeNull()
    expect(state.overview?.records).toHaveLength(2)
    expect(state.selectedChangePath).toBe('openspec/changes/add-alpha')
    expect(state.detail?.change).toBe('add-alpha')
    expect(state.selectedItemIndex).toBe(0)
    expect(mia.api.openspec.readAcceptanceRecord).toHaveBeenCalledWith({ change: 'add-alpha' })

    useAcceptanceRecordsStore.getState().selectRecordItem(1)
    expect(useAcceptanceRecordsStore.getState().selectedItemIndex).toBe(1)
    useAcceptanceRecordsStore.getState().selectRecordItem(99)
    expect(useAcceptanceRecordsStore.getState().selectedItemIndex).toBe(1)

    await useAcceptanceRecordsStore
      .getState()
      .selectChange('openspec/changes/archive/2026-12-19-add-old')
    const switched = useAcceptanceRecordsStore.getState()
    expect(switched.selectedChangePath).toBe('openspec/changes/archive/2026-12-19-add-old')
    expect(switched.detail?.change).toBe('2026-12-19-add-old')
    expect(switched.detail?.archivedPath).toBe('openspec/changes/archive/2026-12-19-add-old')
    expect(switched.selectedItemIndex).toBe(0)
    expect(mia.api.openspec.readAcceptanceRecord).toHaveBeenLastCalledWith({
      change: '2026-12-19-add-old'
    })
  })

  it('reloads the list and selected detail on external change while preserving selection', async () => {
    const mia = createMockMia()
    let currentOverview = overview([summary({ change: 'add-alpha' }), summary({ change: 'add-beta' })])
    let currentDetail = detail('add-beta', { summary: '舊摘要' })
    mia.api.openspec.acceptanceRecords = vi.fn(async () => ({
      ok: true as const,
      data: currentOverview
    }))
    mia.api.openspec.readAcceptanceRecord = vi.fn(async () => ({
      ok: true as const,
      data: currentDetail
    }))
    installMia(mia.api)

    await useAcceptanceRecordsStore.getState().load(true)
    await useAcceptanceRecordsStore.getState().selectChange('openspec/changes/add-beta')
    useAcceptanceRecordsStore.getState().selectRecordItem(1)

    currentDetail = detail('add-beta', { summary: '更新後摘要' })
    currentOverview = overview([
      summary({ change: 'add-beta', updatedAt: '2026-12-20T12:00:00.000Z' }),
      summary({ change: 'add-alpha' })
    ])
    vi.mocked(mia.api.openspec.acceptanceRecords).mockClear()
    vi.mocked(mia.api.openspec.readAcceptanceRecord).mockClear()
    await useAcceptanceRecordsStore.getState().refreshFromExternalChange()

    const refreshed = useAcceptanceRecordsStore.getState()
    expect(mia.api.openspec.acceptanceRecords).toHaveBeenCalledTimes(1)
    expect(mia.api.openspec.readAcceptanceRecord).toHaveBeenCalledTimes(1)
    expect(refreshed.selectedChangePath).toBe('openspec/changes/add-beta')
    expect(refreshed.detail?.summary).toBe('更新後摘要')
    expect(refreshed.selectedItemIndex).toBe(1)
    expect(refreshed.externalUpdatedAt).toEqual(expect.any(String))
  })

  it('provides default API mocks and typed acceptance record fixtures', async () => {
    const mia = createMockMia()
    installMia(mia.api)
    const defaults = await mia.api.openspec.acceptanceRecords()
    expect(defaults).toEqual({
      ok: true,
      data: {
        workspaceRoot: '/tmp/mia',
        workspaceFound: true,
        records: [],
        generatedAt: expect.any(String)
      }
    })
    const missing = await mia.api.openspec.readAcceptanceRecord({ change: 'add-demo' })
    expect(missing).toMatchObject({
      ok: false,
      error: { code: 'ACCEPTANCE_RECORD_NOT_FOUND' }
    })
    const summary = sampleAcceptanceRecordSummary()
    const detail = sampleAcceptanceRecordDetail()
    const list = sampleAcceptanceRecordsOverview([summary])
    expect(list.records[0]?.change).toBe('add-demo')
    expect(detail.items[0]?.content?.kind).toBe('source')
    expect(summary.recordCount).toBe(2)
  })

  it('handles empty backups and bridge errors without throwing', async () => {
    const mia = createMockMia()
    mia.api.openspec.acceptanceRecords = vi.fn(async () => ({
      ok: true as const,
      data: overview([])
    }))
    installMia(mia.api)
    await useAcceptanceRecordsStore.getState().load(true)
    expect(useAcceptanceRecordsStore.getState()).toMatchObject({
      loading: false,
      error: null,
      selectedChangePath: null,
      detail: null,
      selectedItemIndex: null
    })
    expect(mia.api.openspec.readAcceptanceRecord).not.toHaveBeenCalled()

    mia.api.openspec.acceptanceRecords = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'OPENSPEC_ERROR', message: '讀取失敗' }
    }))
    await useAcceptanceRecordsStore.getState().load(true)
    expect(useAcceptanceRecordsStore.getState()).toMatchObject({
      loading: false,
      error: '讀取失敗',
      overview: null
    })
  })
})

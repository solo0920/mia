// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import type {
  OpenSpecAcceptanceRecordDetail,
  OpenSpecAcceptanceRecordSummary,
  OpenSpecAcceptanceRecordsOverview
} from '../../src/shared/types'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  removeMia,
  setWindowWidth,
  uninstallCanvasMock
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

const activeSummary: OpenSpecAcceptanceRecordSummary = {
  change: 'add-demo',
  workspacePath: 'openspec/changes/add-demo',
  title: 'add-demo',
  summary: '示範驗收記錄備份。',
  archivedPath: null,
  archivedAt: null,
  updatedAt: '2026-12-20T12:00:00.000Z',
  acceptedItems: 2,
  totalItems: 3,
  allItemsAccepted: false,
  acceptedCount: 1,
  totalDocuments: 2,
  allDocumentsAccepted: false,
  manualAcceptancePassed: false,
  completedTasks: 2,
  totalTasks: 4,
  recordCount: 3
}

const archivedSummary: OpenSpecAcceptanceRecordSummary = {
  change: 'add-old',
  workspacePath: 'openspec/changes/add-old',
  title: 'add-old',
  summary: '已歸檔的驗收備份。',
  archivedPath: 'openspec/changes/archive/2026-12-19-add-old',
  archivedAt: '2026-12-19T09:00:00.000Z',
  updatedAt: '2026-12-19T09:00:00.000Z',
  acceptedItems: 1,
  totalItems: 1,
  allItemsAccepted: true,
  acceptedCount: 0,
  totalDocuments: 0,
  allDocumentsAccepted: false,
  manualAcceptancePassed: true,
  completedTasks: 4,
  totalTasks: 4,
  recordCount: 1
}

const activeDetail: OpenSpecAcceptanceRecordDetail = {
  change: 'add-demo',
  workspacePath: 'openspec/changes/add-demo',
  title: 'add-demo',
  summary: '示範驗收記錄備份。',
  archivedPath: null,
  archivedAt: null,
  updatedAt: '2026-12-20T12:00:00.000Z',
  acceptanceTask: { line: 4, checked: false, text: '6.1 [使用者驗收] 人工驗收' },
  items: [
    {
      label: '程式碼項目',
      path: 'src/demo.ts',
      symbol: 'demoItem',
      note: '檢查程式碼內容',
      accepted: true,
      acceptedAt: '2026-12-20T11:00:00.000Z',
      acceptanceNote: '最新註記',
      acceptanceNoteUpdatedAt: '2026-12-20T11:30:00.000Z',
      content: {
        path: 'src/demo.ts',
        name: 'demo.ts',
        kind: 'source',
        content: "import { useState } from 'react'\n// demo comment\nexport function demoItem() {\n  return true\n}",
        sizeBytes: 96,
        lineCount: 5
      }
    },
    {
      label: 'Markdown 項目',
      path: 'docs/guide.md',
      accepted: true,
      acceptedAt: '2026-12-20T11:05:00.000Z',
      content: {
        path: 'docs/guide.md',
        name: 'guide.md',
        kind: 'markdown',
        content: '# 驗收指南\n\n- 檢查 **唯讀** 備份內容\n',
        sizeBytes: 42,
        lineCount: 3
      }
    },
    {
      label: '尚未驗收項目',
      path: 'src/pending.ts',
      accepted: false,
      acceptedAt: null
    }
  ],
  documents: [
    {
      path: 'openspec/changes/add-demo/proposal.md',
      name: 'proposal.md',
      kind: 'proposal',
      title: 'Proposal',
      hash: 'h-proposal',
      accepted: true,
      acceptedAt: '2026-12-20T10:00:00.000Z'
    },
    {
      path: 'openspec/changes/add-demo/design.md',
      name: 'design.md',
      kind: 'design',
      title: 'Design',
      hash: 'h-design',
      accepted: false,
      acceptedAt: null
    }
  ],
  acceptedItems: 2,
  totalItems: 3,
  allItemsAccepted: false,
  acceptedCount: 1,
  totalDocuments: 2,
  allDocumentsAccepted: false,
  manualAcceptancePassed: false,
  completedTasks: 2,
  totalTasks: 4,
  validateValid: true,
  validationMessage: '',
  archiveReady: false,
  archiveBlocked: true,
  archiveBlockers: ['尚有 1/3 項驗收項目未通過'],
  history: [
    {
      kind: 'item',
      change: 'add-demo',
      path: 'src/demo.ts',
      label: '程式碼項目',
      accepted: true,
      at: '2026-12-20T12:00:00.000Z',
      index: 0,
      taskKey: '6.1',
      note: '最新註記'
    },
    {
      kind: 'item',
      change: 'add-demo',
      path: 'src/demo.ts',
      label: '程式碼項目',
      accepted: false,
      at: '2026-12-20T11:30:00.000Z',
      index: 0,
      taskKey: '6.1',
      note: '較舊註記'
    },
    {
      kind: 'item',
      change: 'add-demo',
      path: 'docs/guide.md',
      label: 'Markdown 項目',
      accepted: true,
      at: '2026-12-20T11:05:00.000Z',
      index: 1,
      taskKey: '6.1',
      note: '另一個項目的註記'
    }
  ]
}

const archivedDetail: OpenSpecAcceptanceRecordDetail = {
  change: 'add-old',
  workspacePath: 'openspec/changes/add-old',
  title: 'add-old',
  summary: '已歸檔的驗收備份。',
  archivedPath: 'openspec/changes/archive/2026-12-19-add-old',
  archivedAt: '2026-12-19T09:00:00.000Z',
  updatedAt: '2026-12-19T09:00:00.000Z',
  acceptanceTask: { line: 4, checked: true, text: '6.1 [使用者驗收] 舊驗收' },
  items: [
    {
      label: '舊項目',
      path: 'src/old.ts',
      accepted: true,
      acceptedAt: '2026-12-19T08:00:00.000Z',
      acceptanceNote: '歸檔前註記',
      content: {
        path: 'src/old.ts',
        name: 'old.ts',
        kind: 'source',
        content: 'export const old = true',
        sizeBytes: 22,
        lineCount: 1
      }
    }
  ],
  documents: [],
  acceptedItems: 1,
  totalItems: 1,
  allItemsAccepted: true,
  acceptedCount: 0,
  totalDocuments: 0,
  allDocumentsAccepted: false,
  manualAcceptancePassed: true,
  completedTasks: 4,
  totalTasks: 4,
  validateValid: true,
  validationMessage: '已歸檔',
  archiveReady: true,
  archiveBlocked: false,
  archiveBlockers: [],
  history: [
    {
      kind: 'item',
      change: 'add-old',
      path: 'src/old.ts',
      label: '舊項目',
      accepted: true,
      at: '2026-12-19T08:00:00.000Z',
      index: 0,
      taskKey: '6.1',
      note: '歸檔前註記'
    }
  ]
}

function overview(records: OpenSpecAcceptanceRecordSummary[]): OpenSpecAcceptanceRecordsOverview {
  return {
    workspaceRoot: '/tmp/mia',
    workspaceFound: true,
    records,
    generatedAt: '2026-12-20T12:10:00.000Z'
  }
}

async function renderRecords(records: OpenSpecAcceptanceRecordSummary[]) {
  const mia = createMockMia()
  const changeCallbacks = new Set<(event: { changedAt: string }) => void>()
  const details: Record<string, OpenSpecAcceptanceRecordDetail> = {
    'add-demo': activeDetail,
    'add-old': archivedDetail
  }
  mia.api.openspec.acceptanceRecords = vi.fn(async () => ({
    ok: true as const,
    data: overview(records)
  }))
  mia.api.openspec.readAcceptanceRecord = vi.fn(async (input: { change: string }) => {
    const detail = details[input.change]
    if (!detail) {
      return { ok: false as const, error: { code: 'ACCEPTANCE_RECORD_NOT_FOUND', message: '找不到驗收記錄' } }
    }
    return { ok: true as const, data: detail }
  })
  mia.api.openspec.onChanged = vi.fn((callback: (event: { changedAt: string }) => void) => {
    changeCallbacks.add(callback)
    return () => {
      changeCallbacks.delete(callback)
    }
  })
  installMia(mia.api)
  render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  const nav = screen.getByRole('navigation', { name: '模組導覽' })
  fireEvent.click(within(nav).getByRole('button', { name: '驗收記錄' }))
  await waitFor(() => expect(screen.getByLabelText('驗收記錄模組')).toBeInTheDocument())
  return {
    mia,
    emitChanged: () => {
      for (const callback of [...changeCallbacks]) {
        callback({ changedAt: '2026-12-20T12:20:00.000Z' })
      }
    }
  }
}

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  installCanvasMock()
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
})

describe('acceptance records (驗收記錄) module', () => {
  it('shows archived markers, readonly item content, status, history, note and prior notes', async () => {
    const { mia } = await renderRecords([activeSummary, archivedSummary])
    expect(mia.api.openspec.acceptanceRecords).toHaveBeenCalled()
    expect(mia.api.openspec.readAcceptanceRecord).toHaveBeenCalledWith({ change: 'add-demo' })

    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const module = screen.getByLabelText('驗收記錄模組')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })

    expect(within(aside).getByRole('heading', { name: '驗收記錄' })).toBeInTheDocument()
    const changeList = within(aside).getByRole('region', { name: '驗收記錄 change 清單' })
    expect(within(changeList).getByRole('button', { name: /add-demo/ })).toHaveAttribute(
      'aria-current',
      'page'
    )
    const archivedButton = within(changeList).getByRole('button', { name: /add-old（已歸檔）/ })
    expect(archivedButton).toHaveTextContent('已歸檔')

    const itemSection = within(aside).getByRole('region', { name: '驗收記錄項目' })
    expect(itemSection).toHaveTextContent('驗收項目（3）')
    expect(
      within(itemSection).getByRole('button', { name: /已驗收通過：驗收項目 1：程式碼項目/ })
    ).toHaveAttribute('aria-current', 'page')
    expect(
      within(itemSection).getByRole('button', { name: /尚未驗收：驗收項目 3：尚未驗收項目/ })
    ).toBeInTheDocument()

    expect(within(module).getByRole('heading', { level: 2, name: 'add-demo' })).toBeInTheDocument()
    expect(within(module).getByText(/唯讀：驗收記錄僅供查閱/)).toBeInTheDocument()
    const itemRegion = within(module).getByRole('region', { name: '驗收記錄項目內容' })
    expect(itemRegion).toHaveTextContent('已驗收通過')
    expect(itemRegion).toHaveTextContent('驗收項目 1/3')
    expect(itemRegion).toHaveTextContent('檢查程式碼內容')
    const code = within(itemRegion).getByLabelText('demo.ts 內容')
    expect(code).toHaveTextContent('export function demoItem()')
    expect(code.querySelector('[data-token-type="keyword"]')).not.toBeNull()
    expect(code.querySelector('[data-token-type="comment"]')?.textContent).toContain('demo comment')
    expect(code.querySelector('[data-token-type="string"]')?.textContent).toContain('react')
    const functionLine = code.querySelector('[data-line-number="3"]') as HTMLElement
    fireEvent.mouseEnter(functionLine, { clientX: 360 })
    const codeTooltip = await screen.findByRole('tooltip')
    expect(codeTooltip).toHaveTextContent('函式 demoItem')
    expect(codeTooltip).toHaveTextContent('功能說明')
    expect(codeTooltip).toHaveTextContent('用途')
    fireEvent.mouseLeave(functionLine)
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
    expect(within(module).getByRole('region', { name: '文件驗收狀態' })).toHaveTextContent(
      'Proposal'
    )
    const history = within(module).getByRole('region', { name: '驗收事件歷史' })
    expect(history).toHaveTextContent('最新註記')
    expect(history).toHaveTextContent('較舊註記')
    expect(history).toHaveTextContent('另一個項目的註記')

    const itemInfo = within(sidePane).getByRole('region', { name: '驗收記錄項目資訊' })
    expect(itemInfo).toHaveTextContent('1. 程式碼項目')
    expect(itemInfo).toHaveTextContent('src/demo.ts')
    expect(itemInfo).toHaveTextContent('demoItem')
    expect(itemInfo).toHaveTextContent('已驗收通過')
    expect(itemInfo).toHaveTextContent('人工驗收')
    const currentNote = within(sidePane).getByRole('region', { name: '目前註記' })
    expect(currentNote).toHaveTextContent('最新註記')
    expect(currentNote).toHaveTextContent(/註記更新/)
    expect(currentNote.querySelector('textarea, input, button')).toBeNull()
    const priorNotes = within(sidePane).getByRole('region', { name: '先前註記' })
    expect(priorNotes).toHaveTextContent('最新註記')
    expect(priorNotes).toHaveTextContent('較舊註記')
    expect(priorNotes).not.toHaveTextContent('另一個項目的註記')
    expect(within(priorNotes).getAllByRole('listitem')).toHaveLength(2)
    expect(within(priorNotes).getAllByRole('listitem')[0]).toHaveTextContent('最新註記')
    expect(within(priorNotes).getAllByRole('listitem')[1]).toHaveTextContent('較舊註記')

    // Read-only module: no edit, acceptance or archive actions.
    expect(within(module).queryByRole('button', { name: /驗收通過/ })).not.toBeInTheDocument()
    expect(within(module).queryByRole('button', { name: '一鍵歸檔' })).not.toBeInTheDocument()
    expect(within(module).queryByRole('button', { name: '儲存註記' })).not.toBeInTheDocument()
    expect(within(module).queryByRole('textbox')).not.toBeInTheDocument()
    expect(within(sidePane).queryByRole('button')).not.toBeInTheDocument()
    expect(within(sidePane).queryByRole('textbox')).not.toBeInTheDocument()

    // Switch to the archived change and verify its snapshot remains readable.
    fireEvent.click(archivedButton)
    await waitFor(() =>
      expect(within(module).getByRole('heading', { level: 2, name: 'add-old' })).toBeInTheDocument()
    )
    expect(mia.api.openspec.readAcceptanceRecord).toHaveBeenLastCalledWith({ change: 'add-old' })
    expect(within(module).getByText('已歸檔')).toBeInTheDocument()
    expect(within(module).getByText(/歸檔路徑/)).toHaveTextContent(
      'openspec/changes/archive/2026-12-19-add-old'
    )
    expect(within(module).getByRole('region', { name: '驗收記錄項目內容' })).toHaveTextContent(
      'export const old = true'
    )
    expect(within(sidePane).getByRole('region', { name: '目前註記' })).toHaveTextContent(
      '歸檔前註記'
    )
  })

  it('renders markdown backup content and refreshing on external changes', async () => {
    const { mia, emitChanged } = await renderRecords([activeSummary, archivedSummary])
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const module = screen.getByLabelText('驗收記錄模組')
    const itemSection = within(aside).getByRole('region', { name: '驗收記錄項目' })
    fireEvent.click(within(itemSection).getByRole('button', { name: /驗收項目 2：Markdown 項目/ }))
    const itemRegion = within(module).getByRole('region', { name: '驗收記錄項目內容' })
    expect(await within(itemRegion).findByRole('heading', { name: '驗收指南' })).toBeInTheDocument()
    expect(itemRegion).toHaveTextContent('檢查')
    expect(itemRegion.querySelector('strong')).toHaveTextContent('唯讀')

    const callsBefore = vi.mocked(mia.api.openspec.acceptanceRecords).mock.calls.length
    emitChanged()
    await waitFor(() =>
      expect(vi.mocked(mia.api.openspec.acceptanceRecords).mock.calls.length).toBeGreaterThan(
        callsBefore
      )
    )
    expect(await within(module).findByText(/已自動重新載入更新/)).toBeInTheDocument()
  })

  it('shows empty states when there are no backups and no error', async () => {
    const { mia } = await renderRecords([])
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const module = screen.getByLabelText('驗收記錄模組')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(mia.api.openspec.readAcceptanceRecord).not.toHaveBeenCalled()
    expect(within(module).getByRole('heading', { name: '尚無驗收記錄' })).toBeInTheDocument()
    expect(within(aside).getByText('尚無驗收記錄。')).toBeInTheDocument()
    expect(within(sidePane).getByText('尚無驗收記錄。')).toBeInTheDocument()
    expect(within(module).queryByRole('alert')).not.toBeInTheDocument()
    expect(within(module).queryByRole('button')).not.toBeInTheDocument()
    expect(within(module).queryByRole('textbox')).not.toBeInTheDocument()
  })
})

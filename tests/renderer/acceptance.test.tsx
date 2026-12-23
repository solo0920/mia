// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import type {
  OpenSpecAcceptanceChange,
  OpenSpecAcceptanceDocument,
  OpenSpecAcceptanceLocation,
  OpenSpecAcceptanceOverview,
  OpenSpecAcceptanceRecord,
  OpenSpecChangeSummary,
  OpenSpecDocument,
  OpenSpecDocumentKind,
  OpenSpecOverview,
  OpenSpecSetAcceptanceItemInput,
  OpenSpecSetAcceptanceItemNoteInput,
  OpenSpecSetDocumentAcceptanceInput,
  OpenSpecTask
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

interface DocFixture {
  path: string
  name: string
  kind: OpenSpecDocumentKind
  title: string
  hash: string
  content: string
  tasks?: OpenSpecTask[]
}

interface ChangeFixture {
  name: string
  workspacePath: string
  summary: string
  docs: DocFixture[]
}

const itemAcceptanceLocations: OpenSpecAcceptanceLocation[] = [
  {
    label: 'Montage 按鈕與 2D 摘要',
    path: 'src/renderer/src/modules/EegAnalysisWorkbench.tsx',
    symbol: 'Montage 電極座標',
    note: '點擊按鈕檢視電極座標與缺少座標通道。'
  },
  {
    label: 'Montage 後端解析',
    path: 'backend/interpretability/geometry.py',
    symbol: 'resolve_montage_positions_partial',
    note: '回傳可用座標與 missing channels。'
  }
]

const demoDocs: DocFixture[] = [
  {
    path: 'openspec/changes/add-demo/proposal.md',
    name: 'proposal.md',
    kind: 'proposal',
    title: 'Proposal',
    hash: 'h-demo-proposal',
    content: '# Proposal 內容\n\n人工驗收提案內容。\n'
  },
  {
    path: 'openspec/changes/add-demo/design.md',
    name: 'design.md',
    kind: 'design',
    title: 'Design',
    hash: 'h-demo-design',
    content: '# Design 內容\n\n人工驗收設計內容。\n'
  },
  {
    path: 'openspec/changes/add-demo/tasks.md',
    name: 'tasks.md',
    kind: 'tasks',
    title: 'Tasks',
    hash: 'h-demo-tasks',
    content: '# Tasks 內容\n\n- [x] 1.1 實作完成\n- [ ] 6.1 [使用者驗收] 人工驗收\n',
    tasks: [
      { line: 3, checked: true, text: '1.1 實作完成', acceptance: false },
      {
        line: 4,
        checked: false,
        text: '6.1 [使用者驗收] 人工驗收',
        acceptance: true
      }
    ]
  },
  {
    path: 'openspec/changes/add-demo/specs/demo/spec.md',
    name: 'spec.md',
    kind: 'spec',
    title: 'Spec · demo',
    hash: 'h-demo-spec',
    content: '## ADDED Requirements\n\n### Requirement: 規格驗收\n'
  }
]

const otherDocs: DocFixture[] = [
  {
    path: 'openspec/changes/add-other/proposal.md',
    name: 'proposal.md',
    kind: 'proposal',
    title: 'Proposal',
    hash: 'h-other-proposal',
    content: '# Other Proposal\n\n另一個 change 的提案。\n'
  }
]

const itemsDocs: DocFixture[] = [
  {
    path: 'openspec/changes/add-items/proposal.md',
    name: 'proposal.md',
    kind: 'proposal',
    title: 'Proposal',
    hash: 'h-items-proposal',
    content: '# Items Proposal\n\n逐項驗收變更。\n'
  },
  {
    path: 'openspec/changes/add-items/tasks.md',
    name: 'tasks.md',
    kind: 'tasks',
    title: 'Tasks',
    hash: 'h-items-tasks',
    content:
      '# Items Tasks\n\n- [x] 1.1 實作完成\n- [ ] 6.1 [使用者驗收] 逐項驗收\n',
    tasks: [
      { line: 3, checked: true, text: '1.1 實作完成', acceptance: false },
      {
        line: 4,
        checked: false,
        text: '6.1 [使用者驗收] 逐項驗收',
        acceptance: true,
        locations: itemAcceptanceLocations
      }
    ]
  }
]

const changeFixtures: ChangeFixture[] = [
  {
    name: 'add-demo',
    workspacePath: 'openspec/changes/add-demo',
    summary: '示範人工驗收流程。',
    docs: demoDocs
  },
  {
    name: 'add-other',
    workspacePath: 'openspec/changes/add-other',
    summary: '第二個待驗收 change。',
    docs: otherDocs
  },
  {
    name: 'add-items',
    workspacePath: 'openspec/changes/add-items',
    summary: '逐項驗收示範。',
    docs: itemsDocs
  }
]

const docsByPath = new Map<string, DocFixture>(
  [...demoDocs, ...otherDocs, ...itemsDocs].map((doc) => [doc.path, doc])
)

function makeOpenSpecOverview(complete: boolean): OpenSpecOverview {
  const docs = demoDocs.map((doc) => ({
    path: doc.path,
    name: doc.name,
    kind: doc.kind,
    title: doc.title
  }))
  const demo: OpenSpecChangeSummary = {
    name: 'add-demo',
    archived: false,
    archiveDate: null,
    workspacePath: 'openspec/changes/add-demo',
    title: 'add-demo',
    summary: '示範人工驗收流程。',
    documents: docs,
    specDeltas: [],
    completedTasks: complete ? 3 : 2,
    totalTasks: 3,
    remainingTasks: complete ? [] : ['6.1 [使用者驗收] 人工驗收'],
    status: complete ? 'complete' : 'in-progress',
    validateValid: true,
    validationMessage: '',
    archiveBlocked: !complete,
    archiveBlockers: complete ? [] : ['tasks 尚未完成：2/3']
  }
  const items: OpenSpecChangeSummary = {
    name: 'add-items',
    archived: false,
    archiveDate: null,
    workspacePath: 'openspec/changes/add-items',
    title: 'add-items',
    summary: '逐項驗收示範。',
    documents: itemsDocs.map((doc) => ({
      path: doc.path,
      name: doc.name,
      kind: doc.kind,
      title: doc.title
    })),
    specDeltas: [],
    completedTasks: 2,
    totalTasks: 2,
    remainingTasks: [],
    status: 'complete',
    validateValid: true,
    validationMessage: '',
    archiveBlocked: false,
    archiveBlockers: []
  }
  return {
    workspaceRoot: '/tmp/mia',
    workspaceFound: true,
    changes: [demo, items],
    archived: [],
    specs: [],
    generatedAt: '2026-12-20T00:00:00.000Z',
    cliAvailable: true,
    cliMessage: null
  }
}

async function renderAcceptance() {
  const mia = createMockMia()
  const acceptedPaths = new Set<string>()
  const acceptedItemsByChange = new Map<string, Set<number>>()
  const notesByChange = new Map<string, Map<number, string>>()
  const historyByChange = new Map<string, OpenSpecAcceptanceRecord[]>()
  const archivedChanges = new Set<string>()
  const changeCallbacks = new Set<(event: { changedAt: string }) => void>()
  let openSpecOverview = makeOpenSpecOverview(false)

  const buildAcceptanceChange = (fixture: ChangeFixture): OpenSpecAcceptanceChange => {
    const documents: OpenSpecAcceptanceDocument[] = fixture.docs.map((doc) => {
      const accepted = acceptedPaths.has(doc.path)
      return {
        path: doc.path,
        name: doc.name,
        kind: doc.kind,
        title: doc.title,
        hash: doc.hash,
        accepted,
        acceptedAt: accepted ? '2026-12-20T10:00:00.000Z' : null
      }
    })
    const acceptedCount = documents.filter((doc) => doc.accepted).length
    const allDocumentsAccepted = acceptedCount === documents.length
    const acceptanceTaskFixture = fixture.docs
      .flatMap((doc) => doc.tasks ?? [])
      .find((task) => task.acceptance)
    const rawLocations = acceptanceTaskFixture?.locations ?? []
    const acceptedItemsSet = acceptedItemsByChange.get(fixture.name) ?? new Set<number>()
    const notes = notesByChange.get(fixture.name)
    const locations = rawLocations.map((location, index) => ({
      ...location,
      accepted: acceptedItemsSet.has(index),
      acceptedAt: acceptedItemsSet.has(index) ? '2026-12-20T11:00:00.000Z' : null,
      ...(notes?.has(index)
        ? {
            acceptanceNote: notes.get(index),
            acceptanceNoteUpdatedAt: '2026-12-20T11:05:00.000Z'
          }
        : {})
    }))
    const totalItems = locations.length
    const acceptedItems = locations.filter((item) => item.accepted).length
    const allItemsAccepted = totalItems > 0 && acceptedItems === totalItems
    const acceptanceSetupError =
      totalItems === 0
        ? '缺少或無效的 acceptance-locations.json，需為 [使用者驗收] 任務設定至少 1 個驗收項目'
        : null
    const taskChecked = totalItems > 0 && allItemsAccepted
    const manualAcceptancePassed = acceptanceSetupError === null && allItemsAccepted && taskChecked
    const archiveReady = manualAcceptancePassed
    const totalTasks = fixture.name === 'add-items' ? 2 : 3
    const archiveBlockers = archiveReady
      ? []
      : acceptanceSetupError
        ? [`人工驗收項目尚未設定：${acceptanceSetupError}`]
        : allItemsAccepted
          ? ['人工驗收任務尚未勾選']
          : [`尚有 ${totalItems - acceptedItems}/${totalItems} 項驗收項目未通過`]
    return {
      name: fixture.name,
      workspacePath: fixture.workspacePath,
      title: fixture.name,
      summary: fixture.summary,
      documents,
      acceptedCount,
      totalDocuments: documents.length,
      allDocumentsAccepted,
      acceptedItems,
      totalItems,
      allItemsAccepted,
      acceptanceSetupError,
      acceptanceTask: {
        line: 4,
        checked: taskChecked,
        text: acceptanceTaskFixture?.text ?? '6.1 [使用者驗收] 人工驗收',
        ...(locations.length > 0 ? { locations } : {})
      },
      history: [...(historyByChange.get(fixture.name) ?? [])].reverse(),
      manualAcceptancePassed,
      completedTasks: taskChecked ? totalTasks : totalTasks - 1,
      totalTasks,
      validateValid: true,
      validationMessage: '',
      archiveReady,
      archiveBlocked: !archiveReady,
      archiveBlockers
    }
  }

  const buildAcceptanceOverview = (): OpenSpecAcceptanceOverview => ({
    workspaceRoot: '/tmp/mia',
    workspaceFound: true,
    changes: changeFixtures
      .filter((fixture) => !archivedChanges.has(fixture.name))
      .map(buildAcceptanceChange),
    generatedAt: '2026-12-20T00:00:00.000Z',
    cliAvailable: true,
    cliMessage: null
  })

  mia.api.openspec.overview = vi.fn(async () => ({ ok: true as const, data: openSpecOverview }))
  mia.api.openspec.acceptanceOverview = vi.fn(async () => ({
    ok: true as const,
    data: buildAcceptanceOverview()
  }))
  mia.api.openspec.readDocument = vi.fn(async (filePath: string) => {
    const doc = docsByPath.get(filePath)
    if (!doc) {
      return { ok: false as const, error: { code: 'DOC_NOT_FOUND', message: '找不到文件' } }
    }
    return {
      ok: true as const,
      data: {
        path: doc.path,
        name: doc.name,
        kind: doc.kind,
        title: doc.title,
        content: doc.content,
        hash: doc.hash,
        tasks: doc.tasks ?? []
      }
    }
  })
  mia.api.openspec.readAcceptanceItem = vi.fn(async (input: { change: string; path: string }) => {
    if (input.path === 'src/renderer/src/modules/EegAnalysisWorkbench.tsx') {
      return {
        ok: true as const,
        data: {
          path: input.path,
          name: 'EegAnalysisWorkbench.tsx',
          kind: 'source' as const,
          content:
            "import { useState } from 'react'\n// montage preview\nexport function EegAnalysisWorkbench() {\n  return <div>Montage</div>\n}",
          sizeBytes: 120,
          lineCount: 5
        }
      }
    }
    if (input.path === 'backend/interpretability/geometry.py') {
      return {
        ok: true as const,
        data: {
          path: input.path,
          name: 'geometry.py',
          kind: 'source' as const,
          content: 'def resolve_montage_positions_partial():\n    return []',
          sizeBytes: 55,
          lineCount: 2
        }
      }
    }
    return {
      ok: false as const,
      error: { code: 'ACCEPTANCE_ITEM_NOT_FOUND', message: '找不到驗收項目檔案' }
    }
  })
  mia.api.openspec.setAcceptanceItem = vi.fn(
    async (input: OpenSpecSetAcceptanceItemInput) => {
      const set = acceptedItemsByChange.get(input.change) ?? new Set<number>()
      if (input.accepted) set.add(input.index)
      else set.delete(input.index)
      acceptedItemsByChange.set(input.change, set)
      const fixture = changeFixtures.find((item) => item.name === input.change)
      const location = fixture?.docs
        .flatMap((doc) => doc.tasks ?? [])
        .find((task) => task.acceptance)
        ?.locations?.[input.index]
      const note = notesByChange.get(input.change)?.get(input.index)
      const history = historyByChange.get(input.change) ?? []
      history.push({
        kind: 'item',
        change: input.change,
        path: input.path,
        label: location?.label ?? input.path,
        accepted: input.accepted,
        at: '2026-12-20T11:00:00.000Z',
        index: input.index,
        ...(note ? { note } : {})
      })
      historyByChange.set(input.change, history)
      const overview = buildAcceptanceOverview()
      const change = overview.changes.find((item) => item.name === input.change)
      return {
        ok: true as const,
        data: {
          overview,
          change: input.change,
          index: input.index,
          path: input.path,
          accepted: input.accepted,
          acceptedItems: change?.acceptedItems ?? 0,
          totalItems: change?.totalItems ?? 0,
          allItemsAccepted: change?.allItemsAccepted ?? false,
          manualAcceptancePassed: change?.manualAcceptancePassed ?? false,
          archiveReady: change?.archiveReady ?? false
        }
      }
    }
  )
  mia.api.openspec.acceptAllAcceptanceItems = vi.fn(async (input: { change: string }) => {
    const fixture = changeFixtures.find((item) => item.name === input.change)
    const locations =
      fixture?.docs
        .flatMap((doc) => doc.tasks ?? [])
        .find((task) => task.acceptance)?.locations ?? []
    const set = acceptedItemsByChange.get(input.change) ?? new Set<number>()
    const acceptedIndices: number[] = []
    const history = historyByChange.get(input.change) ?? []
    locations.forEach((location, index) => {
      if (set.has(index)) return
      set.add(index)
      acceptedIndices.push(index)
      const note = notesByChange.get(input.change)?.get(index)
      history.push({
        kind: 'item',
        change: input.change,
        path: location.path,
        label: location.label,
        accepted: true,
        at: '2026-12-20T11:00:00.000Z',
        index,
        ...(note ? { note } : {})
      })
    })
    acceptedItemsByChange.set(input.change, set)
    historyByChange.set(input.change, history)
    const overview = buildAcceptanceOverview()
    const change = overview.changes.find((item) => item.name === input.change)
    return {
      ok: true as const,
      data: {
        overview,
        change: input.change,
        acceptedIndices,
        acceptedItems: change?.acceptedItems ?? 0,
        totalItems: change?.totalItems ?? 0,
        allItemsAccepted: change?.allItemsAccepted ?? false,
        manualAcceptancePassed: change?.manualAcceptancePassed ?? false,
        archiveReady: change?.archiveReady ?? false
      }
    }
  })
  mia.api.openspec.setAcceptanceItemNote = vi.fn(
    async (input: OpenSpecSetAcceptanceItemNoteInput) => {
      const notes = notesByChange.get(input.change) ?? new Map<number, string>()
      const trimmed = input.note.trim()
      if (trimmed === '') notes.delete(input.index)
      else notes.set(input.index, trimmed)
      notesByChange.set(input.change, notes)
      const overview = buildAcceptanceOverview()
      return {
        ok: true as const,
        data: {
          overview,
          change: input.change,
          index: input.index,
          path: input.path,
          note: trimmed
        }
      }
    }
  )
  mia.api.openspec.setDocumentAcceptance = vi.fn(
    async (input: OpenSpecSetDocumentAcceptanceInput) => {
      if (input.accepted) acceptedPaths.add(input.path)
      else acceptedPaths.delete(input.path)
      const fixture = changeFixtures.find((item) => item.name === input.change)
      const doc = fixture?.docs.find((item) => item.path === input.path)
      const history = historyByChange.get(input.change) ?? []
      history.push({
        kind: 'document',
        change: input.change,
        path: input.path,
        label: doc?.title ?? doc?.name ?? input.path,
        accepted: input.accepted,
        at: '2026-12-20T11:00:00.000Z'
      })
      historyByChange.set(input.change, history)
      const overview = buildAcceptanceOverview()
      const change = overview.changes.find((item) => item.name === input.change)
      return {
        ok: true as const,
        data: {
          overview,
          change: input.change,
          path: input.path,
          accepted: input.accepted,
          manualAcceptancePassed: change?.manualAcceptancePassed ?? false,
          archiveReady: change?.archiveReady ?? false
        }
      }
    }
  )
  mia.api.openspec.archive = vi.fn(async (name: string) => {
    archivedChanges.add(name)
    return {
      ok: true as const,
      data: {
        ok: true as const,
        change: name,
        archivedPath: `openspec/changes/archive/2026-12-20-${name}`
      }
    }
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
  const aside = screen.getByRole('complementary', { name: '模組面板' })
  fireEvent.click(within(aside).getByRole('tab', { name: '驗收' }))
  await waitFor(() => expect(screen.getByLabelText('驗收模組')).toBeInTheDocument())
  await screen.findByRole('heading', { level: 2, name: 'add-demo' })

  return {
    mia,
    acceptedPaths,
    archivedChanges,
    emitChanged: () => {
      for (const callback of [...changeCallbacks]) {
        callback({ changedAt: '2026-12-20T10:05:00.000Z' })
      }
    },
    markOpenSpecComplete: () => {
      openSpecOverview = makeOpenSpecOverview(true)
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

describe('acceptance (驗收) module', () => {
  it('opens 驗收 as an OpenSpec workspace tab and shows only acceptance items', async () => {
    const { mia } = await renderAcceptance()
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    expect(within(nav).getByRole('button', { name: /OpenSpec/ })).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(within(nav).queryByRole('button', { name: '驗收' })).not.toBeInTheDocument()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    expect(within(aside).getByRole('tab', { name: 'Spec' })).toBeInTheDocument()
    expect(within(aside).getByRole('tab', { name: '審核' })).toBeInTheDocument()
    expect(within(aside).getByRole('tab', { name: '驗收' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(within(aside).getByLabelText('選擇驗收 change')).toHaveValue(
      'openspec/changes/add-demo'
    )
    expect(within(aside).queryByRole('region', { name: '人工驗收文件' })).not.toBeInTheDocument()
    expect(within(aside).queryByRole('button', { name: /proposal\.md/ })).not.toBeInTheDocument()
    expect(within(aside).queryByRole('button', { name: /design\.md/ })).not.toBeInTheDocument()
    const itemSection = within(aside).getByRole('region', { name: '驗收項目' })
    expect(itemSection).toHaveTextContent('驗收項目（未設定）')
    expect(itemSection).toHaveTextContent(
      '無法進行人工驗收：缺少或無效的 acceptance-locations.json，需為 [使用者驗收] 任務設定至少 1 個驗收項目'
    )
    expect(itemSection).not.toHaveTextContent('此 change 尚無驗收項目位置對照。')

    const module = screen.getByLabelText('驗收模組')
    expect(await within(module).findByRole('alert')).toHaveTextContent(
      '無法進行人工驗收：缺少或無效的 acceptance-locations.json'
    )
    expect(within(module).queryByRole('heading', { name: 'Proposal 內容' })).not.toBeInTheDocument()
    expect(within(module).queryByText('文件驗收：0/4（0%）')).not.toBeInTheDocument()
    expect(within(module).getByText('驗收項目：未設定')).toBeInTheDocument()
    expect(within(module).getByRole('button', { name: /Archive 不可用/ })).toBeDisabled()
    expect(mia.api.openspec.setDocumentAcceptance).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'y' })
    expect(mia.api.openspec.setAcceptanceItem).not.toHaveBeenCalled()

    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(within(sidePane).getByRole('region', { name: '驗收項目進度' })).toHaveTextContent(
      '未設定'
    )
    expect(within(sidePane).queryByRole('progressbar')).not.toBeInTheDocument()
    expect(within(sidePane).getByRole('alert')).toHaveTextContent('缺少或無效的 acceptance-locations.json')
  })

  it('accepts all pending items with 全部驗收通過 next to 一鍵歸檔', async () => {
    const { mia } = await renderAcceptance()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const module = screen.getByLabelText('驗收模組')

    const unavailable = await within(module).findByRole('button', {
      name: '全部驗收通過不可用：此 change 尚無驗收項目位置對照'
    })
    expect(unavailable).toBeDisabled()

    fireEvent.change(within(aside).getByLabelText('選擇驗收 change'), {
      target: { value: 'openspec/changes/add-items' }
    })
    const acceptAllButton = await within(module).findByRole('button', {
      name: '全部驗收通過：add-items'
    })
    expect(acceptAllButton).toBeEnabled()
    expect(acceptAllButton).toHaveAttribute('title', '將 2 項待驗收項目全部標記為通過')
    expect(acceptAllButton.nextElementSibling).toBe(
      within(module).getByRole('button', { name: 'Archive 不可用：尚有 2/2 項驗收項目未通過' })
    )

    fireEvent.click(acceptAllButton)
    await waitFor(() =>
      expect(mia.api.openspec.acceptAllAcceptanceItems).toHaveBeenCalledWith({
        change: 'add-items'
      })
    )
    expect(mia.api.openspec.setAcceptanceItem).not.toHaveBeenCalled()
    await waitFor(() => expect(within(module).getByText('人工驗收通過')).toBeInTheDocument())
    expect(within(module).getByText('驗收項目：2/2')).toBeInTheDocument()
    expect(await screen.findByText('全部驗收通過：add-items（2 項）')).toBeInTheDocument()
    expect(within(module).getByRole('button', { name: '一鍵歸檔：add-items' })).toBeEnabled()
    expect(
      within(module).getByRole('button', {
        name: '全部驗收通過不可用：所有驗收項目已通過'
      })
    ).toBeDisabled()
  })

  it('lists acceptance items in aside, highlights item code, and auto-completes acceptance after all items pass', async () => {
    const { mia } = await renderAcceptance()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const module = screen.getByLabelText('驗收模組')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    fireEvent.change(within(aside).getByLabelText('選擇驗收 change'), {
      target: { value: 'openspec/changes/add-items' }
    })
    const itemRegion = await within(module).findByRole('region', { name: '驗收項目內容' })
    await waitFor(() =>
      expect(mia.api.openspec.readAcceptanceItem).toHaveBeenCalledWith({
        change: 'add-items',
        path: 'src/renderer/src/modules/EegAnalysisWorkbench.tsx'
      })
    )
    const itemSection = within(aside).getByRole('region', { name: '驗收項目' })
    expect(itemSection).toHaveTextContent('驗收項目（2）')
    const firstItem = within(itemSection).getByRole('button', {
      name: /驗收項目 1：Montage 按鈕與 2D 摘要/
    })
    expect(firstItem).toHaveTextContent('src/renderer/src/modules/EegAnalysisWorkbench.tsx')
    expect(firstItem).toHaveTextContent('點擊按鈕檢視電極座標與缺少座標通道。')
    expect(within(sidePane).getByRole('region', { name: '驗收項目的驗收通過內容' })).toBeInTheDocument()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(itemRegion).toHaveTextContent('驗收項目 1/2')
    expect(itemRegion).toHaveTextContent('驗收項目 1/2')
    expect(itemRegion).toHaveTextContent('Montage 按鈕與 2D 摘要')
    expect(itemRegion).toHaveTextContent('函式／元件：Montage 電極座標')
    expect(itemRegion).toHaveTextContent('檢查重點：點擊按鈕檢視電極座標與缺少座標通道。')
    const code = within(itemRegion).getByLabelText('EegAnalysisWorkbench.tsx 內容')
    expect(code).toHaveTextContent('export function EegAnalysisWorkbench()')
    expect(code.querySelector('[data-token-type="keyword"]')).not.toBeNull()
    expect(code.querySelector('[data-token-type="comment"]')?.textContent).toContain('montage preview')
    expect(code.querySelector('[data-token-type="string"]')?.textContent).toContain('react')
    expect(within(module).queryByRole('heading', { name: 'Items Proposal' })).not.toBeInTheDocument()
    expect(within(module).queryByRole('tooltip')).not.toBeInTheDocument()

    const itemPane = within(sidePane).getByRole('region', { name: '驗收項目的驗收通過內容' })
    expect(itemPane).toHaveTextContent('驗收項目內容')
    expect(itemPane).toHaveTextContent('1. Montage 按鈕與 2D 摘要')
    expect(itemPane).toHaveTextContent('src/renderer/src/modules/EegAnalysisWorkbench.tsx')
    expect(itemPane).toHaveTextContent('Montage 電極座標')
    expect(itemPane).toHaveTextContent('點擊按鈕檢視電極座標與缺少座標通道。')
    expect(itemPane).toHaveTextContent('尚未通過')
    expect(within(sidePane).queryByRole('region', { name: '人工驗收進度' })).not.toBeInTheDocument()

    fireEvent.click(within(itemPane).getByRole('button', { name: '驗收通過' }))
    await waitFor(() =>
      expect(mia.api.openspec.setAcceptanceItem).toHaveBeenCalledWith({
        change: 'add-items',
        index: 0,
        path: 'src/renderer/src/modules/EegAnalysisWorkbench.tsx',
        accepted: true
      })
    )
    await waitFor(() =>
      expect(within(sidePane).getByRole('region', { name: '驗收項目的驗收通過內容' })).toHaveTextContent(
        '已驗收通過'
      )
    )
    expect(within(sidePane).getByRole('button', { name: '取消驗收通過' })).toBeInTheDocument()
    expect(within(module).getByText('待人工驗收')).toBeInTheDocument()
    expect(within(itemSection).getByRole('button', { name: /已驗收通過：驗收項目 1/ })).toBeInTheDocument()

    fireEvent.click(within(itemSection).getByRole('button', { name: /驗收項目 2/ }))
    await waitFor(() =>
      expect(mia.api.openspec.readAcceptanceItem).toHaveBeenLastCalledWith({
        change: 'add-items',
        path: 'backend/interpretability/geometry.py'
      })
    )
    await waitFor(() =>
      expect(within(module).getByRole('region', { name: '驗收項目內容' })).toHaveTextContent(
        'resolve_montage_positions_partial'
      )
    )
    const secondPane = within(sidePane).getByRole('region', { name: '驗收項目的驗收通過內容' })
    expect(secondPane).toHaveTextContent('回傳可用座標與 missing channels。')
    fireEvent.click(within(secondPane).getByRole('button', { name: '驗收通過' }))
    await waitFor(() =>
      expect(mia.api.openspec.setAcceptanceItem).toHaveBeenLastCalledWith({
        change: 'add-items',
        index: 1,
        path: 'backend/interpretability/geometry.py',
        accepted: true
      })
    )
    await waitFor(() => expect(within(module).getByText('人工驗收通過')).toBeInTheDocument())
    expect(within(sidePane).getByRole('region', { name: '驗收項目的驗收通過內容' })).toHaveTextContent(
      '已通過（tasks.md 已勾選）'
    )

    fireEvent.click(within(sidePane).getByRole('button', { name: '取消驗收通過' }))
    await waitFor(() =>
      expect(mia.api.openspec.setAcceptanceItem).toHaveBeenLastCalledWith({
        change: 'add-items',
        index: 1,
        path: 'backend/interpretability/geometry.py',
        accepted: false
      })
    )
    await waitFor(() => expect(within(module).getByText('待人工驗收')).toBeInTheDocument())
    const afterRevokePane = within(sidePane).getByRole('region', {
      name: '驗收項目的驗收通過內容'
    })
    expect(afterRevokePane).toHaveTextContent('尚未通過')
    expect(within(afterRevokePane).getByRole('button', { name: '驗收通過' })).toBeInTheDocument()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('shows code block function tooltips on hover and keyboard focus', async () => {
    await renderAcceptance()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const module = screen.getByLabelText('驗收模組')
    fireEvent.change(within(aside).getByLabelText('選擇驗收 change'), {
      target: { value: 'openspec/changes/add-items' }
    })
    const itemRegion = await within(module).findByRole('region', { name: '驗收項目內容' })
    const code = within(itemRegion).getByLabelText('EegAnalysisWorkbench.tsx 內容')
    expect(code.parentElement?.querySelector('.acceptance-code-hint')).toHaveTextContent(
      '將滑鼠移入程式碼區塊或聚焦該行'
    )
    const importLine = code.querySelector('[data-line-number="1"]') as HTMLElement
    const functionLine = code.querySelector('[data-line-number="3"]') as HTMLElement
    expect(importLine).toHaveClass('has-analysis')
    expect(importLine).toHaveAttribute('tabindex', '0')
    expect(importLine).toHaveAttribute('aria-label', '第 1 行：匯入模組')
    expect(functionLine).toHaveAttribute('aria-label', '第 3 行：元件 EegAnalysisWorkbench')

    fireEvent.mouseEnter(importLine, { clientX: 500 })
    const importTooltip = await screen.findByRole('tooltip')
    expect(importTooltip).toHaveTextContent('匯入模組')
    expect(importTooltip).toHaveTextContent('功能說明')
    expect(importTooltip).toHaveTextContent('react')
    expect(importTooltip).toHaveTextContent('L1–L1')
    expect(importLine).toHaveAttribute('aria-describedby', importTooltip.id)
    expect(importLine).toHaveClass('block-hovered')

    fireEvent.mouseMove(importLine, { clientX: 560 })
    expect(screen.getByRole('tooltip')).toHaveAttribute('data-horizontal')
    fireEvent.mouseLeave(importLine)
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
    expect(importLine).not.toHaveAttribute('aria-describedby')

    fireEvent.focus(functionLine)
    const functionTooltip = await screen.findByRole('tooltip')
    expect(functionTooltip).toHaveTextContent('元件 EegAnalysisWorkbench')
    expect(functionTooltip).toHaveTextContent('功能說明')
    expect(functionTooltip).toHaveTextContent('用途')
    expect(functionTooltip).toHaveTextContent('JSX')
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())

    // Hovering another block switches the tooltip content.
    const returnLine = code.querySelector('[data-line-number="4"]') as HTMLElement
    fireEvent.mouseEnter(returnLine, { clientX: 420 })
    expect(await screen.findByRole('tooltip')).toHaveTextContent('元件 EegAnalysisWorkbench')
  })

  it('auto-grows the note textarea without a scrollbar until it reaches the side pane bottom', async () => {
    await renderAcceptance()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const module = screen.getByLabelText('驗收模組')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    fireEvent.change(within(aside).getByLabelText('選擇驗收 change'), {
      target: { value: 'openspec/changes/add-items' }
    })
    await within(module).findByRole('region', { name: '驗收項目內容' })
    const itemPane = within(sidePane).getByRole('region', {
      name: '驗收項目的驗收通過內容'
    })
    const noteInput = within(itemPane).getByLabelText('註記') as HTMLTextAreaElement
    expect(noteInput).toHaveAttribute('rows', '3')
    expect(noteInput.style.height).toBe('72px')
    expect(noteInput.style.overflowY).toBe('hidden')

    const scroller = noteInput.closest('.side-pane-scroll') as HTMLElement
    const makeRect = (top: number, bottom: number): DOMRect =>
      ({
        top,
        bottom,
        height: bottom - top,
        left: 0,
        right: 296,
        width: 296,
        x: 0,
        y: top,
        toJSON: () => ({})
      }) as DOMRect
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(makeRect(0, 400))
    vi.spyOn(noteInput, 'getBoundingClientRect').mockReturnValue(makeRect(120, 192))
    let contentHeight = 200
    Object.defineProperty(noteInput, 'scrollHeight', {
      configurable: true,
      get: () => contentHeight
    })

    fireEvent.change(noteInput, {
      target: { value: '第一行\n第二行\n第三行\n第四行\n第五行' }
    })
    await waitFor(() => expect(noteInput.style.height).toBe('200px'))
    expect(noteInput.style.overflowY).toBe('hidden')

    contentHeight = 520
    fireEvent.change(noteInput, {
      target: { value: '長註記\n'.repeat(30) }
    })
    await waitFor(() => expect(noteInput.style.height).toBe('280px'))
    expect(noteInput.style.overflowY).toBe('auto')
  })

  it('uses shortcut Y to accept the current item and jump to the next pending item', async () => {
    const { mia } = await renderAcceptance()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const module = screen.getByLabelText('驗收模組')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    fireEvent.change(within(aside).getByLabelText('選擇驗收 change'), {
      target: { value: 'openspec/changes/add-items' }
    })
    await within(module).findByRole('region', { name: '驗收項目內容' })
    await waitFor(() =>
      expect(mia.api.openspec.readAcceptanceItem).toHaveBeenCalledWith({
        change: 'add-items',
        path: 'src/renderer/src/modules/EegAnalysisWorkbench.tsx'
      })
    )
    const itemSection = within(aside).getByRole('region', { name: '驗收項目' })
    const acceptButton = within(sidePane).getByRole('button', { name: '驗收通過' })
    expect(acceptButton).toHaveAttribute('aria-keyshortcuts', 'Y')
    expect(acceptButton).toHaveAttribute('title', '快捷鍵：Y')
    expect(sidePane).toHaveTextContent(
      '快捷鍵：焦點位於主要內容區時按 Y 驗收目前項目並自動跳至下一個尚未通過項目'
    )
    expect(module).toHaveAttribute('tabindex', '-1')

    // Shortcut is scoped to the main content: aside and info panel must not trigger it.
    fireEvent.keyDown(aside, { key: 'y' })
    fireEvent.keyDown(sidePane, { key: 'y' })
    fireEvent.keyDown(acceptButton, { key: 'y' })
    expect(mia.api.openspec.setAcceptanceItem).not.toHaveBeenCalled()

    fireEvent.mouseDown(within(module).getByRole('region', { name: '驗收項目內容' }))
    expect(document.activeElement).toBe(module)
    fireEvent.keyDown(module, { key: 'y' })
    await waitFor(() =>
      expect(mia.api.openspec.setAcceptanceItem).toHaveBeenCalledWith({
        change: 'add-items',
        index: 0,
        path: 'src/renderer/src/modules/EegAnalysisWorkbench.tsx',
        accepted: true
      })
    )
    await waitFor(() =>
      expect(mia.api.openspec.readAcceptanceItem).toHaveBeenLastCalledWith({
        change: 'add-items',
        path: 'backend/interpretability/geometry.py'
      })
    )
    await waitFor(() =>
      expect(within(module).getByRole('region', { name: '驗收項目內容' })).toHaveTextContent(
        'Montage 後端解析'
      )
    )
    expect(within(itemSection).getByRole('button', { name: /已驗收通過：驗收項目 1/ })).toBeInTheDocument()
    const secondPane = within(sidePane).getByRole('region', { name: '驗收項目的驗收通過內容' })
    expect(secondPane).toHaveTextContent('2. Montage 後端解析')
    expect(secondPane).toHaveTextContent('尚未通過')

    // Uppercase Y works too; all items accepted, no next pending item remains.
    fireEvent.keyDown(module, { key: 'Y' })
    await waitFor(() =>
      expect(mia.api.openspec.setAcceptanceItem).toHaveBeenLastCalledWith({
        change: 'add-items',
        index: 1,
        path: 'backend/interpretability/geometry.py',
        accepted: true
      })
    )
    await waitFor(() => expect(within(module).getByText('人工驗收通過')).toBeInTheDocument())
    expect(within(module).getByRole('region', { name: '驗收項目內容' })).toHaveTextContent(
      'Montage 後端解析'
    )
    expect(vi.mocked(mia.api.openspec.readAcceptanceItem)).toHaveBeenCalledTimes(2)

    const callCount = vi.mocked(mia.api.openspec.setAcceptanceItem).mock.calls.length
    const changeSelect = within(aside).getByLabelText('選擇驗收 change')
    fireEvent.keyDown(changeSelect, { key: 'y', bubbles: true })
    expect(mia.api.openspec.setAcceptanceItem).toHaveBeenCalledTimes(callCount)
  })

  it('saves a note in the side pane without duplicating history or prior notes in the acceptance module', async () => {
    const { mia } = await renderAcceptance()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const module = screen.getByLabelText('驗收模組')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    fireEvent.change(within(aside).getByLabelText('選擇驗收 change'), {
      target: { value: 'openspec/changes/add-items' }
    })
    await within(module).findByRole('region', { name: '驗收項目內容' })
    const itemPane = within(sidePane).getByRole('region', {
      name: '驗收項目的驗收通過內容'
    })
    const noteInput = within(itemPane).getByLabelText('註記')
    expect(noteInput).toHaveValue('')
    expect(within(itemPane).getByRole('button', { name: '儲存註記' })).toBeDisabled()

    fireEvent.change(noteInput, { target: { value: '缺少 Fp1 座標通道，需確認顯示。' } })
    fireEvent.click(within(itemPane).getByRole('button', { name: '儲存註記' }))
    await waitFor(() =>
      expect(mia.api.openspec.setAcceptanceItemNote).toHaveBeenCalledWith({
        change: 'add-items',
        index: 0,
        path: 'src/renderer/src/modules/EegAnalysisWorkbench.tsx',
        note: '缺少 Fp1 座標通道，需確認顯示。'
      })
    )
    await waitFor(() =>
      expect(within(itemPane).getByLabelText('註記')).toHaveValue(
        '缺少 Fp1 座標通道，需確認顯示。'
      )
    )
    expect(within(itemPane).getByText(/註記更新/)).toBeInTheDocument()

    fireEvent.click(within(itemPane).getByRole('button', { name: '驗收通過' }))
    await waitFor(() =>
      expect(mia.api.openspec.setAcceptanceItem).toHaveBeenCalledWith({
        change: 'add-items',
        index: 0,
        path: 'src/renderer/src/modules/EegAnalysisWorkbench.tsx',
        accepted: true
      })
    )
    await waitFor(() => expect(within(module).getByText('待人工驗收')).toBeInTheDocument())
    expect(within(module).queryByRole('region', { name: '驗收紀錄' })).not.toBeInTheDocument()
    expect(within(module).queryByRole('heading', { name: '驗收紀錄' })).not.toBeInTheDocument()
    expect(within(sidePane).queryByRole('region', { name: '先前註記' })).not.toBeInTheDocument()

    const itemSection = within(aside).getByRole('region', { name: '驗收項目' })
    fireEvent.click(within(itemSection).getByRole('button', { name: /驗收項目 2/ }))
    await waitFor(() =>
      expect(mia.api.openspec.readAcceptanceItem).toHaveBeenLastCalledWith({
        change: 'add-items',
        path: 'backend/interpretability/geometry.py'
      })
    )
    const secondItemPane = within(sidePane).getByRole('region', {
      name: '驗收項目的驗收通過內容'
    })
    expect(within(secondItemPane).getByLabelText('註記')).toHaveValue('')
    expect(within(sidePane).queryByRole('region', { name: '先前註記' })).not.toBeInTheDocument()

    fireEvent.click(within(itemSection).getByRole('button', { name: /驗收項目 1/ }))
    await waitFor(() =>
      expect(mia.api.openspec.readAcceptanceItem).toHaveBeenLastCalledWith({
        change: 'add-items',
        path: 'src/renderer/src/modules/EegAnalysisWorkbench.tsx'
      })
    )
    const firstItemPane = within(sidePane).getByRole('region', {
      name: '驗收項目的驗收通過內容'
    })
    expect(within(firstItemPane).getByLabelText('註記')).toHaveValue(
      '缺少 Fp1 座標通道，需確認顯示。'
    )
    expect(within(module).queryByRole('region', { name: '驗收紀錄' })).not.toBeInTheDocument()
    expect(within(sidePane).queryByRole('region', { name: '先前註記' })).not.toBeInTheDocument()
  })

  it('switches the pending change and refreshes when files change externally', async () => {
    const { mia, emitChanged } = await renderAcceptance()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const module = screen.getByLabelText('驗收模組')

    fireEvent.change(within(aside).getByLabelText('選擇驗收 change'), {
      target: { value: 'openspec/changes/add-other' }
    })
    expect(await within(module).findByRole('heading', { level: 2, name: 'add-other' })).toBeInTheDocument()
    expect(await within(module).findByRole('alert')).toHaveTextContent(
      '無法進行人工驗收：缺少或無效的 acceptance-locations.json'
    )
    expect(within(module).queryByText('Other Proposal')).not.toBeInTheDocument()
    const otherItemSection = within(aside).getByRole('region', { name: '驗收項目' })
    expect(otherItemSection).toHaveTextContent('驗收項目（未設定）')
    expect(otherItemSection).toHaveTextContent('無法進行人工驗收：缺少或無效的 acceptance-locations.json')
    expect(within(aside).queryByRole('region', { name: '人工驗收文件' })).not.toBeInTheDocument()

    emitChanged()
    expect(await within(module).findByText(/已自動重新載入更新/)).toBeInTheDocument()
    expect(vi.mocked(mia.api.openspec.acceptanceOverview).mock.calls.length).toBeGreaterThanOrEqual(
      2
    )
  })

  it('returns to OpenSpec with the archived-ready change selected after all items pass', async () => {
    const { mia } = await renderAcceptance()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const module = screen.getByLabelText('驗收模組')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    fireEvent.change(within(aside).getByLabelText('選擇驗收 change'), {
      target: { value: 'openspec/changes/add-items' }
    })
    await within(module).findByRole('region', { name: '驗收項目內容' })
    const itemSection = within(aside).getByRole('region', { name: '驗收項目' })
    for (const [index, label] of [
      [0, /驗收項目 1/],
      [1, /驗收項目 2/]
    ] as const) {
      fireEvent.click(within(itemSection).getByRole('button', { name: label }))
      await waitFor(() => expect(within(module).getByRole('region', { name: '驗收項目內容' })).toBeInTheDocument())
      const pane = within(sidePane).getByRole('region', { name: '驗收項目的驗收通過內容' })
      fireEvent.click(within(pane).getByRole('button', { name: '驗收通過' }))
      await waitFor(() =>
        expect(mia.api.openspec.setAcceptanceItem).toHaveBeenLastCalledWith(
          expect.objectContaining({ change: 'add-items', index, accepted: true })
        )
      )
    }
    await waitFor(() => expect(within(module).getByText('人工驗收通過')).toBeInTheDocument())
    expect(within(module).getByRole('button', { name: '一鍵歸檔：add-items' })).toBeEnabled()

    fireEvent.click(within(module).getByRole('button', { name: '回 OpenSpec' }))
    await waitFor(() => expect(useAppStore.getState().activeModule).toBe('openspec'))
    expect(
      await screen.findByRole('heading', { level: 2, name: 'add-items' })
    ).toBeInTheDocument()
    const archiveButton = await screen.findByRole('button', { name: '一鍵歸檔：add-items' })
    expect(archiveButton).toBeEnabled()
    expect(mia.api.openspec.overview).toHaveBeenCalled()
  })
})

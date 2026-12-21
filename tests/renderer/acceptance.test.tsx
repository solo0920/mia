// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import type {
  OpenSpecAcceptanceChange,
  OpenSpecAcceptanceDocument,
  OpenSpecAcceptanceOverview,
  OpenSpecChangeSummary,
  OpenSpecDocument,
  OpenSpecDocumentKind,
  OpenSpecOverview,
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
      { line: 4, checked: false, text: '6.1 [使用者驗收] 人工驗收', acceptance: true }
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
  }
]

const docsByPath = new Map<string, DocFixture>(
  [...demoDocs, ...otherDocs].map((doc) => [doc.path, doc])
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
  return {
    workspaceRoot: '/tmp/mia',
    workspaceFound: true,
    changes: [demo],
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
    const manualAcceptancePassed = allDocumentsAccepted
    const archiveReady = manualAcceptancePassed
    return {
      name: fixture.name,
      workspacePath: fixture.workspacePath,
      title: fixture.name,
      summary: fixture.summary,
      documents,
      acceptedCount,
      totalDocuments: documents.length,
      allDocumentsAccepted,
      acceptanceTask: {
        line: 4,
        checked: manualAcceptancePassed,
        text: '6.1 [使用者驗收] 人工驗收'
      },
      manualAcceptancePassed,
      completedTasks: manualAcceptancePassed ? 3 : 2,
      totalTasks: 3,
      validateValid: true,
      validationMessage: '',
      archiveReady,
      archiveBlocked: !archiveReady,
      archiveBlockers: archiveReady
        ? []
        : [`尚有 ${documents.length - acceptedCount}/${documents.length} 份驗收文件未通過`]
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
  mia.api.openspec.setDocumentAcceptance = vi.fn(
    async (input: OpenSpecSetDocumentAcceptanceInput) => {
      if (input.accepted) acceptedPaths.add(input.path)
      else acceptedPaths.delete(input.path)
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
  const nav = screen.getByRole('navigation', { name: '模組導覽' })
  fireEvent.click(within(nav).getByRole('button', { name: '驗收' }))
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

async function acceptDocument(name: RegExp) {
  const aside = screen.getByRole('complementary', { name: '模組面板' })
  fireEvent.click(within(aside).getByRole('button', { name }))
  const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
  await waitFor(() =>
    expect(within(sidePane).getByRole('button', { name: '驗收通過' })).toBeEnabled()
  )
  fireEvent.click(within(sidePane).getByRole('button', { name: '驗收通過' }))
  await waitFor(() =>
    expect(within(sidePane).getByRole('button', { name: '已驗收通過' })).toBeDisabled()
  )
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
  it('adds a 驗收 nav button, lists document filenames, shows content and info panel', async () => {
    await renderAcceptance()
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    expect(within(nav).getByRole('button', { name: '驗收' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    expect(within(aside).getByRole('heading', { name: '驗收' })).toBeInTheDocument()
    expect(within(aside).getByLabelText('選擇驗收 change')).toHaveValue(
      'openspec/changes/add-demo'
    )
    const proposalButton = within(aside).getByRole('button', {
      name: /proposal\.md（尚未驗收）/
    })
    expect(proposalButton).not.toHaveClass('accepted')
    expect(within(aside).getByRole('button', { name: /design\.md（尚未驗收）/ })).toBeInTheDocument()
    expect(within(aside).getByRole('button', { name: /tasks\.md（尚未驗收）/ })).toBeInTheDocument()
    expect(within(aside).getByRole('button', { name: /spec\.md（尚未驗收）/ })).toBeInTheDocument()

    const module = screen.getByLabelText('驗收模組')
    expect(await within(module).findByRole('heading', { name: 'Proposal 內容' })).toBeInTheDocument()
    expect(within(module).getByText('文件驗收：0/4（0%）')).toBeInTheDocument()

    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(within(sidePane).getByRole('progressbar', { name: '文件驗收進度' })).toHaveAttribute(
      'aria-valuenow',
      '0'
    )
    expect(within(sidePane).getByText('h-demo-proposal')).toBeInTheDocument()
    expect(within(sidePane).getByRole('button', { name: '驗收通過' })).toBeEnabled()

    fireEvent.click(
      within(aside).getByRole('button', { name: /design\.md（尚未驗收）/ })
    )
    expect(await within(module).findByRole('heading', { name: 'Design 內容' })).toBeInTheDocument()
    expect(within(sidePane).getByText('h-demo-design')).toBeInTheDocument()
  })

  it('accepts documents, turns aside filenames from gold to accepted, and completes manual acceptance', async () => {
    const { mia } = await renderAcceptance()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    const module = screen.getByLabelText('驗收模組')

    await acceptDocument(/proposal\.md/)
    expect(mia.api.openspec.setDocumentAcceptance).toHaveBeenCalledWith({
      change: 'add-demo',
      path: 'openspec/changes/add-demo/proposal.md',
      accepted: true,
      baseHash: 'h-demo-proposal'
    })
    const proposalButton = within(aside).getByRole('button', {
      name: /proposal\.md（已驗收通過）/
    })
    expect(proposalButton).toHaveClass('accepted')
    expect(within(sidePane).getByText('已驗收通過', { selector: 'dd' })).toBeInTheDocument()
    expect(within(module).getByText('文件驗收：1/4（25%）')).toBeInTheDocument()
    expect(within(module).getByText('待人工驗收')).toBeInTheDocument()
    expect(within(module).getByRole('button', { name: /Archive 不可用/ })).toBeDisabled()

    // Clicking anywhere on the toast dismisses it.
    const toastMessage = await screen.findByText('已驗收通過：proposal.md')
    fireEvent.click(toastMessage)
    await waitFor(() =>
      expect(screen.queryByText('已驗收通過：proposal.md')).not.toBeInTheDocument()
    )

    await acceptDocument(/design\.md/)
    await acceptDocument(/tasks\.md/)
    expect(within(module).getByText('文件驗收：3/4（75%）')).toBeInTheDocument()
    expect(within(module).getByText('待人工驗收')).toBeInTheDocument()

    await acceptDocument(/spec\.md/)
    expect(mia.api.openspec.setDocumentAcceptance).toHaveBeenCalledTimes(4)
    expect(within(module).getByText('人工驗收通過')).toBeInTheDocument()
    expect(within(module).getByText('人工驗收：已通過')).toBeInTheDocument()
    expect(within(module).getByText('文件驗收：4/4（100%）')).toBeInTheDocument()
    expect(within(sidePane).getByRole('progressbar', { name: '文件驗收進度' })).toHaveAttribute(
      'aria-valuenow',
      '4'
    )
    expect(await screen.findByText('人工驗收已通過：add-demo，可準備歸檔')).toBeInTheDocument()
    const archiveButton = within(module).getByRole('button', { name: '一鍵歸檔：add-demo' })
    expect(archiveButton).toBeEnabled()

    fireEvent.click(archiveButton)
    await waitFor(() => expect(mia.api.openspec.archive).toHaveBeenCalledWith('add-demo'))
    expect(await screen.findByText('已歸檔：add-demo')).toBeInTheDocument()
  })

  it('switches the pending change and refreshes when files change externally', async () => {
    const { mia, emitChanged } = await renderAcceptance()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const module = screen.getByLabelText('驗收模組')

    fireEvent.change(within(aside).getByLabelText('選擇驗收 change'), {
      target: { value: 'openspec/changes/add-other' }
    })
    expect(await within(module).findByRole('heading', { level: 2, name: 'add-other' })).toBeInTheDocument()
    expect(await within(module).findByRole('heading', { name: 'Other Proposal' })).toBeInTheDocument()
    expect(
      within(aside).getByRole('button', { name: /proposal\.md（尚未驗收）/ })
    ).toBeInTheDocument()
    expect(within(aside).queryByRole('button', { name: /design\.md/ })).not.toBeInTheDocument()

    emitChanged()
    expect(await within(module).findByText(/已自動重新載入更新/)).toBeInTheDocument()
    expect(vi.mocked(mia.api.openspec.acceptanceOverview).mock.calls.length).toBeGreaterThanOrEqual(
      2
    )
  })

  it('returns to OpenSpec with the archived-ready change selected after acceptance passes', async () => {
    const { markOpenSpecComplete, mia } = await renderAcceptance()
    for (const pattern of [/proposal\.md/, /design\.md/, /tasks\.md/, /spec\.md/]) {
      await acceptDocument(pattern)
    }
    const module = screen.getByLabelText('驗收模組')
    markOpenSpecComplete()

    fireEvent.click(within(module).getByRole('button', { name: '回 OpenSpec' }))
    await waitFor(() => expect(useAppStore.getState().activeModule).toBe('openspec'))
    expect(
      await screen.findByRole('heading', { level: 2, name: 'add-demo' })
    ).toBeInTheDocument()
    const archiveButton = await screen.findByRole('button', { name: '一鍵歸檔：add-demo' })
    expect(archiveButton).toBeEnabled()
    expect(mia.api.openspec.overview).toHaveBeenCalled()
  })
})

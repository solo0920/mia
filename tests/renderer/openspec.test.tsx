// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import type {
  OpenSpecApplyState,
  OpenSpecChangeSummary,
  OpenSpecDocument,
  OpenSpecOverview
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

function change(overrides: Partial<OpenSpecChangeSummary> = {}): OpenSpecChangeSummary {
  const name = overrides.name ?? 'add-demo'
  const base = `openspec/changes/${name}`
  const docs = [
    { path: `${base}/proposal.md`, name: 'proposal.md', kind: 'proposal' as const, title: 'Proposal' },
    { path: `${base}/design.md`, name: 'design.md', kind: 'design' as const, title: 'Design' },
    { path: `${base}/tasks.md`, name: 'tasks.md', kind: 'tasks' as const, title: 'Tasks' },
    {
      path: `${base}/specs/dataset-governance/spec.md`,
      name: 'spec.md',
      kind: 'spec' as const,
      title: 'Spec · dataset-governance'
    }
  ]
  return {
    name,
    archived: false,
    archiveDate: null,
    workspacePath: base,
    title: name,
    summary: '建立安全資料治理與可重現 Demo。',
    documents: docs,
    specDeltas: [
      {
        capability: 'dataset-governance',
        path: `${base}/specs/dataset-governance/spec.md`,
        added: 1,
        modified: 0,
        removed: 0,
        renamed: 0
      }
    ],
    completedTasks: 1,
    totalTasks: 2,
    remainingTasks: ['1.2 pending task'],
    status: 'in-progress',
    validateValid: true,
    validationMessage: '',
    archiveBlocked: true,
    archiveBlockers: ['tasks 尚未完成：1/2'],
    ...overrides
  }
}

function makeOverview(): OpenSpecOverview {
  const demo = change()
  const ready = change({
    name: 'add-ready',
    completedTasks: 2,
    totalTasks: 2,
    remainingTasks: [],
    status: 'complete',
    archiveBlocked: false,
    archiveBlockers: [],
    documents: [
      {
        path: 'openspec/changes/add-ready/proposal.md',
        name: 'proposal.md',
        kind: 'proposal',
        title: 'Proposal'
      },
      {
        path: 'openspec/changes/add-ready/tasks.md',
        name: 'tasks.md',
        kind: 'tasks',
        title: 'Tasks'
      }
    ],
    specDeltas: []
  })
  const old = change({
    name: '2026-12-01-add-old',
    archived: true,
    archiveDate: '2026-12-01',
    workspacePath: 'openspec/changes/archive/2026-12-01-add-old',
    status: 'archived',
    completedTasks: 1,
    totalTasks: 1,
    remainingTasks: [],
    archiveBlocked: false,
    archiveBlockers: [],
    validateValid: true,
    validationMessage: '已歸檔'
  })
  return {
    workspaceRoot: '/tmp/mia',
    workspaceFound: true,
    changes: [demo, ready],
    archived: [old],
    specs: ['dataset-governance'],
    generatedAt: '2026-12-20T00:00:00.000Z',
    cliAvailable: true,
    cliMessage: null
  }
}

function docFor(filePath: string): OpenSpecDocument {
  const name = filePath.split('/').at(-1) ?? 'doc.md'
  if (name === 'proposal.md') {
    return {
      path: filePath,
      name,
      kind: 'proposal',
      title: 'Proposal',
      content: '# Proposal\n\n## Why\n\n建立安全資料治理與可重現 Demo。\n\n- 項目 **一**\n',
      hash: 'proposal-hash',
      tasks: []
    }
  }
  if (name === 'design.md') {
    return {
      path: filePath,
      name,
      kind: 'design',
      title: 'Design',
      content: '# Design\n\nGATE 設計說明。\n',
      hash: 'design-hash',
      tasks: []
    }
  }
  if (name === 'tasks.md') {
    const complete = filePath.includes('add-ready')
    return {
      path: filePath,
      name,
      kind: 'tasks',
      title: 'Tasks',
      content: complete
        ? '# Tasks\n\n- [x] 1.1 done\n- [x] 1.2 done\n'
        : '# Tasks\n\n- [x] 1.1 done\n- [ ] 1.2 pending task\n',
      hash: complete ? 'ready-tasks-hash' : 'tasks-hash',
      tasks: complete
        ? [
            { line: 3, checked: true, text: '1.1 done', acceptance: false },
            { line: 4, checked: true, text: '1.2 done', acceptance: false }
          ]
        : [
            { line: 3, checked: true, text: '1.1 done', acceptance: false },
            { line: 4, checked: false, text: '1.2 pending task', acceptance: false }
          ]
    }
  }
  return {
    path: filePath,
    name,
    kind: 'spec',
    title: 'Spec · dataset-governance',
    content: '## ADDED Requirements\n\n### Requirement: 授權閘門\n',
    hash: 'spec-hash',
    tasks: []
  }
}

const idleApplyState: OpenSpecApplyState = {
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

function runningApplyState(name: string): OpenSpecApplyState {
  return {
    change: name,
    status: 'running',
    startedAt: new Date(Date.now() - 1500).toISOString(),
    finishedAt: null,
    message: '套用 1 項實作任務中…',
    outputTail: '',
    cancelling: false,
    trace: {
      sessionId: 'ses_demo',
      model: null,
      steps: 1,
      toolCalls: 1,
      tokensIn: 120,
      tokensOut: 30,
      elapsedMs: 1500,
      spans: [
        {
          id: 'session',
          kind: 'session',
          label: 'OpenCode CLI',
          detail: '啟動 OpenCode 並載入 OpenSpec 指示',
          status: 'completed',
          startMs: 0,
          durationMs: 200
        },
        {
          id: 'step:1',
          kind: 'step',
          label: 'Agent 步驟',
          detail: '工具選擇與推理',
          status: 'completed',
          startMs: 200,
          durationMs: 600,
          tokensIn: 120,
          tokensOut: 30
        },
        {
          id: 'tool:1',
          kind: 'tool-read',
          label: 'read',
          detail: 'openspec/changes/add-demo/proposal.md',
          status: 'completed',
          startMs: 350,
          durationMs: 120
        },
        {
          id: 'step:2',
          kind: 'step',
          label: 'Agent 步驟',
          detail: '模型推理與工具選擇',
          status: 'running',
          startMs: 800,
          durationMs: 0
        }
      ]
    }
  }
}

function failedApplyState(name: string): OpenSpecApplyState {
  const running = runningApplyState(name)
  const completed = running.trace.spans.map((span) => ({
    ...span,
    status: 'completed' as const
  }))
  return {
    ...running,
    status: 'failed',
    finishedAt: new Date().toISOString(),
    message: 'Apply 結束但仍有 15 項實作任務未完成',
    remainingTasks: [
      {
        id: '5.3',
        text: '5.3 執行完整回歸與測試',
        error: 'tests/integration/dicom-import.test.ts：expected 10 but got 12'
      }
    ],
    agentReport: '阻塞：5.3 前端回歸失敗',
    trace: {
      ...running.trace,
      elapsedMs: 5000,
      spans: [
        ...completed,
        {
          id: 'verify',
          kind: 'verify',
          label: 'OpenSpec 驗證',
          detail: 'Apply 結束但仍有 15 項實作任務未完成',
          status: 'failed',
          startMs: 4800,
          durationMs: 200
        }
      ]
    }
  }
}

function completedApplyState(name: string): OpenSpecApplyState {
  const running = runningApplyState(name)
  return {
    ...running,
    status: 'completed',
    startedAt: new Date(Date.now() - 5000).toISOString(),
    finishedAt: new Date().toISOString(),
    message: 'Apply 完成，等待使用者驗收',
    trace: {
      ...running.trace,
      elapsedMs: 5000,
      spans: [
        ...running.trace.spans.slice(0, 3),
        {
          id: 'verify',
          kind: 'verify',
          label: 'OpenSpec 驗證',
          detail: '所有實作任務已完成，等待使用者驗收',
          status: 'completed',
          startMs: 4800,
          durationMs: 200
        }
      ]
    }
  }
}

async function renderOpenspec() {
  const mia = createMockMia()
  let overview = makeOverview()
  let changeCallback: ((event: { changedAt: string }) => void) | null = null
  let applyCallback: ((state: OpenSpecApplyState) => void) | null = null
  const overviewMock = vi.fn(async () => ({ ok: true as const, data: overview }))
  mia.api.openspec.overview = overviewMock
  mia.api.openspec.getApplyState = vi.fn(async () => ({ ok: true as const, data: idleApplyState }))
  mia.api.openspec.onApplyStateChanged = vi.fn((callback: (state: OpenSpecApplyState) => void) => {
    applyCallback = callback
    return () => {
      applyCallback = null
    }
  })
  mia.api.openspec.preflightApply = vi.fn(async (name: string) => ({
    ok: true as const,
    data: {
      change: name,
      canApply: true,
      blockers: [],
      remainingTasks: ['1.2 pending task']
    }
  }))
  mia.api.openspec.apply = vi.fn(async (name: string) => {
    const state = runningApplyState(name)
    applyCallback?.(state)
    return { ok: true as const, data: state }
  })
  mia.api.openspec.cancelApply = vi.fn(async () => {
    const running = runningApplyState('add-demo')
    const state: OpenSpecApplyState = {
      ...running,
      status: 'cancelled',
      finishedAt: new Date().toISOString(),
      message: 'Apply 已取消',
      cancelling: false,
      trace: {
        ...running.trace,
        elapsedMs: 1700,
        spans: [
          ...running.trace.spans.slice(0, 3),
          {
            id: 'verify',
            kind: 'verify',
            label: 'OpenSpec 驗證',
            detail: '使用者已取消執行；保留目前已完成的任務進度',
            status: 'cancelled',
            startMs: 1700,
            durationMs: 0
          }
        ]
      }
    }
    applyCallback?.(state)
    return { ok: true as const, data: state }
  })
  mia.api.openspec.onChanged = vi.fn((callback: (event: { changedAt: string }) => void) => {
    changeCallback = callback
    return () => {
      changeCallback = null
    }
  })
  mia.api.openspec.readDocument = vi.fn(async (filePath: string) => ({
    ok: true as const,
    data: docFor(filePath)
  }))
  mia.api.openspec.toggleTask = vi.fn(async (input) => {
    const doc = docFor(`openspec/changes/${input.change}/tasks.md`)
    const next = {
      ...doc,
      content: doc.content.replace('- [ ] 1.2 pending task', '- [x] 1.2 pending task'),
      hash: 'tasks-hash-updated',
      tasks: doc.tasks.map((task) =>
        task.line === input.line ? { ...task, checked: input.checked } : task
      )
    }
    overview = {
      ...overview,
      changes: overview.changes.map((item) =>
        item.name === input.change
          ? {
              ...item,
              completedTasks: 2,
              remainingTasks: [],
              status: 'complete',
              archiveBlocked: false,
              archiveBlockers: []
            }
          : item
      )
    }
    return {
      ok: true as const,
      data: {
        change: input.change,
        content: next.content,
        hash: next.hash,
        tasks: next.tasks
      }
    }
  })
  mia.api.openspec.archive = vi.fn(async (name: string) => {
    const archivedName = `2026-12-20-${name}`
    const target = overview.changes.find((item) => item.name === name)
    overview = {
      ...overview,
      changes: overview.changes.filter((item) => item.name !== name),
      archived: [
        {
          ...(target as OpenSpecChangeSummary),
          archived: true,
          archiveDate: '2026-12-20',
          workspacePath: `openspec/changes/archive/${archivedName}`,
          status: 'archived'
        },
        ...overview.archived
      ]
    }
    return {
      ok: true as const,
      data: { ok: true as const, change: name, archivedPath: `openspec/changes/archive/${archivedName}` }
    }
  })

  installMia(mia.api)
  render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  fireEvent.click(screen.getByRole('button', { name: 'OpenSpec' }))
  await waitFor(() => expect(overviewMock).toHaveBeenCalled())
  await screen.findByRole('heading', { level: 2, name: 'add-demo' })
  return {
    mia,
    setOverview: (next: OpenSpecOverview) => {
      overview = next
    },
    emitChanged: () => {
      changeCallback?.({ changedAt: '2026-12-20T08:00:00.000Z' })
    },
    emitApplyState: (state: OpenSpecApplyState) => {
      applyCallback?.(state)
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

describe('OpenSpec review module', () => {
  it('adds an OpenSpec nav module and shows change list, docs and archived entries', async () => {
    await renderOpenspec()
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    expect(within(nav).getByRole('button', { name: 'OpenSpec' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    expect(within(aside).getByText('待審 changes（2）')).toBeInTheDocument()
    expect(within(aside).getByText('已歸檔（1）')).toBeInTheDocument()
    const demoButton = within(aside).getByRole('button', { name: /add-demo/ })
    expect(demoButton).toBeInTheDocument()
    fireEvent.mouseEnter(demoButton)
    const changeTooltip = await screen.findByRole('tooltip')
    expect(changeTooltip).toHaveTextContent('建立安全資料治理與可重現 Demo。')
    expect(changeTooltip).toHaveTextContent('任務：1/2')
    expect(changeTooltip).toHaveTextContent('驗證：通過')
    expect(changeTooltip).toHaveTextContent('openspec/changes/add-demo')
    expect(demoButton).toHaveAttribute('aria-describedby', changeTooltip.id)
    fireEvent.mouseLeave(demoButton)
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
    const header = screen.getByRole('heading', { level: 2, name: 'add-demo' }).closest('.openspec-header')
    expect(header).not.toBeNull()
    expect(header).not.toHaveTextContent('建立安全資料治理與可重現 Demo。')
    expect(header).not.toHaveTextContent('任務：1/2')
    expect(header).not.toHaveTextContent('openspec/changes/add-demo')
    // Archived and main specs groups are collapsed by default.
    expect(within(aside).queryByText('2026-12-01-add-old')).not.toBeInTheDocument()
    expect(within(aside).queryByText('dataset-governance', { selector: '.openspec-spec-list' })).not.toBeInTheDocument()
    fireEvent.click(within(aside).getByRole('button', { name: /已歸檔（1）/ }))
    expect(within(aside).getByText('2026-12-01-add-old')).toBeInTheDocument()
    fireEvent.click(within(aside).getByRole('button', { name: /待審 changes（2）/ }))
    expect(within(aside).queryByRole('button', { name: /add-demo/ })).not.toBeInTheDocument()
    const tabs = within(screen.getByRole('tablist', { name: 'OpenSpec 文件' })).getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Tasks',
      'Proposal',
      'Design',
      'Spec · dataset-governance',
      '歸檔摘要'
    ])
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
    // Tasks is the default document.
    expect(await screen.findByRole('heading', { name: 'Tasks' })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: /1\.2 pending task/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Proposal' }))
    expect(await screen.findByRole('heading', { name: 'Proposal' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Design' }))
    expect(await screen.findByText('GATE 設計說明。')).toBeInTheDocument()
  })

  it('toggles tasks, enables archive only after all tasks complete, and archives on click', async () => {
    const { mia } = await renderOpenspec()
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
    const checkbox = await screen.findByRole('checkbox', { name: /1\.2 pending task/ })
    expect(checkbox).toHaveAttribute('aria-checked', 'false')
    expect(checkbox).toHaveTextContent('☐')
    expect(checkbox.closest('li')).toHaveClass('task-open')
    const completedCheckbox = screen.getByRole('checkbox', { name: /1\.1 done/ })
    expect(completedCheckbox).toHaveTextContent('☑')
    expect(completedCheckbox.closest('li')).not.toHaveClass('task-open')
    const archiveButton = screen.getByRole('button', { name: /Archive 不可用|一鍵歸檔/ })
    expect(archiveButton).toBeDisabled()

    fireEvent.click(checkbox)
    await waitFor(() => expect(mia.api.openspec.toggleTask).toHaveBeenCalledWith({
      change: 'add-demo',
      line: 4,
      checked: true,
      baseHash: 'tasks-hash'
    }))
    await waitFor(() => expect(checkbox).toHaveTextContent('☑'))
    expect(checkbox.closest('li')).not.toHaveClass('task-open')
    await waitFor(() => expect(screen.getByRole('button', { name: '一鍵歸檔：add-demo' })).toBeEnabled())

    fireEvent.click(screen.getByRole('button', { name: '一鍵歸檔：add-demo' }))
    await waitFor(() => expect(mia.api.openspec.archive).toHaveBeenCalledWith('add-demo'))
    expect(await screen.findByText('已歸檔：add-demo')).toBeInTheDocument()
  })

  it('offers Apply instead of bulk-complete and hands completed implementation tasks to user acceptance', async () => {
    const { mia, emitApplyState } = await renderOpenspec()
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
    await screen.findByRole('checkbox', { name: /1\.2 pending task/ })
    expect(screen.queryByRole('button', { name: /全部標記完成/ })).not.toBeInTheDocument()
    const applyButton = screen.getByRole('button', { name: 'Apply' })
    expect(applyButton).toBeEnabled()
    expect(applyButton).toHaveAttribute(
      'title',
      '套用剩餘 1 項實作任務，完成後交給使用者驗收'
    )

    fireEvent.click(applyButton)
    await waitFor(() => expect(mia.api.openspec.preflightApply).toHaveBeenCalledWith('add-demo'))
    expect(mia.api.openspec.apply).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('啟動 OpenCode Agent？')).toBeInTheDocument()
    expect(within(dialog).getByText(/實際修改工作區檔案與 tasks\.md/)).toBeInTheDocument()
    expect(within(dialog).getByText('1.2 pending task')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '啟動 Apply' }))
    await waitFor(() => expect(mia.api.openspec.apply).toHaveBeenCalledWith('add-demo'))
    expect(mia.api.openspec.setAllTasks).not.toHaveBeenCalled()
    const cancelButton = await screen.findByRole('button', { name: '取消 Apply' })
    expect(cancelButton).toBeEnabled()
    expect(cancelButton).toHaveTextContent('取消')
    expect(screen.getByText(/Apply 中/)).toBeInTheDocument()

    const progress = screen.getByRole('progressbar', { name: 'Apply 進度' })
    expect(progress).toHaveAttribute('aria-valuenow', '1')
    expect(progress).toHaveAttribute('aria-valuemax', '2')
    expect(progress).toHaveAttribute('aria-valuetext', '實作任務 1/2（50%）')
    expect(progress).toHaveTextContent('實作任務 1/2')
    expect(progress).toHaveTextContent('50%')

    const trace = screen.getByRole('region', { name: 'OpenCode 處理流程' })
    expect(within(trace).getByText('OPENCODE PIPELINE WATERFALL')).toBeInTheDocument()
    expect(within(trace).getByText(/Session ses_demo/)).toBeInTheDocument()
    expect(within(trace).getByText('總耗時')).toBeInTheDocument()
    expect(trace.querySelector('.openspec-trace-total-value')?.textContent).toMatch(/s$/)
    expect(trace.querySelector('.openspec-trace-badge')).toHaveTextContent('執行中')
    expect(trace.querySelectorAll('.openspec-trace-stage')).toHaveLength(3)
    expect(trace.querySelectorAll('.openspec-trace-marker')).toHaveLength(3)
    expect(trace.querySelectorAll('.openspec-trace-track')).toHaveLength(3)
    expect(within(trace).getByText('OpenCode 啟動')).toBeInTheDocument()
    expect(within(trace).getByText('讀取檔案')).toBeInTheDocument()
    const stepStage = within(trace).getByRole('button', { name: /Agent 步驟/ })
    expect(stepStage).toHaveTextContent('2 spans')
    expect(stepStage).toHaveTextContent('模型推理與工具選擇')
    fireEvent.click(stepStage)
    expect(within(trace).getByText('工具選擇與推理')).toBeInTheDocument()
    fireEvent.click(within(trace).getByRole('button', { name: /讀取檔案/ }))
    expect(
      within(trace).getAllByText('openspec/changes/add-demo/proposal.md').length
    ).toBeGreaterThanOrEqual(2)
    expect(within(trace).getByText('read')).toBeInTheDocument()

    emitApplyState(completedApplyState('add-demo'))
    expect((await screen.findAllByText('Apply 完成，等待使用者驗收')).length).toBeGreaterThan(0)
    expect(within(trace).getByText('已完成')).toBeInTheDocument()
    expect(within(trace).getByText('OpenSpec 驗證')).toBeInTheDocument()
    expect(trace.querySelectorAll('.openspec-trace-stage')).toHaveLength(4)
    expect(screen.getByRole('checkbox', { name: /1\.2 pending task/ })).toHaveAttribute(
      'aria-checked',
      'false'
    )
  })

  it('collapses and expands the OpenCode pipeline section from its header toggle', async () => {
    const { emitApplyState } = await renderOpenspec()
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
    await screen.findByRole('checkbox', { name: /1\.2 pending task/ })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    const confirmDialog = await screen.findByRole('dialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '啟動 Apply' }))

    const trace = await screen.findByRole('region', { name: 'OpenCode 處理流程' })
    emitApplyState({
      ...completedApplyState('add-demo'),
      checks: [
        {
          checkedAt: '2026-12-21T09:06:52.817Z',
          status: 'passed',
          message: '所有實作任務已完成，等待使用者驗收'
        }
      ]
    })
    await waitFor(() =>
      expect(trace.querySelector('.openspec-trace-badge')).toHaveTextContent('已完成')
    )
    expect(within(trace).getByRole('region', { name: '檢查記錄' })).toBeInTheDocument()
    expect(within(trace).getByRole('progressbar', { name: 'Apply 進度' })).toBeInTheDocument()

    const toggle = within(trace).getByRole('button', { name: '收合 OpenCode 處理流程' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const bodyId = toggle.getAttribute('aria-controls')
    expect(bodyId).toBeTruthy()
    const body = document.getElementById(bodyId as string)
    expect(body).toHaveClass('openspec-trace-body')
    expect(body).not.toHaveAttribute('hidden')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveAccessibleName('展開 OpenCode 處理流程')
    expect(toggle).toHaveAttribute('aria-controls', bodyId)
    expect(body).toHaveAttribute('hidden')
    expect(within(trace).queryByRole('region', { name: '檢查記錄' })).toBeNull()
    expect(within(trace).queryByRole('progressbar', { name: 'Apply 進度' })).toBeNull()
    expect(within(trace).queryByRole('button', { name: /OpenCode 啟動/ })).toBeNull()
    expect(within(trace).getByText('總耗時')).toBeVisible()
    expect(trace.querySelector('.openspec-trace-badge')).toHaveTextContent('已完成')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(toggle).toHaveAccessibleName('收合 OpenCode 處理流程')
    expect(body).not.toHaveAttribute('hidden')
    expect(within(trace).getByRole('region', { name: '檢查記錄' })).toBeInTheDocument()
    expect(within(trace).getByRole('progressbar', { name: 'Apply 進度' })).toBeInTheDocument()
    expect(within(trace).getByRole('button', { name: /OpenCode 啟動/ })).toBeInTheDocument()
  })

  it('turns the Apply button into Cancel while running and cancels immediately', async () => {
    const { mia, emitApplyState } = await renderOpenspec()
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
    await screen.findByRole('checkbox', { name: /1\.2 pending task/ })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    const confirmDialog = await screen.findByRole('dialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '啟動 Apply' }))
    const cancelButton = await screen.findByRole('button', { name: '取消 Apply' })
    fireEvent.click(cancelButton)
    await waitFor(() => expect(mia.api.openspec.cancelApply).toHaveBeenCalledTimes(1))
    expect((await screen.findAllByText('Apply 已取消')).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled()
    const trace = screen.getByRole('region', { name: 'OpenCode 處理流程' })
    expect(within(trace).getByText('已取消')).toBeInTheDocument()
    expect(
      await within(trace).findByText('使用者已取消執行；保留目前已完成的任務進度')
    ).toBeInTheDocument()

    emitApplyState({
      ...runningApplyState('add-demo'),
      cancelling: true,
      message: '正在取消 Apply…'
    })
    const cancelling = await screen.findByRole('button', { name: '取消中…' })
    expect(cancelling).toBeDisabled()
  })

  it('disables Apply once only the manual acceptance task remains', async () => {
    const { mia, setOverview, emitChanged } = await renderOpenspec()
    const overview = makeOverview()
    overview.changes[0] = {
      ...overview.changes[0],
      completedTasks: 1,
      totalTasks: 2,
      remainingTasks: ['6.1 [使用者驗收] 使用者審閱']
    }
    setOverview(overview)
    const demoTaskDoc = docFor('openspec/changes/add-demo/tasks.md')
    mia.api.openspec.readDocument = vi.fn(async (filePath: string) => {
      if (filePath.endsWith('add-demo/tasks.md')) {
        return {
          ok: true as const,
          data: {
            ...demoTaskDoc,
            content:
              '# Tasks\n\n- [x] 1.1 done\n- [ ] 6.1 [使用者驗收] 使用者審閱\n',
            tasks: [
              { line: 3, checked: true, text: '1.1 done', acceptance: false },
              {
                line: 4,
                checked: false,
                text: '6.1 [使用者驗收] 使用者審閱',
                acceptance: true
              }
            ]
          }
        }
      }
      return { ok: true as const, data: docFor(filePath) }
    })
    emitChanged()
    await screen.findByText(/6\.1 \[使用者驗收\] 使用者審閱/)
    const applyButton = await screen.findByRole('button', { name: 'Apply' })
    expect(applyButton).toBeDisabled()
    expect(applyButton).toHaveAttribute('title', '實作任務已完成，等待使用者驗收')
    expect(screen.getByText(/實作任務 1\/1 完成，.*等待使用者驗收/)).toBeInTheDocument()
    const progress = screen.getByRole('progressbar', { name: 'Apply 進度' })
    expect(progress).toHaveAttribute('aria-valuenow', '1')
    expect(progress).toHaveAttribute('aria-valuemax', '1')
    expect(progress).toHaveAttribute('aria-valuetext', '實作任務 1/1（100%）')
    const trace = screen.getByRole('region', { name: 'OpenCode 處理流程' })
    expect(within(trace).getByText('等待驗收')).toBeInTheDocument()
    expect(
      within(trace).getByText(
        '所有實作任務已完成，等待使用者驗收；本次工作階段尚無 OpenCode 執行追蹤。'
      )
    ).toBeInTheDocument()
  })

  it('updates the trace badge to accepted after the manual acceptance task is checked', async () => {
    const { mia, setOverview, emitChanged } = await renderOpenspec()
    const overview = makeOverview()
    overview.changes[0] = {
      ...overview.changes[0],
      completedTasks: 1,
      totalTasks: 2,
      remainingTasks: ['6.1 [使用者驗收] 使用者審閱']
    }
    setOverview(overview)
    const baseDoc = docFor('openspec/changes/add-demo/tasks.md')
    const tasks = [
      { line: 3, checked: true, text: '1.1 done', acceptance: false },
      { line: 4, checked: false, text: '6.1 [使用者驗收] 使用者審閱', acceptance: true }
    ]
    mia.api.openspec.readDocument = vi.fn(async (filePath: string) => {
      if (filePath.endsWith('add-demo/tasks.md')) {
        return {
          ok: true as const,
          data: {
            ...baseDoc,
            content: '# Tasks\n\n- [x] 1.1 done\n- [ ] 6.1 [使用者驗收] 使用者審閱\n',
            tasks
          }
        }
      }
      return { ok: true as const, data: docFor(filePath) }
    })
    mia.api.openspec.toggleTask = vi.fn(async (input) => {
      const nextTasks = tasks.map((task) =>
        task.line === input.line ? { ...task, checked: input.checked } : task
      )
      const content = input.checked
        ? '# Tasks\n\n- [x] 1.1 done\n- [x] 6.1 [使用者驗收] 使用者審閱\n'
        : '# Tasks\n\n- [x] 1.1 done\n- [ ] 6.1 [使用者驗收] 使用者審閱\n'
      if (input.checked) {
        const updated = makeOverview()
        updated.changes[0] = {
          ...updated.changes[0],
          completedTasks: 2,
          totalTasks: 2,
          remainingTasks: [],
          status: 'complete',
          archiveBlocked: false,
          archiveBlockers: []
        }
        setOverview(updated)
      }
      return {
        ok: true as const,
        data: {
          change: input.change,
          content,
          hash: 'tasks-hash-accepted',
          tasks: nextTasks
        }
      }
    })

    emitChanged()
    const checkbox = await screen.findByRole('checkbox', { name: /6\.1 \[使用者驗收\]/ })
    expect(checkbox).toHaveAttribute('aria-checked', 'false')
    let trace = screen.getByRole('region', { name: 'OpenCode 處理流程' })
    expect(within(trace).getByText('等待驗收')).toBeInTheDocument()

    fireEvent.click(checkbox)
    await waitFor(() =>
      expect(mia.api.openspec.toggleTask).toHaveBeenCalledWith({
        change: 'add-demo',
        line: 4,
        checked: true,
        baseHash: 'tasks-hash'
      })
    )
    await waitFor(() => expect(checkbox).toHaveAttribute('aria-checked', 'true'))
    trace = await screen.findByRole('region', { name: 'OpenCode 處理流程' })
    await waitFor(() => expect(within(trace).queryByText('等待驗收')).not.toBeInTheDocument())
    expect(within(trace).getByText('已驗收')).toBeInTheDocument()
    expect(screen.getByText(/實作任務 1\/1 完成，.*可準備歸檔/)).toBeInTheDocument()
    expect(
      within(trace).getByText(/所有實作任務與人工驗收已完成，可準備歸檔/)
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '一鍵歸檔：add-demo' })).toBeEnabled()
  })

  it('blocks Apply before spawning OpenCode when prerequisites are incomplete', async () => {
    const { mia } = await renderOpenspec()
    mia.api.openspec.preflightApply = vi.fn(async (name: string) => ({
      ok: true as const,
      data: {
        change: name,
        canApply: false,
        blockers: [{ change: 'add-execution-manifest', reason: '尚未完成（0/19 項）' }],
        remainingTasks: ['1.2 pending task']
      }
    }))
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
    await screen.findByRole('checkbox', { name: /1\.2 pending task/ })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('無法套用：前置 change 尚未完成')).toBeInTheDocument()
    expect(within(dialog).getByText('add-execution-manifest')).toBeInTheDocument()
    expect(within(dialog).getByText(/尚未完成（0\/19 項）/)).toBeInTheDocument()
    expect(mia.api.openspec.apply).not.toHaveBeenCalled()

    const alert = within(dialog).getByRole('alert')
    fireEvent.mouseEnter(alert)
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip).toHaveTextContent('原因')
    expect(tooltip).toHaveTextContent('解決方法')
    expect(tooltip).toHaveTextContent('前置 change 尚未完成')
    expect(tooltip).toHaveTextContent('MIA 已阻止 OpenCode 啟動')

    fireEvent.click(within(dialog).getByRole('button', { name: '關閉' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('shows cause and resolution tooltips when hovering failed Apply states and errors', async () => {
    const { emitApplyState } = await renderOpenspec()
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
    await screen.findByRole('checkbox', { name: /1\.2 pending task/ })

    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    const confirmDialog = await screen.findByRole('dialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '啟動 Apply' }))
    await screen.findByRole('button', { name: '取消 Apply' })
    emitApplyState(failedApplyState('add-demo'))

    const trace = await screen.findByRole('region', { name: 'OpenCode 處理流程' })
    const badge = trace.querySelector('.openspec-trace-badge') as HTMLElement
    expect(badge).toHaveTextContent('失敗')
    fireEvent.mouseEnter(badge)
    const badgeTooltip = await screen.findByRole('tooltip')
    expect(badgeTooltip).toHaveTextContent('原因')
    expect(badgeTooltip).toHaveTextContent('解決方法')
    expect(badgeTooltip).toHaveTextContent('仍有 15 項實作任務未完成')
    expect(badgeTooltip).toHaveTextContent('未完成項目')
    expect(badgeTooltip).toHaveTextContent('5.3 執行完整回歸與測試')
    expect(badgeTooltip).toHaveTextContent(
      'tests/integration/dicom-import.test.ts：expected 10 but got 12'
    )
    expect(badgeTooltip).toHaveTextContent('重新按 Apply')
    expect(badge).toHaveAttribute('aria-describedby', badgeTooltip.id)
    fireEvent.mouseLeave(badge)
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())

    const verifyStage = within(trace).getByRole('button', { name: /OpenSpec 驗證/ })
    fireEvent.mouseEnter(verifyStage)
    const stageTooltip = await screen.findByRole('tooltip')
    expect(stageTooltip).toHaveTextContent('原因')
    expect(stageTooltip).toHaveTextContent('解決方法')
    expect(stageTooltip).toHaveTextContent('OpenSpec 驗證階段失敗')
    expect(stageTooltip).toHaveTextContent('重新按 Apply')
    fireEvent.mouseLeave(verifyStage)
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())

    const statusSpan = document.querySelector(
      '.openspec-apply-status.status-failed'
    ) as HTMLElement
    expect(statusSpan).not.toBeNull()
    fireEvent.mouseEnter(statusSpan)
    const statusTooltip = await screen.findByRole('tooltip')
    expect(statusTooltip).toHaveTextContent('仍有 15 項實作任務未完成')
    fireEvent.mouseLeave(statusSpan)
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())

    const toast = document.querySelector('.toast.toast-error') as HTMLElement
    expect(toast).not.toBeNull()
    fireEvent.mouseEnter(toast)
    const toastTooltip = await screen.findByRole('tooltip')
    expect(toastTooltip).toHaveTextContent('原因')
    expect(toastTooltip).toHaveTextContent('解決方法')
    expect(toastTooltip).toHaveTextContent('5.3 執行完整回歸與測試')
    expect(toastTooltip).toHaveTextContent('expected 10 but got 12')
    fireEvent.mouseLeave(toast)
  })

  it('lists Apply check records with timestamps and shows the latest resolved result', async () => {
    const { emitApplyState } = await renderOpenspec()
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
    await screen.findByRole('checkbox', { name: /1\.2 pending task/ })

    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    const confirmDialog = await screen.findByRole('dialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '啟動 Apply' }))
    await screen.findByRole('button', { name: '取消 Apply' })

    const failedAt = '2026-12-20T18:31:32.816Z'
    const passedAt = '2026-12-21T07:01:00.000Z'
    const failedState = failedApplyState('add-demo')
    emitApplyState({
      ...failedState,
      checks: [
        {
          checkedAt: failedAt,
          status: 'failed',
          message: 'Apply 結束但仍有 1 項實作任務未完成',
          remainingTaskCount: 1
        }
      ]
    })
    const trace = await screen.findByRole('region', { name: 'OpenCode 處理流程' })
    const checksRegion = within(trace).getByRole('region', { name: '檢查記錄' })
    expect(within(checksRegion).getByRole('status')).toHaveTextContent(
      '最新檢查：Apply 結束但仍有 1 項實作任務未完成'
    )
    expect(checksRegion.querySelector(`time[datetime="${failedAt}"]`)).not.toBeNull()
    expect(within(checksRegion).getAllByText('失敗').length).toBeGreaterThanOrEqual(1)

    const failedBadge = trace.querySelector('.openspec-trace-badge') as HTMLElement
    fireEvent.mouseEnter(failedBadge)
    const failedTooltip = await screen.findByRole('tooltip')
    expect(failedTooltip).toHaveTextContent('檢查記錄')
    expect(failedTooltip).toHaveTextContent(
      'Apply 結束但仍有 1 項實作任務未完成'
    )
    fireEvent.mouseLeave(failedBadge)
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())

    emitApplyState({
      ...failedState,
      status: 'completed',
      message: '先前的 Apply 失敗已解決：所有實作任務已完成，等待使用者驗收',
      remainingTasks: undefined,
      agentReport: undefined,
      trace: { ...failedState.trace, spans: [] },
      checks: [
        {
          checkedAt: failedAt,
          status: 'failed',
          message: 'Apply 結束但仍有 1 項實作任務未完成',
          remainingTaskCount: 1
        },
        {
          checkedAt: passedAt,
          status: 'passed',
          message: '所有實作任務已完成，等待使用者驗收'
        }
      ]
    })

    await waitFor(() =>
      expect(trace.querySelector('.openspec-trace-badge')).toHaveTextContent('已完成')
    )
    expect(trace.querySelector('.openspec-trace-badge')).not.toHaveTextContent('失敗')
    expect(
      screen.getByText(/先前的 Apply 失敗已解決：所有實作任務已完成，等待使用者驗收/)
    ).toBeInTheDocument()
    const updatedChecks = within(trace).getByRole('region', { name: '檢查記錄' })
    expect(within(updatedChecks).getByRole('status')).toHaveTextContent(
      '最新檢查：所有實作任務已完成，等待使用者驗收'
    )
    expect(updatedChecks.querySelector(`time[datetime="${failedAt}"]`)).not.toBeNull()
    expect(updatedChecks.querySelector(`time[datetime="${passedAt}"]`)).not.toBeNull()
    const items = updatedChecks.querySelectorAll('.openspec-check-item')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveClass('status-passed')
    expect(items[1]).toHaveClass('status-failed')
    expect(items[0]).toHaveTextContent('最新')
    expect(updatedChecks.querySelectorAll('.openspec-check-latest-tag')).toHaveLength(1)
  })

  it('auto refreshes overview and current document when the main process reports file changes', async () => {
    const { mia, setOverview, emitChanged } = await renderOpenspec()
    const updatedOverview = makeOverview()
    updatedOverview.changes[0] = {
      ...updatedOverview.changes[0],
      summary: '外部更新後的摘要',
      completedTasks: 2,
      remainingTasks: [],
      status: 'complete',
      archiveBlocked: false,
      archiveBlockers: []
    }
    setOverview(updatedOverview)
    mia.api.openspec.readDocument = vi.fn(async (filePath: string) => ({
      ok: true as const,
      data: {
        ...docFor(filePath),
        content: `${docFor(filePath).content}\n外部更新內容\n`
      }
    }))
    emitChanged()
    expect(await screen.findByText('外部更新內容')).toBeInTheDocument()
    expect(await screen.findByText(/已自動重新載入更新/)).toBeInTheDocument()
    expect(screen.getAllByText('外部更新後的摘要').length).toBeGreaterThan(0)
  })

  it('shows archive summary text and copies it', async () => {
    const { mia } = await renderOpenspec()
    fireEvent.click(screen.getByRole('tab', { name: '歸檔摘要' }))
    expect(await screen.findByRole('heading', { name: '歸檔摘要：add-demo' })).toBeInTheDocument()
    expect(screen.getAllByText(/規格變更/).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: '複製歸檔摘要' }))
    await waitFor(() =>
      expect(mia.api.clipboard.writeText).toHaveBeenCalledWith(
        expect.stringContaining('# 歸檔摘要：add-demo')
      )
    )
  })
})

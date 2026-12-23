import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  OpenspecService,
  OpenSpecError,
  scanOpenSpecTasks
} from '../../src/main/openspec/service'

let temp: string
let workspace: string
let logPath: string
let responsePath: string
let validatePath: string
let originalOpenspecBin: string | undefined

const defaultList = {
  changes: [
    { name: 'add-alpha', completedTasks: 1, totalTasks: 2, status: 'in-progress' },
    { name: 'add-beta', completedTasks: 2, totalTasks: 2, status: 'complete' }
  ]
}

beforeEach(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), 'mia-openspec-'))
  workspace = path.join(temp, 'workspace')
  logPath = path.join(temp, 'openspec.log')
  responsePath = path.join(temp, 'list.json')
  validatePath = path.join(temp, 'validate.json')
  originalOpenspecBin = process.env.OPENSPEC_BIN

  const alpha = path.join(workspace, 'openspec/changes/add-alpha')
  await mkdir(path.join(alpha, 'specs/dataset-governance'), { recursive: true })
  await writeFile(path.join(alpha, 'proposal.md'), '# Proposal\n\n## Why\n\n建立安全資料治理。\n')
  await writeFile(path.join(alpha, 'design.md'), '# Design\n\n設計內容。\n')
  await writeFile(
    path.join(alpha, 'tasks.md'),
    '# Tasks\n\n- [x] 1.1 done\n- [ ] 1.2 [使用者驗收] pending\n'
  )
  await writeFile(
    path.join(alpha, 'specs/dataset-governance/spec.md'),
    '## ADDED Requirements\n\n### Requirement: 授權閘門\n\n#### Scenario: 拒絕\n'
  )
  await writeFile(
    path.join(alpha, 'acceptance-locations.json'),
    JSON.stringify({
      schema_version: 1,
      tasks: { '1.2': [{ label: '人工驗收項目', path: 'README.md' }] }
    })
  )
  const beta = path.join(workspace, 'openspec/changes/add-beta')
  await mkdir(beta, { recursive: true })
  await writeFile(path.join(beta, 'proposal.md'), '# Proposal\n\n## Why\n\n第二個 change。\n')
  await writeFile(path.join(beta, 'tasks.md'), '# Tasks\n\n- [x] 1.1 done\n- [x] 1.2 done\n')
  const archived = path.join(workspace, 'openspec/changes/archive/2026-12-01-add-old')
  await mkdir(archived, { recursive: true })
  await writeFile(path.join(archived, 'proposal.md'), '# Proposal\n\n## Why\n\n已歸檔。\n')
  await writeFile(path.join(archived, 'tasks.md'), '# Tasks\n\n- [x] 1.1 old\n')
  await mkdir(path.join(workspace, 'openspec/specs/workbench-layout'), { recursive: true })
  await writeFile(path.join(workspace, 'openspec/specs/workbench-layout/spec.md'), '# spec\n')

  await writeFile(responsePath, JSON.stringify(defaultList))
  await writeFile(
    validatePath,
    JSON.stringify({
      items: [
        { id: 'add-alpha', type: 'change', valid: true, issues: [] },
        { id: 'add-beta', type: 'change', valid: true, issues: [] }
      ]
    })
  )
  const script = path.join(temp, 'fake-openspec.js')
  const scriptContent = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, 'args=' + args.join(' ') + '\\n');
if (args[0] === 'list') {
  process.stdout.write(fs.readFileSync(${JSON.stringify(responsePath)}, 'utf8'));
  process.exit(0);
}
if (args[0] === 'validate') {
  if (args.includes('--changes')) {
    process.stdout.write(fs.readFileSync(${JSON.stringify(validatePath)}, 'utf8'));
    process.exit(0);
  }
  if (args[1] === 'add-fail') {
    process.stderr.write('validate failed\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ valid: true }));
  process.exit(0);
}
if (args[0] === 'archive') {
  if (args[1] === 'add-archive-fail') {
    process.stderr.write('archive failed\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ ok: true }));
  process.exit(0);
}
process.exit(0);
`
  await writeFile(script, scriptContent, 'utf8')
  await chmod(script, 0o755)
  process.env.OPENSPEC_BIN = script
})

afterEach(async () => {
  if (originalOpenspecBin === undefined) delete process.env.OPENSPEC_BIN
  else process.env.OPENSPEC_BIN = originalOpenspecBin
  await rm(temp, { recursive: true, force: true })
})

async function cliCalls(): Promise<string[]> {
  const text = await readFile(logPath, 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean)
}

describe('OpenspecService', () => {
  it('lists active changes, task counts, spec deltas and archived changes', async () => {
    const service = new OpenspecService(workspace)
    const overview = await service.overview()
    expect(overview.workspaceFound).toBe(true)
    expect(overview.cliAvailable).toBe(true)
    expect(overview.changes.map((change) => change.name)).toEqual(['add-alpha', 'add-beta'])
    const alpha = overview.changes[0]
    expect(alpha).toMatchObject({
      name: 'add-alpha',
      completedTasks: 1,
      totalTasks: 2,
      status: 'in-progress',
      archiveBlocked: true,
      archiveBlockers: ['tasks 尚未完成：1/2'],
      validateValid: true,
      summary: '建立安全資料治理。'
    })
    expect(alpha?.documents.map((doc) => doc.kind)).toEqual([
      'proposal',
      'design',
      'tasks',
      'spec'
    ])
    expect(alpha?.specDeltas).toEqual([
      {
        capability: 'dataset-governance',
        path: 'openspec/changes/add-alpha/specs/dataset-governance/spec.md',
        added: 1,
        modified: 0,
        removed: 0,
        renamed: 0
      }
    ])
    expect(alpha?.remainingTasks).toEqual(['1.2 [使用者驗收] pending'])
    expect(overview.archived).toHaveLength(1)
    expect(overview.archived[0]).toMatchObject({
      name: '2026-12-01-add-old',
      archived: true,
      archiveDate: '2026-12-01',
      status: 'archived'
    })
    expect(overview.specs).toEqual(['workbench-layout'])
  })

  it('flags active changes that lack valid acceptance items in archive blockers', async () => {
    await writeFile(
      path.join(workspace, 'openspec/changes/add-alpha/acceptance-locations.json'),
      JSON.stringify({ schema_version: 1, tasks: { '1.2': [] } })
    )
    const service = new OpenspecService(workspace)
    const overview = await service.overview()
    const alpha = overview.changes[0]
    expect(alpha?.archiveBlocked).toBe(true)
    expect(alpha?.archiveBlockers).toEqual([
      'tasks 尚未完成：1/2',
      '人工驗收項目尚未設定：缺少或無效的 acceptance-locations.json，需為 [使用者驗收] 任務設定至少 1 個驗收項目'
    ])
    await expect(
      service.preflightApply('add-alpha')
    ).rejects.toMatchObject({ code: 'ACCEPTANCE_ITEMS_NOT_FOUND' })
  })

  it('marks archive blockers for incomplete tasks and failed validate', async () => {
    await writeFile(
      validatePath,
      JSON.stringify({
        items: [
          {
            id: 'add-alpha',
            type: 'change',
            valid: false,
            issues: [{ message: 'bad spec issue' }]
          },
          { id: 'add-beta', type: 'change', valid: true, issues: [] }
        ]
      })
    )
    const service = new OpenspecService(workspace)
    const overview = await service.overview()
    const alpha = overview.changes[0]
    expect(alpha?.archiveBlocked).toBe(true)
    expect(alpha?.archiveBlockers).toEqual([
      'tasks 尚未完成：1/2',
      'validate 失敗：bad spec issue'
    ])
  })

  it('reads documents and rejects traversal or non-document paths', async () => {
    const service = new OpenspecService(workspace)
    const doc = await service.readDocument('openspec/changes/add-alpha/tasks.md')
    expect(doc.kind).toBe('tasks')
    expect(doc.tasks).toEqual([
      { line: 3, checked: true, text: '1.1 done', acceptance: false },
      {
        line: 4,
        checked: false,
        text: '1.2 [使用者驗收] pending',
        acceptance: true,
        locations: [{ label: '人工驗收項目', path: 'README.md' }]
      }
    ])
    await expect(service.readDocument('../README.md')).rejects.toMatchObject({
      code: 'INVALID_PATH'
    })
    await expect(service.readDocument('openspec/changes/add-alpha/missing.md')).rejects.toMatchObject({
      code: 'DOC_NOT_FOUND'
    })
    expect(scanOpenSpecTasks('```md\n- [ ] 9.1 code\n```\n- [x] 1.1 real\n')).toEqual([
      { line: 4, checked: true, text: '1.1 real', acceptance: false }
    ])
  })

  it('toggles non-acceptance tasks atomically and rejects manual toggling of acceptance tasks', async () => {
    const service = new OpenspecService(workspace)
    const initial = await service.readDocument('openspec/changes/add-alpha/tasks.md')
    await expect(
      service.toggleTask({
        change: 'add-alpha',
        line: 4,
        checked: true,
        baseHash: initial.hash
      })
    ).rejects.toMatchObject({ code: 'ACCEPTANCE_TASK_MANAGED' })
    const untouched = await readFile(
      path.join(workspace, 'openspec/changes/add-alpha/tasks.md'),
      'utf8'
    )
    expect(untouched).toContain('- [ ] 1.2 [使用者驗收] pending')

    const toggled = await service.toggleTask({
      change: 'add-alpha',
      line: 3,
      checked: false,
      baseHash: initial.hash
    })
    expect(toggled.tasks[0]?.checked).toBe(false)
    const onDisk = await readFile(
      path.join(workspace, 'openspec/changes/add-alpha/tasks.md'),
      'utf8'
    )
    expect(onDisk).toContain('- [ ] 1.1 done')
    await expect(
      service.toggleTask({
        change: 'add-alpha',
        line: 3,
        checked: true,
        baseHash: initial.hash
      })
    ).rejects.toMatchObject({ code: 'TASKS_CHANGED' })
    const cleared = await service.setAllTasks({
      change: 'add-alpha',
      checked: true,
      baseHash: toggled.hash
    })
    // Bulk complete must not check manual acceptance tasks.
    expect(cleared.tasks[0]?.checked).toBe(true)
    expect(cleared.tasks[1]?.checked).toBe(false)
    expect(cleared.tasks[1]?.acceptance).toBe(true)
  })

  it('archives only completed and validated changes', async () => {
    const service = new OpenspecService(workspace)
    await expect(service.archive('add-alpha')).rejects.toMatchObject({
      code: 'TASKS_INCOMPLETE'
    })
    await expect(service.archive('add-beta')).resolves.toMatchObject({
      ok: true,
      change: 'add-beta'
    })
    const calls = await cliCalls()
    expect(calls).toContain('args=list --json')
    expect(calls).toContain('args=validate add-beta --strict --json')
    expect(calls).toContain('args=archive add-beta --yes --json')
    await expect(service.archive('../evil')).rejects.toBeInstanceOf(OpenSpecError)
  })

  it('lists review sidecars, verifies hashes, persists decisions and invalidates changed reports', async () => {
    const reviewDir = path.join(workspace, 'openspec/reviews/a1-confound')
    await mkdir(reviewDir, { recursive: true })
    await mkdir(path.join(workspace, 'docs'), { recursive: true })
    const reportPath = path.join(workspace, 'docs/a1-report.md')
    await writeFile(reportPath, '# A1 Report\n\nFrontal warning triggered.\n')
    const specReviewDir = path.join(reviewDir, 'spec')
    await mkdir(specReviewDir, { recursive: true })
    await writeFile(
      path.join(specReviewDir, 'review.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'spec-add-alpha',
        kind: 'spec',
        title: 'add-alpha 規格變更',
        report: 'openspec/changes/add-alpha/specs/dataset-governance/spec.md',
        requiresDecision: false
      })
    )
    await writeFile(
      path.join(reviewDir, 'review.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'a1-confound-check',
        kind: 'report',
        title: 'A1 Pre-Registered Confound Check',
        summary: 'Frontal-only EEGNet above chance',
        risk: 'warning',
        report: 'docs/a1-report.md',
        branch: 'a1-eeg-confound-checks',
        commit: 'fbd7517'
      })
    )
    const acceptancePath = path.join(temp, 'acceptance.json')
    const applyStatePath = path.join(temp, 'apply-state.json')
    const reviewPath = path.join(temp, 'review-decisions.json')
    const service = new OpenspecService(workspace, acceptancePath, applyStatePath, reviewPath)
    const overview = await service.reviewOverview()
    expect(overview.workspaceFound).toBe(true)
    const specItem = overview.items.find((entry) => entry.id === 'spec-add-alpha')
    expect(specItem).toMatchObject({
      kind: 'spec',
      requiresDecision: false,
      status: 'pending',
      reportPath: 'openspec/changes/add-alpha/specs/dataset-governance/spec.md'
    })
    expect(specItem?.contentHash).toMatch(/^[0-9a-f]{64}$/)
    const item = overview.items.find((entry) => entry.id === 'a1-confound-check')
    expect(item).toMatchObject({
      id: 'a1-confound-check',
      kind: 'report',
      title: 'A1 Pre-Registered Confound Check',
      risk: 'warning',
      status: 'pending',
      reportPath: 'docs/a1-report.md',
      branch: 'a1-eeg-confound-checks',
      commit: 'fbd7517'
    })
    expect(item?.contentHash).toMatch(/^[0-9a-f]{64}$/)
    expect(overview.counts.pendingReview).toBe(1)
    // requiresDecision=false items remain reviewable but do not inflate pending review count.
    expect(overview.counts.totalPending).toBe(overview.counts.pendingReview + overview.counts.pendingAcceptance)

    const report = await service.readReviewReport({ id: 'a1-confound-check' })
    expect(report.content).toContain('Frontal warning triggered')
    expect(report.path).toBe('docs/a1-report.md')

    await expect(
      service.setReviewDecision({
        id: 'a1-confound-check',
        contentHash: '0'.repeat(64),
        decision: 'approved',
        note: '舊 hash'
      })
    ).rejects.toMatchObject({ code: 'REVIEW_CONTENT_CHANGED' })

    const decided = await service.setReviewDecision({
      id: 'a1-confound-check',
      contentHash: item?.contentHash ?? '',
      decision: 'approved',
      note: '核准揭露文字'
    })
    const approved = decided.overview.items.find((entry) => entry.id === 'a1-confound-check')
    expect(approved).toMatchObject({
      status: 'approved',
      decisionNote: '核准揭露文字'
    })
    expect(approved?.history[0]).toMatchObject({
      decision: 'approved',
      note: '核准揭露文字',
      contentHash: item?.contentHash
    })
    expect(decided.overview.counts.pendingReview).toBe(0)
    expect(await readFile(reviewPath, 'utf8')).toContain('核准揭露文字')

    // Decision survives a fresh service instance using the same state file.
    const reloaded = new OpenspecService(workspace, acceptancePath, applyStatePath, reviewPath)
    expect(
      (await reloaded.reviewOverview()).items.find((entry) => entry.id === 'a1-confound-check')
        ?.status
    ).toBe('approved')

    // Editing the report changes the content hash and reopens the decision.
    await writeFile(reportPath, '# A1 Report v2\n\nUpdated finding.\n')
    const changed = await reloaded.reviewOverview()
    const changedItem = changed.items.find((entry) => entry.id === 'a1-confound-check')
    expect(changedItem?.status).toBe('pending')
    expect(changedItem?.contentHash).not.toBe(item?.contentHash)
    expect(changed.counts.pendingReview).toBe(1)
  })

  it('ignores invalid or unsafe review sidecars', async () => {
    const reviewRoot = path.join(workspace, 'openspec/reviews')
    await mkdir(path.join(reviewRoot, 'bad'), { recursive: true })
    await writeFile(
      path.join(reviewRoot, 'bad/review.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'bad-path',
        kind: 'report',
        title: 'Bad path',
        report: '../outside.md'
      })
    )
    await writeFile(path.join(reviewRoot, 'bad/not-review.json'), '{}')
    const service = new OpenspecService(workspace)
    const overview = await service.reviewOverview()
    expect(overview.items.some((item) => item.id === 'bad-path')).toBe(false)
  })

  it('reports missing workspace cleanly', async () => {
    const service = new OpenspecService(null)
    const overview = await service.overview()
    expect(overview.workspaceFound).toBe(false)
    await expect(service.readDocument('openspec/changes/x/proposal.md')).rejects.toMatchObject({
      code: 'NO_WORKSPACE'
    })
  })
})

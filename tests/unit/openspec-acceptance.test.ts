import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OpenspecService } from '../../src/main/openspec/service'

let temp: string
let workspace: string
let acceptancePath: string
let originalOpenspecBin: string | undefined

beforeEach(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), 'mia-openspec-acceptance-'))
  workspace = path.join(temp, 'workspace')
  acceptancePath = path.join(temp, 'mia-openspec-acceptance.json')
  originalOpenspecBin = process.env.OPENSPEC_BIN

  const alpha = path.join(workspace, 'openspec/changes/add-alpha')
  await mkdir(path.join(alpha, 'specs/dataset-governance'), { recursive: true })
  await writeFile(path.join(alpha, 'proposal.md'), '# Proposal\n\n## Why\n\n建立安全資料治理。\n')
  await writeFile(path.join(alpha, 'design.md'), '# Design\n\n設計內容。\n')
  await writeFile(
    path.join(alpha, 'tasks.md'),
    '# Tasks\n\n- [x] 1.1 done\n- [x] 1.2 done\n- [ ] 6.1 [使用者驗收] 使用者審閱\n'
  )
  await writeFile(
    path.join(alpha, 'specs/dataset-governance/spec.md'),
    '## ADDED Requirements\n\n### Requirement: 授權閘門\n'
  )

  const beta = path.join(workspace, 'openspec/changes/add-beta')
  await mkdir(beta, { recursive: true })
  await writeFile(path.join(beta, 'proposal.md'), '# Proposal\n\n## Why\n\n沒有驗收任務。\n')
  await writeFile(path.join(beta, 'tasks.md'), '# Tasks\n\n- [x] 1.1 done\n')

  const archived = path.join(workspace, 'openspec/changes/archive/2026-12-01-add-old')
  await mkdir(archived, { recursive: true })
  await writeFile(path.join(archived, 'proposal.md'), '# Proposal\n\n## Why\n\n已歸檔。\n')
  await writeFile(
    path.join(archived, 'tasks.md'),
    '# Tasks\n\n- [ ] 1.1 [使用者驗收] old\n'
  )

  const script = path.join(temp, 'fake-openspec.js')
  const scriptContent = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const changesDir = ${JSON.stringify(path.join(workspace, 'openspec/changes'))};
if (args[0] === 'list') {
  const names = fs.readdirSync(changesDir).filter((name) => {
    if (name === 'archive') return false;
    try { return fs.statSync(path.join(changesDir, name)).isDirectory(); } catch { return false; }
  }).sort();
  const changes = names.map((name) => {
    const tasksPath = path.join(changesDir, name, 'tasks.md');
    const text = fs.existsSync(tasksPath) ? fs.readFileSync(tasksPath, 'utf8') : '';
    const lines = text.split(String.fromCharCode(10)).map((line) => line.trim()).filter((line) => line.startsWith('- ['));
    const completed = lines.filter((line) => line.includes('[x]') || line.includes('[X]')).length;
    const total = lines.length;
    return { name, completedTasks: completed, totalTasks: total, status: total > 0 && completed === total ? 'complete' : 'in-progress' };
  });
  process.stdout.write(JSON.stringify({ changes }));
  process.exit(0);
}
if (args[0] === 'validate') {
  if (args.includes('--changes')) {
    process.stdout.write(JSON.stringify({ items: [
      { id: 'add-alpha', type: 'change', valid: true, issues: [] },
      { id: 'add-beta', type: 'change', valid: true, issues: [] }
    ] }));
  } else {
    process.stdout.write(JSON.stringify({ valid: true }));
  }
  process.exit(0);
}
if (args[0] === 'archive') {
  if (fs.existsSync(${JSON.stringify(path.join(temp, 'fail-archive'))})) {
    process.stderr.write('archive failed\\n');
    process.exit(1);
  }
  const change = args[1];
  const archiveRoot = path.join(changesDir, 'archive');
  fs.mkdirSync(archiveRoot, { recursive: true });
  fs.renameSync(path.join(changesDir, change), path.join(archiveRoot, '2026-12-20-' + change));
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

describe('OpenspecService acceptance', () => {
  it('lists active changes with manual acceptance tasks and reports missing item sidecars as setup errors', async () => {
    const service = new OpenspecService(workspace, acceptancePath)
    const overview = await service.acceptanceOverview()
    expect(overview.workspaceFound).toBe(true)
    expect(overview.changes.map((change) => change.name)).toEqual(['add-alpha'])
    const alpha = overview.changes[0]
    expect(alpha?.documents.map((doc) => doc.name)).toEqual([
      'proposal.md',
      'design.md',
      'tasks.md',
      'spec.md'
    ])
    expect(alpha).toMatchObject({
      acceptedCount: 0,
      totalDocuments: 4,
      allDocumentsAccepted: false,
      totalItems: 0,
      acceptanceSetupError:
        '缺少或無效的 acceptance-locations.json，需為 [使用者驗收] 任務設定至少 1 個驗收項目',
      manualAcceptancePassed: false,
      archiveReady: false,
      acceptanceTask: {
        line: 5,
        checked: false,
        text: '6.1 [使用者驗收] 使用者審閱'
      }
    })
    expect(alpha?.documents.every((doc) => !doc.accepted && doc.acceptedAt === null)).toBe(true)
    expect(alpha?.archiveBlockers).toContain(
      '人工驗收項目尚未設定：缺少或無效的 acceptance-locations.json，需為 [使用者驗收] 任務設定至少 1 個驗收項目'
    )
    expect(alpha?.archiveBlockers.some((blocker) => blocker.includes('驗收文件'))).toBe(false)

    await expect(
      service.setAcceptanceItem({
        change: 'add-alpha',
        index: 0,
        path: 'src/one.ts',
        accepted: true
      })
    ).rejects.toMatchObject({ code: 'ACCEPTANCE_ITEMS_NOT_FOUND' })
    await expect(
      service.setAcceptanceItemNote({
        change: 'add-alpha',
        index: 0,
        path: 'src/one.ts',
        note: '不可驗收'
      })
    ).rejects.toMatchObject({ code: 'ACCEPTANCE_ITEMS_NOT_FOUND' })
    await expect(
      service.setDocumentAcceptance({
        change: 'add-alpha',
        path: alpha!.documents[0]!.path,
        accepted: true,
        baseHash: alpha!.documents[0]!.hash
      })
    ).rejects.toMatchObject({ code: 'ACCEPTANCE_ITEMS_NOT_FOUND' })
  })

  it('rejects archive when acceptance items are not configured even if tasks.md is checked', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await writeFile(
      path.join(alpha, 'tasks.md'),
      '# Tasks\n\n- [x] 1.1 done\n- [x] 1.2 done\n- [x] 6.1 [使用者驗收] 使用者審閱\n'
    )
    const service = new OpenspecService(workspace, acceptancePath)
    await expect(service.archive('add-alpha')).rejects.toMatchObject({
      code: 'ACCEPTANCE_ITEMS_NOT_FOUND'
    })
  })

  it('attaches item-by-item acceptance location hints from the change sidecar file', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: {
          '6.1': [
            {
              label: 'Montage 按鈕',
              path: 'src/renderer/src/modules/EegAnalysisWorkbench.tsx',
              symbol: 'Montage 電極座標',
              note: '檢查摘要與缺少座標通道'
            },
            {
              label: '後端解析',
              path: 'backend/interpretability/geometry.py',
              symbol: 'resolve_montage_positions_partial',
              line: 42,
              note: 'partial missing'
            },
            { label: '', path: '' },
            { path: 'README.md' }
          ]
        }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    const overview = await service.acceptanceOverview()
    const acceptanceTask = overview.changes[0]?.acceptanceTask
    expect(acceptanceTask?.locations).toEqual([
      {
        label: 'Montage 按鈕',
        path: 'src/renderer/src/modules/EegAnalysisWorkbench.tsx',
        symbol: 'Montage 電極座標',
        note: '檢查摘要與缺少座標通道',
        accepted: false,
        acceptedAt: null
      },
      {
        label: '後端解析',
        path: 'backend/interpretability/geometry.py',
        symbol: 'resolve_montage_positions_partial',
        line: 42,
        note: 'partial missing',
        accepted: false,
        acceptedAt: null
      },
      {
        label: 'README.md',
        path: 'README.md',
        accepted: false,
        acceptedAt: null
      }
    ])

    const tasksDoc = await service.readDocument('openspec/changes/add-alpha/tasks.md')
    const task = tasksDoc.tasks.find((item) => item.acceptance)
    expect(task?.locations).toHaveLength(3)
    expect(task?.locations?.[0]?.label).toBe('Montage 按鈕')
    const proposalDoc = await service.readDocument('openspec/changes/add-alpha/proposal.md')
    expect(proposalDoc.tasks).toEqual([])

    await writeFile(path.join(alpha, 'acceptance-locations.json'), '{ invalid json')
    const afterMalformed = await service.acceptanceOverview()
    expect(afterMalformed.changes[0]?.acceptanceTask?.locations).toBeUndefined()
    expect(afterMalformed.changes[0]?.acceptanceSetupError).toContain('acceptance-locations.json')
    expect(afterMalformed.changes[0]?.archiveReady).toBe(false)
    const tasksAfterMalformed = await service.readDocument('openspec/changes/add-alpha/tasks.md')
    expect(tasksAfterMalformed.tasks.find((item) => item.acceptance)?.locations).toBeUndefined()
  })

  it('reads only acceptance item files declared in the sidecar with safe project-relative paths', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await mkdir(path.join(workspace, 'src'), { recursive: true })
    await writeFile(
      path.join(workspace, 'src/demo.ts'),
      'export const montage = 1\nexport const done = true'
    )
    await writeFile(path.join(workspace, 'README.md'), '# Demo\n\nHello')
    await writeFile(path.join(workspace, 'secret.txt'), 'not-allowed')
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: {
          '6.1': [
            { label: '程式', path: 'src/demo.ts', symbol: 'montage' },
            { label: '說明', path: 'README.md' },
            { label: '路徑穿越', path: '../outside.txt' }
          ]
        }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    const source = await service.readAcceptanceItem({ change: 'add-alpha', path: 'src/demo.ts' })
    expect(source).toMatchObject({
      path: 'src/demo.ts',
      name: 'demo.ts',
      kind: 'source',
      lineCount: 2
    })
    expect(source.content).toContain('export const montage = 1')
    expect(source.sizeBytes).toBeGreaterThan(0)
    const markdown = await service.readAcceptanceItem({ change: 'add-alpha', path: 'README.md' })
    expect(markdown.kind).toBe('markdown')
    expect(markdown.content).toBe('# Demo\n\nHello')

    await expect(
      service.readAcceptanceItem({ change: 'add-alpha', path: 'secret.txt' })
    ).rejects.toMatchObject({ code: 'ACCEPTANCE_ITEM_NOT_FOUND' })
    await expect(
      service.readAcceptanceItem({ change: 'add-alpha', path: '../outside.txt' })
    ).rejects.toMatchObject({ code: 'INVALID_PATH' })
    await expect(
      service.readAcceptanceItem({ change: 'add-alpha', path: 'src/demo.ts/../../secret.txt' })
    ).rejects.toMatchObject({ code: 'INVALID_PATH' })

    await writeFile(
      path.join(workspace, 'src/only-in-sidecar.ts'),
      'export const missing = 1'
    )
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: { '6.1': [{ label: '缺失', path: 'src/not-created.ts' }] }
      })
    )
    await expect(
      service.readAcceptanceItem({ change: 'add-alpha', path: 'src/only-in-sidecar.ts' })
    ).rejects.toMatchObject({ code: 'ACCEPTANCE_ITEM_NOT_FOUND' })
    await expect(
      service.readAcceptanceItem({ change: 'add-alpha', path: 'src/not-created.ts' })
    ).rejects.toMatchObject({ code: 'ACCEPTANCE_ITEM_NOT_FOUND' })
  })

  it('auto-checks the acceptance task when every acceptance item passes and unchecks on revoke', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: {
          '6.1': [
            { label: '項目一', path: 'src/one.ts' },
            { label: '項目二', path: 'src/two.ts' }
          ]
        }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    const initial = await service.acceptanceOverview()
    const change = initial.changes[0]!
    expect(change).toMatchObject({
      acceptedItems: 0,
      totalItems: 2,
      allItemsAccepted: false,
      manualAcceptancePassed: false,
      archiveReady: false
    })
    expect(change.archiveBlockers[0]).toContain('2/2 項驗收項目未通過')

    const first = await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      accepted: true
    })
    expect(first).toMatchObject({
      accepted: true,
      acceptedItems: 1,
      totalItems: 2,
      allItemsAccepted: false,
      manualAcceptancePassed: false,
      archiveReady: false
    })
    expect(await readFile(path.join(alpha, 'tasks.md'), 'utf8')).toContain(
      '- [ ] 6.1 [使用者驗收]'
    )

    const second = await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 1,
      path: 'src/two.ts',
      accepted: true
    })
    expect(second).toMatchObject({
      accepted: true,
      acceptedItems: 2,
      totalItems: 2,
      allItemsAccepted: true,
      manualAcceptancePassed: true,
      archiveReady: true
    })
    const tasksAfter = await readFile(path.join(alpha, 'tasks.md'), 'utf8')
    expect(tasksAfter).toContain('- [x] 6.1 [使用者驗收]')
    const completed = second.overview.changes[0]!
    expect(completed.acceptanceTask?.checked).toBe(true)
    expect(completed.acceptanceTask?.locations?.every((item) => item.accepted)).toBe(true)
    expect(completed.manualAcceptancePassed).toBe(true)
    expect(completed.acceptedCount).toBe(0)

    const revoked = await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      accepted: false
    })
    expect(revoked).toMatchObject({
      accepted: false,
      acceptedItems: 1,
      totalItems: 2,
      allItemsAccepted: false,
      manualAcceptancePassed: false,
      archiveReady: false
    })
    expect(await readFile(path.join(alpha, 'tasks.md'), 'utf8')).toContain(
      '- [ ] 6.1 [使用者驗收]'
    )

    await expect(
      service.setAcceptanceItem({
        change: 'add-alpha',
        index: 9,
        path: 'src/one.ts',
        accepted: true
      })
    ).rejects.toMatchObject({ code: 'INVALID_ACCEPTANCE_ITEM' })
    await expect(
      service.setAcceptanceItem({
        change: 'add-alpha',
        index: 0,
        path: 'src/two.ts',
        accepted: true
      })
    ).rejects.toMatchObject({ code: 'ACCEPTANCE_ITEM_MISMATCH' })
  })

  it('accepts every pending acceptance item at once, records history and notes, and is idempotent', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: {
          '6.1': [
            { label: '項目一', path: 'src/one.ts' },
            { label: '項目二', path: 'src/two.ts' }
          ]
        }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    await service.setAcceptanceItemNote({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      note: '備註一'
    })
    const result = await service.acceptAllAcceptanceItems({ change: 'add-alpha' })
    expect(result).toMatchObject({
      change: 'add-alpha',
      acceptedIndices: [0, 1],
      acceptedItems: 2,
      totalItems: 2,
      allItemsAccepted: true,
      manualAcceptancePassed: true,
      archiveReady: true
    })
    const change = result.overview.changes.find((item) => item.name === 'add-alpha')!
    expect(change.acceptanceTask?.checked).toBe(true)
    expect(change.acceptanceTask?.locations?.every((item) => item.accepted)).toBe(true)
    expect(change.history).toHaveLength(2)
    expect(change.history.find((record) => record.index === 0)).toMatchObject({
      path: 'src/one.ts',
      label: '項目一',
      accepted: true,
      note: '備註一'
    })
    expect(await readFile(path.join(alpha, 'tasks.md'), 'utf8')).toContain(
      '- [x] 6.1 [使用者驗收]'
    )

    const again = await service.acceptAllAcceptanceItems({ change: 'add-alpha' })
    expect(again.acceptedIndices).toEqual([])
    expect(again.overview.changes[0]?.history).toHaveLength(2)

    await expect(
      service.acceptAllAcceptanceItems({ change: 'add-beta' })
    ).rejects.toMatchObject({ code: 'TASKS_NOT_FOUND' })
    await expect(
      service.acceptAllAcceptanceItems({ change: 'add-alpha' })
    ).resolves.toMatchObject({ allItemsAccepted: true })
  })

  it('persists acceptance notes and keeps previous acceptance records after passing, revoking, and reloading', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: {
          '6.1': [
            { label: '項目一', path: 'src/one.ts' },
            { label: '項目二', path: 'src/two.ts' }
          ]
        }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    const noted = await service.setAcceptanceItemNote({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      note: '第一版註記：缺少座標通道'
    })
    expect(noted.note).toBe('第一版註記：缺少座標通道')
    const notedChange = noted.overview.changes[0]!
    expect(notedChange.history).toEqual([])
    expect(notedChange.acceptanceTask?.locations?.[0]).toMatchObject({
      acceptanceNote: '第一版註記：缺少座標通道',
      acceptanceNoteUpdatedAt: expect.any(String),
      accepted: false
    })

    const firstAccept = await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      accepted: true
    })
    const afterAccept = firstAccept.overview.changes[0]!
    expect(afterAccept.history).toHaveLength(1)
    expect(afterAccept.history[0]).toMatchObject({
      kind: 'item',
      change: 'add-alpha',
      path: 'src/one.ts',
      label: '項目一',
      accepted: true,
      index: 0,
      taskKey: '6.1',
      note: '第一版註記：缺少座標通道',
      at: expect.any(String)
    })

    await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      accepted: false
    })
    await service.setAcceptanceItemNote({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      note: '第二版註記：已修正'
    })
    const secondAccept = await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      accepted: true
    })
    const history = secondAccept.overview.changes[0]!.history
    expect(history).toHaveLength(3)
    expect(history[0]).toMatchObject({
      accepted: true,
      note: '第二版註記：已修正'
    })
    expect(history[1]).toMatchObject({ accepted: false })
    expect(history[2]).toMatchObject({
      accepted: true,
      note: '第一版註記：缺少座標通道'
    })

    const reloaded = new OpenspecService(workspace, acceptancePath)
    const persisted = await reloaded.acceptanceOverview()
    const persistedChange = persisted.changes[0]!
    expect(persistedChange.acceptanceTask?.locations?.[0]).toMatchObject({
      accepted: true,
      acceptanceNote: '第二版註記：已修正'
    })
    expect(persistedChange.history).toHaveLength(3)
    expect(persistedChange.history[0]).toMatchObject({
      accepted: true,
      note: '第二版註記：已修正'
    })

    const cleared = await reloaded.setAcceptanceItemNote({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      note: ''
    })
    expect(cleared.overview.changes[0]?.acceptanceTask?.locations?.[0]).not.toHaveProperty(
      'acceptanceNote'
    )
    expect(cleared.overview.changes[0]?.history).toHaveLength(3)

    await expect(
      reloaded.setAcceptanceItemNote({
        change: 'add-alpha',
        index: 0,
        path: 'src/two.ts',
        note: '錯路徑'
      })
    ).rejects.toMatchObject({ code: 'ACCEPTANCE_ITEM_MISMATCH' })
    await expect(
      reloaded.setAcceptanceItemNote({
        change: 'add-alpha',
        index: 9,
        path: 'src/one.ts',
        note: '錯索引'
      })
    ).rejects.toMatchObject({ code: 'INVALID_ACCEPTANCE_ITEM' })
    await expect(
      reloaded.setAcceptanceItemNote({
        change: 'add-alpha',
        index: 0,
        path: 'src/one.ts',
        note: 'x'.repeat(4001)
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  })

  it('tracks document state separately but requires valid acceptance items to complete manual acceptance', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await mkdir(path.join(workspace, 'src'), { recursive: true })
    await writeFile(path.join(workspace, 'src/one.ts'), 'export const one = 1\n')
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: { '6.1': [{ label: '項目一', path: 'src/one.ts' }] }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    const overview = await service.acceptanceOverview()
    const docs = overview.changes[0]!.documents
    for (const doc of docs) {
      const result = await service.setDocumentAcceptance({
        change: 'add-alpha',
        path: doc.path,
        accepted: true,
        baseHash: doc.hash
      })
      expect(result.accepted).toBe(true)
      expect(result.manualAcceptancePassed).toBe(false)
      expect(result.archiveReady).toBe(false)
    }

    const afterDocs = await service.acceptanceOverview()
    expect(afterDocs.changes[0]).toMatchObject({
      acceptedCount: 4,
      totalDocuments: 4,
      allDocumentsAccepted: true,
      acceptedItems: 0,
      totalItems: 1,
      manualAcceptancePassed: false,
      archiveReady: false
    })
    expect(await readFile(path.join(alpha, 'tasks.md'), 'utf8')).toContain(
      '- [ ] 6.1 [使用者驗收]'
    )

    const accepted = await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      accepted: true
    })
    expect(accepted).toMatchObject({
      manualAcceptancePassed: true,
      archiveReady: true
    })
    expect(accepted.overview.changes[0]?.acceptanceTask?.checked).toBe(true)
    expect(accepted.overview.changes[0]?.archiveBlockers).toEqual([])
    expect(await readFile(path.join(alpha, 'tasks.md'), 'utf8')).toContain(
      '- [x] 6.1 [使用者驗收]'
    )

    // A fresh service instance reloads persisted document and item state by content hash.
    const reloaded = new OpenspecService(workspace, acceptancePath)
    const persisted = await reloaded.acceptanceOverview()
    expect(persisted.changes[0]).toMatchObject({
      acceptedCount: 4,
      acceptedItems: 1,
      manualAcceptancePassed: true,
      archiveReady: true
    })
    expect(persisted.changes[0]?.documents.every((doc) => doc.acceptedAt !== null)).toBe(true)
    const saved = JSON.parse(await readFile(acceptancePath, 'utf8')) as {
      workspaces: Record<string, Record<string, unknown>>
    }
    expect(Object.keys(saved.workspaces[workspace] ?? {})).toHaveLength(5)
  })

  it('invalidates document state when document content changes and rejects stale hashes', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: { '6.1': [{ label: '項目一', path: 'src/one.ts' }] }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    const overview = await service.acceptanceOverview()
    const proposal = overview.changes[0]!.documents.find((doc) => doc.name === 'proposal.md')!
    await service.setDocumentAcceptance({
      change: 'add-alpha',
      path: proposal.path,
      accepted: true,
      baseHash: proposal.hash
    })

    await writeFile(
      path.join(workspace, 'openspec/changes/add-alpha/proposal.md'),
      '# Proposal\n\n## Why\n\n內容已更新。\n'
    )
    const afterEdit = await service.acceptanceOverview()
    const edited = afterEdit.changes[0]!.documents.find((doc) => doc.name === 'proposal.md')
    expect(edited?.accepted).toBe(false)
    expect(edited?.acceptedAt).toBeNull()

    await expect(
      service.setDocumentAcceptance({
        change: 'add-alpha',
        path: proposal.path,
        accepted: true,
        baseHash: proposal.hash
      })
    ).rejects.toMatchObject({ code: 'DOC_CHANGED' })
  })

  it('rejects documents outside the change and keeps item acceptance independent of documents', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: { '6.1': [{ label: '項目一', path: 'src/one.ts' }] }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    const overview = await service.acceptanceOverview()
    const alphaChange = overview.changes[0]!
    for (const doc of alphaChange.documents) {
      await service.setDocumentAcceptance({
        change: 'add-alpha',
        path: doc.path,
        accepted: true,
        baseHash: doc.hash
      })
    }
    const accepted = await service.acceptanceOverview()
    expect(accepted.changes[0]?.manualAcceptancePassed).toBe(false)

    const proposal = alphaChange.documents.find((doc) => doc.name === 'proposal.md')!
    await expect(
      service.setDocumentAcceptance({
        change: 'add-alpha',
        path: 'openspec/changes/add-beta/proposal.md',
        accepted: true,
        baseHash: proposal.hash
      })
    ).rejects.toMatchObject({ code: 'INVALID_PATH' })

    const revoked = await service.setDocumentAcceptance({
      change: 'add-alpha',
      path: proposal.path,
      accepted: false,
      baseHash: proposal.hash
    })
    expect(revoked.manualAcceptancePassed).toBe(false)
    expect(revoked.overview.changes[0]?.acceptanceTask?.checked).toBe(false)
    const tasksOnDisk = await readFile(
      path.join(workspace, 'openspec/changes/add-alpha/tasks.md'),
      'utf8'
    )
    expect(tasksOnDisk).toContain('- [ ] 6.1 [使用者驗收]')
  })

  it('cleans up effective acceptance state while retaining the backup after archive', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: { '6.1': [{ label: '項目一', path: 'src/one.ts' }] }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      accepted: true
    })
    const archived = await service.archive('add-alpha')
    expect(archived.ok).toBe(true)
    const after = await service.acceptanceOverview()
    expect(after.changes).toEqual([])
    const saved = JSON.parse(await readFile(acceptancePath, 'utf8')) as {
      version: number
      workspaces: Record<string, Record<string, unknown>>
      itemNotes: Record<string, unknown>
      history: Record<string, unknown>
      acceptanceBackups: Record<string, Record<string, { archivedPath: string | null; archivedAt: string | null }>>
    }
    expect(saved.version).toBe(3)
    expect(Object.keys(saved.workspaces[workspace] ?? {})).toHaveLength(0)
    expect(saved.itemNotes[workspace] ?? {}).toEqual({})
    expect(saved.history[workspace] ?? []).toEqual([])
    const backup = saved.acceptanceBackups[workspace]?.['openspec/changes/add-alpha']
    expect(backup?.archivedPath).toBe('openspec/changes/archive/2026-12-20-add-alpha')
    expect(backup?.archivedAt).toEqual(expect.any(String))
  })

  it('loads version 1 and version 2 acceptance stores with legacy workspaces, notes and history', async () => {
    const probe = new OpenspecService(workspace, acceptancePath)
    const initial = await probe.acceptanceOverview()
    const proposal = initial.changes[0]!.documents.find((doc) => doc.name === 'proposal.md')!
    const itemKey = 'openspec/changes/add-alpha/tasks.md#acceptance-item:6.1:0:src/one.ts'

    await writeFile(
      acceptancePath,
      JSON.stringify({
        version: 1,
        workspaces: {
          [workspace]: {
            [proposal.path]: { hash: proposal.hash, acceptedAt: '2026-12-20T10:00:00.000Z' }
          }
        }
      })
    )
    const v1 = new OpenspecService(workspace, acceptancePath)
    const v1Overview = await v1.acceptanceOverview()
    const v1Proposal = v1Overview.changes[0]!.documents.find((doc) => doc.name === 'proposal.md')
    expect(v1Proposal).toMatchObject({
      accepted: true,
      acceptedAt: '2026-12-20T10:00:00.000Z'
    })

    await writeFile(
      acceptancePath,
      JSON.stringify({
        version: 2,
        workspaces: {
          [workspace]: {
            [proposal.path]: { hash: proposal.hash, acceptedAt: '2026-12-20T10:00:00.000Z' }
          }
        },
        itemNotes: {
          [workspace]: {
            [itemKey]: { note: '舊版註記', updatedAt: '2026-12-20T11:00:00.000Z' }
          }
        },
        history: {
          [workspace]: [
            {
              changePath: 'openspec/changes/add-alpha',
              kind: 'item',
              change: 'add-alpha',
              path: 'src/one.ts',
              label: '項目一',
              accepted: true,
              at: '2026-12-20T11:30:00.000Z',
              index: 0,
              taskKey: '6.1',
              note: '舊版註記'
            }
          ]
        }
      })
    )
    const v2 = new OpenspecService(workspace, acceptancePath)
    const v2Overview = await v2.acceptanceOverview()
    const alpha = v2Overview.changes[0]!
    expect(alpha.history).toHaveLength(1)
    expect(alpha.history[0]).toMatchObject({ change: 'add-alpha', accepted: true, note: '舊版註記' })
    expect(alpha.documents.find((doc) => doc.name === 'proposal.md')?.accepted).toBe(true)
    const records = await v2.acceptanceRecords()
    expect(records.records).toEqual([])
  })

  it('saves new snapshot backups atomically as version 3 without leaving temp files', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: { '6.1': [{ label: '項目一', path: 'src/one.ts' }] }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    await service.setAcceptanceItemNote({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      note: '快照註記'
    })
    const saved = JSON.parse(await readFile(acceptancePath, 'utf8')) as {
      version: number
      acceptanceBackups: Record<string, Record<string, Record<string, unknown>>>
    }
    expect(saved.version).toBe(3)
    expect(saved.acceptanceBackups[workspace]?.['openspec/changes/add-alpha']).toBeTruthy()
    const leftovers = (await readdir(temp)).filter((name) => name.includes('.mia-tmp'))
    expect(leftovers).toEqual([])
  })

  it('rebuilds snapshots on item and note changes, caches content and keeps fingerprints stable', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await mkdir(path.join(workspace, 'src'), { recursive: true })
    await writeFile(path.join(workspace, 'src/one.ts'), 'export const one = 1\n')
    await writeFile(path.join(workspace, 'README.md'), '# Readme\n\nSnippet\n')
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: {
          '6.1': [
            { label: '項目一', path: 'src/one.ts', symbol: 'one' },
            { label: '說明', path: 'README.md' }
          ]
        }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    const accepted = await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      accepted: true
    })
    expect(accepted.acceptedItems).toBe(1)
    const acceptedAt = accepted.overview.changes[0]!.acceptanceTask!.locations![0]!.acceptedAt

    let detail = await service.readAcceptanceRecord({ change: 'add-alpha' })
    expect(detail).toMatchObject({
      change: 'add-alpha',
      workspacePath: 'openspec/changes/add-alpha',
      acceptedItems: 1,
      totalItems: 2,
      archivedPath: null,
      archivedAt: null,
      acceptanceTask: { line: 5, checked: false, text: '6.1 [使用者驗收] 使用者審閱' }
    })
    expect(detail.items[0]).toMatchObject({
      label: '項目一',
      path: 'src/one.ts',
      accepted: true,
      acceptedAt,
      content: {
        path: 'src/one.ts',
        name: 'one.ts',
        kind: 'source',
        content: 'export const one = 1\n',
        lineCount: 2
      }
    })
    expect(detail.items[1]?.content).toBeUndefined()
    expect(detail.history).toHaveLength(1)
    expect(detail.history[0]).toMatchObject({ kind: 'item', path: 'src/one.ts', accepted: true })
    expect(detail.history[0]).not.toHaveProperty('changePath')

    await service.setAcceptanceItemNote({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      note: '註記內容'
    })
    detail = await service.readAcceptanceRecord({ change: 'add-alpha' })
    expect(detail.items[0]).toMatchObject({
      accepted: true,
      acceptedAt,
      acceptanceNote: '註記內容',
      acceptanceNoteUpdatedAt: expect.any(String)
    })
    const overviewAfterNote = await service.acceptanceOverview()
    expect(overviewAfterNote.changes[0]!.acceptanceTask!.locations![0]).toMatchObject({
      accepted: true,
      acceptedAt,
      acceptanceNote: '註記內容'
    })

    // Content captured at acceptance is reused even after the source file changes.
    await writeFile(path.join(workspace, 'src/one.ts'), 'export const one = 2\n')
    await service.setAcceptanceItemNote({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      note: '第二版註記'
    })
    detail = await service.readAcceptanceRecord({ change: 'add-alpha' })
    expect(detail.items[0]?.content?.content).toBe('export const one = 1\n')
    expect(detail.items[0]?.acceptanceNote).toBe('第二版註記')

    // Accepting a second item captures markdown content and preserves prior history.
    await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 1,
      path: 'README.md',
      accepted: true
    })
    detail = await service.readAcceptanceRecord({ change: 'add-alpha' })
    expect(detail.items[1]).toMatchObject({
      accepted: true,
      content: { kind: 'markdown', content: '# Readme\n\nSnippet\n' }
    })
    expect(detail.history).toHaveLength(2)
    expect(detail.manualAcceptancePassed).toBe(true)
    expect(detail.acceptanceTask?.checked).toBe(true)

    const reloaded = new OpenspecService(workspace, acceptancePath)
    const persisted = await reloaded.readAcceptanceRecord({ change: 'add-alpha' })
    expect(persisted.items[0]?.acceptanceNote).toBe('第二版註記')
    expect(persisted.items[0]?.content?.content).toBe('export const one = 1\n')
    expect(persisted.items[1]?.content?.kind).toBe('markdown')
  })

  it('omits unsafe item content from backups without blocking other items', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await mkdir(path.join(workspace, 'src'), { recursive: true })
    await writeFile(path.join(workspace, 'src/safe.ts'), 'export const safe = true\n')
    await writeFile(path.join(workspace, 'outside.txt'), 'outside')
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: {
          '6.1': [
            { label: '安全', path: 'src/safe.ts' },
            { label: '不安全', path: '../outside.txt' }
          ]
        }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 0,
      path: 'src/safe.ts',
      accepted: true
    })
    await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 1,
      path: '../outside.txt',
      accepted: true
    })
    const detail = await service.readAcceptanceRecord({ change: 'add-alpha' })
    expect(detail.items[0]?.content?.content).toBe('export const safe = true\n')
    expect(detail.items[1]?.accepted).toBe(true)
    expect(detail.items[1]?.content).toBeUndefined()
  })

  it('fills missing accepted item content before archive and preserves backups when archive fails', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await mkdir(path.join(workspace, 'src'), { recursive: true })
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: { '6.1': [{ label: '項目一', path: 'src/late.ts' }] }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 0,
      path: 'src/late.ts',
      accepted: true
    })
    let detail = await service.readAcceptanceRecord({ change: 'add-alpha' })
    expect(detail.items[0]?.content).toBeUndefined()

    // Make the item file available, then force the CLI archive to fail.
    await writeFile(path.join(workspace, 'src/late.ts'), 'export const late = true\n')
    await writeFile(path.join(temp, 'fail-archive'), '1')
    await expect(service.archive('add-alpha')).rejects.toMatchObject({
      code: 'ARCHIVE_FAILED'
    })
    detail = await service.readAcceptanceRecord({ change: 'add-alpha' })
    expect(detail.archivedPath).toBeNull()
    expect(detail.archivedAt).toBeNull()
    expect(detail.items[0]?.content?.content).toBe('export const late = true\n')
    const stillActive = await service.acceptanceOverview()
    expect(stillActive.changes[0]?.manualAcceptancePassed).toBe(true)
    expect(stillActive.changes[0]?.workspacePath).toBe('openspec/changes/add-alpha')

    await rm(path.join(temp, 'fail-archive'))
    const archived = await service.archive('add-alpha')
    expect(archived.ok).toBe(true)
    expect(archived.archivedPath).toBe('openspec/changes/archive/2026-12-20-add-alpha')
    detail = await service.readAcceptanceRecord({ change: 'add-alpha' })
    expect(detail.archivedPath).toBe(archived.archivedPath)
    expect(detail.archivedAt).toEqual(expect.any(String))
    expect(detail.items[0]?.content?.content).toBe('export const late = true\n')
    expect(detail.history.length).toBeGreaterThan(0)
  })

  it('lists and reads acceptance records after reload, sorts by updated time and rejects invalid queries', async () => {
    const alpha = path.join(workspace, 'openspec/changes/add-alpha')
    await mkdir(path.join(workspace, 'src'), { recursive: true })
    await writeFile(path.join(workspace, 'src/one.ts'), 'export const one = 1\n')
    await writeFile(
      path.join(alpha, 'acceptance-locations.json'),
      JSON.stringify({
        schema_version: 1,
        tasks: { '6.1': [{ label: '項目一', path: 'src/one.ts' }] }
      })
    )
    const service = new OpenspecService(workspace, acceptancePath)
    await service.setAcceptanceItemNote({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      note: '註記'
    })
    await service.setAcceptanceItem({
      change: 'add-alpha',
      index: 0,
      path: 'src/one.ts',
      accepted: true
    })
    const reloaded = new OpenspecService(workspace, acceptancePath)
    const list = await reloaded.acceptanceRecords()
    expect(list.workspaceFound).toBe(true)
    expect(list.records).toHaveLength(1)
    expect(list.records[0]).toMatchObject({
      change: 'add-alpha',
      workspacePath: 'openspec/changes/add-alpha',
      archivedPath: null,
      manualAcceptancePassed: true,
      acceptedItems: 1,
      totalItems: 1,
      recordCount: 1
    })
    const detail = await reloaded.readAcceptanceRecord({ change: 'add-alpha' })
    expect(detail.change).toBe('add-alpha')
    expect(detail.items[0]?.accepted).toBe(true)
    expect(detail.items[0]?.acceptanceNote).toBe('註記')

    // Mutating a returned detail must not mutate stored snapshots.
    detail.items[0]!.acceptanceNote = '被竄改'
    expect(
      (await reloaded.readAcceptanceRecord({ change: 'add-alpha' })).items[0]?.acceptanceNote
    ).toBe('註記')

    await expect(reloaded.readAcceptanceRecord({ change: 'add-missing' })).rejects.toMatchObject({
      code: 'ACCEPTANCE_RECORD_NOT_FOUND'
    })
    await expect(reloaded.readAcceptanceRecord({ change: '../escape' })).rejects.toMatchObject({
      code: 'INVALID_CHANGE_NAME'
    })
    await expect(reloaded.readAcceptanceRecord({ change: '' })).rejects.toMatchObject({
      code: 'INVALID_CHANGE_NAME'
    })
    await expect(
      reloaded.readAcceptanceRecord(null as unknown as { change: string })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })

    // Inject an archived record with an explicit timestamp to verify sorting.
    const saved = JSON.parse(await readFile(acceptancePath, 'utf8')) as {
      version: number
      acceptanceBackups: Record<string, Record<string, Record<string, unknown>>>
    }
    const activeBackup = saved.acceptanceBackups[workspace]!['openspec/changes/add-alpha']!
    saved.acceptanceBackups[workspace]!['openspec/changes/add-archived'] = {
      ...activeBackup,
      change: 'add-archived',
      workspacePath: 'openspec/changes/add-archived',
      archivedPath: 'openspec/changes/archive/2026-12-21-add-archived',
      archivedAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z'
    }
    activeBackup.updatedAt = '2026-12-20T00:00:00.000Z'
    await writeFile(acceptancePath, JSON.stringify(saved))
    const sorted = await new OpenspecService(workspace, acceptancePath).acceptanceRecords()
    expect(sorted.records.map((record) => record.change)).toEqual(['add-archived', 'add-alpha'])
    expect(sorted.records[0]).toMatchObject({
      archivedPath: 'openspec/changes/archive/2026-12-21-add-archived',
      archivedAt: '2026-12-21T00:00:00.000Z'
    })
    const archivedDetail = await new OpenspecService(workspace, acceptancePath).readAcceptanceRecord({
      change: 'add-archived'
    })
    expect(archivedDetail.archivedPath).toBe('openspec/changes/archive/2026-12-21-add-archived')

    const noWorkspace = new OpenspecService(null, acceptancePath)
    const missing = await noWorkspace.acceptanceRecords()
    expect(missing).toMatchObject({ workspaceRoot: null, workspaceFound: false, records: [] })
  })
})

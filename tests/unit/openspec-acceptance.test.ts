import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
  it('lists active changes that have manual acceptance tasks with all related documents', async () => {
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
      manualAcceptancePassed: false,
      archiveReady: false,
      acceptanceTask: {
        line: 5,
        checked: false,
        text: '6.1 [使用者驗收] 使用者審閱'
      }
    })
    expect(alpha?.documents.every((doc) => !doc.accepted && doc.acceptedAt === null)).toBe(true)
    expect(alpha?.archiveBlockers[0]).toContain('4/4 份驗收文件未通過')
  })

  it('accepts each document, auto-checks [使用者驗收] on the last one, and persists state', async () => {
    const service = new OpenspecService(workspace, acceptancePath)
    const overview = await service.acceptanceOverview()
    const alpha = overview.changes[0]!
    const docs = alpha.documents
    for (const doc of docs.slice(0, 3)) {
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

    const beforeLast = await service.acceptanceOverview()
    expect(beforeLast.changes[0]).toMatchObject({
      acceptedCount: 3,
      totalDocuments: 4,
      manualAcceptancePassed: false
    })
    const tasksOnDiskBefore = await readFile(
      path.join(workspace, 'openspec/changes/add-alpha/tasks.md'),
      'utf8'
    )
    expect(tasksOnDiskBefore).toContain('- [ ] 6.1 [使用者驗收]')

    const lastResult = await service.setDocumentAcceptance({
      change: 'add-alpha',
      path: docs[3]!.path,
      accepted: true,
      baseHash: docs[3]!.hash
    })
    expect(lastResult.manualAcceptancePassed).toBe(true)
    expect(lastResult.archiveReady).toBe(true)
    const finalAlpha = lastResult.overview.changes.find((change) => change.name === 'add-alpha')
    expect(finalAlpha?.acceptanceTask?.checked).toBe(true)
    expect(finalAlpha?.documents.every((doc) => doc.accepted)).toBe(true)
    expect(finalAlpha?.archiveBlockers).toEqual([])

    const tasksOnDisk = await readFile(
      path.join(workspace, 'openspec/changes/add-alpha/tasks.md'),
      'utf8'
    )
    expect(tasksOnDisk).toContain('- [x] 6.1 [使用者驗收]')

    // A fresh service instance reloads persisted acceptance by content hash.
    const reloaded = new OpenspecService(workspace, acceptancePath)
    const persisted = await reloaded.acceptanceOverview()
    expect(persisted.changes[0]).toMatchObject({
      acceptedCount: 4,
      manualAcceptancePassed: true,
      archiveReady: true
    })
    expect(persisted.changes[0]?.documents.every((doc) => doc.acceptedAt !== null)).toBe(true)
    const saved = JSON.parse(await readFile(acceptancePath, 'utf8')) as {
      workspaces: Record<string, Record<string, unknown>>
    }
    expect(Object.keys(saved.workspaces[workspace] ?? {})).toHaveLength(4)
  })

  it('invalidates acceptance when document content changes and rejects stale hashes', async () => {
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

  it('rejects documents outside the change and unchecks acceptance when revoking a document', async () => {
    const service = new OpenspecService(workspace, acceptancePath)
    const overview = await service.acceptanceOverview()
    const alpha = overview.changes[0]!
    for (const doc of alpha.documents) {
      await service.setDocumentAcceptance({
        change: 'add-alpha',
        path: doc.path,
        accepted: true,
        baseHash: doc.hash
      })
    }
    const accepted = await service.acceptanceOverview()
    expect(accepted.changes[0]?.manualAcceptancePassed).toBe(true)

    const proposal = alpha.documents.find((doc) => doc.name === 'proposal.md')!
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

  it('cleans up acceptance records after a completed change is archived', async () => {
    const service = new OpenspecService(workspace, acceptancePath)
    const overview = await service.acceptanceOverview()
    for (const doc of overview.changes[0]!.documents) {
      await service.setDocumentAcceptance({
        change: 'add-alpha',
        path: doc.path,
        accepted: true,
        baseHash: doc.hash
      })
    }
    const archived = await service.archive('add-alpha')
    expect(archived.ok).toBe(true)
    const after = await service.acceptanceOverview()
    expect(after.changes).toEqual([])
    const saved = await readFile(acceptancePath, 'utf8')
    expect(saved).not.toContain('add-alpha')
  })
})

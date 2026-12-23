import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OpenspecService } from '../../src/main/openspec/service'
import type { OpenSpecApplyState } from '../../src/shared/types'

let temp: string
let workspace: string
let tasksPath: string
let originalOpencodeBin: string | undefined

const TASKS = [
  '# Tasks',
  '',
  '- [x] 1.1 done',
  '- [ ] 1.2 implement feature',
  '- [ ] 6.1 [使用者驗收] 使用者審閱',
  ''
].join('\n')

async function writeScript(name: string, body: string): Promise<string> {
  const script = path.join(temp, name)
  await writeFile(script, `#!${process.execPath}\n${body}\n`, 'utf8')
  await chmod(script, 0o755)
  return script
}

function waitForTerminal(service: OpenspecService): Promise<OpenSpecApplyState> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Apply did not finish in time')), 8000)
    service.setApplyStateListener((state) => {
      if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled') {
        clearTimeout(timer)
        resolve(state)
      }
    })
  })
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

beforeEach(async () => {
  originalOpencodeBin = process.env.MIA_OPENCODE_BIN
  temp = await mkdtemp(path.join(os.tmpdir(), 'mia-openspec-apply-'))
  workspace = path.join(temp, 'workspace')
  tasksPath = path.join(workspace, 'openspec/changes/add-alpha/tasks.md')
  await mkdir(path.dirname(tasksPath), { recursive: true })
  await writeFile(tasksPath, TASKS, 'utf8')
  await writeFile(
    path.join(path.dirname(tasksPath), 'acceptance-locations.json'),
    JSON.stringify({
      schema_version: 1,
      tasks: { '6.1': [{ label: 'Feature 驗收', path: 'src/feature.ts' }] }
    }),
    'utf8'
  )
})

afterEach(async () => {
  if (originalOpencodeBin === undefined) delete process.env.MIA_OPENCODE_BIN
  else process.env.MIA_OPENCODE_BIN = originalOpencodeBin
  await rm(temp, { recursive: true, force: true })
})

describe('OpenspecService Apply', () => {
  it('spawns opencode run with the apply prompt, checks implementation tasks, and hands off to user acceptance', async () => {
    const logPath = path.join(temp, 'opencode.log')
    const script = await writeScript(
      'fake-opencode.js',
      `const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ cwd: process.cwd(), args }) + '\\n');
const target = ${JSON.stringify(tasksPath)};
const current = fs.readFileSync(target, 'utf8');
fs.writeFileSync(target, current.replace('- [ ] 1.2 implement feature', '- [x] 1.2 implement feature'), 'utf8');
process.exit(0);
`
    )
    process.env.MIA_OPENCODE_BIN = script
    const service = new OpenspecService(workspace)
    const terminal = waitForTerminal(service)
    const started = await service.apply('add-alpha')
    expect(started.status).toBe('running')
    expect(started.change).toBe('add-alpha')
    const final = await terminal
    expect(final.status).toBe('completed')
    expect(final.message).toBe('Apply 完成，等待使用者驗收')
    expect(final.checks).toEqual([
      {
        checkedAt: final.finishedAt,
        status: 'passed',
        message: '所有實作任務已完成，等待使用者驗收'
      }
    ])

    const log = JSON.parse((await readFile(logPath, 'utf8')).trim()) as {
      cwd: string
      args: string[]
    }
    expect(log.cwd).toBe(await realpath(workspace))
    expect(log.args.slice(0, 2)).toEqual(['run', '--auto'])
    expect(log.args).toContain('--format')
    expect(log.args[log.args.indexOf('--format') + 1]).toBe('json')
    const prompt = log.args[log.args.length - 1] ?? ''
    expect(prompt).toContain('openspec instructions apply --change add-alpha')
    expect(prompt).toContain('1.2 implement feature')
    expect(prompt).not.toContain('6.1 [使用者驗收]')
    expect(prompt).toContain('不得勾選、代勾或取消任何標示 [使用者驗收] 的 task')
    expect(prompt).toContain('交給使用者人工驗收')
    expect(prompt).toContain('acceptance-locations.json')

    const onDisk = await readFile(tasksPath, 'utf8')
    expect(onDisk).toContain('- [x] 1.2 implement feature')
    expect(onDisk).toContain('- [ ] 6.1 [使用者驗收] 使用者審閱')

    await expect(service.apply('add-alpha')).rejects.toMatchObject({
      code: 'NOTHING_TO_APPLY',
      message: '所有實作任務已完成，等待使用者驗收'
    })
  })

  it('blocks apply when the acceptance item sidecar is missing or empty', async () => {
    const sidecarPath = path.join(path.dirname(tasksPath), 'acceptance-locations.json')
    await writeFile(
      sidecarPath,
      JSON.stringify({ schema_version: 1, tasks: { '6.1': [] } }),
      'utf8'
    )
    const service = new OpenspecService(workspace)
    await expect(service.preflightApply('add-alpha')).rejects.toMatchObject({
      code: 'ACCEPTANCE_ITEMS_NOT_FOUND'
    })
    await expect(service.apply('add-alpha')).rejects.toMatchObject({
      code: 'ACCEPTANCE_ITEMS_NOT_FOUND'
    })
    await rm(sidecarPath)
    await expect(service.apply('add-alpha')).rejects.toMatchObject({
      code: 'ACCEPTANCE_ITEMS_NOT_FOUND'
    })
  })

  it('reports a failed apply state when the agent exits non-zero', async () => {
    const script = await writeScript(
      'fake-opencode-fail.js',
      `process.stderr.write('agent boom\\n'); process.exit(2);`
    )
    process.env.MIA_OPENCODE_BIN = script
    const service = new OpenspecService(workspace)
    const terminal = waitForTerminal(service)
    await service.apply('add-alpha')
    const final = await terminal
    expect(final.status).toBe('failed')
    expect(final.message).toContain('Apply 失敗（exit 2）')
    expect(final.message).toContain('agent boom')
    expect(final.checks).toHaveLength(1)
    expect(final.checks?.[0]).toMatchObject({
      checkedAt: final.finishedAt,
      status: 'failed',
      message: final.message
    })
  })

  it('parses OpenCode JSON event stream into a pipeline trace with stages and tokens', async () => {
    const script = await writeScript(
      'fake-opencode-json.js',
      `const fs = require('node:fs');
const target = ${JSON.stringify(tasksPath)};
const now = Date.now();
const sessionID = 'ses_trace123';
const emit = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
emit({ type: 'step_start', timestamp: now, sessionID, part: { id: 'prt_s1', messageID: 'msg_1', type: 'step-start' } });
emit({
  type: 'tool_use',
  timestamp: now + 50,
  sessionID,
  part: {
    id: 'prt_t1',
    type: 'tool',
    tool: 'read',
    state: {
      status: 'completed',
      input: { path: require('node:path').join(process.cwd(), 'openspec/changes/add-alpha/proposal.md') },
      time: { start: now + 10, end: now + 40 }
    }
  }
});
emit({
  type: 'step_finish',
  timestamp: now + 100,
  sessionID,
  part: {
    id: 'prt_s1',
    messageID: 'msg_1',
    type: 'step-finish',
    reason: 'tool-calls',
    tokens: { input: 100, output: 20 }
  }
});
emit({ type: 'step_start', timestamp: now + 110, sessionID, part: { id: 'prt_s2', messageID: 'msg_2', type: 'step-start' } });
emit({
  type: 'text',
  timestamp: now + 130,
  sessionID,
  part: {
    id: 'prt_txt',
    type: 'text',
    text: '已更新 tasks.md，保留人工驗收',
    time: { start: now + 120, end: now + 130 }
  }
});
emit({
  type: 'step_finish',
  timestamp: now + 140,
  sessionID,
  part: {
    id: 'prt_s2',
    messageID: 'msg_2',
    type: 'step-finish',
    reason: 'stop',
    tokens: { input: 200, output: 10 }
  }
});
const current = fs.readFileSync(target, 'utf8');
fs.writeFileSync(target, current.replace('- [ ] 1.2 implement feature', '- [x] 1.2 implement feature'), 'utf8');
process.exit(0);
`
    )
    process.env.MIA_OPENCODE_BIN = script
    const service = new OpenspecService(workspace)
    const terminal = waitForTerminal(service)
    await service.apply('add-alpha')
    const final = await terminal
    expect(final.status).toBe('completed')
    expect(final.trace.sessionId).toBe('ses_trace123')
    expect(final.trace.steps).toBe(2)
    expect(final.trace.toolCalls).toBe(1)
    expect(final.trace.tokensIn).toBe(300)
    expect(final.trace.tokensOut).toBe(30)
    expect(final.trace.spans.map((span) => span.kind)).toEqual(
      expect.arrayContaining(['session', 'step', 'tool-read', 'output', 'verify'])
    )
    const toolSpan = final.trace.spans.find((span) => span.kind === 'tool-read')
    expect(toolSpan?.detail).toBe('openspec/changes/add-alpha/proposal.md')
    expect(toolSpan?.label).toBe('read')
    expect(toolSpan?.durationMs).toBe(30)
    const outputSpan = final.trace.spans.find((span) => span.kind === 'output')
    expect(outputSpan?.detail).toContain('已更新 tasks.md')
    const verifySpan = final.trace.spans.find((span) => span.kind === 'verify')
    expect(verifySpan?.status).toBe('completed')
    expect(verifySpan?.detail).toContain('所有實作任務已完成')
    expect(final.outputTail).toContain('步驟 1 開始')
    expect(final.trace.elapsedMs).toBeGreaterThanOrEqual(0)
  })

  it('cancels a running Apply immediately and records a cancelled trace', async () => {
    const script = await writeScript(
      'fake-opencode-slow.js',
      `const sessionID = 'ses_cancel';
const emit = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
emit({ type: 'step_start', timestamp: Date.now(), sessionID, part: { id: 'prt_1', messageID: 'msg_1', type: 'step-start' } });
setInterval(() => {
  emit({
    type: 'text',
    timestamp: Date.now(),
    sessionID,
    part: { id: 'prt_keep', type: 'text', text: 'working', time: { start: Date.now(), end: Date.now() } }
  });
}, 60);
`
    )
    process.env.MIA_OPENCODE_BIN = script
    const service = new OpenspecService(workspace)
    const terminal = waitForTerminal(service)
    await service.apply('add-alpha')
    await waitFor(() => service.getApplyState().trace.toolCalls >= 0 && service.getApplyState().trace.steps >= 1)
    const cancelling = service.cancelApply()
    expect(cancelling.cancelling).toBe(true)
    expect(cancelling.message).toBe('正在取消 Apply…')
    const final = await terminal
    expect(final.status).toBe('cancelled')
    expect(final.message).toBe('Apply 已取消')
    expect(final.cancelling).toBe(false)
    expect(final.trace.spans.some((span) => span.kind === 'verify' && span.status === 'cancelled')).toBe(
      true
    )
    const tasksOnDisk = await readFile(tasksPath, 'utf8')
    expect(tasksOnDisk).toContain('- [ ] 1.2 implement feature')
    expect(service.cancelApply().status).toBe('cancelled')
  })

  it('blocks Apply when declared prerequisite changes are incomplete or missing', async () => {
    const dependentDir = path.join(workspace, 'openspec/changes/add-dependent')
    const prereqDir = path.join(workspace, 'openspec/changes/add-prereq')
    await mkdir(dependentDir, { recursive: true })
    await mkdir(prereqDir, { recursive: true })
    await writeFile(
      path.join(dependentDir, '.openspec.yaml'),
      'schema: spec-driven\nx-mia-dependsOn:\n  - add-prereq\n',
      'utf8'
    )
    await writeFile(
      path.join(dependentDir, 'tasks.md'),
      '# Tasks\n\n- [ ] 1.1 dependent task\n',
      'utf8'
    )
    const prereqTasksPath = path.join(prereqDir, 'tasks.md')
    await writeFile(prereqTasksPath, '# Tasks\n\n- [ ] 1.1 prereq task\n', 'utf8')
    const logPath = path.join(temp, 'opencode-gate.log')
    const script = await writeScript(
      'fake-opencode-gate.js',
      `const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, 'called');
if (args[0] === 'run') {
  const target = ${JSON.stringify(path.join(dependentDir, 'tasks.md'))};
  fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace('- [ ] 1.1 dependent task', '- [x] 1.1 dependent task'), 'utf8');
}
process.exit(0);
`
    )
    process.env.MIA_OPENCODE_BIN = script
    const service = new OpenspecService(workspace)

    const blocked = await service.preflightApply('add-dependent')
    expect(blocked.canApply).toBe(false)
    expect(blocked.blockers).toEqual([
      { change: 'add-prereq', reason: '尚未完成（0/1 項）' }
    ])
    await expect(service.apply('add-dependent')).rejects.toMatchObject({
      code: 'PREREQUISITE_INCOMPLETE',
      message: expect.stringContaining('add-prereq')
    })
    expect(existsSync(logPath)).toBe(false)

    await writeFile(prereqTasksPath, '# Tasks\n\n- [x] 1.1 prereq task\n', 'utf8')
    const ready = await service.preflightApply('add-dependent')
    expect(ready.canApply).toBe(true)
    expect(ready.blockers).toEqual([])
    const terminal = waitForTerminal(service)
    await service.apply('add-dependent')
    const final = await terminal
    expect(final.status).toBe('completed')
    expect(existsSync(logPath)).toBe(true)
  })

  it('treats archived prerequisite changes as satisfied', async () => {
    const dependentDir = path.join(workspace, 'openspec/changes/add-archived-dependent')
    const archivedPrereqDir = path.join(
      workspace,
      'openspec/changes/archive/2026-12-20-add-archived-prereq'
    )
    await mkdir(dependentDir, { recursive: true })
    await mkdir(archivedPrereqDir, { recursive: true })
    await writeFile(
      path.join(dependentDir, '.openspec.yaml'),
      'schema: spec-driven\nx-mia-dependsOn:\n  - add-archived-prereq\n',
      'utf8'
    )
    await writeFile(
      path.join(dependentDir, 'tasks.md'),
      '# Tasks\n\n- [ ] 1.1 dependent task\n',
      'utf8'
    )
    await writeFile(
      path.join(archivedPrereqDir, 'tasks.md'),
      '# Tasks\n\n- [x] 1.1 archived\n',
      'utf8'
    )
    const service = new OpenspecService(workspace)
    const preflight = await service.preflightApply('add-archived-dependent')
    expect(preflight.canApply).toBe(true)
    expect(preflight.blockers).toEqual([])
  })

  it('records which tasks remain and the matching Agent error in the failed state', async () => {
    const report = [
      '已完成部分任務。',
      '### 阻塞：1.2 implement feature',
      'npm test failed: expected 10 but got 12',
      ''
    ].join('\n')
    const script = await writeScript(
      'fake-opencode-report.js',
      `const now = Date.now();
const report = ${JSON.stringify(report)};
process.stdout.write(JSON.stringify({
  type: 'text',
  timestamp: now,
  sessionID: 'ses_report',
  part: { id: 'prt_report', type: 'text', text: report, time: { start: now, end: now + 10 } }
}));
process.stdout.write(String.fromCharCode(10));
process.exit(0);
`
    )
    process.env.MIA_OPENCODE_BIN = script
    const service = new OpenspecService(workspace)
    const terminal = waitForTerminal(service)
    await service.apply('add-alpha')
    const final = await terminal
    expect(final.status).toBe('failed')
    expect(final.message).toBe('Apply 結束但仍有 1 項實作任務未完成')
    expect(final.remainingTasks).toEqual([
      {
        id: '1.2',
        text: '1.2 implement feature',
        error: expect.stringContaining('expected 10 but got 12')
      }
    ])
    expect(final.remainingTasks?.[0]?.error).toContain('### 阻塞：1.2 implement feature')
    expect(final.agentReport).toContain('npm test failed: expected 10 but got 12')
  })

  it('persists the last failed Apply state and reloads it for tooltip inspection', async () => {
    const statePath = path.join(temp, 'user-data', 'mia-openspec-apply-state.json')
    const script = await writeScript(
      'fake-opencode-persist-fail.js',
      `process.stderr.write('persist fail detail\n'); process.exit(1);`
    )
    process.env.MIA_OPENCODE_BIN = script
    const service = new OpenspecService(workspace, null, statePath)
    const terminal = waitForTerminal(service)
    await service.apply('add-alpha')
    const final = await terminal
    expect(final.status).toBe('failed')
    expect(existsSync(statePath)).toBe(true)

    const reloaded = new OpenspecService(workspace, null, statePath)
    const restored = reloaded.getApplyState()
    expect(restored.status).toBe('failed')
    expect(restored.change).toBe('add-alpha')
    expect(restored.message).toBe(final.message)
    expect(restored.trace.spans).toHaveLength(final.trace.spans.length)
    expect(restored.remainingTasks?.map((task) => task.id)).toEqual(['1.2'])
    await expect(reloaded.preflightApply('add-alpha')).resolves.toMatchObject({ canApply: true })
  })

  it('enriches legacy persisted failures with remaining tasks from the workspace', async () => {
    const statePath = path.join(temp, 'legacy-apply-state.json')
    await writeFile(
      statePath,
      JSON.stringify({
        change: 'add-alpha',
        status: 'failed',
        startedAt: null,
        finishedAt: null,
        message: 'Apply 結束但仍有 1 項實作任務未完成',
        outputTail: '> 回覆：已完成部分；1.2 因測試失敗尚未勾選\n',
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
      }),
      'utf8'
    )
    const service = new OpenspecService(workspace, null, statePath)
    const restored = service.getApplyState()
    expect(restored.remainingTasks).toEqual([
      {
        id: '1.2',
        text: '1.2 implement feature',
        error: expect.stringContaining('1.2 因測試失敗尚未勾選')
      }
    ])
    expect(restored.agentReport).toContain('1.2 因測試失敗尚未勾選')
    expect(restored.checks?.length).toBeGreaterThanOrEqual(2)
    expect(restored.checks?.[0]).toMatchObject({
      status: 'failed',
      message: 'Apply 結束但仍有 1 項實作任務未完成'
    })
    expect(restored.checks?.at(-1)).toMatchObject({
      status: 'failed',
      message: '目前仍有 1 項實作任務未完成',
      remainingTaskCount: 1
    })
  })

  it('rechecks persisted failures and shows the latest resolved result when tasks are complete', async () => {
    const statePath = path.join(temp, 'user-data', 'mia-openspec-apply-state.json')
    const failedAt = new Date(Date.now() - 60_000).toISOString()
    await mkdir(path.dirname(statePath), { recursive: true })
    await writeFile(
      statePath,
      JSON.stringify({
        change: 'add-alpha',
        status: 'failed',
        startedAt: '2026-12-20T17:42:46.209Z',
        finishedAt: failedAt,
        message: 'Apply 結束但仍有 1 項實作任務未完成',
        outputTail: '',
        cancelling: false,
        trace: {
          sessionId: 'ses_stale',
          model: null,
          spans: [],
          steps: 0,
          toolCalls: 0,
          tokensIn: 0,
          tokensOut: 0,
          elapsedMs: 0
        },
        remainingTasks: [{ id: '1.2', text: '1.2 implement feature' }],
        agentReport: '阻塞：1.2 尚未完成'
      }),
      'utf8'
    )
    const service = new OpenspecService(workspace, null, statePath)
    const initial = service.getApplyState()
    expect(initial.status).toBe('failed')
    expect(initial.checks?.[0]).toMatchObject({
      checkedAt: failedAt,
      status: 'failed',
      message: 'Apply 結束但仍有 1 項實作任務未完成',
      remainingTaskCount: 1
    })
    expect(initial.checks?.at(-1)).toMatchObject({
      status: 'failed',
      message: '目前仍有 1 項實作任務未完成',
      remainingTaskCount: 1
    })
    expect(initial.checks?.length).toBe(2)
    expect(existsSync(statePath)).toBe(true)

    // Re-reading without workspace changes must not add duplicate records.
    expect(service.getApplyState().checks?.length).toBe(2)

    await writeFile(
      tasksPath,
      TASKS.replace('- [ ] 1.2 implement feature', '- [x] 1.2 implement feature'),
      'utf8'
    )
    const resolved = service.getApplyState()
    expect(resolved.status).toBe('completed')
    expect(resolved.message).toBe(
      '先前的 Apply 失敗已解決：所有實作任務已完成，等待使用者驗收'
    )
    expect(resolved.remainingTasks).toBeUndefined()
    expect(resolved.agentReport).toBeUndefined()
    expect(resolved.trace.spans).toEqual([])
    expect(resolved.checks).toHaveLength(3)
    expect(resolved.checks?.[0]).toMatchObject({
      checkedAt: failedAt,
      status: 'failed'
    })
    expect(resolved.checks?.[2]).toMatchObject({
      status: 'passed',
      message: '所有實作任務已完成，等待使用者驗收'
    })
    expect(Date.parse(resolved.checks?.[2]?.checkedAt ?? '')).toBeGreaterThan(
      Date.parse(failedAt)
    )
    expect(existsSync(statePath)).toBe(false)
  })

  it('reports a clear error when the OpenCode CLI is missing', async () => {
    process.env.MIA_OPENCODE_BIN = path.join(temp, 'missing-opencode')
    const service = new OpenspecService(workspace)
    await expect(service.apply('add-alpha')).rejects.toMatchObject({
      code: 'OPENCODE_NOT_FOUND'
    })
  })
})

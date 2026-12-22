import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createIpcHandlers, type IpcHandlerDeps } from '../../src/main/ipc-handlers'
import { PyTorchService } from '../../src/main/pytorch/service'
import { createMiaBridge } from '../../src/preload/bridge'
import { INVOKE_CHANNELS, IPC } from '../../src/shared/channels'
import type { Result } from '../../src/shared/types'

function makeService() {
  const root = mkdtempSync(join(tmpdir(), 'mia-pytorch-ipc-'))
  const modelsRoot = join(root, 'models')
  const modelDir = join(modelsRoot, 'demo')
  mkdirSync(modelDir, { recursive: true })
  writeFileSync(
    join(modelDir, 'model.json'),
    JSON.stringify({ schemaVersion: 1, id: 'demo', name: 'Demo', framework: 'pytorch', source: 'model.py' })
  )
  writeFileSync(join(modelDir, 'model.py'), 'import torch\n')
  const pickThemeFile = vi.fn(async () => null)
  const service = new PyTorchService({
    modelsRoot,
    workspaceRoot: root,
    pickThemeFile,
    cacheDir: join(root, 'analysis-cache')
  })
  return { service, pickThemeFile, modelsRoot }
}

describe('PyTorch preload bridge', () => {
  it('exposes overview/source, cached analysis, editing and backend workbench operations on allowlisted channels', async () => {
    const calls: Array<{ channel: string; args: unknown[] }> = []
    const api = createMiaBridge({
      invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
        calls.push({ channel, args })
        return { ok: true, data: channel === IPC.pytorchImportTheme ? null : { ok: true } }
      }),
      on: () => () => {},
      getPathForFile: () => ''
    })
    expect(Object.isFrozen(api.pytorch)).toBe(true)
    expect(Object.keys(api.pytorch).sort()).toEqual([
      'analyzeSource',
      'comparisonReport',
      'evaluateModel',
      'getSource',
      'importTheme',
      'listEvaluations',
      'listTrainingJobs',
      'overview',
      'saveSource',
      'submitTraining',
      'workbenchContext'
    ])
    expect(INVOKE_CHANNELS).toEqual(
      expect.arrayContaining([
        IPC.pytorchOverview,
        IPC.pytorchGetSource,
        IPC.pytorchImportTheme,
        IPC.pytorchAnalyzeSource,
        IPC.pytorchSaveSource,
        IPC.pytorchWorkbenchContext,
        IPC.pytorchSubmitTraining,
        IPC.pytorchListTrainingJobs,
        IPC.pytorchEvaluateModel,
        IPC.pytorchListEvaluations,
        IPC.pytorchComparisonReport
      ])
    )
    await api.pytorch.overview()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchOverview, args: [] })
    await api.pytorch.overview(true)
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchOverview, args: [true] })
    await api.pytorch.getSource('demo')
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchGetSource, args: ['demo'] })
    const theme = await api.pytorch.importTheme()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchImportTheme, args: [] })
    expect(theme).toEqual({ ok: true, data: null })
    await api.pytorch.analyzeSource('demo', 'a'.repeat(64))
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAnalyzeSource, args: ['demo', 'a'.repeat(64)] })
    await api.pytorch.analyzeSource('demo')
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAnalyzeSource, args: ['demo'] })
    await api.pytorch.saveSource({ modelId: 'demo', content: 'x', expectedSha256: 'a'.repeat(64) })
    expect(calls.at(-1)?.channel).toBe(IPC.pytorchSaveSource)
    await api.pytorch.workbenchContext()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchWorkbenchContext, args: [] })
    await api.pytorch.submitTraining({
      modelId: 'demo',
      version: '0.1.0',
      source: 'class M: pass',
      config: {
        datasetId: 'eegmmidb',
        version: '1.0.0',
        epochs: 1,
        batchSize: 8,
        learningRate: 0.001,
        seed: 42,
        maxFilesPerSubject: 2,
        maxEpochsPerRecording: 2,
        f1: 4,
        d: 1,
        f2: 8,
        kernelLength: 16,
        dropout: 0.25
      }
    })
    expect(calls.at(-1)?.channel).toBe(IPC.pytorchSubmitTraining)
    await api.pytorch.listTrainingJobs()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchListTrainingJobs, args: [] })
    await api.pytorch.evaluateModel({ jobId: 'PTJOB-0001', datasetId: 'eegmmidb', version: '1.0.0' })
    expect(calls.at(-1)?.channel).toBe(IPC.pytorchEvaluateModel)
    await api.pytorch.listEvaluations()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchListEvaluations, args: [] })
    await api.pytorch.comparisonReport()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchComparisonReport, args: [] })
  })
})

describe('PyTorch IPC handlers', () => {
  it('validates arguments and delegates to the PyTorch service', async () => {
    const { service } = makeService()
    const handlers = createIpcHandlers({ pytorchService: service } as unknown as IpcHandlerDeps)
    const overview = (await handlers[IPC.pytorchOverview]!()) as Result<{ models: Array<{ id: string }> }>
    expect(overview.ok).toBe(true)
    if (overview.ok) expect(overview.data.models.map((model) => model.id)).toEqual(['demo'])
    const badRefresh = (await handlers[IPC.pytorchOverview]!('yes')) as Result<never>
    expect(badRefresh.ok).toBe(false)
    if (!badRefresh.ok) expect(badRefresh.error.code).toBe('VALIDATION_ERROR')

    const source = (await handlers[IPC.pytorchGetSource]!('demo')) as Result<{ content: string }>
    expect(source.ok).toBe(true)
    if (source.ok) expect(source.data.content).toBe('import torch\n')

    for (const bad of ['../x', '', 42, 'a/b']) {
      const res = (await handlers[IPC.pytorchGetSource]!(bad)) as Result<never>
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('VALIDATION_ERROR')
    }
    const imported = (await handlers[IPC.pytorchImportTheme]!()) as Result<null>
    expect(imported).toEqual({ ok: true, data: null })
  })

  it('analyzes with persistent cache, saves edited source atomically and validates workbench IPC arguments', async () => {
    const { service } = makeService()
    const handlers = createIpcHandlers({ pytorchService: service } as unknown as IpcHandlerDeps)
    const first = (await handlers[IPC.pytorchAnalyzeSource]!('demo')) as Result<{
      cacheHit: boolean
      blockCount: number
      sourceSha256: string
    }>
    expect(first.ok).toBe(true)
    if (first.ok) {
      expect(first.data.cacheHit).toBe(false)
      expect(first.data.blockCount).toBeGreaterThan(0)
    }
    const second = (await handlers[IPC.pytorchAnalyzeSource]!('demo')) as Result<{ cacheHit: boolean }>
    expect(second.ok).toBe(true)
    if (second.ok) expect(second.data.cacheHit).toBe(true)
    const badSha = (await handlers[IPC.pytorchAnalyzeSource]!('demo', 'nope')) as Result<never>
    expect(badSha.ok).toBe(false)
    if (!badSha.ok) expect(badSha.error.code).toBe('VALIDATION_ERROR')

    const source = service.getSource('demo')
    const saved = (await handlers[IPC.pytorchSaveSource]!({
      modelId: 'demo',
      content: 'import torch\nimport torch.nn as nn\n\nclass Demo(nn.Module):\n    def forward(self, x):\n        return x\n',
      expectedSha256: source.sha256
    })) as Result<{ source: { content: string; sha256: string } }>
    expect(saved.ok).toBe(true)
    if (saved.ok) expect(saved.data.source.content).toContain('class Demo(nn.Module)')
    const stale = (await handlers[IPC.pytorchSaveSource]!({
      modelId: 'demo',
      content: 'x',
      expectedSha256: source.sha256
    })) as Result<never>
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.error.code).toBe('SOURCE_CONFLICT')
    expect((await handlers[IPC.pytorchSubmitTraining]!('bad') as Result<never>).ok).toBe(false)
    expect((await handlers[IPC.pytorchEvaluateModel]!('bad') as Result<never>).ok).toBe(false)
  })

  it('returns PYTORCH_UNAVAILABLE when the service is not configured', async () => {
    const handlers = createIpcHandlers({} as unknown as IpcHandlerDeps)
    for (const result of [
      (await handlers[IPC.pytorchOverview]!()) as Result<never>,
      (await handlers[IPC.pytorchGetSource]!('demo')) as Result<never>,
      (await handlers[IPC.pytorchImportTheme]!()) as Result<never>,
      (await handlers[IPC.pytorchAnalyzeSource]!('demo')) as Result<never>,
      (await handlers[IPC.pytorchSaveSource]!({ modelId: 'demo', content: 'x', expectedSha256: 'a'.repeat(64) })) as Result<never>,
      (await handlers[IPC.pytorchWorkbenchContext]!()) as Result<never>,
      (await handlers[IPC.pytorchSubmitTraining]!({})) as Result<never>,
      (await handlers[IPC.pytorchListTrainingJobs]!()) as Result<never>,
      (await handlers[IPC.pytorchEvaluateModel]!({})) as Result<never>,
      (await handlers[IPC.pytorchListEvaluations]!()) as Result<never>,
      (await handlers[IPC.pytorchComparisonReport]!()) as Result<never>,
    ]) {
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('PYTORCH_UNAVAILABLE')
    }
  })
})

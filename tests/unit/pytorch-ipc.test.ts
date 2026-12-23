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
      'adaptModel',
      'analyzeSource',
      'automationContext',
      'benchmarkModel',
      'checkAutomationQuality',
      'checkAutomationTriggers',
      'comparisonReport',
      'confirmModelTrustPolicy',
      'createModelLifecycleVersion',
      'evaluateAutomation',
      'evaluateModel',
      'explainBlock',
      'exportModel',
      'getLocalLlmConfig',
      'getSource',
      'importTheme',
      'interpretabilityForJob',
      'listEvaluations',
      'listTrainingJobs',
      'modelCards',
      'modelLifecycleVersions',
      'modelTrustAudit',
      'modelTrustPolicy',
      'overview',
      'promoteAutomation',
      'recordAutomationProvenance',
      'reloadAutomation',
      'resumeTraining',
      'rollbackAutomation',
      'runAutomationHpo',
      'saveLocalLlmConfig',
      'saveSource',
      'submitExperiment',
      'submitTraining',
      'transitionModelLifecycleVersion',
      'verifyAutomationProvenance',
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
        IPC.pytorchSubmitExperiment,
        IPC.pytorchListTrainingJobs,
        IPC.pytorchEvaluateModel,
        IPC.pytorchListEvaluations,
        IPC.pytorchComparisonReport,
        IPC.pytorchInterpretability,
        IPC.pytorchModelTrustPolicy,
        IPC.pytorchConfirmModelTrustPolicy,
        IPC.pytorchModelCards,
        IPC.pytorchModelTrustAudit,
        IPC.pytorchModelLifecycleVersions,
        IPC.pytorchCreateModelLifecycleVersion,
        IPC.pytorchTransitionModelLifecycleVersion,
        IPC.pytorchAutomationContext,
        IPC.pytorchAutomationRecordProvenance,
        IPC.pytorchAutomationVerifyProvenance,
        IPC.pytorchAutomationQuality,
        IPC.pytorchAutomationRunHpo,
        IPC.pytorchAutomationEvaluate,
        IPC.pytorchAutomationPromote,
        IPC.pytorchAutomationReload,
        IPC.pytorchAutomationRollback,
        IPC.pytorchAutomationCheckTriggers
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
    await api.pytorch.interpretabilityForJob('PTJOB-0001')
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchInterpretability, args: ['PTJOB-0001'] })
    await api.pytorch.evaluateModel({ jobId: 'PTJOB-0001', datasetId: 'eegmmidb', version: '1.0.0' })
    expect(calls.at(-1)?.channel).toBe(IPC.pytorchEvaluateModel)
    await api.pytorch.listEvaluations()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchListEvaluations, args: [] })
    await api.pytorch.comparisonReport()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchComparisonReport, args: [] })
    await api.pytorch.modelTrustPolicy()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchModelTrustPolicy, args: [] })
    await api.pytorch.confirmModelTrustPolicy({
      baselineModelId: 'eegnet',
      baselineEvidenceSha256: 'a'.repeat(64),
      confirmedBy: 'reviewer',
      confirmedAt: '2026-12-23T00:00:00Z'
    })
    expect(calls.at(-1)?.channel).toBe(IPC.pytorchConfirmModelTrustPolicy)
    await api.pytorch.modelCards()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchModelCards, args: [] })
    await api.pytorch.modelTrustAudit(10)
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchModelTrustAudit, args: [10] })
    const experimentInput = { jobId: 'PTJOB-0001', kind: 'multi_seed' as const, seeds: [42, 43] }
    await api.pytorch.submitExperiment(experimentInput)
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchSubmitExperiment, args: [experimentInput] })
    await api.pytorch.modelLifecycleVersions()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchModelLifecycleVersions, args: [] })
    const createInput = {
      jobId: 'PTJOB-0001',
      evaluationId: 'PTEVAL-0001',
      intendedUse: '研究用途',
      actor: 'reviewer'
    }
    await api.pytorch.createModelLifecycleVersion(createInput)
    expect(calls.at(-1)).toEqual({
      channel: IPC.pytorchCreateModelLifecycleVersion,
      args: [createInput]
    })
    const transitionInput = { toStatus: 'reviewed' as const, actor: 'reviewer', reason: '審閱' }
    await api.pytorch.transitionModelLifecycleVersion('PTMVER-0001', transitionInput)
    expect(calls.at(-1)).toEqual({
      channel: IPC.pytorchTransitionModelLifecycleVersion,
      args: ['PTMVER-0001', transitionInput]
    })
    await api.pytorch.automationContext()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAutomationContext, args: [] })
    const provenanceInput = { datasetId: 'eegmmidb', version: '1.0.0', holdoutSubjects: ['S004'] }
    await api.pytorch.recordAutomationProvenance(provenanceInput)
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAutomationRecordProvenance, args: [provenanceInput] })
    const verifyInput = { datasetId: 'eegmmidb', version: '1.0.0', manifestSha256: 'a'.repeat(64) }
    await api.pytorch.verifyAutomationProvenance(verifyInput)
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAutomationVerifyProvenance, args: [verifyInput] })
    const qualityInput = { jobId: 'PTJOB-0001', iqrK: 3 }
    await api.pytorch.checkAutomationQuality(qualityInput)
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAutomationQuality, args: [qualityInput] })
    const hpoInput = { jobId: 'PTJOB-0001', parameterSpace: { dropout: [0.1, 0.25] }, maxTrials: 2, stages: 2, epochsPerStage: [1, 1] }
    await api.pytorch.runAutomationHpo(hpoInput)
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAutomationRunHpo, args: [hpoInput] })
    const evalInput = { jobId: 'PTJOB-0001', gatePolicy: { requireBaselineWin: false } }
    await api.pytorch.evaluateAutomation(evalInput)
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAutomationEvaluate, args: [evalInput] })
    const promoteInput = { evaluationId: 'PTEVAL-0001', autoReload: false }
    await api.pytorch.promoteAutomation(promoteInput)
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAutomationPromote, args: [promoteInput] })
    await api.pytorch.reloadAutomation({ operator: 'reviewer' })
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAutomationReload, args: [{ operator: 'reviewer' }] })
    await api.pytorch.reloadAutomation()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAutomationReload, args: [] })
    await api.pytorch.rollbackAutomation({ operator: 'reviewer' })
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAutomationRollback, args: [{ operator: 'reviewer' }] })
    await api.pytorch.rollbackAutomation()
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAutomationRollback, args: [] })
    const triggerInput = { jobId: 'PTJOB-0001', autoSubmit: true }
    await api.pytorch.checkAutomationTriggers(triggerInput)
    expect(calls.at(-1)).toEqual({ channel: IPC.pytorchAutomationCheckTriggers, args: [triggerInput] })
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
    expect((await handlers[IPC.pytorchSubmitExperiment]!('bad') as Result<never>).ok).toBe(false)
    expect((await handlers[IPC.pytorchEvaluateModel]!('bad') as Result<never>).ok).toBe(false)
    expect((await handlers[IPC.pytorchCreateModelLifecycleVersion]!('bad') as Result<never>).ok).toBe(false)
    expect(
      (await handlers[IPC.pytorchTransitionModelLifecycleVersion]!('bad', {}) as Result<never>).ok
    ).toBe(false)
    expect(
      (await handlers[IPC.pytorchTransitionModelLifecycleVersion]!('PTMVER-0001', 'bad') as Result<never>)
        .ok
    ).toBe(false)
    for (const channel of [
      IPC.pytorchAutomationRecordProvenance,
      IPC.pytorchAutomationVerifyProvenance,
      IPC.pytorchAutomationQuality,
      IPC.pytorchAutomationRunHpo,
      IPC.pytorchAutomationEvaluate,
      IPC.pytorchAutomationPromote,
      IPC.pytorchAutomationReload,
      IPC.pytorchAutomationRollback,
      IPC.pytorchAutomationCheckTriggers
    ]) {
      const res = (await handlers[channel]!('bad') as Result<never>)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('VALIDATION_ERROR')
    }
    const automationContext = (await handlers[IPC.pytorchAutomationContext]!() as Result<never>)
    expect(automationContext.ok).toBe(false)
    if (!automationContext.ok) expect(automationContext.error.code).toBe('BACKEND_NOT_CONFIGURED')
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
      (await handlers[IPC.pytorchSubmitExperiment]!({ jobId: 'PTJOB-0001', kind: 'multi_seed' })) as Result<never>,
      (await handlers[IPC.pytorchModelLifecycleVersions]!()) as Result<never>,
      (await handlers[IPC.pytorchCreateModelLifecycleVersion]!({ jobId: 'PTJOB-0001' })) as Result<never>,
      (await handlers[IPC.pytorchTransitionModelLifecycleVersion]!('PTMVER-0001', {})) as Result<never>,
      (await handlers[IPC.pytorchAutomationContext]!()) as Result<never>,
      (await handlers[IPC.pytorchAutomationRecordProvenance]!({ datasetId: 'eegmmidb', version: '1.0.0' })) as Result<never>,
      (await handlers[IPC.pytorchAutomationVerifyProvenance]!({ datasetId: 'eegmmidb', version: '1.0.0' })) as Result<never>,
      (await handlers[IPC.pytorchAutomationQuality]!({ datasetId: 'eegmmidb', version: '1.0.0' })) as Result<never>,
      (await handlers[IPC.pytorchAutomationRunHpo]!({ jobId: 'PTJOB-0001' })) as Result<never>,
      (await handlers[IPC.pytorchAutomationEvaluate]!({ jobId: 'PTJOB-0001' })) as Result<never>,
      (await handlers[IPC.pytorchAutomationPromote]!({ evaluationId: 'PTEVAL-0001' })) as Result<never>,
      (await handlers[IPC.pytorchAutomationReload]!({})) as Result<never>,
      (await handlers[IPC.pytorchAutomationRollback]!({})) as Result<never>,
      (await handlers[IPC.pytorchAutomationCheckTriggers]!({ jobId: 'PTJOB-0001' })) as Result<never>
    ]) {
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('PYTORCH_UNAVAILABLE')
    }
  })
})

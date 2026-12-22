import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  loadVsCodeThemeFile,
  PyTorchService,
  PyTorchServiceError,
  resolvePyTorchPaths
} from '../../src/main/pytorch/service'

function makeWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'mia-pytorch-'))
  const modelsRoot = join(root, 'models')
  mkdirSync(modelsRoot, { recursive: true })
  return { root, modelsRoot }
}

function writeModel(
  root: string,
  modelsRoot: string,
  id: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {}
): void {
  const dir = join(modelsRoot, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'model.json'), JSON.stringify({ schemaVersion: 1, id, name: id, framework: 'pytorch', ...manifest }))
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content)
  }
}

describe('PyTorchService', () => {
  it('reads the checked-in EEGNet model catalog and source', () => {
    const root = join(__dirname, '..', '..')
    const service = new PyTorchService({ modelsRoot: join(root, 'models'), workspaceRoot: root })
    const overview = service.overview()
    expect(overview.modelsRoot).toBe(join(root, 'models'))
    expect(overview.warnings).toEqual([])
    expect(overview.models.map((model) => model.id)).toEqual(['eegnet'])
    const model = overview.models[0]!
    expect(model.name).toBe('EEGNet')
    expect(model.framework).toBe('pytorch')
    expect(model.sourcePath).toBe('backend/training/eegnet.py')
    expect(model.entryClass).toBe('EEGNet')
    expect(model.records.map((record) => record.id)).toEqual(['baseline-v1', 'smoke-real'])
    expect(model.latestRecordId).toBe('baseline-v1')
    expect(model.inputs[0]).toMatchObject({ name: 'x', dtype: 'float32' })

    const source = service.getSource('eegnet')
    expect(source.path).toBe('backend/training/eegnet.py')
    expect(source.language).toBe('python')
    expect(source.content).toContain('class EEGNet(nn.Module)')
    expect(source.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(source.lineCount).toBe(source.content.split('\n').length - (source.content.endsWith('\n') ? 1 : 0))
  })

  it('scans multiple models, resolves model-relative sources, sorts records and reports warnings', () => {
    const { root, modelsRoot } = makeWorkspace()
    writeModel(
      root,
      modelsRoot,
      'alpha',
      {
        name: 'Alpha Net',
        version: '1.2.0',
        summary: 'first model',
        source: 'model.py',
        inputs: ['x', { name: 'mask', shape: [1, 64] }],
        recordsFile: 'records.json'
      },
      {
        'model.py': 'import torch\n',
        'records.json': JSON.stringify({
          schemaVersion: 1,
          records: [
            { id: 'r1', title: 'Old run', status: 'completed', createdAt: '2026-01-01T00:00:00Z' },
            { id: 'r2', title: 'New run', status: 'evaluated', createdAt: '2026-02-01T00:00:00Z' },
            { id: 'r3', title: 'Weird', status: 'unknown-status', createdAt: '2026-03-01T00:00:00Z' }
          ]
        })
      }
    )
    writeModel(
      root,
      modelsRoot,
      'broken',
      { framework: 'tensorflow', name: 'Broken' },
      { 'model.py': 'x = 1\n' }
    )
    // Hidden folder and folder without model.json are ignored.
    mkdirSync(join(modelsRoot, '.hidden'), { recursive: true })
    mkdirSync(join(modelsRoot, 'no-manifest'), { recursive: true })

    const service = new PyTorchService({ modelsRoot, workspaceRoot: root })
    const overview = service.overview()
    expect(overview.models.map((model) => model.id)).toEqual(['alpha'])
    expect(overview.warnings.some((warning) => warning.includes('broken') && warning.includes('framework'))).toBe(true)
    const model = overview.models[0]!
    expect(model.summary).toBe('first model')
    expect(model.inputs).toEqual([
      { name: 'x', shape: '' },
      { name: 'mask', shape: '[1, 64]' }
    ])
    expect(model.records.map((record) => record.id)).toEqual(['r3', 'r2', 'r1'])
    expect(model.records[0]?.status).toBe('draft')
    expect(model.warnings.some((warning) => warning.includes('unknown-status'))).toBe(true)
    expect(model.latestRecordId).toBe('r3')
    expect(service.getSource('alpha').content).toContain('import torch')
  })

  it('rejects unsafe model ids, missing models and path traversal sources', () => {
    const { root, modelsRoot } = makeWorkspace()
    writeModel(root, modelsRoot, 'escape', { source: '/etc/passwd' }, {})
    writeModel(root, modelsRoot, 'missing', { source: 'missing.py' }, {})
    const service = new PyTorchService({ modelsRoot, workspaceRoot: root })
    const overview = service.overview()
    expect(overview.models).toEqual([])
    expect(overview.warnings.some((warning) => warning.includes('絕對路徑'))).toBe(true)
    expect(overview.warnings.some((warning) => warning.includes('找不到模型原始碼'))).toBe(true)
    expect(() => service.getSource('../escape')).toThrowError(PyTorchServiceError)
    try {
      service.getSource('nope')
    } catch (err) {
      expect((err as PyTorchServiceError).code).toBe('MODEL_NOT_FOUND')
    }
  })

  it('blocks symlinked sources escaping the workspace', () => {
    const { root, modelsRoot } = makeWorkspace()
    const outside = mkdtempSync(join(tmpdir(), 'mia-outside-'))
    writeFileSync(join(outside, 'secret.py'), 'print("secret")\n')
    const dir = join(modelsRoot, 'link')
    mkdirSync(dir, { recursive: true })
    symlinkSync(join(outside, 'secret.py'), join(dir, 'linked.py'))
    writeFileSync(join(dir, 'model.json'), JSON.stringify({ schemaVersion: 1, id: 'link', framework: 'pytorch', source: 'linked.py' }))
    const service = new PyTorchService({ modelsRoot, workspaceRoot: root })
    const overview = service.overview()
    expect(overview.models).toEqual([])
    expect(overview.warnings.some((warning) => warning.includes('超出允許目錄'))).toBe(true)
  })

  it('resolves models root from env, workspace or packaged resources', () => {
    const { root } = makeWorkspace()
    const resolved = resolvePyTorchPaths({ env: {}, workspaceRoot: root })
    expect(resolved.modelsRoot).toBe(join(root, 'models'))
    const envResolved = resolvePyTorchPaths({
      env: { MIA_PYTORCH_MODELS_ROOT: join(root, 'custom-models') },
      workspaceRoot: root
    })
    expect(envResolved.modelsRoot).toBe(join(root, 'custom-models'))
  })
})

describe('PyTorchService analysis cache, editing and backend transport', () => {
  it('persists tooltip analysis by source SHA-256 and reuses it across service instances', () => {
    const { root, modelsRoot } = makeWorkspace()
    const cacheDir = join(root, 'cache')
    writeModel(
      root,
      modelsRoot,
      'demo',
      { name: 'Demo', version: '0.1.0', entryClass: 'Demo' },
      {
        'model.py': 'import torch\nimport torch.nn as nn\n\nclass Demo(nn.Module):\n    def __init__(self):\n        super().__init__()\n        self.fc = nn.Linear(4, 2)\n\n    def forward(self, x):\n        return self.fc(x)\n'
      }
    )
    const service = new PyTorchService({ modelsRoot, workspaceRoot: root, cacheDir })
    const source = service.getSource('demo')
    const first = service.analyzeSource('demo', source.sha256)
    expect(first.cacheHit).toBe(false)
    expect(first.sourceSha256).toBe(source.sha256)
    expect(first.blockCount).toBeGreaterThan(3)
    expect(first.blocks.some((block) => block.kind === 'class' && block.name === 'Demo')).toBe(true)
    expect(first.blocks.some((block) => block.kind === 'method' && block.name === 'forward')).toBe(true)
    expect(first.blocks.some((block) => block.apis.includes('nn.Linear'))).toBe(true)
    expect(first.lineToBlockId[9]).toBeTruthy()
    expect(existsSync(join(cacheDir, `${source.sha256}.json`))).toBe(true)

    const reopened = new PyTorchService({ modelsRoot, workspaceRoot: root, cacheDir })
    const second = reopened.analyzeSource('demo', source.sha256)
    expect(second.cacheHit).toBe(true)
    expect(second.generatedAt).toBe(first.generatedAt)
    expect(second.blocks.length).toBe(first.blocks.length)

    expect(() => service.analyzeSource('demo', 'f'.repeat(64))).toThrowError(/已變更/)
    try {
      service.analyzeSource('missing')
    } catch (err) {
      expect((err as PyTorchServiceError).code).toBe('MODEL_NOT_FOUND')
    }
  })

  it('saves edited source atomically only when the expected hash matches and never lets content escape', () => {
    const { root, modelsRoot } = makeWorkspace()
    const cacheDir = join(root, 'cache')
    writeModel(root, modelsRoot, 'demo', { name: 'Demo' }, { 'model.py': 'import torch\n' })
    const service = new PyTorchService({ modelsRoot, workspaceRoot: root, cacheDir })
    const before = service.getSource('demo')
    const edited = 'import torch\nimport torch.nn as nn\n\nclass Demo(nn.Module):\n    def forward(self, x):\n        return x\n'
    const saved = service.saveSource({ modelId: 'demo', content: edited, expectedSha256: before.sha256 })
    expect(saved.source.content).toBe(edited)
    expect(saved.source.sha256).not.toBe(before.sha256)
    expect(service.getSource('demo').content).toBe(edited)
    expect(saved.savedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    expect(() => service.saveSource({ modelId: 'demo', content: 'changed', expectedSha256: before.sha256 })).toThrowError(
      /已被其他程式修改/
    )
    expect(() => service.saveSource({ modelId: '../x', content: edited, expectedSha256: before.sha256 })).toThrowError(
      /不合法的模型 id/
    )
    expect(() => service.saveSource({ modelId: 'demo', content: '  ', expectedSha256: saved.source.sha256 })).toThrowError(
      /不可為空/
    )
  })

  it('returns an unconfigured context without a backend and validates backend workbench responses', async () => {
    const { root, modelsRoot } = makeWorkspace()
    writeModel(root, modelsRoot, 'demo', { name: 'Demo' }, { 'model.py': 'import torch\n' })
    const unconfigured = new PyTorchService({ modelsRoot, workspaceRoot: root, cacheDir: join(root, 'cache') })
    const context = await unconfigured.getWorkbenchContext()
    expect(context.backendConfigured).toBe(false)
    expect(context.backendError).toContain('遠端後端')
    expect(context.jobs).toEqual([])
    await expect(unconfigured.submitTraining({} as never)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })

    const requests: Array<{ method: string; pathname: string; body?: unknown }> = []
    const configured = new PyTorchService({
      modelsRoot,
      workspaceRoot: root,
      cacheDir: join(root, 'cache'),
      backend: {
        isConfigured: () => true,
        requestJson: async (method, pathname, body) => {
          requests.push({ method, pathname, body })
          if (pathname.endsWith('/workbench/context')) {
            return {
              generatedAt: '2026-12-22T00:00:00Z',
              datasets: [{ id: 'eegmmidb', version: '1.0.0', subjects: ['S001'] }],
              jobs: [{ id: 'PTJOB-0001' }],
              evaluations: [],
              comparison: { totalEvaluations: 0, evaluations: [], ranking: [], insights: [], recommendations: [] }
            }
          }
          if (pathname.endsWith('/training-jobs')) return { job: { id: 'PTJOB-0002', status: 'queued' } }
          if (pathname.endsWith('/evaluations')) return { report: { id: 'PTEVAL-0001', status: 'completed' } }
          return { jobs: [], evaluations: [], comparison: {} }
        }
      }
    })
    const configuredContext = await configured.getWorkbenchContext()
    expect(configuredContext.backendConfigured).toBe(true)
    expect(configuredContext.datasets[0]?.id).toBe('eegmmidb')
    const job = await configured.submitTraining({
      modelId: 'demo',
      version: '0.1.0',
      source: 'import torch\n',
      config: {
        datasetId: 'eegmmidb',
        version: '1.0.0',
        epochs: 2,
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
    expect(job.id).toBe('PTJOB-0002')
    expect(requests.at(-1)).toMatchObject({ method: 'POST', pathname: '/api/v1/pytorch/workbench/training-jobs' })
    const report = await configured.evaluateModel({ jobId: 'PTJOB-0002', datasetId: 'eegmmidb', version: '1.0.0' })
    expect(report.id).toBe('PTEVAL-0001')
    await expect(configured.evaluateModel({ jobId: 'bad', datasetId: 'eegmmidb', version: '1.0.0' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    })
    await expect(configured.submitTraining({ modelId: 'demo', version: '0.1.0', source: 'x', config: {} as never })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    })
  })
})

describe('VS Code theme file loading', () => {
  it('loads JSONC themes and merges relative include chains', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mia-theme-'))
    writeFileSync(
      join(dir, 'base.json'),
      `{
        // base colors
        "name": "Base Theme",
        "type": "dark",
        "colors": { "editor.background": "#101010", "editor.foreground": "#eeeeee", },
        "tokenColors": [
          { "scope": "comment", "settings": { "foreground": "#ff0000", "fontStyle": "italic" }, },
        ],
      }`
    )
    const child = join(dir, 'child.jsonc')
    writeFileSync(
      child,
      `{
        "include": "./base.json",
        "name": "Child Theme",
        "colors": { "editor.background": "#000000", "editorLineNumber.foreground": "#777777" },
        "tokenColors": [
          { "scope": "keyword", "settings": { "foreground": "#00ff00" } }
        ]
      }`
    )
    const loaded = loadVsCodeThemeFile(child)
    expect(loaded.name).toBe('Child Theme')
    expect(loaded.type).toBe('dark')
    const colors = loaded.raw.colors as Record<string, string>
    expect(colors['editor.background']).toBe('#000000')
    expect(colors['editorLineNumber.foreground']).toBe('#777777')
    const tokenColors = loaded.raw.tokenColors as Array<{ scope: string }>
    expect(tokenColors).toHaveLength(1)
    expect(tokenColors[0]?.scope).toBe('keyword')
  })

  it('reports structured errors for invalid or circular themes and only invokes picker on demand', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mia-theme-err-'))
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, '{ not json')
    expect(() => loadVsCodeThemeFile(bad)).toThrowError(/JSON 格式無效/)
    const missing = join(dir, 'missing.json')
    expect(() => loadVsCodeThemeFile(missing)).toThrowError(/找不到主題檔案/)

    const cycleA = join(dir, 'a.json')
    const cycleB = join(dir, 'b.json')
    writeFileSync(cycleA, JSON.stringify({ include: './b.json', name: 'A', type: 'dark' }))
    writeFileSync(cycleB, JSON.stringify({ include: './a.json', name: 'B', type: 'dark' }))
    expect(() => loadVsCodeThemeFile(cycleA)).toThrowError(/循環參照/)

    const { root, modelsRoot } = makeWorkspace()
    const pick = vi.fn(async () => bad)
    const service = new PyTorchService({ modelsRoot, workspaceRoot: root, pickThemeFile: pick })
    await expect(service.importTheme()).rejects.toMatchObject({ code: 'THEME_INVALID' })
    expect(pick).toHaveBeenCalledTimes(1)
    const cancelled = new PyTorchService({ modelsRoot, workspaceRoot: root, pickThemeFile: async () => null })
    await expect(cancelled.importTheme()).resolves.toBeNull()
  })
})

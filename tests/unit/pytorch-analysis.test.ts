import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  PYTORCH_ANALYZER_VERSION,
  analyzePyTorchSource
} from '../../src/shared/pytorch-analysis'

const ROOT = join(__dirname, '..', '..')
const eegnetSource = readFileSync(join(ROOT, 'backend', 'training', 'eegnet.py'), 'utf8')

describe('PyTorch source analyzer', () => {
  it('analyzes the checked-in EEGNet into nested explanatory blocks with per-line tooltip mapping', () => {
    const result = analyzePyTorchSource(eegnetSource)
    expect(result.analyzerVersion).toBe(PYTORCH_ANALYZER_VERSION)
    expect(result.lineCount).toBeGreaterThan(50)
    expect(result.warnings).toEqual([])

    const classBlock = result.blocks.find((block) => block.kind === 'class' && block.name === 'EEGNet')
    expect(classBlock).toBeDefined()
    expect(classBlock?.category).toBe('model')
    expect(classBlock?.summary).toContain('nn.Module')
    expect(classBlock?.purpose).toContain('state_dict')
    expect(classBlock?.lineStart).toBe(9)
    expect(classBlock?.lineEnd).toBeGreaterThanOrEqual(50)

    const initBlock = result.blocks.find((block) => block.kind === 'method' && block.name === '__init__')
    expect(initBlock?.parentId).toBe(classBlock?.id)
    expect(initBlock?.summary).toContain('EEGNet')
    expect(initBlock?.design).toContain('super().__init__')
    expect(initBlock?.design).toContain('nn.Sequential')
    expect(initBlock?.design).toContain('nn.Linear')
    expect(initBlock?.design).toContain('kernel_length')

    const forwardBlock = result.blocks.find((block) => block.kind === 'method' && block.name === 'forward')
    expect(forwardBlock?.category).toBe('forward')
    expect(forwardBlock?.summary).toContain('forward')
    expect(forwardBlock?.design).toContain('self.block1')
    expect(forwardBlock?.design).toContain('self.block2')
    expect(forwardBlock?.design).toContain('flatten')

    const block1 = result.blocks.find((block) => block.kind === 'statement' && block.name === 'block1')
    expect(block1).toBeDefined()
    expect(block1?.apis).toEqual(expect.arrayContaining(['nn.Sequential', 'nn.Conv2d', 'nn.BatchNorm2d', 'nn.ELU', 'nn.AvgPool2d', 'nn.Dropout']))
    expect(block1?.summary).toContain('nn.Sequential')
    expect(block1?.summary).toContain('Conv2d')
    expect(block1?.design).toContain('時間卷積')
    expect(block1?.design).toContain('深度卷積')
    expect(block1?.design).toContain('groups=F1')
    expect(block1?.watches.join(' ')).toContain('model.eval()')

    const block2 = result.blocks.find((block) => block.kind === 'statement' && block.name === 'block2')
    expect(block2?.design).toContain('可分離卷積')
    expect(block2?.design).toContain('AvgPool2d((1, 8))')
    expect(block2?.watches.join(' ')).toContain('F1 * D')

    const pooled = result.blocks.find((block) => block.kind === 'statement' && block.name === 'pooled_samples')
    expect(pooled?.title).toContain('pooled_samples')
    expect(pooled?.summary).toContain('池化')
    expect(pooled?.watches.join(' ')).toContain('AvgPool2d')

    const classifier = result.blocks.find((block) => block.kind === 'statement' && block.name === 'classifier')
    expect(classifier?.title).toContain('分類頭')
    expect(classifier?.summary).toContain('logits')
    expect(classifier?.watches.join(' ')).toContain('CrossEntropyLoss')

    const builder = result.blocks.find((block) => block.kind === 'function' && block.name === 'build_eegnet')
    expect(builder?.category).toBe('builder')
    expect(builder?.summary).toContain('config')

    // Per-line mapping chooses the most specific (smallest) explanatory block.
    const lineOfBlock1Conv = eegnetSource.split('\n').findIndex((line) => line.includes('nn.Conv2d(1, F1')) + 1
    const lineOfForward = eegnetSource.split('\n').findIndex((line) => line.includes('def forward')) + 1
    const lineOfImport = eegnetSource.split('\n').findIndex((line) => line.startsWith('import torch')) + 1
    const lineOfDocstring = 1
    const lineOfReturnClassBlock = eegnetSource.split('\n').findIndex((line) => line.includes('return self.classifier(x)')) + 1
    expect(result.lineToBlockId[lineOfBlock1Conv]).toBe(block1?.id)
    expect(result.lineToBlockId[lineOfForward]).toBe(forwardBlock?.id)
    expect(result.lineToBlockId[lineOfImport]).toContain('import')
    expect(result.lineToBlockId[lineOfDocstring]).toBe(result.blocks[0]?.id)
    const returnBlock = result.blocks.find((block) => block.id === result.lineToBlockId[lineOfReturnClassBlock])
    expect(returnBlock?.title).toContain('回傳')
    expect(returnBlock?.parentId).toBe(forwardBlock?.id)

    expect(result.apiUsage.find((item) => item.name === 'nn.Conv2d')?.count).toBe(4)
    expect(result.apiUsage.find((item) => item.name === 'nn.BatchNorm2d')?.count).toBe(3)
    expect(result.blocks.every((block) => block.summary.length > 0 && block.purpose.length > 0 && block.design.length > 0)).toBe(true)
  })

  it('handles control blocks, decorators, factories and multi-line signatures', () => {
    const source = `from __future__ import annotations\n\nimport torch\nimport torch.nn as nn\n\n\nclass Demo(nn.Module):\n    def __init__(self, *, samples: int = 512, kernel_length: int = 64) -> None:\n        super().__init__()\n        kernel_length = min(kernel_length, max(3, samples // 2))\n        if kernel_length % 2 == 0:\n            kernel_length -= 1\n        if kernel_length < 3:\n            kernel_length = 3\n        self.conv = nn.Conv2d(1, 4, (1, kernel_length), padding=(0, kernel_length // 2), bias=False)\n\n    @torch.no_grad()\n    def forward(self, x: torch.Tensor) -> torch.Tensor:\n        with torch.no_grad():\n            y = self.conv(x)\n        return y.flatten(start_dim=1)\n`
    const result = analyzePyTorchSource(source)
    expect(result.warnings).toEqual([])
    const evenCheck = result.blocks.find((block) => block.kind === 'control' && block.title.includes('奇數'))
    expect(evenCheck?.summary).toContain('卷積')
    expect(evenCheck?.design).toContain('輸出長度')
    const minCheck = result.blocks.find((block) => block.kind === 'control' && block.title.includes('最小卷積核'))
    expect(minCheck).toBeDefined()
    expect(result.blocks.some((block) => block.apis.includes('torch.no_grad'))).toBe(true)
    const forward = result.blocks.find((block) => block.kind === 'method' && block.name === 'forward')
    expect(forward).toBeDefined()
    const lineOfDecorator = source.split('\n').findIndex((line) => line.includes('@torch.no_grad')) + 1
    expect(result.lineToBlockId[lineOfDecorator]).toBe(forward?.id)
  })

  it('reports structural warnings for incomplete or risky Python source', () => {
    const missingForward = analyzePyTorchSource('import torch\nimport torch.nn as nn\n\nclass Incomplete(nn.Module):\n    def __init__(self):\n        self.fc = nn.Linear(4, 2)\n')
    expect(missingForward.warnings.some((warning) => warning.includes('缺少 forward()'))).toBe(true)
    expect(missingForward.blocks.find((block) => block.kind === 'method' && block.name === '__init__')?.watches.join(' ')).toContain('super().__init__()')
    expect(missingForward.blocks.find((block) => block.kind === 'class')?.design).toBeTruthy()

    const noModule = analyzePyTorchSource('class Plain:\n    pass\n')
    expect(noModule.warnings.some((warning) => warning.includes('nn.Module'))).toBe(true)

    const unclosed = analyzePyTorchSource('import torch\nx = (1 +\n')
    expect(unclosed.warnings.some((warning) => warning.includes('未閉合'))).toBe(true)

    const risky = analyzePyTorchSource('import os\nimport torch.nn as nn\n\nclass M(nn.Module):\n\tdef forward(self, x):\n\t\treturn eval("os.system(\'id\')")\n')
    expect(risky.warnings.some((warning) => warning.includes('Tab'))).toBe(true)
    expect(risky.warnings.some((warning) => warning.includes('動態執行'))).toBe(true)
  })

  it('is deterministic for identical source so tooltip analysis can be cached by SHA-256', () => {
    const first = analyzePyTorchSource(eegnetSource)
    const second = analyzePyTorchSource(eegnetSource)
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
    const edited = analyzePyTorchSource(eegnetSource.replace('dropout: float = 0.25', 'dropout: float = 0.1'))
    expect(JSON.stringify(edited)).not.toBe(JSON.stringify(first))
    expect(edited.blocks.some((block) => block.summary.includes('nn.Sequential'))).toBe(true)
  })
})

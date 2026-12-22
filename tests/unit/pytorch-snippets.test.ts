import { describe, expect, it } from 'vitest'
import {
  PYTORCH_SNIPPETS,
  PYTORCH_SNIPPET_CATEGORY_LABELS,
  filterPyTorchSnippets,
  insertPyTorchSnippet
} from '../../src/renderer/src/lib/pytorch-snippets'

describe('PyTorch snippets catalog', () => {
  it('contains unique snippets covering layers, model structure, training and inference', () => {
    expect(PYTORCH_SNIPPETS.length).toBeGreaterThanOrEqual(10)
    const ids = PYTORCH_SNIPPETS.map((snippet) => snippet.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const snippet of PYTORCH_SNIPPETS) {
      expect(snippet.title.trim()).not.toBe('')
      expect(snippet.summary.trim()).not.toBe('')
      expect(snippet.code.trim()).not.toBe('')
      expect(PYTORCH_SNIPPET_CATEGORY_LABELS[snippet.category]).toBeTruthy()
    }
    const categories = new Set(PYTORCH_SNIPPETS.map((snippet) => snippet.category))
    expect(categories).toEqual(new Set(['layer', 'model', 'training', 'inference']))
    expect(PYTORCH_SNIPPETS.some((snippet) => snippet.code.includes('nn.Conv2d'))).toBe(true)
    expect(PYTORCH_SNIPPETS.some((snippet) => snippet.code.includes('weights_only=True'))).toBe(true)
  })

  it('filters snippets by title, summary, category, keywords and code (all terms must match)', () => {
    expect(filterPyTorchSnippets('')).toHaveLength(PYTORCH_SNIPPETS.length)
    expect(filterPyTorchSnippets('  ')).toHaveLength(PYTORCH_SNIPPETS.length)
    expect(filterPyTorchSnippets('batchnorm').map((snippet) => snippet.id)).toContain('batchnorm2d')
    expect(filterPyTorchSnippets('batchnorm').map((snippet) => snippet.id)).toEqual(
      expect.arrayContaining(['batchnorm2d', 'sequential-block'])
    )
    expect(filterPyTorchSnippets('normalization').map((snippet) => snippet.id)).toContain('batchnorm2d')
    expect(filterPyTorchSnippets('深度卷積').map((snippet) => snippet.id)).toEqual(['conv2d-depthwise'])
    expect(filterPyTorchSnippets('training loss').map((snippet) => snippet.id)).toEqual(['training-step'])
    expect(filterPyTorchSnippets('推論 no_grad').map((snippet) => snippet.id)).toEqual(['eval-loop'])
    expect(filterPyTorchSnippets('weights_only 載入').map((snippet) => snippet.id)).toEqual(['checkpoint-load'])
    expect(filterPyTorchSnippets('conv2d padding').length).toBeGreaterThanOrEqual(1)
    expect(filterPyTorchSnippets('definitely-no-such-snippet')).toEqual([])
  })

  it('inserts snippets at the caret, inherits indentation for continuation lines and replaces selections', () => {
    const multi = 'self.block = nn.Sequential(\n    nn.Conv2d(1, 4, (1, 3)),\n    nn.ELU(),\n)'
    const indented = 'class M(nn.Module):\n    def __init__(self):\n        pass\n'
    const lineStart = indented.indexOf('        pass')
    const atIndentedLine = insertPyTorchSnippet(indented, lineStart + 8, lineStart + 8, multi)
    expect(atIndentedLine.value).toContain(
      '        self.block = nn.Sequential(\n            nn.Conv2d(1, 4, (1, 3)),\n            nn.ELU(),\n        )pass'
    )
    expect(atIndentedLine.cursor).toBe(atIndentedLine.value.indexOf('pass'))

    const atEnd = insertPyTorchSnippet('import torch\n', 13, 13, 'nn.ELU(),')
    expect(atEnd.value).toBe('import torch\nnn.ELU(),')
    expect(atEnd.cursor).toBe(atEnd.value.length)

    const replaced = insertPyTorchSnippet('before REPLACE after', 7, 14, 'self.classifier = nn.Linear(8, 2)')
    expect(replaced.value).toBe('before self.classifier = nn.Linear(8, 2) after')
    expect(replaced.cursor).toBe('before self.classifier = nn.Linear(8, 2)'.length)

    // Out-of-range selections are clamped rather than corrupting the draft.
    const clamped = insertPyTorchSnippet('abc', 99, -5, 'X')
    expect(clamped.value).toBe('X')
    expect(clamped.cursor).toBe(1)
  })
})

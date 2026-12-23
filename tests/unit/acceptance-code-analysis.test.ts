import { describe, expect, it } from 'vitest'
import { analyzeAcceptanceCode, languageForAcceptanceFile } from '../../src/shared/acceptance-code-analysis'

describe('acceptance code block analysis', () => {
  it('detects language from the file name', () => {
    expect(languageForAcceptanceFile('src/demo.ts')).toBe('typescript')
    expect(languageForAcceptanceFile('component.tsx')).toBe('typescript')
    expect(languageForAcceptanceFile('backend/service.py')).toBe('python')
    expect(languageForAcceptanceFile('README.md')).toBe('text')
  })

  it('analyzes TypeScript declarations, nested functions and control blocks', () => {
    const source = [
      "import { create } from 'zustand'",
      "import type { DemoType } from './types'",
      '',
      '// 驗收記錄狀態',
      'export interface DemoState {',
      '  count: number',
      '  load(): Promise<void>',
      '}',
      '',
      'export const useDemoStore = create<DemoState>((set, get) => {',
      '  const fetchThing = async (id: string): Promise<void> => {',
      '    if (!id) return',
      '    try {',
      '      await load(id)',
      '    } catch (err) {',
      '      set({ error: String(err) })',
      '    }',
      '  }',
      '  return { count: 0, load: () => fetchThing("x") }',
      '})'
    ].join('\n')
    const analysis = analyzeAcceptanceCode(source, 'src/demo.ts')
    expect(analysis.language).toBe('typescript')
    expect(analysis.lineCount).toBe(20)
    const names = analysis.blocks.map((block) => `${block.kind}:${block.name}`)
    expect(names).toContain('import:import')
    expect(names).toContain('interface:DemoState')
    expect(names).toContain('function:useDemoStore')
    expect(names).toContain('function:fetchThing')
    expect(names).toContain('control:if')
    expect(names).toContain('control:try')

    const iface = analysis.blocks.find((block) => block.kind === 'interface' && block.name === 'DemoState')!
    expect(iface.title).toBe('介面 DemoState')
    expect(iface.summary).toContain('驗收記錄狀態')
    expect(iface.lineStart).toBe(4)
    expect(iface.lineEnd).toBe(8)
    expect(iface.summary).toBeTruthy()

    const store = analysis.blocks.find((block) => block.name === 'useDemoStore')!
    expect(store.kind).toBe('function')
    expect(store.title).toContain('useDemoStore')
    const fetchBlock = analysis.blocks.find((block) => block.name === 'fetchThing')!
    expect(fetchBlock.title).toContain('非同步函式')
    expect(fetchBlock.design).toContain('async')
    expect(fetchBlock.parentId).toBe(store.id)
    expect(fetchBlock.depth).toBeGreaterThan(store.depth)
    const ifBlock = analysis.blocks.find((block) => block.kind === 'control' && block.name === 'if')!
    expect(ifBlock.parentId).toBe(fetchBlock.id)
    expect(ifBlock.watches.length).toBeGreaterThan(0)
    expect(analysis.lineToBlockId[12]).toBe(ifBlock.id)
    expect(analysis.lineToBlockId[11]).toBe(fetchBlock.id)
    expect(analysis.lineToBlockId[5]).toBe(iface.id)
    expect(analysis.lineToBlockId[1]).toBeDefined()
    expect(analysis.blocks[0]?.kind).toBe('module')
  })

  it('analyzes Python classes, methods and indentation blocks', () => {
    const source = [
      '# 示範模組',
      'import os',
      'from pathlib import Path',
      '',
      'class Demo:',
      '    """示範類別"""',
      '    def run(self, items):',
      '        for item in items:',
      '            if item:',
      '                return item',
      '        return None'
    ].join('\n')
    const analysis = analyzeAcceptanceCode(source, 'backend/demo.py')
    expect(analysis.language).toBe('python')
    expect(analysis.blocks.find((block) => block.kind === 'import')).toBeTruthy()
    const klass = analysis.blocks.find((block) => block.kind === 'class')!
    expect(klass.name).toBe('Demo')
    expect(klass.summary).toContain('示範類別')
    const method = analysis.blocks.find((block) => block.kind === 'method')!
    expect(method.name).toBe('run')
    expect(method.parentId).toBe(klass.id)
    const loop = analysis.blocks.find((block) => block.kind === 'control' && block.name === 'for')!
    expect(loop.parentId).toBe(method.id)
    const condition = analysis.blocks.find((block) => block.kind === 'control' && block.name === 'if')!
    expect(condition.parentId).toBe(loop.id)
    expect(condition.watches.length).toBeGreaterThan(0)
    expect(analysis.lineToBlockId[10]).toBe(condition.id)
    expect(analysis.lineToBlockId[8]).toBe(loop.id)
  })

  it('treats callback arrows inside const initializers as variables rather than functions', () => {
    const source = [
      'const selected = records.find((item) => item.id === id) ?? null',
      'const fetchItem = async (id: string) => {',
      '  if (!id) return null',
      '  return id',
      '}'
    ].join('\n')
    const analysis = analyzeAcceptanceCode(source, 'src/helper.ts')
    expect(analysis.blocks.find((block) => block.name === 'selected')?.kind).toBe('variable')
    expect(analysis.blocks.find((block) => block.name === 'fetchItem')?.kind).toBe('function')
    expect(analysis.blocks.find((block) => block.name === 'fetchItem')?.title).toContain('非同步')
  })

  it('falls back to a file overview for unsupported content', () => {
    const analysis = analyzeAcceptanceCode('plain text contents', 'notes.txt')
    expect(analysis.warnings).toEqual([])
    expect(analysis.blocks).toHaveLength(1)
    expect(analysis.blocks[0]?.kind).toBe('module')
    expect(analysis.lineToBlockId[1]).toBe(analysis.blocks[0]?.id)
  })
})

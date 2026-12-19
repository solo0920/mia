import { describe, expect, it, vi } from 'vitest'
import { buildContextMenuTemplate } from '../../src/main/context-menu'

function makeActions() {
  return { inspect: vi.fn(), reload: vi.fn() }
}

describe('buildContextMenuTemplate', () => {
  it('always includes Inspect Element and Reload, wired to the click coordinates', () => {
    const actions = makeActions()
    const items = buildContextMenuTemplate({ x: 123, y: 456 }, actions)
    const labels = items.map((i) => i.label ?? `<${i.type ?? i.role}>`)
    expect(labels).toContain('Inspect Element')
    expect(labels).toContain('Reload')
    const inspect = items.find((i) => i.label === 'Inspect Element')
    const reload = items.find((i) => i.label === 'Reload')
    inspect?.click?.()
    expect(actions.inspect).toHaveBeenCalledTimes(1)
    expect(actions.inspect).toHaveBeenCalledWith(123, 456)
    reload?.click?.()
    expect(actions.reload).toHaveBeenCalledTimes(1)
  })

  it('adds input editing roles for editable elements', () => {
    const actions = makeActions()
    const items = buildContextMenuTemplate(
      {
        x: 10,
        y: 20,
        isEditable: true,
        editFlags: { canCut: true, canCopy: false, canPaste: true, canSelectAll: true }
      },
      actions
    )
    const byRole = Object.fromEntries(items.filter((i) => i.role).map((i) => [i.role, i]))
    expect(Object.keys(byRole).sort()).toEqual(['copy', 'cut', 'paste', 'selectAll'])
    expect(byRole.cut.enabled).toBe(true)
    expect(byRole.copy.enabled).toBe(false)
    expect(byRole.paste.enabled).toBe(true)
    expect(byRole.selectAll.enabled).toBe(true)
    expect(byRole.cut.label).toBe('剪下')
    expect(byRole.paste.label).toBe('貼上')
  })

  it('offers Copy for selected text outside inputs and skips edit roles otherwise', () => {
    const withSelection = buildContextMenuTemplate({ x: 1, y: 2, selectionText: 'hello' }, makeActions())
    expect(withSelection.some((i) => i.role === 'copy' && i.enabled)).toBe(true)
    const plain = buildContextMenuTemplate({ x: 1, y: 2, selectionText: '   ' }, makeActions())
    expect(plain.some((i) => i.role === 'copy')).toBe(false)
    expect(plain.filter((i) => i.type === 'separator')).toHaveLength(0)
  })
})

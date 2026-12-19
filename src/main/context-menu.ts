export interface ContextMenuParamsLike {
  x: number
  y: number
  isEditable?: boolean
  selectionText?: string
  editFlags?: {
    canCut?: boolean
    canCopy?: boolean
    canPaste?: boolean
    canSelectAll?: boolean
    canDelete?: boolean
  }
}

export interface ContextMenuActions {
  inspect(x: number, y: number): void
  reload(): void
}

export interface ContextMenuItem {
  label?: string
  role?: string
  type?: 'separator'
  enabled?: boolean
  click?: () => void
}

/**
 * Build the native context menu template for the application content area.
 * Includes input editing roles for editable elements and always provides
 * "Inspect Element" (using the click coordinates) and "Reload".
 */
export function buildContextMenuTemplate(
  params: ContextMenuParamsLike,
  actions: ContextMenuActions
): ContextMenuItem[] {
  const items: ContextMenuItem[] = []
  const flags = params.editFlags

  if (params.isEditable) {
    items.push(
      { label: '剪下', role: 'cut', enabled: flags ? flags.canCut !== false : true },
      { label: '複製', role: 'copy', enabled: flags ? flags.canCopy !== false : true },
      { label: '貼上', role: 'paste', enabled: flags ? flags.canPaste !== false : true },
      { type: 'separator' },
      { label: '全選', role: 'selectAll', enabled: flags ? flags.canSelectAll !== false : true }
    )
  } else if (typeof params.selectionText === 'string' && params.selectionText.trim() !== '') {
    items.push({ label: '複製', role: 'copy', enabled: true })
  }

  if (items.length > 0) items.push({ type: 'separator' })

  items.push({
    label: 'Inspect Element',
    click: () => actions.inspect(params.x, params.y)
  })
  items.push({
    label: 'Reload',
    click: () => actions.reload()
  })
  return items
}

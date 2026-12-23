import type { ModuleId } from './types'

/** Default left-to-right order of the module buttons in the nav rail. */
export const DEFAULT_NAV_ORDER: ModuleId[] = [
  'openspec',
  'acceptance',
  'acceptance-records',
  'home',
  'dicom',
  'pacs',
  'downloads',
  'library',
  'eeg',
  'pytorch',
  'settings'
]

export type NavDropPosition = 'before' | 'after'

export function isModuleId(value: unknown): value is ModuleId {
  return typeof value === 'string' && (DEFAULT_NAV_ORDER as string[]).includes(value)
}

/** True when value is a permutation containing every nav module exactly once. */
export function isValidNavOrder(value: unknown): value is ModuleId[] {
  if (!Array.isArray(value) || value.length !== DEFAULT_NAV_ORDER.length) return false
  const seen = new Set<ModuleId>()
  for (const item of value) {
    if (!isModuleId(item) || seen.has(item)) return false
    seen.add(item)
  }
  return true
}

/** Keep valid entries from raw and append any missing modules in default order. */
export function normalizeNavOrder(raw: unknown): ModuleId[] {
  const order: ModuleId[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isModuleId(item) && !order.includes(item)) order.push(item)
    }
  }
  for (const id of DEFAULT_NAV_ORDER) {
    if (!order.includes(id)) order.push(id)
  }
  return order
}

/** Move dragId before or after targetId without mutating the source array. */
export function moveNavModule(
  order: ModuleId[],
  dragId: ModuleId,
  targetId: ModuleId,
  position: NavDropPosition
): ModuleId[] {
  if (dragId === targetId) return order
  if (!order.includes(dragId) || !order.includes(targetId)) return order
  const next = order.filter((id) => id !== dragId)
  const targetIndex = next.indexOf(targetId)
  next.splice(position === 'before' ? targetIndex : targetIndex + 1, 0, dragId)
  return next
}

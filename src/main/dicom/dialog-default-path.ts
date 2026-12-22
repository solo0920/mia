import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Resolve the default directory for DICOM file/folder pickers.
 *
 * Prefer `<dataRoot>/raw` when it exists (where MIA stores materialized
 * datasets), falling back to `<dataRoot>` itself. Returns undefined when
 * neither exists so Electron keeps its platform default.
 */
export function resolveDicomDialogDefaultPath(
  dataRoot: string,
  pathExists: (path: string) => boolean = existsSync
): string | undefined {
  const trimmed = typeof dataRoot === 'string' ? dataRoot.trim() : ''
  if (trimmed === '') return undefined
  const rawRoot = join(trimmed, 'raw')
  if (pathExists(rawRoot)) return rawRoot
  if (pathExists(trimmed)) return trimmed
  return undefined
}

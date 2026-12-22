import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveDicomDialogDefaultPath } from '../../src/main/dicom/dialog-default-path'

describe('resolveDicomDialogDefaultPath', () => {
  it('prefers the stored data raw directory when it exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-dicom-default-'))
    const dataRoot = join(root, 'var', 'mia-data')
    const rawRoot = join(dataRoot, 'raw')
    mkdirSync(rawRoot, { recursive: true })
    expect(resolveDicomDialogDefaultPath(dataRoot)).toBe(rawRoot)
  })

  it('falls back to the data root when raw is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-dicom-default-'))
    const dataRoot = join(root, 'var', 'mia-data')
    mkdirSync(dataRoot, { recursive: true })
    writeFileSync(join(dataRoot, 'marker.txt'), 'ok')
    expect(resolveDicomDialogDefaultPath(dataRoot)).toBe(dataRoot)
  })

  it('returns undefined when no stored data directory exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'mia-dicom-default-'))
    expect(resolveDicomDialogDefaultPath(join(root, 'missing'))).toBeUndefined()
    expect(resolveDicomDialogDefaultPath('   ')).toBeUndefined()
    expect(resolveDicomDialogDefaultPath('', () => true)).toBeUndefined()
    expect(resolveDicomDialogDefaultPath('/somewhere', () => false)).toBeUndefined()
  })
})

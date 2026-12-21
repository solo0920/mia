import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listProjectDocs, resolveProjectDoc } from '../../src/main/project-docs'

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mia-docs-'))
  writeFileSync(join(root, 'README.md'), '# MIA\n')
  mkdirSync(join(root, 'updates'), { recursive: true })
  writeFileSync(join(root, 'updates', 'README.md'), '# Updates\n')
  mkdirSync(join(root, 'openspec', 'specs', 'workbench-layout'), { recursive: true })
  writeFileSync(join(root, 'openspec', 'specs', 'workbench-layout', 'spec.md'), '# Spec\n')
  writeFileSync(join(root, 'openspec', 'specs', 'workbench-layout', 'notes.txt'), 'notes\n')
  writeFileSync(join(root, 'openspec', 'specs', 'workbench-layout', 'image.bin'), Buffer.from([1, 2, 3]))
  mkdirSync(join(root, 'openspec', 'changes'), { recursive: true })
  writeFileSync(join(root, 'openspec', 'changes', 'ignored.md'), '# ignored\n')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('project docs', () => {
  it('lists README, updates README and openspec specs as relative POSIX paths', () => {
    expect(listProjectDocs(root)).toEqual([
      { path: 'README.md', name: 'README.md' },
      { path: 'updates/README.md', name: 'README.md' },
      {
        path: 'openspec/specs/workbench-layout/notes.txt',
        name: 'notes.txt'
      },
      {
        path: 'openspec/specs/workbench-layout/spec.md',
        name: 'spec.md'
      }
    ])
  })

  it('resolves only listed documentation paths and rejects traversal', () => {
    expect(resolveProjectDoc(root, 'README.md')).toBe(join(root, 'README.md'))
    expect(resolveProjectDoc(root, 'openspec/specs/workbench-layout/spec.md')).toBe(
      join(root, 'openspec', 'specs', 'workbench-layout', 'spec.md')
    )
    expect(resolveProjectDoc(root, '../outside.md')).toBeNull()
    expect(resolveProjectDoc(root, '/etc/passwd')).toBeNull()
    expect(resolveProjectDoc(root, 'openspec/specs/workbench-layout/image.bin')).toBeNull()
    expect(resolveProjectDoc(root, '')).toBeNull()
  })

  it('returns an empty list when the docs root does not exist', () => {
    expect(listProjectDocs(join(root, 'missing'))).toEqual([])
  })
})

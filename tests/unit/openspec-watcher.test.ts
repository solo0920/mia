import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { watchOpenSpecWorkspace } from '../../src/main/openspec/service'

let temp = ''
let stop: (() => void) | null = null

afterEach(async () => {
  stop?.()
  stop = null
  if (temp) await rm(temp, { recursive: true, force: true })
})

describe('watchOpenSpecWorkspace', () => {
  it('notifies after debounce when a file inside openspec changes', async () => {
    temp = await mkdtemp(path.join(os.tmpdir(), 'mia-openspec-watch-'))
    const changeDir = path.join(temp, 'openspec', 'changes', 'add-demo')
    await mkdir(changeDir, { recursive: true })
    await writeFile(path.join(changeDir, 'tasks.md'), '- [ ] 1.1 task\n', 'utf8')
    const onChange = vi.fn()
    stop = watchOpenSpecWorkspace(temp, onChange)
    await new Promise((resolve) => setTimeout(resolve, 150))
    await writeFile(path.join(changeDir, 'tasks.md'), '- [x] 1.1 task\n', 'utf8')
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled(), { timeout: 4000, interval: 50 })
    expect(onChange.mock.calls[0]?.[0]).toEqual({ changedAt: expect.any(String) })
  })

  it('returns a safe no-op when the workspace is missing', () => {
    const onChange = vi.fn()
    const dispose = watchOpenSpecWorkspace(null, onChange)
    expect(typeof dispose).toBe('function')
    dispose()
    expect(onChange).not.toHaveBeenCalled()
  })
})

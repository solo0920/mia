import { describe, expect, it, vi } from 'vitest'
import { IPC } from '../../src/shared/channels'
import { createIpcHandlers, type IpcHandlerDeps } from '../../src/main/ipc-handlers'
import type { Result } from '../../src/shared/types'

function report() {
  return {
    method_version: 'eeg-pattern-external-eval-1',
    synthetic_fixture_only: false,
    input_sha256: 'a'.repeat(64),
    authorization: {
      authorization_id: 'AUTH-1',
      dataset_id: 'data',
      version: '1.0.0',
      license: 'CC0-1.0',
      terms_version: 'terms-1',
      terms_sha256: 'a'.repeat(64),
      manifest_sha256: 'b'.repeat(64),
      label_definition: 'labels',
      approved_by: 'reviewer',
      approved_at: '2026-12-23T00:00:00Z'
    },
    dataset: { id: 'data', version: '1.0.0' },
    recordings_total: 1,
    subjects: ['S011'],
    total_hours: 1,
    matching_tolerance_sec: 0.25,
    by_kind: {},
    quality_groups: {},
    disclaimer: '研究驗證用途；非臨床診斷，不宣稱臨床準確度。',
    report_sha256: 'b'.repeat(64)
  }
}

describe('external validation IPC', () => {
  it('keeps selected paths in main, exposes only display names and delegates runs', async () => {
    const pickValidationFile = vi.fn(async (kind: 'input' | 'approval') =>
      kind === 'input' ? '/secret/valid/bundle.json' : '/secret/valid/approval.json'
    )
    const runExternalValidation = vi.fn(async () => report())
    const handlers = createIpcHandlers({
      pickValidationFile,
      analysisService: { runExternalValidation }
    } as unknown as IpcHandlerDeps)

    const before = (await handlers[IPC.externalValidationRun]!(0.5)) as Result<unknown>
    expect(before.ok).toBe(false)
    if (!before.ok) expect(before.error.code).toBe('VALIDATION_FILES_REQUIRED')

    const pickedInput = (await handlers[IPC.externalValidationPick]!('input')) as Result<{
      kind: string
      name: string
    }>
    expect(pickedInput).toEqual({ ok: true, data: { kind: 'input', name: 'bundle.json' } })
    expect(JSON.stringify(pickedInput)).not.toContain('/secret/')
    expect((await handlers[IPC.externalValidationRun]!(0.5) as Result<unknown>).ok).toBe(false)
    const pickedApproval = (await handlers[IPC.externalValidationPick]!('approval')) as Result<{
      kind: string
      name: string
    }>
    expect(pickedApproval).toEqual({ ok: true, data: { kind: 'approval', name: 'approval.json' } })

    const badKind = (await handlers[IPC.externalValidationPick]!('other')) as Result<unknown>
    expect(badKind.ok).toBe(false)
    const badTolerance = (await handlers[IPC.externalValidationRun]!(99)) as Result<unknown>
    expect(badTolerance.ok).toBe(false)

    const ran = (await handlers[IPC.externalValidationRun]!(0.25)) as Result<unknown>
    expect(ran.ok).toBe(true)
    expect(runExternalValidation).toHaveBeenCalledWith(
      '/secret/valid/bundle.json',
      '/secret/valid/approval.json',
      0.25
    )

    expect(await handlers[IPC.externalValidationReset]!()).toEqual({ ok: true, data: null })
    const afterReset = (await handlers[IPC.externalValidationRun]!(0.25)) as Result<unknown>
    expect(afterReset.ok).toBe(false)
  })

  it('reports a readable error when file picking is unavailable or cancelled', async () => {
    const handlers = createIpcHandlers({} as unknown as IpcHandlerDeps)
    const unavailable = (await handlers[IPC.externalValidationPick]!('input')) as Result<unknown>
    expect(unavailable.ok).toBe(false)
    if (!unavailable.ok) expect(unavailable.error.code).toBe('DIALOG_UNAVAILABLE')

    const cancelled = createIpcHandlers({
      pickValidationFile: async () => null
    } as unknown as IpcHandlerDeps)
    expect(await cancelled[IPC.externalValidationPick]!('input')).toEqual({ ok: true, data: null })
  })
})

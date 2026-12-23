// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EEG_PATTERN_KINDS,
  eegPatternCacheKeyFromResult
} from '../../src/renderer/src/lib/eeg-pattern'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { useEegStore } from '../../src/renderer/src/store/eeg-store'
import type { EegPatternSearchOptions } from '../../src/renderer/src/store/eeg-store'
import { useEegWorkbenchStore } from '../../src/renderer/src/store/eeg-workbench-store'
import type {
  EegFileFingerprint,
  EegMetadata,
  EegPatternKind,
  EegPatternSearchRequest,
  EegPatternSearchResult,
  Result
} from '../../src/shared/types'
import {
  createMockMia,
  defaultAppInfo,
  defaultSnapshot,
  installMia,
  removeMia,
  sampleEegFingerprint,
  sampleEegMeta,
  samplePatternCandidate,
  samplePatternGroup,
  samplePatternResult,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

let mia: MockMiaController
let fns: Record<string, unknown>

const ok = <T,>(data: T): Promise<Result<T>> => Promise.resolve({ ok: true, data })

function install(): void {
  const snapshot = defaultSnapshot()
  mia = createMockMia({ snapshot })
  fns = (mia.api as unknown as { __renderFns: Record<string, unknown> }).__renderFns
  useAppStore.getState().hydrate(snapshot, defaultAppInfo())
  installMia(mia.api)
}

beforeEach(() => {
  resetAllStores()
  install()
})

afterEach(() => {
  removeMia()
})

function metaFor(fileId: string, path: string, fingerprint?: EegFileFingerprint): EegMetadata {
  return sampleEegMeta({
    fileId,
    path,
    name: path.split('/').pop() ?? path,
    ...(fingerprint ? { dataFingerprint: fingerprint } : {})
  })
}

function makeResult(
  request: EegPatternSearchRequest,
  fingerprint: EegFileFingerprint | null,
  overrides: Partial<EegPatternSearchResult> = {}
): EegPatternSearchResult {
  const results = EEG_PATTERN_KINDS.map((kind) =>
    samplePatternGroup(kind, [
      samplePatternCandidate(kind, { id: `${kind}-1`, onsetSec: 1, peakTimeSec: 1.1 }),
      samplePatternCandidate(kind, { id: `${kind}-2`, onsetSec: 2, peakTimeSec: 2.1 })
    ])
  )
  return samplePatternResult({
    searchId: request.searchId,
    fileId: request.fileId,
    dataFingerprint: fingerprint,
    parameters: { topN: request.topN ?? 50 },
    results,
    ...overrides
  })
}

interface DeferredDetect {
  request: EegPatternSearchRequest
  resolve: (result: Result<EegPatternSearchResult>) => void
}

function installDeferredDetect(): DeferredDetect[] {
  const pending: DeferredDetect[] = []
  fns.eegDetectPatterns = (request: EegPatternSearchRequest) =>
    new Promise<Result<EegPatternSearchResult>>((resolve) => {
      pending.push({ request, resolve })
    })
  return pending
}

function detectSpy(): ReturnType<typeof vi.fn> {
  return mia.api.eeg.detectPatterns as unknown as ReturnType<typeof vi.fn>
}

function cancelSpy(): ReturnType<typeof vi.fn> {
  return mia.api.eeg.cancelPatternSearch as unknown as ReturnType<typeof vi.fn>
}

async function loadFile(meta: EegMetadata): Promise<void> {
  fns.eegLoad = async () => ok(meta)
  await useEegStore.getState().loadPath(meta.path)
}

function searchPatterns(
  kind: EegPatternKind,
  options?: EegPatternSearchOptions
): Promise<void> {
  return useEegStore.getState().searchPatterns(kind, options)
}

describe('EEG pattern search store state', () => {
  it('runs a search and stores metadata, selectable candidates and the completed cache', async () => {
    const fingerprint = sampleEegFingerprint()
    const meta = metaFor('f1', '/data/a.edf', fingerprint)
    const seen: {
      request?: EegPatternSearchRequest
      result?: EegPatternSearchResult
    } = {}
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) => {
      seen.request = request
      seen.result = makeResult(request, fingerprint, {
        algorithmVersion: 'alg-1',
        detectorVersions: { spike_sharp: 'spike-sharp-1.0.0' },
        parametersHash: 'a'.repeat(64),
        parameters: { topN: 50, threshold: 3 }
      })
      return ok(seen.result)
    }

    await loadFile(meta)
    await searchPatterns('spike_sharp')

    expect(seen.request).toBeTruthy()
    expect(seen.result).toBeTruthy()
    const request = seen.request!
    expect(request.fileId).toBe('f1')
    expect(request.kinds).toEqual([...EEG_PATTERN_KINDS])
    expect(request.topN).toBe(50)
    expect(detectSpy()).toHaveBeenCalledTimes(1)

    const state = useEegStore.getState()
    expect(state.activeSearch).toMatchObject({
      searchId: request.searchId,
      fileId: 'f1',
      dataFingerprint: fingerprint,
      algorithmVersion: 'alg-1',
      detectorVersions: { spike_sharp: 'spike-sharp-1.0.0' },
      parametersHash: 'a'.repeat(64),
      status: 'completed',
      error: null,
      errorCode: null,
      kinds: [...EEG_PATTERN_KINDS],
      topN: 50
    })
    expect(typeof state.activeSearch?.startedAt).toBe('string')
    expect(typeof state.activeSearch?.completedAt).toBe('string')
    expect(state.pendingKind).toBeNull()
    expect(state.selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'spike_sharp-1'
    })

    const completed = seen.result!
    const cacheKey = eegPatternCacheKeyFromResult(completed)
    expect(state.activeSearch?.cacheKey).toBe(cacheKey)
    expect(state.completedByKey[cacheKey]).toEqual(completed)
    expect(state.patternResultForFile('f1')).toEqual(completed)
    expect(state.patternResultForFile('other')).toBeNull()
  })

  it('reuses an in-flight search for repeated clicks and remembers the last pending kind', async () => {
    const fingerprint = sampleEegFingerprint()
    await loadFile(metaFor('f1', '/data/a.edf', fingerprint))
    const pending = installDeferredDetect()

    const first = searchPatterns('spike_sharp')
    expect(pending).toHaveLength(1)
    expect(useEegStore.getState().activeSearch?.status).toBe('running')
    const searchId = pending[0]!.request.searchId

    const second = searchPatterns('focal_delta')
    const third = searchPatterns('spike_sharp')
    const fourth = searchPatterns('low_voltage_flat')

    expect(pending).toHaveLength(1)
    expect(detectSpy()).toHaveBeenCalledTimes(1)
    expect(second).toBe(first)
    expect(third).toBe(first)
    expect(fourth).toBe(first)
    expect(useEegStore.getState().activeSearch?.searchId).toBe(searchId)
    expect(useEegStore.getState().pendingKind).toBe('low_voltage_flat')

    pending[0]!.resolve({ ok: true, data: makeResult(pending[0]!.request, fingerprint) })
    await first

    const state = useEegStore.getState()
    expect(state.activeSearch?.status).toBe('completed')
    expect(state.pendingKind).toBeNull()
    expect(state.selectedPattern).toEqual({
      kind: 'low_voltage_flat',
      candidateId: 'low_voltage_flat-1'
    })
    expect(Object.keys(state.completedByKey)).toHaveLength(1)
  })

  it('reuses completed results by key for repeated clicks and separates Top-N cache entries', async () => {
    const fingerprint = sampleEegFingerprint()
    await loadFile(metaFor('f1', '/data/a.edf', fingerprint))
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(
        makeResult(request, fingerprint, {
          parameters: { topN: request.topN ?? 50 },
          parametersHash: request.topN === 10 ? '1'.repeat(64) : '0'.repeat(64)
        })
      )

    await searchPatterns('spike_sharp')
    expect(detectSpy()).toHaveBeenCalledTimes(1)

    await searchPatterns('focal_delta')
    expect(detectSpy()).toHaveBeenCalledTimes(1)
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'focal_delta',
      candidateId: 'focal_delta-1'
    })
    expect(useEegStore.getState().activeSearch?.status).toBe('completed')

    await searchPatterns('spike_sharp')
    expect(detectSpy()).toHaveBeenCalledTimes(1)
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'spike_sharp-1'
    })
    expect(Object.keys(useEegStore.getState().completedByKey)).toHaveLength(1)

    await searchPatterns('spike_sharp', { topN: 10 })
    expect(detectSpy()).toHaveBeenCalledTimes(2)
    expect(Object.keys(useEegStore.getState().completedByKey)).toHaveLength(2)
    expect(useEegStore.getState().activeSearch?.topN).toBe(10)

    // Back to the default Top-N: the earlier completed entry is reused without searching again.
    await searchPatterns('spike_sharp')
    expect(detectSpy()).toHaveBeenCalledTimes(2)
    expect(useEegStore.getState().activeSearch?.topN).toBe(50)
  })

  it('loads more Top-N candidates while preserving selection and cycle scope', async () => {
    const fingerprint = sampleEegFingerprint()
    await loadFile(metaFor('f1', '/data/a.edf', fingerprint))
    const requests: EegPatternSearchRequest[] = []
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) => {
      requests.push(request)
      const topN = request.topN ?? 50
      const returned = Math.min(143, topN)
      const spikeGroup = {
        kind: 'spike_sharp' as const,
        maturity: 'priority' as const,
        totalCount: 143,
        returnedCount: returned,
        truncated: returned < 143,
        candidates: Array.from({ length: returned }, (_, index) =>
          samplePatternCandidate('spike_sharp', {
            id: `spike_sharp-${index + 1}`,
            onsetSec: index + 1,
            peakTimeSec: index + 1.1
          })
        )
      }
      return ok(
        makeResult(request, fingerprint, {
          parameters: { topN },
          parametersHash: (topN === 50 ? 'a' : topN === 100 ? 'b' : 'c').repeat(64),
          results: EEG_PATTERN_KINDS.map((kind) =>
            kind === 'spike_sharp'
              ? spikeGroup
              : samplePatternGroup(kind, [
                  samplePatternCandidate(kind, { id: `${kind}-1`, onsetSec: 1, peakTimeSec: 1.1 })
                ])
          )
        })
      )
    }

    await searchPatterns('spike_sharp')
    expect(requests[0]?.topN).toBe(50)
    let result = useEegStore.getState().patternResultForFile('f1')!
    let spike = result.results.find((group) => group.kind === 'spike_sharp')!
    expect(spike.totalCount).toBe(143)
    expect(spike.returnedCount).toBe(50)
    expect(spike.truncated).toBe(true)
    expect(spike.candidates).toHaveLength(50)

    useEegStore.getState().selectPattern('spike_sharp', 'spike_sharp-45')
    await searchPatterns('spike_sharp', { topN: 100, preserveSelection: true })
    expect(requests[1]?.topN).toBe(100)
    expect(useEegStore.getState().activeSearch?.topN).toBe(100)
    result = useEegStore.getState().patternResultForFile('f1')!
    spike = result.results.find((group) => group.kind === 'spike_sharp')!
    expect(spike.totalCount).toBe(143)
    expect(spike.returnedCount).toBe(100)
    expect(spike.truncated).toBe(true)
    expect(spike.candidates).toHaveLength(100)
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'spike_sharp-45'
    })

    // Renderer clamps unreasonable topN values to the raised upper limit.
    await searchPatterns('spike_sharp', { topN: 9999, preserveSelection: true })
    expect(requests[2]?.topN).toBe(500)
    expect(useEegStore.getState().activeSearch?.topN).toBe(500)
  })

  it('keeps completed caches per file and reuses them after switching back', async () => {
    const fp1 = sampleEegFingerprint({ sizeBytes: 100 })
    const fp2 = sampleEegFingerprint({ sizeBytes: 200 })
    const meta1 = metaFor('f1', '/data/a.edf', fp1)
    const meta2 = metaFor('f2', '/data/b.edf', fp2)
    fns.eegLoad = async (path: string) => ok(path.endsWith('b.edf') ? meta2 : meta1)
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) => {
      const fingerprint = request.fileId === 'f2' ? fp2 : fp1
      return ok(makeResult(request, fingerprint))
    }

    await useEegStore.getState().loadPath('/data/a.edf')
    await searchPatterns('spike_sharp')
    await useEegStore.getState().loadPath('/data/b.edf')
    await searchPatterns('focal_delta')
    expect(detectSpy()).toHaveBeenCalledTimes(2)
    expect(Object.keys(useEegStore.getState().completedByKey)).toHaveLength(2)

    useEegStore.getState().selectFile('f1')
    expect(useEegStore.getState().activeSearch).toBeNull()
    expect(useEegStore.getState().selectedPattern).toBeNull()
    await searchPatterns('spike_sharp')
    expect(detectSpy()).toHaveBeenCalledTimes(2)
    expect(useEegStore.getState().activeSearch?.fileId).toBe('f1')
    expect(useEegStore.getState().activeSearch?.status).toBe('completed')
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'spike_sharp-1'
    })
  })

  it('switching files cancels and drops the old search without auto-searching the new file', async () => {
    const fp1 = sampleEegFingerprint({ sizeBytes: 100 })
    const fp2 = sampleEegFingerprint({ sizeBytes: 200 })
    const meta1 = metaFor('f1', '/data/a.edf', fp1)
    const meta2 = metaFor('f2', '/data/b.edf', fp2)
    await loadFile(meta1)
    useEegStore.getState().registerFile(meta2, false)
    const pending = installDeferredDetect()

    const oldSearch = searchPatterns('spike_sharp')
    const oldRequest = pending[0]!.request
    expect(oldRequest.fileId).toBe('f1')

    useEegStore.getState().selectFile('f2')

    expect(cancelSpy()).toHaveBeenCalledWith(oldRequest.searchId)
    expect(detectSpy()).toHaveBeenCalledTimes(1)
    let state = useEegStore.getState()
    expect(state.activeFileId).toBe('f2')
    expect(state.activeSearch).toBeNull()
    expect(state.pendingKind).toBeNull()
    expect(state.selectedPattern).toBeNull()

    // Triggering a search on the new file starts immediately without waiting for the old response.
    const newSearch = searchPatterns('focal_delta')
    expect(pending).toHaveLength(2)
    expect(pending[1]!.request.fileId).toBe('f2')
    expect(pending[1]!.request.searchId).not.toBe(oldRequest.searchId)
    expect(useEegStore.getState().activeSearch?.fileId).toBe('f2')
    expect(useEegStore.getState().activeSearch?.status).toBe('running')

    pending[1]!.resolve({ ok: true, data: makeResult(pending[1]!.request, fp2) })
    await newSearch
    state = useEegStore.getState()
    const newSearchId = pending[1]!.request.searchId
    expect(state.activeSearch?.status).toBe('completed')
    expect(state.activeSearch?.searchId).toBe(newSearchId)
    expect(state.selectedPattern).toEqual({
      kind: 'focal_delta',
      candidateId: 'focal_delta-1'
    })

    // The late response from the cancelled old search must not touch the new file or cache.
    pending[0]!.resolve({ ok: true, data: makeResult(oldRequest, fp1) })
    await oldSearch
    state = useEegStore.getState()
    expect(state.activeSearch?.searchId).toBe(newSearchId)
    expect(state.activeSearch?.fileId).toBe('f2')
    expect(state.activeSearch?.status).toBe('completed')
    expect(Object.values(state.completedByKey)).toHaveLength(1)
    expect(Object.values(state.completedByKey)[0]?.fileId).toBe('f2')
    expect(state.selectedPattern).toEqual({
      kind: 'focal_delta',
      candidateId: 'focal_delta-1'
    })
    expect(state.files.some((file) => file.fileId === 'f1')).toBe(true)
  })

  it('queues and retries a new search while the sidecar is busy cancelling the old one', async () => {
    const fp1 = sampleEegFingerprint({ sizeBytes: 100 })
    const fp2 = sampleEegFingerprint({ sizeBytes: 200 })
    const meta1 = metaFor('f1', '/data/a.edf', fp1)
    const meta2 = metaFor('f2', '/data/b.edf', fp2)
    await loadFile(meta1)
    useEegStore.getState().registerFile(meta2, false)
    const requests: EegPatternSearchRequest[] = []
    let resolveOld!: (result: Result<EegPatternSearchResult>) => void
    let f2Calls = 0
    fns.eegDetectPatterns = (request: EegPatternSearchRequest) => {
      requests.push(request)
      if (request.fileId === 'f1') {
        return new Promise<Result<EegPatternSearchResult>>((resolve) => {
          resolveOld = resolve
        })
      }
      f2Calls += 1
      if (f2Calls === 1) {
        return Promise.resolve({
          ok: false as const,
          error: { code: 'PATTERN_SEARCH_BUSY', message: '已有 pattern 搜尋進行中' }
        })
      }
      return ok(makeResult(request, fp2))
    }

    const statuses: string[] = []
    const unsubscribe = useEegStore.subscribe((current) => {
      const status = current.activeSearch?.status
      if (status && statuses[statuses.length - 1] !== status) statuses.push(status)
    })

    const oldSearch = searchPatterns('spike_sharp')
    const oldRequest = requests[0]!
    useEegStore.getState().selectFile('f2')

    const newSearch = searchPatterns('spike_sharp')
    await newSearch
    unsubscribe()

    expect(f2Calls).toBe(2)
    expect(statuses).toContain('queued')
    expect(statuses[statuses.length - 1]).toBe('completed')
    expect(useEegStore.getState().activeSearch?.fileId).toBe('f2')
    expect(useEegStore.getState().activeSearch?.status).toBe('completed')

    resolveOld({ ok: true, data: makeResult(oldRequest, fp1) })
    await oldSearch
    expect(useEegStore.getState().activeSearch?.fileId).toBe('f2')
    expect(useEegStore.getState().activeSearch?.status).toBe('completed')
    expect(Object.values(useEegStore.getState().completedByKey)).toHaveLength(1)
  })

  it('enters cancelling on cancel and waits for the worker response to become cancelled', async () => {
    const fingerprint = sampleEegFingerprint()
    await loadFile(metaFor('f1', '/data/a.edf', fingerprint))
    const pending = installDeferredDetect()

    const search = searchPatterns('spike_sharp')
    const request = pending[0]!.request
    expect(useEegStore.getState().activeSearch?.status).toBe('running')

    const cancel = useEegStore.getState().cancelPatternSearch()
    expect(useEegStore.getState().activeSearch?.status).toBe('cancelling')
    expect(cancelSpy()).toHaveBeenCalledWith(request.searchId)
    await cancel
    expect(useEegStore.getState().activeSearch?.status).toBe('cancelling')
    expect(useEegStore.getState().activeSearch?.completedAt).toBeNull()

    // Even if a completed payload arrives, the cancelled search must not be cached or selected.
    pending[0]!.resolve({ ok: true, data: makeResult(request, fingerprint) })
    await search

    let state = useEegStore.getState()
    expect(state.activeSearch?.status).toBe('cancelled')
    expect(typeof state.activeSearch?.completedAt).toBe('string')
    expect(state.activeSearch?.error).toBeNull()
    expect(state.completedByKey).toEqual({})
    expect(state.selectedPattern).toBeNull()
    expect(state.pendingKind).toBeNull()

    fns.eegDetectPatterns = async (next: EegPatternSearchRequest) =>
      ok(makeResult(next, fingerprint))
    await searchPatterns('spike_sharp')
    state = useEegStore.getState()
    expect(state.activeSearch?.status).toBe('completed')
    expect(Object.keys(state.completedByKey)).toHaveLength(1)
  })

  it('accepts a backend cancelled result without caching it', async () => {
    const fingerprint = sampleEegFingerprint()
    await loadFile(metaFor('f1', '/data/a.edf', fingerprint))
    const pending = installDeferredDetect()

    const search = searchPatterns('spike_sharp')
    pending[0]!.resolve({
      ok: true,
      data: makeResult(pending[0]!.request, fingerprint, { status: 'cancelled' })
    })
    await search

    const state = useEegStore.getState()
    expect(state.activeSearch?.status).toBe('cancelled')
    expect(state.completedByKey).toEqual({})
    expect(state.selectedPattern).toBeNull()
  })

  it('clears results and warns when a response fingerprint differs', async () => {
    const fingerprint = sampleEegFingerprint({ sizeBytes: 100 })
    const changed = sampleEegFingerprint({ sizeBytes: 200 })
    await loadFile(metaFor('f1', '/data/a.edf', fingerprint))
    const pending = installDeferredDetect()

    const search = searchPatterns('spike_sharp')
    pending[0]!.resolve({ ok: true, data: makeResult(pending[0]!.request, changed) })
    await search

    const state = useEegStore.getState()
    expect(state.activeSearch).toBeNull()
    expect(state.completedByKey).toEqual({})
    expect(state.selectedPattern).toBeNull()
    expect(state.pendingKind).toBeNull()
    expect(state.patternNotice).toBe('檔案已變更，已重新載入，原搜尋結果已清除')
  })

  it('ignores responses whose searchId or fileId does not match the active request', async () => {
    const fingerprint = sampleEegFingerprint()
    await loadFile(metaFor('f1', '/data/a.edf', fingerprint))
    const seen: { request?: EegPatternSearchRequest } = {}
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) => {
      seen.request = request
      return ok(makeResult(request, fingerprint, { searchId: 'stale-search' }))
    }

    await searchPatterns('spike_sharp')
    let state = useEegStore.getState()
    expect(seen.request).toBeTruthy()
    expect(state.activeSearch?.searchId).toBe(seen.request!.searchId)
    expect(state.activeSearch?.searchId).not.toBe('stale-search')
    expect(state.completedByKey).toEqual({})
    expect(state.selectedPattern).toBeNull()

    const second: { request?: EegPatternSearchRequest } = {}
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) => {
      second.request = request
      return ok(makeResult(request, fingerprint, { fileId: 'f2' }))
    }
    await searchPatterns('spike_sharp')
    state = useEegStore.getState()
    expect(second.request).toBeTruthy()
    expect(state.activeSearch?.searchId).toBe(second.request!.searchId)
    expect(state.activeSearch?.fileId).toBe('f1')
    expect(state.completedByKey).toEqual({})
    expect(state.selectedPattern).toBeNull()
  })

  it('clears cached results and shows a notice on PATTERN_FILE_CHANGED errors', async () => {
    const fingerprint = sampleEegFingerprint()
    await loadFile(metaFor('f1', '/data/a.edf', fingerprint))
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(makeResult(request, fingerprint))
    await searchPatterns('spike_sharp')
    expect(Object.keys(useEegStore.getState().completedByKey)).toHaveLength(1)

    const message = '檔案已變更，原搜尋結果已清除，請重新載入'
    fns.eegDetectPatterns = async () => ({
      ok: false,
      error: { code: 'PATTERN_FILE_CHANGED', message }
    })
    await searchPatterns('spike_sharp', { topN: 10 })

    const state = useEegStore.getState()
    expect(state.activeSearch?.status).toBe('failed')
    expect(state.activeSearch?.error).toBe(message)
    expect(state.activeSearch?.errorCode).toBe('PATTERN_FILE_CHANGED')
    expect(state.completedByKey).toEqual({})
    expect(state.selectedPattern).toBeNull()
    expect(state.pendingKind).toBeNull()
    expect(state.patternNotice).toBe(message)
  })

  it('stores structured failures and allows retrying the same pattern', async () => {
    const fingerprint = sampleEegFingerprint()
    await loadFile(metaFor('f1', '/data/a.edf', fingerprint))
    fns.eegDetectPatterns = async () => ({
      ok: false,
      error: { code: 'PATTERN_MEMORY_INSUFFICIENT', message: '可用記憶體不足，無法啟動搜尋' }
    })

    await searchPatterns('burst_suppression')
    let state = useEegStore.getState()
    expect(state.activeSearch?.status).toBe('failed')
    expect(state.activeSearch?.error).toBe('可用記憶體不足，無法啟動搜尋')
    expect(state.activeSearch?.errorCode).toBe('PATTERN_MEMORY_INSUFFICIENT')
    expect(typeof state.activeSearch?.completedAt).toBe('string')
    expect(state.pendingKind).toBeNull()
    expect(state.selectedPattern).toBeNull()
    expect(state.completedByKey).toEqual({})

    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(makeResult(request, fingerprint))
    await searchPatterns('burst_suppression')
    state = useEegStore.getState()
    expect(state.activeSearch?.status).toBe('completed')
    expect(state.selectedPattern).toEqual({
      kind: 'burst_suppression',
      candidateId: 'burst_suppression-1'
    })
    expect(Object.keys(state.completedByKey)).toHaveLength(1)
  })

  it('rekeys cached and active results when the fingerprint upgrades to SHA-256', async () => {
    const statFingerprint = sampleEegFingerprint({ source: 'stat-fallback' })
    const shaFingerprint: EegFileFingerprint = {
      ...statFingerprint,
      sha256: 'ab'.repeat(32),
      source: 'sha256'
    }
    await loadFile(metaFor('f1', '/data/a.edf', statFingerprint))
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(makeResult(request, statFingerprint))

    await searchPatterns('spike_sharp')
    const before = useEegStore.getState()
    const oldKey = before.activeSearch?.cacheKey as string
    const cached = before.completedByKey[oldKey]
    expect(cached).toBeTruthy()
    expect(before.patternEventsAttached).toBe(true)

    mia.emitPatternEvent({
      event: 'fingerprint_upgraded',
      fileId: 'f1',
      path: '/data/a.edf',
      dataFingerprint: shaFingerprint,
      loadGeneration: 2,
      rekeyedCacheEntries: 1
    })

    const state = useEegStore.getState()
    const expectedResult: EegPatternSearchResult = {
      ...(cached as EegPatternSearchResult),
      dataFingerprint: shaFingerprint
    }
    const newKey = eegPatternCacheKeyFromResult(expectedResult)
    expect(newKey).not.toBe(oldKey)
    expect(state.files[0]?.dataFingerprint).toEqual(shaFingerprint)
    expect(state.files[0]?.loadGeneration).toBe(2)
    expect(state.activeSearch?.dataFingerprint).toEqual(shaFingerprint)
    expect(state.activeSearch?.cacheKey).toBe(newKey)
    expect(state.completedByKey[oldKey]).toBeUndefined()
    expect(state.completedByKey[newKey]).toEqual(expectedResult)
    expect(state.selectedPattern).toEqual({
      kind: 'spike_sharp',
      candidateId: 'spike_sharp-1'
    })
    expect(state.patternNotice).toBeNull()

    await searchPatterns('focal_delta')
    expect(detectSpy()).toHaveBeenCalledTimes(1)
    expect(useEegStore.getState().activeSearch?.dataFingerprint).toEqual(shaFingerprint)
    expect(useEegStore.getState().selectedPattern).toEqual({
      kind: 'focal_delta',
      candidateId: 'focal_delta-1'
    })
  })

  it('updates the stored fingerprint when hashing falls back to stat', async () => {
    await loadFile(metaFor('f1', '/data/a.edf'))
    const fallback = sampleEegFingerprint({ source: 'stat-fallback' })
    mia.emitPatternEvent({
      event: 'fingerprint_hash_failed',
      fileId: 'f1',
      path: '/data/a.edf',
      dataFingerprint: fallback
    })
    expect(useEegStore.getState().files[0]?.dataFingerprint).toEqual(fallback)
  })

  it('ref-counts explicit pattern event attach and detach', async () => {
    const statFingerprint = sampleEegFingerprint()
    const shaFingerprint: EegFileFingerprint = {
      ...statFingerprint,
      sha256: 'cd'.repeat(32),
      source: 'sha256'
    }
    await loadFile(metaFor('f1', '/data/a.edf', statFingerprint))
    expect(useEegStore.getState().patternEventsAttached).toBe(true)

    useEegStore.getState().attachPatternEvents()
    useEegStore.getState().attachPatternEvents()
    expect(useEegStore.getState().patternEventsAttached).toBe(true)
    useEegStore.getState().detachPatternEvents()
    expect(useEegStore.getState().patternEventsAttached).toBe(true)
    useEegStore.getState().detachPatternEvents()
    expect(useEegStore.getState().patternEventsAttached).toBe(false)

    mia.emitPatternEvent({
      event: 'fingerprint_upgraded',
      fileId: 'f1',
      path: '/data/a.edf',
      dataFingerprint: shaFingerprint,
      loadGeneration: 2,
      rekeyedCacheEntries: 0
    })
    expect(useEegStore.getState().files[0]?.dataFingerprint).toEqual(statFingerprint)
  })

  it('clears affected caches, remaps reloaded file ids and preserves other files on file_changed', async () => {
    const fp1 = sampleEegFingerprint({ sizeBytes: 100 })
    const fp2 = sampleEegFingerprint({ sizeBytes: 200 })
    const fpNew = sampleEegFingerprint({ sizeBytes: 300 })
    const meta1 = metaFor('f1', '/data/a.edf', fp1)
    const meta2 = metaFor('f2', '/data/b.edf', fp2)
    fns.eegLoad = async (path: string) => ok(path.endsWith('b.edf') ? meta2 : meta1)
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) => {
      const fingerprint = request.fileId === 'f2' ? fp2 : fp1
      return ok(makeResult(request, fingerprint))
    }

    await useEegStore.getState().loadPath('/data/a.edf')
    await searchPatterns('spike_sharp')
    await useEegStore.getState().loadPath('/data/b.edf')
    await searchPatterns('focal_delta')
    expect(Object.keys(useEegStore.getState().completedByKey)).toHaveLength(2)

    const message = '檔案已變更，已重新載入，原搜尋結果已清除'
    mia.emitPatternEvent({
      event: 'file_changed',
      fileId: 'f1-new',
      oldFileId: 'f1',
      newFileId: 'f1-new',
      path: '/data/a.edf',
      reason: 'fingerprint-changed',
      dataFingerprint: fpNew,
      message
    })

    let state = useEegStore.getState()
    expect(state.patternNotice).toBe(message)
    expect(Object.values(state.completedByKey)).toHaveLength(1)
    expect(Object.values(state.completedByKey)[0]?.fileId).toBe('f2')
    expect(state.activeSearch?.fileId).toBe('f2')
    expect(state.activeSearch?.status).toBe('completed')
    expect(state.selectedPattern).toEqual({
      kind: 'focal_delta',
      candidateId: 'focal_delta-1'
    })
    const reloaded = state.files.find((file) => file.path === '/data/a.edf')
    expect(reloaded?.fileId).toBe('f1-new')
    expect(reloaded?.dataFingerprint).toEqual(fpNew)
    expect(state.files.some((file) => file.fileId === 'f1')).toBe(false)

    const invalidation = '檔案已變更，原搜尋結果已清除，請重新載入'
    mia.emitPatternEvent({
      event: 'file_changed',
      fileId: 'f2',
      path: '/data/b.edf',
      reason: 'fingerprint-changed',
      message: invalidation
    })

    state = useEegStore.getState()
    expect(state.patternNotice).toBe(invalidation)
    expect(state.completedByKey).toEqual({})
    expect(state.activeSearch).toBeNull()
    expect(state.pendingKind).toBeNull()
    expect(state.selectedPattern).toBeNull()
    expect(detectSpy()).toHaveBeenCalledTimes(2)
  })

  it('cancels an in-flight search on file_changed and ignores the late response', async () => {
    const fingerprint = sampleEegFingerprint()
    await loadFile(metaFor('f1', '/data/a.edf', fingerprint))
    const pending = installDeferredDetect()
    const search = searchPatterns('spike_sharp')
    const request = pending[0]!.request

    const message = '檔案已變更，原搜尋結果已清除，請重新載入'
    mia.emitPatternEvent({
      event: 'file_changed',
      fileId: 'f1',
      path: '/data/a.edf',
      reason: 'fingerprint-changed',
      message
    })

    let state = useEegStore.getState()
    expect(state.activeSearch).toBeNull()
    expect(state.pendingKind).toBeNull()
    expect(state.selectedPattern).toBeNull()
    expect(state.patternNotice).toBe(message)

    pending[0]!.resolve({ ok: true, data: makeResult(request, fingerprint) })
    await search
    state = useEegStore.getState()
    expect(state.activeSearch).toBeNull()
    expect(state.completedByKey).toEqual({})
    expect(state.selectedPattern).toBeNull()
  })

  it('reuses the same completed cache when opening from Library preview in the EEG workbench', async () => {
    const fingerprint = sampleEegFingerprint()
    const meta = metaFor('f1', '/data/a.edf', fingerprint)
    await loadFile(meta)
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(makeResult(request, fingerprint))

    await searchPatterns('spike_sharp')
    expect(detectSpy()).toHaveBeenCalledTimes(1)
    const previewSelection = useEegStore.getState().selectedPattern

    const opened = await useEegWorkbenchStore
      .getState()
      .openEegForViewing({ paths: ['/data/a.edf'] })
    expect(opened).toBe(true)
    expect(useEegStore.getState().activeSearch).toBeNull()
    expect(Object.keys(useEegStore.getState().completedByKey)).toHaveLength(1)

    await searchPatterns('spike_sharp')
    expect(detectSpy()).toHaveBeenCalledTimes(1)
    expect(useEegStore.getState().activeSearch?.status).toBe('completed')
    expect(useEegStore.getState().selectedPattern).toEqual(previewSelection)
  })

  it('dismisses the fingerprint notice', async () => {
    const fingerprint = sampleEegFingerprint()
    await loadFile(metaFor('f1', '/data/a.edf', fingerprint))
    fns.eegDetectPatterns = async (request: EegPatternSearchRequest) =>
      ok(makeResult(request, fingerprint))
    await searchPatterns('spike_sharp')

    mia.emitPatternEvent({
      event: 'file_changed',
      fileId: 'f1',
      path: '/data/a.edf',
      reason: 'fingerprint-changed',
      message: '檔案已變更，原搜尋結果已清除，請重新載入'
    })
    expect(useEegStore.getState().patternNotice).not.toBeNull()
    useEegStore.getState().dismissPatternNotice()
    expect(useEegStore.getState().patternNotice).toBeNull()
  })
})

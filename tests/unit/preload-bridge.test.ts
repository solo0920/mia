import { describe, expect, it, vi } from 'vitest'
import { createMiaBridge, isAllowedEventChannel, isAllowedInvokeChannel } from '../../src/preload/bridge'
import { EVENT_CHANNELS, INVOKE_CHANNELS, IPC } from '../../src/shared/channels'

function makeDeps() {
  const calls: Array<{ channel: string; args: unknown[] }> = []
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const invoke = vi.fn(async (channel: string, ...args: unknown[]): Promise<unknown> => {
    calls.push({ channel, args })
    if (channel === IPC.devtoolsToggle) return { ok: true, data: { open: true } }
    if (channel === IPC.devtoolsGetState) return { ok: true, data: { open: false } }
    if (channel === IPC.eegTest) return { ok: true, data: { state: 'ready' } }
    if (channel === IPC.settingsUpdate) return { ok: false, error: { code: 'VALIDATION_ERROR', message: 'bad' } }
    if (channel === 'explode') throw new Error('boom')
    return { ok: true, data: null }
  })
  const on = vi.fn((channel: string, listener: (payload: unknown) => void) => {
    let set = listeners.get(channel)
    if (!set) {
      set = new Set()
      listeners.set(channel, set)
    }
    set.add(listener)
    return () => set?.delete(listener)
  })
  const getPathForFile = vi.fn((file: File) => `/tmp/${file.name}`)
  return { deps: { invoke, on, getPathForFile }, calls, listeners, invoke, on, getPathForFile }
}

describe('createMiaBridge', () => {
  it('exposes a deeply frozen API surface with every documented member', () => {
    const { deps } = makeDeps()
    const api = createMiaBridge(deps)
    expect(Object.isFrozen(api)).toBe(true)
    expect(Object.isFrozen(api.settings)).toBe(true)
    expect(Object.isFrozen(api.pacs)).toBe(true)
    expect(Object.isFrozen(api.devtools)).toBe(true)
    const expected: Record<string, string[]> = {
      app: ['getInfo', 'getLocations', 'revealDataRoot', 'listProjectDocs', 'openProjectDoc', 'onMenuAction'],
      settings: ['get', 'update', 'resetDefaults', 'addRecent', 'removeRecent', 'clearRecent', 'refreshRecentAvailability'],
      account: ['getState', 'getGoogleConfig', 'saveGoogleConfig', 'signInWithGoogle', 'logout'],
      devtools: ['toggle', 'open', 'close', 'inspect', 'getState', 'onStateChanged'],
      dicom: ['pickFiles', 'pickFolder', 'importPaths', 'render', 'waveformEnvelope', 'getPathForFile'],
      pacs: [
        'listProfiles',
        'saveProfile',
        'deleteProfile',
        'setActiveProfile',
        'testConnection',
        'queryStudies',
        'querySeries',
        'queryInstances',
        'retrieveDicomwebInstance',
        'retrieveDimse',
        'onTransferProgress'
      ],
      eeg: [
        'getStatus',
        'testEngine',
        'restart',
        'pickFile',
        'load',
        'signal',
        'psd',
        'unload',
        'detectPatterns',
        'cancelPatternSearch',
        'getFileFingerprint',
        'onStatusChanged',
        'onPatternEvent'
      ],
      eegStream: ['getStatus', 'start', 'pause', 'resume', 'stop', 'setSpeed', 'onChunk', 'onStatus'],
      backend: ['saveConfig', 'testConnection', 'analyzeEeg'],
      docker: ['overview', 'inspect', 'logs', 'action', 'eegDemo', 'openUrl'],
      datasets: ['list', 'verify'],
      externalValidation: ['pick', 'run', 'reset'],
      library: ['catalog', 'refresh', 'readText', 'inspectQuality', 'qualityReport'],
      sources: ['overview', 'refresh', 'checkHealth'],
      downloads: ['catalog', 'createJob', 'listJobs', 'getJob', 'cancelJob', 'resumeJob'],
      update: ['getState', 'check', 'checkOnStartup', 'download', 'install', 'setFeedUrl', 'openDownloaded', 'onStateChanged'],
      openspec: [
        'overview',
        'acceptanceOverview',
        'acceptanceRecords',
        'readAcceptanceRecord',
        'readDocument',
        'readAcceptanceItem',
        'toggleTask',
        'setAllTasks',
        'preflightApply',
        'apply',
        'cancelApply',
        'getApplyState',
        'onApplyStateChanged',
        'archive',
        'reviewOverview',
        'readReviewReport',
        'setReviewDecision',
        'setDocumentAcceptance',
        'setAcceptanceItem',
        'acceptAllAcceptanceItems',
        'setAcceptanceItemNote',
        'onChanged'
      ],
      clipboard: ['writeText']
    }
    for (const [group, members] of Object.entries(expected)) {
      const obj = (api as unknown as Record<string, Record<string, unknown>>)[group]
      for (const member of members) expect(typeof obj?.[member]).toBe('function')
    }
    expect(api.dicom.getPathForFile(new File(['x'], 'a.dcm'))).toBe('/tmp/a.dcm')
    expect(deps.getPathForFile).toHaveBeenCalled()
  })

  it('routes calls through the fixed allowlist and returns typed Results', async () => {
    const { deps, calls } = makeDeps()
    const api = createMiaBridge(deps)
    const toggled = await api.devtools.toggle()
    expect(toggled).toEqual({ ok: true, data: { open: true } })
    expect(calls[0]).toEqual({ channel: IPC.devtoolsToggle, args: [] })

    await api.devtools.inspect(12, 34)
    expect(calls[1]).toEqual({ channel: IPC.devtoolsInspect, args: [12, 34] })

    await api.pacs.retrieveDimse('p1', 'series', '1.2.3', '1.2.4')
    expect(calls[2]).toEqual({ channel: IPC.pacsRetrieveDimse, args: ['p1', 'series', '1.2.3', '1.2.4'] })

    const config = { clientId: 'client-123.apps.googleusercontent.com' }
    await api.account.saveGoogleConfig(config)
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.accountSaveGoogleConfig, args: [config] })
    await api.account.signInWithGoogle()
    expect(calls[calls.length - 1]?.channel).toBe(IPC.accountSignInWithGoogle)

    // Errors returned by main pass through untouched.
    const failed = await api.settings.update({ pacsTimeoutMs: 50 })
    expect(failed).toEqual({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'bad' } })

    // testEngine omits the optional argument when not provided.
    await api.eeg.testEngine()
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.eegTest, args: [] })
    await api.eeg.testEngine('/usr/bin/python3')
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.eegTest, args: ['/usr/bin/python3'] })
    await api.eeg.testEngine(null)
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.eegTest, args: [null] })

    await api.library.catalog()
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.libraryCatalog, args: [] })
    await api.sources.overview()
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.sourcesOverview, args: [] })
    await api.sources.checkHealth({ sourceKey: 'physionet/physionet-public' })
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.sourcesCheckHealth,
      args: [{ sourceKey: 'physionet/physionet-public' }]
    })
    await api.downloads.catalog()
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.downloadsCatalog, args: [] })
    await api.downloads.createJob({
      sourceKey: 'physionet/physionet-public',
      datasetId: 'eegmmidb',
      version: '1.0.0',
      entryPaths: ['S001/S001R04.edf']
    })
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.downloadsCreateJob,
      args: [
        {
          sourceKey: 'physionet/physionet-public',
          datasetId: 'eegmmidb',
          version: '1.0.0',
          entryPaths: ['S001/S001R04.edf']
        }
      ]
    })
    await api.downloads.listJobs()
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.downloadsListJobs, args: [] })
    await api.library.readText({ sourceId: 'demo@1.0.0', relativePath: 'data.json' })
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.libraryReadText,
      args: [{ sourceId: 'demo@1.0.0', relativePath: 'data.json' }]
    })
    await api.library.inspectQuality('demo@1.0.0', true)
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.libraryInspectQuality,
      args: [{ sourceId: 'demo@1.0.0', verifyHashes: true }]
    })
    await api.library.inspectQuality('demo@1.0.0')
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.libraryInspectQuality,
      args: [{ sourceId: 'demo@1.0.0', verifyHashes: false }]
    })
    await api.library.qualityReport('demo@1.0.0')
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.libraryQualityReport,
      args: [{ sourceId: 'demo@1.0.0' }]
    })

    await api.docker.overview()
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.dockerOverview, args: [] })
    await api.docker.inspect('mia-eeg-demo')
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.dockerInspect, args: ['mia-eeg-demo'] })
    await api.docker.logs({ containerId: 'mia-eeg-demo', tail: 200 })
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.dockerLogs,
      args: [{ containerId: 'mia-eeg-demo', tail: 200 }]
    })
    await api.docker.action({ containerId: 'mia-eeg-demo', action: 'restart' })
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.dockerAction,
      args: [{ containerId: 'mia-eeg-demo', action: 'restart' }]
    })
    await api.docker.eegDemo({ action: 'start' })
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.dockerEegDemo, args: [{ action: 'start' }] })
    await api.docker.openUrl('http://127.0.0.1:8000')
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.dockerOpenUrl, args: ['http://127.0.0.1:8000'] })

    await api.eegStream.getStatus()
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.eegStreamGetStatus, args: [] })
    await api.eegStream.start()
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.eegStreamStart, args: [] })
    await api.eegStream.pause()
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.eegStreamPause, args: [] })
    await api.eegStream.resume()
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.eegStreamResume, args: [] })
    await api.eegStream.stop()
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.eegStreamStop, args: [] })
    await api.eegStream.setSpeed(2)
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.eegStreamSetSpeed, args: [2] })
    await api.openspec.acceptanceOverview()
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.openspecAcceptanceOverview, args: [] })
    await api.openspec.acceptanceRecords()
    expect(calls[calls.length - 1]).toEqual({ channel: IPC.openspecAcceptanceRecords, args: [] })
    const recordInput = { change: 'add-demo' }
    await api.openspec.readAcceptanceRecord(recordInput)
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.openspecReadAcceptanceRecord,
      args: [recordInput]
    })
    await api.openspec.preflightApply('add-demo')
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.openspecPreflightApply,
      args: ['add-demo']
    })
    await api.openspec.reviewOverview()
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.openspecReviewOverview,
      args: []
    })
    await api.openspec.readReviewReport({ id: 'a1-confound-check' })
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.openspecReadReviewReport,
      args: [{ id: 'a1-confound-check' }]
    })
    const reviewDecisionInput = {
      id: 'a1-confound-check',
      contentHash: 'a'.repeat(64),
      decision: 'approved' as const,
      note: '已確認風險揭露'
    }
    await api.openspec.setReviewDecision(reviewDecisionInput)
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.openspecSetReviewDecision,
      args: [reviewDecisionInput]
    })
    const acceptanceInput = {
      change: 'add-demo',
      path: 'openspec/changes/add-demo/proposal.md',
      accepted: true,
      baseHash: 'abc'
    }
    await api.openspec.setDocumentAcceptance(acceptanceInput)
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.openspecSetDocumentAcceptance,
      args: [acceptanceInput]
    })
    const itemInput = {
      change: 'add-demo',
      path: 'src/renderer/src/modules/EegAnalysisWorkbench.tsx'
    }
    await api.openspec.readAcceptanceItem(itemInput)
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.openspecReadAcceptanceItem,
      args: [itemInput]
    })
    const setItemInput = {
      change: 'add-demo',
      index: 0,
      path: 'src/renderer/src/modules/EegAnalysisWorkbench.tsx',
      accepted: true
    }
    await api.openspec.setAcceptanceItem(setItemInput)
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.openspecSetAcceptanceItem,
      args: [setItemInput]
    })
    const acceptAllInput = { change: 'add-demo' }
    await api.openspec.acceptAllAcceptanceItems(acceptAllInput)
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.openspecAcceptAllAcceptanceItems,
      args: [acceptAllInput]
    })
    const setItemNoteInput = {
      change: 'add-demo',
      index: 0,
      path: 'src/renderer/src/modules/EegAnalysisWorkbench.tsx',
      note: '檢查註記'
    }
    await api.openspec.setAcceptanceItemNote(setItemNoteInput)
    expect(calls[calls.length - 1]).toEqual({
      channel: IPC.openspecSetAcceptanceItemNote,
      args: [setItemNoteInput]
    })
  })

  it('never rejects when the IPC transport fails or responds with garbage', async () => {
    const { deps, invoke } = makeDeps()
    const api = createMiaBridge(deps)
    invoke.mockRejectedValueOnce(new Error('ipc broken'))
    const res = await api.app.getInfo()
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.message).toBe('ipc broken')
    invoke.mockResolvedValueOnce('garbage')
    const bad = await api.settings.get()
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      expect(bad.error.code).toBe('INVALID_RESPONSE')
      expect(bad.error.message).toBe('主程序回傳了無效的回應')
    }
  })

  it('enforces fixed invoke and event channel allowlists', () => {
    expect(INVOKE_CHANNELS).not.toContain('evil:channel')
    for (const channel of INVOKE_CHANNELS) expect(isAllowedInvokeChannel(channel)).toBe(true)
    expect(isAllowedInvokeChannel('evil:channel')).toBe(false)
    expect(isAllowedInvokeChannel(IPC.devtoolsStateChanged)).toBe(false)
    for (const channel of EVENT_CHANNELS) expect(isAllowedEventChannel(channel)).toBe(true)
    expect(isAllowedEventChannel('evil:event')).toBe(false)
    expect(isAllowedEventChannel(IPC.dicomRender)).toBe(false)
  })

  it('subscribes only to allowlisted events and unsubscribes cleanly', () => {
    const { deps, listeners, on } = makeDeps()
    const api = createMiaBridge(deps)
    const received: unknown[] = []
    const unsubscribe = api.eeg.onStatusChanged((s) => received.push(s))
    expect(on).toHaveBeenCalledWith(IPC.eegStatusChanged, expect.any(Function))
    expect(EVENT_CHANNELS).toContain(IPC.eegStatusChanged)
    const set = listeners.get(IPC.eegStatusChanged)
    for (const fn of set ?? []) fn({ state: 'ready' })
    expect(received).toEqual([{ state: 'ready' }])
    unsubscribe()
    expect(set?.size ?? 0).toBe(0)
    unsubscribe()

    const cb = vi.fn()
    const offMenu = api.app.onMenuAction(cb)
    const menuSet = listeners.get(IPC.appMenuAction)
    for (const fn of menuSet ?? []) fn({ type: 'navigate', payload: 'dicom' })
    expect(cb).toHaveBeenCalledWith({ type: 'navigate', payload: 'dicom' })
    offMenu()
    expect(menuSet?.size ?? 0).toBe(0)

    // A listener that throws must not break dispatch to other listeners.
    const bad = vi.fn(() => {
      throw new Error('listener failed')
    })
    const good = vi.fn()
    api.devtools.onStateChanged(bad)
    api.devtools.onStateChanged(good)
    for (const fn of listeners.get(IPC.devtoolsStateChanged) ?? []) fn({ open: true })
    expect(good).toHaveBeenCalledWith({ open: true })
  })

  it('exposes a fixed eegStream API without URLs, ports, tokens, tickets, paths or generic invoke', () => {
    const { deps } = makeDeps()
    const api = createMiaBridge(deps)
    expect(Object.isFrozen(api.eegStream)).toBe(true)
    expect(Object.keys(api.eegStream).sort()).toEqual([
      'dspChunk',
      'dspCreate',
      'dspDelete',
      'getStatus',
      'inferenceChunk',
      'inferenceCreateFromJob',
      'inferenceDelete',
      'onChunk',
      'onStatus',
      'pause',
      'resume',
      'setSpeed',
      'start',
      'stop'
    ])
    const serialized = Object.keys(api.eegStream).join(' ')
    for (const forbidden of ['url', 'port', 'token', 'ticket', 'path', 'invoke', 'send', 'websocket']) {
      expect(serialized.toLowerCase()).not.toContain(forbidden)
    }
    for (const forbiddenChannel of [
      'eeg-stream:invoke',
      'eeg-stream:url',
      'eeg-stream:token',
      'eeg-stream:ticket',
      'eeg-stream:open'
    ]) {
      expect(isAllowedInvokeChannel(forbiddenChannel)).toBe(false)
      expect(isAllowedEventChannel(forbiddenChannel)).toBe(false)
    }
    expect(INVOKE_CHANNELS).toContain(IPC.eegStreamStart)
    expect(INVOKE_CHANNELS).toContain(IPC.eegStreamSetSpeed)
    expect(INVOKE_CHANNELS).toContain(IPC.eegStreamDspCreate)
    expect(INVOKE_CHANNELS).toContain(IPC.eegStreamDspChunk)
    expect(INVOKE_CHANNELS).toContain(IPC.eegStreamDspDelete)
    expect(EVENT_CHANNELS).toContain(IPC.eegStreamChunk)
    expect(EVENT_CHANNELS).toContain(IPC.eegStreamStatus)
  })

  it('subscribes to eegStream chunk/status events only via allowlisted channels', () => {
    const { deps, listeners, on } = makeDeps()
    const api = createMiaBridge(deps)
    const chunks: unknown[] = []
    const statuses: unknown[] = []
    const offChunk = api.eegStream.onChunk((c) => chunks.push(c))
    const offStatus = api.eegStream.onStatus((s) => statuses.push(s))
    expect(on).toHaveBeenCalledWith(IPC.eegStreamChunk, expect.any(Function))
    expect(on).toHaveBeenCalledWith(IPC.eegStreamStatus, expect.any(Function))
    for (const fn of listeners.get(IPC.eegStreamChunk) ?? []) fn({ type: 'chunk', sequence: 0 })
    for (const fn of listeners.get(IPC.eegStreamStatus) ?? []) fn({ connectionState: 'connected' })
    expect(chunks).toEqual([{ type: 'chunk', sequence: 0 }])
    expect(statuses).toEqual([{ connectionState: 'connected' }])
    offChunk()
    offStatus()
    offChunk()
    expect(listeners.get(IPC.eegStreamChunk)?.size ?? 0).toBe(0)
    expect(listeners.get(IPC.eegStreamStatus)?.size ?? 0).toBe(0)
  })

  it('handles getPathForFile failures without throwing', () => {
    const { deps, getPathForFile } = makeDeps()
    getPathForFile.mockImplementation(() => {
      throw new Error('no path')
    })
    const api = createMiaBridge(deps)
    expect(api.dicom.getPathForFile(new File(['x'], 'x.dcm'))).toBe('')
  })

  it('exposes fixed EEG pattern methods and validates allowlisted pattern events', async () => {
    const { deps, calls, listeners, on } = makeDeps()
    const api = createMiaBridge(deps)
    expect(Object.isFrozen(api.eeg)).toBe(true)
    const request = { searchId: 'search-1', fileId: 'f1', topN: 50 }
    await api.eeg.detectPatterns(request)
    expect(calls.at(-1)).toEqual({ channel: IPC.eegPatternDetect, args: [request] })
    await api.eeg.cancelPatternSearch('search-1')
    expect(calls.at(-1)).toEqual({ channel: IPC.eegPatternCancel, args: ['search-1'] })
    await api.eeg.getFileFingerprint('f1')
    expect(calls.at(-1)).toEqual({ channel: IPC.eegPatternFingerprint, args: ['f1'] })

    expect(INVOKE_CHANNELS).toContain(IPC.eegPatternDetect)
    expect(INVOKE_CHANNELS).toContain(IPC.eegPatternCancel)
    expect(INVOKE_CHANNELS).toContain(IPC.eegPatternFingerprint)
    expect(EVENT_CHANNELS).toContain(IPC.eegPatternEvent)
    expect(isAllowedInvokeChannel(IPC.eegPatternEvent)).toBe(false)
    expect(isAllowedEventChannel(IPC.eegPatternDetect)).toBe(false)
    for (const channel of [
      'eeg:pattern-spawn',
      'eeg:pattern-token',
      'eeg:pattern-arbitrary'
    ]) {
      expect(isAllowedInvokeChannel(channel)).toBe(false)
      expect(isAllowedEventChannel(channel)).toBe(false)
    }

    const received: unknown[] = []
    const off = api.eeg.onPatternEvent((event) => received.push(event))
    expect(on).toHaveBeenCalledWith(IPC.eegPatternEvent, expect.any(Function))
    const fingerprint = {
      sha256: 'a'.repeat(64),
      sizeBytes: 10,
      mtimeMs: 20,
      source: 'sha256' as const
    }
    const validEvent = {
      type: 'eeg_pattern_event',
      event: 'fingerprint_upgraded',
      fileId: 'f1',
      path: '/tmp/a.edf',
      dataFingerprint: fingerprint,
      loadGeneration: 1,
      rekeyedCacheEntries: 2,
      extra: 'must-not-pass'
    }
    for (const fn of listeners.get(IPC.eegPatternEvent) ?? []) {
      fn(validEvent)
      fn({ type: 'eeg_pattern_event', event: 'unknown_event', fileId: 'f1' })
      fn({ type: 'eeg_pattern_event', event: 'file_changed', fileId: 'f1' })
    }
    expect(received).toEqual([
      {
        event: 'fingerprint_upgraded',
        fileId: 'f1',
        path: '/tmp/a.edf',
        dataFingerprint: fingerprint,
        loadGeneration: 1,
        rekeyedCacheEntries: 2
      }
    ])
    off()
    expect(listeners.get(IPC.eegPatternEvent)?.size ?? 0).toBe(0)
  })

  it('exposes the frozen eegAnalysis allowlist API and rejects non-allowlisted channels', async () => {
    const { deps, calls, listeners, on } = makeDeps()
    const api = createMiaBridge(deps)
    expect(Object.isFrozen(api.eegAnalysis)).toBe(true)
    expect(Object.keys(api.eegAnalysis).sort()).toEqual([
      'cancelJob',
      'exportResult',
      'getJob',
      'getRun',
      'getRuntimeStatus',
      'getSourceInfo',
      'listJobs',
      'listRuns',
      'loadResult',
      'onJobEvent',
      'preview',
      'retryJob',
      'runFoundationTool',
      'saveReport',
      'startJob'
    ])
    const methodNames = Object.keys(api.eegAnalysis).join(' ')
    for (const forbidden of ['url', 'token', 'invoke', 'spawn', 'shell']) {
      expect(methodNames.toLowerCase()).not.toContain(forbidden)
    }
    for (const channel of [
      'eeg-analysis:arbitrary',
      'eeg-analysis:read-file',
      'eeg-analysis:spawn',
      'eeg-analysis:network',
      'eeg-analysis:token'
    ]) {
      expect(isAllowedInvokeChannel(channel)).toBe(false)
      expect(isAllowedEventChannel(channel)).toBe(false)
    }
    for (const channel of [
      IPC.eegAnalysisGetRuntimeStatus,
      IPC.eegAnalysisPreview,
      IPC.eegAnalysisStartJob,
      IPC.eegAnalysisCancelJob,
      IPC.eegAnalysisGetJobs,
      IPC.eegAnalysisGetJob,
      IPC.eegAnalysisRetryJob,
      IPC.eegAnalysisListRuns,
      IPC.eegAnalysisGetRun,
      IPC.eegAnalysisLoadResult,
      IPC.eegAnalysisExportResult,
      IPC.eegAnalysisRunFoundationTool
    ]) {
      expect(INVOKE_CHANNELS).toContain(channel)
      expect(isAllowedInvokeChannel(channel)).toBe(true)
    }
    expect(EVENT_CHANNELS).toContain(IPC.eegAnalysisJobEvent)
    expect(isAllowedEventChannel(IPC.eegAnalysisJobEvent)).toBe(true)

    await api.eegAnalysis.getRuntimeStatus()
    expect(calls.at(-1)).toEqual({ channel: IPC.eegAnalysisGetRuntimeStatus, args: [] })
    await api.eegAnalysis.getRuntimeStatus(true)
    expect(calls.at(-1)).toEqual({ channel: IPC.eegAnalysisGetRuntimeStatus, args: [true] })
    await api.eegAnalysis.cancelJob('job-1')
    expect(calls.at(-1)).toEqual({ channel: IPC.eegAnalysisCancelJob, args: ['job-1'] })
    await api.eegAnalysis.getJob('job-1')
    expect(calls.at(-1)).toEqual({ channel: IPC.eegAnalysisGetJob, args: ['job-1'] })
    await api.eegAnalysis.retryJob('job-1')
    expect(calls.at(-1)).toEqual({ channel: IPC.eegAnalysisRetryJob, args: ['job-1'] })
    await api.eegAnalysis.listRuns()
    expect(calls.at(-1)).toEqual({ channel: IPC.eegAnalysisListRuns, args: [] })
    await api.eegAnalysis.getRun('run-1')
    expect(calls.at(-1)).toEqual({ channel: IPC.eegAnalysisGetRun, args: ['run-1'] })
    await api.eegAnalysis.loadResult('run-1')
    expect(calls.at(-1)).toEqual({ channel: IPC.eegAnalysisLoadResult, args: ['run-1'] })
    await api.eegAnalysis.exportResult('run-1', 'fif')
    expect(calls.at(-1)).toEqual({ channel: IPC.eegAnalysisExportResult, args: ['run-1', 'fif'] })
    await api.eegAnalysis.runFoundationTool({
      sourcePath: '/tmp/source.edf',
      operation: 'quality',
      params: {}
    })
    expect(calls.at(-1)).toEqual({
      channel: IPC.eegAnalysisRunFoundationTool,
      args: [{ sourcePath: '/tmp/source.edf', operation: 'quality', params: {} }]
    })
    const received: unknown[] = []
    const off = api.eegAnalysis.onJobEvent((event) => received.push(event))
    expect(on).toHaveBeenCalledWith(IPC.eegAnalysisJobEvent, expect.any(Function))
    for (const fn of listeners.get(IPC.eegAnalysisJobEvent) ?? []) fn({ type: 'job' })
    expect(received).toEqual([{ type: 'job' }])
    off()
    expect(listeners.get(IPC.eegAnalysisJobEvent)?.size ?? 0).toBe(0)
  })
})

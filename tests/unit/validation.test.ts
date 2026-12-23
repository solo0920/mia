import { describe, expect, it } from 'vitest'
import {
  validateAnalysisCancelJobRequest,
  validateAnalysisErrorPayload,
  validateAnalysisJob,
  validateAnalysisJobEvent,
  validateAnalysisPreviewRequest,
  validateAnalysisPreviewResult,
  validateAnalysisRecipeShape,
  validateAnalysisRunManifest,
  validateAnalysisStartJobRequest,
  sanitizeAnalysisMessage,
  validateDicomRenderRequest,
  validateDockerActionRequest,
  validateDockerContainerId,
  validateDockerEegDemoRequest,
  validateDockerLogsRequest,
  validateDockerServiceUrl,
  validateEegFileFingerprint,
  validateEegPatternEvent,
  validateEegPatternSearchId,
  validateEegPatternSearchRequest,
  validateEegSignalRequest,
  validateGoogleAuthConfigInput,
  validatePacsProfileInput,
  validatePacsQuery,
  validateSettingsUpdate
} from '../../src/shared/validation'

describe('validateSettingsUpdate', () => {
  it('accepts valid partial updates and normalises pythonPath', () => {
    const res = validateSettingsUpdate({ pythonPath: '  /usr/bin/python3 ', pacsTimeoutMs: 20000, eegDefaultWindowSec: 5 })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value).toEqual({ pythonPath: '/usr/bin/python3', pacsTimeoutMs: 20000, eegDefaultWindowSec: 5 })
    }
    const empty = validateSettingsUpdate({ pythonPath: '   ' })
    expect(empty.ok && empty.value.pythonPath).toBeNull()
  })

  it('rejects out-of-range timeouts and windows', () => {
    const res = validateSettingsUpdate({ pacsTimeoutMs: 50, eegDefaultWindowSec: 120 })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errors.map((e) => e.field)).toEqual(['pacsTimeoutMs', 'eegDefaultWindowSec'])
    }
  })

  it('rejects unknown fields and non-integers', () => {
    expect(validateSettingsUpdate({ foo: 1 }).ok).toBe(false)
    expect(validateSettingsUpdate({ pacsTimeoutMs: 1500.5 }).ok).toBe(false)
    expect(validateSettingsUpdate(null).ok).toBe(false)
    expect(validateSettingsUpdate({}).ok).toBe(false)
  })

  it('clamps layout widths and validates collapse flag', () => {
    const res = validateSettingsUpdate({ layout: { asideWidth: 900, sidePaneWidth: 10, sidePaneCollapsed: true } })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value.layout).toEqual({ asideWidth: 420, sidePaneWidth: 240, sidePaneCollapsed: true })
    expect(validateSettingsUpdate({ layout: { sidePaneCollapsed: 'yes' } }).ok).toBe(false)
  })

  it('validates lastModule', () => {
    expect(validateSettingsUpdate({ ui: { lastModule: 'eeg' } }).ok).toBe(true)
    expect(validateSettingsUpdate({ ui: { lastModule: 'bogus' } }).ok).toBe(false)
  })

  it('validates navOrder as a full permutation of module ids', () => {
    const order = ['settings', 'eeg', 'pacs', 'dicom', 'downloads', 'library', 'home', 'openspec', 'acceptance-records', 'pytorch', 'docker']
    const res = validateSettingsUpdate({ ui: { navOrder: order } })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value.ui?.navOrder).toEqual(order)
    expect(validateSettingsUpdate({ ui: { navOrder: ['home'] } }).ok).toBe(false)
    expect(validateSettingsUpdate({ ui: { navOrder: [...order.slice(0, 10), 'home'] } }).ok).toBe(false)
    expect(validateSettingsUpdate({ ui: { navOrder: [...order.slice(0, 10), 'bogus'] } }).ok).toBe(false)
  })
})

describe('validateGoogleAuthConfigInput', () => {
  it('accepts a trimmed client id with optional secret and clear flag', () => {
    const res = validateGoogleAuthConfigInput({
      clientId: ' client-123.apps.googleusercontent.com ',
      clientSecret: ' secret '
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value).toEqual({
        clientId: 'client-123.apps.googleusercontent.com',
        clientSecret: 'secret'
      })
    }
    expect(validateGoogleAuthConfigInput({ clientId: 'id', clearClientSecret: true })).toEqual({
      ok: true,
      value: { clientId: 'id', clearClientSecret: true }
    })
  })

  it('rejects missing ids, whitespace inside ids and conflicting secret flags', () => {
    expect(validateGoogleAuthConfigInput(null).ok).toBe(false)
    expect(validateGoogleAuthConfigInput({ clientId: '   ' }).ok).toBe(false)
    expect(validateGoogleAuthConfigInput({ clientId: 'a b' }).ok).toBe(false)
    expect(validateGoogleAuthConfigInput({ clientId: 'a'.repeat(257) }).ok).toBe(false)
    expect(
      validateGoogleAuthConfigInput({ clientId: 'id', clientSecret: 's', clearClientSecret: true }).ok
    ).toBe(false)
    expect(validateGoogleAuthConfigInput({ clientId: 'id', clientSecret: 42 }).ok).toBe(false)
  })
})

describe('validatePacsProfileInput', () => {
  it('validates a DICOMweb profile', () => {
    const res = validatePacsProfileInput({
      name: ' Local PACS ',
      protocol: 'dicomweb',
      baseUrl: 'https://pacs.example.org/dicom-web/',
      authType: 'basic',
      username: 'alice',
      secret: 's3cret',
      verifyTls: false
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value.input).toMatchObject({
        name: 'Local PACS',
        protocol: 'dicomweb',
        baseUrl: 'https://pacs.example.org/dicom-web',
        authType: 'basic',
        username: 'alice',
        secret: 's3cret',
        verifyTls: false
      })
      expect(res.value.keepExistingSecret).toBe(false)
    }
  })

  it('rejects missing scheme and invalid port', () => {
    const web = validatePacsProfileInput({ name: 'x', protocol: 'dicomweb', baseUrl: 'pacs.example.org' })
    expect(web.ok).toBe(false)
    if (!web.ok) expect(web.errors[0].field).toBe('baseUrl')

    const dimse = validatePacsProfileInput({
      name: 'x',
      protocol: 'dimse',
      host: '10.0.0.5',
      port: 70000,
      calledAeTitle: 'PACS',
      callingAeTitle: 'MIA'
    })
    expect(dimse.ok).toBe(false)
    if (!dimse.ok) expect(dimse.errors[0].field).toBe('port')
  })

  it('keeps existing secret when editing without re-entering it', () => {
    const res = validatePacsProfileInput(
      { name: 'p', protocol: 'dicomweb', baseUrl: 'http://localhost:8080', authType: 'bearer' },
      { hasExistingSecret: true }
    )
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value.keepExistingSecret).toBe(true)
      expect(res.value.input.secret).toBeUndefined()
    }
    const fresh = validatePacsProfileInput({
      name: 'p',
      protocol: 'dicomweb',
      baseUrl: 'http://localhost:8080',
      authType: 'bearer'
    })
    expect(fresh.ok).toBe(false)
  })

  it('validates DIMSE fields', () => {
    const res = validatePacsProfileInput({
      name: 'Legacy',
      protocol: 'dimse',
      host: 'pacs.local',
      port: 11112,
      calledAeTitle: 'ANY-SCP',
      callingAeTitle: 'MIA-SCU'
    })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value.input).toMatchObject({ host: 'pacs.local', port: 11112, calledAeTitle: 'ANY-SCP' })
    const bad = validatePacsProfileInput({
      name: 'Legacy',
      protocol: 'dimse',
      host: 'http://pacs.local',
      port: 11112,
      calledAeTitle: '',
      callingAeTitle: '12345678901234567'
    })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.errors.map((e) => e.field)).toEqual(['host', 'calledAeTitle', 'callingAeTitle'])
  })
})

describe('Docker request validators', () => {
  it('validates container ids and log tail bounds', () => {
    expect(validateDockerContainerId('mia-eeg-demo')).toEqual({ ok: true, value: 'mia-eeg-demo' })
    expect(validateDockerContainerId('  ')).toEqual({ ok: false, errors: [{ field: 'containerId', message: 'containerId 必須是非空字串' }] })
    expect(validateDockerContainerId('bad/id').ok).toBe(false)
    expect(validateDockerContainerId('-starts-with-dash').ok).toBe(false)
    expect(validateDockerContainerId('a'.repeat(201)).ok).toBe(false)
    expect(validateDockerLogsRequest({ containerId: 'demo' })).toEqual({
      ok: true,
      value: { containerId: 'demo', tail: 200 }
    })
    expect(validateDockerLogsRequest({ containerId: 'demo', tail: 500 })).toEqual({
      ok: true,
      value: { containerId: 'demo', tail: 500 }
    })
    expect(validateDockerLogsRequest({ containerId: 'demo', tail: 0 }).ok).toBe(false)
    expect(validateDockerLogsRequest({ containerId: 'demo', tail: 1001 }).ok).toBe(false)
    expect(validateDockerLogsRequest({ containerId: 'demo', tail: 1.5 }).ok).toBe(false)
    expect(validateDockerLogsRequest(null).ok).toBe(false)
  })

  it('validates actions, demo requests and loopback service URLs', () => {
    expect(validateDockerActionRequest({ containerId: 'demo', action: 'restart' })).toEqual({
      ok: true,
      value: { containerId: 'demo', action: 'restart' }
    })
    expect(validateDockerActionRequest({ containerId: 'demo', action: 'delete' }).ok).toBe(false)
    expect(validateDockerActionRequest({ containerId: '', action: 'start' }).ok).toBe(false)
    expect(validateDockerEegDemoRequest({ action: 'start' })).toEqual({
      ok: true,
      value: { action: 'start' }
    })
    expect(validateDockerEegDemoRequest({ action: 'stop' })).toEqual({
      ok: true,
      value: { action: 'stop' }
    })
    expect(validateDockerEegDemoRequest({ action: 'rebuild' })).toEqual({
      ok: true,
      value: { action: 'rebuild' }
    })
    expect(validateDockerEegDemoRequest({ action: 'restart' }).ok).toBe(false)
    expect(validateDockerEegDemoRequest('start').ok).toBe(false)

    expect(validateDockerServiceUrl('http://127.0.0.1:8000/health')).toEqual({
      ok: true,
      value: 'http://127.0.0.1:8000/health'
    })
    expect(validateDockerServiceUrl('http://localhost:8042').ok).toBe(true)
    expect(validateDockerServiceUrl('https://[::1]:8000').ok).toBe(true)
    expect(validateDockerServiceUrl('http://example.com').ok).toBe(false)
    expect(validateDockerServiceUrl('file:///etc/passwd').ok).toBe(false)
    expect(validateDockerServiceUrl('http://user:pass@localhost:8000').ok).toBe(false)
    expect(validateDockerServiceUrl('javascript:alert(1)').ok).toBe(false)
    expect(validateDockerServiceUrl('').ok).toBe(false)
    expect(validateDockerServiceUrl(`http://127.0.0.1:8000/${'a'.repeat(2100)}`).ok).toBe(false)
  })
})

describe('request validators', () => {
  it('validates DICOM render requests', () => {
    expect(validateDicomRenderRequest({ instanceId: 'a', frame: 0, windowCenter: 40, windowWidth: 400 }).ok).toBe(true)
    expect(validateDicomRenderRequest({ instanceId: '' }).ok).toBe(false)
    expect(validateDicomRenderRequest({ instanceId: 'a', windowWidth: 0 }).ok).toBe(false)
    expect(validateDicomRenderRequest({ instanceId: 'a', frame: -1 }).ok).toBe(false)
  })

  it('validates EEG signal requests', () => {
    expect(validateEegSignalRequest({ fileId: 'f', channels: ['Fz'], t0: 0, t1: 10, widthPx: 800 }).ok).toBe(true)
    expect(validateEegSignalRequest({ fileId: 'f', channels: ['Fz'], t0: 5, t1: 5, widthPx: 800 }).ok).toBe(false)
    expect(validateEegSignalRequest({ fileId: 'f', channels: 'Fz', t0: 0, t1: 1, widthPx: 800 }).ok).toBe(false)
    expect(validateEegSignalRequest({ fileId: 'f', channels: ['Fz'], t0: 0, t1: 1, widthPx: 0 }).ok).toBe(false)
  })

  it('validates EEG pattern search requests and identifiers', () => {
    const request = {
      searchId: 'search-1:abc_DEF',
      fileId: 'f1',
      kinds: ['spike_sharp', 'focal_delta'],
      topN: 25
    }
    const ok = validateEegPatternSearchRequest(request)
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.value).toEqual(request)
    const profiled = {
      ...request,
      profile: 'high_sensitivity' as const,
      sensitivity: 1.25
    }
    const okProfiled = validateEegPatternSearchRequest(profiled)
    expect(okProfiled.ok).toBe(true)
    if (okProfiled.ok) expect(okProfiled.value).toEqual(profiled)
    expect(validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1' }).ok).toBe(true)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', profile: 'ultra' }).ok
    ).toBe(false)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', profile: 1 }).ok
    ).toBe(false)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', sensitivity: 0.49 }).ok
    ).toBe(false)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', sensitivity: 1.51 }).ok
    ).toBe(false)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', sensitivity: '1' }).ok
    ).toBe(false)
    expect(validateEegPatternSearchId('s1').ok).toBe(true)
    expect(validateEegPatternSearchId('').ok).toBe(false)
    expect(validateEegPatternSearchId('a'.repeat(129)).ok).toBe(false)
    expect(validateEegPatternSearchId('bad id').ok).toBe(false)
    expect(validateEegPatternSearchId('../bad').ok).toBe(false)
    expect(validateEegPatternSearchRequest({ searchId: 's1', fileId: '' }).ok).toBe(false)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', unknown: true }).ok
    ).toBe(false)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', kinds: [] }).ok
    ).toBe(false)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', kinds: ['bad'] }).ok
    ).toBe(false)
    expect(
      validateEegPatternSearchRequest({
        searchId: 's1',
        fileId: 'f1',
        kinds: ['spike_sharp', 'spike_sharp']
      }).ok
    ).toBe(false)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', topN: 0 }).ok
    ).toBe(false)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', topN: 1001 }).ok
    ).toBe(false)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', topN: 1.5 }).ok
    ).toBe(false)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', engine: 'pytorch' }).ok
    ).toBe(true)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', engine: 'heuristic' }).ok
    ).toBe(true)
    expect(
      validateEegPatternSearchRequest({ searchId: 's1', fileId: 'f1', engine: 'onnx' }).ok
    ).toBe(false)
  })

  it('validates fingerprint payloads and allowlisted pattern events', () => {
    const fingerprint = {
      sha256: 'a'.repeat(64),
      sizeBytes: 123,
      mtimeMs: 456,
      source: 'sha256'
    }
    expect(validateEegFileFingerprint(fingerprint).ok).toBe(true)
    expect(validateEegFileFingerprint({ ...fingerprint, source: 'stat-fallback', sha256: null }).ok).toBe(true)
    expect(validateEegFileFingerprint({ ...fingerprint, source: 'bogus' }).ok).toBe(false)
    expect(validateEegFileFingerprint({ ...fingerprint, source: 'sha256', sha256: null }).ok).toBe(false)
    expect(validateEegFileFingerprint({ ...fingerprint, sha256: 'XYZ' }).ok).toBe(false)
    expect(validateEegFileFingerprint({ ...fingerprint, extra: true }).ok).toBe(false)

    const upgraded = validateEegPatternEvent({
      type: 'eeg_pattern_event',
      event: 'fingerprint_upgraded',
      fileId: 'f1',
      path: '/tmp/a.edf',
      dataFingerprint: fingerprint,
      loadGeneration: 2,
      rekeyedCacheEntries: 1,
      ignored: 'drop-me'
    })
    expect(upgraded.ok).toBe(true)
    if (upgraded.ok) {
      expect(upgraded.value).toEqual({
        event: 'fingerprint_upgraded',
        fileId: 'f1',
        path: '/tmp/a.edf',
        dataFingerprint: fingerprint,
        loadGeneration: 2,
        rekeyedCacheEntries: 1
      })
    }
    expect(
      validateEegPatternEvent({
        event: 'fingerprint_hash_failed',
        fileId: 'f1',
        path: '/tmp/a.edf',
        dataFingerprint: fingerprint
      }).ok
    ).toBe(true)
    const changed = validateEegPatternEvent({
      event: 'file_changed',
      fileId: 'f2',
      oldFileId: 'f1',
      newFileId: 'f2',
      path: '/tmp/a.edf',
      reason: 'fingerprint-changed',
      message: '檔案已變更，已重新載入，原搜尋結果已清除',
      dataFingerprint: fingerprint
    })
    expect(changed.ok).toBe(true)
    expect(validateEegPatternEvent({ event: 'unknown', fileId: 'f1', path: '/tmp/a.edf' }).ok).toBe(false)
    expect(
      validateEegPatternEvent({
        type: 'other',
        event: 'file_changed',
        fileId: 'f1',
        path: '/tmp/a.edf',
        reason: 'x',
        message: 'y'
      }).ok
    ).toBe(false)
    expect(
      validateEegPatternEvent({
        event: 'fingerprint_upgraded',
        fileId: 'f1',
        path: '/tmp/a.edf',
        dataFingerprint: fingerprint,
        loadGeneration: -1,
        rekeyedCacheEntries: 0
      }).ok
    ).toBe(false)
  })

  it('validates PACS queries', () => {
    expect(validatePacsQuery({ patientName: ' DOE ', modality: 'CT', studyDateFrom: '20240101', studyDateTo: '20241231' }).ok).toBe(true)
    expect(validatePacsQuery({ studyDateFrom: '2024-01-01' }).ok).toBe(false)
    expect(validatePacsQuery({ studyDateFrom: '20241231', studyDateTo: '20240101' }).ok).toBe(false)
    expect(validatePacsQuery({ unknown: 'x' }).ok).toBe(false)
  })
})

describe('analysis schema validation', () => {
  const recipe = {
    schema_version: 1,
    operator_catalog_version: 'eeg-analysis-foundation-1',
    input: { sha256: 'a'.repeat(64), format: 'EDF' },
    excluded_channels: ['Cz'],
    steps: [
      {
        id: 'step-1',
        op: 'filter',
        op_version: '1',
        params: { high_pass_hz: 1, low_pass_hz: 40, notch_hz: [60] }
      },
      { id: 'step-2', op: 'average_reference', op_version: '1', params: {} }
    ]
  }

  it('validates Recipe and rejects unknown operator/filter errors', () => {
    expect(validateAnalysisRecipeShape(recipe).ok).toBe(true)
    expect(validateAnalysisRecipeShape({ ...recipe, extra: true }).ok).toBe(false)
    const badOp = JSON.parse(JSON.stringify(recipe))
    badOp.steps[0].op = 'resample'
    expect(validateAnalysisRecipeShape(badOp).ok).toBe(false)
    const badFreq = JSON.parse(JSON.stringify(recipe))
    badFreq.steps[0].params.high_pass_hz = 50
    expect(validateAnalysisRecipeShape(badFreq).ok).toBe(false)
    const nanFreq = JSON.parse(JSON.stringify(recipe))
    nanFreq.steps[0].params.high_pass_hz = Number.NaN
    expect(validateAnalysisRecipeShape(nanFreq).ok).toBe(false)
  })

  it('validates preview/start/cancel requests', () => {
    expect(
      validateAnalysisPreviewRequest({
        sourcePath: '/tmp/a.edf',
        recipe,
        targetRange: { t0: 0, t1: 1 }
      }).ok
    ).toBe(true)
    expect(
      validateAnalysisPreviewRequest({ sourcePath: '/tmp/a.edf', recipe, targetRange: { t0: 2, t1: 1 } }).ok
    ).toBe(false)
    expect(
      validateAnalysisStartJobRequest({ sourcePath: '/tmp/a.edf', recipe, timeoutMs: 1000 }).ok
    ).toBe(true)
    expect(
      validateAnalysisStartJobRequest({ sourcePath: '/tmp/a.edf', recipe, retryOf: '../bad' }).ok
    ).toBe(false)
    expect(validateAnalysisCancelJobRequest({ jobId: 'job-1' }).ok).toBe(true)
    expect(validateAnalysisCancelJobRequest({ jobId: '../bad' }).ok).toBe(false)
  })

  it('validates job events, preview results, manifest and error payloads', () => {
    const job = {
      jobId: 'job-1',
      runId: 'run-1',
      status: 'queued',
      retryOf: null,
      sourcePath: '/tmp/a.edf',
      recipe,
      recipeSha256: null,
      inputSha256: 'a'.repeat(64),
      progress: { phase: 'queued', percent: 0 },
      createdAt: '2026-12-21T00:00:00Z',
      startedAt: null,
      finishedAt: null,
      updatedAt: '2026-12-21T00:00:00Z',
      durationMs: null,
      error: null,
      manifest: null,
      manifestSha256: null,
      artifacts: [],
      stagedDir: null,
      publishedRunId: null
    }
    expect(validateAnalysisJob(job).ok).toBe(true)
    expect(validateAnalysisJob({ ...job, status: 'bogus' }).ok).toBe(false)
    expect(validateAnalysisJobEvent({ type: 'job', job }).ok).toBe(true)
    expect(validateAnalysisJobEvent({ type: 'other', job }).ok).toBe(false)
    expect(
      validateAnalysisPreviewResult({
        kind: 'preview',
        formal: false,
        is_formal: false,
        preview: true,
        recipe,
        recipe_sha256: 'b'.repeat(64),
        input_sha256: 'a'.repeat(64),
        sfreq: 256,
        target_range: { t0: 0, t1: 1 },
        read_range: { t0: 0, t1: 1 },
        padding_before_samples: 10,
        padding_after_samples: 10,
        boundary_limited: false,
        boundary_sides: [],
        channels: []
      }).ok
    ).toBe(true)
    expect(validateAnalysisPreviewResult({ kind: 'preview', formal: true }).ok).toBe(false)
    expect(validateAnalysisRunManifest(null).ok).toBe(false)
    expect(validateAnalysisErrorPayload({ code: 'INPUT_CHANGED_DURING_RUN', message: 'changed' }).ok).toBe(true)
    expect(validateAnalysisErrorPayload({ code: '', message: '' }).ok).toBe(false)
    expect(sanitizeAnalysisMessage('failed /Users/alice/secret.edf token=abc\nstack')).not.toContain('/Users/alice')
    expect(sanitizeAnalysisMessage('failed /Users/alice/secret.edf token=abc')).not.toContain('abc')
  })
})

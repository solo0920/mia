import { vi } from 'vitest'
import { DEFAULT_LAYOUT } from '../../../src/shared/layout'
import { DEFAULT_NAV_ORDER } from '../../../src/shared/nav-order'
import { analyzePyTorchSource } from '../../../src/shared/pytorch-analysis'
import type {
  AnalysisCancelJobResult,
  AnalysisExportResult,
  AnalysisFoundationRequest,
  AnalysisFoundationToolResult,
  AnalysisJob,
  AnalysisJobEvent,
  AnalysisLoadedResult,
  AnalysisPreviewRequest,
  AnalysisPreviewResult,
  AnalysisRunDetail,
  AnalysisRunSummary,
  AnalysisRuntimeStatus,
  AnalysisSaveReportInput,
  AnalysisSaveReportResult,
  AnalysisStartJobRequest,
  AccountState,
  AccountUser,
  AppInfo,
  AppLocations,
  GoogleAuthConfigInput,
  GoogleAuthConfigState,
  BackendBandPowers,
  BackendConfigInput,
  BackendConnectionStatus,
  BackendEegAnalysisResult,
  DevToolsState,
  DockerActionRequest,
  DockerContainerDetail,
  DockerContainerSummary,
  DockerEegDemoRequest,
  DockerLogsRequest,
  DockerLogsResult,
  DockerOverview,
  DicomImportResult,
  DicomInstanceMeta,
  DicomRenderRequest,
  DicomRenderResult,
  DicomWaveformEnvelopeRequest,
  DicomWaveformEnvelopeResult,
  EegFileFingerprint,
  EegFileFingerprintResult,
  EegMetadata,
  EegPatternArtifactRequest,
  EegPatternArtifactResult,
  EegPatternCancelResult,
  EegPatternCandidate,
  EegPatternEvent,
  EegPatternGroup,
  EegPatternKind,
  EegPatternSearchRequest,
  EegPatternSearchResult,
  EegPsdResult,
  EegSignalRequest,
  EegSignalResult,
  EegStreamChunkEvent,
  EegStreamInferenceChunkRequest,
  EegStreamInferenceChunkResult,
  EegStreamInferenceCreateInput,
  EegStreamInferenceDeleteResult,
  EegStreamInferenceSession,
  EegStreamStatus,
  ExternalValidationReport,
  ExternalValidationSelection,
  DspChunkRequest,
  DspCreateRequest,
  DspDeleteResult,
  DspPacketResult,
  DspSessionResult,
  DeploymentParquetRecordResult,
  DeploymentParquetRecordRequest,
  EngineStatus,
  ImportedCodeTheme,
  MenuAction,
  MiaApi,
  OpenSpecAcceptanceRecordDetail,
  OpenSpecAcceptanceRecordSummary,
  OpenSpecAcceptanceRecordsOverview,
  PacsConnectionStatus,
  PacsInstance,
  PacsInstanceRef,
  PacsProfile,
  PacsProfileInput,
  PacsProfilesState,
  PacsQuery,
  ProjectDoc,
  PacsRetrieveResult,
  PacsSeries,
  PacsStudy,
  PacsTransferProgress,
  PyTorchAcceptanceDataset,
  PyTorchAdaptInput,
  PyTorchAdaptReport,
  PyTorchAutomationContext,
  PyTorchAutomationEvaluationInput,
  PyTorchAutomationEvaluationReport,
  PyTorchAutomationHoldoutLock,
  PyTorchAutomationHpoInput,
  PyTorchAutomationPromotionInput,
  PyTorchAutomationProvenanceInput,
  PyTorchAutomationProvenanceResult,
  PyTorchAutomationProvenanceVerifyInput,
  PyTorchAutomationQualityInput,
  PyTorchAutomationQualityReport,
  PyTorchAutomationReloadInput,
  PyTorchAutomationTriggerInput,
  PyTorchAutomationVerifyResult,
  PyTorchBenchmarkReport,
  PyTorchComparisonReport,
  PyTorchDeploymentActionResult,
  PyTorchEvaluationReport,
  PyTorchExportReport,
  PyTorchEvaluationRequest,
  PyTorchExperimentReport,
  PyTorchExperimentSubmitInput,
  PyTorchHpoStudy,
  PyTorchInterpretabilityReport,
  PyTorchLifecycleCreateInput,
  PyTorchLifecycleTransitionInput,
  PyTorchLocalLlmConfig,
  PyTorchLocalLlmConfigInput,
  PyTorchLocalLlmGuide,
  PyTorchModelLifecycleVersion,
  PyTorchModelOverview,
  PyTorchModelCard,
  PyTorchModelRecord,
  PyTorchModelSource,
  PyTorchModelSummary,
  PyTorchPromotionRecord,
  PyTorchPromotionResult,
  PyTorchRetrainTriggerReport,
  PyTorchSaveSourceInput,
  PyTorchSaveSourceResult,
  PyTorchSourceAnalysis,
  PyTorchTrainingJob,
  PyTorchTrainingSubmitInput,
  PyTorchThresholdConfirmInput,
  PyTorchThresholdPolicy,
  PyTorchTrustAuditEvent,
  PyTorchWorkbenchConfig,
  PyTorchWorkbenchContext,
  RecentItem,
  Result,
  SettingsSnapshot,
  SettingsUpdate,
  UpdateFeedConfig,
  UpdateState
} from '../../../src/shared/types'

type Listener<T> = (payload: T) => void

function mockSha256(text: string): string {
  let a = 0x811c9dc5
  let b = 0x9e3779b9
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    a = Math.imul(a ^ code, 0x01000193) >>> 0
    b = Math.imul(b ^ (code + index), 0x85ebca6b) >>> 0
  }
  const partA = a.toString(16).padStart(8, '0')
  const partB = b.toString(16).padStart(8, '0')
  return `${partA}${partB}`.repeat(4).slice(0, 64)
}

class Emitter<T> {
  private listeners = new Set<Listener<T>>()
  subscribe(listener: Listener<T>): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  emit(payload: T): void {
    for (const listener of [...this.listeners]) listener(payload)
  }
  clear(): void {
    this.listeners.clear()
  }
}

export function defaultSnapshot(): SettingsSnapshot {
  return {
    settings: {
      version: 1,
      pythonPath: null,
      pacsTimeoutMs: 10000,
      eegDefaultWindowSec: 10,
      layout: { ...DEFAULT_LAYOUT },
      windowBounds: null,
      recentItems: [],
      ui: { lastModule: 'openspec', navOrder: [...DEFAULT_NAV_ORDER] }
    },
    warning: null,
    userDataPath: '/tmp/mia-user-data',
    appVersion: '0.1.0',
    isPackaged: false,
    backend: { url: null, hasToken: false }
  }
}

export function sampleGoogleUser(overrides: Partial<AccountUser> = {}): AccountUser {
  return {
    sub: 'google-sub-1',
    email: 'alice@gmail.com',
    name: 'Alice Chen',
    ...overrides
  }
}

export function defaultAppInfo(): AppInfo {
  return {
    name: 'MIA Workstation',
    version: '0.1.0',
    electron: '45.8.2',
    chrome: '140.0.0.0',
    node: '22.0.0',
    platform: 'linux',
    arch: 'x64',
    userDataPath: '/tmp/mia-user-data',
    isPackaged: false
  }
}

export function defaultLocations(): AppLocations {
  return {
    workspaceRoot: '/workspace/mia',
    dataRoot: '/workspace/mia/var/mia-data',
    datasetsRoot: '/workspace/mia/datasets',
    eegSamplePath: '/workspace/mia/var/mia-data/raw/t0-synthetic-demo/1.0.0/eeg/synthetic_t0.edf',
    eegSampleExists: true,
    orthancWebUrl: 'http://127.0.0.1:8042/dicom-web/',
    orthancDimseHost: '127.0.0.1',
    orthancDimsePort: 4242,
    orthancAeTitle: 'MIA_DEMO'
  }
}

export function sampleDicomMeta(overrides: Partial<DicomInstanceMeta> = {}): DicomInstanceMeta {
  return {
    instanceId: 'inst-1',
    source: 'local',
    sopInstanceUid: '1.2.3.4.1',
    sopClassUid: '1.2.840.10008.5.1.4.1.1.2',
    studyInstanceUid: '1.2.3.4',
    seriesInstanceUid: '1.2.3.4.5',
    modality: 'CT',
    patientName: 'DOE^JOHN',
    patientId: 'P001',
    studyDate: '20260115',
    studyDescription: 'Chest CT',
    seriesNumber: '1',
    seriesDescription: 'Axial',
    instanceNumber: 1,
    rows: 64,
    columns: 64,
    transferSyntaxUid: '1.2.840.10008.1.2.1',
    bitsAllocated: 16,
    numberOfFrames: 1,
    windowPresets: [{ center: 40, width: 400, label: 'Soft tissue' }],
    rescaleSlope: 1,
    rescaleIntercept: -1024,
    hasPixelData: true,
    hasWaveformData: false,
    isColor: false,
    tags: [
      { tag: '0010,0010', vr: 'PN', name: 'PatientName', value: 'DOE^JOHN', level: 0 },
      { tag: '0010,0020', vr: 'LO', name: 'PatientID', value: 'P001', level: 0 },
      { tag: '0040,0275', vr: 'SQ', name: 'RequestAttributesSequence', value: '[序列：1 個項目]', level: 0 },
      { tag: '0040,1001', vr: 'SH', name: 'RequestedProcedureID', value: 'RP-1', level: 1 },
      { tag: '0008,1030', vr: 'LO', name: 'StudyDescription', value: 'Chest CT', level: 0 }
    ],
    ...overrides
  }
}

export function sampleDicomWaveformEnvelope(
  overrides: Partial<DicomWaveformEnvelopeResult> = {}
): DicomWaveformEnvelopeResult {
  return {
    instanceId: 'wf-1',
    t0: 0,
    t1: 1,
    widthPx: 704,
    samplingFrequency: 160,
    durationSec: 125,
    channels: [],
    ...overrides
  }
}

export function sampleDicomRender(overrides: Partial<DicomRenderResult> = {}): DicomRenderResult {
  return {
    instanceId: 'inst-1',
    width: 2,
    height: 2,
    pixels: new Uint8Array(16).fill(200),
    windowCenter: 40,
    windowWidth: 400,
    frame: 0,
    frames: 1,
    isColor: false,
    defaultCenter: 40,
    defaultWidth: 400,
    ...overrides
  }
}

export function sampleEegMeta(overrides: Partial<EegMetadata> = {}): EegMetadata {
  return {
    fileId: 'f1',
    path: '/data/sub-01_task.edf',
    name: 'sub-01_task.edf',
    format: 'EDF',
    sfreq: 256,
    nChannels: 3,
    durationSec: 10,
    startTime: '2026-01-15T08:30:00+00:00',
    highpass: 0.1,
    lowpass: 75,
    channels: [
      { name: 'Fz', type: 'eeg', unit: 'µV' },
      { name: 'Cz', type: 'eeg', unit: 'µV' },
      { name: 'Pz', type: 'eeg', unit: 'µV' }
    ],
    annotations: [
      { onset: 1, duration: 0.2, description: 'blink' },
      { onset: 5.5, duration: 0.5, description: 'stim' },
      { onset: 9, duration: 0, description: 'marker' }
    ],
    nAnnotations: 3,
    ...overrides
  }
}

const PATTERN_KIND_ORDER: readonly EegPatternKind[] = [
  'spike_sharp',
  'focal_delta',
  'generalized_slow',
  'low_voltage_flat',
  'spike_wave_3hz',
  'burst_suppression'
]

function patternMaturity(kind: EegPatternKind): 'priority' | 'experimental' {
  return kind === 'spike_wave_3hz' || kind === 'burst_suppression' ? 'experimental' : 'priority'
}

export function sampleEegFingerprint(
  overrides: Partial<EegFileFingerprint> = {}
): EegFileFingerprint {
  return {
    sha256: null,
    sizeBytes: 4096,
    mtimeMs: 1_700_000_000_000,
    source: 'stat-fallback',
    ...overrides
  }
}

export function samplePatternCandidate(
  kind: EegPatternKind,
  overrides: Partial<EegPatternCandidate> = {}
): EegPatternCandidate {
  return {
    id: `${kind}-1`,
    kind,
    maturity: patternMaturity(kind),
    onsetSec: 1.25,
    durationSec: 0.3,
    channels: ['Fz', 'Cz'],
    peakChannel: 'Fz',
    peakTimeSec: 1.35,
    peakAmplitudeUv: 120,
    score: 0.82,
    features: {},
    qualityWarnings: [],
    artifactEvidence: [],
    ...overrides
  }
}

export function samplePatternGroup(
  kind: EegPatternKind,
  candidates: EegPatternCandidate[] = []
): EegPatternGroup {
  return {
    kind,
    maturity: patternMaturity(kind),
    totalCount: candidates.length,
    returnedCount: candidates.length,
    truncated: false,
    candidates
  }
}

export function samplePatternResult(
  overrides: Partial<EegPatternSearchResult> = {}
): EegPatternSearchResult {
  return {
    searchId: 'search-1',
    fileId: 'f1',
    dataFingerprint: sampleEegFingerprint(),
    loadGeneration: 1,
    mode: 'per-job-process',
    status: 'completed',
    cacheHit: false,
    algorithmVersion: '2.2.0-worker',
    detectorVersions: {},
    parametersHash: '0'.repeat(64),
    parameters: { topN: 50 },
    searchedAt: '2026-12-22T00:00:00.000Z',
    quality: { channels: [], warnings: [] },
    results: PATTERN_KIND_ORDER.map((kind) => samplePatternGroup(kind, [])),
    timingMs: { total: 0, snapshotAcquire: 0, workload: 0 },
    snapshot: {
      dtype: 'float32',
      channels: 3,
      samples: 2560,
      bytes: 0,
      maxBytes: null,
      blockChannels: null,
      blockChannelsRequested: null,
      estimatedTransientBytes: null,
      transientBudgetBytes: null
    },
    memory: { maxRssBytes: 0, workerMaxRssBytes: 0 },
    ...overrides
  }
}

export function sampleEegSignal(request: EegSignalRequest, columns = 10): EegSignalResult {
  return {
    fileId: request.fileId,
    t0: request.t0,
    t1: request.t1,
    columns,
    sfreq: 256,
    channels: request.channels.map((channel) => ({
      channel,
      minMax: Array.from({ length: columns * 2 }, (_, i) => (i % 2 === 0 ? -5 : 5))
    }))
  }
}

const DEFAULT_BANDS: BackendBandPowers = { delta: 1, theta: 2, alpha: 5, beta: 1.5, gamma: 0.5 }
const DEFAULT_RELATIVE: BackendBandPowers = { delta: 0.1, theta: 0.2, alpha: 0.5, beta: 0.15, gamma: 0.05 }

export function sampleDockerContainer(
  overrides: Partial<DockerContainerSummary> = {}
): DockerContainerSummary {
  return {
    id: 'a'.repeat(64),
    shortId: 'a'.repeat(12),
    name: 'mia-eeg-demo',
    image: 'mia-eeg-demo:local',
    state: 'running',
    status: 'Up 3 minutes (healthy)',
    createdAt: '2026-12-23 20:55:54 +0800 CST',
    runningFor: '3 minutes ago',
    ports: [
      { hostIp: '127.0.0.1', hostPort: 8000, containerPort: 8000, protocol: 'tcp' }
    ],
    composeProject: 'mia-eeg-demo',
    composeService: 'eeg-demo',
    isEegDemo: true,
    ...overrides
  }
}

export function sampleDockerOverview(overrides: Partial<DockerOverview> = {}): DockerOverview {
  const containers = overrides.containers ?? [
    sampleDockerContainer(),
    sampleDockerContainer({
      id: 'b'.repeat(64),
      shortId: 'b'.repeat(12),
      name: 'mia-demo-orthanc-1',
      image: 'orthancteam/orthanc:26.12.0',
      state: 'exited',
      status: 'Exited (0) 2 hours ago',
      createdAt: '2026-12-20 10:54:06 +0800 CST',
      runningFor: '3 days ago',
      ports: [
        { hostIp: '127.0.0.1', hostPort: 8042, containerPort: 8042, protocol: 'tcp' }
      ],
      composeProject: 'mia-demo',
      composeService: 'orthanc',
      isEegDemo: false
    })
  ]
  const demo: DockerOverview['eegDemo'] = {
    containerId: containers.find((c) => c.isEegDemo)?.id ?? null,
    containerName: containers.find((c) => c.isEegDemo)?.name ?? null,
    state: containers.some((c) => c.isEegDemo && c.state === 'running')
      ? 'running'
      : containers.some((c) => c.isEegDemo)
        ? 'stopped'
        : 'not_created',
    url: 'http://127.0.0.1:8000',
    composeAvailable: true,
    composePath: '/workspace/mia/eeg_demo/docker-compose.yml',
    imagePresent: true
  }
  return {
    available: overrides.available ?? true,
    serverVersion: overrides.serverVersion ?? '29.10.1',
    error: overrides.error ?? null,
    containers,
    eegDemo: { ...demo, ...(overrides.eegDemo ?? {}) }
  }
}

export function sampleDockerDetail(
  overrides: Partial<DockerContainerDetail> = {}
): DockerContainerDetail {
  return {
    id: 'a'.repeat(64),
    name: 'mia-eeg-demo',
    image: 'mia-eeg-demo:local',
    imageId: 'sha256:' + 'c'.repeat(64),
    command: 'python -m uvicorn eeg_demo.server:app --host 0.0.0.0 --port 8000',
    entrypoint: '',
    createdAt: '2026-12-23T12:55:54Z',
    startedAt: '2026-12-23T13:00:00Z',
    finishedAt: null,
    state: 'running',
    status: 'running',
    running: true,
    paused: false,
    restarting: false,
    exitCode: 0,
    health: 'healthy',
    restartPolicy: 'unless-stopped',
    networkMode: 'mia-eeg-demo_default',
    networks: ['mia-eeg-demo_default'],
    ipAddresses: ['172.18.0.2'],
    ports: [
      { hostIp: '127.0.0.1', hostPort: 8000, containerPort: 8000, protocol: 'tcp' }
    ],
    mounts: [
      {
        type: 'volume',
        source: 'mia-eeg-demo_eeg-demo-data',
        destination: '/data',
        mode: 'z',
        rw: true
      }
    ],
    env: [
      { key: 'MIA_EEG_DEMO_DATA_ROOT', value: '/data', redacted: false },
      { key: 'MIA_EEG_DEMO_MAX_UPLOAD_MB', value: '50', redacted: false },
      { key: 'API_TOKEN', value: '••••••••', redacted: true }
    ],
    labels: {
      'com.mia.service': 'eeg-demo',
      'com.docker.compose.project': 'mia-eeg-demo',
      'com.docker.compose.service': 'eeg-demo'
    },
    workingDir: '/app',
    user: 'mia',
    composeProject: 'mia-eeg-demo',
    composeService: 'eeg-demo',
    isEegDemo: true,
    ...overrides
  }
}

export function sampleDockerLogs(overrides: Partial<DockerLogsResult> = {}): DockerLogsResult {
  return {
    containerId: 'a'.repeat(64),
    tail: 200,
    text: 'INFO:     Uvicorn running on http://0.0.0.0:8000\nINFO:     Application startup complete.',
    truncated: false,
    ...overrides
  }
}

export function sampleUpdateState(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    status: 'idle',
    currentVersion: '0.1.0',
    platform: 'linux',
    arch: 'x64',
    feed: { feedUrl: null, source: 'none' },
    ...overrides
  }
}

export function samplePyTorchRecord(overrides: Partial<PyTorchModelRecord> = {}): PyTorchModelRecord {
  return {
    id: 'baseline-v1',
    title: 'baseline-v1',
    version: '0.1.0',
    status: 'completed',
    createdAt: '2026-12-20T00:42:36Z',
    startedAt: '2026-12-20T00:42:21Z',
    finishedAt: '2026-12-20T00:42:36Z',
    dataset: 'eegmmidb@1.0.0',
    seed: 42,
    notes: '5-fold EEGNet baseline',
    tags: ['baseline'],
    metrics: [
      { name: 'mean_validation_accuracy', label: '平均驗證準確率', value: 0.5375, split: 'validation' }
    ],
    environment: { torch: '2.16.0', mne: '1.13.2', device: 'cpu' },
    artifacts: [{ name: 'fold-0.pt', sha256: 'a'.repeat(64) }],
    ...overrides
  }
}

export function samplePyTorchSource(overrides: Partial<PyTorchModelSource> = {}): PyTorchModelSource {
  const content =
    overrides.content ??
    `"""EEGNet model."""\n\nimport torch\nimport torch.nn as nn\n\n\nclass EEGNet(nn.Module):\n    def __init__(self, n_classes: int = 2) -> None:\n        super().__init__()\n        self.classifier = nn.Linear(16, n_classes)\n\n    def forward(self, x: torch.Tensor) -> torch.Tensor:\n        # Flatten features before classification\n        return self.classifier(x.flatten(start_dim=1))\n`
  return {
    modelId: 'eegnet',
    path: 'backend/training/eegnet.py',
    name: 'eegnet.py',
    language: 'python',
    content,
    lineCount: content.split('\n').length,
    sizeBytes: new TextEncoder().encode(content).length,
    sha256: 'b'.repeat(64),
    truncated: false,
    ...overrides
  }
}

export function samplePyTorchModel(overrides: Partial<PyTorchModelSummary> = {}): PyTorchModelSummary {
  const records = overrides.records ?? [
    samplePyTorchRecord(),
    samplePyTorchRecord({
      id: 'smoke-real',
      title: 'smoke-real',
      createdAt: '2026-12-20T00:42:14Z',
      tags: ['smoke'],
      metrics: [{ name: 'k_folds', label: 'KFold 數', value: 2 }]
    })
  ]
  return {
    id: 'eegnet',
    name: 'EEGNet',
    version: '0.1.0',
    framework: 'pytorch',
    task: 'EEG 運動想像分類',
    summary: '緊湊型 EEGNet baseline。',
    description: '以時間卷積與深度可分離卷積處理 EEG epochs。',
    entryClass: 'EEGNet',
    sourcePath: 'backend/training/eegnet.py',
    sourceName: 'eegnet.py',
    language: 'python',
    tags: ['EEG', 'baseline'],
    parameterCount: null,
    inputs: [{ name: 'x', shape: '[batch, 1, channels, samples]', dtype: 'float32' }],
    outputs: [{ name: 'logits', shape: '[batch, n_classes]', dtype: 'float32' }],
    architecture: { F1: 8, D: 2 },
    metrics: [],
    records,
    latestRecordId: records[0]?.id ?? null,
    updatedAt: records[0]?.createdAt ?? null,
    warnings: [],
    ...overrides
  }
}

export function samplePyTorchOverview(overrides: Partial<PyTorchModelOverview> = {}): PyTorchModelOverview {
  return {
    modelsRoot: '/workspace/mia/models',
    models: [samplePyTorchModel()],
    generatedAt: '2026-12-20T01:00:00.000Z',
    warnings: [],
    ...overrides
  }
}

export function samplePyTorchAnalysis(
  source: PyTorchModelSource = samplePyTorchSource(),
  overrides: Partial<PyTorchSourceAnalysis> = {}
): PyTorchSourceAnalysis {
  const analyzed = analyzePyTorchSource(source.content)
  return {
    schemaVersion: 1,
    analyzerVersion: analyzed.analyzerVersion,
    sourceSha256: source.sha256,
    modelId: source.modelId,
    path: source.path,
    language: source.language,
    lineCount: analyzed.lineCount,
    blockCount: analyzed.blocks.length,
    blocks: analyzed.blocks,
    lineToBlockId: analyzed.lineToBlockId,
    apiUsage: analyzed.apiUsage,
    warnings: analyzed.warnings,
    generatedAt: '2026-12-22T01:00:00.000Z',
    cacheHit: false,
    ...overrides
  }
}

export function sampleWorkbenchConfig(overrides: Partial<PyTorchWorkbenchConfig> = {}): PyTorchWorkbenchConfig {
  return {
    datasetId: 'eegmmidb',
    version: '1.0.0',
    epochs: 2,
    batchSize: 16,
    learningRate: 0.001,
    seed: 42,
    maxFilesPerSubject: 6,
    maxEpochsPerRecording: 8,
    f1: 8,
    d: 2,
    f2: 16,
    kernelLength: 64,
    dropout: 0.25,
    ...overrides
  }
}

export function sampleAcceptanceDataset(
  overrides: Partial<PyTorchAcceptanceDataset> = {}
): PyTorchAcceptanceDataset {
  return {
    id: 'eegmmidb',
    version: '1.0.0',
    name: 'EEGMMIDB 運動想像 EEG',
    sourceLabel: 'raw/eegmmidb/1.0.0',
    fileCount: 60,
    subjects: ['S001', 'S002', 'S003', 'S004', 'S005', 'S006', 'S007', 'S008', 'S009', 'S010'],
    testSubjects: ['S009', 'S010'],
    formats: ['EDF'],
    notes: '使用後端資料根目錄內的實際 EEG 檔案；依受試者切分。',
    ...overrides
  }
}

export function sampleAcceptanceRecordSummary(
  overrides: Partial<OpenSpecAcceptanceRecordSummary> = {}
): OpenSpecAcceptanceRecordSummary {
  const change = overrides.change ?? 'add-demo'
  return {
    change,
    workspacePath: `openspec/changes/${change}`,
    title: change,
    summary: '示範驗收記錄備份。',
    archivedPath: null,
    archivedAt: null,
    updatedAt: '2026-12-20T12:00:00.000Z',
    acceptedItems: 1,
    totalItems: 2,
    allItemsAccepted: false,
    acceptedCount: 0,
    totalDocuments: 0,
    allDocumentsAccepted: false,
    manualAcceptancePassed: false,
    completedTasks: 1,
    totalTasks: 3,
    recordCount: 2,
    ...overrides
  }
}

export function sampleAcceptanceRecordDetail(
  overrides: Partial<OpenSpecAcceptanceRecordDetail> = {}
): OpenSpecAcceptanceRecordDetail {
  const change = overrides.change ?? 'add-demo'
  return {
    change,
    workspacePath: `openspec/changes/${change}`,
    title: change,
    summary: '示範驗收記錄備份。',
    archivedPath: null,
    archivedAt: null,
    updatedAt: '2026-12-20T12:00:00.000Z',
    acceptanceTask: { line: 4, checked: false, text: '6.1 [使用者驗收] 人工驗收' },
    items: [
      {
        label: '程式碼項目',
        path: 'src/demo.ts',
        symbol: 'demoItem',
        note: '檢查程式碼內容',
        accepted: true,
        acceptedAt: '2026-12-20T11:00:00.000Z',
        acceptanceNote: '最新註記',
        acceptanceNoteUpdatedAt: '2026-12-20T11:30:00.000Z',
        content: {
          path: 'src/demo.ts',
          name: 'demo.ts',
          kind: 'source',
          content: 'export const demo = true',
          sizeBytes: 24,
          lineCount: 1
        }
      },
      {
        label: '尚未驗收項目',
        path: 'src/pending.ts',
        accepted: false,
        acceptedAt: null
      }
    ],
    documents: [],
    acceptedItems: 1,
    totalItems: 2,
    allItemsAccepted: false,
    acceptedCount: 0,
    totalDocuments: 0,
    allDocumentsAccepted: false,
    manualAcceptancePassed: false,
    completedTasks: 1,
    totalTasks: 3,
    validateValid: true,
    validationMessage: '',
    archiveReady: false,
    archiveBlocked: true,
    archiveBlockers: ['尚有 1/2 項驗收項目未通過'],
    history: [
      {
        kind: 'item',
        change,
        path: 'src/demo.ts',
        label: '程式碼項目',
        accepted: true,
        at: '2026-12-20T12:00:00.000Z',
        index: 0,
        taskKey: '6.1',
        note: '最新註記'
      }
    ],
    ...overrides
  }
}

export function sampleAcceptanceRecordsOverview(
  records: OpenSpecAcceptanceRecordSummary[] = [sampleAcceptanceRecordSummary()],
  overrides: Partial<OpenSpecAcceptanceRecordsOverview> = {}
): OpenSpecAcceptanceRecordsOverview {
  return {
    workspaceRoot: '/tmp/mia',
    workspaceFound: true,
    records,
    generatedAt: '2026-12-20T12:10:00.000Z',
    ...overrides
  }
}

export function sampleTrainingJob(overrides: Partial<PyTorchTrainingJob> = {}): PyTorchTrainingJob {
  const config = overrides.config ?? sampleWorkbenchConfig()
  return {
    id: 'PTJOB-0001',
    modelId: 'eegnet',
    modelName: 'EEGNet',
    version: '0.1.0',
    status: 'completed',
    sourceSha256: 'b'.repeat(64),
    entryClass: 'EEGNet',
    config,
    notes: 'test training',
    createdAt: '2026-12-22T01:00:00Z',
    startedAt: '2026-12-22T01:00:01Z',
    finishedAt: '2026-12-22T01:02:00Z',
    metrics: [
      { name: 'validation_balanced_accuracy', label: '驗證 balanced accuracy', value: 0.625, split: 'validation' },
      { name: 'validation_accuracy', label: '驗證準確率', value: 0.65, split: 'validation' },
      { name: 'epochs', label: 'Epochs', value: 2 },
      { name: 'training_seconds', label: '訓練秒數', value: 2.5 }
    ],
    error: null,
    checkpointSha256: 'c'.repeat(64),
    split: {
      trainSubjects: ['S001', 'S002', 'S003', 'S004', 'S005', 'S006', 'S007'],
      validationSubjects: ['S008'],
      testSubjects: ['S009', 'S010']
    },
    environment: { python: '3.11.18', torch: '2.16.0', device: 'cpu' },
    ...overrides
  }
}

export function sampleEvaluationReport(
  overrides: Partial<PyTorchEvaluationReport> = {}
): PyTorchEvaluationReport {
  const balancedAccuracy = overrides.balancedAccuracy ?? 0.75
  return {
    id: 'PTEVAL-0001',
    jobId: 'PTJOB-0001',
    modelId: 'eegnet',
    modelName: 'EEGNet',
    version: '0.1.0',
    sourceSha256: 'b'.repeat(64),
    datasetId: 'eegmmidb',
    datasetVersion: '1.0.0',
    split: 'test',
    subjects: ['S009', 'S010'],
    fileCount: 12,
    epochCount: 48,
    status: 'completed',
    metrics: [
      { name: 'balanced_accuracy', label: '平衡準確率', value: balancedAccuracy, split: 'test' },
      { name: 'accuracy', label: '準確率', value: 0.75, split: 'test' },
      { name: 'macro_f1', label: 'Macro F1', value: 0.74, split: 'test' },
      { name: 'cohen_kappa', label: 'Cohen κ', value: 0.5, split: 'test' }
    ],
    accuracy: 0.75,
    balancedAccuracy,
    macroF1: 0.74,
    cohenKappa: 0.5,
    confusionMatrix: { labels: ['T1', 'T2'], matrix: [[18, 6], [6, 18]] },
    perClass: [
      { label: 'T1', precision: 0.75, recall: 0.75, f1: 0.75, support: 24 },
      { label: 'T2', precision: 0.75, recall: 0.75, f1: 0.73, support: 24 }
    ],
    config: overrides.config ?? sampleWorkbenchConfig(),
    environment: { python: '3.11.18', torch: '2.16.0', device: 'cpu' },
    createdAt: '2026-12-22T01:05:00Z',
    finishedAt: '2026-12-22T01:06:00Z',
    durationMs: 60000,
    error: null,
    insights: ['相較前一次驗收，本次 balanced accuracy 提升。'],
    comparedToEvaluationId: null,
    deltaBalancedAccuracy: null,
    isBest: true,
    checkpointSha256: 'c'.repeat(64),
    notes: null,
    ...overrides
  }
}

export function sampleComparisonReport(
  evaluations: PyTorchEvaluationReport[] = [],
  overrides: Partial<PyTorchComparisonReport> = {}
): PyTorchComparisonReport {
  const ranked = [...evaluations]
    .filter((item) => item.status === 'completed')
    .sort((a, b) => b.balancedAccuracy - a.balancedAccuracy)
  const best = ranked[0] ?? null
  return {
    generatedAt: '2026-12-22T01:07:00Z',
    totalEvaluations: ranked.length,
    bestEvaluationId: best?.id ?? null,
    bestModelName: best?.modelName ?? null,
    bestMetric: 'balancedAccuracy',
    bestValue: best?.balancedAccuracy ?? null,
    evaluations: ranked,
    ranking: ranked.map((item, index) => ({
      rank: index + 1,
      evaluationId: item.id,
      jobId: item.jobId,
      modelId: item.modelId,
      modelName: item.modelName,
      version: item.version,
      dataset: `${item.datasetId}@${item.datasetVersion}`,
      balancedAccuracy: item.balancedAccuracy,
      accuracy: item.accuracy,
      macroF1: item.macroF1
    })),
    insights:
      ranked.length > 0
        ? [
            `目前最佳模型為 ${best!.modelName}：balanced accuracy ${best!.balancedAccuracy.toFixed(4)}。`,
            ...(ranked.length >= 2
              ? ['不同 Dropout 設定的已完成驗收平均 balanced accuracy 有差異，較高者表現較佳。']
              : [])
          ]
        : [],
    recommendations:
      ranked.length > 0
        ? ['保留目前最佳設定作為基準；下一次只改一個超參數並以同一 test 受試者驗收。']
        : [],
    ...overrides
  }
}

export function sampleInterpretabilityReport(jobId = 'PTJOB-0001'): PyTorchInterpretabilityReport {
  return {
    report_version: 'a2-report-1',
    generated_at: '2026-12-23T00:00:00Z',
    report_sha256: 'f'.repeat(64),
    job_id: jobId,
    model: {
      model_id: 'eegnet',
      version: '0.3.0',
      checkpoint_sha256: '1'.repeat(64),
      contract_sha256: '2'.repeat(64)
    },
    channel_names: ['Fz', 'Cz', 'Pz'],
    positions_2d: [
      [0, 0.8],
      [0, 0],
      [0, -0.8]
    ],
    coordinate_sha256: '3'.repeat(64),
    research_disclaimer: '研究／模型設計參考，非臨床診斷；單一圖形不構成臨床結論。',
    read_only: true,
    topomap: {
      grid_x: [0, 1],
      grid_y: [0, 1],
      filters: [
        { index: 0, min: -0.5, max: 1, peak_channel: 'Cz', peak_value: 1, values: [[0, 0.5], [0.5, 1]] },
        { index: 1, min: -1, max: 0.5, peak_channel: 'Fz', peak_value: -0.8, values: [[-1, 0], [0, 0.5]] }
      ],
      research_note: '空間濾波器權重圖非因果定位，僅供研究除錯與人工判讀；非臨床診斷。'
    },
    haufe: {
      patterns: [
        [0, 1, 0],
        [-0.5, 0, 0.5]
      ],
      pattern_sha256: '4'.repeat(64),
      research_note: '活化模式僅供研究判讀；不代表因果或臨床定位；非臨床診斷。'
    },
    spatial_filter_key: 'block2.weight',
    filter_count: 2
  }
}

export function sampleExperimentReport(
  overrides: Partial<PyTorchExperimentReport> = {}
): PyTorchExperimentReport {
  const kind = overrides.kind ?? 'multi_seed'
  const seeds = overrides.seeds ?? [42, 43]
  return {
    id: 'PTEXP-0001',
    kind,
    modelId: 'eegnet',
    modelName: 'EEGNet',
    version: '0.1.0',
    sourceSha256: 'b'.repeat(64),
    entryClass: 'EEGNet',
    datasetId: 'eegmmidb',
    datasetVersion: '1.0.0',
    config: sampleWorkbenchConfig(),
    seeds,
    folds: kind === 'k_fold' ? (overrides.folds ?? 2) : null,
    ablationChannels: kind === 'ablation' ? (overrides.ablationChannels ?? ['Fp1', 'Fp2']) : null,
    notes: 'experiment test',
    status: 'completed',
    trialPlanCount: seeds.length * (kind === 'ablation' ? 2 : kind === 'k_fold' ? 2 : 1),
    trials: [],
    summary: {
      totalTrials: seeds.length,
      completedTrials: seeds.length,
      seedCount: seeds.length,
      variants: {
        full: {
          trialCount: seeds.length,
          completedTrials: seeds.length,
          seedCount: seeds.length,
          subjectCount: 2,
          metrics: {
            balancedAccuracy: {
              mean: 0.78,
              std: 0.03,
              min: 0.75,
              max: 0.81,
              count: seeds.length,
              ci: {
                available: true,
                point: 0.78,
                low: 0.72,
                high: 0.84,
                confidence: 0.95,
                subject_count: 2
              }
            },
            macroF1: { mean: 0.77, std: 0.02, min: 0.75, max: 0.79, count: seeds.length }
          },
          subjects: [
            { subject: 'S009', balancedAccuracy: 0.8, macroF1: 0.79, trialCount: seeds.length },
            { subject: 'S010', balancedAccuracy: 0.76, macroF1: 0.75, trialCount: seeds.length }
          ],
          ci: { available: true, point: 0.78, low: 0.72, high: 0.84, subject_count: 2 }
        }
      },
      primary: {
        trialCount: seeds.length,
        completedTrials: seeds.length,
        seedCount: seeds.length,
        subjectCount: 2,
        metrics: {
          balancedAccuracy: {
            mean: 0.78,
            std: 0.03,
            min: 0.75,
            max: 0.81,
            count: seeds.length,
            ci: { available: true, point: 0.78, low: 0.72, high: 0.84, subject_count: 2 }
          }
        },
        subjects: [
          { subject: 'S009', balancedAccuracy: 0.8, macroF1: 0.79, trialCount: seeds.length },
          { subject: 'S010', balancedAccuracy: 0.76, macroF1: 0.75, trialCount: seeds.length }
        ],
        ci: { available: true, point: 0.78, low: 0.72, high: 0.84, subject_count: 2 }
      },
      disclaimer: '研究用途，非臨床診斷；多 seed／k-fold／channel ablation 僅為研究診斷。',
      smallSampleWarning: '受試者少於 5 位或 seed 少於 5 個，僅供流程驗證。',
      ...(kind === 'k_fold' ? { foldCount: 2 } : {}),
      ...(kind === 'ablation'
        ? {
            ablation: {
              pairedBySubject: [{ subject: 'S009', full: 0.8, ablated: 0.72, delta: 0.08 }],
              pairedSubjectCount: 1,
              meanDelta: 0.08,
              medianDelta: 0.08,
              ci: { available: false, reason: 'insufficient_subjects', subject_count: 1 },
              cohensD: null,
              interpretation: 'channel ablation 差異僅描述推論時遮蔽指定通道造成的模型輸出變化，不代表因果或臨床效果。'
            }
          }
        : {}),
      ...overrides.summary
    },
    error: null,
    experimentSha256: 'e'.repeat(64),
    createdAt: '2026-12-23T02:00:00Z',
    startedAt: '2026-12-23T02:00:01Z',
    finishedAt: '2026-12-23T02:01:00Z',
    ...overrides
  }
}

export function sampleLifecycleVersion(
  overrides: Partial<PyTorchModelLifecycleVersion> = {}
): PyTorchModelLifecycleVersion {
  const status = overrides.status ?? 'candidate'
  const revision = overrides.revision ?? 1
  return {
    schema_version: 1,
    lifecycle_version: 'model-lifecycle-1',
    model_version_id: 'PTMVER-0001',
    revision,
    status,
    human_review_status: status === 'candidate' ? 'pending' : 'reviewed',
    model_id: 'eegnet',
    version: '0.1.0',
    training_job_id: 'PTJOB-0001',
    evaluation_id: 'PTEVAL-0001',
    source_sha256: 'b'.repeat(64),
    checkpoint_sha256: 'c'.repeat(64),
    contract_sha256: 'd'.repeat(64),
    stats_sha256: 'f'.repeat(64),
    dataset: { dataset_id: 'eegmmidb', version: '1.0.0' },
    split: { evaluation_split: 'test', job_split: { testSubjects: ['S009', 'S010'] } },
    metrics: { balancedAccuracy: 0.75, accuracy: 0.75, macroF1: 0.74, cohenKappa: 0.5 },
    gate_report_id: null,
    gate_report_sha256: null,
    gate_status: 'not_executed',
    model_card_sha256: '1'.repeat(64),
    lineage: null,
    created_at: '2026-12-23T03:00:00Z',
    updated_at: '2026-12-23T03:00:00Z',
    history: [
      {
        revision: 1,
        from_status: null,
        status: 'candidate',
        actor: 'analyst',
        reason: '建立候選模型版本',
        timestamp: '2026-12-23T03:00:00Z',
        gate_status: 'not_executed'
      }
    ],
    non_clinical_disclaimer: '研究用途，非臨床診斷',
    research_only: true,
    snapshot_sha256: '2'.repeat(64),
    ...overrides
  }
}

export function sampleAutomationContext(
  overrides: Partial<PyTorchAutomationContext> = {}
): PyTorchAutomationContext {
  return {
    generatedAt: '2026-12-23T00:00:00Z',
    provenance: [],
    provenanceErrors: [],
    holdouts: [],
    holdoutLocks: [],
    quality: null,
    hpoStudies: [],
    evaluations: [],
    gateEvaluations: [],
    promotions: [],
    champion: null,
    challenger: null,
    deployment: null,
    triggers: null,
    ledger: { valid: true, eventCount: 0, headHash: '0'.repeat(64) },
    gatePolicy: {
      minBalancedAccuracy: 0.5,
      requireBaselineWin: true,
      minMaskedBalancedAccuracy: 0.4,
      maxNoiseBalancedAccuracy: 0.7,
      atol: 1e-4,
      maxP99LatencyMs: 250
    },
    errors: [],
    researchOnly: true,
    formalA1Gate: 'not_executed',
    thresholdPolicy: 'provisional',
    externalValidation: 'blocked',
    nonClinicalDisclaimer: '研究用途，非臨床診斷；正式 A1 Gate 維持 not_executed。',
    ...overrides
  }
}

export function sampleAutomationEvaluationReport(
  overrides: Partial<PyTorchAutomationEvaluationReport> = {}
): PyTorchAutomationEvaluationReport {
  const id = overrides.id ?? 'PTEVAL-0001'
  return {
    id,
    evaluationId: id,
    jobId: 'PTJOB-0001',
    modelId: 'eegnet',
    modelName: 'EEGNet',
    version: '0.1.0',
    datasetId: 'eeg-fixture',
    datasetVersion: '1.0.0',
    split: 'golden_holdout',
    evaluationSplit: 'golden_holdout',
    status: 'completed',
    balancedAccuracy: 0.75,
    accuracy: 0.75,
    macroF1: 0.74,
    cohenKappa: 0.5,
    logLoss: 0.42,
    subjectSummary: {
      subjectCount: 2,
      mean: 0.75,
      std: 0.05,
      p10: 0.7,
      min: 0.7,
      max: 0.8,
      worstSubject: 'S004',
      worstBalancedAccuracy: 0.7
    },
    baselineLadder: {
      fitSplit: 'train',
      order: ['dummy', 'csp_lda', 'riemann_mdm', 'champion', 'challenger'],
      entries: [
        { name: 'dummy', available: true, metrics: { balancedAccuracy: 0.5, logLoss: 0.693 } },
        { name: 'csp_lda', available: true, metrics: { balancedAccuracy: 0.62, logLoss: 0.55 } },
        { name: 'champion', available: true, metrics: { balancedAccuracy: 0.75, logLoss: 0.42 } }
      ],
      comparisons: {
        championBeatsDummy: true,
        championBeatsTraditional: true,
        traditionalAvailable: true
      }
    },
    pressureTests: {
      channelMasking: { executed: true, maskedChannels: ['Fp1', 'Fp2'], balancedAccuracy: 0.65 },
      frequencyNoise: { executed: true, frequenciesHz: [46, 52, 58], balancedAccuracy: 0.5 }
    },
    onnx: { parityPassed: true, maxAbsDiff: 0.000001, p99LatencyMs: 1.2, atol: 1e-4 },
    gateStatus: 'passed',
    gate: {
      policy: { minBalancedAccuracy: 0.5, requireBaselineWin: true },
      checks: [
        { check_id: 'provenance_binding', status: 'passed', observed: { jobProvenanceSha256: 'a'.repeat(64) } },
        { check_id: 'holdout_lock', status: 'passed', observed: { holdoutSubjects: ['S004'] } },
        { check_id: 'primary_metrics', status: 'passed', observed: { balancedAccuracy: 0.75, logLoss: 0.42 } },
        { check_id: 'baseline_ladder', status: 'passed', observed: { requireBaselineWin: true } },
        { check_id: 'channel_masking_stress', status: 'passed', observed: { executed: true, balancedAccuracy: 0.65 } },
        { check_id: 'frequency_stress', status: 'passed', observed: { executed: true, balancedAccuracy: 0.5 } },
        { check_id: 'onnx_parity', status: 'passed', observed: { maxAbsDiff: 0.000001, atol: 1e-4 } },
        { check_id: 'p99_latency', status: 'passed', observed: { p99LatencyMs: 1.2, maxP99LatencyMs: 250 } }
      ],
      overall: { status: 'passed', passed: true, checkCount: 8, passedCount: 8, failedCount: 0, notExecutedCount: 0 },
      gateReportSha256: 'b'.repeat(64)
    },
    gateReportSha256: 'b'.repeat(64),
    reportSha256: 'c'.repeat(64),
    artifact: { artifactId: 'ART-ffffffffffff', format: 'onnx' },
    createdAt: '2026-12-23T00:00:00Z',
    finishedAt: '2026-12-23T00:01:00Z',
    researchOnly: true,
    formalA1Gate: 'not_executed',
    thresholdPolicy: 'provisional',
    externalValidation: 'blocked',
    nonClinicalDisclaimer: '研究用途，非臨床診斷。',
    ...overrides
  }
}

export function sampleHpoStudy(overrides: Partial<PyTorchHpoStudy> = {}): PyTorchHpoStudy {
  return {
    studyId: 'PTHPO-0001',
    jobId: 'PTJOB-0001',
    status: 'completed',
    parameterSpace: { dropout: [0.1, 0.25] },
    maxTrials: 2,
    stages: 2,
    epochsPerStage: [1, 1],
    trials: [
      { trialIndex: 1, jobId: 'PTJOB-0002', status: 'completed', objective: 0.72, rank: 1, params: { dropout: 0.1 } },
      { trialIndex: 2, jobId: 'PTJOB-0003', status: 'pruned', objective: 0.55, rank: 2, params: { dropout: 0.25 } }
    ],
    bestTrial: { trialIndex: 1, jobId: 'PTJOB-0002', objective: 0.72, rank: 1, params: { dropout: 0.1 } },
    researchOnly: true,
    formalA1Gate: 'not_executed',
    thresholdPolicy: 'provisional',
    externalValidation: 'blocked',
    nonClinicalDisclaimer: 'HPO 僅供研究。',
    ...overrides
  }
}

export function sampleRetrainTriggerReport(
  overrides: Partial<PyTorchRetrainTriggerReport> = {}
): PyTorchRetrainTriggerReport {
  return {
    jobId: 'PTJOB-0001',
    datasetId: 'eeg-fixture',
    version: '1.0.0',
    triggered: false,
    triggers: [],
    newData: { triggered: false, addedCount: 0, changedCount: 0 },
    dataDrift: { executed: true, triggered: false },
    autoSubmit: false,
    triggerJobId: null,
    recommendation: '未偵測到新資料或通道分布漂移。',
    reportSha256: 'd'.repeat(64),
    checkedAt: '2026-12-23T00:00:00Z',
    researchOnly: true,
    formalA1Gate: 'not_executed',
    ...overrides
  }
}

export function sampleWorkbenchContext(
  overrides: Partial<PyTorchWorkbenchContext> = {}
): PyTorchWorkbenchContext {
  const evaluations = overrides.evaluations ?? []
  const comparison = overrides.comparison ?? sampleComparisonReport(evaluations.filter((item) => item.status === 'completed'))
  return {
    generatedAt: '2026-12-22T01:07:00Z',
    backendConfigured: true,
    backendError: null,
    datasets: [sampleAcceptanceDataset()],
    jobs: [],
    evaluations,
    comparison,
    workerRuntime: 'local',
    workerImageDigest: null,
    experiments: [],
    artifacts: [],
    artifactsError: null,
    automation: null,
    automationError: null,
    serviceDeployment: {
      role: 'all',
      availableRoles: ['all'],
      roles: { training: true, evaluation: true },
      trainingTokenConfigured: false,
      evaluationTokenConfigured: false,
      globalTokenConfigured: false,
      artifactCount: 0,
      workerRuntime: 'local'
    },
    ...overrides
  }
}

export function sampleThresholdPolicy(
  overrides: Partial<PyTorchThresholdPolicy> = {}
): PyTorchThresholdPolicy {
  const base: PyTorchThresholdPolicy = {
    schema_version: 1,
    threshold_policy_version: 'a1-threshold-policy-1',
    procedure_version: 'a1-procedure-1',
    threshold_status: 'provisional',
    thresholds: {
      primary_performance: {
        balanced_accuracy_mean_offset: 0.15,
        macro_f1_mean_offset: 0.1,
        balanced_accuracy_ci_lower_offset_exclusive: 0.05
      },
      channel_ablation: {
        pass_mean_max: 0.1,
        pass_ci_upper_max: 0.15,
        fail_mean_min: 0.2,
        fail_ci_lower_min_exclusive: 0.15
      },
      frequency_stress: {
        pass_probability_offset_max: 0.1,
        pass_ci_upper_offset_max: 0.15,
        fail_probability_offset_min: 0.2,
        fail_ci_lower_offset_min_exclusive: 0.1
      }
    },
    procedure: { procedure_version: 'a1-procedure-1', seeds: [42, 43, 44, 45, 46] },
    confirmation: null,
    threshold_policy_sha256: 'f'.repeat(64)
  }
  return { ...base, ...overrides }
}

export function sampleModelCard(overrides: Partial<PyTorchModelCard> = {}): PyTorchModelCard {
  return {
    model_id: 'eegnet',
    version: '1.0.0',
    created_at: '2026-12-22T00:00:00Z',
    intended_use: '研究用途、非臨床診斷',
    a1_gate: { status: 'not_executed', report: null },
    lineage: { contract_sha256: 'a'.repeat(64), checkpoint_sha256: 'b'.repeat(64) },
    ...overrides
  }
}

export function sampleTrustAudit(overrides: Partial<PyTorchTrustAuditEvent> = {}): PyTorchTrustAuditEvent {
  return {
    event: 'a1_report_created',
    timestamp: '2026-12-22T00:00:00Z',
    report_id: 'A1REPORT-0001',
    ...overrides
  }
}

export function sampleExternalValidationReport(
  overrides: Partial<ExternalValidationReport> = {}
): ExternalValidationReport {
  return {
    method_version: 'eeg-pattern-external-eval-1',
    synthetic_fixture_only: false,
    input_sha256: 'd'.repeat(64),
    authorization: {
      authorization_id: 'AUTH-2026-001',
      dataset_id: 'approved-external',
      version: '1.0.0',
      license: 'CC0-1.0',
      terms_version: 'terms-1',
      terms_sha256: 'a'.repeat(64),
      manifest_sha256: 'b'.repeat(64),
      label_definition: 'label-map-v1',
      approved_by: 'reviewer',
      approved_at: '2026-12-23T00:00:00Z'
    },
    dataset: { id: 'approved-external', version: '1.0.0' },
    recordings_total: 1,
    subjects: ['EXT001'],
    total_hours: 1,
    matching_tolerance_sec: 0.5,
    by_kind: {
      spike_like: {
        ground_truth_count: 2,
        candidate_count: 2,
        true_positive: 1,
        false_positive: 1,
        false_negative: 1,
        sensitivity: 0.5,
        precision: 0.5,
        fp_per_hour: 1,
        duration_abs_error_mean_sec: 0.1,
        interval_overlap_mean: 0.75
      }
    },
    quality_groups: { good: { ground_truth_count: 2, candidate_count: 1 } },
    disclaimer: '研究驗證用途；非臨床診斷，不宣稱臨床準確度。S001R04 不得用於本報告。',
    report_sha256: 'e'.repeat(64),
    ...overrides
  }
}

export function sampleImportedVsCodeTheme(
  overrides: Partial<ImportedCodeTheme> = {}
): ImportedCodeTheme {
  return {
    path: '/tmp/my-theme.json',
    name: 'My VS Code Theme',
    type: 'dark',
    raw: {
      name: 'My VS Code Theme',
      type: 'dark',
      colors: {
        'editor.background': '#102030',
        'editor.foreground': '#f0f0f0'
      },
      tokenColors: [
        { scope: 'comment', settings: { foreground: '#ff8800', fontStyle: 'italic' } },
        { scope: 'keyword', settings: { foreground: '#00ff99' } },
        { scope: 'string', settings: { foreground: '#ffdd00' } }
      ]
    },
    ...overrides
  }
}

export function sampleBackendAnalysis(
  overrides: Partial<BackendEegAnalysisResult> = {}
): BackendEegAnalysisResult {
  const channelPeaks: Array<[string, number]> = [
    ['Fz', 6],
    ['Cz', 8],
    ['Pz', 10],
    ['Oz', 12]
  ]
  return {
    file: {
      name: 'fixture.edf',
      format: 'EDF',
      sfreq: 256,
      nChannels: 4,
      analyzedChannels: 4,
      durationSec: 10,
      analyzedSeconds: 10
    },
    engine: {
      name: 'torch-welch-bandpower',
      version: '0.1.0',
      device: 'cpu',
      torchVersion: '2.14.1',
      cudaAvailable: false,
      deviceName: 'CPU',
      mneVersion: '1.13.2',
      pythonVersion: '3.12.16'
    },
    channels: channelPeaks.map(([name, peak]) => ({
      name,
      type: 'eeg',
      unit: 'µV',
      dominantFrequencyHz: peak,
      bands: { ...DEFAULT_BANDS },
      relativeBands: { ...DEFAULT_RELATIVE }
    })),
    elapsedMs: 123.4,
    analyzedAt: '2026-01-15T08:30:00+00:00',
    ...overrides
  }
}

export function samplePsd(fileId: string, channel: string, peak = 10): EegPsdResult {
  return {
    fileId,
    channel,
    freqs: [0, 2, 4, 6, 8, 10, 12, 16, 20, 32, 45, 64, 96, 128],
    psdDb: [-20, -40, -50, -30, -45, peak === 10 ? -5 : -15, -25, -35, -40, -50, -55, -60, -65, -70],
    peakFrequency: peak
  }
}

export function sampleStreamStatus(overrides: Partial<EegStreamStatus> = {}): EegStreamStatus {
  return {
    sessionId: null,
    streamId: null,
    connectionState: 'idle',
    sessionState: 'STOPPED',
    reason: null,
    speed: 1,
    lastSequence: null,
    nextSequence: 0,
    receivedChunks: 0,
    receivedSamples: 0,
    totalChunks: 0,
    totalSamples: 0,
    missingTailChunks: 0,
    incomplete: false,
    droppedChunks: 0,
    droppedSamples: 0,
    proxyDroppedChunks: 0,
    proxyDroppedSamples: 0,
    missedChunks: 0,
    duplicateChunks: 0,
    lastLatencyMs: 0,
    userPauseIntent: false,
    reconnectAttempt: 0,
    pausePending: false,
    message: null,
    ...overrides
  }
}

export function sampleStreamChunk(overrides: Partial<EegStreamChunkEvent> = {}): EegStreamChunkEvent {
  const sequence = overrides.sequence ?? 0
  const first = sequence * 32
  return {
    type: 'chunk',
    session_id: 'sess-1',
    stream_id: 'stream-1',
    request_id: 'req-1',
    dataset_id: 'mia-eeg-fixture',
    dataset_version: '1.0.0',
    sequence,
    first_sample_index: first,
    signal_timestamp: '2026-01-15T08:30:00.000000Z',
    received_timestamp: '2026-12-21T04:00:00.000000Z',
    sampling_rate: 256,
    sample_period_ns: 3906250,
    channels: ['Fz', 'Cz', 'Pz', 'Oz'],
    sample_count: 32,
    unit: 'µV',
    source_node_id: 'local-replay',
    quality_flags: sequence === 79 ? ['ok', 'end_of_stream'] : ['ok'],
    processing_version: 'mia-eeg-stream-foundation-1.0.0',
    samples: Array.from({ length: 4 }, (_, ch) => Array.from({ length: 32 }, (_, i) => ch + i / 100)),
    ...overrides
  }
}

export interface MockMiaController {
  api: MiaApi
  snapshot: SettingsSnapshot
  appInfo: AppInfo
  locations: AppLocations
  accountState: AccountState
  googleConfigState: GoogleAuthConfigState
  googleUser: AccountUser
  devToolsState: DevToolsState
  profilesState: PacsProfilesState
  engineStatus: EngineStatus
  streamStatus: EegStreamStatus
  updateState: UpdateState
  dockerOverview: DockerOverview
  dockerDetail: DockerContainerDetail
  dockerLogs: DockerLogsResult
  dockerOpenedUrls: string[]
  recentAvailability: Record<string, boolean>
  projectDocs: ProjectDoc[]
  pickFilesResult: DicomImportResult | null
  pickFolderResult: DicomImportResult | null
  eegPickPath: string | null
  pytorchOverview: PyTorchModelOverview
  pytorchSource: PyTorchModelSource
  pytorchImportThemeResult: ImportedCodeTheme | null
  pytorchWorkbenchContext: PyTorchWorkbenchContext
  modelLifecycleVersions: PyTorchModelLifecycleVersion[]
  emitDevTools(state: DevToolsState): void
  emitMenu(action: MenuAction): void
  emitEngineStatus(status: EngineStatus): void
  emitPatternEvent(event: EegPatternEvent): void
  emitStreamStatus(status: EegStreamStatus): void
  emitStreamChunk(chunk: EegStreamChunkEvent): void
  emitJobEvent(event: AnalysisJobEvent): void
  emitTransferProgress(progress: PacsTransferProgress): void
  emitUpdateState(state: UpdateState): void
  addRecentItem(item: Partial<RecentItem> & { path: string }): void
}

export interface MockMiaOptions {
  snapshot?: SettingsSnapshot
  appInfo?: AppInfo
  locations?: AppLocations
  accountState?: AccountState
  googleConfig?: GoogleAuthConfigState
  googleUser?: AccountUser
  devToolsState?: DevToolsState
  profilesState?: PacsProfilesState
  engineStatus?: EngineStatus
  updateState?: UpdateState
  dockerOverview?: DockerOverview
  dockerDetail?: DockerContainerDetail
  dockerLogs?: DockerLogsResult
  projectDocs?: ProjectDoc[]
  pickFilesResult?: DicomImportResult | null
  pickFolderResult?: DicomImportResult | null
  eegPickPath?: string | null
  pytorchOverview?: PyTorchModelOverview
  pytorchSource?: PyTorchModelSource
  pytorchImportThemeResult?: ImportedCodeTheme | null
  pytorchWorkbenchContext?: PyTorchWorkbenchContext
  modelLifecycleVersions?: PyTorchModelLifecycleVersion[]
}

const ok = <T>(data: T): Promise<Result<T>> => Promise.resolve({ ok: true, data })
const fail = <T = never>(code: string, message: string): Promise<Result<T>> =>
  Promise.resolve({ ok: false, error: { code, message } })

export function createMockMia(options: MockMiaOptions = {}): MockMiaController {
  const snapshot = options.snapshot ?? defaultSnapshot()
  const appInfo = options.appInfo ?? defaultAppInfo()
  const locations = options.locations ?? defaultLocations()
  const devtoolsEmitter = new Emitter<DevToolsState>()
  const menuEmitter = new Emitter<MenuAction>()
  const engineEmitter = new Emitter<EngineStatus>()
  const patternEventEmitter = new Emitter<EegPatternEvent>()
  const streamStatusEmitter = new Emitter<EegStreamStatus>()
  const streamChunkEmitter = new Emitter<EegStreamChunkEvent>()
  const progressEmitter = new Emitter<PacsTransferProgress>()
  const updateEmitter = new Emitter<UpdateState>()
  const jobEventEmitter = new Emitter<AnalysisJobEvent>()

  let recentSeq = snapshot.settings.recentItems.length
  let profileSeq = 0
  let transferSeq = 0
  const googleConfigured = options.googleConfig?.configured ?? options.accountState?.googleConfigured ?? false
  const initialAccountState: AccountState = options.accountState ?? {
    currentUser: null,
    googleConfigured
  }
  const initialGoogleConfig: GoogleAuthConfigState = options.googleConfig ?? {
    clientId: googleConfigured ? 'test-client.apps.googleusercontent.com' : '',
    hasClientSecret: false,
    configured: googleConfigured,
    source: googleConfigured ? 'env' : 'none'
  }

  const controller: MockMiaController = {
    api: undefined as unknown as MiaApi,
    snapshot,
    appInfo,
    locations,
    accountState: initialAccountState,
    googleConfigState: initialGoogleConfig,
    googleUser: options.googleUser ?? sampleGoogleUser(),
    devToolsState: options.devToolsState ?? { open: false },
    profilesState: options.profilesState ?? { profiles: [], activeProfileId: null },
    engineStatus: options.engineStatus ?? { state: 'not-started' },
    streamStatus: sampleStreamStatus(),
    updateState: options.updateState ?? sampleUpdateState(),
    dockerOverview: options.dockerOverview ?? sampleDockerOverview(),
    dockerDetail: options.dockerDetail ?? sampleDockerDetail(),
    dockerLogs: options.dockerLogs ?? sampleDockerLogs(),
    dockerOpenedUrls: [],
    recentAvailability: {},
    projectDocs: options.projectDocs ?? [
      { path: 'README.md', name: 'README.md' },
      { path: 'updates/README.md', name: 'README.md' },
      { path: 'openspec/specs/workbench-layout/spec.md', name: 'spec.md' }
    ],
    pickFilesResult: options.pickFilesResult ?? null,
    pickFolderResult: options.pickFolderResult ?? null,
    eegPickPath: options.eegPickPath ?? null,
    pytorchOverview: options.pytorchOverview ?? samplePyTorchOverview(),
    pytorchSource: options.pytorchSource ?? samplePyTorchSource(),
    pytorchImportThemeResult: options.pytorchImportThemeResult ?? null,
    pytorchWorkbenchContext: options.pytorchWorkbenchContext ?? sampleWorkbenchContext(),
    modelLifecycleVersions: options.modelLifecycleVersions ?? [],
    emitDevTools(state) {
      controller.devToolsState = state
      devtoolsEmitter.emit(state)
    },
    emitMenu(action) {
      menuEmitter.emit(action)
    },
    emitEngineStatus(status) {
      controller.engineStatus = status
      engineEmitter.emit(status)
    },
    emitPatternEvent(event) {
      patternEventEmitter.emit(event)
    },
    emitStreamStatus(status) {
      controller.streamStatus = status
      streamStatusEmitter.emit(status)
    },
    emitStreamChunk(chunk) {
      streamChunkEmitter.emit(chunk)
    },
    emitJobEvent(event) {
      jobEventEmitter.emit(event)
    },
    emitTransferProgress(progress) {
      progressEmitter.emit(progress)
    },
    emitUpdateState(state) {
      controller.updateState = state
      updateEmitter.emit(state)
    },
    addRecentItem(item) {
      const full: RecentItem = {
        id: item.id ?? `recent-${++recentSeq}`,
        kind: item.kind ?? 'dicom',
        label: item.label ?? item.path,
        path: item.path,
        openedAt: item.openedAt ?? new Date().toISOString(),
        available: item.available ?? true
      }
      controller.snapshot.settings.recentItems = [
        full,
        ...controller.snapshot.settings.recentItems.filter((r) => r.path !== full.path)
      ]
    }
  }

  const ensureAutomationContext = (): PyTorchAutomationContext => {
    if (!controller.pytorchWorkbenchContext.automation) {
      controller.pytorchWorkbenchContext.automation = sampleAutomationContext()
    }
    return controller.pytorchWorkbenchContext.automation
  }

  const renderFns: {
    eegStreamGetStatus?: () => Promise<Result<EegStreamStatus>>
    eegStreamStart?: () => Promise<Result<EegStreamStatus>>
    eegStreamPause?: () => Promise<Result<EegStreamStatus>>
    eegStreamResume?: () => Promise<Result<EegStreamStatus>>
    eegStreamStop?: () => Promise<Result<EegStreamStatus>>
    eegStreamSetSpeed?: (speed: number) => Promise<Result<EegStreamStatus>>
    eegStreamDspCreate?: (request: DspCreateRequest) => Promise<Result<DspSessionResult>>
    eegStreamDspChunk?: (request: DspChunkRequest) => Promise<Result<DspPacketResult>>
    eegStreamDspDelete?: (dspSessionId: string) => Promise<Result<DspDeleteResult>>
    eegAnalysisRunFoundationTool?: (
      request: AnalysisFoundationRequest
    ) => Promise<Result<AnalysisFoundationToolResult>>
    render?: (request: DicomRenderRequest) => Promise<Result<DicomRenderResult>>
    pickFiles?: () => Promise<Result<DicomImportResult | null>>
    pickFolder?: () => Promise<Result<DicomImportResult | null>>
    importPaths?: (paths: string[]) => Promise<Result<DicomImportResult>>
    waveformEnvelope?: (
      request: DicomWaveformEnvelopeRequest
    ) => Promise<Result<DicomWaveformEnvelopeResult>>
    listProfiles?: () => Promise<Result<PacsProfilesState>>
    saveProfile?: (input: PacsProfileInput) => Promise<Result<PacsProfilesState>>
    deleteProfile?: (id: string) => Promise<Result<PacsProfilesState>>
    setActiveProfile?: (id: string | null) => Promise<Result<PacsProfilesState>>
    testConnection?: (id: string) => Promise<Result<PacsConnectionStatus>>
    queryStudies?: (id: string, query: PacsQuery) => Promise<Result<PacsStudy[]>>
    querySeries?: (id: string, studyUid: string) => Promise<Result<PacsSeries[]>>
    queryInstances?: (id: string, studyUid: string, seriesUid: string) => Promise<Result<PacsInstance[]>>
    retrieveDicomweb?: (id: string, ref: PacsInstanceRef) => Promise<Result<DicomInstanceMeta>>
    retrieveDimse?: (
      id: string,
      level: 'study' | 'series',
      studyUid: string,
      seriesUid?: string
    ) => Promise<Result<PacsRetrieveResult>>
    eegGetStatus?: () => Promise<Result<EngineStatus>>
    eegTestEngine?: (pythonPath?: string | null) => Promise<Result<EngineStatus>>
    eegRestart?: () => Promise<Result<EngineStatus>>
    eegPickFile?: () => Promise<Result<{ path: string } | null>>
    eegLoad?: (path: string) => Promise<Result<EegMetadata>>
    eegSignal?: (request: EegSignalRequest) => Promise<Result<EegSignalResult>>
    eegPsd?: (fileId: string, channel: string) => Promise<Result<EegPsdResult>>
    eegUnload?: (fileId: string) => Promise<Result<null>>
    eegDetectPatterns?: (request: EegPatternSearchRequest) => Promise<Result<EegPatternSearchResult>>
    eegCancelPatternSearch?: (searchId: string) => Promise<Result<EegPatternCancelResult>>
    eegGetFileFingerprint?: (fileId: string) => Promise<Result<EegFileFingerprintResult>>
    eegSavePatternArtifact?: (
      request: EegPatternArtifactRequest
    ) => Promise<Result<EegPatternArtifactResult>>
    accountGetState?: () => Promise<Result<AccountState>>
    accountGetGoogleConfig?: () => Promise<Result<GoogleAuthConfigState>>
    accountSaveGoogleConfig?: (input: GoogleAuthConfigInput) => Promise<Result<GoogleAuthConfigState>>
    accountSignInWithGoogle?: () => Promise<Result<AccountState>>
    accountLogout?: () => Promise<Result<AccountState>>
    settingsUpdate?: (patch: SettingsUpdate) => Promise<Result<SettingsSnapshot>>
    settingsGet?: () => Promise<Result<SettingsSnapshot>>
    settingsResetDefaults?: () => Promise<Result<SettingsSnapshot>>
    backendSaveConfig?: (input: BackendConfigInput) => Promise<Result<SettingsSnapshot>>
    backendTestConnection?: () => Promise<Result<BackendConnectionStatus>>
    backendAnalyzeEeg?: (path: string) => Promise<Result<BackendEegAnalysisResult>>
    pytorchOverview?: (refresh?: boolean) => Promise<Result<PyTorchModelOverview>>
    pytorchGetSource?: (modelId: string) => Promise<Result<PyTorchModelSource>>
    pytorchImportTheme?: () => Promise<Result<ImportedCodeTheme | null>>
    pytorchAnalyzeSource?: (modelId: string, sourceSha256?: string) => Promise<Result<PyTorchSourceAnalysis>>
    pytorchSaveSource?: (input: PyTorchSaveSourceInput) => Promise<Result<PyTorchSaveSourceResult>>
    pytorchWorkbenchContext?: () => Promise<Result<PyTorchWorkbenchContext>>
    pytorchAutomationContext?: () => Promise<Result<PyTorchAutomationContext>>
    pytorchAutomationRecordProvenance?: (
      input: PyTorchAutomationProvenanceInput
    ) => Promise<Result<PyTorchAutomationProvenanceResult>>
    pytorchAutomationVerifyProvenance?: (
      input: PyTorchAutomationProvenanceVerifyInput
    ) => Promise<Result<PyTorchAutomationVerifyResult>>
    pytorchAutomationQuality?: (
      input: PyTorchAutomationQualityInput
    ) => Promise<Result<PyTorchAutomationQualityReport>>
    pytorchAutomationRunHpo?: (input: PyTorchAutomationHpoInput) => Promise<Result<PyTorchHpoStudy>>
    pytorchAutomationEvaluate?: (
      input: PyTorchAutomationEvaluationInput
    ) => Promise<Result<PyTorchAutomationEvaluationReport>>
    pytorchAutomationPromote?: (
      input: PyTorchAutomationPromotionInput
    ) => Promise<Result<PyTorchPromotionResult>>
    pytorchAutomationReload?: (
      input?: PyTorchAutomationReloadInput
    ) => Promise<Result<PyTorchDeploymentActionResult>>
    pytorchAutomationRollback?: (
      input?: PyTorchAutomationReloadInput
    ) => Promise<Result<PyTorchDeploymentActionResult>>
    pytorchAutomationCheckTriggers?: (
      input: PyTorchAutomationTriggerInput
    ) => Promise<Result<PyTorchRetrainTriggerReport>>
    pytorchSubmitTraining?: (input: PyTorchTrainingSubmitInput) => Promise<Result<PyTorchTrainingJob>>
    pytorchListTrainingJobs?: () => Promise<Result<PyTorchTrainingJob[]>>
    pytorchEvaluateModel?: (input: PyTorchEvaluationRequest) => Promise<Result<PyTorchEvaluationReport>>
    pytorchListEvaluations?: () => Promise<Result<PyTorchEvaluationReport[]>>
    pytorchComparisonReport?: () => Promise<Result<PyTorchComparisonReport>>
    pytorchInterpretability?: (jobId: string) => Promise<Result<PyTorchInterpretabilityReport>>
    pytorchModelTrustPolicy?: () => Promise<Result<PyTorchThresholdPolicy>>
    pytorchConfirmModelTrustPolicy?: (
      input: PyTorchThresholdConfirmInput
    ) => Promise<Result<PyTorchThresholdPolicy>>
    pytorchModelCards?: () => Promise<Result<PyTorchModelCard[]>>
    pytorchModelTrustAudit?: (limit?: number) => Promise<Result<PyTorchTrustAuditEvent[]>>
    pytorchSubmitExperiment?: (
      input: PyTorchExperimentSubmitInput
    ) => Promise<Result<PyTorchExperimentReport>>
    pytorchModelLifecycleVersions?: () => Promise<Result<PyTorchModelLifecycleVersion[]>>
    pytorchCreateModelLifecycleVersion?: (
      input: PyTorchLifecycleCreateInput
    ) => Promise<Result<PyTorchModelLifecycleVersion>>
    pytorchTransitionModelLifecycleVersion?: (
      modelVersionId: string,
      input: PyTorchLifecycleTransitionInput
    ) => Promise<Result<PyTorchModelLifecycleVersion>>
    pytorchResumeTraining?: (jobId: string) => Promise<Result<PyTorchTrainingJob>>
    pytorchExportModel?: (
      jobId: string,
      input: { format: 'onnx' | 'torchscript'; atol?: number }
    ) => Promise<Result<PyTorchExportReport>>
    pytorchBenchmarkModel?: (
      jobId: string,
      input?: { iterations?: number; warmup?: number; batchSize?: number }
    ) => Promise<Result<PyTorchBenchmarkReport>>
    pytorchAdaptModel?: (jobId: string, input: PyTorchAdaptInput) => Promise<Result<PyTorchAdaptReport>>
    pytorchGetLocalLlmConfig?: () => Promise<Result<PyTorchLocalLlmConfig>>
    pytorchSaveLocalLlmConfig?: (
      input: PyTorchLocalLlmConfigInput
    ) => Promise<Result<PyTorchLocalLlmConfig>>
    pytorchExplainBlock?: (
      modelId: string,
      blockId: string,
      sourceSha256?: string
    ) => Promise<Result<PyTorchLocalLlmGuide>>
    eegAnalysisSaveReport?: (input: AnalysisSaveReportInput) => Promise<Result<AnalysisSaveReportResult>>
    eegStreamInferenceCreateFromJob?: (
      input: EegStreamInferenceCreateInput
    ) => Promise<Result<EegStreamInferenceSession>>
    eegStreamInferenceChunk?: (
      request: EegStreamInferenceChunkRequest
    ) => Promise<Result<EegStreamInferenceChunkResult>>
    eegStreamInferenceDelete?: (
      inferenceSessionId: string
    ) => Promise<Result<EegStreamInferenceDeleteResult>>
    externalValidationPick?: (
      kind: 'input' | 'approval'
    ) => Promise<Result<ExternalValidationSelection | null>>
    externalValidationRun?: (toleranceSec?: number) => Promise<Result<ExternalValidationReport>>
    updateGetState?: () => Promise<Result<UpdateState>>
    updateCheck?: () => Promise<Result<UpdateState>>
    updateCheckStartup?: () => Promise<Result<UpdateState>>
    updateDownload?: () => Promise<Result<UpdateState>>
    updateInstall?: () => Promise<Result<UpdateState>>
    updateSetFeedUrl?: (url: string) => Promise<Result<UpdateFeedConfig>>
    updateOpenDownloaded?: () => Promise<Result<null>>
    dockerOverview?: () => Promise<Result<DockerOverview>>
    dockerInspect?: (containerId: string) => Promise<Result<DockerContainerDetail>>
    dockerLogs?: (request: DockerLogsRequest) => Promise<Result<DockerLogsResult>>
    dockerAction?: (request: DockerActionRequest) => Promise<Result<DockerOverview>>
    dockerEegDemo?: (request: DockerEegDemoRequest) => Promise<Result<DockerOverview>>
    dockerOpenUrl?: (url: string) => Promise<Result<null>>
  } = {}

  const cloneSnapshot = (): SettingsSnapshot => JSON.parse(JSON.stringify(controller.snapshot)) as SettingsSnapshot

  const updateSnapshot = (patch: SettingsUpdate): Result<SettingsSnapshot> => {
    const s = controller.snapshot.settings
    if (patch.pythonPath !== undefined) s.pythonPath = patch.pythonPath === null ? null : patch.pythonPath
    if (patch.pacsTimeoutMs !== undefined) s.pacsTimeoutMs = patch.pacsTimeoutMs
    if (patch.eegDefaultWindowSec !== undefined) s.eegDefaultWindowSec = patch.eegDefaultWindowSec
    if (patch.layout) s.layout = { ...s.layout, ...patch.layout }
    if (patch.ui) s.ui = { ...s.ui, ...patch.ui }
    return { ok: true, data: cloneSnapshot() }
  }

  const currentProfile = (id: string | null): PacsProfile | undefined =>
    controller.profilesState.profiles.find((p) => p.id === id)

  const api: MiaApi = {
    app: {
      getInfo: vi.fn(async () => ({ ok: true as const, data: controller.appInfo })),
      getLocations: vi.fn(async () => ({ ok: true as const, data: controller.locations })),
      revealDataRoot: vi.fn(async () => ({ ok: true as const, data: null })),
      listProjectDocs: vi.fn(async () => ({ ok: true as const, data: controller.projectDocs })),
      openProjectDoc: vi.fn(async () => ({ ok: true as const, data: null })),
      onMenuAction: vi.fn((callback: (action: MenuAction) => void) => menuEmitter.subscribe(callback))
    },
    settings: {
      get: vi.fn(() => (renderFns.settingsGet ? renderFns.settingsGet() : ok(cloneSnapshot()))),
      update: vi.fn(async (patch: SettingsUpdate) => {
        if (renderFns.settingsUpdate) return renderFns.settingsUpdate(patch)
        return updateSnapshot(patch)
      }),
      resetDefaults: vi.fn(async () => {
        if (renderFns.settingsResetDefaults) return renderFns.settingsResetDefaults()
        const result = updateSnapshot({ pythonPath: null, pacsTimeoutMs: 10000, eegDefaultWindowSec: 10 })
        return result
      }),
      addRecent: vi.fn(async (item: { kind: 'dicom' | 'eeg'; label: string; path: string }) => {
        controller.addRecentItem(item)
        return { ok: true as const, data: controller.snapshot.settings.recentItems }
      }),
      removeRecent: vi.fn(async (id: string) => {
        controller.snapshot.settings.recentItems = controller.snapshot.settings.recentItems.filter(
          (item) => item.id !== id
        )
        return { ok: true as const, data: controller.snapshot.settings.recentItems }
      }),
      clearRecent: vi.fn(async () => {
        controller.snapshot.settings.recentItems = []
        return { ok: true as const, data: [] }
      }),
      refreshRecentAvailability: vi.fn(async () => {
        const items = controller.snapshot.settings.recentItems.map((item) => ({
          ...item,
          available: controller.recentAvailability[item.path] ?? item.available ?? true
        }))
        controller.snapshot.settings.recentItems = items
        return { ok: true as const, data: items }
      })
    },
    account: {
      getState: vi.fn(async () => {
        if (renderFns.accountGetState) return renderFns.accountGetState()
        return ok({ ...controller.accountState })
      }),
      getGoogleConfig: vi.fn(async () => {
        if (renderFns.accountGetGoogleConfig) return renderFns.accountGetGoogleConfig()
        return ok({ ...controller.googleConfigState })
      }),
      saveGoogleConfig: vi.fn(async (input: GoogleAuthConfigInput) => {
        if (renderFns.accountSaveGoogleConfig) return renderFns.accountSaveGoogleConfig(input)
        const clientId = input.clientId.trim()
        if (clientId === '') return fail('VALIDATION_ERROR', '請輸入 Google OAuth Client ID')
        const hasClientSecret =
          input.clientSecret !== undefined && input.clientSecret.trim() !== ''
            ? true
            : input.clearClientSecret
              ? false
              : controller.googleConfigState.hasClientSecret
        controller.googleConfigState = {
          clientId,
          hasClientSecret,
          configured: true,
          source: 'settings'
        }
        controller.accountState = { ...controller.accountState, googleConfigured: true }
        return ok({ ...controller.googleConfigState })
      }),
      signInWithGoogle: vi.fn(async () => {
        if (renderFns.accountSignInWithGoogle) return renderFns.accountSignInWithGoogle()
        if (!controller.accountState.googleConfigured) {
          return fail('GOOGLE_NOT_CONFIGURED', '尚未設定 Google OAuth Client ID')
        }
        controller.accountState = {
          ...controller.accountState,
          currentUser: { ...controller.googleUser }
        }
        return ok({ ...controller.accountState })
      }),
      logout: vi.fn(async () => {
        if (renderFns.accountLogout) return renderFns.accountLogout()
        controller.accountState = { ...controller.accountState, currentUser: null }
        return ok({ ...controller.accountState })
      })
    },
    devtools: {
      toggle: vi.fn(async () => {
        controller.devToolsState = { open: !controller.devToolsState.open }
        devtoolsEmitter.emit(controller.devToolsState)
        return { ok: true as const, data: controller.devToolsState }
      }),
      open: vi.fn(async () => {
        controller.devToolsState = { open: true }
        devtoolsEmitter.emit(controller.devToolsState)
        return { ok: true as const, data: controller.devToolsState }
      }),
      close: vi.fn(async () => {
        controller.devToolsState = { open: false }
        devtoolsEmitter.emit(controller.devToolsState)
        return { ok: true as const, data: controller.devToolsState }
      }),
      inspect: vi.fn(async () => ({ ok: true as const, data: null })),
      getState: vi.fn(async () => ({ ok: true as const, data: controller.devToolsState })),
      onStateChanged: vi.fn((callback: (state: DevToolsState) => void) => devtoolsEmitter.subscribe(callback))
    },
    dicom: {
      pickFiles: vi.fn(() =>
        renderFns.pickFiles ? renderFns.pickFiles() : ok(controller.pickFilesResult)
      ),
      pickFolder: vi.fn(() =>
        renderFns.pickFolder ? renderFns.pickFolder() : ok(controller.pickFolderResult)
      ),
      importPaths: vi.fn((paths: string[]) => {
        if (renderFns.importPaths) return renderFns.importPaths(paths)
        const result = controller.pickFilesResult ?? { imported: [], errors: [], scanned: 0 }
        return ok(result)
      }),
      render: vi.fn((request: DicomRenderRequest) => {
        if (renderFns.render) return renderFns.render(request)
        return ok(sampleDicomRender({ instanceId: request.instanceId }))
      }),
      waveformEnvelope: vi.fn(async (request: DicomWaveformEnvelopeRequest) => {
        if (renderFns.waveformEnvelope) return renderFns.waveformEnvelope(request)
        return ok(
          sampleDicomWaveformEnvelope({
            instanceId: request.instanceId,
            t0: request.t0,
            t1: request.t1,
            widthPx: request.widthPx,
            channels: (request.channels ?? []).map((channelIndex) => ({
              channelIndex,
              label: `Ch ${channelIndex}`,
              unit: 'uV',
              points: [{ x: 0, min: -5, max: 5 }]
            }))
          })
        )
      }),
      getPathForFile: vi.fn((file: File) => {
        const maybe = file as File & { path?: string }
        return maybe.path ?? `/drop/${file.name}`
      })
    },
    pacs: {
      listProfiles: vi.fn(() => {
        if (renderFns.listProfiles) return renderFns.listProfiles()
        return ok(controller.profilesState)
      }),
      saveProfile: vi.fn(async (input: PacsProfileInput) => {
        if (renderFns.saveProfile) return renderFns.saveProfile(input)
        const id = input.id ?? `p${++profileSeq}`
        const stored: PacsProfile = {
          id,
          name: input.name,
          protocol: input.protocol,
          baseUrl: input.baseUrl,
          authType: input.authType,
          username: input.username,
          verifyTls: input.verifyTls,
          hasSecret: Boolean(input.secret) || Boolean(currentProfile(id)?.hasSecret),
          host: input.host,
          port: input.port,
          calledAeTitle: input.calledAeTitle,
          callingAeTitle: input.callingAeTitle
        }
        const list = controller.profilesState.profiles.filter((p) => p.id !== id)
        controller.profilesState = {
          profiles: [...list, stored],
          activeProfileId: input.id ? controller.profilesState.activeProfileId : id
        }
        if (controller.profilesState.activeProfileId === null) controller.profilesState.activeProfileId = id
        return { ok: true as const, data: controller.profilesState }
      }),
      deleteProfile: vi.fn(async (id: string) => {
        if (renderFns.deleteProfile) return renderFns.deleteProfile(id)
        const profiles = controller.profilesState.profiles.filter((p) => p.id !== id)
        const active =
          controller.profilesState.activeProfileId === id
            ? (profiles[0]?.id ?? null)
            : controller.profilesState.activeProfileId
        controller.profilesState = { profiles, activeProfileId: active }
        return { ok: true as const, data: controller.profilesState }
      }),
      setActiveProfile: vi.fn(async (id: string | null) => {
        if (renderFns.setActiveProfile) return renderFns.setActiveProfile(id)
        controller.profilesState = { ...controller.profilesState, activeProfileId: id }
        return { ok: true as const, data: controller.profilesState }
      }),
      testConnection: vi.fn((id: string) => {
        if (renderFns.testConnection) return renderFns.testConnection(id)
        const status: PacsConnectionStatus = { profileId: id, state: 'success', latencyMs: 42 }
        return ok(status)
      }),
      queryStudies: vi.fn((id: string, query: PacsQuery) => {
        if (renderFns.queryStudies) return renderFns.queryStudies(id, query)
        return ok([])
      }),
      querySeries: vi.fn((_id: string, studyUid: string) => {
        if (renderFns.querySeries) return renderFns.querySeries(_id, studyUid)
        return ok([])
      }),
      queryInstances: vi.fn((_id: string, studyUid: string, seriesUid: string) => {
        if (renderFns.queryInstances) return renderFns.queryInstances(_id, studyUid, seriesUid)
        return ok([])
      }),
      retrieveDicomwebInstance: vi.fn((id: string, ref: PacsInstanceRef) => {
        if (renderFns.retrieveDicomweb) return renderFns.retrieveDicomweb(id, ref)
        return ok(sampleDicomMeta({ instanceId: `pacs-${ref.sopInstanceUid}`, source: 'pacs' }))
      }),
      retrieveDimse: vi.fn(
        (id: string, level: 'study' | 'series', studyUid: string, seriesUid?: string) => {
          if (renderFns.retrieveDimse) return renderFns.retrieveDimse(id, level, studyUid, seriesUid)
          transferSeq += 1
          return ok({
            transferId: `t${transferSeq}`,
            instances: [],
            failures: 0,
            warnings: 0
          })
        }
      ),
      onTransferProgress: vi.fn((callback: (progress: PacsTransferProgress) => void) =>
        progressEmitter.subscribe(callback)
      )
    },
    eeg: {
      getStatus: vi.fn(() => {
        if (renderFns.eegGetStatus) return renderFns.eegGetStatus()
        return ok(controller.engineStatus)
      }),
      testEngine: vi.fn((pythonPath?: string | null) => {
        if (renderFns.eegTestEngine) return renderFns.eegTestEngine(pythonPath)
        const status: EngineStatus = {
          state: 'ready',
          pythonVersion: '3.12.16',
          mneVersion: '1.13.2',
          pythonPath: '/venv/bin/python'
        }
        return ok(status)
      }),
      restart: vi.fn(() => {
        if (renderFns.eegRestart) return renderFns.eegRestart()
        return ok(controller.engineStatus)
      }),
      pickFile: vi.fn(() => {
        if (renderFns.eegPickFile) return renderFns.eegPickFile()
        return ok(controller.eegPickPath ? { path: controller.eegPickPath } : null)
      }),
      load: vi.fn((path: string) => {
        if (renderFns.eegLoad) return renderFns.eegLoad(path)
        return ok(sampleEegMeta({ path, name: path.split('/').pop() ?? path }))
      }),
      signal: vi.fn((request: EegSignalRequest) => {
        if (renderFns.eegSignal) return renderFns.eegSignal(request)
        return ok(sampleEegSignal(request))
      }),
      psd: vi.fn((fileId: string, channel: string) => {
        if (renderFns.eegPsd) return renderFns.eegPsd(fileId, channel)
        return ok(samplePsd(fileId, channel))
      }),
      unload: vi.fn((fileId: string) => {
        if (renderFns.eegUnload) return renderFns.eegUnload(fileId)
        return ok(null)
      }),
      detectPatterns: vi.fn((request: EegPatternSearchRequest) => {
        if (renderFns.eegDetectPatterns) return renderFns.eegDetectPatterns(request)
        return ok({
          searchId: request.searchId,
          fileId: request.fileId,
          dataFingerprint: null,
          loadGeneration: null,
          mode: 'per-job-process',
          status: 'completed',
          cacheHit: false,
          algorithmVersion: '2.2.0-worker',
          detectorVersions: {},
          parametersHash: '0'.repeat(64),
          parameters: {},
          searchedAt: new Date(0).toISOString(),
          quality: { channels: [], warnings: [] },
          results: [],
          timingMs: { total: 0, snapshotAcquire: 0, workload: 0 },
          snapshot: {
            dtype: 'float32',
            channels: 0,
            samples: 0,
            bytes: 0,
            maxBytes: null,
            blockChannels: null,
            blockChannelsRequested: null,
            estimatedTransientBytes: null,
            transientBudgetBytes: null
          },
          memory: { maxRssBytes: 0, workerMaxRssBytes: 0 }
        } satisfies EegPatternSearchResult)
      }),
      cancelPatternSearch: vi.fn((searchId: string) => {
        if (renderFns.eegCancelPatternSearch) return renderFns.eegCancelPatternSearch(searchId)
        return ok({ searchId, accepted: false, reason: 'not_found' } satisfies EegPatternCancelResult)
      }),
      getFileFingerprint: vi.fn((fileId: string) => {
        if (renderFns.eegGetFileFingerprint) return renderFns.eegGetFileFingerprint(fileId)
        return ok({
          fileId,
          path: '',
          dataFingerprint: { sha256: null, sizeBytes: 0, mtimeMs: 0, source: 'stat-fallback' },
          loadGeneration: 1,
          pendingHash: false
        } satisfies EegFileFingerprintResult)
      }),
      savePatternArtifact: vi.fn((request: EegPatternArtifactRequest) => {
        if (renderFns.eegSavePatternArtifact) return renderFns.eegSavePatternArtifact(request)
        const candidateCount = request.result.results.reduce(
          (sum, group) => sum + group.candidates.length,
          0
        )
        return ok({
          action: request.action,
          path: `/data/derived/${request.action}/${request.fileId}.json`,
          sha256: '0'.repeat(64),
          entryCount: candidateCount,
          annotationCount: candidateCount,
          candidateCount
        } satisfies EegPatternArtifactResult)
      }),
      onStatusChanged: vi.fn((callback: (status: EngineStatus) => void) =>
        engineEmitter.subscribe(callback)
      ),
      onPatternEvent: vi.fn((callback: (event: EegPatternEvent) => void) =>
        patternEventEmitter.subscribe(callback)
      )
    },
    eegStream: {
      getStatus: vi.fn(() => {
        if (renderFns.eegStreamGetStatus) return renderFns.eegStreamGetStatus()
        return ok(controller.streamStatus)
      }),
      start: vi.fn(() => {
        if (renderFns.eegStreamStart) return renderFns.eegStreamStart()
        const next = sampleStreamStatus({
          ...controller.streamStatus,
          sessionId: 'sess-1',
          streamId: 'stream-1',
          connectionState: 'connected',
          sessionState: 'RUNNING',
          totalChunks: 80,
          totalSamples: 2560
        })
        controller.streamStatus = next
        return ok(next)
      }),
      pause: vi.fn(() => {
        if (renderFns.eegStreamPause) return renderFns.eegStreamPause()
        const next = {
          ...controller.streamStatus,
          sessionState: 'PAUSED' as const,
          reason: 'user',
          userPauseIntent: true,
          pausePending: false
        }
        controller.streamStatus = next
        return ok(next)
      }),
      resume: vi.fn(() => {
        if (renderFns.eegStreamResume) return renderFns.eegStreamResume()
        const next = {
          ...controller.streamStatus,
          sessionState: 'RUNNING' as const,
          reason: null,
          userPauseIntent: false,
          pausePending: false
        }
        controller.streamStatus = next
        return ok(next)
      }),
      stop: vi.fn(() => {
        if (renderFns.eegStreamStop) return renderFns.eegStreamStop()
        const next = {
          ...controller.streamStatus,
          connectionState: 'stopped' as const,
          sessionState: 'STOPPED' as const,
          reason: 'user',
          userPauseIntent: false,
          pausePending: false
        }
        controller.streamStatus = next
        return ok(next)
      }),
      setSpeed: vi.fn((speed: number) => {
        if (renderFns.eegStreamSetSpeed) return renderFns.eegStreamSetSpeed(speed)
        const next = { ...controller.streamStatus, speed }
        controller.streamStatus = next
        return ok(next)
      }),
      dspCreate: vi.fn((request: DspCreateRequest) => {
        if (renderFns.eegStreamDspCreate) return renderFns.eegStreamDspCreate(request)
        return ok({ dspSessionId: 'dsp-0123456789abcdef' })
      }),
      dspChunk: vi.fn((request: DspChunkRequest) => {
        if (renderFns.eegStreamDspChunk) return renderFns.eegStreamDspChunk(request)
        const probs = request.probs ?? [1.0]
        const nSamples = request.samples[0]?.length ?? 0
        return ok({
          timestamp: request.timestamp,
          ready: true,
          headerReady: true,
          totalSamples: nSamples,
          resetForGap: false,
          numChannels: request.samples.length,
          nSamples,
          numClasses: probs.length,
          probs,
          wave: request.samples
        })
      }),
      dspDelete: vi.fn((dspSessionId: string) => {
        if (renderFns.eegStreamDspDelete) return renderFns.eegStreamDspDelete(dspSessionId)
        return ok({ deleted: true, dspSessionId })
      }),
      inferenceCreateFromJob: vi.fn((input: EegStreamInferenceCreateInput) => {
        if (renderFns.eegStreamInferenceCreateFromJob) return renderFns.eegStreamInferenceCreateFromJob(input)
        return ok({
          inferenceSessionId: 'inf-0123456789abcdef',
          modelSha256: 'e'.repeat(64),
          contractSha256: 'd'.repeat(64),
          modelInputShape: [1, 1, 4, 384],
          classNames: ['T1', 'T2'],
          labelSource: input.labelSource ?? 'manual',
          processingMode: 'offline_window_emulation',
          preprocessingWarning: '視窗模擬前處理。',
          windowCount: 0,
          researchOnly: true
        } as EegStreamInferenceSession)
      }),
      inferenceChunk: vi.fn((request: EegStreamInferenceChunkRequest) => {
        if (renderFns.eegStreamInferenceChunk) return renderFns.eegStreamInferenceChunk(request)
        return ok({
          ready: true,
          prediction: 1,
          predictedLabel: 'T2',
          probs: [0.25, 0.75],
          label: 1,
          labelSimulated: true,
          correct: true,
          windowCount: 1,
          labeledWindowCount: 1,
          totalSamples: 32,
          resetForGap: false,
          resetCount: 0,
          modelSha256: 'e'.repeat(64),
          labelSource: 'simulated',
          processingMode: 'offline_window_emulation',
          preprocessingWarning: '視窗模擬前處理。',
          classNames: ['T1', 'T2'],
          recentPredictions: [],
          slidingBalancedAccuracy: 1,
          slidingAccuracy: 1,
          perClassRecall: { T1: null, T2: 1 },
          insufficientMetrics: true
        } as EegStreamInferenceChunkResult)
      }),
      inferenceDelete: vi.fn((inferenceSessionId: string) => {
        if (renderFns.eegStreamInferenceDelete) return renderFns.eegStreamInferenceDelete(inferenceSessionId)
        return ok({ deleted: true, inferenceSessionId } as EegStreamInferenceDeleteResult)
      }),
      onChunk: vi.fn((callback: (chunk: EegStreamChunkEvent) => void) =>
        streamChunkEmitter.subscribe(callback)
      ),
      onStatus: vi.fn((callback: (status: EegStreamStatus) => void) =>
        streamStatusEmitter.subscribe(callback)
      )
    },
    backend: {
      saveConfig: vi.fn(async (input: BackendConfigInput) => {
        if (renderFns.backendSaveConfig) return renderFns.backendSaveConfig(input)
        const normalizedUrl =
          typeof input?.url === 'string' ? input.url.trim().replace(/\/+$/, '') || null : null
        const current = controller.snapshot.backend ?? { url: null, hasToken: false }
        let next = { ...current, url: normalizedUrl }
        if (input?.clearToken) {
          next = { url: normalizedUrl, hasToken: false }
        } else if (typeof input?.token === 'string' && input.token.trim() !== '') {
          next = { url: normalizedUrl, hasToken: true }
        }
        controller.snapshot.backend = next
        return { ok: true as const, data: cloneSnapshot() }
      }),
      testConnection: vi.fn(() => {
        if (renderFns.backendTestConnection) return renderFns.backendTestConnection()
        const status: BackendConnectionStatus = {
          state: 'error',
          message: '尚未設定遠端後端 URL，請先於設定頁輸入 x570 後端網址。'
        }
        return ok(status)
      }),
      analyzeEeg: vi.fn((path: string) => {
        if (renderFns.backendAnalyzeEeg) return renderFns.backendAnalyzeEeg(path)
        return ok(sampleBackendAnalysis())
      })
    },
    docker: {
      overview: vi.fn(() => {
        if (renderFns.dockerOverview) return renderFns.dockerOverview()
        return ok(JSON.parse(JSON.stringify(controller.dockerOverview)) as DockerOverview)
      }),
      inspect: vi.fn((containerId: string) => {
        if (renderFns.dockerInspect) return renderFns.dockerInspect(containerId)
        const found = controller.dockerOverview.containers.find((entry) => entry.id === containerId)
        const state = found?.state ?? controller.dockerDetail.state
        return ok({
          ...controller.dockerDetail,
          id: containerId,
          name: found?.name ?? controller.dockerDetail.name,
          image: found?.image ?? controller.dockerDetail.image,
          ports: found?.ports ?? controller.dockerDetail.ports,
          state,
          running: state === 'running',
          status: state === controller.dockerDetail.state ? controller.dockerDetail.status : state
        })
      }),
      logs: vi.fn((request: DockerLogsRequest) => {
        if (renderFns.dockerLogs) return renderFns.dockerLogs(request)
        return ok({ ...controller.dockerLogs, containerId: request.containerId, tail: request.tail ?? 200 })
      }),
      action: vi.fn((request: DockerActionRequest) => {
        if (renderFns.dockerAction) return renderFns.dockerAction(request)
        const next: DockerOverview = JSON.parse(JSON.stringify(controller.dockerOverview)) as DockerOverview
        const target = next.containers.find((entry) => entry.id === request.containerId)
        if (target) {
          if (request.action === 'stop') {
            target.state = 'exited'
            target.status = 'Exited (0) Just now'
          } else {
            target.state = 'running'
            target.status = 'Up Just now'
          }
          if (target.isEegDemo) {
            next.eegDemo.state = target.state === 'running' ? 'running' : 'stopped'
          }
        }
        controller.dockerOverview = next
        return ok(JSON.parse(JSON.stringify(next)) as DockerOverview)
      }),
      eegDemo: vi.fn((request: DockerEegDemoRequest) => {
        if (renderFns.dockerEegDemo) return renderFns.dockerEegDemo(request)
        const next: DockerOverview = JSON.parse(JSON.stringify(controller.dockerOverview)) as DockerOverview
        const demo = next.containers.find((entry) => entry.isEegDemo)
        if (request.action === 'start' || request.action === 'rebuild') {
          if (demo) {
            demo.state = 'running'
            demo.status = 'Up Just now'
          }
          next.eegDemo.state = 'running'
          if (demo) {
            next.eegDemo.containerId = demo.id
            next.eegDemo.containerName = demo.name
          }
        } else {
          if (demo) {
            demo.state = 'exited'
            demo.status = 'Exited (0) Just now'
          }
          next.eegDemo.state = 'stopped'
        }
        controller.dockerOverview = next
        return ok(JSON.parse(JSON.stringify(next)) as DockerOverview)
      }),
      openUrl: vi.fn((url: string) => {
        if (renderFns.dockerOpenUrl) return renderFns.dockerOpenUrl(url)
        controller.dockerOpenedUrls.push(url)
        return ok(null)
      })
    },
    pytorch: {
      overview: vi.fn((refresh?: boolean) => {
        if (renderFns.pytorchOverview) return renderFns.pytorchOverview(refresh)
        return ok(JSON.parse(JSON.stringify(controller.pytorchOverview)) as PyTorchModelOverview)
      }),
      getSource: vi.fn((modelId: string) => {
        if (renderFns.pytorchGetSource) return renderFns.pytorchGetSource(modelId)
        return ok({ ...controller.pytorchSource, modelId })
      }),
      importTheme: vi.fn(() => {
        if (renderFns.pytorchImportTheme) return renderFns.pytorchImportTheme()
        return ok(
          controller.pytorchImportThemeResult
            ? (JSON.parse(JSON.stringify(controller.pytorchImportThemeResult)) as ImportedCodeTheme)
            : null
        )
      }),
      analyzeSource: vi.fn((modelId: string, sourceSha256?: string) => {
        if (renderFns.pytorchAnalyzeSource) return renderFns.pytorchAnalyzeSource(modelId, sourceSha256)
        return ok(
          samplePyTorchAnalysis(controller.pytorchSource, {
            modelId,
            sourceSha256: sourceSha256 ?? controller.pytorchSource.sha256,
            cacheHit: false
          })
        )
      }),
      saveSource: vi.fn((input: PyTorchSaveSourceInput) => {
        if (renderFns.pytorchSaveSource) return renderFns.pytorchSaveSource(input)
        if (input.expectedSha256 !== controller.pytorchSource.sha256) {
          return fail('SOURCE_CONFLICT', '本機原始碼已被其他程式修改，請重新載入後再儲存')
        }
        if (input.content.trim() === '') return fail('VALIDATION_ERROR', '模型原始碼不可為空')
        const sha256 = mockSha256(input.content)
        const nextSource: PyTorchModelSource = {
          ...controller.pytorchSource,
          modelId: input.modelId,
          content: input.content,
          lineCount: input.content.split('\n').length - (input.content.endsWith('\n') ? 1 : 0),
          sizeBytes: new TextEncoder().encode(input.content).length,
          sha256
        }
        controller.pytorchSource = nextSource
        return ok({ source: { ...nextSource }, savedAt: '2026-12-22T01:10:00Z' })
      }),
      workbenchContext: vi.fn(() => {
        if (renderFns.pytorchWorkbenchContext) return renderFns.pytorchWorkbenchContext()
        return ok(JSON.parse(JSON.stringify(controller.pytorchWorkbenchContext)) as PyTorchWorkbenchContext)
      }),
      automationContext: vi.fn(() => {
        if (renderFns.pytorchAutomationContext) return renderFns.pytorchAutomationContext()
        return ok(JSON.parse(JSON.stringify(ensureAutomationContext())) as PyTorchAutomationContext)
      }),
      recordAutomationProvenance: vi.fn((input: PyTorchAutomationProvenanceInput) => {
        if (renderFns.pytorchAutomationRecordProvenance) return renderFns.pytorchAutomationRecordProvenance(input)
        const automation = ensureAutomationContext()
        const manifestSha256 = mockSha256(`${input.datasetId}@${input.version}:${automation.provenance.length}`)
        const snapshot = {
          datasetId: input.datasetId,
          version: input.version,
          manifestSha256,
          fileCount: 4,
          subjectCount: 4,
          subjects: ['S001', 'S002', 'S003', 'S004'],
          createdAt: '2026-12-23T00:00:00Z'
        }
        automation.provenance = [snapshot, ...automation.provenance]
        let holdout: PyTorchAutomationHoldoutLock | undefined
        if (input.holdoutSubjects && input.holdoutSubjects.length > 0) {
          holdout = {
            datasetId: input.datasetId,
            version: input.version,
            subjectIds: [...input.holdoutSubjects],
            lockSha256: mockSha256(`holdout:${input.holdoutSubjects.join(',')}`),
            provenanceSha256: manifestSha256,
            createdAt: '2026-12-23T00:00:00Z'
          }
          automation.holdouts = [holdout, ...automation.holdouts.filter((item) => item.datasetId !== input.datasetId || item.version !== input.version)]
          automation.holdoutLocks = automation.holdouts
        }
        return ok({
          provenance: snapshot,
          manifestSha256,
          provenanceSha256: manifestSha256,
          holdout: holdout ?? null,
          researchOnly: true,
          formalA1Gate: 'not_executed'
        } as PyTorchAutomationProvenanceResult)
      }),
      verifyAutomationProvenance: vi.fn((input: PyTorchAutomationProvenanceVerifyInput) => {
        if (renderFns.pytorchAutomationVerifyProvenance) return renderFns.pytorchAutomationVerifyProvenance(input)
        const automation = ensureAutomationContext()
        const latest = automation.provenance.find(
          (item) => item.datasetId === input.datasetId && item.version === input.version
        )
        if (!latest) return fail('PROVENANCE_MISSING', '尚未記錄資料 provenance')
        const manifestSha256 = input.manifestSha256 ?? latest.manifestSha256
        return ok({
          verified: true,
          manifestSha256,
          provenanceSha256: manifestSha256,
          verification: { manifestSha256, verified: true, mismatches: [] }
        } as PyTorchAutomationVerifyResult)
      }),
      checkAutomationQuality: vi.fn((input: PyTorchAutomationQualityInput) => {
        if (renderFns.pytorchAutomationQuality) return renderFns.pytorchAutomationQuality(input)
        const automation = ensureAutomationContext()
        const job = controller.pytorchWorkbenchContext.jobs.find((item) => item.id === input.jobId)
        const datasetId = input.datasetId ?? job?.config.datasetId ?? 'eeg-fixture'
        const version = input.version ?? job?.config.version ?? '1.0.0'
        const report: PyTorchAutomationQualityReport = {
          datasetId,
          version,
          epochCount: 4,
          channelQuality: { passed: true, nonFiniteCount: 0, flatlineChannels: [] },
          iqr: { totalCount: 4, removedCount: 0, keptCount: 4 },
          iqrRemovedCount: 0,
          flatlineChannels: [],
          thresholds: { flatlineStdUv: 0.05, iqrK: input.iqrK ?? 3 },
          reportSha256: mockSha256(`quality:${datasetId}@${version}`),
          checkedAt: '2026-12-23T00:00:00Z'
        }
        automation.quality = report
        return ok(JSON.parse(JSON.stringify(report)) as PyTorchAutomationQualityReport)
      }),
      runAutomationHpo: vi.fn((input: PyTorchAutomationHpoInput) => {
        if (renderFns.pytorchAutomationRunHpo) return renderFns.pytorchAutomationRunHpo(input)
        const automation = ensureAutomationContext()
        const study = sampleHpoStudy({
          studyId: `PTHPO-${String(automation.hpoStudies.length + 1).padStart(4, '0')}`,
          jobId: input.jobId,
          maxTrials: input.maxTrials,
          stages: input.stages,
          epochsPerStage: input.epochsPerStage
        })
        automation.hpoStudies = [study, ...automation.hpoStudies]
        return ok(JSON.parse(JSON.stringify(study)) as PyTorchHpoStudy)
      }),
      evaluateAutomation: vi.fn((input: PyTorchAutomationEvaluationInput) => {
        if (renderFns.pytorchAutomationEvaluate) return renderFns.pytorchAutomationEvaluate(input)
        const automation = ensureAutomationContext()
        const job = controller.pytorchWorkbenchContext.jobs.find((item) => item.id === input.jobId)
        const report = sampleAutomationEvaluationReport({
          id: `PTEVAL-${String(automation.evaluations.length + 1).padStart(4, '0')}`,
          jobId: input.jobId,
          datasetId: input.datasetId ?? job?.config.datasetId ?? 'eeg-fixture',
          datasetVersion: input.version ?? job?.config.version ?? '1.0.0'
        })
        automation.evaluations = [report, ...automation.evaluations]
        automation.gateEvaluations = automation.evaluations
        return ok(JSON.parse(JSON.stringify(report)) as PyTorchAutomationEvaluationReport)
      }),
      promoteAutomation: vi.fn((input: PyTorchAutomationPromotionInput) => {
        if (renderFns.pytorchAutomationPromote) return renderFns.pytorchAutomationPromote(input)
        const automation = ensureAutomationContext()
        const report =
          input.evaluationId !== undefined
            ? automation.evaluations.find((item) => item.id === input.evaluationId)
            : automation.evaluations[0]
        if (!report) return fail('EVALUATION_NOT_FOUND', '找不到自動化評測報告')
        const autoReload = input.autoReload !== false
        const promotedAt = '2026-12-23T00:02:00Z'
        const record = {
          jobId: report.jobId,
          evaluationId: report.id,
          modelId: report.modelId,
          modelName: report.modelName,
          version: report.version,
          balancedAccuracy: report.balancedAccuracy,
          macroF1: report.macroF1,
          promotedAt
        }
        const previous = automation.champion
        automation.champion = record
        automation.deployment = {
          champion: record,
          active: autoReload ? record : previous,
          previous: previous ?? null,
          pendingReload: !autoReload,
          reloadHistory: [],
          updatedAt: promotedAt
        }
        const promotionId = `PTPROM-${String(automation.promotions.length + 1).padStart(4, '0')}`
        const promotion: PyTorchPromotionRecord = {
          promotionId,
          evaluationId: report.id,
          jobId: report.jobId,
          version: report.version,
          autoReload,
          reloadStatus: autoReload ? 'completed' : 'pending',
          promotionSha256: mockSha256(`promotion:${promotionId}`),
          championBefore: previous ? { ...previous } : null,
          reloadEvent: { event: autoReload ? 'promotion_reload' : 'promotion_pending_reload', status: autoReload ? 'completed' : 'pending' }
        }
        automation.promotions = [promotion, ...automation.promotions]
        return ok({
          promotion,
          promotionId,
          promotionSha256: promotion.promotionSha256,
          champion: record,
          active: automation.deployment.active,
          previous: previous ?? null,
          deployment: automation.deployment,
          reload: promotion.reloadEvent,
          artifact: { artifactId: `ART-${mockSha256(`artifact:${promotionId}`).slice(0, 12)}` }
        } as PyTorchPromotionResult)
      }),
      reloadAutomation: vi.fn((input?: PyTorchAutomationReloadInput) => {
        if (renderFns.pytorchAutomationReload) return renderFns.pytorchAutomationReload(input)
        const automation = ensureAutomationContext()
        const champion = automation.champion
        if (!champion) return fail('NO_CHAMPION', '尚未有 Champion 可 reload')
        const record = { ...input }
        const reloadEvent = {
          event: 'reload',
          status: 'completed',
          operator: record.operator ?? 'automation-deploy',
          timestamp: '2026-12-23T00:03:00Z'
        }
        if (automation.deployment) {
          automation.deployment.active = champion
          automation.deployment.pendingReload = false
        } else {
          automation.deployment = { champion, active: champion, previous: null, pendingReload: false, reloadHistory: [reloadEvent] }
        }
        return ok({
          reload: reloadEvent,
          deployment: automation.deployment,
          active: champion,
          champion,
          previous: automation.deployment.previous ?? null
        } as PyTorchDeploymentActionResult)
      }),
      rollbackAutomation: vi.fn((input?: PyTorchAutomationReloadInput) => {
        if (renderFns.pytorchAutomationRollback) return renderFns.pytorchAutomationRollback(input)
        const automation = ensureAutomationContext()
        const previous = automation.deployment?.previous ?? null
        if (!previous) return fail('NO_PREVIOUS_CHAMPION', '沒有上一個 Champion 可 rollback')
        automation.champion = previous
        automation.deployment = {
          champion: previous,
          active: previous,
          previous: null,
          pendingReload: false,
          reloadHistory: [],
          updatedAt: '2026-12-23T00:04:00Z'
        }
        const rollback = {
          event: 'rollback',
          status: 'completed',
          operator: input?.operator ?? 'automation-rollback',
          timestamp: '2026-12-23T00:04:00Z'
        }
        return ok({
          reload: rollback,
          rollback,
          deployment: automation.deployment,
          active: previous,
          champion: previous,
          previous: null
        } as PyTorchDeploymentActionResult)
      }),
      checkAutomationTriggers: vi.fn((input: PyTorchAutomationTriggerInput) => {
        if (renderFns.pytorchAutomationCheckTriggers) return renderFns.pytorchAutomationCheckTriggers(input)
        const automation = ensureAutomationContext()
        const report = sampleRetrainTriggerReport({
          jobId: input.jobId,
          autoSubmit: input.autoSubmit === true
        })
        automation.triggers = report
        return ok(JSON.parse(JSON.stringify(report)) as PyTorchRetrainTriggerReport)
      }),
      submitTraining: vi.fn((input: PyTorchTrainingSubmitInput) => {
        if (renderFns.pytorchSubmitTraining) return renderFns.pytorchSubmitTraining(input)
        const context = controller.pytorchWorkbenchContext
        const seq = context.jobs.length + 1
        const job = sampleTrainingJob({
          id: `PTJOB-${String(seq).padStart(4, '0')}`,
          modelId: input.modelId,
          version: input.version,
          sourceSha256: mockSha256(input.source),
          entryClass: input.entryClass ?? 'EEGNet',
          config: input.config,
          notes: input.notes ?? null
        })
        context.jobs = [job, ...context.jobs]
        return ok(JSON.parse(JSON.stringify(job)) as PyTorchTrainingJob)
      }),
      listTrainingJobs: vi.fn(() => {
        if (renderFns.pytorchListTrainingJobs) return renderFns.pytorchListTrainingJobs()
        return ok(JSON.parse(JSON.stringify(controller.pytorchWorkbenchContext.jobs)) as PyTorchTrainingJob[])
      }),
      evaluateModel: vi.fn((input: PyTorchEvaluationRequest) => {
        if (renderFns.pytorchEvaluateModel) return renderFns.pytorchEvaluateModel(input)
        const context = controller.pytorchWorkbenchContext
        const job = context.jobs.find((item) => item.id === input.jobId) ?? sampleTrainingJob()
        const previous = context.comparison.evaluations[0] ?? null
        const seq = (context.evaluations?.length ?? 0) + 1
        const balancedAccuracy = previous ? Math.min(0.95, previous.balancedAccuracy + 0.025) : 0.75
        const baseReport = sampleEvaluationReport({
          id: `PTEVAL-${String(seq).padStart(4, '0')}`,
          jobId: job.id,
          modelId: job.modelId,
          modelName: job.modelName,
          version: job.version,
          sourceSha256: job.sourceSha256,
          datasetId: input.datasetId,
          datasetVersion: input.version,
          config: job.config,
          balancedAccuracy,
          accuracy: balancedAccuracy,
          macroF1: Math.max(0, balancedAccuracy - 0.01),
          createdAt: '2026-12-22T01:05:00Z',
          finishedAt: '2026-12-22T01:06:00Z',
          comparedToEvaluationId: previous?.id ?? null,
          deltaBalancedAccuracy: previous ? Number((balancedAccuracy - previous.balancedAccuracy).toFixed(6)) : null,
          notes: input.notes ?? null
        })
        const allCompleted = [baseReport, ...context.comparison.evaluations]
        const comparison = sampleComparisonReport(allCompleted)
        const bestId = comparison.bestEvaluationId
        baseReport.isBest = bestId === baseReport.id
        comparison.evaluations = comparison.evaluations.map((item) =>
          item.id === baseReport.id ? baseReport : item
        )
        baseReport.insights = previous
          ? [
              `相較前一次驗收 ${previous.id}，本次 balanced accuracy 變化 +${((balancedAccuracy - previous.balancedAccuracy) * 100).toFixed(1)} 個百分點。`,
              ...(baseReport.isBest ? ['新最佳結果：目前排名第 1。'] : [])
            ]
          : ['這是此資料集的第一筆驗收，將作為後續模型比較的基準。']
        context.evaluations = [baseReport, ...(context.evaluations ?? [])]
        context.comparison = comparison
        return ok(JSON.parse(JSON.stringify(baseReport)) as PyTorchEvaluationReport)
      }),
      listEvaluations: vi.fn(() => {
        if (renderFns.pytorchListEvaluations) return renderFns.pytorchListEvaluations()
        return ok(JSON.parse(JSON.stringify(controller.pytorchWorkbenchContext.evaluations)) as PyTorchEvaluationReport[])
      }),
      comparisonReport: vi.fn(() => {
        if (renderFns.pytorchComparisonReport) return renderFns.pytorchComparisonReport()
        return ok(JSON.parse(JSON.stringify(controller.pytorchWorkbenchContext.comparison)) as PyTorchComparisonReport)
      }),
      interpretabilityForJob: vi.fn((jobId: string) => {
        if (renderFns.pytorchInterpretability) return renderFns.pytorchInterpretability(jobId)
        return ok(sampleInterpretabilityReport(jobId))
      }),
      modelTrustPolicy: vi.fn(() => {
        if (renderFns.pytorchModelTrustPolicy) return renderFns.pytorchModelTrustPolicy()
        return ok(sampleThresholdPolicy())
      }),
      confirmModelTrustPolicy: vi.fn((input: PyTorchThresholdConfirmInput) => {
        if (renderFns.pytorchConfirmModelTrustPolicy) {
          return renderFns.pytorchConfirmModelTrustPolicy(input)
        }
        return ok(
          sampleThresholdPolicy({
            threshold_status: 'confirmed',
            threshold_policy_sha256: 'e'.repeat(64),
            confirmation: {
              baseline_model_id: input.baselineModelId,
              baseline_evidence_sha256: input.baselineEvidenceSha256,
              confirmed_by: input.confirmedBy,
              confirmed_at: input.confirmedAt
            }
          })
        )
      }),
      modelCards: vi.fn(() => {
        if (renderFns.pytorchModelCards) return renderFns.pytorchModelCards()
        return ok([] as PyTorchModelCard[])
      }),
      modelTrustAudit: vi.fn((limit?: number) => {
        if (renderFns.pytorchModelTrustAudit) return renderFns.pytorchModelTrustAudit(limit)
        return ok([] as PyTorchTrustAuditEvent[])
      }),
      submitExperiment: vi.fn((input: PyTorchExperimentSubmitInput) => {
        if (renderFns.pytorchSubmitExperiment) return renderFns.pytorchSubmitExperiment(input)
        const context = controller.pytorchWorkbenchContext
        const seq = (context.experiments?.length ?? 0) + 1
        const report = sampleExperimentReport({
          id: `PTEXP-${String(seq).padStart(4, '0')}`,
          kind: input.kind ?? 'multi_seed',
          modelId: input.modelId ?? 'eegnet',
          version: input.version ?? '0.1.0',
          seeds: input.seeds ?? [42, 43],
          folds: input.folds ?? (input.kind === 'k_fold' ? 2 : null),
          ablationChannels:
            input.ablationChannels ?? (input.kind === 'ablation' ? ['Fp1', 'Fp2'] : null),
          sweepParameter: input.kind === 'sweep' ? input.sweepParameter ?? 'learningRate' : null,
          sweepValues: input.kind === 'sweep' ? input.sweepValues ?? [0.001, 0.002] : null
        })
        if (input.kind === 'sweep') {
          const param = input.sweepParameter ?? 'learningRate'
          const values = input.sweepValues ?? [0.001, 0.002]
          const baseline = values[0] ?? 0.001
          const comparisons = values.map((value, index) => ({
            variant: index === 0 ? 'baseline' : `${param}=${value}`,
            value,
            isBaseline: index === 0,
            trialCount: 1,
            completedTrials: 1,
            subjectCount: 2,
            pairedSubjectCount: 2,
            meanBalancedAccuracy: 0.75 + index * 0.05,
            pairedBySubject: [
              { subject: 'S009', baseline: 0.8, variant: 0.82 + index * 0.02, delta: 0.02 + index * 0.02 },
              { subject: 'S010', baseline: 0.74, variant: 0.77 + index * 0.02, delta: 0.03 + index * 0.02 }
            ],
            available: true,
            meanDelta: index === 0 ? 0 : 0.025 + index * 0.01,
            medianDelta: index === 0 ? 0 : 0.025 + index * 0.01,
            deltaStd: 0.01,
            tStatistic: 3.5,
            pValue: index === 0 ? 1 : 0.04,
            alpha: 0.05,
            significant: index !== 0,
            correctedPValue: index === 0 ? null : 0.04,
            significantAfterCorrection: index !== 0,
            ci: { available: true, point: index === 0 ? 0 : 0.03, low: 0.01, high: 0.05, subject_count: 2 },
            cohensD: index === 0 ? 0 : 2.5,
            deltas: [],
            test: 'paired_t_test',
            note: '配對檢定以共同測試受試者為單位。'
          }))
          report.summary = {
            ...(report.summary as NonNullable<PyTorchExperimentReport['summary']>),
            sweep: {
              parameter: param,
              baselineVariant: 'baseline',
              baselineValue: baseline,
              values,
              alpha: 0.05,
              correction: 'holm_bonferroni',
              comparisons,
              interpretation: '單一超參數掃描以相同受試者配對比較（paired t-test、Holm 校正）。'
            }
          }
        }
        context.experiments = [report, ...(context.experiments ?? [])]
        return ok(JSON.parse(JSON.stringify(report)) as PyTorchExperimentReport)
      }),
      modelLifecycleVersions: vi.fn(() => {
        if (renderFns.pytorchModelLifecycleVersions) return renderFns.pytorchModelLifecycleVersions()
        return ok(
          JSON.parse(JSON.stringify(controller.modelLifecycleVersions)) as PyTorchModelLifecycleVersion[]
        )
      }),
      createModelLifecycleVersion: vi.fn((input: PyTorchLifecycleCreateInput) => {
        if (renderFns.pytorchCreateModelLifecycleVersion) {
          return renderFns.pytorchCreateModelLifecycleVersion(input)
        }
        const seq = controller.modelLifecycleVersions.length + 1
        const version = sampleLifecycleVersion({
          model_version_id: `PTMVER-${String(seq).padStart(4, '0')}`,
          training_job_id: input.jobId,
          evaluation_id: input.evaluationId,
          gate_status: input.gateReportId ? 'passed' : 'not_executed',
          history: [
            {
              revision: 1,
              from_status: null,
              status: 'candidate',
              actor: input.actor ?? 'governance',
              reason: input.reason ?? '建立候選模型版本',
              timestamp: '2026-12-23T03:00:00Z',
              gate_status: input.gateReportId ? 'passed' : 'not_executed'
            }
          ]
        })
        controller.modelLifecycleVersions = [version, ...controller.modelLifecycleVersions]
        return ok(JSON.parse(JSON.stringify(version)) as PyTorchModelLifecycleVersion)
      }),
      transitionModelLifecycleVersion: vi.fn(
        (modelVersionId: string, input: PyTorchLifecycleTransitionInput) => {
          if (renderFns.pytorchTransitionModelLifecycleVersion) {
            return renderFns.pytorchTransitionModelLifecycleVersion(modelVersionId, input)
          }
          const current = controller.modelLifecycleVersions.find(
            (item) => item.model_version_id === modelVersionId
          )
          if (!current) {
            return fail('MODEL_VERSION_NOT_FOUND', `找不到模型版本：${modelVersionId}`)
          }
          const revision = current.revision + 1
          const version = sampleLifecycleVersion({
            ...current,
            revision,
            status: input.toStatus,
            history: [
              ...current.history,
              {
                revision,
                from_status: current.status,
                status: input.toStatus,
                actor: input.actor,
                reason: input.reason,
                timestamp: input.timestamp ?? '2026-12-23T04:00:00Z',
                gate_status: current.gate_status ?? null
              }
            ]
          })
          controller.modelLifecycleVersions = controller.modelLifecycleVersions.map((item) =>
            item.model_version_id === modelVersionId ? version : item
          )
          return ok(JSON.parse(JSON.stringify(version)) as PyTorchModelLifecycleVersion)
        }
      ),
      resumeTraining: vi.fn((jobId: string) => {
        if (renderFns.pytorchResumeTraining) return renderFns.pytorchResumeTraining(jobId)
        const context = controller.pytorchWorkbenchContext
        const original = context.jobs.find((item) => item.id === jobId) ?? sampleTrainingJob({ id: jobId })
        const resumed = sampleTrainingJob({
          ...original,
          id: `PTJOB-${String((context.jobs?.length ?? 0) + 1).padStart(4, '0')}`,
          resumedFromJobId: jobId,
          effectiveTrainingOptions: { epochsCompleted: 2, resumedFromEpoch: 1 }
        })
        context.jobs = [resumed, ...context.jobs]
        return ok(JSON.parse(JSON.stringify(resumed)) as PyTorchTrainingJob)
      }),
      exportModel: vi.fn((jobId: string, input: { format: 'onnx' | 'torchscript'; atol?: number }) => {
        if (renderFns.pytorchExportModel) return renderFns.pytorchExportModel(jobId, input)
        return ok({
          jobId,
          format: input.format,
          filename: input.format === 'onnx' ? 'model.onnx' : 'model.ts',
          relativePath: input.format === 'onnx' ? 'exports/model.onnx' : 'exports/model.ts',
          sha256: 'e'.repeat(64),
          sizeBytes: 12345,
          inputShape: [1, 1, 4, 384],
          outputShape: [1, 2],
          maxAbsDiff: 0.0000001,
          parityPassed: true,
          atol: input.atol ?? 1e-3,
          contractStatus: 'contract_bound',
          contractSha256: 'd'.repeat(64),
          checkpointSha256: 'c'.repeat(64),
          artifactId: `ART-${'e'.repeat(12)}`,
          durationMs: 120,
          researchNote: 'ONNX／TorchScript 匯出與 parity 僅確認數值一致性。'
        } as PyTorchExportReport)
      }),
      benchmarkModel: vi.fn((jobId: string, input?: { iterations?: number; warmup?: number; batchSize?: number }) => {
        if (renderFns.pytorchBenchmarkModel) return renderFns.pytorchBenchmarkModel(jobId, input)
        return ok({
          jobId,
          size: { parameterCount: 1234, parameterBytes: 4936, checkpointBytes: 5120, sourceBytes: 2048, inputShape: [1, 1, 4, 384] },
          latency: {
            cpu: { available: true, device: 'cpu', batchSize: 16, warmup: input?.warmup ?? 2, iterations: input?.iterations ?? 8, count: input?.iterations ?? 8, meanMs: 1.25, p50Ms: 1.2, p95Ms: 1.5, minMs: 1.1, maxMs: 1.6 },
            gpu: { available: false, reason: 'cuda_unavailable' }
          },
          memory: { processPeakRssBytes: 123456789, cudaPeakAllocatedBytes: null, cudaAvailable: false },
          researchNote: '量測僅供研究參考。'
        } as PyTorchBenchmarkReport)
      }),
      adaptModel: vi.fn((jobId: string, input: PyTorchAdaptInput) => {
        if (renderFns.pytorchAdaptModel) return renderFns.pytorchAdaptModel(jobId, input)
        return ok({
          adaptationId: 'ADAPT-0001',
          jobId,
          method: input.method,
          calibrationSubjects: input.calibrationSubjects ?? ['S008'],
          epochCount: 16,
          fileCount: 1,
          steps: input.steps ?? 10,
          momentum: input.momentum ?? 0.1,
          learningRate: input.learningRate ?? 0.001,
          freezePrefixes: input.freezePrefixes ?? [],
          before: { balancedAccuracy: 0.75, accuracy: 0.75, macroF1: 0.74 },
          after: { balancedAccuracy: 0.8, accuracy: 0.8, macroF1: 0.79 },
          deltaBalancedAccuracy: 0.05,
          losses: input.method === 'finetune' ? [0.5, 0.4] : null,
          sourceModelUnchanged: true,
          adaptedCheckpointSha256: 'f'.repeat(64),
          outputDirName: 'ADAPT-0001',
          researchNote: '校準僅供研究。'
        } as PyTorchAdaptReport)
      }),
      getLocalLlmConfig: vi.fn(() => {
        if (renderFns.pytorchGetLocalLlmConfig) return renderFns.pytorchGetLocalLlmConfig()
        return ok({
          enabled: false,
          endpoint: null,
          model: null,
          configured: false,
          envOverride: false,
          guidance: '選填本機 LLM 導讀設定。'
        } as PyTorchLocalLlmConfig)
      }),
      saveLocalLlmConfig: vi.fn((input: PyTorchLocalLlmConfigInput) => {
        if (renderFns.pytorchSaveLocalLlmConfig) return renderFns.pytorchSaveLocalLlmConfig(input)
        const enabled = input.enabled === true
        return ok({
          enabled,
          endpoint: input.endpoint ?? null,
          model: input.model ?? null,
          configured: enabled && Boolean(input.endpoint) && Boolean(input.model),
          envOverride: false,
          guidance: '已儲存。'
        } as PyTorchLocalLlmConfig)
      }),
      explainBlock: vi.fn((modelId: string, blockId: string, sourceSha256?: string) => {
        if (renderFns.pytorchExplainBlock) return renderFns.pytorchExplainBlock(modelId, blockId, sourceSha256)
        return ok({
          schemaVersion: 1,
          aiGenerated: true,
          cached: false,
          model: 'test-local-model',
          blockId,
          blockTitle: '模型類別 EEGNet',
          sourceSha256: sourceSha256 ?? controller.pytorchSource.sha256,
          guide: '本機 LLM 導讀：此區塊定義 EEGNet 模型類別。',
          generatedAt: '2026-12-23T05:00:00Z',
          disclaimer: 'AI 生成導讀僅供教學參考。'
        } as PyTorchLocalLlmGuide)
      })
    },
    update: {
      getState: vi.fn(() =>
        renderFns.updateGetState ? renderFns.updateGetState() : ok(JSON.parse(JSON.stringify(controller.updateState)))
      ),
      check: vi.fn(() =>
        renderFns.updateCheck
          ? renderFns.updateCheck()
          : ok(JSON.parse(JSON.stringify(controller.updateState)))
      ),
      checkOnStartup: vi.fn(() =>
        renderFns.updateCheckStartup
          ? renderFns.updateCheckStartup()
          : ok(JSON.parse(JSON.stringify(controller.updateState)))
      ),
      download: vi.fn(() =>
        renderFns.updateDownload
          ? renderFns.updateDownload()
          : ok(JSON.parse(JSON.stringify(controller.updateState)))
      ),
      install: vi.fn(() =>
        renderFns.updateInstall
          ? renderFns.updateInstall()
          : ok(JSON.parse(JSON.stringify(controller.updateState)))
      ),
      setFeedUrl: vi.fn(async (url: string) => {
        if (renderFns.updateSetFeedUrl) return renderFns.updateSetFeedUrl(url)
        const normalized = typeof url === 'string' ? url.trim().replace(/\/+$/, '') : ''
        const config: UpdateFeedConfig =
          normalized === ''
            ? { feedUrl: null, source: 'none' }
            : { feedUrl: normalized, source: 'settings' }
        controller.updateState = { ...controller.updateState, feed: config }
        return { ok: true as const, data: config }
      }),
      openDownloaded: vi.fn(() =>
        renderFns.updateOpenDownloaded ? renderFns.updateOpenDownloaded() : ok(null)
      ),
      onStateChanged: vi.fn((callback: (state: UpdateState) => void) => updateEmitter.subscribe(callback))
    },
    openspec: {
      overview: vi.fn(async () => ({
        ok: true as const,
        data: {
          workspaceRoot: '/tmp/mia',
          workspaceFound: true,
          changes: [],
          archived: [],
          specs: [],
          generatedAt: new Date().toISOString(),
          cliAvailable: true,
          cliMessage: null
        }
      })),
      acceptanceOverview: vi.fn(async () => ({
        ok: true as const,
        data: {
          workspaceRoot: '/tmp/mia',
          workspaceFound: true,
          changes: [],
          generatedAt: new Date().toISOString(),
          cliAvailable: true,
          cliMessage: null
        }
      })),
      acceptanceRecords: vi.fn(async () => ({
        ok: true as const,
        data: {
          workspaceRoot: '/tmp/mia',
          workspaceFound: true,
          records: [],
          generatedAt: new Date().toISOString()
        }
      })),
      readAcceptanceRecord: vi.fn(async () =>
        fail('ACCEPTANCE_RECORD_NOT_FOUND', '找不到驗收記錄')
      ),
      setDocumentAcceptance: vi.fn(async () =>
        fail('OPENSPEC_NOT_CONFIGURED', 'OpenSpec 未設定')
      ),
      setAcceptanceItem: vi.fn(async () =>
        fail('OPENSPEC_NOT_CONFIGURED', 'OpenSpec 未設定')
      ),
      acceptAllAcceptanceItems: vi.fn(async () =>
        fail('OPENSPEC_NOT_CONFIGURED', 'OpenSpec 未設定')
      ),
      setAcceptanceItemNote: vi.fn(async () =>
        fail('OPENSPEC_NOT_CONFIGURED', 'OpenSpec 未設定')
      ),
      readDocument: vi.fn(async () =>
        fail('DOC_NOT_FOUND', '找不到 OpenSpec 文件')
      ),
      readAcceptanceItem: vi.fn(async () =>
        fail('ACCEPTANCE_ITEM_NOT_FOUND', '找不到驗收項目檔案')
      ),
      toggleTask: vi.fn(async () => fail('OPENSPEC_NOT_CONFIGURED', 'OpenSpec 未設定')),
      setAllTasks: vi.fn(async () => fail('OPENSPEC_NOT_CONFIGURED', 'OpenSpec 未設定')),
      preflightApply: vi.fn(async (change: string) => ({
        ok: true as const,
        data: {
          change,
          canApply: false,
          blockers: [{ change: 'prerequisite-change', reason: '尚未完成（0/1 項）' }],
          remainingTasks: []
        }
      })),
      apply: vi.fn(async () => fail('OPENSPEC_NOT_CONFIGURED', 'OpenSpec 未設定')),
      cancelApply: vi.fn(async () => ({
        ok: true as const,
        data: {
          change: null,
          status: 'idle' as const,
          startedAt: null,
          finishedAt: null,
          message: '',
          outputTail: '',
          cancelling: false,
          trace: {
            sessionId: null,
            model: null,
            spans: [],
            steps: 0,
            toolCalls: 0,
            tokensIn: 0,
            tokensOut: 0,
            elapsedMs: 0
          }
        }
      })),
      getApplyState: vi.fn(async () => ({
        ok: true as const,
        data: {
          change: null,
          status: 'idle' as const,
          startedAt: null,
          finishedAt: null,
          message: '',
          outputTail: '',
          cancelling: false,
          trace: {
            sessionId: null,
            model: null,
            spans: [],
            steps: 0,
            toolCalls: 0,
            tokensIn: 0,
            tokensOut: 0,
            elapsedMs: 0
          }
        }
      })),
      onApplyStateChanged: vi.fn(() => () => {}),
      archive: vi.fn(async () => fail('OPENSPEC_NOT_CONFIGURED', 'OpenSpec 未設定')),
      reviewOverview: vi.fn(async () => ({
        ok: true as const,
        data: {
          workspaceRoot: '/tmp/mia',
          workspaceFound: true,
          items: [],
          counts: { pendingReview: 0, pendingAcceptance: 0, totalPending: 0 },
          generatedAt: new Date().toISOString()
        }
      })),
      readReviewReport: vi.fn(async () => fail('REVIEW_NOT_FOUND', '找不到審核報告')),
      setReviewDecision: vi.fn(async () => fail('OPENSPEC_NOT_CONFIGURED', 'OpenSpec 未設定')),
      onChanged: vi.fn(() => () => {})
    },
    datasets: {
      list: vi.fn(async () => ({ ok: true as const, data: [] })),
      verify: vi.fn(async () => ({
        ok: true as const,
        data: {
          dataset_id: 'demo',
          version: '1.0.0',
          action: 'demo',
          allowed: false,
          reason_codes: ['NOT_APPROVED:demo'],
          reasons: ['NOT_APPROVED:demo'],
          obligations: [],
          manifest_sha256: null,
          approval_sha256: null,
          license_id: null,
          tier: null,
          context: {}
        }
      }))
    },
    externalValidation: {
      pick: vi.fn((kind: 'input' | 'approval') => {
        if (renderFns.externalValidationPick) return renderFns.externalValidationPick(kind)
        return ok({
          kind,
          name: kind === 'input' ? 'validation-input.json' : 'approval.json'
        })
      }),
      run: vi.fn((toleranceSec?: number) => {
        if (renderFns.externalValidationRun) return renderFns.externalValidationRun(toleranceSec)
        return ok(
          sampleExternalValidationReport(
            toleranceSec !== undefined ? { matching_tolerance_sec: toleranceSec } : {}
          )
        )
      }),
      reset: vi.fn(async () => ({ ok: true as const, data: null }))
    },
    deployment: {
      recordParquet: vi.fn(async (request: DeploymentParquetRecordRequest) => ({
        ok: true as const,
        data: {
          recordingId: 'PARQ-MOCK0001',
          sha256: 'd'.repeat(64),
          samples: request.timestamps.length,
          rows: request.timestamps.length,
          rowGroups: 1,
          droppedSamples: 0,
          compression: request.compression ?? 'zstd'
        } satisfies DeploymentParquetRecordResult
      }))
    },
    library: {
      catalog: vi.fn(async () => ({
        ok: true as const,
        data: {
          generatedAt: new Date().toISOString(),
          workspaceRoot: '/tmp/mia',
          dataRoot: '/tmp/mia/var/mia-data',
          registryPath: '/tmp/mia/var/mia-data/registry/registry.sqlite3',
          sources: [],
          warnings: []
        }
      })),
      refresh: vi.fn(async () => ({
        ok: true as const,
        data: {
          generatedAt: new Date().toISOString(),
          workspaceRoot: '/tmp/mia',
          dataRoot: '/tmp/mia/var/mia-data',
          registryPath: '/tmp/mia/var/mia-data/registry/registry.sqlite3',
          sources: [],
          warnings: []
        }
      })),
      readText: vi.fn(async () => fail('FILE_NOT_FOUND', '找不到檔案')),
      inspectQuality: vi.fn(async () => fail('QUALITY_INSPECTION_UNAVAILABLE', '尚未執行品質檢查')),
      qualityReport: vi.fn(async () => ({ ok: true as const, data: null }))
    },
    sources: {
      overview: vi.fn(async () => ({
        ok: true as const,
        data: {
          generatedAt: new Date().toISOString(),
          registryPath: '/tmp/mia/var/mia-data/registry/registry.sqlite3',
          sources: [],
          counts: { total: 0, enabled: 0, needsAuthentication: 0, issues: 0 },
          warnings: []
        }
      })),
      refresh: vi.fn(async () => ({
        ok: true as const,
        data: {
          generatedAt: new Date().toISOString(),
          registryPath: '/tmp/mia/var/mia-data/registry/registry.sqlite3',
          sources: [],
          counts: { total: 0, enabled: 0, needsAuthentication: 0, issues: 0 },
          warnings: []
        }
      })),
      checkHealth: vi.fn(async () => ({
        ok: true as const,
        data: {
          generatedAt: new Date().toISOString(),
          registryPath: '/tmp/mia/var/mia-data/registry/registry.sqlite3',
          sources: [],
          counts: { total: 0, enabled: 0, needsAuthentication: 0, issues: 0 },
          warnings: []
        }
      }))
    },
    downloads: {
      catalog: vi.fn(async () => ({
        ok: true as const,
        data: { generatedAt: new Date().toISOString(), datasets: [], warnings: [] }
      })),
      createJob: vi.fn(async () => fail('DOWNLOAD_NOT_CONFIGURED', '下載服務未設定')),
      listJobs: vi.fn(async () => ({ ok: true as const, data: [] })),
      getJob: vi.fn(async () => fail('JOB_NOT_FOUND', '找不到下載工作')),
      cancelJob: vi.fn(async () => fail('JOB_NOT_FOUND', '找不到下載工作')),
      resumeJob: vi.fn(async () => fail('JOB_NOT_FOUND', '找不到下載工作'))
    },
    eegAnalysis: {
      getRuntimeStatus: vi.fn(async () => ({
        ok: true as const,
        data: {
          available: true,
          state: 'available' as const,
          pythonPath: '/fake/python',
          resolvedFrom: 'setting',
          versions: {
            python: '3.11.18',
            mne: '1.13.2',
            numpy: '2.4.6',
            scipy: '1.17.1',
            matplotlib: '3.11.2',
            platform: 'linux-x64',
            app_version: '0.1.0'
          },
          code: null,
          message: null,
          guidance: null
        } satisfies AnalysisRuntimeStatus
      })),
      getSourceInfo: vi.fn(async (_sourcePath: string) => ({
        ok: true as const,
        data: {
          sha256: 'a'.repeat(64),
          format: 'EDF',
          name: 'source.edf',
          size_bytes: 123
        }
      })),
      preview: vi.fn(async (_request: AnalysisPreviewRequest) => ({
        ok: true as const,
        data: {} as AnalysisPreviewResult
      })),
      startJob: vi.fn(async (_request: AnalysisStartJobRequest) => ({
        ok: true as const,
        data: {} as AnalysisJob
      })),
      cancelJob: vi.fn(async (_jobId: string) => ({
        ok: true as const,
        data: {} as AnalysisCancelJobResult
      })),
      listJobs: vi.fn(async () => ({ ok: true as const, data: [] as AnalysisJob[] })),
      getJob: vi.fn(async (_jobId: string) => ({ ok: true as const, data: null as AnalysisJob | null })),
      retryJob: vi.fn(async (_jobId: string) => ({ ok: true as const, data: {} as AnalysisJob })),
      listRuns: vi.fn(async () => ({ ok: true as const, data: [] as AnalysisRunSummary[] })),
      getRun: vi.fn(async (_runId: string) => ({ ok: true as const, data: {} as AnalysisRunDetail })),
      loadResult: vi.fn(async (_runId: string) => ({ ok: true as const, data: {} as AnalysisLoadedResult })),
      exportResult: vi.fn(async (_runId: string, _kind: 'fif' | 'manifest') => ({
        ok: true as const,
        data: {} as AnalysisExportResult
      })),
      saveReport: vi.fn(async (input: AnalysisSaveReportInput) => ({
        ok: true as const,
        data: { saved: true, path: `/tmp/${input.suggestedName}`, canceled: false, sizeBytes: 100 } as AnalysisSaveReportResult
      })),
      runFoundationTool: vi.fn(async (request: AnalysisFoundationRequest) => {
        if (renderFns.eegAnalysisRunFoundationTool) {
          return renderFns.eegAnalysisRunFoundationTool(request)
        }
        return {
          ok: true as const,
          data: {
            tool_version: 'b1b2-workbench-tools-1',
            operation: request.operation,
            research_only: true as const,
            disclaimer: 'B1/B2 工具僅供研究與分析流程檢視，非臨床診斷。',
            sfreq: 256,
            channel_count: 4,
            result:
              request.operation === 'quality'
                ? {
                    summary: { bad_count: 0, good_count: 4 },
                    bad_channels: [],
                    good_channels: ['Fz', 'Cz', 'Pz', 'Oz']
                  }
                : request.operation === 'montage'
                  ? {
                      montage: 'standard_1005',
                      available_channels: ['Fz', 'Cz', 'Pz', 'Oz'],
                      missing_channels: [],
                      positions_2d: {
                        Fz: [0, 0.4],
                        Cz: [0, 0],
                        Pz: [0, -0.4],
                        Oz: [0, -0.75]
                      },
                      coordinate_sha256: 'c'.repeat(64)
                    }
                  : {}
          } satisfies AnalysisFoundationToolResult
        }
      }),
      onJobEvent: vi.fn((callback: (event: AnalysisJobEvent) => void) => jobEventEmitter.subscribe(callback))
    },
    clipboard: {
      writeText: vi.fn(async () => ({ ok: true as const, data: null }))
    }
  }

  controller.api = api
  const attach = api as unknown as { __renderFns?: typeof renderFns; __ok?: typeof ok; __fail?: typeof fail }
  attach.__renderFns = renderFns
  attach.__ok = ok
  attach.__fail = fail
  return controller
}

/** Override individual mock behaviours after creation (keeps vi.fn call history). */
export function mockFns(mia: MiaApi): Record<string, unknown> {
  return (mia as unknown as { __renderFns: Record<string, unknown> }).__renderFns
}

export function mockHelpers(mia: MiaApi): {
  ok<T>(data: T): Promise<Result<T>>
  fail<T = never>(code: string, message: string): Promise<Result<T>>
} {
  const attach = mia as unknown as {
    __ok: <T>(data: T) => Promise<Result<T>>
    __fail: <T = never>(code: string, message: string) => Promise<Result<T>>
  }
  return { ok: attach.__ok, fail: attach.__fail }
}

export function installMia(mia: MiaApi): void {
  ;(window as unknown as { mia?: MiaApi }).mia = mia
}

export function removeMia(): void {
  delete (window as unknown as { mia?: MiaApi }).mia
}

export function setWindowWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
  window.dispatchEvent(new Event('resize'))
}

export interface MockCanvasContext {
  calls: Array<{ method: string; args: unknown[] }>
  fillTexts: string[]
  styles: Record<string, unknown>
  ctx: CanvasRenderingContext2D
}

/** Minimal 2D context mock for jsdom (canvas is not implemented there). */
export function createCanvasMock(): MockCanvasContext {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const fillTexts: string[] = []
  const styles: Record<string, unknown> = {}
  const methods = [
    'save',
    'restore',
    'clearRect',
    'fillRect',
    'beginPath',
    'moveTo',
    'lineTo',
    'stroke',
    'closePath',
    'rect',
    'clip',
    'setTransform',
    'translate',
    'scale',
    'fillText',
    'strokeText',
    'arc'
  ]
  const ctx: Record<string, unknown> = {
    canvas: null,
    calls,
    fillTexts,
    styles,
    putImageData: (...args: unknown[]) => calls.push({ method: 'putImageData', args }),
    createImageData: (w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4)
    }),
    measureText: (text: string) => ({ width: text.length * 6 })
  }
  for (const name of methods) {
    ctx[name] = (...args: unknown[]) => {
      calls.push({ method: name, args })
      if (name === 'fillText') fillTexts.push(String(args[0]))
    }
  }
  for (const prop of ['fillStyle', 'strokeStyle', 'lineWidth', 'font', 'textBaseline', 'globalAlpha']) {
    Object.defineProperty(ctx, prop, {
      get: () => styles[prop],
      set: (value: unknown) => {
        styles[prop] = value
      },
      configurable: true
    })
  }
  ctx.canvas = null
  return { calls, fillTexts, styles, ctx: ctx as unknown as CanvasRenderingContext2D }
}

export function installCanvasMock(): MockCanvasContext {
  const mock = createCanvasMock()
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    writable: true,
    value: function getContext(this: HTMLCanvasElement) {
      const c = mock.ctx as unknown as { canvas: HTMLCanvasElement | null }
      c.canvas = this
      return mock.ctx
    }
  })
  return mock
}

export function uninstallCanvasMock(): void {
  delete (HTMLCanvasElement.prototype as unknown as { getContext?: unknown }).getContext
}

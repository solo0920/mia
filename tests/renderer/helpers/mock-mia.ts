import { vi } from 'vitest'
import { DEFAULT_LAYOUT } from '../../../src/shared/layout'
import { DEFAULT_NAV_ORDER } from '../../../src/shared/nav-order'
import { analyzePyTorchSource } from '../../../src/shared/pytorch-analysis'
import type {
  AnalysisCancelJobResult,
  AnalysisExportResult,
  AnalysisJob,
  AnalysisJobEvent,
  AnalysisLoadedResult,
  AnalysisPreviewRequest,
  AnalysisPreviewResult,
  AnalysisRunDetail,
  AnalysisRunSummary,
  AnalysisRuntimeStatus,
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
  DicomImportResult,
  DicomInstanceMeta,
  DicomRenderRequest,
  DicomRenderResult,
  DicomWaveformEnvelopeRequest,
  DicomWaveformEnvelopeResult,
  EegFileFingerprint,
  EegFileFingerprintResult,
  EegMetadata,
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
  EegStreamStatus,
  EngineStatus,
  ImportedCodeTheme,
  MenuAction,
  MiaApi,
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
  PyTorchComparisonReport,
  PyTorchEvaluationReport,
  PyTorchEvaluationRequest,
  PyTorchModelOverview,
  PyTorchModelRecord,
  PyTorchModelSource,
  PyTorchModelSummary,
  PyTorchSaveSourceInput,
  PyTorchSaveSourceResult,
  PyTorchSourceAnalysis,
  PyTorchTrainingJob,
  PyTorchTrainingSubmitInput,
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
  recentAvailability: Record<string, boolean>
  projectDocs: ProjectDoc[]
  pickFilesResult: DicomImportResult | null
  pickFolderResult: DicomImportResult | null
  eegPickPath: string | null
  pytorchOverview: PyTorchModelOverview
  pytorchSource: PyTorchModelSource
  pytorchImportThemeResult: ImportedCodeTheme | null
  pytorchWorkbenchContext: PyTorchWorkbenchContext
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
  projectDocs?: ProjectDoc[]
  pickFilesResult?: DicomImportResult | null
  pickFolderResult?: DicomImportResult | null
  eegPickPath?: string | null
  pytorchOverview?: PyTorchModelOverview
  pytorchSource?: PyTorchModelSource
  pytorchImportThemeResult?: ImportedCodeTheme | null
  pytorchWorkbenchContext?: PyTorchWorkbenchContext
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

  const renderFns: {
    eegStreamGetStatus?: () => Promise<Result<EegStreamStatus>>
    eegStreamStart?: () => Promise<Result<EegStreamStatus>>
    eegStreamPause?: () => Promise<Result<EegStreamStatus>>
    eegStreamResume?: () => Promise<Result<EegStreamStatus>>
    eegStreamStop?: () => Promise<Result<EegStreamStatus>>
    eegStreamSetSpeed?: (speed: number) => Promise<Result<EegStreamStatus>>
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
    pytorchSubmitTraining?: (input: PyTorchTrainingSubmitInput) => Promise<Result<PyTorchTrainingJob>>
    pytorchListTrainingJobs?: () => Promise<Result<PyTorchTrainingJob[]>>
    pytorchEvaluateModel?: (input: PyTorchEvaluationRequest) => Promise<Result<PyTorchEvaluationReport>>
    pytorchListEvaluations?: () => Promise<Result<PyTorchEvaluationReport[]>>
    pytorchComparisonReport?: () => Promise<Result<PyTorchComparisonReport>>
    updateGetState?: () => Promise<Result<UpdateState>>
    updateCheck?: () => Promise<Result<UpdateState>>
    updateCheckStartup?: () => Promise<Result<UpdateState>>
    updateDownload?: () => Promise<Result<UpdateState>>
    updateInstall?: () => Promise<Result<UpdateState>>
    updateSetFeedUrl?: (url: string) => Promise<Result<UpdateFeedConfig>>
    updateOpenDownloaded?: () => Promise<Result<null>>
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
      setDocumentAcceptance: vi.fn(async () =>
        fail('OPENSPEC_NOT_CONFIGURED', 'OpenSpec 未設定')
      ),
      readDocument: vi.fn(async () =>
        fail('DOC_NOT_FOUND', '找不到 OpenSpec 文件')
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

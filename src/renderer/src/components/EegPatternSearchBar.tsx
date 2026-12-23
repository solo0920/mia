import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  EegFileFingerprint,
  EegPatternArtifactAction,
  EegPatternEngine,
  EegPatternGroup,
  EegPatternKind,
  EegPatternProfileId,
  EegPatternSearchResult
} from '../../../shared/types'
import {
  EEG_PATTERN_DEFAULT_TOP_N,
  EEG_PATTERN_ENGINES,
  EEG_PATTERN_OPTIONS,
  EEG_PATTERN_PROFILES,
  EEG_PATTERN_SENSITIVITY_MAX,
  EEG_PATTERN_SENSITIVITY_MIN,
  EEG_PATTERN_SENSITIVITY_STEP,
  EEG_PATTERN_TOP_N_MAX,
  eegPatternFingerprintKey,
  eegPatternResultMatchesSettings,
  nextPatternTopN,
  type EegPatternOption
} from '../lib/eeg-pattern'
import { getMia } from '../lib/mia'
import { useEegStore, type EegPatternActiveSearch } from '../store/eeg-store'

const NARROW_WIDTH_PX = 560

export interface EegPatternSearchBarProps {
  /**
   * Local path of the EEG file this bar belongs to. When provided the bar is
   * disabled until the active EEG file is loaded and matches this path (used by
   * Library preview and the Library picker).
   */
  expectedPath?: string | null
  /** Force-disable interaction (for callers that need an extra gate). */
  disabled?: boolean
  className?: string
}

function fingerprintMatchesResult(
  metaFingerprint: EegFileFingerprint | null | undefined,
  result: EegPatternSearchResult
): boolean {
  if (!metaFingerprint) return true
  if (!result.dataFingerprint) return false
  return (
    eegPatternFingerprintKey(metaFingerprint) ===
    eegPatternFingerprintKey(result.dataFingerprint)
  )
}

function patternOption(kind: EegPatternKind): EegPatternOption {
  return EEG_PATTERN_OPTIONS.find((option) => option.kind === kind) ?? EEG_PATTERN_OPTIONS[0]!
}

function groupCount(result: EegPatternSearchResult | null, kind: EegPatternKind): number | null {
  if (!result) return null
  const group: EegPatternGroup | undefined = result.results.find((item) => item.kind === kind)
  if (!group) return null
  return typeof group.totalCount === 'number' ? group.totalCount : group.candidates.length
}

function formatSeconds(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : '—'
}

function formatScore(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : '—'
}

function errorCopy(search: EegPatternActiveSearch): { title: string; detail: string | null } {
  const detail = search.error && search.error.trim() !== '' ? search.error : null
  switch (search.errorCode) {
    case 'PATTERN_INPUT_TOO_LARGE':
      return {
        title: '檔案超過可分段搜尋的記憶體上限，請確認檔案格式或通道數後重試。',
        detail
      }
    case 'PATTERN_MEMORY_INSUFFICIENT':
      return {
        title: '可用記憶體不足，無法啟動搜尋；請關閉其他檔案或釋放記憶體後重試。',
        detail
      }
    case 'PATTERN_FILE_CHANGED':
      return {
        title: detail ?? '檔案已變更，已重新載入，原搜尋結果已清除',
        detail: null
      }
    case 'PATTERN_WORKER_CRASHED':
      return {
        title: '搜尋程序意外結束，請重試。',
        detail
      }
    case 'TIMEOUT':
      return {
        title: '搜尋逾時，請重試。',
        detail
      }
    default:
      return {
        title: detail ?? '搜尋失敗，請再試一次。',
        detail: null
      }
  }
}

function PatternWaveIcon({ kind }: { kind: EegPatternKind }): React.JSX.Element {
  const paths: Record<EegPatternKind, string> = {
    spike_sharp: 'M1 9h4l2-6 2 11 2-7 2 2h8',
    focal_delta: 'M1 9c3-5 5 5 8 0s5-5 8 0h4',
    generalized_slow: 'M1 8c3-5 6 5 9 0s6-5 9 0h2',
    low_voltage_flat: 'M1 8h6l1-1 1 2 1-1h13',
    spike_wave_3hz: 'M1 9l2-6 2 9 2-3 2-5 2 9 2-4 2-5 2 9 1-4h2',
    burst_suppression: 'M1 8h2l2-6 2 12 2-6h4l2-6 2 12 2-6h2'
  }
  return (
    <svg
      className="eeg-pattern-icon"
      width="22"
      height="16"
      viewBox="0 0 24 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={paths[kind]} />
    </svg>
  )
}

export function EegPatternSearchBar({
  expectedPath,
  disabled = false,
  className
}: EegPatternSearchBarProps): React.JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState(false)
  const [lastKind, setLastKind] = useState<EegPatternKind | null>(null)
  const [listOpen, setListOpen] = useState(true)
  const [artifactDialog, setArtifactDialog] = useState<EegPatternArtifactAction | null>(null)
  const [artifactBusy, setArtifactBusy] = useState(false)
  const [artifactError, setArtifactError] = useState<string | null>(null)
  const [artifactMessage, setArtifactMessage] = useState<string | null>(null)

  const activeFileId = useEegStore((s) => s.activeFileId)
  const files = useEegStore((s) => s.files)
  const opening = useEegStore((s) => s.opening)
  const completedByKey = useEegStore((s) => s.completedByKey)
  const activeSearch = useEegStore((s) => s.activeSearch)
  const selectedPattern = useEegStore((s) => s.selectedPattern)
  const pendingKind = useEegStore((s) => s.pendingKind)
  const patternNotice = useEegStore((s) => s.patternNotice)
  const searchPatterns = useEegStore((s) => s.searchPatterns)
  const cancelPatternSearch = useEegStore((s) => s.cancelPatternSearch)
  const selectPattern = useEegStore((s) => s.selectPattern)
  const dismissPatternNotice = useEegStore((s) => s.dismissPatternNotice)
  const attachPatternEvents = useEegStore((s) => s.attachPatternEvents)
  const detachPatternEvents = useEegStore((s) => s.detachPatternEvents)
  const patternProfile = useEegStore((s) => s.patternProfile)
  const patternSensitivity = useEegStore((s) => s.patternSensitivity)
  const patternEngine = useEegStore((s) => s.patternEngine)
  const setPatternProfile = useEegStore((s) => s.setPatternProfile)
  const setPatternSensitivity = useEegStore((s) => s.setPatternSensitivity)
  const setPatternEngine = useEegStore((s) => s.setPatternEngine)

  useEffect(() => {
    attachPatternEvents()
    return () => detachPatternEvents()
  }, [attachPatternEvents, detachPatternEvents])

  useEffect(() => {
    setLastKind(null)
    setArtifactDialog(null)
    setArtifactError(null)
    setArtifactMessage(null)
  }, [expectedPath, activeFileId])

  useEffect(() => {
    if (pendingKind) setLastKind(pendingKind)
  }, [pendingKind])

  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    const update = (): void => {
      let width = 0
      try {
        width = Math.floor(el.clientWidth)
        if (width <= 0) width = Math.floor(el.getBoundingClientRect().width)
      } catch {
        width = 0
      }
      setNarrow(width > 0 && width < NARROW_WIDTH_PX)
    }
    update()
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => update())
      observer.observe(el)
    }
    window.addEventListener('resize', update)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [])

  const activeMeta = useMemo(
    () => files.find((file) => file.fileId === activeFileId) ?? null,
    [activeFileId, files]
  )
  const matchesPath = !expectedPath || activeMeta?.path === expectedPath
  const ready = Boolean(activeMeta && matchesPath && !opening) && !disabled
  const waiting = Boolean(expectedPath && (!activeMeta || activeMeta.path !== expectedPath))
  const searchForFile =
    activeSearch && activeMeta && activeSearch.fileId === activeMeta.fileId
      ? activeSearch
      : null
  const isSearching = Boolean(
    searchForFile && ['queued', 'running', 'cancelling'].includes(searchForFile.status)
  )
  const pendingKindForFile = isSearching ? pendingKind : null

  const patternResult = useMemo(() => {
    if (!activeMeta) return null
    const entries = Object.values(completedByKey).filter(
      (result) => result.fileId === activeMeta.fileId
    )
    if (entries.length === 0) return null
    if (activeMeta.dataFingerprint) {
      const matching = entries.filter(
        (result) =>
          fingerprintMatchesResult(activeMeta.dataFingerprint, result) &&
          eegPatternResultMatchesSettings(
            result,
            patternProfile,
            patternSensitivity,
            patternEngine
          )
      )
      return matching[matching.length - 1] ?? null
    }
    const matching = entries.filter((result) =>
      eegPatternResultMatchesSettings(
        result,
        patternProfile,
        patternSensitivity,
        patternEngine
      )
    )
    return matching[matching.length - 1] ?? null
  }, [activeMeta, completedByKey, patternProfile, patternSensitivity, patternEngine])

  const focusedKind = selectedPattern?.kind ?? pendingKindForFile ?? lastKind
  const totalCandidates = patternResult
    ? patternResult.results.reduce(
        (sum, group) =>
          sum + (typeof group.totalCount === 'number' ? group.totalCount : group.candidates.length),
        0
      )
    : null
  const resultKind =
    focusedKind ??
    (patternResult && totalCandidates !== null && totalCandidates > 0
      ? (patternResult.results.find(
          (group) =>
            (typeof group.totalCount === 'number' ? group.totalCount : group.candidates.length) > 0
        )?.kind ?? null)
      : null)
  const resultOption = resultKind ? patternOption(resultKind) : null
  const resultGroup =
    resultKind && patternResult
      ? (patternResult.results.find((group) => group.kind === resultKind) ?? null)
      : null
  const resultReturnedCount = resultGroup
    ? typeof resultGroup.returnedCount === 'number'
      ? resultGroup.returnedCount
      : resultGroup.candidates.length
    : 0
  const resultTotalCount = resultGroup
    ? typeof resultGroup.totalCount === 'number'
      ? resultGroup.totalCount
      : resultGroup.candidates.length
    : 0
  const resultCandidates = resultGroup?.candidates ?? []
  const resultTopNParam = patternResult?.parameters?.topN
  const currentTopN =
    typeof resultTopNParam === 'number' && Number.isFinite(resultTopNParam)
      ? resultTopNParam
      : (searchForFile?.topN ?? EEG_PATTERN_DEFAULT_TOP_N)
  const canLoadMore =
    Boolean(resultGroup?.truncated) &&
    resultReturnedCount < resultTotalCount &&
    currentTopN < EEG_PATTERN_TOP_N_MAX
  const selectedCandidate =
    resultGroup && selectedPattern && selectedPattern.kind === resultKind
      ? (resultGroup.candidates.find(
          (candidate) => candidate.id === selectedPattern.candidateId
        ) ?? null)
      : null
  const selectedPosition = selectedCandidate
    ? resultCandidates.findIndex((candidate) => candidate.id === selectedCandidate.id) + 1
    : 0

  const visualState = !ready
    ? opening || waiting
      ? 'loading'
      : 'disabled'
    : searchForFile?.status === 'cancelling'
      ? 'cancelling'
      : searchForFile?.status === 'failed'
        ? 'error'
        : searchForFile && (searchForFile.status === 'queued' || searchForFile.status === 'running')
          ? 'searching'
          : patternResult
            ? 'completed'
            : searchForFile?.status === 'cancelled'
              ? 'cancelled'
              : 'idle'

  const handlePatternClick = (kind: EegPatternKind): void => {
    if (!ready) return
    setLastKind(kind)
    const group = patternResult?.results.find((item) => item.kind === kind) ?? null
    if (selectedPattern?.kind === kind && group && group.candidates.length > 0) {
      const currentIndex = group.candidates.findIndex(
        (candidate) => candidate.id === selectedPattern.candidateId
      )
      const nextIndex =
        currentIndex < 0 ? 0 : (currentIndex + 1) % group.candidates.length
      const next = group.candidates[nextIndex]
      if (next) {
        selectPattern(kind, next.id)
        return
      }
    }
    void searchPatterns(kind)
  }

  const openArtifactDialog = (action: EegPatternArtifactAction): void => {
    if (!ready || !patternResult || !activeMeta || isSearching) return
    setArtifactError(null)
    setArtifactDialog(action)
  }

  const confirmPatternArtifact = async (): Promise<void> => {
    if (!artifactDialog || !patternResult || !activeMeta || artifactBusy) return
    const mia = getMia()
    if (!mia) {
      setArtifactError('EEG 服務尚未啟用')
      return
    }
    setArtifactBusy(true)
    setArtifactError(null)
    try {
      const res = await mia.eeg.savePatternArtifact({
        action: artifactDialog,
        fileId: activeMeta.fileId,
        sourcePath: activeMeta.path,
        result: patternResult
      })
      if (!res.ok) {
        setArtifactError(res.error.message)
        return
      }
      setArtifactMessage(
        res.data.action === 'annotations'
          ? `已儲存衍生 Annotation（原始檔案未修改）：${res.data.path}`
          : `已匯出 JSON（原始檔案未修改）：${res.data.path}`
      )
      setArtifactDialog(null)
    } catch (err) {
      setArtifactError(err instanceof Error ? err.message : '無法儲存衍生檔案')
    } finally {
      setArtifactBusy(false)
    }
  }

  const handleRetry = (): void => {
    if (!ready) return
    const kind = lastKind ?? searchForFile?.kinds[0] ?? 'spike_sharp'
    setLastKind(kind)
    void searchPatterns(kind)
  }

  const handleLoadMore = (): void => {
    if (!ready || !resultKind || isSearching || !canLoadMore) return
    const nextTopN = nextPatternTopN(currentTopN, resultTotalCount)
    if (nextTopN <= currentTopN) return
    setLastKind(resultKind)
    void searchPatterns(resultKind, { topN: nextTopN, preserveSelection: true })
  }

  const moveCandidate = (delta: -1 | 1): void => {
    if (!resultKind || resultCandidates.length === 0) return
    const currentIndex = selectedCandidate
      ? resultCandidates.findIndex((candidate) => candidate.id === selectedCandidate.id)
      : -1
    const nextIndex =
      currentIndex < 0
        ? delta > 0
          ? 0
          : resultCandidates.length - 1
        : (currentIndex + delta + resultCandidates.length) % resultCandidates.length
    const next = resultCandidates[nextIndex]
    if (next) selectPattern(resultKind, next.id)
  }

  const pendingOption = pendingKindForFile ? patternOption(pendingKindForFile) : null
  const activeError = searchForFile?.status === 'failed' ? errorCopy(searchForFile) : null
  const buttonDisabledFor = (kind: EegPatternKind): boolean =>
    !ready || (isSearching && pendingKindForFile === kind)

  const qualityWarnings = patternResult?.quality.warnings ?? []
  const nonGoodChannels = patternResult
    ? patternResult.quality.channels.filter((channel) => channel.status !== 'good')
    : []
  const resultQualityWarningText =
    qualityWarnings.length > 0
      ? qualityWarnings.join('；')
      : nonGoodChannels.length > 0
        ? `${nonGoodChannels.length} 個通道狀態需留意`
        : null

  return (
    <div
      ref={rootRef}
      className={`eeg-pattern-search-bar${narrow ? ' is-narrow' : ''}${className ? ` ${className}` : ''}`}
      role="group"
      aria-label="異常波形候選搜尋"
      aria-busy={visualState === 'loading' || visualState === 'searching' || visualState === 'cancelling'}
      data-testid="eeg-pattern-search-bar"
      data-state={visualState}
      data-compact={narrow ? 'true' : 'false'}
      data-path={expectedPath ?? undefined}
    >
      <div className="eeg-pattern-search-head">
        <span className="eeg-pattern-search-title">異常波形候選搜尋</span>
        <span className="eeg-pattern-search-disclaimer">僅供研究／教學參考</span>
        <span
          className={`eeg-pattern-loaded-status${ready ? ' is-ready' : ''}`}
          data-testid="eeg-pattern-loaded-status"
        >
          {ready ? '已載入' : waiting || opening ? '等待載入' : '未載入'}
        </span>
      </div>

      <div className="eeg-pattern-search-buttons">
        {EEG_PATTERN_OPTIONS.map((option) => {
          const count = groupCount(patternResult, option.kind)
          const isPending = isSearching && pendingKindForFile === option.kind
          const isSelected = selectedPattern?.kind === option.kind
          const countLabel = count === null ? '尚未搜尋' : `${count} 筆候選`
          return (
            <button
              key={option.kind}
              type="button"
              className={`eeg-pattern-button${isSelected ? ' is-active' : ''}${isPending ? ' is-pending' : ''}${option.experimental ? ' is-experimental' : ''}`}
              data-kind={option.kind}
              data-count={count === null ? '' : String(count)}
              data-experimental={option.experimental ? 'true' : 'false'}
              disabled={buttonDisabledFor(option.kind)}
              aria-pressed={isSelected}
              aria-busy={isPending ? 'true' : undefined}
              data-tooltip={`${option.label}：${option.description}${option.experimental ? '（實驗性）' : ''}；${countLabel}`}
              onClick={() => handlePatternClick(option.kind)}
            >
              <PatternWaveIcon kind={option.kind} />
              <span className="eeg-pattern-button-label">{option.label}</span>
              {option.experimental ? (
                <span className="eeg-pattern-experimental-badge">實驗性</span>
              ) : null}
              <span className="eeg-pattern-count" aria-label={countLabel}>
                {count === null ? '—' : count}
              </span>
            </button>
          )
        })}
      </div>

      <div className="eeg-pattern-search-settings">
        <label
          className="field-inline eeg-pattern-setting"
          data-tooltip="參數 profile：選擇候選搜尋的門檻預設（高特異度／平衡／高敏感度）"
        >
          <span>參數 profile</span>
          <select
            aria-label="參數 profile"
            value={patternProfile}
            disabled={!ready}
            onChange={(event) => setPatternProfile(event.target.value as EegPatternProfileId)}
          >
            {EEG_PATTERN_PROFILES.map((option) => (
              <option key={option.id} value={option.id} title={option.description}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label
          className="field-inline eeg-pattern-setting"
          data-tooltip="候選引擎：heuristic 為規則式基準；pytorch 為實驗性 ranker，失敗時自動回退 heuristic"
        >
          <span>候選引擎</span>
          <select
            aria-label="候選引擎"
            value={patternEngine}
            disabled={!ready}
            onChange={(event) => setPatternEngine(event.target.value as EegPatternEngine)}
          >
            {EEG_PATTERN_ENGINES.map((option) => (
              <option key={option.id} value={option.id} title={option.description}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label
          className="field-inline eeg-pattern-setting"
          data-tooltip="敏感度：調整 detector 門檻倍率（0.5–1.5×）；越高越容易產生候選"
        >
          <span>敏感度</span>
          <input
            type="range"
            aria-label="搜尋敏感度"
            min={EEG_PATTERN_SENSITIVITY_MIN}
            max={EEG_PATTERN_SENSITIVITY_MAX}
            step={EEG_PATTERN_SENSITIVITY_STEP}
            value={patternSensitivity}
            disabled={!ready}
            onChange={(event) => setPatternSensitivity(Number(event.target.value))}
          />
          <span className="range-label" aria-label="目前搜尋敏感度">
            {patternSensitivity.toFixed(2)}×
          </span>
        </label>
      </div>

      {patternNotice ? (
        <div className="eeg-pattern-notice" aria-live="polite">
          <span>{patternNotice}</span>
          <button
            type="button"
            className="btn btn-small"
            aria-label="關閉提示"
            data-tooltip="關閉提示：隱藏目前搜尋提示訊息"
            onClick={dismissPatternNotice}
          >
            ×
          </button>
        </div>
      ) : null}
      {artifactMessage ? (
        <div
          className="eeg-pattern-notice"
          role="status"
          data-testid="eeg-pattern-artifact-notice"
          aria-live="polite"
        >
          <span>{artifactMessage}</span>
          <button
            type="button"
            className="btn btn-small"
            aria-label="關閉衍生檔案提示"
            data-tooltip="關閉提示：隱藏衍生 Annotation／JSON 檔案操作結果"
            onClick={() => setArtifactMessage(null)}
          >
            ×
          </button>
        </div>
      ) : null}

      {!ready ? (
        <div className="eeg-pattern-search-status" aria-live="polite">
          {opening || waiting ? (
            <>
              <span className="eeg-pattern-spinner" aria-hidden="true" />
              <span>{opening ? '正在載入 EEG 檔案…' : '等待 EEG 檔案載入…'}</span>
            </>
          ) : (
            <span>
              {disabled && activeMeta && matchesPath
                ? '搜尋暫時停用。'
                : '尚未載入 EEG 檔案，無法搜尋。'}
            </span>
          )}
        </div>
      ) : searchForFile?.status === 'failed' && activeError ? (
        <div className="eeg-pattern-search-status eeg-pattern-search-error" role="alert">
          <span>{activeError.title}</span>
          {activeError.detail && activeError.detail !== activeError.title ? (
            <span className="muted small">{activeError.detail}</span>
          ) : null}
          <button
            type="button"
            className="btn btn-small"
            data-tooltip="重試：重新送出目前候選搜尋請求"
            onClick={handleRetry}
          >
            重試
          </button>
        </div>
      ) : isSearching ? (
        <div className="eeg-pattern-search-status" aria-live="polite">
          <span className="eeg-pattern-spinner" aria-hidden="true" />
          <span>
            {searchForFile?.status === 'cancelling'
              ? '正在取消搜尋…'
              : `搜尋中…${pendingOption ? `（${pendingOption.label}）` : ''}`}
          </span>
          {searchForFile ? (
            <button
              type="button"
              className="btn btn-small"
              disabled={searchForFile.status === 'cancelling'}
              data-tooltip="取消搜尋：通知 worker 停止目前候選搜尋，取消結果不快取"
              onClick={() => void cancelPatternSearch(searchForFile.searchId)}
            >
              取消搜尋
            </button>
          ) : null}
        </div>
      ) : (
        <div className="eeg-pattern-search-status" aria-live="polite">
          {searchForFile?.status === 'cancelled' ? <span>已取消搜尋。</span> : null}
          {patternResult ? (
            totalCandidates !== null && totalCandidates > 0 ? (
              <span>目前結果共 {totalCandidates} 筆候選。</span>
            ) : null
          ) : !searchForFile ? (
            <span>尚未搜尋。</span>
          ) : null}
        </div>
      )}

      {ready && patternResult && !isSearching ? (
        <div
          className="eeg-pattern-results"
          data-testid="eeg-pattern-results"
          data-kind={resultKind ?? undefined}
          data-profile={patternProfile}
          data-sensitivity={patternSensitivity}
          data-engine={patternEngine}
          data-parameters-hash={patternResult.parametersHash}
        >
          {resultKind && resultOption ? (
            <>
              <div className="eeg-pattern-results-head">
                <span className="eeg-pattern-results-title" data-testid="eeg-pattern-results-title">
                  {resultOption.label} · {selectedPosition}/{resultReturnedCount}
                </span>
                {resultGroup?.truncated ? (
                  <span className="eeg-pattern-truncated" data-testid="eeg-pattern-truncated">
                    顯示前 {resultReturnedCount}／共 {resultTotalCount} 筆
                  </span>
                ) : null}
                {canLoadMore ? (
                  <button
                    type="button"
                    className="btn btn-small eeg-pattern-load-more"
                    disabled={!ready || isSearching}
                    data-tooltip="載入更多候選：向後端請求下一批候選（每次增加 50 筆，上限 500 筆）"
                    onClick={handleLoadMore}
                  >
                    載入更多候選
                  </button>
                ) : null}
                {patternResult.modelMetadata ? (
                  <span
                    className="eeg-pattern-engine-meta muted small"
                    data-testid="eeg-pattern-engine-meta"
                    data-engine={patternResult.modelMetadata.engine}
                  >
                    {patternResult.modelMetadata.engine === 'pytorch'
                      ? `PyTorch ranker · ${patternResult.modelMetadata.modelId ?? '—'} v${patternResult.modelMetadata.modelVersion ?? '—'}${
                          patternResult.modelMetadata.fallbackToHeuristic ? '（已回退 heuristic）' : ''
                        }`
                      : `Heuristic baseline · ${patternResult.modelMetadata.engineVersion}`}
                  </span>
                ) : null}
                <div className="eeg-pattern-results-nav">
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={resultCandidates.length === 0}
                    data-tooltip="上一個：選取目前候選清單中的上一個事件並同步波形定位"
                    onClick={() => moveCandidate(-1)}
                  >
                    上一個
                  </button>
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={resultCandidates.length === 0}
                    data-tooltip="下一個：選取目前候選清單中的下一個事件並同步波形定位"
                    onClick={() => moveCandidate(1)}
                  >
                    下一個
                  </button>
                  {resultCandidates.length > 0 ? (
                    <button
                      type="button"
                      className="btn btn-small"
                      aria-expanded={listOpen}
                      data-tooltip="候選清單：展開或收合目前 pattern 的候選事件列表"
                      onClick={() => setListOpen((open) => !open)}
                    >
                      {listOpen ? '收合候選清單' : '展開候選清單'}
                    </button>
                  ) : null}
                </div>
              </div>
              <div className="eeg-pattern-artifact-actions">
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={!patternResult || isSearching || artifactBusy}
                  data-tooltip="轉為 Annotation：經確認後將目前候選寫入獨立衍生 Annotation JSON，不修改原始 EDF／annotations"
                  onClick={() => openArtifactDialog('annotations')}
                >
                  轉為 Annotation
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={!patternResult || isSearching || artifactBusy}
                  data-tooltip="匯出 JSON：經確認後將搜尋結果（fingerprint、版本、parameters、候選特徵）匯出為獨立 JSON"
                  onClick={() => openArtifactDialog('export')}
                >
                  匯出 JSON
                </button>
                <span className="muted small">
                  需明確確認；只寫入獨立衍生檔，不修改原始 EDF 或原始 annotations。
                </span>
              </div>

              {resultQualityWarningText ? (
                <div
                  className="eeg-pattern-quality-warning"
                  data-testid="eeg-pattern-result-quality-warning"
                >
                  品質警告：{resultQualityWarningText}
                </div>
              ) : null}

              {resultCandidates.length === 0 ? (
                <div className="eeg-pattern-zero-message">
                  {resultOption.label}：目前沒有符合條件的候選（0 筆）。
                </div>
              ) : (
                <>
                  {selectedCandidate ? (
                    <div
                      className="eeg-pattern-candidate-summary"
                      data-testid="eeg-pattern-candidate-summary"
                    >
                      <div>
                        時間：{formatSeconds(selectedCandidate.onsetSec)} 秒（峰值{' '}
                        {formatSeconds(selectedCandidate.peakTimeSec)} 秒）
                      </div>
                      <div>
                        通道：
                        {selectedCandidate.channels.length > 0
                          ? selectedCandidate.channels.join('、')
                          : '—'}
                        （峰值通道 {selectedCandidate.peakChannel || '—'}）
                      </div>
                      <div>持續時間：{formatSeconds(selectedCandidate.durationSec)} 秒</div>
                      <div>
                        候選分數：{formatScore(selectedCandidate.score)}（非機率，僅供同一 pattern
                        排序）
                      </div>
                      {selectedCandidate.qualityWarnings.length > 0 ? (
                        <div className="eeg-pattern-quality-warning">
                          品質警告：{selectedCandidate.qualityWarnings.join('；')}
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <div className="eeg-pattern-candidate-summary muted small">
                      請從候選清單選取一筆候選。
                    </div>
                  )}

                  {listOpen ? (
                    <ol className="eeg-pattern-candidate-list" aria-label="候選清單">
                      {resultCandidates.map((candidate, index) => {
                        const isSelected =
                          selectedPattern?.kind === resultKind &&
                          selectedPattern.candidateId === candidate.id
                        return (
                          <li key={candidate.id}>
                            <button
                              type="button"
                              className={`eeg-pattern-candidate-row${isSelected ? ' is-selected' : ''}`}
                              data-candidate-id={candidate.id}
                              aria-pressed={isSelected}
                              data-tooltip={`候選事件：${formatSeconds(candidate.onsetSec)} 秒 · 通道 ${candidate.peakChannel || candidate.channels[0] || '—'} · 持續 ${formatSeconds(candidate.durationSec)} 秒 · 分數 ${formatScore(candidate.score)}`}
                              onClick={() => {
                                if (resultKind) selectPattern(resultKind, candidate.id)
                              }}
                            >
                              <span className="eeg-pattern-candidate-index">{index + 1}.</span>
                              <span>{formatSeconds(candidate.onsetSec)} 秒</span>
                              <span>{candidate.peakChannel || candidate.channels[0] || '—'}</span>
                              <span>{formatSeconds(candidate.durationSec)} 秒</span>
                              <span>候選分數 {formatScore(candidate.score)}</span>
                            </button>
                          </li>
                        )
                      })}
                    </ol>
                  ) : null}
                </>
              )}
            </>
          ) : (
            <div className="eeg-pattern-zero-message">
              目前沒有符合條件的候選（0 筆）。
            </div>
          )}
        </div>
      ) : null}

      {artifactDialog
        ? createPortal(
            <div className="modal-backdrop" role="presentation">
              <div
                className="openspec-apply-dialog eeg-pattern-artifact-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="eeg-pattern-artifact-dialog-title"
              >
                <h2 id="eeg-pattern-artifact-dialog-title">
                  {artifactDialog === 'annotations' ? '轉為衍生 Annotation？' : '匯出搜尋結果 JSON？'}
                </h2>
                {artifactDialog === 'annotations' ? (
                  <p>
                    將目前候選寫入獨立的衍生 Annotation JSON 檔；不會修改原始 EDF／BDF／FIF 或原始
                    annotations。
                  </p>
                ) : (
                  <p>
                    將目前搜尋結果（含 fingerprint、演算法與 detector 版本、parameters 與候選
                    features）匯出為獨立 JSON 檔；不會修改原始檔案。
                  </p>
                )}
                <p className="muted small">
                  候選數：{totalCandidates ?? 0} 筆 · 僅供研究／教學參考
                </p>
                {artifactError ? (
                  <div className="error-box" role="alert">
                    {artifactError}
                  </div>
                ) : null}
                <div className="form-actions">
                  <button
                    type="button"
                    className="btn"
                    disabled={artifactBusy}
                    data-tooltip="取消：關閉對話框，不寫入任何衍生檔案"
                    onClick={() => {
                      setArtifactDialog(null)
                      setArtifactError(null)
                    }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={artifactBusy || !patternResult || !activeMeta}
                    data-tooltip="確認：寫入獨立衍生檔（不修改原始 EDF 或原始 annotations）"
                    onClick={() => void confirmPatternArtifact()}
                  >
                    {artifactBusy
                      ? '儲存中…'
                      : artifactDialog === 'annotations'
                        ? '確認轉為 Annotation'
                        : '確認匯出 JSON'}
                  </button>
                </div>
              </div>
            </div>,
            document.body
          )
        : null}
    </div>
  )
}

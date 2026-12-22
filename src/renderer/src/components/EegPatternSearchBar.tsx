import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  EegFileFingerprint,
  EegPatternGroup,
  EegPatternKind,
  EegPatternProfileId,
  EegPatternSearchResult
} from '../../../shared/types'
import {
  EEG_PATTERN_OPTIONS,
  EEG_PATTERN_PROFILES,
  EEG_PATTERN_SENSITIVITY_MAX,
  EEG_PATTERN_SENSITIVITY_MIN,
  EEG_PATTERN_SENSITIVITY_STEP,
  eegPatternFingerprintKey,
  eegPatternResultMatchesSettings,
  type EegPatternOption
} from '../lib/eeg-pattern'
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
        title: '檔案超過搜尋上限（256 MiB），目前版本無法搜尋；長檔分段搜尋將於後續版本提供。',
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
  const setPatternProfile = useEegStore((s) => s.setPatternProfile)
  const setPatternSensitivity = useEegStore((s) => s.setPatternSensitivity)

  useEffect(() => {
    attachPatternEvents()
    return () => detachPatternEvents()
  }, [attachPatternEvents, detachPatternEvents])

  useEffect(() => {
    setLastKind(null)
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
          eegPatternResultMatchesSettings(result, patternProfile, patternSensitivity)
      )
      return matching[matching.length - 1] ?? null
    }
    const matching = entries.filter((result) =>
      eegPatternResultMatchesSettings(result, patternProfile, patternSensitivity)
    )
    return matching[matching.length - 1] ?? null
  }, [activeMeta, completedByKey, patternProfile, patternSensitivity])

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

  const handleRetry = (): void => {
    if (!ready) return
    const kind = lastKind ?? searchForFile?.kinds[0] ?? 'spike_sharp'
    setLastKind(kind)
    void searchPatterns(kind)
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
              title={`${option.description}${option.experimental ? '（實驗性）' : ''}；${countLabel}`}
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
        <label className="field-inline eeg-pattern-setting">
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
        <label className="field-inline eeg-pattern-setting">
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
            title="關閉提示"
            onClick={dismissPatternNotice}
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
          <button type="button" className="btn btn-small" onClick={handleRetry}>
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
                <div className="eeg-pattern-results-nav">
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={resultCandidates.length === 0}
                    onClick={() => moveCandidate(-1)}
                  >
                    上一個
                  </button>
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={resultCandidates.length === 0}
                    onClick={() => moveCandidate(1)}
                  >
                    下一個
                  </button>
                  {resultCandidates.length > 0 ? (
                    <button
                      type="button"
                      className="btn btn-small"
                      aria-expanded={listOpen}
                      onClick={() => setListOpen((open) => !open)}
                    >
                      {listOpen ? '收合候選清單' : '展開候選清單'}
                    </button>
                  ) : null}
                </div>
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
    </div>
  )
}

import { useEffect, useId, useMemo, useState } from 'react'
import type {
  LibraryCategory,
  LibraryFile,
  LibraryRecord,
  LibrarySourceFolder
} from '../../../shared/types'
import { basename, getMia } from '../lib/mia'
import { recordRecent, useAppStore } from '../store/app-store'
import { useDicomStore } from '../store/dicom-store'
import { useEegStore } from '../store/eeg-store'
import { openEegForViewing } from '../store/eeg-workbench-store'
import { useLibraryStore } from '../store/library-store'
import { formatBytes, LibraryFilePreview } from './LibraryFilePreview'
import { EegPatternSearchBar } from './EegPatternSearchBar'

type PickerCategory = LibraryCategory | 'all'

const CATEGORY_LABELS: Record<PickerCategory, string> = {
  all: '全部',
  eeg: 'EEG',
  dicom: 'DICOM',
  table: '表格',
  document: '文件',
  other: '其他'
}

const CATEGORY_ORDER: LibraryCategory[] = ['eeg', 'dicom', 'table', 'document', 'other']

function preferredFile(record: LibraryRecord | null): LibraryFile | null {
  if (!record) return null
  return (
    record.files.find((file) => file.role === 'primary' && file.present) ??
    record.files.find((file) => file.present) ??
    record.files[0] ??
    null
  )
}

function entryKey(source: LibrarySourceFolder, record: LibraryRecord): string {
  return `${source.id}::${record.id}`
}

export function LibraryPickerDialog(): React.JSX.Element | null {
  const titleId = useId()
  const open = useLibraryStore((s) => s.pickerOpen)
  const defaultCategory = useLibraryStore((s) => s.pickerCategory)
  const onClose = useLibraryStore((s) => s.closeLibraryPicker)
  const catalog = useLibraryStore((s) => s.catalog)
  const loading = useLibraryStore((s) => s.loading)
  const loadError = useLibraryStore((s) => s.error)
  const load = useLibraryStore((s) => s.load)

  const [sourceFilter, setSourceFilter] = useState<string>('all')
  const [categoryFilter, setCategoryFilter] = useState<PickerCategory>(defaultCategory)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setSourceFilter('all')
    setCategoryFilter(defaultCategory)
    setSelectedKey(null)
    setSelectedFileId(null)
    setActionError(null)
    setBusy(false)
    const state = useLibraryStore.getState()
    if (!state.catalog && !state.loading) void state.load()
  }, [open, defaultCategory])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, busy, onClose])

  const sources = catalog?.sources ?? []

  const categoryOptions = useMemo<PickerCategory[]>(() => {
    if (!catalog) return ['all']
    const present = new Set<LibraryCategory>()
    for (const source of catalog.sources) {
      for (const record of source.records) present.add(record.category)
    }
    return ['all', ...CATEGORY_ORDER.filter((item) => present.has(item))]
  }, [catalog])

  const activeCategory: PickerCategory = categoryOptions.includes(categoryFilter)
    ? categoryFilter
    : 'all'

  const entries = useMemo(
    () =>
      sources.flatMap((source) => {
        if (sourceFilter !== 'all' && source.id !== sourceFilter) return []
        return source.records
          .filter((record) => activeCategory === 'all' || record.category === activeCategory)
          .map((record) => ({ key: entryKey(source, record), source, record }))
      }),
    [sources, sourceFilter, activeCategory]
  )

  const totalEntries = useMemo(
    () => sources.reduce((sum, source) => sum + source.records.length, 0),
    [sources]
  )

  const selected = entries.find((entry) => entry.key === selectedKey) ?? entries[0] ?? null
  const source = selected?.source ?? null
  const record = selected?.record ?? null
  const files = record?.files ?? []
  const file =
    files.find((item) => item.id === selectedFileId) ?? preferredFile(record)
  const canOpen = Boolean(file?.present && file.localPath) && !busy
  const entrySourceCount = new Set(entries.map((entry) => entry.source.id)).size
  const activeSourceLabel =
    sourceFilter === 'all'
      ? '全部來源'
      : (sources.find((item) => item.id === sourceFilter)?.title ?? sourceFilter)

  if (!open) return null

  const changeSourceFilter = (next: string): void => {
    setSourceFilter(next)
    setActionError(null)
  }

  const changeCategoryFilter = (next: PickerCategory): void => {
    setCategoryFilter(next)
    setActionError(null)
  }

  const openSelected = async (): Promise<void> => {
    if (!canOpen || !source || !record || !file || !file.localPath) return
    const localPath = file.localPath
    setBusy(true)
    setActionError(null)
    try {
      if (file.previewKind === 'eeg') {
        const loaded = useEegStore.getState().files.find((item) => item.path === localPath)
        const ok = await openEegForViewing(
          loaded
            ? { kind: 'file', fileId: loaded.fileId }
            : { kind: 'paths', paths: [localPath] }
        )
        if (!ok) {
          setActionError(useEegStore.getState().openError ?? '無法開啟 EEG 檔案')
          return
        }
        onClose()
        return
      }
      if (file.previewKind === 'dicom') {
        const mia = getMia()
        if (!mia) {
          setActionError('無法使用 DICOM 服務')
          return
        }
        const res = await mia.dicom.importPaths([localPath])
        if (!res.ok) {
          setActionError(res.error.message)
          return
        }
        if (res.data.imported.length === 0) {
          setActionError(res.data.errors[0]?.message ?? '無法匯入 DICOM 檔案')
          return
        }
        useDicomStore.getState().addResult(res.data)
        void recordRecent('dicom', basename(localPath), localPath)
        useAppStore.getState().setActiveModule('dicom')
        onClose()
        return
      }
      useLibraryStore.getState().selectRecord(source.id, record.id)
      useLibraryStore.getState().selectFile(source.id, record.id, file.id)
      useAppStore.getState().setActiveModule('library')
      onClose()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '無法開啟所選資料')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <div
        className="library-picker-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="update-dialog-header">
          <h2 id={titleId}>從資料庫選擇資料</h2>
          <button
            type="button"
            className="update-dialog-close"
            aria-label="關閉資料庫選擇"
            disabled={busy}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <section className="library-picker-filter-shell" aria-label="資料庫篩選">
          <div className="library-picker-filter-row">
            <span className="library-picker-filter-label">資料來源</span>
            <div className="library-picker-chips" role="group" aria-label="資料來源">
              <button
                type="button"
                className={`library-picker-chip${sourceFilter === 'all' ? ' is-active' : ''}`}
                aria-pressed={sourceFilter === 'all'}
                onClick={() => changeSourceFilter('all')}
              >
                全部來源
              </button>
              {sources.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`library-picker-chip${sourceFilter === item.id ? ' is-active' : ''}`}
                  aria-pressed={sourceFilter === item.id}
                  title={`${item.datasetId}@${item.version}`}
                  onClick={() => changeSourceFilter(item.id)}
                >
                  {item.title}
                </button>
              ))}
            </div>
          </div>
          <div className="library-picker-filter-row">
            <span className="library-picker-filter-label">種類</span>
            <div className="library-picker-chips" role="group" aria-label="種類">
              {categoryOptions.map((item) => (
                <button
                  key={item}
                  type="button"
                  className={`library-picker-chip${activeCategory === item ? ' is-active' : ''}`}
                  aria-pressed={activeCategory === item}
                  onClick={() => changeCategoryFilter(item)}
                >
                  {CATEGORY_LABELS[item]}
                </button>
              ))}
            </div>
          </div>
          <div className="library-picker-filter-row library-picker-filter-row-summary">
            <div className="library-picker-filter-summary" role="status" aria-live="polite">
              <strong>{entries.length}</strong>/{totalEntries} 項目 · {entrySourceCount} 個來源 ·{' '}
              {activeSourceLabel} · {CATEGORY_LABELS[activeCategory]}
            </div>
          </div>
        </section>

        <div className="library-picker-body">
          <aside className="library-picker-cases" aria-label="資料項目清單">
            <div className="library-picker-cases-head">
              <h3>項目</h3>
              <span className="muted small">{entries.length} 筆</span>
            </div>
            {loading && !catalog ? (
              <p className="muted small" role="status">
                正在載入資料庫…
              </p>
            ) : null}
            {loadError && !catalog ? (
              <div className="error-box" role="alert">
                <span>載入資料庫失敗：{loadError}</span>
                <button type="button" className="btn btn-small" onClick={() => void load(true)}>
                  重試
                </button>
              </div>
            ) : null}
            {catalog && entries.length === 0 ? (
              <p className="empty-hint">找不到符合篩選條件的項目。</p>
            ) : null}
            {entries.length > 0 ? (
              <ul className="library-picker-case-list">
                {entries.map((entry) => {
                  const active = selected?.key === entry.key
                  return (
                    <li key={entry.key}>
                      <button
                        type="button"
                        className={`library-picker-case-row${active ? ' selected' : ''}`}
                        aria-current={active ? 'true' : undefined}
                        onClick={() => {
                          setSelectedKey(entry.key)
                          setSelectedFileId(null)
                          setActionError(null)
                        }}
                      >
                        <span className="library-picker-case-label">{entry.record.label}</span>
                        <span className="muted small">{entry.source.title}</span>
                        <span className="muted small">
                          {CATEGORY_LABELS[entry.record.category]} · {entry.record.files.length} 檔
                          {entry.record.derived ? ' · 衍生' : ''}
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            ) : null}
          </aside>

          <div
            className="library-picker-preview"
            role="region"
            aria-label="資料預覽"
          >
            {source && record ? (
              <>
                <div className="library-picker-preview-head">
                  <div className="library-breadcrumb">
                    <span>{source.title}</span>
                    <span aria-hidden="true">›</span>
                    <strong>{record.label}</strong>
                    <span className="library-badge">
                      {CATEGORY_LABELS[record.category]}
                    </span>
                    {record.derived ? <span className="library-badge derived">衍生</span> : null}
                    {!file?.present ? (
                      <span className="library-badge warning">檔案缺失</span>
                    ) : null}
                  </div>
                  {file ? (
                    <div className="library-file-meta-row">
                      <div className="library-file-meta-block">
                        <div className="library-file-meta muted small">
                          {file.name} · {file.format} · {formatBytes(file.sizeBytes)} · 角色：
                          {file.role}
                        </div>
                        <p className="muted small mono break-all">
                          {file.localPath ?? file.relativePath}
                        </p>
                      </div>
                      {file.previewKind === 'eeg' && file.present && file.localPath ? (
                        <EegPatternSearchBar expectedPath={file.localPath} />
                      ) : null}
                    </div>
                  ) : (
                    <p className="muted small">此項目沒有可預覽的檔案。</p>
                  )}
                  {record.files.length > 1 ? (
                    <div className="library-file-tabs" role="tablist" aria-label="資料項目檔案">
                      {record.files.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          role="tab"
                          aria-selected={item.id === file?.id}
                          className={`library-file-tab${item.id === file?.id ? ' active' : ''}${item.present ? '' : ' missing'}`}
                          onClick={() => {
                            setSelectedFileId(item.id)
                            setActionError(null)
                          }}
                        >
                          {item.name}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
                {file && file.present && file.localPath ? (
                  <LibraryFilePreview
                    key={`${source.id}:${file.id}`}
                    file={file}
                    sourceId={source.id}
                  />
                ) : (
                  <div className="empty-state library-preview-empty">
                    <h2>無法預覽</h2>
                    <p className="muted">本機檔案不存在。</p>
                  </div>
                )}
              </>
            ) : (
              <div className="empty-state library-preview-empty">
                <h2>尚未選取項目</h2>
                <p className="muted">請從左側清單選擇資料項目。</p>
              </div>
            )}
          </div>
        </div>

        {actionError ? (
          <div className="error-box" role="alert">
            {actionError}
          </div>
        ) : null}

        <div className="library-picker-footer form-actions">
          <span className="muted small">
            {selected
              ? `已選：${selected.record.label}${file ? ` / ${file.name}` : ''}`
              : '尚未選取資料'}
          </span>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canOpen}
            onClick={() => void openSelected()}
          >
            {busy ? '開啟中…' : '開啟所選資料'}
          </button>
        </div>
      </div>
    </div>
  )
}

export interface LibraryPickerButtonProps {
  defaultCategory?: PickerCategory
  className?: string
  label?: string
  'data-tooltip'?: string
}

export function LibraryPickerButton({
  defaultCategory = 'all',
  className = 'btn btn-small',
  label = '從資料庫選擇',
  'data-tooltip': dataTooltip
}: LibraryPickerButtonProps): React.JSX.Element {
  const openLibraryPicker = useLibraryStore((s) => s.openLibraryPicker)
  return (
    <button
      type="button"
      className={className}
      aria-haspopup="dialog"
      data-tooltip={dataTooltip}
      onClick={() => openLibraryPicker(defaultCategory)}
    >
      {label}
    </button>
  )
}

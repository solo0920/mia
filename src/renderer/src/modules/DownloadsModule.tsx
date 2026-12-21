import { useEffect, useMemo, useState } from 'react'
import type { DownloadCatalogDataset, DownloadCatalogEntry } from '../../../shared/types'
import { useAppStore } from '../store/app-store'
import {
  filterCatalogDatasets,
  selectedEntryCount,
  selectedTotalBytes,
  useDownloadsStore
} from '../store/downloads-store'

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function localStatusLabel(dataset: DownloadCatalogDataset): string {
  if (dataset.localStatus === 'complete') return '已在本機'
  if (dataset.localStatus === 'partial') return `部分下載 ${dataset.localFiles}/${dataset.totalFiles}`
  return '未下載'
}

function DatasetCard({
  dataset,
  onOpen
}: {
  dataset: DownloadCatalogDataset
  onOpen: () => void
}): React.JSX.Element {
  return (
    <li>
      <button
        type="button"
        className="downloads-dataset-card"
        aria-label={`開啟資料集 ${dataset.title}`}
        onClick={onOpen}
      >
        <span className="downloads-card-head">
          <strong>{dataset.title}</strong>
          <span className="source-badges">
            <span className={`openspec-badge downloads-status-${dataset.localStatus}`}>
              {localStatusLabel(dataset)}
            </span>
            {!dataset.downloadable ? <span className="openspec-badge warning">受限</span> : null}
          </span>
        </span>
        <span className="muted small">
          {dataset.sourceName} · {dataset.datasetId}@{dataset.version}
        </span>
        <span className="downloads-card-meta muted small">
          {dataset.modality.toUpperCase()} · {dataset.recordCount} records · {dataset.totalFiles} files ·{' '}
          {formatBytes(dataset.totalBytes)} · {dataset.licenseId}
        </span>
        {dataset.description ? (
          <span className="downloads-card-description muted small">{dataset.description}</span>
        ) : null}
      </button>
    </li>
  )
}

function SelectionToolbar({ dataset }: { dataset: DownloadCatalogDataset }): React.JSX.Element {
  const selected = useDownloadsStore((state) => state.selections[dataset.id]) ?? []
  const selectAllEntries = useDownloadsStore((state) => state.selectAllEntries)
  const clearSelection = useDownloadsStore((state) => state.clearSelection)
  const startDownload = useDownloadsStore((state) => state.startDownload)
  const actionError = useDownloadsStore((state) => state.actionError)
  const clearActionError = useDownloadsStore((state) => state.clearActionError)
  const pushToast = useAppStore((state) => state.pushToast)
  const [starting, setStarting] = useState(false)
  const selectedCount = selectedEntryCount(dataset, selected)
  const selectedBytes = selectedTotalBytes(dataset, selected)
  const remainingToDownload = dataset.records
    .flatMap((record) => record.entries)
    .filter((entry) => !(entry.localPresent && entry.localSizeMatches)).length

  const download = async (): Promise<void> => {
    if (starting) return
    clearActionError()
    setStarting(true)
    const job = await startDownload(dataset)
    setStarting(false)
    if (job) pushToast('success', `已建立下載工作 ${job.jobId}`)
  }

  return (
    <div className="downloads-selection-toolbar">
      <div className="downloads-selection-actions">
        <button
          type="button"
          className="btn btn-small"
          disabled={remainingToDownload === 0 || !dataset.downloadable}
          onClick={() => selectAllEntries(dataset.id, dataset, true)}
        >
          選取全部未下載
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={selectedCount === 0}
          onClick={() => clearSelection(dataset.id)}
        >
          清除選取
        </button>
      </div>
      <div className="downloads-selection-summary">
        <span>
          已選 <strong>{selectedCount}</strong> 檔 · <strong>{formatBytes(selectedBytes)}</strong>
        </span>
        <button
          type="button"
          className="btn btn-primary btn-small"
          disabled={selectedCount === 0 || !dataset.downloadable || starting}
          onClick={() => void download()}
          title={!dataset.downloadable ? dataset.disabledReason ?? '此來源不可下載' : undefined}
        >
          {starting ? '建立工作中…' : '下載所選'}
        </button>
      </div>
      {!dataset.downloadable ? (
        <div className="source-disabled-note" role="note">
          無法下載：{dataset.disabledReason ?? '來源政策不允許'}
        </div>
      ) : null}
      {actionError ? (
        <div className="error-box" role="alert">
          <span>{actionError}</span>
          <button type="button" className="btn btn-small" onClick={clearActionError}>
            關閉
          </button>
        </div>
      ) : null}
    </div>
  )
}

function EntryCheckbox({
  dataset,
  entry
}: {
  dataset: DownloadCatalogDataset
  entry: DownloadCatalogEntry
}): React.JSX.Element {
  const selected = useDownloadsStore(
    (state) => state.selections[dataset.id]?.includes(entry.path) ?? false
  )
  const toggleEntry = useDownloadsStore((state) => state.toggleEntry)
  const local = entry.localPresent && entry.localSizeMatches
  if (local) {
    return (
      <span className="downloads-entry-local" title={`已存在本機：${entry.path}`}>
        已在本機
      </span>
    )
  }
  return (
    <input
      type="checkbox"
      aria-label={`選取下載 ${entry.recordLabel} ${entry.runLabel ?? entry.path}`}
      checked={selected}
      onChange={() => toggleEntry(dataset.id, entry.path)}
    />
  )
}

function RunMatrix({ dataset }: { dataset: DownloadCatalogDataset }): React.JSX.Element {
  const selections = useDownloadsStore((state) => state.selections)
  const setRecordSelected = useDownloadsStore((state) => state.setRecordSelected)
  const columns = dataset.runColumns
  return (
    <div className="downloads-matrix-wrap">
      <table className="downloads-matrix">
        <thead>
          <tr>
            <th scope="col">Record</th>
            {columns.map((column) => (
              <th key={column} scope="col">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {dataset.records.map((record) => {
            const selectable = record.entries.filter(
              (entry) => !(entry.localPresent && entry.localSizeMatches)
            )
            const allSelected =
              selectable.length > 0 &&
              selectable.every((entry) => (selections[dataset.id] ?? []).includes(entry.path))
            return (
              <tr key={record.key}>
                <th scope="row">
                  <label className="downloads-record-check">
                    <input
                      type="checkbox"
                      aria-label={`選取 ${record.label} 全部可下載檔案`}
                      checked={allSelected}
                      disabled={selectable.length === 0}
                      onChange={(e) =>
                        setRecordSelected(dataset.id, dataset, record.key, e.target.checked)
                      }
                    />
                    <span>{record.label}</span>
                  </label>
                </th>
                {columns.map((column) => {
                  const entry = record.entries.find((item) => item.runLabel === column)
                  return (
                    <td key={`${record.key}-${column}`}>
                      {entry ? <EntryCheckbox dataset={dataset} entry={entry} /> : <span className="muted">—</span>}
                    </td>
                  )
                })}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function GenericRecordList({ dataset }: { dataset: DownloadCatalogDataset }): React.JSX.Element {
  const selections = useDownloadsStore((state) => state.selections)
  const setRecordSelected = useDownloadsStore((state) => state.setRecordSelected)
  return (
    <div className="downloads-record-blocks">
      {dataset.records.map((record) => {
        const selectable = record.entries.filter(
          (entry) => !(entry.localPresent && entry.localSizeMatches)
        )
        const allSelected =
          selectable.length > 0 &&
          selectable.every((entry) => (selections[dataset.id] ?? []).includes(entry.path))
        return (
          <section key={record.key} className="downloads-record-block" aria-label={`Record ${record.label}`}>
            <header>
              <label className="downloads-record-check">
                <input
                  type="checkbox"
                  aria-label={`選取 ${record.label} 全部可下載檔案`}
                  checked={allSelected}
                  disabled={selectable.length === 0}
                  onChange={(e) =>
                    setRecordSelected(dataset.id, dataset, record.key, e.target.checked)
                  }
                />
                <strong>{record.label}</strong>
              </label>
              <span className="muted small">
                {record.downloadedCount}/{record.entries.length} 已在本機 · {formatBytes(record.totalBytes)}
              </span>
            </header>
            <ul className="downloads-entry-list">
              {record.entries.map((entry) => (
                <li key={entry.path}>
                  <div className="downloads-entry-main">
                    <EntryCheckbox dataset={dataset} entry={entry} />
                    <span className="mono small">{entry.path}</span>
                  </div>
                  <span className="muted small">
                    {entry.format} · {formatBytes(entry.sizeBytes)}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )
      })}
    </div>
  )
}

function DatasetDetail({ dataset }: { dataset: DownloadCatalogDataset }): React.JSX.Element {
  const selectDataset = useDownloadsStore((state) => state.selectDataset)
  const useMatrix =
    dataset.runColumns.length > 0 &&
    dataset.records.every((record) => record.entries.every((entry) => entry.runLabel !== null))
  return (
    <div className="downloads-detail">
      <div className="library-main-header">
        <div className="downloads-detail-head">
          <button
            type="button"
            className="btn btn-small"
            onClick={() => selectDataset(null)}
          >
            ← 所有資料集
          </button>
          <div className="downloads-detail-title">
            <h2>{dataset.title}</h2>
            <p className="muted small">
              {dataset.sourceName} · {dataset.datasetId}@{dataset.version} · {dataset.licenseId}
            </p>
          </div>
          <span className="source-badges">
            <span className={`openspec-badge downloads-status-${dataset.localStatus}`}>
              {localStatusLabel(dataset)}
            </span>
            {!dataset.downloadable ? <span className="openspec-badge warning">受限</span> : null}
          </span>
        </div>
        <p className="muted small">{dataset.description}</p>
        {dataset.disabledReason ? (
          <div className="source-disabled-note" role="note">
            {dataset.disabledReason}
          </div>
        ) : null}
      </div>
      <SelectionToolbar dataset={dataset} />
      <div className="downloads-selector">
        {useMatrix ? <RunMatrix dataset={dataset} /> : <GenericRecordList dataset={dataset} />}
      </div>
    </div>
  )
}

export function DownloadsModule(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const catalog = useDownloadsStore((s) => s.catalog)
  const loading = useDownloadsStore((s) => s.loading)
  const error = useDownloadsStore((s) => s.error)
  const query = useDownloadsStore((s) => s.query)
  const filters = useDownloadsStore((s) => s.filters)
  const selectedDatasetId = useDownloadsStore((s) => s.selectedDatasetId)
  const load = useDownloadsStore((s) => s.load)
  const selectDataset = useDownloadsStore((s) => s.selectDataset)

  useEffect(() => {
    if (activeModule !== 'downloads') return
    if (!catalog && !loading) void load()
  }, [activeModule, catalog, loading, load])

  const datasets = useMemo(
    () => filterCatalogDatasets(catalog, query, filters),
    [catalog, query, filters]
  )
  const selected = catalog?.datasets.find((item) => item.id === selectedDatasetId) ?? null

  if (selected) {
    return (
      <div className="module-fill downloads-module" aria-label="資料下載模組">
        <DatasetDetail dataset={selected} />
      </div>
    )
  }

  return (
    <div className="module-fill downloads-module" aria-label="資料下載模組">
      <div className="library-main-header">
        <div className="downloads-detail-head">
          <div className="downloads-detail-title">
            <h2>資料下載</h2>
            <p className="muted small">
              探索已登錄的外部公開資料來源，評估授權與資料結構，選取子集後加入全域下載佇列。
            </p>
          </div>
          <button
            type="button"
            className="btn btn-small"
            disabled={loading}
            onClick={() => void load(true)}
          >
            {loading ? '載入中…' : '重新整理'}
          </button>
        </div>
        {catalog && catalog.warnings.length > 0 ? (
          <div className="source-warning-list" role="status">
            {catalog.warnings.map((warning) => (
              <div key={warning}>{warning}</div>
            ))}
          </div>
        ) : null}
      </div>
      <div className="downloads-catalog">
        {loading && !catalog ? <p className="muted">正在載入可下載資料集…</p> : null}
        {error ? (
          <div className="error-box" role="alert">
            {error}
          </div>
        ) : null}
        {catalog && datasets.length === 0 ? (
          <div className="empty-state downloads-empty">
            <h3>找不到符合條件的資料集</h3>
            <p className="muted">請調整搜尋關鍵字或左側篩選條件。</p>
          </div>
        ) : null}
        {datasets.length > 0 ? (
          <ul className="downloads-dataset-list" aria-label="可下載資料集清單">
            {datasets.map((dataset) => (
              <DatasetCard
                key={dataset.id}
                dataset={dataset}
                onOpen={() => selectDataset(dataset.id)}
              />
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  )
}

import { useEffect, useMemo } from 'react'
import { DownloadsJobsPane } from '../components/DownloadsJobsPane'
import { useAppStore } from '../store/app-store'
import {
  DEFAULT_DOWNLOAD_FILTERS,
  filterCatalogDatasets,
  useDownloadsStore,
  type DownloadStatusFilter
} from '../store/downloads-store'

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b))
}

export function DownloadsAside(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const catalog = useDownloadsStore((s) => s.catalog)
  const loading = useDownloadsStore((s) => s.loading)
  const error = useDownloadsStore((s) => s.error)
  const query = useDownloadsStore((s) => s.query)
  const filters = useDownloadsStore((s) => s.filters)
  const load = useDownloadsStore((s) => s.load)
  const setQuery = useDownloadsStore((s) => s.setQuery)
  const setFilter = useDownloadsStore((s) => s.setFilter)
  const resetFilters = useDownloadsStore((s) => s.resetFilters)

  useEffect(() => {
    if (activeModule !== 'downloads') return
    if (!catalog && !loading) void load()
  }, [activeModule, catalog, loading, load])

  const datasets = catalog?.datasets ?? []
  const modalities = useMemo(() => uniqueSorted(datasets.map((item) => item.modality)), [datasets])
  const providers = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of datasets) map.set(item.providerId, item.sourceName)
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [datasets])
  const licenses = useMemo(() => uniqueSorted(datasets.map((item) => item.licenseId)), [datasets])
  const filtered = useMemo(
    () => filterCatalogDatasets(catalog, query, filters),
    [catalog, query, filters]
  )
  const statusOptions: Array<{ value: DownloadStatusFilter; label: string }> = [
    { value: 'all', label: '全部狀態' },
    { value: 'not_downloaded', label: '未下載' },
    { value: 'partial', label: '部分下載' },
    { value: 'complete', label: '已下載' },
    { value: 'restricted', label: '受限／不可下載' }
  ]

  return (
    <div className="aside-inner downloads-aside">
      <div className="downloads-aside-scroll">
        <div className="library-aside-heading">
          <h2 className="aside-title">資料下載</h2>
          <button
            type="button"
            className="btn btn-small"
            disabled={loading}
            onClick={() => void load(true)}
          >
            {loading ? '載入中…' : '重新整理'}
          </button>
        </div>

        <label className="library-search">
          <span className="muted small">搜尋資料集</span>
          <input
            type="search"
            aria-label="搜尋可下載資料集"
            placeholder="搜尋名稱、Provider、關鍵字…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>

        <section className="downloads-filter-group" aria-label="類型篩選">
          <h3 className="downloads-filter-title">類型</h3>
          <div className="library-type-tabs">
            <button
              type="button"
              className={`library-type-tab${filters.modality === 'all' ? ' active' : ''}`}
              onClick={() => setFilter('modality', 'all')}
            >
              全部
            </button>
            {modalities.map((modality) => (
              <button
                key={modality}
                type="button"
                className={`library-type-tab${filters.modality === modality ? ' active' : ''}`}
                onClick={() => setFilter('modality', modality)}
              >
                {modality.toUpperCase()}
              </button>
            ))}
          </div>
        </section>

        <label className="field downloads-filter-field">
          <span>Provider</span>
          <select
            aria-label="Provider 篩選"
            value={filters.provider}
            onChange={(e) => setFilter('provider', e.target.value)}
          >
            <option value="all">全部 Provider</option>
            {providers.map(([id, name]) => (
              <option key={id} value={id}>
                {name}（{id}）
              </option>
            ))}
          </select>
        </label>

        <label className="field downloads-filter-field">
          <span>授權</span>
          <select
            aria-label="授權篩選"
            value={filters.license}
            onChange={(e) => setFilter('license', e.target.value)}
          >
            <option value="all">全部授權</option>
            {licenses.map((license) => (
              <option key={license} value={license}>
                {license}
              </option>
            ))}
          </select>
        </label>

        <label className="field downloads-filter-field">
          <span>下載狀態</span>
          <select
            aria-label="下載狀態篩選"
            value={filters.status}
            onChange={(e) => setFilter('status', e.target.value as DownloadStatusFilter)}
          >
            {statusOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>

        <div className="downloads-filter-actions">
          <span className="muted small">符合 {filtered.length} 個資料集</span>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => {
              resetFilters()
              setFilter('modality', DEFAULT_DOWNLOAD_FILTERS.modality)
            }}
          >
            清除篩選
          </button>
        </div>

        {error ? (
          <div className="error-box" role="alert">
            {error}
          </div>
        ) : null}
      </div>
      <DownloadsJobsPane />
    </div>
  )
}

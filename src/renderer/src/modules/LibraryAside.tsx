import { useEffect, useMemo } from 'react'
import { filterLibrarySources, LIBRARY_TABS, tabCounts, useLibraryStore } from '../store/library-store'
import { useErrorTooltip } from '../components/ErrorTooltip'
import { useAppStore } from '../store/app-store'
import { explainOpenSpecError } from '../lib/error-explanations'

export function LibraryAside(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const catalog = useLibraryStore((s) => s.catalog)
  const loading = useLibraryStore((s) => s.loading)
  const error = useLibraryStore((s) => s.error)
  const activeTab = useLibraryStore((s) => s.activeTab)
  const query = useLibraryStore((s) => s.query)
  const expandedSources = useLibraryStore((s) => s.expandedSources)
  const selectedSourceId = useLibraryStore((s) => s.selectedSourceId)
  const selectedRecordId = useLibraryStore((s) => s.selectedRecordId)
  const load = useLibraryStore((s) => s.load)
  const setActiveTab = useLibraryStore((s) => s.setActiveTab)
  const setQuery = useLibraryStore((s) => s.setQuery)
  const toggleSource = useLibraryStore((s) => s.toggleSource)
  const selectRecord = useLibraryStore((s) => s.selectRecord)
  const errorTip = useErrorTooltip(error ? explainOpenSpecError('load', error) : null)

  useEffect(() => {
    if (activeModule !== 'library') return
    if (!catalog && !loading) void load()
  }, [activeModule, catalog, loading, load])

  const sources = catalog?.sources ?? []
  const filtered = useMemo(
    () => filterLibrarySources(sources, activeTab, query),
    [sources, activeTab, query]
  )
  const counts = useMemo(() => tabCounts(sources), [sources])
  const searching = query.trim() !== ''

  return (
    <div className="aside-inner library-aside">
      <div className="library-aside-heading">
        <h2 className="aside-title">資料庫</h2>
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
        <span className="muted small">搜尋</span>
        <input
          type="search"
          aria-label="搜尋本機資料"
          placeholder="搜尋病患、受試者、檔名、來源…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>

      <div className="library-type-tabs" role="tablist" aria-label="資料類型">
        {LIBRARY_TABS.map((tab) => {
          const active = activeTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`library-type-tab${active ? ' active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
              <span className="library-tab-count">{counts[tab.id]}</span>
            </button>
          )
        })}
      </div>

      {error ? (
        <>
          <div className="error-box" role="alert" tabIndex={0} {...errorTip.triggerProps}>
            <span>載入資料庫失敗：{error}</span>
            <button type="button" className="btn btn-small" onClick={() => void load(true)}>
              重試
            </button>
          </div>
          {errorTip.tooltip}
        </>
      ) : null}

      {catalog && catalog.warnings.length > 0 ? (
        <div className="library-warning" role="status">
          {catalog.warnings.map((warning) => (
            <div key={warning}>{warning}</div>
          ))}
        </div>
      ) : null}

      {loading && !catalog ? (
        <p className="muted small">正在掃描本機資料與 legacy v1 lockfiles…</p>
      ) : null}

      {catalog && filtered.length === 0 ? (
        <p className="empty-hint">
          {sources.length === 0
            ? '目前本機沒有已登錄的資料。'
            : '找不到符合篩選或搜尋條件的資料。'}
        </p>
      ) : null}

      {filtered.length > 0 ? (
        <ul className="library-source-list" aria-label="本機資料來源">
          {filtered.map(({ source, records }) => {
            const expanded = searching || Boolean(expandedSources[source.id])
            return (
              <li key={source.id} className="library-source-node">
                <button
                  type="button"
                  className={`library-source-head${selectedSourceId === source.id && !selectedRecordId ? ' selected' : ''}`}
                  aria-expanded={expanded}
                  onClick={() => toggleSource(source.id)}
                >
                  <span className="library-chevron" aria-hidden="true">
                    {expanded ? '▾' : '▸'}
                  </span>
                  <span className="library-source-copy">
                    <span className="library-source-title">
                      {source.title}
                      {source.derived ? <span className="library-badge derived">衍生</span> : null}
                    </span>
                    <span className="muted small">
                      {source.provider} · {source.datasetId}@{source.version}
                    </span>
                    <span className="muted small">
                      {records.length} 筆 · {source.materialization.health === 'unverified' ? '健康未驗證' : source.materialization.health === 'ok' ? '健康通過' : '檔案異常'}
                      {source.quality
                        ? source.quality.status === 'ok'
                          ? ' · 品質通過'
                          : source.quality.status === 'warnings'
                            ? ' · 品質有警告'
                            : ' · 品質失敗'
                        : ''}
                    </span>
                  </span>
                </button>
                {expanded ? (
                  <ul className="library-record-list" aria-label={`${source.title} 資料項目`}>
                    {records.map((record) => {
                      const active =
                        selectedSourceId === source.id && selectedRecordId === record.id
                      return (
                        <li key={record.id}>
                          <button
                            type="button"
                            className={`library-record-row${active ? ' selected' : ''}`}
                            aria-current={active ? 'true' : undefined}
                            onClick={() => selectRecord(source.id, record.id)}
                          >
                            <span className="library-record-label">{record.label}</span>
                            <span className="muted small">
                              {record.files.length} 檔 · {record.category.toUpperCase()}
                              {record.secondaryLabel ? ` · ${record.secondaryLabel}` : ''}
                            </span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}

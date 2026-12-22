import { useEffect } from 'react'
import { EegPatternSearchBar } from '../components/EegPatternSearchBar'
import { formatBytes, LibraryFilePreview } from '../components/LibraryFilePreview'
import { useLibraryStore } from '../store/library-store'
import { useAppStore } from '../store/app-store'

export function LibraryModule(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const catalog = useLibraryStore((s) => s.catalog)
  const loading = useLibraryStore((s) => s.loading)
  const error = useLibraryStore((s) => s.error)
  const load = useLibraryStore((s) => s.load)
  const sourceId = useLibraryStore((s) => s.selectedSourceId)
  const recordId = useLibraryStore((s) => s.selectedRecordId)
  const fileId = useLibraryStore((s) => s.selectedFileId)
  const selectFile = useLibraryStore((s) => s.selectFile)

  useEffect(() => {
    if (activeModule !== 'library') return
    if (!catalog && !loading) void load()
  }, [activeModule, catalog, loading, load])

  const source = catalog?.sources.find((item) => item.id === sourceId) ?? null
  const record = source?.records.find((item) => item.id === recordId) ?? null
  const file = record?.files.find((item) => item.id === fileId) ?? null

  if (loading && !catalog) {
    return (
      <div className="module-fill library-module" aria-label="資料庫模組">
        <div className="empty-state library-empty">
          <h2>正在載入資料庫…</h2>
        </div>
      </div>
    )
  }

  if (error && !catalog) {
    return (
      <div className="module-fill library-module" aria-label="資料庫模組">
        <div className="empty-state library-empty">
          <h2>無法載入本機資料庫</h2>
          <p className="muted">{error}</p>
          <button type="button" className="btn btn-primary" onClick={() => void load(true)}>
            重試
          </button>
        </div>
      </div>
    )
  }

  if (!source || !record || !file) {
    return (
      <div className="module-fill library-module" aria-label="資料庫模組">
        <div className="empty-state library-empty">
          <h2>尚未選取資料</h2>
          <p className="muted">
            從左側選擇來源 folder 與資料項目，即可預覽 EEG 波形、DICOM 影像、JSON、表格與文件。
          </p>
          {catalog ? (
            <p className="muted small">
              本機 Registry：{catalog.sources.length} 個來源 · {catalog.registryPath}
            </p>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div className="module-fill library-module" aria-label="資料庫模組">
      <div className="library-main-header">
        <div className="library-breadcrumb">
          <span>{source.title}</span>
          <span aria-hidden="true">›</span>
          <strong>{record.label}</strong>
          <span className="library-badge">{record.category.toUpperCase()}</span>
          {record.derived ? <span className="library-badge derived">衍生</span> : null}
          {!file.present ? <span className="library-badge warning">檔案缺失</span> : null}
        </div>
        <div className="library-file-meta-row">
          <div className="library-file-meta muted small">
            {file.name} · {file.format} · {formatBytes(file.sizeBytes)} · 角色：{file.role}
          </div>
          {file.previewKind === 'eeg' && file.present && file.localPath ? (
            <EegPatternSearchBar expectedPath={file.localPath} />
          ) : null}
        </div>
        {record.files.length > 1 ? (
          <div className="library-file-tabs" role="tablist" aria-label="資料項目檔案">
            {record.files.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={item.id === file.id}
                className={`library-file-tab${item.id === file.id ? ' active' : ''}${item.present ? '' : ' missing'}`}
                onClick={() => selectFile(source.id, record.id, item.id)}
              >
                {item.name}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <LibraryFilePreview file={file} sourceId={source.id} />
    </div>
  )
}

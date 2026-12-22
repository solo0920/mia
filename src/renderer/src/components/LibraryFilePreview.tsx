import { useEffect, useState } from 'react'
import type { DicomInstanceMeta, LibraryFile, LibraryTextPreview } from '../../../shared/types'
import { getMia } from '../lib/mia'
import { useEegStore } from '../store/eeg-store'
import { DicomViewer } from './DicomViewer'
import { MarkdownView } from './MarkdownView'
import { EegViewer } from '../modules/EegViewer'

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function parseDelimited(content: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < content.length; i += 1) {
    const char = content[i]
    if (quoted) {
      if (char === '"') {
        if (content[i + 1] === '"') {
          cell += '"'
          i += 1
        } else quoted = false
      } else cell += char
      continue
    }
    if (char === '"') {
      quoted = true
    } else if (char === delimiter) {
      row.push(cell)
      cell = ''
    } else if (char === '\n') {
      row.push(cell)
      cell = ''
      rows.push(row)
      row = []
    } else if (char !== '\r') {
      cell += char
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

function TablePreview({ file, content }: { file: LibraryFile; content: string }): React.JSX.Element {
  const delimiter = file.name.toLowerCase().endsWith('.tsv') ? '\t' : ','
  const rows = parseDelimited(content, delimiter)
  const header = rows[0] ?? []
  const body = rows.slice(1, 201)
  const columns = header.slice(0, 30)
  return (
    <div className="library-table-wrap">
      <table className="library-table">
        <thead>
          <tr>
            {columns.map((cell, index) => (
              <th key={`${index}-${cell}`}>{cell || `欄 ${index + 1}`}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {columns.map((_, colIndex) => (
                <td key={colIndex}>{row[colIndex] ?? ''}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > 201 ? (
        <p className="muted small">僅顯示前 200 列（共 {rows.length - 1} 列）。</p>
      ) : null}
    </div>
  )
}

function JsonPreview({ content }: { content: string }): React.JSX.Element {
  let pretty = content
  try {
    pretty = JSON.stringify(JSON.parse(content), null, 2)
  } catch {
    pretty = content
  }
  return <pre className="library-code-preview">{pretty}</pre>
}

export interface LibraryFilePreviewProps {
  file: LibraryFile
  sourceId: string
}

export function LibraryFilePreview({
  file,
  sourceId
}: LibraryFilePreviewProps): React.JSX.Element {
  const activeEeg = useEegStore((s) =>
    s.files.find((item) => item.fileId === s.activeFileId) ?? null
  )
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [textPreview, setTextPreview] = useState<LibraryTextPreview | null>(null)
  const [dicomMeta, setDicomMeta] = useState<DicomInstanceMeta | null>(null)

  useEffect(() => {
    setPreviewError(null)
    setTextPreview(null)
    setDicomMeta(null)
    setPreviewLoading(false)
    if (!file.present || !file.localPath) {
      setPreviewError('本機檔案不存在，無法預覽。')
      return
    }
    if (file.previewKind === 'eeg') {
      setPreviewLoading(true)
      let active = true
      void useEegStore
        .getState()
        .loadPath(file.localPath)
        .then((ok) => {
          if (!active) return
          setPreviewLoading(false)
          if (!ok) setPreviewError(useEegStore.getState().openError ?? '無法載入 EEG 檔案')
        })
        .catch((err: unknown) => {
          if (!active) return
          setPreviewLoading(false)
          setPreviewError(err instanceof Error ? err.message : '無法載入 EEG 檔案')
        })
      return () => {
        active = false
      }
    }
    if (file.previewKind === 'dicom') {
      const mia = getMia()
      if (!mia) {
        setPreviewError('無法使用 DICOM 服務')
        return
      }
      setPreviewLoading(true)
      let active = true
      void mia.dicom
        .importPaths([file.localPath])
        .then((res) => {
          if (!active) return
          setPreviewLoading(false)
          if (!res.ok) {
            setPreviewError(res.error.message)
            return
          }
          const meta = res.data.imported[0] ?? null
          if (!meta) {
            setPreviewError(res.data.errors[0]?.message ?? '無法解析 DICOM 檔案')
            return
          }
          setDicomMeta(meta)
        })
        .catch((err: unknown) => {
          if (!active) return
          setPreviewLoading(false)
          setPreviewError(err instanceof Error ? err.message : '無法載入 DICOM 檔案')
        })
      return () => {
        active = false
      }
    }
    if (
      file.previewKind === 'json' ||
      file.previewKind === 'table' ||
      file.previewKind === 'markdown' ||
      file.previewKind === 'text'
    ) {
      const mia = getMia()
      if (!mia) {
        setPreviewError('無法讀取檔案預覽')
        return
      }
      setPreviewLoading(true)
      let active = true
      void mia.library
        .readText({ sourceId, relativePath: file.relativePath })
        .then((res) => {
          if (!active) return
          setPreviewLoading(false)
          if (!res.ok) {
            setPreviewError(res.error.message)
            return
          }
          setTextPreview(res.data)
        })
        .catch((err: unknown) => {
          if (!active) return
          setPreviewLoading(false)
          setPreviewError(err instanceof Error ? err.message : '無法讀取檔案預覽')
        })
      return () => {
        active = false
      }
    }
  }, [file.id, file.localPath, file.present, file.previewKind, file.relativePath, sourceId])

  const activeEegMatches = Boolean(activeEeg && file.localPath && activeEeg.path === file.localPath)

  return (
    <div className="library-preview">
      {previewLoading ? <p className="muted">正在載入預覽…</p> : null}
      {previewError ? (
        <div className="error-box" role="alert">
          {previewError}
        </div>
      ) : null}
      {!previewError && !previewLoading ? (
        file.previewKind === 'eeg' ? (
          activeEegMatches && activeEeg ? (
            <EegViewer meta={activeEeg} showPatternSearch={false} />
          ) : (
            <div className="empty-state library-preview-empty">
              <h2>EEG 預覽等待載入</h2>
              <p className="muted">正在等待本機 EEG 引擎載入 {file.name}。</p>
            </div>
          )
        ) : file.previewKind === 'dicom' ? (
          dicomMeta ? (
            <DicomViewer meta={dicomMeta} />
          ) : (
            <div className="empty-state library-preview-empty">
              <h2>DICOM 預覽等待載入</h2>
            </div>
          )
        ) : textPreview ? (
          file.previewKind === 'json' ? (
            <JsonPreview content={textPreview.content} />
          ) : file.previewKind === 'table' ? (
            <TablePreview file={file} content={textPreview.content} />
          ) : file.previewKind === 'markdown' ? (
            <div className="library-doc-preview">
              <MarkdownView content={textPreview.content} />
            </div>
          ) : (
            <pre className="library-code-preview">{textPreview.content}</pre>
          )
        ) : file.previewKind === 'unsupported' ? (
          <div className="empty-state library-preview-empty">
            <h2>此檔案沒有內建預覽</h2>
            <p className="muted">
              {file.role === 'companion' || file.role === 'sidecar'
                ? '此檔案為配套檔或附屬資訊，已與同一筆錄製群組保存；請選擇主檔檢視。'
                : `格式 ${file.format} 目前不支援預覽。`}
            </p>
          </div>
        ) : null
      ) : null}
    </div>
  )
}

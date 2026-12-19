import { useMemo, useState } from 'react'
import type { DicomInstanceMeta, DicomTag } from '../../../shared/types'
import { displayUnknown } from '../lib/mia'

export interface MetadataPanelProps {
  meta: DicomInstanceMeta | null
}

interface TagRow {
  tag: DicomTag
  index: number
  hasChildren: boolean
  subtreeEnd: number
}

function buildRows(tags: DicomTag[]): TagRow[] {
  return tags.map((tag, index) => {
    let subtreeEnd = index
    let j = index + 1
    while (j < tags.length && (tags[j]?.level ?? 0) > tag.level) {
      subtreeEnd = j
      j++
    }
    return {
      tag,
      index,
      hasChildren: subtreeEnd > index,
      subtreeEnd
    }
  })
}

function isHidden(index: number, collapsed: Set<number>, rows: TagRow[]): boolean {
  for (const collapsedIndex of collapsed) {
    const row = rows[collapsedIndex]
    if (row && collapsedIndex < index && row.subtreeEnd >= index) return true
  }
  return false
}

/** Side-pane DICOM metadata summary plus expandable hierarchical tag table. */
export function MetadataPanel({ meta }: MetadataPanelProps): React.JSX.Element {
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set())
  const rows = useMemo(() => (meta ? buildRows(meta.tags) : []), [meta])

  if (!meta) {
    return (
      <div className="side-empty">
        <p>尚未選取影像。</p>
        <p className="muted">選取影像後，這裡會顯示病人、檢查資訊與完整 DICOM 標籤。</p>
      </div>
    )
  }

  const toggle = (index: number): void => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  return (
    <div className="metadata-panel">
      <section aria-label="影像摘要">
        <h3>影像摘要</h3>
        <dl className="summary-list">
          <dt>病人姓名</dt>
          <dd>{displayUnknown(meta.patientName)}</dd>
          <dt>病人 ID</dt>
          <dd>{displayUnknown(meta.patientId)}</dd>
          <dt>模態</dt>
          <dd>{displayUnknown(meta.modality)}</dd>
          <dt>檢查日期</dt>
          <dd>{displayUnknown(meta.studyDate)}</dd>
          <dt>檢查描述</dt>
          <dd>{displayUnknown(meta.studyDescription)}</dd>
          <dt>序列描述</dt>
          <dd>{displayUnknown(meta.seriesDescription)}</dd>
          <dt>Instance</dt>
          <dd>{meta.instanceNumber === null ? '未知' : meta.instanceNumber}</dd>
          <dt>尺寸</dt>
          <dd>
            {meta.columns}×{meta.rows}
          </dd>
          <dt>影格數</dt>
          <dd>{meta.numberOfFrames}</dd>
          <dt>傳輸語法</dt>
          <dd className="mono small">{displayUnknown(meta.transferSyntaxUid)}</dd>
        </dl>
      </section>

      <section aria-label="DICOM 標籤">
        <h3>DICOM 標籤（{meta.tags.length}）</h3>
        {meta.tags.length === 0 ? (
          <p className="muted">此影像沒有可顯示的標籤。</p>
        ) : (
          <table className="tag-table">
            <thead>
              <tr>
                <th scope="col">標籤</th>
                <th scope="col">VR</th>
                <th scope="col">名稱</th>
                <th scope="col">值</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ tag, index, hasChildren }) => {
                if (isHidden(index, collapsed, rows)) return null
                const isCollapsed = collapsed.has(index)
                return (
                  <tr key={`${tag.tag}-${index}`} className={`tag-level-${Math.min(tag.level, 4)}`}>
                    <td className="tag-cell">
                      <span style={{ paddingLeft: `${tag.level * 14}px` }} className="tag-indent">
                        {hasChildren ? (
                          <button
                            type="button"
                            className="tree-toggle"
                            aria-expanded={!isCollapsed}
                            aria-label={`${isCollapsed ? '展開' : '收合'} ${tag.name || tag.tag}`}
                            onClick={() => toggle(index)}
                          >
                            {isCollapsed ? '▸' : '▾'}
                          </button>
                        ) : (
                          <span className="tree-toggle-spacer" aria-hidden="true" />
                        )}
                        <span className="mono">{tag.tag}</span>
                      </span>
                    </td>
                    <td>{tag.vr}</td>
                    <td>{tag.name || '未知標籤'}</td>
                    <td className="tag-value">{tag.value === '' ? '（空）' : tag.value}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </section>
    </div>
  )
}

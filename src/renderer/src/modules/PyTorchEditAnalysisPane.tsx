import { useMemo } from 'react'
import { analyzePyTorchSource } from '../../../shared/pytorch-analysis'
import { usePyTorchStore } from '../store/pytorch-store'

const MAX_VISIBLE_BLOCKS = 80

export function PyTorchEditAnalysisPane(): React.JSX.Element {
  const draft = usePyTorchStore((s) => s.draft)
  const selectedBlockId = usePyTorchStore((s) => s.editSelectedBlockId)
  const selectEditBlock = usePyTorchStore((s) => s.selectEditBlock)
  const analysis = useMemo(() => analyzePyTorchSource(draft), [draft])
  const blockMap = useMemo(() => new Map(analysis.blocks.map((block) => [block.id, block])), [analysis])
  const selectedBlock = selectedBlockId ? blockMap.get(selectedBlockId) ?? null : null

  return (
    <div className="side-pane-body pytorch-side-pane pytorch-edit-analysis-pane">
      <section className="side-section pytorch-edit-analysis" aria-label="即時程式碼解析">
        <div className="pytorch-edit-analysis-head">
          <h3>即時程式碼解析</h3>
          <span className="muted small">
            {analysis.blocks.length} 個區塊 · {analysis.apiUsage.length} 種 API
          </span>
        </div>
        {analysis.warnings.length > 0 ? (
          <div className="pytorch-analysis-warnings compact" role="status" aria-label="即時解析提醒">
            <ul>
              {analysis.warnings.map((warning, index) => (
                <li key={`${warning}-${index}`} className="small">
                  {warning}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="muted small">未偵測到結構或語法提醒。</p>
        )}
        <p className="muted small">
          點選區塊可讓編輯器游標跳到對應行；修改後即時更新，儲存後 tooltip 解析快取會依原始碼 SHA-256 更新。
        </p>
        <ul className="pytorch-block-list" aria-label="解析出的程式碼區塊">
          {analysis.blocks.slice(0, MAX_VISIBLE_BLOCKS).map((block) => {
            const active = selectedBlockId === block.id
            return (
              <li key={block.id}>
                <button
                  type="button"
                  className={`pytorch-block-item${active ? ' selected' : ''}`}
                  aria-pressed={active}
                  onClick={() => selectEditBlock(block.id, block.lineStart)}
                >
                  <span className="pytorch-block-item-head">
                    <span className="pytorch-block-kind">{block.kind}</span>
                    <span className="pytorch-block-title">{block.title}</span>
                    <span className="muted small">
                      L{block.lineStart}–L{block.lineEnd}
                    </span>
                  </span>
                  <span className="muted small pytorch-block-summary">{block.summary}</span>
                </button>
              </li>
            )
          })}
        </ul>
        {analysis.blocks.length > MAX_VISIBLE_BLOCKS ? (
          <p className="muted small">僅顯示前 {MAX_VISIBLE_BLOCKS} 個區塊。</p>
        ) : null}
        {selectedBlock ? (
          <section className="pytorch-selected-block-detail" aria-label="所選區塊說明">
            <h5>{selectedBlock.title}</h5>
            <p className="small">{selectedBlock.summary}</p>
            <p className="muted small">{selectedBlock.design}</p>
          </section>
        ) : null}
      </section>
    </div>
  )
}

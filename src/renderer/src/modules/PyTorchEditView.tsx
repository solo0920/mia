import { useEffect, useMemo, useRef, useState } from 'react'
import { fontStyleToCss, highlightSource } from '../../../shared/code-theme'
import { formatDateTime } from '../lib/mia'
import {
  PYTORCH_SNIPPET_CATEGORY_LABELS,
  PYTORCH_SNIPPETS,
  filterPyTorchSnippets,
  insertPyTorchSnippet,
  type PyTorchSnippet,
  type PyTorchSnippetCategory
} from '../lib/pytorch-snippets'
import { activePyTorchTheme, usePyTorchStore } from '../store/pytorch-store'

const EDITOR_LINE_HEIGHT = 20

export function PyTorchEditView(): React.JSX.Element {
  const source = usePyTorchStore((s) => s.source)
  const draft = usePyTorchStore((s) => s.draft)
  const saving = usePyTorchStore((s) => s.saving)
  const saveError = usePyTorchStore((s) => s.saveError)
  const savedAt = usePyTorchStore((s) => s.savedAt)
  const editJumpLine = usePyTorchStore((s) => s.editJumpLine)
  const themeId = usePyTorchStore((s) => s.themeId)
  const importedTheme = usePyTorchStore((s) => s.importedTheme)
  const setDraft = usePyTorchStore((s) => s.setDraft)
  const saveDraft = usePyTorchStore((s) => s.saveDraft)
  const cancelEdit = usePyTorchStore((s) => s.cancelEdit)
  const consumeEditJump = usePyTorchStore((s) => s.consumeEditJump)
  const theme = activePyTorchTheme({ themeId, importedTheme })

  const [snippetOpen, setSnippetOpen] = useState(false)
  const [snippetQuery, setSnippetQuery] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const highlightRef = useRef<HTMLPreElement | null>(null)
  const gutterRef = useRef<HTMLDivElement | null>(null)
  const initializedSelectionRef = useRef(false)

  const highlighted = useMemo(
    () => highlightSource(draft, source?.language ?? 'python'),
    [draft, source?.language]
  )
  const filteredSnippets = useMemo(() => filterPyTorchSnippets(snippetQuery), [snippetQuery])
  const groupedSnippets = useMemo(() => {
    const categories = Object.keys(PYTORCH_SNIPPET_CATEGORY_LABELS) as PyTorchSnippetCategory[]
    return categories
      .map((category) => ({
        category,
        label: PYTORCH_SNIPPET_CATEGORY_LABELS[category],
        items: filteredSnippets.filter((snippet) => snippet.category === category)
      }))
      .filter((group) => group.items.length > 0)
  }, [filteredSnippets])

  const dirty = source ? draft !== source.content : false

  const syncEditorScroll = (textarea: HTMLTextAreaElement): void => {
    if (highlightRef.current) {
      highlightRef.current.scrollTop = textarea.scrollTop
      highlightRef.current.scrollLeft = textarea.scrollLeft
    }
    if (gutterRef.current) {
      gutterRef.current.scrollTop = textarea.scrollTop
    }
  }

  const jumpToLine = (lineStart: number): void => {
    const textarea = textareaRef.current
    if (!textarea) return
    const lines = draft.split('\n')
    const offset = lines
      .slice(0, Math.max(0, lineStart - 1))
      .reduce((sum, line) => sum + line.length + 1, 0)
    textarea.focus()
    textarea.setSelectionRange(offset, offset)
    textarea.scrollTop = Math.max(0, (lineStart - 3) * EDITOR_LINE_HEIGHT)
    syncEditorScroll(textarea)
  }

  useEffect(() => {
    if (initializedSelectionRef.current) return
    initializedSelectionRef.current = true
    const textarea = textareaRef.current
    if (textarea) textarea.setSelectionRange(draft.length, draft.length)
    // Initial placement runs once when the editor mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (editJumpLine === null) return
    jumpToLine(editJumpLine)
    consumeEditJump()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editJumpLine, consumeEditJump])

  useEffect(() => {
    const textarea = textareaRef.current
    if (textarea) syncEditorScroll(textarea)
  }, [draft])

  if (!source) {
    return (
      <div className="pytorch-state">
        <p className="muted">此模型尚無可編輯的原始碼。</p>
      </div>
    )
  }

  const handleTab = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Tab') {
      event.preventDefault()
      const el = event.currentTarget
      const start = el.selectionStart
      const end = el.selectionEnd
      const next = `${draft.slice(0, start)}    ${draft.slice(end)}`
      setDraft(next)
      requestAnimationFrame(() => {
        el.setSelectionRange(start + 4, start + 4)
        syncEditorScroll(el)
      })
    }
  }

  const insertSnippet = (snippet: PyTorchSnippet): void => {
    const textarea = textareaRef.current
    const start = textarea ? textarea.selectionStart : draft.length
    const end = textarea ? textarea.selectionEnd : draft.length
    const { value, cursor } = insertPyTorchSnippet(draft, start, end, snippet.code)
    setDraft(value)
    setSnippetOpen(false)
    setSnippetQuery('')
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(cursor, cursor)
      const cursorLine = value.slice(0, cursor).split('\n').length
      el.scrollTop = Math.max(0, (cursorLine - 3) * EDITOR_LINE_HEIGHT)
      syncEditorScroll(el)
    })
  }

  return (
    <div className="pytorch-edit-view">
      <div className="pytorch-mode-toolbar">
        <div className="pytorch-mode-toolbar-info">
          <h3>編輯模型原始碼</h3>
          <span className="mono small">{source.path}</span>
          {dirty ? (
            <span className="dirty-badge" role="status">
              未儲存變更
            </span>
          ) : (
            <span className="muted small">內容與已儲存檔案一致</span>
          )}
          {savedAt ? (
            <span className="muted small" role="status">
              已儲存於 {formatDateTime(savedAt)}
            </span>
          ) : null}
        </div>
        <div className="pytorch-code-actions">
          <button
            type="button"
            className="btn btn-small btn-primary"
            disabled={saving || !dirty || draft.trim() === ''}
            onClick={() => void saveDraft(false)}
          >
            {saving ? '儲存中…' : '儲存變更'}
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={saving || !dirty || draft.trim() === ''}
            onClick={() => void saveDraft(true)}
          >
            儲存並返回檢視
          </button>
          <button type="button" className="btn btn-small" disabled={saving} onClick={() => cancelEdit()}>
            取消編輯
          </button>
        </div>
      </div>

      {saveError ? (
        <div className="error-box" role="alert">
          {saveError}
        </div>
      ) : null}

      <div className="pytorch-edit-layout">
        <div className="pytorch-editor-pane">
          <div className="pytorch-editor-meta muted small">
            <span>Python · {highlighted.length} 行 · Ctrl/Cmd+S 儲存</span>
            <div className="pytorch-editor-tools">
              <button
                type="button"
                className="btn btn-small"
                aria-label="PyTorch Snippets"
                aria-expanded={snippetOpen}
                aria-controls="pytorch-snippet-panel"
                onClick={() => setSnippetOpen((open) => !open)}
              >
                PyTorch Snippets
              </button>
              <span>修改後交付後端訓練前，請先儲存並確認解析提醒。</span>
            </div>
          </div>

          {snippetOpen ? (
            <section id="pytorch-snippet-panel" className="pytorch-snippet-panel" aria-label="PyTorch Snippets">
              <div className="pytorch-snippet-panel-head">
                <strong>PyTorch Snippets</strong>
                <input
                  type="search"
                  aria-label="搜尋 PyTorch Snippets"
                  placeholder="搜尋片段、API 或用途，例如 conv、pool、backward…"
                  value={snippetQuery}
                  onChange={(event) => setSnippetQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      setSnippetOpen(false)
                      textareaRef.current?.focus()
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-small"
                  aria-label="關閉 PyTorch Snippets"
                  onClick={() => setSnippetOpen(false)}
                >
                  關閉
                </button>
              </div>
              {groupedSnippets.length === 0 ? (
                <p className="muted small pytorch-snippet-empty">找不到符合「{snippetQuery.trim()}」的 PyTorch snippet。</p>
              ) : (
                <div className="pytorch-snippet-groups">
                  {groupedSnippets.map((group) => (
                    <div key={group.category} className="pytorch-snippet-group">
                      <h5>{group.label}</h5>
                      <ul className="pytorch-snippet-list">
                        {group.items.map((snippet) => (
                          <li key={snippet.id}>
                            <button
                              type="button"
                              className="pytorch-snippet-item"
                              aria-label={`插入片段：${snippet.title}`}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => insertSnippet(snippet)}
                            >
                              <span className="pytorch-snippet-title">{snippet.title}</span>
                              <span className="muted small pytorch-snippet-summary">{snippet.summary}</span>
                              <code className="pytorch-snippet-code">{snippet.code}</code>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}
              <p className="muted small pytorch-snippet-hint">
                共 {PYTORCH_SNIPPETS.length} 個片段；點選後插入游標位置（或取代選取文字），多行片段會沿用目前行縮排。
              </p>
            </section>
          ) : null}

          <div
            className="pytorch-editor-shell"
            style={{
              backgroundColor: theme.colors.background,
              borderColor: theme.colors.border
            }}
          >
            <div
              ref={gutterRef}
              className="pytorch-editor-gutter"
              aria-hidden="true"
              style={{
                color: theme.colors.lineNumber,
                backgroundColor: theme.colors.background,
                borderColor: theme.colors.border
              }}
            >
              {highlighted.map((line) => (
                <div key={line.number} className="pytorch-editor-lineno">
                  {line.number}
                </div>
              ))}
            </div>
            <div className="pytorch-editor-surface">
              <pre
                ref={highlightRef}
                className="pytorch-editor-highlight"
                aria-hidden="true"
                data-theme={theme.id}
                data-line-count={highlighted.length}
                style={{ color: theme.colors.foreground }}
              >
                <code>
                  {highlighted.map((line) => (
                    <span key={line.number} className="pytorch-editor-line">
                      {line.tokens.length === 0
                        ? ' '
                        : line.tokens.map((token, index) => (
                            <span
                              key={`${line.number}-${index}`}
                              className={`pytorch-token token-${token.type}`}
                              data-token-type={token.type}
                              style={{
                                color: theme.tokenStyles[token.type].color,
                                ...fontStyleToCss(theme.tokenStyles[token.type].fontStyle)
                              }}
                            >
                              {token.value}
                            </span>
                          ))}
                    </span>
                  ))}
                </code>
              </pre>
              <textarea
                ref={textareaRef}
                className="pytorch-editor-textarea mono"
                aria-label="編輯模型原始碼內容"
                spellCheck={false}
                wrap="off"
                value={draft}
                style={{ caretColor: theme.colors.foreground }}
                onChange={(event) => {
                  setDraft(event.target.value)
                  syncEditorScroll(event.currentTarget)
                }}
                onScroll={(event) => syncEditorScroll(event.currentTarget)}
                onSelect={(event) => syncEditorScroll(event.currentTarget)}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                    event.preventDefault()
                    if (dirty && !saving && draft.trim() !== '') void saveDraft(false)
                    return
                  }
                  handleTab(event)
                }}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

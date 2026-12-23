import type { OpenSpecTask } from '../../../shared/types'

type InlineNode = string | React.JSX.Element

function parseInline(text: string, keyPrefix: string): InlineNode[] {
  const nodes: InlineNode[] = []
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g
  let last = 0
  let match: RegExpExecArray | null
  let index = 0
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index))
    const token = match[0]
    const key = `${keyPrefix}-${index++}`
    if (token.startsWith('**')) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('`')) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>)
    } else {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
      if (link) {
        const safeHref = /^(https?:|mailto:)/i.test(link[2]) ? link[2] : undefined
        nodes.push(
          safeHref ? (
            <a
              key={key}
              href={safeHref}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => e.stopPropagation()}
            >
              {link[1]}
            </a>
          ) : (
            <span key={key}>{link[1]}</span>
          )
        )
      } else {
        nodes.push(token)
      }
    }
    last = match.index + token.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

function isSpecialLine(line: string): boolean {
  return (
    line.trim() === '' ||
    /^\s*(`{3,}|~{3,})/.test(line) ||
    /^#{1,6}\s+/.test(line) ||
    /^\s*([-*+]|\d+\.)\s+/.test(line) ||
    /^>\s?/.test(line) ||
    /^---+$/.test(line.trim()) ||
    /^\|.*\|$/.test(line.trim())
  )
}

interface ListItem {
  indent: number
  ordered: boolean
  content: string
  lineNumber: number
  task?: { checked: boolean; markerIndex: number }
}

function parseListItems(lines: string[], start: number): { items: ListItem[]; next: number } {
  const items: ListItem[] = []
  let i = start
  while (i < lines.length) {
    const line = lines[i]
    if (line.trim() === '' || /^\s*(`{3,}|~{3,})/.test(line) || /^#{1,6}\s+/.test(line)) break
    const match = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(line)
    if (!match) break
    const indent = match[1].replace(/\t/g, '    ').length
    const ordered = /^\d+\.$/.test(match[2])
    const rawContent = match[3]
    const taskMatch = /^\[([ xX])\]\s*(.*)$/.exec(rawContent)
    items.push({
      indent,
      ordered,
      content: taskMatch ? taskMatch[2] : rawContent,
      lineNumber: i + 1,
      task: taskMatch ? { checked: taskMatch[1] === 'x' || taskMatch[1] === 'X', markerIndex: 0 } : undefined
    })
    i++
  }
  return { items, next: i }
}

function renderList(
  items: ListItem[],
  tasksByLine: Map<number, OpenSpecTask>,
  onToggleTask?: (line: number, checked: boolean) => void,
  taskDisabled?: boolean,
  keyPrefix = 'list'
): React.JSX.Element {
  const root: React.JSX.Element[] = []
  let index = 0
  while (index < items.length) {
    const baseIndent = items[index].indent
    const ordered = items[index].ordered
    const group: ListItem[] = []
    while (index < items.length && items[index].indent >= baseIndent) {
      if (items[index].indent === baseIndent && items[index].ordered !== ordered && group.length > 0) break
      group.push(items[index])
      index++
    }
    const children: React.JSX.Element[] = []
    for (let i = 0; i < group.length; i++) {
      const item = group[i]
      if (item.indent > baseIndent) {
        const nested: ListItem[] = [item]
        while (i + 1 < group.length && group[i + 1].indent > baseIndent) {
          nested.push(group[++i])
        }
        children.push(
          <li key={`${keyPrefix}-nested-${i}`} className="md-nested-list">
            {renderList(nested, tasksByLine, onToggleTask, taskDisabled, `${keyPrefix}-${i}`)}
          </li>
        )
        continue
      }
      const task = item.task ? tasksByLine.get(item.lineNumber) ?? null : null
      if (task) {
        const interactive = Boolean(onToggleTask) && !taskDisabled && !task.acceptance
        children.push(
          <li
            key={`${keyPrefix}-task-${item.lineNumber}`}
            className={`md-task-item${task.checked ? ' checked' : ' task-open'}${task.acceptance ? ' acceptance' : ''}`}
            data-task-line={item.lineNumber}
            data-task-checked={task.checked}
          >
            <button
              type="button"
              className="md-task-toggle"
              role="checkbox"
              aria-checked={task.checked}
              aria-label={
                task.acceptance
                  ? `人工驗收（由驗收流程自動勾選）：${task.text}`
                  : `${task.checked ? '取消完成' : '標記完成'}：${task.text}`
              }
              title={
                task.acceptance
                  ? '人工驗收由驗收項目／文件驗收流程自動勾選，不提供手動點選'
                  : undefined
              }
              disabled={!interactive}
              onClick={() => onToggleTask?.(task.line, !task.checked)}
            >
              {task.checked ? '☑' : '☐'}
            </button>
            <span
              className="md-task-text"
              onClick={() => {
                if (interactive) onToggleTask?.(task.line, !task.checked)
              }}
            >
              {task.acceptance ? <span className="md-acceptance-badge">人工驗收</span> : null}
              {parseInline(item.content, `${keyPrefix}-${i}`)}
            </span>
          </li>
        )
        continue
      }
      children.push(
        <li key={`${keyPrefix}-item-${i}`}>{parseInline(item.content, `${keyPrefix}-${i}`)}</li>
      )
    }
    root.push(
      ordered ? (
        <ol key={`${keyPrefix}-group-${index}`}>{children}</ol>
      ) : (
        <ul key={`${keyPrefix}-group-${index}`}>{children}</ul>
      )
    )
  }
  return <>{root}</>
}

function renderTable(rows: string[][], keyPrefix: string): React.JSX.Element {
  const [header, ...body] = rows
  return (
    <div className="md-table-wrap" key={keyPrefix}>
      <table>
        <thead>
          <tr>
            {header.map((cell, i) => (
              <th key={i}>{parseInline(cell.trim(), `${keyPrefix}-h-${i}`)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, r) => (
            <tr key={r}>
              {row.map((cell, c) => (
                <td key={c}>{parseInline(cell.trim(), `${keyPrefix}-${r}-${c}`)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|')
}

export interface MarkdownViewProps {
  content: string
  tasks?: OpenSpecTask[]
  onToggleTask?: (line: number, checked: boolean) => void
  taskDisabled?: boolean
}

export function MarkdownView({
  content,
  tasks = [],
  onToggleTask,
  taskDisabled = false
}: MarkdownViewProps): React.JSX.Element {
  const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const tasksByLine = new Map(tasks.map((task) => [task.line, task]))
  const blocks: React.JSX.Element[] = []
  let i = 0
  let blockKey = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (trimmed === '') {
      i++
      continue
    }
    const fence = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(line)
    if (fence) {
      const marker = fence[1][0]
      const language = fence[2]
      const code: string[] = []
      i++
      while (i < lines.length) {
        const close = /^\s*(`{3,}|~{3,})\s*$/.exec(lines[i])
        if (close && close[1][0] === marker) {
          i++
          break
        }
        code.push(lines[i])
        i++
      }
      blocks.push(
        <pre key={`code-${blockKey++}`} className="md-code-block" data-language={language || undefined}>
          <code>{code.join('\n')}</code>
        </pre>
      )
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      const level = heading[1].length
      const text = parseInline(heading[2], `h-${blockKey}`)
      const key = `heading-${blockKey++}`
      if (level === 1) blocks.push(<h1 key={key}>{text}</h1>)
      else if (level === 2) blocks.push(<h2 key={key}>{text}</h2>)
      else if (level === 3) blocks.push(<h3 key={key}>{text}</h3>)
      else if (level === 4) blocks.push(<h4 key={key}>{text}</h4>)
      else if (level === 5) blocks.push(<h5 key={key}>{text}</h5>)
      else blocks.push(<h6 key={key}>{text}</h6>)
      i++
      continue
    }
    if (/^---+$/.test(trimmed)) {
      blocks.push(<hr key={`hr-${blockKey++}`} />)
      i++
      continue
    }
    if (/^>\s?/.test(line)) {
      const quote: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^>\s?/, ''))
        i++
      }
      blocks.push(
        <blockquote key={`quote-${blockKey++}`}>
          {parseInline(quote.join(' '), `q-${blockKey}`)}
        </blockquote>
      )
      continue
    }
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const { items, next } = parseListItems(lines, i)
      blocks.push(
        <div className="md-list-block" key={`list-${blockKey++}`}>
          {renderList(items, tasksByLine, onToggleTask, taskDisabled, `l-${blockKey}`)}
        </div>
      )
      i = next
      continue
    }
    if (/^\|.*\|$/.test(trimmed) && i + 1 < lines.length && /^\|?\s*:?-{3,}/.test(lines[i + 1].trim())) {
      const rows: string[][] = [splitTableRow(line)]
      i += 2
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) {
        rows.push(splitTableRow(lines[i]))
        i++
      }
      blocks.push(renderTable(rows, `table-${blockKey++}`))
      continue
    }
    const paragraph: string[] = [line]
    i++
    while (i < lines.length && !isSpecialLine(lines[i])) {
      paragraph.push(lines[i])
      i++
    }
    blocks.push(
      <p key={`p-${blockKey++}`}>{parseInline(paragraph.join(' '), `p-${blockKey}`)}</p>
    )
  }
  return <div className="markdown-view">{blocks}</div>
}

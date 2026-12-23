import type {
  AcceptanceCodeAnalysis,
  AcceptanceCodeBlock,
  AcceptanceCodeBlockKind
} from './types'

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  '.py': 'python',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.jsonc': 'json',
  '.css': 'css',
  '.scss': 'css',
  '.sh': 'bash',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.html': 'html',
  '.xml': 'xml'
}

export function languageForAcceptanceFile(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return 'text'
  return LANGUAGE_BY_EXTENSION[name.slice(dot).toLowerCase()] ?? 'text'
}

interface RawBlock {
  kind: AcceptanceCodeBlockKind
  name: string
  lineStart: number
  lineEnd: number
  headerLine: string
  doc: string | null
}

interface LineSyntax {
  /** 與原始行等長、已將字串與註解內容替換為空白的程式碼。 */
  code: string
  opens: number
  closes: number
  bracketOpens: number
  bracketCloses: number
  parenOpens: number
  parenCloses: number
}

const PYTHON_CONTROL =
  /^(?:if|elif|else|for|async\s+for|while|try|except|finally|with|async\s+with|match|case)\b/
const JS_CONTROL = /^(?:}\s*)?(else\s+if|if|else|for|while|switch|try|catch|finally|do)\b/
const JS_CONTROL_NAMES = new Set(['if', 'else', 'for', 'while', 'switch', 'try', 'catch', 'finally', 'do'])

function indentWidth(line: string): number {
  let width = 0
  for (const char of line) {
    if (char === ' ') width += 1
    else if (char === '\t') width += 4
    else break
  }
  return width
}

function countOccurrences(text: string, char: string): number {
  let count = 0
  for (const current of text) {
    if (current === char) count += 1
  }
  return count
}

function stripComment(text: string, language: string): string {
  let value = text.trim()
  if (language === 'python') {
    value = value.replace(/^#+\s?/, '')
  } else {
    value = value.replace(/^\/\/+\s?/, '').replace(/^\/\*+\s?/, '').replace(/\*\/\s*$/, '')
    value = value.replace(/^\*\s?/, '')
  }
  return value.trim()
}

function leadingComment(
  lines: string[],
  startIdx: number,
  language: string
): { start: number; doc: string | null } {
  let start = startIdx
  const parts: string[] = []
  if (language === 'python') {
    while (start > 0 && lines[start - 1].trim().startsWith('#')) {
      start -= 1
      parts.unshift(stripComment(lines[start], language))
    }
  } else if (start > 0 && lines[start - 1].trim().endsWith('*/')) {
    let blockStart = start - 1
    while (blockStart > 0 && !lines[blockStart].trim().startsWith('/*')) blockStart -= 1
    const candidate = lines[blockStart].trim()
    if (candidate.startsWith('/*')) {
      for (let i = blockStart; i < start; i += 1) {
        const value = stripComment(lines[i], language)
        if (value) parts.push(value)
      }
      start = blockStart
    }
  } else {
    while (start > 0 && lines[start - 1].trim().startsWith('//')) {
      start -= 1
      const value = stripComment(lines[start], language)
      if (value) parts.unshift(value)
    }
  }
  const doc = parts.join(' ').replace(/\s+/g, ' ').trim()
  return { start, doc: doc || null }
}

function trimDoc(doc: string | null | undefined, max = 180): string | null {
  if (!doc) return null
  const clean = doc.replace(/\s+/g, ' ').trim()
  if (!clean) return null
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function scanJsLines(lines: string[]): LineSyntax[] {
  type State = 'code' | 'single' | 'double' | 'template' | 'line-comment' | 'block-comment'
  let state: State = 'code'
  let escaped = false
  const result: LineSyntax[] = []

  for (const raw of lines) {
    const chars = raw.split('')
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i]!
      if (state === 'line-comment') {
        chars[i] = ' '
        continue
      }
      if (state === 'block-comment') {
        chars[i] = ' '
        if (ch === '*' && chars[i + 1] === '/') {
          if (i + 1 < chars.length) chars[i + 1] = ' '
          i += 1
          state = 'code'
        }
        continue
      }
      if (state === 'single' || state === 'double' || state === 'template') {
        chars[i] = ' '
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (
          (state === 'single' && ch === "'") ||
          (state === 'double' && ch === '"') ||
          (state === 'template' && ch === '`')
        ) {
          state = 'code'
        }
        continue
      }
      if (ch === '/' && chars[i + 1] === '/') {
        chars[i] = ' '
        chars[i + 1] = ' '
        state = 'line-comment'
        i += 1
        continue
      }
      if (ch === '/' && chars[i + 1] === '*') {
        chars[i] = ' '
        chars[i + 1] = ' '
        state = 'block-comment'
        i += 1
        continue
      }
      if (ch === "'") {
        chars[i] = ' '
        state = 'single'
        escaped = false
        continue
      }
      if (ch === '"') {
        chars[i] = ' '
        state = 'double'
        escaped = false
        continue
      }
      if (ch === '`') {
        chars[i] = ' '
        state = 'template'
        escaped = false
        continue
      }
    }
    const code = chars.join('')
    result.push({
      code,
      opens: countOccurrences(code, '{'),
      closes: countOccurrences(code, '}'),
      bracketOpens: countOccurrences(code, '['),
      bracketCloses: countOccurrences(code, ']'),
      parenOpens: countOccurrences(code, '('),
      parenCloses: countOccurrences(code, ')')
    })
    if (state === 'line-comment' || state === 'single' || state === 'double') state = 'code'
  }

  return result
}

function findBraceEnd(
  syntax: LineSyntax[],
  lines: string[],
  startIdx: number,
  startOffset = 0
): number {
  const first = syntax[startIdx]
  if (!first) return lines.length - 1
  const firstCode = first.code.slice(startOffset)
  const openCount = countOccurrences(firstCode, '{')
  const closeCount = countOccurrences(firstCode, '}')
  if (openCount === 0) return -1
  let depth = openCount - closeCount
  if (depth <= 0) return startIdx
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const current = syntax[i]!
    depth += current.opens - current.closes
    if (depth <= 0) return i
  }
  return lines.length - 1
}

function findStatementEnd(
  syntax: LineSyntax[],
  lines: string[],
  startIdx: number,
  startOffset = 0
): number {
  let depth = 0
  let started = false
  for (let i = startIdx; i < lines.length; i += 1) {
    const current = syntax[i]!
    const code = i === startIdx ? current.code.slice(startOffset) : current.code
    const delta =
      countOccurrences(code, '{') -
      countOccurrences(code, '}') +
      countOccurrences(code, '[') -
      countOccurrences(code, ']') +
      countOccurrences(code, '(') -
      countOccurrences(code, ')')
    depth += delta
    if (delta > 0) started = true
    const trimmed = code.trim()
    if (i === startIdx && depth === 0) {
      if (
        trimmed.endsWith(';') ||
        trimmed.endsWith('}') ||
        trimmed.endsWith(')') ||
        !/[=([,{]$/.test(trimmed)
      ) {
        return i
      }
    }
    if (started && depth <= 0) return i
    if (i > startIdx && depth <= 0) {
      const nextTrimmed = lines[i]!.trim()
      if (/^(?:export\s+)?(?:import|interface|type|class|function|const|let|var)\b/.test(nextTrimmed)) {
        return i - 1
      }
      if (trimmed.endsWith(';') || trimmed.endsWith(']')) return i
    }
  }
  return lines.length - 1
}

function findBlockEnd(
  syntax: LineSyntax[],
  lines: string[],
  startIdx: number,
  preferArrow = false
): number {
  if (preferArrow) {
    const limit = Math.min(lines.length - 1, startIdx + 8)
    for (let i = startIdx; i <= limit; i += 1) {
      const code = syntax[i]!.code
      const arrow = code.indexOf('=>')
      if (arrow < 0) continue
      const brace = code.indexOf('{', arrow + 2)
      if (brace >= 0) {
        const end = findBraceEnd(syntax, lines, i, brace)
        return end >= 0 ? end : i
      }
      return findStatementEnd(syntax, lines, i, arrow + 2)
    }
    return findStatementEnd(syntax, lines, startIdx)
  }
  const limit = Math.min(lines.length - 1, startIdx + 3)
  for (let i = startIdx; i <= limit; i += 1) {
    const code = syntax[i]!.code
    const brace = code.indexOf('{')
    if (brace >= 0) {
      const end = findBraceEnd(syntax, lines, i, brace)
      if (end >= 0) return end
    }
  }
  return findStatementEnd(syntax, lines, startIdx)
}

function findImportEnd(
  syntax: LineSyntax[],
  lines: string[],
  startIdx: number
): number {
  let depth = 0
  for (let i = startIdx; i < lines.length; i += 1) {
    const code = syntax[i]!.code.trim()
    depth += countOccurrences(code, '{') - countOccurrences(code, '}')
    if (depth <= 0) {
      const raw = lines[i]!.trim()
      const hasSource = /from\s+['"]/.test(raw) || /^import\s+['"]/.test(raw)
      if (i === startIdx && hasSource) return i
      if (hasSource || raw.endsWith(';')) return i
    }
    if (i > startIdx + 20) return i
  }
  return startIdx
}

function looksLikeFunctionInitializer(
  syntax: LineSyntax[],
  lines: string[],
  startIdx: number,
  restOffset: number
): boolean {
  const firstRaw = lines[startIdx]!.slice(restOffset).trimStart()
  if (!firstRaw) return false
  if (firstRaw.startsWith('{') || firstRaw.startsWith('[')) return false
  const startsLikeFunction =
    /^(?:async\s*)?(?:<[^>]*>\s*)?(?:\(|[A-Za-z_$][\w$]*\s*(?::[^=]+)?=>)/.test(firstRaw) ||
    /^(?:async\s+)?function\s*(?:\(|[A-Za-z_$])/.test(firstRaw) ||
    /^(?:create|defineStore|memo|forwardRef|observer)\b/.test(firstRaw)
  if (!startsLikeFunction && /=>/.test(firstRaw)) {
    // e.g. `const callback = (x) => ...` already matched above; callbacks
    // embedded in a call look like ordinary variable initializers.
    return false
  }
  let depth = 0
  const limit = Math.min(lines.length - 1, startIdx + 24)
  for (let i = startIdx; i <= limit; i += 1) {
    const current = syntax[i]!
    const code = i === startIdx ? current.code.slice(restOffset) : current.code
    if (i === startIdx) {
      const trimmed = code.trimStart()
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) return false
    }
    const semi = code.indexOf(';')
    const searchPart = semi >= 0 ? code.slice(0, semi) : code
    if (/=>/.test(searchPart) || /\bfunction\s*(?:\(|[A-Za-z_$])/.test(searchPart)) {
      return true
    }
    if (semi >= 0) return false
    depth +=
      countOccurrences(code, '(') -
      countOccurrences(code, ')') +
      countOccurrences(code, '[') -
      countOccurrences(code, ']') +
      countOccurrences(code, '{') -
      countOccurrences(code, '}')
    if (i > startIdx && depth <= 0) return false
  }
  return false
}

function parseJsTs(lines: string[], language: string): RawBlock[] {
  const syntax = scanJsLines(lines)
  const raw: RawBlock[] = []
  const declarationLines = new Set<number>()
  const classRanges: Array<{ start: number; end: number; name: string }> = []

  const addBlock = (
    kind: AcceptanceCodeBlockKind,
    name: string,
    lineStartIdx: number,
    lineEndIdx: number,
    headerIdx: number
  ): void => {
    const attached = leadingComment(lines, lineStartIdx, language)
    raw.push({
      kind,
      name,
      lineStart: attached.start + 1,
      lineEnd: Math.max(attached.start + 1, lineEndIdx + 1),
      headerLine: lines[headerIdx]?.trim() ?? '',
      doc: attached.doc
    })
  }

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue
    }
    if (declarationLines.has(i)) continue

    if (/^(?:import|import\s+type)\b/.test(trimmed) || /^import\s+['"]/.test(trimmed)) {
      const end = findImportEnd(syntax, lines, i)
      addBlock('import', 'import', i, end, i)
      i = end
      continue
    }

    let match = /^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(trimmed)
    if (match) {
      const end = findBlockEnd(syntax, lines, i)
      addBlock('interface', match[1]!, i, end, i)
      declarationLines.add(i)
      continue
    }

    match = /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/.exec(trimmed)
    if (match) {
      const hasBrace = syntax[i]!.code.includes('{')
      const end = hasBrace ? findBlockEnd(syntax, lines, i) : findStatementEnd(syntax, lines, i)
      addBlock('type', match[1]!, i, end, i)
      declarationLines.add(i)
      continue
    }

    match = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(trimmed)
    if (match) {
      const end = findBlockEnd(syntax, lines, i)
      addBlock('class', match[1]!, i, end, i)
      declarationLines.add(i)
      classRanges.push({ start: i, end, name: match[1]! })
      continue
    }

    match = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(trimmed)
    if (match) {
      const end = findBlockEnd(syntax, lines, i)
      addBlock('function', match[1]!, i, end, i)
      declarationLines.add(i)
      continue
    }

    match = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(.*)$/.exec(
      trimmed
    )
    if (match) {
      const rawLine = lines[i]!
      const indent = rawLine.indexOf(trimmed)
      const eqInTrimmed = trimmed.indexOf('=')
      const restOffset = Math.max(0, indent + eqInTrimmed + 1)
      const isFunction = looksLikeFunctionInitializer(syntax, lines, i, restOffset)
      const end = isFunction
        ? findBlockEnd(syntax, lines, i, true)
        : findStatementEnd(syntax, lines, i)
      addBlock(isFunction ? 'function' : 'variable', match[1]!, i, end, i)
      declarationLines.add(i)
      continue
    }
  }

  for (const range of classRanges) {
    for (let i = range.start + 1; i <= range.end; i += 1) {
      if (declarationLines.has(i)) continue
      const trimmed = lines[i]!.trim()
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
        continue
      }
      const match =
        /^(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*(?::[^{=;]+)?\{\s*$/.exec(
          trimmed
        )
      if (!match) continue
      const name = match[1]!
      if (JS_CONTROL_NAMES.has(name) || name === 'function') continue
      const brace = syntax[i]!.code.lastIndexOf('{')
      const end =
        brace >= 0
          ? Math.max(i, findBraceEnd(syntax, lines, i, brace))
          : findStatementEnd(syntax, lines, i)
      addBlock('method', name, i, end, i)
      declarationLines.add(i)
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const codeLine = syntax[i]!.code
    const match = JS_CONTROL.exec(codeLine.trimStart())
    if (!match) continue
    const keyword = match[1]!.replace(/\s+/g, ' ')
    if (keyword === 'else if') {
      // Matched by regex; keep readable.
    }
    const matchStart = codeLine.indexOf(match[0]!.trimStart())
    const offset = matchStart >= 0 ? matchStart : 0
    const brace = codeLine.indexOf('{', offset)
    const end =
      brace >= 0
        ? Math.max(i, findBraceEnd(syntax, lines, i, brace))
        : findStatementEnd(syntax, lines, i, offset)
    addBlock('control', keyword, i, end, i)
  }

  return raw
}

function indentBlockEnd(lines: string[], startIdx: number, indent: number): number {
  let end = startIdx
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (indentWidth(lines[i]!) <= indent) break
    end = i
  }
  return end
}

function pythonDocstring(lines: string[], startIdx: number, endIdx: number): string | null {
  const firstIdx = startIdx + 1
  if (firstIdx > endIdx) return null
  const first = lines[firstIdx]!.trim()
  const match = /^(?:[rRuUbBfF]{0,2})("""|''')/.exec(first)
  if (!match) return null
  const delimiter = match[1]!
  const afterOpen = first.slice(match[0].length)
  if (afterOpen.includes(delimiter)) {
    return trimDoc(afterOpen.slice(0, afterOpen.indexOf(delimiter)))
  }
  const parts: string[] = []
  if (afterOpen.trim()) parts.push(afterOpen.trim())
  for (let i = firstIdx + 1; i <= endIdx; i += 1) {
    const line = lines[i]!.trim()
    const close = line.indexOf(delimiter)
    if (close >= 0) {
      parts.push(line.slice(0, close).trim())
      break
    }
    parts.push(line)
  }
  return trimDoc(parts.join(' '))
}

function parsePython(lines: string[]): RawBlock[] {
  const raw: RawBlock[] = []
  const declarationLines = new Set<number>()

  const addBlock = (
    kind: AcceptanceCodeBlockKind,
    name: string,
    lineStartIdx: number,
    lineEndIdx: number,
    headerIdx: number
  ): void => {
    const attached = leadingComment(lines, lineStartIdx, 'python')
    const doc =
      attached.doc ??
      (kind === 'function' || kind === 'class'
        ? pythonDocstring(lines, headerIdx, lineEndIdx)
        : null)
    raw.push({
      kind,
      name,
      lineStart: attached.start + 1,
      lineEnd: Math.max(attached.start + 1, lineEndIdx + 1),
      headerLine: lines[headerIdx]?.trim() ?? '',
      doc
    })
  }

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    if (/^(?:import|from)\b/.test(trimmed)) {
      let end = i
      let parenDepth = countOccurrences(trimmed, '(') - countOccurrences(trimmed, ')')
      while (end + 1 < lines.length) {
        if (parenDepth > 0 || trimmed.endsWith('\\')) {
          end += 1
          const next = lines[end]!.trim()
          parenDepth += countOccurrences(next, '(') - countOccurrences(next, ')')
          if (parenDepth > 0 || next.endsWith('\\')) continue
        }
        break
      }
      addBlock('import', 'import', i, end, i)
      i = end
      continue
    }

    if (trimmed.startsWith('@')) {
      let declIdx = i
      while (declIdx < lines.length && lines[declIdx]!.trim().startsWith('@')) declIdx += 1
      const declTrimmed = lines[declIdx]?.trim() ?? ''
      const classMatch = /^class\s+([A-Za-z_]\w*)/.exec(declTrimmed)
      const defMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(declTrimmed)
      if (declIdx < lines.length && !declarationLines.has(declIdx) && (classMatch || defMatch)) {
        const indent = indentWidth(lines[declIdx]!)
        const end = indentBlockEnd(lines, declIdx, indent)
        addBlock(
          classMatch ? 'class' : 'function',
          (classMatch?.[1] ?? defMatch?.[1])!,
          i,
          end,
          declIdx
        )
        declarationLines.add(declIdx)
        continue
      }
      continue
    }

    if (!declarationLines.has(i)) {
      const classMatch = /^class\s+([A-Za-z_]\w*)/.exec(trimmed)
      const defMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(trimmed)
      if (classMatch || defMatch) {
        const indent = indentWidth(lines[i]!)
        const end = indentBlockEnd(lines, i, indent)
        addBlock(classMatch ? 'class' : 'function', (classMatch?.[1] ?? defMatch?.[1])!, i, end, i)
        declarationLines.add(i)
        continue
      }
    }

    if (PYTHON_CONTROL.test(trimmed)) {
      const keyword = /^([A-Za-z_]+|async\s+(?:for|with))/.exec(trimmed)?.[1] ?? trimmed
      const indent = indentWidth(lines[i]!)
      const end = indentBlockEnd(lines, i, indent)
      addBlock('control', keyword, i, end, i)
      continue
    }

    if (indentWidth(lines[i]!) === 0) {
      const varMatch = /^([A-Za-z_]\w*)(?:\s*:\s*[^=]+)?\s*=/.exec(trimmed)
      if (varMatch) {
        const end = indentBlockEnd(lines, i, 0)
        addBlock('variable', varMatch[1]!, i, end, i)
      }
    }
  }

  return raw
}

function blockKindLabel(kind: AcceptanceCodeBlockKind): string {
  switch (kind) {
    case 'module':
      return '檔案'
    case 'import':
      return '匯入'
    case 'interface':
      return '介面'
    case 'type':
      return '型別'
    case 'class':
      return '類別'
    case 'function':
      return '函式'
    case 'method':
      return '方法'
    case 'variable':
      return '變數'
    case 'control':
      return '流程控制'
    case 'statement':
      return '陳述'
  }
}

interface BlockContext {
  language: string
  fileName: string
  lineCount: number
  lines: string[]
  parent: RawBlock | null
  counts: Record<AcceptanceCodeBlockKind, number>
}

function fallbackNameFromHeader(
  headerLine: string,
  kind: AcceptanceCodeBlockKind,
  language: string
): string {
  const trimmed = headerLine.trim()
  const patterns = [
    /(?:class|interface|type|function)\s+([A-Za-z_$][\w$]*)/,
    /(?:const|let|var)\s+([A-Za-z_$][\w$]*)/,
    /def\s+([A-Za-z_]\w*)/
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(trimmed)
    if (match) return match[1]!
  }
  if (kind === 'import') return 'import'
  return language === 'python' ? 'python-block' : 'code-block'
}

function describeBlock(raw: RawBlock, ctx: BlockContext): Omit<AcceptanceCodeBlock, 'id' | 'parentId' | 'depth'> {
  const { language, fileName, lineCount, lines, parent, counts } = ctx
  const bodyLines = lines.slice(Math.max(0, raw.lineStart - 1), Math.max(raw.lineStart, raw.lineEnd))
  const body = bodyLines.join('\n')
  const lineRange = `第 ${raw.lineStart}${raw.lineEnd > raw.lineStart ? `–${raw.lineEnd}` : ''} 行`
  const doc = trimDoc(raw.doc)

  if (raw.kind === 'module') {
    const importCount = counts.import
    const typeCount = counts.interface + counts.type
    const codeCount = counts.class + counts.function + counts.method
    const variableCount = counts.variable
    const parts: string[] = []
    if (importCount > 0) parts.push(`${importCount} 個匯入區塊`)
    if (typeCount > 0) parts.push(`${typeCount} 個型別／介面定義`)
    if (codeCount > 0) parts.push(`${codeCount} 個函式／類別區塊`)
    if (variableCount > 0) parts.push(`${variableCount} 個變數宣告`)
    const structure = parts.length > 0 ? `包含 ${parts.join('、')}。` : '尚未辨識到明確的宣告區塊。'
    const languageLabel =
      language === 'typescript'
        ? 'TypeScript／TSX'
        : language === 'javascript'
          ? 'JavaScript'
          : language === 'python'
            ? 'Python'
            : language
    return {
      kind: raw.kind,
      name: raw.name,
      title: `${fileName || '程式碼'} 檔案總覽`,
      lineStart: raw.lineStart,
      lineEnd: raw.lineEnd,
      summary: `此檔案為 ${languageLabel} 程式碼，共 ${lineCount} 行；${structure}`,
      purpose:
        '作為驗收項目審閱的原始碼內容；滑鼠移入各程式碼區塊可查看該區塊的功能、用途與結構說明。',
      design: `${structure} 解析器依縮排／大括號與宣告關鍵字切分區塊；重疊的父區塊與子區塊中，以最內層區塊作為該行的說明。`,
      watches:
        lineCount > 400
          ? ['檔案較長，建議先依函式與類別區塊定位，再追蹤資料流。']
          : []
    }
  }

  const header = raw.headerLine
  const titlePrefix = blockKindLabel(raw.kind)
  let title = `${titlePrefix} ${raw.name}`
  let summary = ''
  let purpose = ''
  let design = ''
  const watches: string[] = []

  if (raw.kind === 'import') {
    const modules: string[] = []
    for (const line of bodyLines) {
      const match =
        /from\s+['"]([^'"]+)['"]/.exec(line) ??
        /^import\s+['"]([^'"]+)['"]/.exec(line.trim()) ??
        /^(?:import|from)\s+([A-Za-z_][\w.]*)/.exec(line.trim())
      if (match) modules.push(match[1]!)
    }
    const unique = [...new Set(modules)]
    const names = unique.length > 0 ? unique.join('、') : raw.name
    title = `匯入模組`
    summary = doc ?? `匯入 ${names}，提供此檔案使用的外部功能或型別定義。`
    purpose = '集中宣告檔案依賴；讓閱讀者快速知道此檔案與哪些模組、元件或狀態管理互動。'
    design = `匯入區塊${lineRange}，來源為 ${names}。相依路徑或具名匯入變更時，使用端型別與執行行為都可能受影響。`
    if (unique.some((item) => item.includes('..'))) {
      watches.push('使用相對路徑匯入上層目錄，搬移檔案時需同步調整路徑。')
    }
  } else if (raw.kind === 'interface' || raw.kind === 'type') {
    const fieldCount = bodyLines.filter((line) => /^\s*[A-Za-z_$][\w$]*\??\s*:/.test(line)).length
    const alias = raw.kind === 'type' ? /=\s*(.+)$/.exec(header)?.[1]?.trim() : null
    title = `${raw.kind === 'interface' ? '介面' : '型別'} ${raw.name}`
    summary =
      doc ??
      (alias
        ? `定義型別別名 ${raw.name}，對應 ${alias.length > 80 ? `${alias.slice(0, 79)}…` : alias}。`
        : `定義 ${raw.name} 的資料契約${fieldCount > 0 ? `，包含約 ${fieldCount} 個欄位` : ''}。`)
    purpose =
      raw.kind === 'interface'
        ? '描述物件必須具備的欄位與方法，讓元件 props、store 狀態或 API 資料在編譯期受型別檢查。'
        : '為聯合型別、函式型別或物件形狀建立可重用別名，降低重複宣告與字串常值錯誤。'
    design = `型別宣告${lineRange}；${
      fieldCount > 0 ? `內含 ${fieldCount} 個屬性簽章，` : ''
    }修改欄位時需同步檢查所有使用此型別的位置。`
    if (raw.kind === 'interface' && /\bextends\b/.test(header)) {
      watches.push('介面繼承其他型別；調整父介面時會連帶影響此介面的欄位。')
    }
  } else if (raw.kind === 'class') {
    const extendsMatch = /\bextends\s+([A-Za-z_$][\w$]*)/.exec(header)
    const implementsMatch = /\bimplements\s+([^{]+)/.exec(header)
    title = `類別 ${raw.name}`
    summary =
      doc ??
      `定義類別 ${raw.name}${extendsMatch ? `，繼承 ${extendsMatch[1]}` : ''}${
        implementsMatch ? `並實作 ${implementsMatch[1]!.trim()}` : ''
      }。`
    purpose = '封裝具有狀態與行為的物件，透過建構子與方法提供可重用的操作介面。'
    design = `類別${lineRange}；${extendsMatch ? `父類別為 ${extendsMatch[1]}，` : ''}內部定義的欄位與方法共同構成此類別的行為。`
    watches.push('修改建構子或方法簽章時，請同步確認所有呼叫端與子類別。')
  } else if (raw.kind === 'function' || raw.kind === 'method') {
    const isMethod = raw.kind === 'method'
    const isAsync = /\basync\b/.test(header)
    const isComponent = /^[A-Z]/.test(raw.name) || /\breturn\s*\(?\s*</.test(body)
    const name = raw.name
    if (isMethod) {
      title = `方法 ${name}${parent?.kind === 'class' ? `（${parent.name}）` : ''}`
    } else if (isComponent && (language === 'typescript' || language === 'javascript')) {
      title = `元件 ${name}`
    } else {
      title = `${isAsync ? '非同步函式' : '函式'} ${name}`
    }
    const returnMatch = /\)\s*:\s*([^={\n]+)(?:=>|\{)/.exec(header)
    const paramsMatch = /\(([^)]*)\)/.exec(header)
    const params = paramsMatch?.[1]?.trim()
    const paramSummary = params
      ? params === ''
        ? '沒有輸入參數'
        : `接收 ${params.length > 70 ? `${params.slice(0, 69)}…` : params}`
      : '接收程式碼區塊所需的參數'
    const returnSummary = returnMatch?.[1]?.trim()
    summary =
      doc ??
      (isComponent
        ? `定義 React 元件 ${name}，${paramSummary}，回傳畫面使用的 JSX 結構。`
        : `定義${isAsync ? '非同步' : ''}${isMethod ? '方法' : '函式'} ${name}，${paramSummary}${
            returnSummary ? `，回傳 ${returnSummary}` : ''
          }。`)
    purpose = isComponent
      ? '將畫面結構與互動邏輯封裝成可重用元件，由父層元件或模組組合使用。'
      : isMethod
        ? '提供所屬類別的具體行為，通常可存取類別狀態並回傳處理結果。'
        : '封裝一段可重複呼叫的邏輯，讓呼叫端不必關心內部實作細節。'
    design = `函式區塊${lineRange}；${
      isAsync ? '使用 async／await 或 Promise 處理非同步流程，' : ''
    }${isComponent ? '回傳 JSX／React 元素，' : ''}內部流程由宣告與控制區塊組成。`
    if (isAsync) watches.push('含非同步流程，請確認錯誤處理與 loading／狀態重置。')
    if (/\b(?:fetch|window|document|localStorage)\b/.test(body)) {
      watches.push('直接存取瀏覽器或網路 API，測試與執行環境需提供對應 mock。')
    }
    if (/\bset[A-Z][A-Za-z0-9_]*\s*\(/.test(body)) {
      watches.push('會更新狀態，請留意副作用與重複觸發。')
    }
    if (body.includes('useEffect')) watches.push('包含 useEffect，請確認依賴陣列與 cleanup。')
    if (body.trim().split('\n').length > 80) watches.push('函式較長，閱讀時可搭配巢狀控制區塊說明定位。')
  } else if (raw.kind === 'variable') {
    const initial = /=\s*(.*)$/.exec(header)?.[1]?.trim() ?? ''
    const kind =
      initial.startsWith('[') ? '陣列' : initial.startsWith('{') ? '物件' : /^['"`]/.test(initial) ? '字串' : '值'
    title = `變數 ${raw.name}`
    summary = doc ?? `宣告${kind}變數 ${raw.name}，保存此檔案流程需要重複使用的資料或設定。`
    purpose = '集中保存檔案層級或區塊層級的常數／狀態，避免魔術數字與重複初始化。'
    design = `變數宣告${lineRange}；初始值型態為${kind}${
      initial ? `，內容開頭為 ${initial.slice(0, 70)}${initial.length > 70 ? '…' : ''}` : ''
    }。`
    if (initial.includes('new Map') || initial.includes('new Set')) {
      watches.push('使用集合容器保存狀態，請留意清除時機與參考共享。')
    }
  } else if (raw.kind === 'control') {
    const keyword = raw.name
    if (keyword === 'if' || keyword === 'else if' || keyword === 'else') {
      title = `${keyword === 'else' ? '否則分支' : '條件分支'}（${keyword}）`
      summary = doc ?? `依條件判斷是否執行此分支；條件或分支內容位於${lineRange}。`
      purpose = '依執行期資料選擇不同流程，處理主要路徑與例外狀況。'
      design = `條件區塊${lineRange}；條件成立時執行區塊內陳述，必要時由 else 分支接續處理。`
      watches.push('確認邊界條件、空值與 else 分支是否符合預期。')
    } else if (keyword === 'for' || keyword === 'while' || keyword === 'do') {
      title = `迴圈（${keyword}）`
      summary = doc ?? `重複執行${lineRange}的流程，直到條件或迭代結束。`
      purpose = '逐一處理集合資料或重複執行狀態更新流程。'
      design = `迴圈區塊${lineRange}；每次迭代重新檢查條件並執行區塊內容。`
      watches.push('確認終止條件與迭代次數，避免無窮迴圈或過度計算。')
    } else if (keyword === 'switch') {
      title = '多分支選擇（switch）'
      summary = doc ?? `依表示式值選擇對應 case 分支，範圍為${lineRange}。`
      purpose = '以單一值集中處理多種狀態或動作，取代多層 if／else。'
      design = `switch 區塊${lineRange}；各 case 依序比對並執行相符分支。`
      watches.push('確認是否需要 break／return，避免意外 fallthrough。')
    } else {
      title = `例外／資源處理（${keyword}）`
      summary = doc ?? `處理可能失敗的流程或需要清理的資源，範圍為${lineRange}。`
      purpose = '捕捉錯誤、執行清理或關閉資源，避免例外中斷整個操作。'
      design = `控制區塊${lineRange}；try／catch／finally 或 with 的搭配決定錯誤與資源釋放行為。`
      watches.push('避免吞掉錯誤；確認 cleanup 與錯誤訊息仍可讀。')
    }
  } else {
    title = `${titlePrefix} ${raw.name}`
    summary = doc ?? `定義${lineRange}的程式碼區塊。`
    purpose = '描述此段程式碼在檔案中的角色。'
    design = `區塊${lineRange}；${body.split('\n')[0]?.trim() ?? ''}`
  }

  // Non-ASCII names or unusual headers fall back to a readable name.
  if (!raw.name || raw.name === 'code-block') {
    const fallback = fallbackNameFromHeader(header, raw.kind, language)
    if (fallback) {
      raw = { ...raw, name: fallback }
    }
  }

  return {
    kind: raw.kind,
    name: raw.name,
    title,
    lineStart: raw.lineStart,
    lineEnd: raw.lineEnd,
    summary,
    purpose,
    design,
    watches: [...new Set(watches)]
  }
}

export function analyzeAcceptanceCode(
  content: string,
  fileName = ''
): AcceptanceCodeAnalysis {
  const language = languageForAcceptanceFile(fileName)
  const normalized = content.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const lineCount = lines.length
  const warnings: string[] = []

  if (lineCount === 0) {
    return {
      language,
      lineCount: 0,
      blocks: [],
      lineToBlockId: [null],
      warnings
    }
  }

  let rawBlocks: RawBlock[] = []
  if (language === 'python') {
    rawBlocks = parsePython(lines)
  } else if (language === 'typescript' || language === 'javascript') {
    rawBlocks = parseJsTs(lines, language)
  } else if (language !== 'text') {
    warnings.push(`此檔案類型（${language}）不支援程式碼區塊分析，僅顯示檔案總覽。`)
  }

  const counts: Record<AcceptanceCodeBlockKind, number> = {
    module: 0,
    import: 0,
    interface: 0,
    type: 0,
    class: 0,
    function: 0,
    method: 0,
    variable: 0,
    control: 0,
    statement: 0
  }
  for (const block of rawBlocks) counts[block.kind] += 1

  const root: RawBlock = {
    kind: 'module',
    name: fileName || 'module',
    lineStart: 1,
    lineEnd: Math.max(1, lineCount),
    headerLine: '',
    doc: null
  }
  const allRaw = [root, ...rawBlocks]
  const spans = allRaw.map((block) => Math.max(0, block.lineEnd - block.lineStart))
  const parents = new Array<number>(allRaw.length).fill(0)
  for (let i = 1; i < allRaw.length; i += 1) {
    const current = allRaw[i]!
    let best = 0
    let bestSpan = Number.POSITIVE_INFINITY
    for (let j = 0; j < allRaw.length; j += 1) {
      if (j === i) continue
      const candidate = allRaw[j]!
      const contains =
        candidate.lineStart <= current.lineStart && candidate.lineEnd >= current.lineEnd
      if (!contains) continue
      if (j !== 0 && spans[j]! <= spans[i]!) continue
      if (j === 0 && i !== 0 && spans[j]! < spans[i]!) continue
      const candidateSpan = spans[j]!
      if (candidateSpan < bestSpan) {
        best = j
        bestSpan = candidateSpan
      }
    }
    parents[i] = best
  }
  const depths = new Array<number>(allRaw.length).fill(0)
  const depthOf = (index: number): number => {
    if (index === 0) return 0
    if (depths[index]! > 0) return depths[index]!
    const parent = parents[index] ?? 0
    const depth = depthOf(parent) + 1
    depths[index] = depth
    return depth
  }
  for (let i = 1; i < allRaw.length; i += 1) depthOf(i)

  const blocks: AcceptanceCodeBlock[] = allRaw.map((raw, index) => {
    const parentIndex = parents[index] ?? 0
    const parent = index === 0 ? null : allRaw[parentIndex] ?? root
    let kind = raw.kind
    if (kind === 'function' && parent?.kind === 'class') kind = 'method'
    if (kind === 'variable' && parent?.kind === 'class') kind = 'variable'
    const described = describeBlock({ ...raw, kind }, {
      language,
      fileName,
      lineCount,
      lines,
      parent: parent && parent !== raw ? parent : null,
      counts
    })
    return {
      id: `block-${index + 1}`,
      parentId: index === 0 ? null : `block-${parentIndex + 1}`,
      depth: depths[index] ?? 0,
      ...described
    }
  })

  const lineToBlockId = new Array<string | null>(lineCount + 1).fill(null)
  for (let line = 1; line <= lineCount; line += 1) {
    let best: AcceptanceCodeBlock | null = null
    for (const block of blocks) {
      if (block.lineStart > line || block.lineEnd < line) continue
      if (!best) {
        best = block
        continue
      }
      const span = block.lineEnd - block.lineStart
      const bestSpan = best.lineEnd - best.lineStart
      if (
        block.depth > best.depth ||
        (block.depth === best.depth &&
          (span < bestSpan ||
            (span === bestSpan && block.lineStart > best.lineStart)))
      ) {
        best = block
      }
    }
    lineToBlockId[line] = best?.id ?? null
  }

  if (
    (language === 'typescript' || language === 'javascript') &&
    rawBlocks.length === 0
  ) {
    warnings.push('未辨識到明確的程式碼區塊，滑鼠移入程式碼仍可查看檔案總覽。')
  }

  return {
    language,
    lineCount,
    blocks,
    lineToBlockId,
    warnings
  }
}

// VS Code color theme parsing and small dependency-free Python syntax
// highlighter shared by the main process (theme import) and the renderer.

export type SyntaxTokenType =
  | 'plain'
  | 'comment'
  | 'keyword'
  | 'string'
  | 'number'
  | 'constant'
  | 'operator'
  | 'punctuation'
  | 'function'
  | 'class'
  | 'type'
  | 'parameter'
  | 'self'
  | 'builtin'
  | 'decorator'
  | 'namespace'
  | 'property'

export interface SyntaxToken {
  type: SyntaxTokenType
  value: string
}

export interface HighlightedLine {
  number: number
  tokens: SyntaxToken[]
}

export interface TokenStyle {
  color: string
  fontStyle: string
}

export interface NormalizedCodeTheme {
  id: string
  name: string
  type: 'dark' | 'light'
  colors: {
    background: string
    foreground: string
    lineHighlight: string
    lineNumber: string
    selection: string
    border: string
  }
  tokenStyles: Record<SyntaxTokenType, TokenStyle>
}

interface RawThemeRule {
  scopes: string[]
  settings: {
    foreground?: string
    background?: string
    fontStyle?: string
  }
  order: number
}

export function stripJsonComments(input: string): string {
  let output = ''
  let i = 0
  let inString = false
  let quote = ''
  while (i < input.length) {
    const ch = input[i]
    if (inString) {
      output += ch
      if (ch === '\\') {
        if (i + 1 < input.length) {
          output += input[i + 1]
          i += 2
          continue
        }
      } else if (ch === quote) {
        inString = false
      }
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      inString = true
      quote = ch
      output += ch
      i++
      continue
    }
    if (ch === '/' && input[i + 1] === '/') {
      i += 2
      while (i < input.length && input[i] !== '\n') i++
      continue
    }
    if (ch === '/' && input[i + 1] === '*') {
      i += 2
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++
      i += 2
      continue
    }
    output += ch
    i++
  }
  return stripTrailingCommas(output)
}

function stripTrailingCommas(input: string): string {
  // Remove trailing commas before } or ] while leaving string contents intact.
  let output = ''
  let i = 0
  let inString = false
  let quote = ''
  while (i < input.length) {
    const ch = input[i]
    if (inString) {
      output += ch
      if (ch === '\\' && i + 1 < input.length) {
        output += input[i + 1]
        i += 2
        continue
      }
      if (ch === quote) inString = false
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      inString = true
      quote = ch
      output += ch
      i++
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < input.length && /\s/.test(input[j] ?? '')) j++
      if (input[j] === '}' || input[j] === ']') {
        i++
        continue
      }
    }
    output += ch
    i++
  }
  return output
}

/** Parse JSON or JSONC (comments and trailing commas, common in VS Code themes). */
export function parseJsonc(text: string): unknown {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  return JSON.parse(stripJsonComments(withoutBom))
}

const TOKEN_SCOPES: Record<SyntaxTokenType, string[]> = {
  plain: ['source.python', 'source'],
  comment: ['comment.line.number-sign.python', 'comment.line', 'comment.block', 'comment'],
  keyword: ['keyword.control.flow.python', 'keyword.control', 'keyword.other', 'keyword'],
  string: [
    'string.quoted.docstring.multi.python',
    'string.quoted.single.python',
    'string.quoted.double.python',
    'string.quoted',
    'string'
  ],
  number: ['constant.numeric.integer.decimal.python', 'constant.numeric', 'constant.other'],
  constant: ['constant.language.boolean.python', 'constant.language', 'constant.other'],
  operator: ['keyword.operator.arithmetic.python', 'keyword.operator', 'keyword'],
  punctuation: ['punctuation.separator.python', 'punctuation.definition', 'punctuation'],
  function: ['entity.name.function.python', 'entity.name.function', 'support.function'],
  class: ['entity.name.type.class.python', 'entity.name.class.python', 'entity.name.class', 'entity.name.type'],
  type: ['entity.name.type.python', 'support.type.python', 'support.type', 'entity.name.type'],
  parameter: ['variable.parameter.python', 'variable.parameter', 'variable'],
  self: ['variable.language.special.self.python', 'variable.language.special', 'variable.language'],
  builtin: ['support.function.builtin.python', 'support.function.builtin', 'support.function'],
  decorator: [
    'entity.name.function.decorator.python',
    'meta.decorator.python',
    'meta.decorator',
    'punctuation.decorator'
  ],
  namespace: ['entity.name.namespace.python', 'entity.name.namespace', 'support.module', 'support.other.module'],
  property: ['variable.other.property.python', 'variable.other.property', 'entity.other.attribute-name', 'variable.other']
}

const ALL_TOKEN_TYPES: SyntaxTokenType[] = [
  'plain',
  'comment',
  'keyword',
  'string',
  'number',
  'constant',
  'operator',
  'punctuation',
  'function',
  'class',
  'type',
  'parameter',
  'self',
  'builtin',
  'decorator',
  'namespace',
  'property'
]

const DARK_BASE_TOKEN_COLORS: Record<SyntaxTokenType, TokenStyle> = {
  plain: { color: '#d4d4d4', fontStyle: '' },
  comment: { color: '#6a9955', fontStyle: 'italic' },
  keyword: { color: '#569cd6', fontStyle: '' },
  string: { color: '#ce9178', fontStyle: '' },
  number: { color: '#b5cea8', fontStyle: '' },
  constant: { color: '#569cd6', fontStyle: '' },
  operator: { color: '#d4d4d4', fontStyle: '' },
  punctuation: { color: '#d4d4d4', fontStyle: '' },
  function: { color: '#dcdcaa', fontStyle: '' },
  class: { color: '#4ec9b0', fontStyle: '' },
  type: { color: '#4ec9b0', fontStyle: '' },
  parameter: { color: '#9cdcfe', fontStyle: '' },
  self: { color: '#569cd6', fontStyle: '' },
  builtin: { color: '#dcdcaa', fontStyle: '' },
  decorator: { color: '#dcdcaa', fontStyle: '' },
  namespace: { color: '#4ec9b0', fontStyle: '' },
  property: { color: '#9cdcfe', fontStyle: '' }
}

const LIGHT_BASE_TOKEN_COLORS: Record<SyntaxTokenType, TokenStyle> = {
  plain: { color: '#000000', fontStyle: '' },
  comment: { color: '#008000', fontStyle: 'italic' },
  keyword: { color: '#0000ff', fontStyle: '' },
  string: { color: '#a31515', fontStyle: '' },
  number: { color: '#098658', fontStyle: '' },
  constant: { color: '#0000ff', fontStyle: '' },
  operator: { color: '#000000', fontStyle: '' },
  punctuation: { color: '#000000', fontStyle: '' },
  function: { color: '#795e26', fontStyle: '' },
  class: { color: '#267f99', fontStyle: '' },
  type: { color: '#267f99', fontStyle: '' },
  parameter: { color: '#001080', fontStyle: '' },
  self: { color: '#0000ff', fontStyle: '' },
  builtin: { color: '#795e26', fontStyle: '' },
  decorator: { color: '#795e26', fontStyle: '' },
  namespace: { color: '#267f99', fontStyle: '' },
  property: { color: '#001080', fontStyle: '' }
}

function normalizeColor(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const value = raw.trim().toLowerCase()
  const short = /^#([0-9a-f]{3,4})$/.exec(value)
  if (short) {
    const digits = short[1] as string
    const r = digits[0] as string
    const g = digits[1] as string
    const b = digits[2] as string
    const a = digits[3] as string | undefined
    if (a === undefined) return `#${r}${r}${g}${g}${b}${b}`
    const alpha = parseInt(`${a}${a}`, 16) / 255
    return `rgba(${parseInt(`${r}${r}`, 16)}, ${parseInt(`${g}${g}`, 16)}, ${parseInt(`${b}${b}`, 16)}, ${Number(alpha.toFixed(3))})`
  }
  const full = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(value)
  if (full) {
    const hex = full[1] as string
    const alphaHex = full[2]
    if (!alphaHex) return `#${hex}`
    const r = parseInt(hex.slice(0, 2), 16)
    const g = parseInt(hex.slice(2, 4), 16)
    const b = parseInt(hex.slice(4, 6), 16)
    const alpha = parseInt(alphaHex, 16) / 255
    return `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(3))})`
  }
  const rgb = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/.exec(value)
  if (rgb) {
    const r = Math.max(0, Math.min(255, Math.round(Number(rgb[1]))))
    const g = Math.max(0, Math.min(255, Math.round(Number(rgb[2]))))
    const b = Math.max(0, Math.min(255, Math.round(Number(rgb[3]))))
    if (rgb[4] !== undefined) {
      const alpha = Math.max(0, Math.min(1, Number(rgb[4])))
      return `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(3))})`
    }
    return `rgb(${r}, ${g}, ${b})`
  }
  return fallback
}

export function parseHexColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!/^(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\))$/.test(value)) return null
  const normalized = normalizeColor(value, '')
  return normalized === '' ? null : normalized
}

function luminance(color: string): number {
  const hex = /^#([0-9a-f]{6})$/.exec(color)
  if (!hex) return 0
  const value = parseInt(hex[1] as string, 16)
  const r = ((value >> 16) & 0xff) / 255
  const g = ((value >> 8) & 0xff) / 255
  const b = (value & 0xff) / 255
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function parseRawRules(raw: Record<string, unknown>): RawThemeRule[] {
  const tokenColors = raw.tokenColors
  const rules: RawThemeRule[] = []
  let order = 0
  const addRule = (scopeValue: unknown, settingsValue: unknown): void => {
    const scopes: string[] = []
    if (typeof scopeValue === 'string') {
      for (const part of scopeValue.split(',')) {
        const trimmed = part.trim()
        if (trimmed !== '') scopes.push(trimmed)
      }
    } else if (Array.isArray(scopeValue)) {
      for (const item of scopeValue) {
        if (typeof item === 'string') {
          for (const part of item.split(',')) {
            const trimmed = part.trim()
            if (trimmed !== '') scopes.push(trimmed)
          }
        }
      }
    }
    if (scopes.length === 0) return
    let settings: RawThemeRule['settings'] = {}
    if (typeof settingsValue === 'string') {
      const color = parseHexColor(settingsValue)
      if (color) settings = { foreground: color }
    } else if (settingsValue && typeof settingsValue === 'object' && !Array.isArray(settingsValue)) {
      const obj = settingsValue as Record<string, unknown>
      const foreground = parseHexColor(obj.foreground)
      const background = parseHexColor(obj.background)
      if (foreground) settings.foreground = foreground
      if (background) settings.background = background
      if (typeof obj.fontStyle === 'string') settings.fontStyle = obj.fontStyle.trim()
    }
    if (Object.keys(settings).length === 0) return
    rules.push({ scopes, settings, order: order++ })
  }
  if (Array.isArray(tokenColors)) {
    for (const entry of tokenColors) {
      if (!entry || typeof entry !== 'object') continue
      const obj = entry as Record<string, unknown>
      addRule(obj.scope, obj.settings)
    }
  } else if (tokenColors && typeof tokenColors === 'object') {
    for (const [scope, settings] of Object.entries(tokenColors as Record<string, unknown>)) {
      addRule(scope, settings)
    }
  }
  return rules
}

function scopeMatchScore(selector: string, scope: string): number {
  const cleaned = selector.trim().replace(/^[-]+/, '')
  if (cleaned === '' || selector.trim().startsWith('-')) return -1
  const parts = cleaned.split(/\s+/)
  const last = parts[parts.length - 1] as string
  if (scope === last || scope.startsWith(`${last}.`)) {
    return last.split('.').length
  }
  return -1
}

function resolveTokenType(
  type: SyntaxTokenType,
  rules: RawThemeRule[],
  base: TokenStyle
): TokenStyle {
  const scopes = TOKEN_SCOPES[type]
  let bestScore = -1
  let bestRule: RawThemeRule | null = null
  for (const rule of rules) {
    let ruleScore = -1
    for (const selector of rule.scopes) {
      for (const scope of scopes) {
        const score = scopeMatchScore(selector, scope)
        if (score > ruleScore) ruleScore = score
      }
    }
    if (ruleScore < 0) continue
    if (ruleScore > bestScore || (ruleScore === bestScore && bestRule !== null)) {
      bestScore = ruleScore
      bestRule = rule
    }
  }
  if (!bestRule) return { ...base }
  return {
    color: bestRule.settings.foreground ?? base.color,
    fontStyle: bestRule.settings.fontStyle !== undefined ? bestRule.settings.fontStyle : base.fontStyle
  }
}

export function parseVsCodeTheme(
  raw: unknown,
  options: { id?: string; fallbackName?: string } = {}
): NormalizedCodeTheme {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('VS Code 主題必須是 JSON 物件')
  }
  const themeRaw = raw as Record<string, unknown>
  const name =
    typeof themeRaw.name === 'string' && themeRaw.name.trim() !== ''
      ? themeRaw.name.trim()
      : options.fallbackName ?? '自訂 VS Code 主題'
  const rawColors =
    themeRaw.colors && typeof themeRaw.colors === 'object' && !Array.isArray(themeRaw.colors)
      ? (themeRaw.colors as Record<string, unknown>)
      : {}
  const rawType = typeof themeRaw.type === 'string' ? themeRaw.type.toLowerCase() : ''
  const backgroundRaw = parseHexColor(rawColors['editor.background'])
  const foregroundRaw = parseHexColor(rawColors['editor.foreground'])
  let type: 'dark' | 'light'
  if (rawType === 'light' || rawType === 'hc-light') type = 'light'
  else if (rawType === 'dark' || rawType === 'hc-black' || rawType === 'vs-dark') type = 'dark'
  else if (backgroundRaw && /^#[0-9a-f]{6}$/.test(backgroundRaw)) type = luminance(backgroundRaw) > 0.5 ? 'light' : 'dark'
  else type = 'dark'

  const baseColors =
    type === 'dark'
      ? {
          background: '#1e1e1e',
          foreground: '#d4d4d4',
          lineHighlight: '#2a2d2e',
          lineNumber: '#858585',
          selection: '#264f78',
          border: '#3c3c3c'
        }
      : {
          background: '#ffffff',
          foreground: '#000000',
          lineHighlight: '#f3f3f3',
          lineNumber: '#237893',
          selection: '#add6ff',
          border: '#e5e5e5'
        }
  const background = backgroundRaw ?? baseColors.background
  const foreground = foregroundRaw ?? baseColors.foreground
  const baseTokenColors = type === 'dark' ? DARK_BASE_TOKEN_COLORS : LIGHT_BASE_TOKEN_COLORS
  const rules = parseRawRules(themeRaw)
  const tokenStyles = {} as Record<SyntaxTokenType, TokenStyle>
  for (const tokenType of ALL_TOKEN_TYPES) {
    const base = tokenType === 'plain' ? { color: foreground, fontStyle: '' } : baseTokenColors[tokenType]
    const resolved = resolveTokenType(tokenType, rules, base)
    tokenStyles[tokenType] =
      tokenType === 'plain' && !resolved.color ? { ...resolved, color: foreground } : resolved
  }
  return {
    id: options.id ?? `theme:${name}`,
    name,
    type,
    colors: {
      background,
      foreground,
      lineHighlight: parseHexColor(rawColors['editor.lineHighlightBackground']) ?? baseColors.lineHighlight,
      lineNumber: parseHexColor(rawColors['editorLineNumber.foreground']) ?? baseColors.lineNumber,
      selection: parseHexColor(rawColors['editor.selectionBackground']) ?? baseColors.selection,
      border: parseHexColor(rawColors['panel.border']) ?? parseHexColor(rawColors['editorGroup.border']) ?? baseColors.border
    },
    tokenStyles
  }
}

const DARK_PLUS_RAW = {
  name: 'Dark+ (default dark)',
  type: 'dark',
  colors: {
    'editor.background': '#1e1e1e',
    'editor.foreground': '#d4d4d4',
    'editor.lineHighlightBackground': '#2a2d2e',
    'editorLineNumber.foreground': '#858585',
    'editor.selectionBackground': '#264f78',
    'panel.border': '#3c3c3c'
  }
}

const LIGHT_PLUS_RAW = {
  name: 'Light+ (default light)',
  type: 'light',
  colors: {
    'editor.background': '#ffffff',
    'editor.foreground': '#000000',
    'editor.lineHighlightBackground': '#f3f3f3',
    'editorLineNumber.foreground': '#237893',
    'editor.selectionBackground': '#add6ff',
    'panel.border': '#e5e5e5'
  }
}

export const BUILTIN_CODE_THEMES: NormalizedCodeTheme[] = [
  parseVsCodeTheme(DARK_PLUS_RAW, { id: 'vscode-dark-plus' }),
  parseVsCodeTheme(LIGHT_PLUS_RAW, { id: 'vscode-light-plus' })
]

export function getBuiltinCodeTheme(id: string): NormalizedCodeTheme | undefined {
  return BUILTIN_CODE_THEMES.find((theme) => theme.id === id)
}

// ---------------------------------------------------------------------------
// Python tokenizer
// ---------------------------------------------------------------------------

interface RawToken {
  kind: 'space' | 'comment' | 'string' | 'number' | 'word' | 'operator' | 'punctuation' | 'decorator'
  value: string
}

const PYTHON_KEYWORDS = new Set([
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'case',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'match',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield'
])

const PYTHON_CONSTANTS = new Set(['True', 'False', 'None'])
const PYTHON_SELF = new Set(['self', 'cls'])
const PYTHON_BUILTINS = new Set([
  'abs',
  'all',
  'any',
  'bool',
  'bytes',
  'callable',
  'dict',
  'dir',
  'enumerate',
  'filter',
  'float',
  'format',
  'frozenset',
  'getattr',
  'hasattr',
  'hash',
  'id',
  'int',
  'isinstance',
  'issubclass',
  'iter',
  'len',
  'list',
  'map',
  'max',
  'min',
  'next',
  'object',
  'open',
  'pow',
  'print',
  'range',
  'repr',
  'reversed',
  'round',
  'set',
  'setattr',
  'slice',
  'sorted',
  'str',
  'sum',
  'super',
  'tuple',
  'type',
  'zip',
  'Exception',
  'ValueError',
  'TypeError',
  'RuntimeError',
  'KeyError',
  'IndexError',
  'OSError'
])

const MULTI_OPERATORS = [
  '**=',
  '//=',
  '<<=',
  '>>=',
  ':=',
  '->',
  '==',
  '!=',
  '<=',
  '>=',
  '**',
  '//',
  '<<',
  '>>',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
  '@=',
  '...'
]

const SINGLE_OPERATORS = new Set(['+', '-', '*', '/', '%', '@', '&', '|', '^', '~', '<', '>', '=', '\\'])
const PUNCTUATION = new Set(['(', ')', '[', ']', '{', '}', ',', ':', ';', '.'])

function isIdentStart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z_\u0080-\uffff]/.test(ch)
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_\u0080-\uffff]/.test(ch)
}

function lineHasContent(lines: RawToken[][]): boolean {
  const current = lines[lines.length - 1]
  return current.some((token) => token.kind !== 'space')
}

function matchStringStart(text: string, index: number): { quote: string; prefixLength: number } | null {
  const slice = text.slice(index, index + 5)
  const match = /^(?:[rR][bB]|[bB][rR]|[rR][fF]|[fF][rR]|[rRbBuUfF])?('''|"""|'|")/.exec(slice)
  if (!match) return null
  const quote = match[1] as string
  const prefixLength = match[0].length - quote.length
  if (prefixLength > 0 && index > 0 && isIdentChar(text[index - 1])) return null
  if (prefixLength === 0 && text[index] !== "'" && text[index] !== '"') return null
  return { quote, prefixLength }
}

function scanStringEnd(text: string, index: number, quote: string): number {
  let i = index + quote.length
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (text.startsWith(quote, i)) return i + quote.length
    if (quote.length === 1 && (ch === '\n' || ch === '\r')) return i
    i++
  }
  return text.length
}

function lexPython(text: string): RawToken[][] {
  const lines: RawToken[][] = [[]]
  const push = (kind: RawToken['kind'], value: string): void => {
    const parts = value.split('\n')
    for (let p = 0; p < parts.length; p++) {
      if (p > 0) lines.push([])
      const part = parts[p] as string
      if (part === '') continue
      const current = lines[lines.length - 1] as RawToken[]
      const last = current[current.length - 1]
      if (kind === 'space' && last?.kind === 'space') last.value += part
      else current.push({ kind, value: part })
    }
  }
  let i = 0
  const length = text.length
  while (i < length) {
    const ch = text[i] as string
    if (ch === '\n') {
      lines.push([])
      i++
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      let j = i + 1
      while (j < length && /[ \t\f\v]/.test(text[j] as string)) j++
      push('space', text.slice(i, j))
      i = j
      continue
    }
    if (ch === '#') {
      let j = i + 1
      while (j < length && text[j] !== '\n') j++
      push('comment', text.slice(i, j))
      i = j
      continue
    }
    if (
      ch === "'" ||
      ch === '"' ||
      /[rRbBuUfF]/.test(ch)
    ) {
      const start = matchStringStart(text, i)
      if (start) {
        const contentStart = i + start.prefixLength + start.quote.length
        const end = scanStringEnd(text, contentStart, start.quote)
        push('string', text.slice(i, end))
        i = end
        continue
      }
    }
    if (ch === '@' && !lineHasContent(lines) && isIdentStart(text[i + 1])) {
      let j = i + 2
      while (j < length && (isIdentChar(text[j]) || text[j] === '.')) j++
      push('decorator', text.slice(i, j))
      i = j
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
      const match = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*)?\.\d[\d_]*(?:[eE][+-]?\d[\d_]*)?|\d[\d_]*(?:[eE][+-]?\d[\d_]*)?[jJ]?)/.exec(
        text.slice(i)
      )
      if (match) {
        push('number', match[0])
        i += match[0].length
        continue
      }
    }
    if (isIdentStart(ch)) {
      let j = i + 1
      while (j < length && isIdentChar(text[j])) j++
      push('word', text.slice(i, j))
      i = j
      continue
    }
    let matchedOperator = false
    for (const op of MULTI_OPERATORS) {
      if (text.startsWith(op, i)) {
        if (op === '...') push('punctuation', op)
        else push('operator', op)
        i += op.length
        matchedOperator = true
        break
      }
    }
    if (matchedOperator) continue
    if (SINGLE_OPERATORS.has(ch)) {
      push('operator', ch)
      i++
      continue
    }
    if (PUNCTUATION.has(ch)) {
      push('punctuation', ch)
      i++
      continue
    }
    push('punctuation', ch)
    i++
  }
  return lines
}

function classifyLines(rawLines: RawToken[][]): SyntaxToken[][] {
  const result: SyntaxToken[][] = []
  let expectName: 'def' | 'class' | null = null
  let waitingDefParen = false
  let defParamDepth = 0

  for (const rawLine of rawLines) {
    const meaningful = rawLine.filter((token) => token.kind !== 'space')
    const lineTokens: SyntaxToken[] = []
    let meaningfulIndex = 0
    for (const token of rawLine) {
      if (token.kind === 'space') {
        lineTokens.push({ type: 'plain', value: token.value })
        continue
      }
      const prev = meaningful[meaningfulIndex - 1]
      const next = meaningful[meaningfulIndex + 1]
      meaningfulIndex++
      if (token.kind !== 'word') {
        if (token.kind === 'punctuation' && token.value === '(') {
          if (waitingDefParen) {
            waitingDefParen = false
            defParamDepth = 1
          } else if (defParamDepth > 0) {
            defParamDepth++
          }
        } else if (token.kind === 'punctuation' && token.value === ')') {
          if (defParamDepth > 0) {
            defParamDepth--
            if (defParamDepth === 0) waitingDefParen = false
          }
        }
        const type: SyntaxTokenType =
          token.kind === 'decorator'
            ? 'decorator'
            : token.kind === 'operator'
              ? 'operator'
              : token.kind === 'punctuation'
                ? 'punctuation'
                : token.kind
        lineTokens.push({ type, value: token.value })
        continue
      }
      const value = token.value
      let type: SyntaxTokenType = 'plain'
      if (expectName === 'def') {
        type = 'function'
        expectName = null
        waitingDefParen = true
      } else if (expectName === 'class') {
        type = 'class'
        expectName = null
      } else if (PYTHON_KEYWORDS.has(value)) {
        type = 'keyword'
        if (value === 'def') {
          expectName = 'def'
          waitingDefParen = false
          defParamDepth = 0
        } else if (value === 'class') {
          expectName = 'class'
        }
      } else if (PYTHON_CONSTANTS.has(value)) {
        type = 'constant'
      } else if (PYTHON_SELF.has(value)) {
        type = 'self'
      } else if (PYTHON_BUILTINS.has(value)) {
        type = 'builtin'
      } else {
        const nextValue = next?.kind === 'punctuation' ? next.value : null
        const prevValue = prev?.kind === 'punctuation' ? prev.value : null
        if (defParamDepth > 0 && nextValue !== '.' && prevValue !== '.') {
          if (!(nextValue === '(' && /^[A-Z]/.test(value))) type = 'parameter'
        }
        if (type === 'plain') {
          if (/^[A-Z]/.test(value)) type = 'type'
          else if (nextValue === '(') type = 'function'
          else if (prevValue === '.') type = 'property'
        }
      }
      lineTokens.push({ type, value })
    }
    result.push(lineTokens)
  }
  return result
}

/** Tokenize Python source into logical lines with syntax token categories. */
export function tokenizePython(source: string): SyntaxToken[][] {
  const normalized = source.replace(/\r\n?/g, '\n')
  return classifyLines(lexPython(normalized))
}

/** Highlight Python source line-by-line without emitting line break tokens. */
export function highlightPython(source: string): HighlightedLine[] {
  const lines = tokenizePython(source)
  return lines.map((tokens, index) => ({ number: index + 1, tokens }))
}

/** Tokenize JSON-like source for generic display; falls back to plain lines. */
export function highlightPlain(source: string): HighlightedLine[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  return lines.map((value, index) => ({
    number: index + 1,
    tokens: value === '' ? [] : [{ type: 'plain', value }]
  }))
}

const GENERIC_CONSTANTS = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'NaN',
  'Infinity'
])

const GENERIC_KEYWORDS = new Set([
  'abstract',
  'as',
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'declare',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'finally',
  'for',
  'from',
  'function',
  'get',
  'if',
  'implements',
  'import',
  'in',
  'infer',
  'instanceof',
  'interface',
  'keyof',
  'let',
  'namespace',
  'new',
  'of',
  'private',
  'protected',
  'public',
  'readonly',
  'return',
  'satisfies',
  'set',
  'static',
  'super',
  'switch',
  'throw',
  'try',
  'type',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield'
])

const GENERIC_LANGUAGES = new Set([
  'typescript',
  'ts',
  'tsx',
  'javascript',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'jsonc',
  'css',
  'scss',
  'sh',
  'bash',
  'yaml',
  'yml',
  'html',
  'xml'
])

/** Lightweight C-like/JSON tokenizer used for non-Python reviewed source files. */
export function highlightGeneric(source: string): HighlightedLine[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const result: HighlightedLine[] = []
  let inBlockComment = false
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]
    const tokens: SyntaxToken[] = []
    let i = 0
    let previousWord: string | null = null
    let previousSignificant = ''
    const push = (type: SyntaxTokenType, value: string): void => {
      if (value) tokens.push({ type, value })
    }
    while (i < line.length) {
      const ch = line[i]
      if (inBlockComment) {
        const end = line.indexOf('*/', i)
        if (end < 0) {
          push('comment', line.slice(i))
          i = line.length
          break
        }
        push('comment', line.slice(i, end + 2))
        i = end + 2
        inBlockComment = false
        continue
      }
      if (ch === '/' && line[i + 1] === '/') {
        push('comment', line.slice(i))
        break
      }
      if (ch === '/' && line[i + 1] === '*') {
        const end = line.indexOf('*/', i + 2)
        if (end < 0) {
          push('comment', line.slice(i))
          inBlockComment = true
          break
        }
        push('comment', line.slice(i, end + 2))
        i = end + 2
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        const quote = ch
        let j = i + 1
        while (j < line.length) {
          if (line[j] === '\\') {
            j += 2
            continue
          }
          if (line[j] === quote) {
            j += 1
            break
          }
          j += 1
        }
        push('string', line.slice(i, j))
        i = j
        previousSignificant = quote
        previousWord = null
        continue
      }
      if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(line[i + 1] ?? ''))) {
        let j = i + 1
        while (j < line.length && /[0-9A-Za-z_.]/.test(line[j])) j += 1
        push('number', line.slice(i, j))
        i = j
        previousSignificant = '0'
        previousWord = null
        continue
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1
        while (j < line.length && /[A-Za-z0-9_$]/.test(line[j])) j += 1
        const word = line.slice(i, j)
        let type: SyntaxTokenType = 'plain'
        if (GENERIC_KEYWORDS.has(word)) type = 'keyword'
        else if (GENERIC_CONSTANTS.has(word)) type = 'constant'
        else {
          let k = j
          while (k < line.length && /\s/.test(line[k])) k += 1
          if (line[k] === '(') type = 'function'
          else if (
            previousWord === 'class' ||
            previousWord === 'interface' ||
            previousWord === 'type' ||
            previousWord === 'enum' ||
            previousWord === 'new'
          ) {
            type = 'class'
          } else if (/^[A-Z]/.test(word)) type = 'type'
          else if (previousSignificant === '.') type = 'property'
        }
        push(type, word)
        previousWord = word
        previousSignificant = word[word.length - 1] ?? ''
        i = j
        continue
      }
      if (/[{}()\[\];,.]/.test(ch)) {
        push('punctuation', ch)
        previousSignificant = ch
        previousWord = null
        i += 1
        continue
      }
      if (/[+\-*/%=!<>&|^~?:]/.test(ch)) {
        push('operator', ch)
        previousSignificant = ch
        previousWord = null
        i += 1
        continue
      }
      let j = i + 1
      while (j < line.length && /\s/.test(line[j])) j += 1
      if (j > i) {
        push('plain', line.slice(i, j))
        i = j
      } else {
        push('plain', ch)
        previousSignificant = ch
        previousWord = null
        i += 1
      }
    }
    result.push({ number: lineIndex + 1, tokens })
  }
  return result
}

export function highlightSource(source: string, language: string): HighlightedLine[] {
  const normalized = language.trim().toLowerCase()
  if (normalized === 'python' || normalized === 'py') return highlightPython(source)
  if (GENERIC_LANGUAGES.has(normalized)) return highlightGeneric(source)
  return highlightPlain(source)
}

/** Convert a CSS fontStyle token list into React CSS properties. */
export function fontStyleToCss(fontStyle: string): {
  fontStyle?: 'italic'
  fontWeight?: 'bold'
  textDecoration?: 'underline'
} {
  const parts = fontStyle.split(/\s+/).filter(Boolean)
  const style: { fontStyle?: 'italic'; fontWeight?: 'bold'; textDecoration?: 'underline' } = {}
  if (parts.includes('italic')) style.fontStyle = 'italic'
  if (parts.includes('bold')) style.fontWeight = 'bold'
  if (parts.includes('underline')) style.textDecoration = 'underline'
  return style
}

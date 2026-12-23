import { describe, expect, it } from 'vitest'
import {
  BUILTIN_CODE_THEMES,
  fontStyleToCss,
  getBuiltinCodeTheme,
  highlightSource,
  parseJsonc,
  parseVsCodeTheme,
  stripJsonComments,
  tokenizePython
} from '../../src/shared/code-theme'

describe('VS Code theme parsing', () => {
  it('parses JSONC with line/block comments and trailing commas', () => {
    const raw = parseJsonc(`{
      // theme comment
      "name": "JSONC Theme",
      /* block */
      "type": "dark",
      "colors": { "editor.background": "#010203", },
      "tokenColors": [
        { "scope": "comment", "settings": { "foreground": "#112233", "fontStyle": "italic" }, },
      ],
    }`) as Record<string, unknown>
    expect(raw.name).toBe('JSONC Theme')
    expect(stripJsonComments('{"a": "// not comment"}')).toBe('{"a": "// not comment"}')
  })

  it('normalizes VS Code colors and tokenColors scope matching', () => {
    const theme = parseVsCodeTheme(
      {
        name: 'My Theme',
        type: 'dark',
        colors: {
          'editor.background': '#102030',
          'editor.foreground': '#fafafa',
          'editor.lineHighlightBackground': '#20304080',
          'editorLineNumber.foreground': '#778899'
        },
        tokenColors: [
          { scope: 'comment', settings: { foreground: '#ff8800', fontStyle: 'italic' } },
          { scope: ['keyword.control', 'keyword.operator'], settings: { foreground: '#00ff99', fontStyle: 'bold' } },
          { scope: 'string.quoted', settings: { foreground: '#ff0000' } },
          { scope: 'entity.name.function', settings: { foreground: '#00aaff' } },
          { scope: 'constant.numeric', settings: { foreground: '#aabbcc' } }
        ]
      },
      { id: 'custom' }
    )
    expect(theme.id).toBe('custom')
    expect(theme.name).toBe('My Theme')
    expect(theme.type).toBe('dark')
    expect(theme.colors.background).toBe('#102030')
    expect(theme.colors.foreground).toBe('#fafafa')
    expect(theme.colors.lineHighlight).toBe('rgba(32, 48, 64, 0.502)')
    expect(theme.colors.lineNumber).toBe('#778899')
    expect(theme.tokenStyles.comment).toEqual({ color: '#ff8800', fontStyle: 'italic' })
    // More specific `keyword.control` rule wins over generic fallback rules.
    expect(theme.tokenStyles.keyword).toEqual({ color: '#00ff99', fontStyle: 'bold' })
    expect(theme.tokenStyles.string).toEqual({ color: '#ff0000', fontStyle: theme.tokenStyles.string.fontStyle })
    expect(theme.tokenStyles.function.color).toBe('#00aaff')
    expect(theme.tokenStyles.number.color).toBe('#aabbcc')
    // Unspecified token categories fall back to the dark+ palette.
    expect(theme.tokenStyles.class.color).toBe('#4ec9b0')
  })

  it('accepts the object-form tokenColors and light inference from background', () => {
    const theme = parseVsCodeTheme({
      name: 'Object Colors',
      colors: { 'editor.background': '#ffffff' },
      tokenColors: {
        'comment, punctuation.definition.comment': { foreground: '#008800' },
        'keyword': '#0000ff'
      }
    })
    expect(theme.type).toBe('light')
    expect(theme.colors.background).toBe('#ffffff')
    expect(theme.tokenStyles.comment.color).toBe('#008800')
    expect(theme.tokenStyles.keyword.color).toBe('#0000ff')
  })

  it('supports 3/4/6/8 digit hex values and rejects invalid theme roots', () => {
    const theme = parseVsCodeTheme({
      name: 'Short',
      colors: { 'editor.background': '#123', 'editor.foreground': '#abc8' },
      tokenColors: [{ scope: 'comment', settings: { foreground: '#f0a' } }]
    })
    expect(theme.colors.background).toBe('#112233')
    expect(theme.colors.foreground).toBe('rgba(170, 187, 204, 0.533)')
    expect(theme.tokenStyles.comment.color).toBe('#ff00aa')
    expect(() => parseVsCodeTheme(null)).toThrow(/JSON 物件/)
    expect(() => parseVsCodeTheme([])).toThrow(/JSON 物件/)
  })

  it('ships built-in Dark+ and Light+ themes and maps font styles to CSS', () => {
    expect(BUILTIN_CODE_THEMES.map((theme) => theme.id)).toEqual(['vscode-dark-plus', 'vscode-light-plus'])
    expect(getBuiltinCodeTheme('vscode-light-plus')?.type).toBe('light')
    expect(getBuiltinCodeTheme('missing')).toBeUndefined()
    expect(fontStyleToCss('italic bold underline')).toEqual({
      fontStyle: 'italic',
      fontWeight: 'bold',
      textDecoration: 'underline'
    })
    expect(fontStyleToCss('')).toEqual({})
  })
})

describe('Python syntax tokenizer', () => {
  const source = `"""Model docstring"""\n\nimport torch\nimport torch.nn as nn\n\n\n@torch.no_grad()\nclass Demo(nn.Module):\n    """A demo."""\n\n    def __init__(self, n_classes: int = 2) -> None:\n        super().__init__()\n        self.head = nn.Linear(16, n_classes)  # output layer\n\n    def forward(self, x: torch.Tensor) -> torch.Tensor:\n        value = 0x10 + 3.5e-2\n        return self.head(x)\n`

  function flatten() {
    return tokenizePython(source).flat()
  }

  it('classifies comments, strings, keywords, decorators, classes, functions, params and self', () => {
    const tokens = flatten()
    const find = (value: string) => tokens.find((token) => token.value === value)
    expect(find('"""Model docstring"""')?.type).toBe('string')
    expect(find('import')?.type).toBe('keyword')
    expect(find('@torch.no_grad')?.type).toBe('decorator')
    expect(find('Demo')?.type).toBe('class')
    expect(find('__init__')?.type).toBe('function')
    expect(find('forward')?.type).toBe('function')
    expect(find('self')?.type).toBe('self')
    expect(find('n_classes')?.type).toBe('parameter')
    expect(find('x')?.type).toBe('parameter')
    expect(find('super')?.type).toBe('builtin')
    expect(find('None')?.type).toBe('constant')
    expect(find('# output layer')?.type).toBe('comment')
    expect(find('0x10')?.type).toBe('number')
    expect(find('3.5e-2')?.type).toBe('number')
    expect(find('=')?.type).toBe('operator')
    expect(find('(')?.type).toBe('punctuation')
    expect(find('Linear')?.type).toBe('type')
    expect(find('torch')?.type).toBe('plain')
  })

  it('highlights multi-line triple-quoted strings and tracks line numbers', () => {
    const lines = highlightSource('def f():\n    """line1\n    line2"""\n    return 1\n', 'python')
    expect(lines).toHaveLength(5)
    expect(lines.map((line) => line.number)).toEqual([1, 2, 3, 4, 5])
    expect(lines[1]?.tokens.some((token) => token.type === 'string')).toBe(true)
    expect(lines[2]?.tokens.some((token) => token.type === 'string')).toBe(true)
    const plain = highlightSource('a\nb', 'text')
    expect(plain[0]?.tokens).toEqual([{ type: 'plain', value: 'a' }])
  })

  it('highlights C-like review code with comments, keywords, strings and numbers', () => {
    const lines = highlightSource(
      "// montage preview\nexport const n = 42\nconst s = 'x'\nfunction f() {}",
      'typescript'
    )
    const tokens = lines.flatMap((line) => line.tokens)
    expect(tokens.some((token) => token.type === 'comment' && token.value.includes('montage'))).toBe(true)
    expect(tokens.some((token) => token.type === 'keyword' && token.value === 'export')).toBe(true)
    expect(tokens.some((token) => token.type === 'string' && token.value === "'x'")).toBe(true)
    expect(tokens.some((token) => token.type === 'number' && token.value === '42')).toBe(true)
    expect(tokens.some((token) => token.type === 'function' && token.value === 'f')).toBe(true)
  })
})

import { useMemo } from 'react'
import { fontStyleToCss, highlightSource } from '../../../shared/code-theme'
import { activePyTorchTheme, usePyTorchStore } from '../store/pytorch-store'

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

function languageForFile(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return 'text'
  return LANGUAGE_BY_EXTENSION[name.slice(dot).toLowerCase()] ?? 'text'
}

export function AcceptanceItemCode({
  name,
  content
}: {
  name: string
  content: string
}): React.JSX.Element {
  const themeId = usePyTorchStore((s) => s.themeId)
  const importedTheme = usePyTorchStore((s) => s.importedTheme)
  const theme = activePyTorchTheme({ themeId, importedTheme })
  const language = languageForFile(name)
  const highlighted = useMemo(() => highlightSource(content, language), [content, language])
  return (
    <pre
      className="acceptance-item-code"
      tabIndex={0}
      aria-label={`${name} 內容`}
      data-theme={theme.id}
      data-language={language}
      style={{ color: theme.colors.foreground, backgroundColor: theme.colors.background }}
    >
      <code>
        {highlighted.map((line) => (
          <span key={line.number} className="acceptance-code-line" data-line-number={line.number}>
            <span className="acceptance-code-line-number" aria-hidden="true">
              {line.number}
            </span>
            <span className="acceptance-code-line-content">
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
          </span>
        ))}
      </code>
    </pre>
  )
}

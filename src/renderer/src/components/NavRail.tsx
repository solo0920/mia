import type { ModuleId } from '../../../shared/types'
import { useAppStore } from '../store/app-store'

export const NAV_MODULES: Array<{ id: ModuleId; label: string }> = [
  { id: 'home', label: '首頁' },
  { id: 'dicom', label: 'DICOM' },
  { id: 'pacs', label: 'PACS' },
  { id: 'eeg', label: 'EEG' },
  { id: 'settings', label: '設定' }
]

function ModuleIcon({ id }: { id: ModuleId }): React.JSX.Element {
  const common = {
    width: 20,
    height: 20,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true
  }
  switch (id) {
    case 'home':
      return (
        <svg {...common}>
          <path d="M3 10.5 12 3l9 7.5" />
          <path d="M5 9.5V21h14V9.5" />
          <path d="M9.5 21v-6h5v6" />
        </svg>
      )
    case 'dicom':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="12" cy="12" r="4" />
          <path d="M7 8h.01M17 16h.01" />
        </svg>
      )
    case 'pacs':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="7" height="7" rx="1" />
          <rect x="14" y="4" width="7" height="7" rx="1" />
          <rect x="3" y="15" width="18" height="5" rx="1" />
          <path d="M6.5 7.5h0M17.5 7.5h0" />
        </svg>
      )
    case 'eeg':
      return (
        <svg {...common}>
          <path d="M3 12h3l2-6 4 12 3-9 2 3h4" />
        </svg>
      )
    case 'settings':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
        </svg>
      )
  }
}

export function NavRail(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const setActiveModule = useAppStore((s) => s.setActiveModule)

  const select = (id: ModuleId): void => {
    setActiveModule(id)
  }

  return (
    <nav className="nav-rail" aria-label="模組導覽">
      {NAV_MODULES.map((module) => {
        const active = activeModule === module.id
        return (
          <button
            key={module.id}
            type="button"
            className={`nav-button${active ? ' active' : ''}`}
            aria-label={module.label}
            aria-current={active ? 'page' : undefined}
            onClick={() => select(module.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                e.preventDefault()
                select(module.id)
              }
            }}
          >
            <ModuleIcon id={module.id} />
            <span className="nav-label">{module.label}</span>
          </button>
        )
      })}
    </nav>
  )
}

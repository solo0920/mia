import { useEffect, useMemo, useRef, useState } from 'react'
import type { ProjectDoc } from '../../../shared/types'
import {
  buildSearchEntries,
  SEARCH_KIND_LABELS,
  searchEntries,
  type SearchEntry
} from '../lib/global-search'
import { getMia } from '../lib/mia'
import { useAppStore } from '../store/app-store'
import { useDicomStore } from '../store/dicom-store'
import { openEegForViewing } from '../store/eeg-workbench-store'
import { useLayoutStore } from '../store/layout-store'
import { useReviewWorkspaceStore } from '../store/review-workspace-store'
import { useUpdateStore } from '../store/update-store'

export function GlobalSearch(): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [docs, setDocs] = useState<ProjectDoc[]>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const mia = getMia()
    if (!mia) return
    let active = true
    void mia.app
      .listProjectDocs()
      .then((res) => {
        if (active && res.ok) setDocs(res.data)
      })
      .catch(() => {
        /* docs search is best-effort */
      })
    return () => {
      active = false
    }
  }, [])

  const entries = useMemo(() => buildSearchEntries(docs), [docs])
  const results = useMemo(() => searchEntries(entries, query), [entries, query])

  useEffect(() => {
    setActiveIndex(0)
  }, [query, open])

  useEffect(() => {
    if (!open) return
    if (results.length === 0) {
      if (activeIndex !== 0) setActiveIndex(0)
      return
    }
    if (activeIndex >= results.length) setActiveIndex(results.length - 1)
  }, [open, results.length, activeIndex])

  const execute = (entry: SearchEntry): void => {
    const app = useAppStore.getState()
    const action = entry.action
    if (action.type === 'navigate') {
      if (action.moduleId === 'openspec' && action.openspecTab) {
        useReviewWorkspaceStore.getState().setActiveTab(action.openspecTab)
      }
      app.setActiveModule(action.moduleId)
    } else if (action.type === 'settings') {
      app.setSettingsCategory(action.category)
      app.setActiveModule('settings')
    } else if (action.type === 'command') {
      switch (action.command) {
        case 'open-dicom-files':
          app.setActiveModule('dicom')
          void useDicomStore.getState().importViaDialog('files')
          break
        case 'open-dicom-folder':
          app.setActiveModule('dicom')
          void useDicomStore.getState().importViaDialog('folder')
          break
        case 'open-eeg-file':
          void openEegForViewing({ kind: 'dialog' })
          break
        case 'toggle-side-pane':
          useLayoutStore.getState().toggleSidePane()
          break
        case 'toggle-devtools': {
          const mia = getMia()
          if (mia) {
            void mia.devtools
              .toggle()
              .then((res) => {
                if (!res.ok) app.pushToast('error', res.error.message)
              })
              .catch(() => {})
          }
          break
        }
        case 'reload':
          window.location.reload()
          break
        case 'check-update':
          void useUpdateStore.getState().openCheck()
          break
        case 'show-about':
          app.setAboutOpen(true)
          break
      }
    } else if (action.type === 'open-doc') {
      const mia = getMia()
      if (!mia) {
        app.pushToast('error', '無法開啟專案文件')
      } else {
        void mia.app
          .openProjectDoc(action.path)
          .then((res) => {
            if (res.ok) app.pushToast('success', `已開啟 ${entry.title}`)
            else app.pushToast('error', res.error.message || '無法開啟專案文件')
          })
          .catch((err: unknown) => {
            app.pushToast('error', err instanceof Error ? err.message : '無法開啟專案文件')
          })
      }
    }
    setQuery('')
    setOpen(false)
    inputRef.current?.blur()
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setOpen(true)
      if (results.length > 0) setActiveIndex((index) => (index + 1) % results.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setOpen(true)
      if (results.length > 0) setActiveIndex((index) => (index - 1 + results.length) % results.length)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const entry = results[activeIndex]
      if (entry) execute(entry)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      if (open) {
        setOpen(false)
      } else {
        setQuery('')
        inputRef.current?.blur()
      }
    }
  }

  return (
    <div
      ref={rootRef}
      className="top-search"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false)
      }}
      onMouseLeave={() => setOpen(false)}
    >
      <div className="top-search-field">
        <svg
          className="top-search-icon"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          className="top-search-input"
          aria-label="全域搜尋"
          aria-expanded={open}
          aria-controls="global-search-results"
          aria-autocomplete="list"
          aria-activedescendant={
            open && results[activeIndex] ? `global-search-option-${activeIndex}` : undefined
          }
          placeholder="搜尋功能、設定、頁面或專案文件…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
        />
        {query ? (
          <button
            type="button"
            className="top-search-clear"
            aria-label="清除搜尋"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setQuery('')
              inputRef.current?.focus()
            }}
          >
            ×
          </button>
        ) : null}
      </div>
      {open ? (
        <ul id="global-search-results" className="top-search-results" role="listbox" aria-label="搜尋結果">
          {results.length === 0 ? (
            <li className="top-search-empty" role="presentation">
              找不到符合的結果
            </li>
          ) : (
            results.map((entry, index) => (
              <li
                key={entry.id}
                id={`global-search-option-${index}`}
                role="option"
                aria-selected={index === activeIndex}
                className="top-search-option"
                onMouseEnter={() => setActiveIndex(index)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => execute(entry)}
              >
                <span className="top-search-option-head">
                  <span className={`top-search-kind top-search-kind-${entry.kind}`}>
                    {SEARCH_KIND_LABELS[entry.kind]}
                  </span>
                  <span className="top-search-title">{entry.title}</span>
                </span>
                <span className="top-search-subtitle">{entry.subtitle}</span>
              </li>
            ))
          )}
        </ul>
      ) : null}
    </div>
  )
}

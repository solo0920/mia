import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect } from 'vitest'
import { App } from '../../../src/renderer/src/App'
import { useAppStore } from '../../../src/renderer/src/store/app-store'
import { useLayoutStore } from '../../../src/renderer/src/store/layout-store'

/** Render the full App and wait for bridge hydration + layout application. */
export async function renderHydratedApp() {
  const utils = render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  await waitFor(() => expect(useLayoutStore.getState().hydrated).toBe(true))
  return utils
}

/** Navigate using the nav rail button with the given accessible name. */
export function clickNav(name: string): void {
  const nav = screen.getByRole('navigation', { name: '模組導覽' })
  const buttons = Array.from(nav.querySelectorAll('button'))
  const target = buttons.find((b) => b.getAttribute('aria-label') === name)
  if (!target) throw new Error(`nav button not found: ${name}`)
  fireEvent.click(target)
}

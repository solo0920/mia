import { create } from 'zustand'
import type { SettingsSnapshot } from '../../../shared/types'
import { EEG_WINDOW_MAX, EEG_WINDOW_MIN, PACS_TIMEOUT_MAX, PACS_TIMEOUT_MIN } from '../../../shared/validation'

export interface SavedFormValues {
  pythonPath: string | null
  pacsTimeoutMs: number
  eegDefaultWindowSec: number
}

export interface SettingsFormState {
  pythonPath: string
  pacsTimeoutMs: string
  eegDefaultWindowSec: string
  saved: SavedFormValues
  setField(field: 'pythonPath' | 'pacsTimeoutMs' | 'eegDefaultWindowSec', value: string): void
  loadFromSnapshot(snapshot: SettingsSnapshot): void
  resetGeneral(): void
  resetPythonPath(): void
}

const DEFAULT_SAVED: SavedFormValues = {
  pythonPath: null,
  pacsTimeoutMs: 10000,
  eegDefaultWindowSec: 10
}

function fieldsFromSaved(saved: SavedFormValues): Pick<SettingsFormState, 'pythonPath' | 'pacsTimeoutMs' | 'eegDefaultWindowSec'> {
  return {
    pythonPath: saved.pythonPath ?? '',
    pacsTimeoutMs: String(saved.pacsTimeoutMs),
    eegDefaultWindowSec: String(saved.eegDefaultWindowSec)
  }
}

export const useSettingsFormStore = create<SettingsFormState>((set, get) => ({
  ...fieldsFromSaved(DEFAULT_SAVED),
  saved: { ...DEFAULT_SAVED },

  setField(field, value) {
    set({ [field]: value } as Partial<SettingsFormState>)
  },

  loadFromSnapshot(snapshot) {
    const saved: SavedFormValues = {
      pythonPath: snapshot.settings.pythonPath,
      pacsTimeoutMs: snapshot.settings.pacsTimeoutMs,
      eegDefaultWindowSec: snapshot.settings.eegDefaultWindowSec
    }
    set({ saved, ...fieldsFromSaved(saved) })
  },

  resetGeneral() {
    const { saved } = get()
    set({ pacsTimeoutMs: String(saved.pacsTimeoutMs), eegDefaultWindowSec: String(saved.eegDefaultWindowSec) })
  },

  resetPythonPath() {
    const { saved } = get()
    set({ pythonPath: saved.pythonPath ?? '' })
  }
}))

export interface GeneralFieldErrors {
  pacsTimeoutMs?: string
  eegDefaultWindowSec?: string
}

export function parseGeneralDraft(draft: {
  pacsTimeoutMs: string
  eegDefaultWindowSec: string
}): { values: { pacsTimeoutMs: number; eegDefaultWindowSec: number }; errors: GeneralFieldErrors } {
  const errors: GeneralFieldErrors = {}
  const timeoutRaw = draft.pacsTimeoutMs.trim()
  const timeout = Number(timeoutRaw)
  if (timeoutRaw === '' || !Number.isFinite(timeout) || !Number.isInteger(timeout) || timeout < PACS_TIMEOUT_MIN || timeout > PACS_TIMEOUT_MAX) {
    errors.pacsTimeoutMs = `PACS 逾時必須是 ${PACS_TIMEOUT_MIN}–${PACS_TIMEOUT_MAX} 之間的整數（毫秒）`
  }
  const windowRaw = draft.eegDefaultWindowSec.trim()
  const windowSec = Number(windowRaw)
  if (windowRaw === '' || !Number.isFinite(windowSec) || windowSec < EEG_WINDOW_MIN || windowSec > EEG_WINDOW_MAX) {
    errors.eegDefaultWindowSec = `EEG 預設時間視窗必須介於 ${EEG_WINDOW_MIN}–${EEG_WINDOW_MAX} 秒`
  }
  return {
    values: {
      pacsTimeoutMs: Number.isFinite(timeout) ? timeout : Number.NaN,
      eegDefaultWindowSec: Number.isFinite(windowSec) ? windowSec : Number.NaN
    },
    errors
  }
}

export function isGeneralDirty(state: Pick<SettingsFormState, 'pacsTimeoutMs' | 'eegDefaultWindowSec' | 'saved'>): boolean {
  return (
    state.pacsTimeoutMs.trim() !== String(state.saved.pacsTimeoutMs) ||
    state.eegDefaultWindowSec.trim() !== String(state.saved.eegDefaultWindowSec)
  )
}

export function isPythonDirty(state: Pick<SettingsFormState, 'pythonPath' | 'saved'>): boolean {
  const current = state.pythonPath.trim() === '' ? null : state.pythonPath.trim()
  return current !== state.saved.pythonPath
}

export function resetSettingsFormForTests(): void {
  useSettingsFormStore.setState({ ...fieldsFromSaved(DEFAULT_SAVED), saved: { ...DEFAULT_SAVED } })
}

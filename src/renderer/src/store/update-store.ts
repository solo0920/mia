import { create } from 'zustand'
import { fieldErrorsFromError } from '../../../shared/errors'
import type { UpdateFeedConfig, UpdateState } from '../../../shared/types'
import { validateUpdateFeedUrl } from '../../../shared/validation'
import { getMia } from '../lib/mia'
import { useAppStore } from './app-store'

export interface UpdateStoreState {
  state: UpdateState | null
  dialogOpen: boolean
  feedDraft: string
  feedError: string | null
  savingFeed: boolean
  acting: boolean
  setState(next: UpdateState): void
  loadState(): Promise<void>
  setDialogOpen(open: boolean): void
  closeDialog(): void
  openCheck(): Promise<void>
  check(): Promise<void>
  checkOnStartup(): Promise<void>
  download(): Promise<void>
  install(): Promise<void>
  openDownloaded(): Promise<void>
  setFeedDraft(value: string): void
  saveFeedUrl(): Promise<void>
}

let updateSubscription: (() => void) | null = null

function autoOpen(status: UpdateState['status']): boolean {
  return (
    status === 'checking' ||
    status === 'up-to-date' ||
    status === 'available' ||
    status === 'downloaded' ||
    status === 'error'
  )
}

function syntheticErrorState(message: string, previous: UpdateState | null): UpdateState {
  const currentVersion = previous?.currentVersion ?? useAppStore.getState().appInfo?.version ?? ''
  return {
    status: 'error',
    currentVersion,
    platform: previous?.platform ?? '',
    arch: previous?.arch ?? '',
    error: { stage: 'check', message },
    feed: previous?.feed ?? { feedUrl: null, source: 'none' }
  }
}

export const useUpdateStore = create<UpdateStoreState>((set, get) => ({
  state: null,
  dialogOpen: false,
  feedDraft: '',
  feedError: null,
  savingFeed: false,
  acting: false,

  setState(next) {
    const shouldOpen = autoOpen(next.status)
    const previousFeed = get().state?.feed ?? null
    const feedChanged =
      next.feed.feedUrl !== (previousFeed?.feedUrl ?? null) ||
      next.feed.source !== (previousFeed?.source ?? 'none')
    set((current) => {
      const patch: Partial<UpdateStoreState> = {
        state: next,
        ...(shouldOpen ? { dialogOpen: true } : {})
      }
      if (feedChanged && !current.savingFeed) patch.feedDraft = next.feed.feedUrl ?? ''
      return patch
    })
  },

  async loadState() {
    const mia = getMia()
    if (!mia) return
    try {
      const res = await mia.update.getState()
      if (res.ok) {
        set({ state: res.data, feedDraft: res.data.feed.feedUrl ?? '' })
      }
    } catch {
      /* ignore initialization failures */
    }
  },

  setDialogOpen(open) {
    set({ dialogOpen: open })
  },

  closeDialog() {
    set({ dialogOpen: false })
  },

  async openCheck() {
    set({ dialogOpen: true, feedError: null })
    await get().check()
  },

  async check() {
    const mia = getMia()
    if (!mia) return
    set({ dialogOpen: true, feedError: null })
    try {
      const res = await mia.update.check()
      if (res.ok) get().setState(res.data)
      else get().setState(syntheticErrorState(res.error.message, get().state))
    } catch (err) {
      get().setState(
        syntheticErrorState(err instanceof Error ? err.message : String(err), get().state)
      )
    }
  },

  async checkOnStartup() {
    const mia = getMia()
    if (!mia) return
    try {
      const res = await mia.update.checkOnStartup()
      if (!res.ok) return
      const data = res.data
      if (data.status === 'available') {
        // Startup prompts only when a newer version exists.
        set({ state: data, dialogOpen: true })
      } else {
        // Up-to-date / error / idle are recorded silently without opening the dialog.
        set({ state: data })
      }
    } catch {
      /* startup checks never interrupt the user */
    }
  },

  async download() {
    const mia = getMia()
    if (!mia || get().acting) return
    set({ acting: true })
    try {
      const res = await mia.update.download()
      if (res.ok) get().setState(res.data)
      else get().setState(syntheticErrorState(res.error.message, get().state))
    } catch (err) {
      get().setState(
        syntheticErrorState(err instanceof Error ? err.message : String(err), get().state)
      )
    } finally {
      set({ acting: false })
    }
  },

  async install() {
    const mia = getMia()
    if (!mia) return
    set({ acting: true })
    try {
      const res = await mia.update.install()
      if (res.ok) get().setState(res.data)
      else get().setState(syntheticErrorState(res.error.message, get().state))
    } catch (err) {
      get().setState(
        syntheticErrorState(err instanceof Error ? err.message : String(err), get().state)
      )
    } finally {
      set({ acting: false })
    }
  },

  async openDownloaded() {
    const mia = getMia()
    if (!mia) return
    const res = await mia.update.openDownloaded()
    if (!res.ok) useAppStore.getState().pushToast('error', res.error.message)
  },

  setFeedDraft(value) {
    set({ feedDraft: value, feedError: null })
  },

  async saveFeedUrl() {
    const mia = getMia()
    if (!mia || get().savingFeed) return
    const validation = validateUpdateFeedUrl(get().feedDraft)
    if (!validation.ok) {
      set({ feedError: validation.errors[0]?.message ?? '更新來源 URL 格式無效' })
      return
    }
    set({ savingFeed: true, feedError: null })
    try {
      const res = await mia.update.setFeedUrl(get().feedDraft)
      if (!res.ok) {
        const fieldMessage = fieldErrorsFromError(res.error)[0]?.message
        set({ savingFeed: false, feedError: fieldMessage ?? res.error.message })
        return
      }
      const config: UpdateFeedConfig = res.data
      const previous = get().state
      set({
        savingFeed: false,
        feedDraft: config.feedUrl ?? '',
        feedError: null,
        ...(previous
          ? { state: { ...previous, status: 'idle', feed: config }, dialogOpen: true }
          : {})
      })
      await get().check()
    } catch (err) {
      set({
        savingFeed: false,
        feedError: err instanceof Error ? err.message : String(err)
      })
    }
  }
}))

/** Subscribe once to main-process update state events. Returns an unsubscribe fn. */
export function initUpdateStore(): () => void {
  const mia = getMia()
  if (!mia) return () => {}
  if (updateSubscription) return () => {}
  let active = true
  const off = mia.update.onStateChanged((state) => {
    if (active) useUpdateStore.getState().setState(state)
  })
  updateSubscription = off
  void (async () => {
    await useUpdateStore.getState().loadState()
    await useUpdateStore.getState().checkOnStartup()
  })()
  return () => {
    active = false
    if (updateSubscription === off) updateSubscription = null
    try {
      off()
    } catch {
      /* ignore */
    }
  }
}

export function resetUpdateStoreForTests(): void {
  if (updateSubscription) {
    try {
      updateSubscription()
    } catch {
      /* ignore */
    }
    updateSubscription = null
  }
  useUpdateStore.setState({
    state: null,
    dialogOpen: false,
    feedDraft: '',
    feedError: null,
    savingFeed: false,
    acting: false
  })
}

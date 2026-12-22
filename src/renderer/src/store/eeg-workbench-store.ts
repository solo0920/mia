import { create } from 'zustand'
import { getMia } from '../lib/mia'
import { useAppStore } from './app-store'
import { useEegStore } from './eeg-store'

export type EegWorkbenchTab = 'file-viewer' | 'live-stream'
export type EegFileViewerMode = 'waveform' | 'analysis'

export interface OpenEegForViewingRequest {
  kind?: 'dialog' | 'paths' | 'path' | 'file' | 'fileId' | 'loaded' | string
  type?: string
  paths?: string[]
  fileId?: string
}

export interface EegWorkbenchState {
  tab: EegWorkbenchTab
  fileViewerMode: EegFileViewerMode
  openCompletionSeq: number
  setTab(tab: EegWorkbenchTab): void
  showFileViewer(): void
  showLiveStream(): void
  setFileViewerMode(mode: EegFileViewerMode): void
  resetFileViewerToWaveform(): void
  openEegForViewing(request: OpenEegForViewingRequest): Promise<boolean>
}

const initialState = () => ({
  tab: 'file-viewer' as EegWorkbenchTab,
  fileViewerMode: 'waveform' as EegFileViewerMode,
  openCompletionSeq: 0
})

function completeOpen(): void {
  const workbench = useEegWorkbenchStore.getState()
  useEegWorkbenchStore.setState({
    tab: 'file-viewer',
    fileViewerMode: 'waveform',
    openCompletionSeq: workbench.openCompletionSeq + 1
  })
  if (useAppStore.getState().activeModule !== 'eeg') {
    useAppStore.getState().setActiveModule('eeg')
  }
}

export const useEegWorkbenchStore = create<EegWorkbenchState>((set) => ({
  ...initialState(),

  setTab(tab) {
    set({ tab })
  },

  showFileViewer() {
    set({ tab: 'file-viewer' })
  },

  showLiveStream() {
    set({ tab: 'live-stream' })
  },

  setFileViewerMode(mode) {
    set({ fileViewerMode: mode })
  },

  resetFileViewerToWaveform() {
    set({ fileViewerMode: 'waveform' })
  },

  async openEegForViewing(request) {
    const mia = getMia()
    if (!mia) return false
    const eeg = useEegStore.getState()

    if (typeof request.fileId === 'string') {
      const file = eeg.files.find((item) => item.fileId === request.fileId)
      if (!file) return false
      useEegStore.getState().selectFile(request.fileId)
      completeOpen()
      return true
    }

    if (Array.isArray(request.paths)) {
      let succeeded = false
      let lastFailure: string | null = null
      for (const path of request.paths) {
        if (path.trim() === '') continue
        const ok = await useEegStore.getState().loadPath(path)
        if (ok) {
          succeeded = true
        } else {
          lastFailure = useEegStore.getState().openError ?? '無法開啟 EEG 檔案'
        }
      }
      if (!succeeded) return false
      if (lastFailure !== null) {
        useEegStore.setState({ openError: lastFailure })
      }
      completeOpen()
      return true
    }

    const res = await mia.eeg.pickFile()
    if (!res.ok) {
      useEegStore.setState({ openError: res.error.message })
      return false
    }
    if (!res.data || !res.data.path) return false
    const ok = await useEegStore.getState().loadPath(res.data.path)
    if (!ok) return false
    completeOpen()
    return true
  }
}))

export async function openEegForViewing(request: OpenEegForViewingRequest): Promise<boolean> {
  return useEegWorkbenchStore.getState().openEegForViewing(request)
}

export function resetEegWorkbenchStoreForTests(): void {
  useEegWorkbenchStore.setState(initialState())
}

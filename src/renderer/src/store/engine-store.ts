import { create } from 'zustand'
import type { EngineStatus } from '../../../shared/types'

export const ENGINE_STATE_LABELS: Record<EngineStatus['state'], string> = {
  'not-started': '未啟動',
  starting: '啟動中',
  ready: '就緒',
  restarting: '重新連線中',
  unavailable: '不可用'
}

export const ENGINE_SOURCE_LABELS: Record<NonNullable<EngineStatus['resolvedFrom']>, string> = {
  setting: '應用程式設定',
  env: '環境變數 MIA_PYTHON',
  bundled: '封裝內建 Python runtime',
  '.venv': '專案 .venv',
  path: '系統 PATH'
}

export interface EngineStoreState {
  status: EngineStatus
  setStatus(status: EngineStatus): void
}

export const useEngineStore = create<EngineStoreState>((set) => ({
  status: { state: 'not-started' },
  setStatus(status) {
    set({ status })
  }
}))

export function resetEngineStoreForTests(): void {
  useEngineStore.setState({ status: { state: 'not-started' } })
}

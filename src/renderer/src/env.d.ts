/// <reference types="vite/client" />
import type { MiaApi } from '../../shared/types'

declare global {
  interface Window {
    mia: MiaApi
  }
}

export {}

import type { WritApi } from '../../shared/ipc'

declare global {
  interface Window {
    writ: WritApi
  }
}

export {}

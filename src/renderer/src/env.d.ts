import type { SkilldeckApi } from '../../shared/ipc'

declare global {
  interface Window {
    skilldeck: SkilldeckApi
  }
}

export {}

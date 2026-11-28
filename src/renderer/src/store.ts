import { create } from 'zustand'
import type {
  AppBootstrap,
  AppConfig,
  OpencodeStatus,
  ProjectSummary,
  SkillScope,
  SkillSourceInfo,
  SkillSummary
} from '../../shared/types'

export type View =
  | { name: 'skills' }
  | { name: 'skill'; key: string }
  | { name: 'projects' }
  | { name: 'project'; id: string }
  | { name: 'settings' }

export interface SkillsFilter {
  query: string
  scope: 'all' | SkillScope
  onlyWarnings: boolean
}

export interface ToastMessage {
  id: string
  message: string
  tone: 'info' | 'success' | 'error' | 'warning'
}

interface AppState {
  ready: boolean
  loading: boolean
  error: string | null
  boot: AppBootstrap | null
  config: AppConfig | null
  projects: ProjectSummary[]
  skills: SkillSummary[]
  sources: SkillSourceInfo[]
  opencode: OpencodeStatus | null
  view: View
  skillsFilter: SkillsFilter
  skillsScrollTop: number
  toasts: ToastMessage[]
  load(): Promise<void>
  refreshSkills(): Promise<void>
  refreshProjects(): Promise<void>
  setView(view: View): void
  openProject(id: string): void
  openSkill(key: string): void
  closeSkill(): void
  setSkillsFilter(patch: Partial<SkillsFilter>): void
  setSkillsScrollTop(value: number): void
  notify(message: string, tone?: ToastMessage['tone']): void
  dismissToast(id: string): void
  setConfig(config: AppConfig): void
}

export const useAppStore = create<AppState>((set, get) => ({
  ready: false,
  loading: true,
  error: null,
  boot: null,
  config: null,
  projects: [],
  skills: [],
  sources: [],
  opencode: null,
  view: { name: 'skills' },
  skillsFilter: { query: '', scope: 'all', onlyWarnings: false },
  skillsScrollTop: 0,
  toasts: [],

  async load() {
    set({ loading: true, error: null })
    try {
      const boot = await window.skilldeck.app.bootstrap()
      set({
        boot,
        config: boot.config,
        projects: boot.projects,
        skills: boot.skills,
        sources: boot.sources,
        opencode: boot.opencode,
        loading: false,
        ready: true
      })
    } catch (error) {
      set({
        loading: false,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  },

  async refreshSkills() {
    try {
      const result = await window.skilldeck.skills.scan()
      set({ skills: result.skills, sources: result.sources })
    } catch (error) {
      get().notify(error instanceof Error ? error.message : String(error), 'error')
    }
  },

  async refreshProjects() {
    try {
      const projects = await window.skilldeck.projects.list()
      set({ projects })
      await get().refreshSkills()
    } catch (error) {
      get().notify(error instanceof Error ? error.message : String(error), 'error')
    }
  },

  setView(view) {
    set({ view })
  },

  openProject(id) {
    set({ view: { name: 'project', id } })
    void window.skilldeck.projects.touch(id).catch(() => undefined)
  },

  openSkill(key) {
    set({ view: { name: 'skill', key } })
  },

  closeSkill() {
    set({ view: { name: 'skills' } })
  },

  setSkillsFilter(patch) {
    set({ skillsFilter: { ...get().skillsFilter, ...patch } })
  },

  setSkillsScrollTop(value) {
    set({ skillsScrollTop: value })
  },

  notify(message, tone = 'info') {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    set({ toasts: [...get().toasts, { id, message, tone }] })
    setTimeout(() => get().dismissToast(id), 4500)
  },

  dismissToast(id) {
    set({ toasts: get().toasts.filter((toast) => toast.id !== id) })
  },

  setConfig(config) {
    set({ config })
  }
}))

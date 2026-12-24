import { create } from 'zustand'
import type {
  AppBootstrap,
  AppConfig,
  InjectionStatus,
  OpencodeStatus,
  ProjectSummary,
  RegistryPluginSummary,
  SkillScope,
  SkillSourceInfo,
  SkillSummary,
  UsageOverview
} from '../../shared/types'
import { pushHistory, stepHistory, viewKey, type View } from '../../shared/navigation'

export type { View }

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
  registryPlugins: RegistryPluginSummary[]
  injection: InjectionStatus | null
  opencode: OpencodeStatus | null
  opencodeError: string | null
  view: View
  history: View[]
  historyIndex: number
  skillsFilter: SkillsFilter
  skillsScrollTop: number
  skillsSelectedKey: string | null
  navigationGuard: (() => boolean) | null
  usageBySkillId: Record<string, number>
  usageLastUsedBySkillId: Record<string, number>
  usageLastMaintainedBySkillId: Record<string, number>
  usageTotal: number
  usageLoading: boolean
  usageLoadedAt: number
  toasts: ToastMessage[]
  load(): Promise<void>
  refreshSkills(): Promise<void>
  refreshConfig(): Promise<void>
  refreshProjects(): Promise<void>
  refreshOpencode(): Promise<void>
  refreshUsage(force?: boolean): Promise<void>
  applyUsage(overview: UsageOverview): void
  clearUsage(): void
  navigate(view: View): void
  setView(view: View): void
  backTo(view: View): void
  goBack(): boolean
  goForward(): boolean
  openProject(id: string): void
  openSkill(key: string, tab?: 'usage' | 'review'): void
  closeSkill(): void
  setSkillsFilter(patch: Partial<SkillsFilter>): void
  setSkillsScrollTop(value: number): void
  setSkillsSelectedKey(key: string | null): void
  setNavigationGuard(guard: (() => boolean) | null): void
  notify(message: string, tone?: ToastMessage['tone']): void
  dismissToast(id: string): void
  setConfig(config: AppConfig): void
  setInjection(injection: InjectionStatus | null): void
}

let skillsRequestSeq = 0
let configRequestSeq = 0

function canNavigate(get: () => AppState): boolean {
  const guard = get().navigationGuard
  return guard ? guard() : true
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
  registryPlugins: [],
  injection: null,
  opencode: null,
  opencodeError: null,
  view: { name: 'skills' },
  history: [{ name: 'skills' }],
  historyIndex: 0,
  skillsFilter: { query: '', scope: 'all', onlyWarnings: false },
  skillsScrollTop: 0,
  skillsSelectedKey: null,
  navigationGuard: null,
  usageBySkillId: {},
  usageLastUsedBySkillId: {},
  usageLastMaintainedBySkillId: {},
  usageTotal: 0,
  usageLoading: false,
  usageLoadedAt: 0,
  toasts: [],

  async load() {
    set({ loading: true, error: null })
    try {
      const boot = await window.writ.app.bootstrap()
      set({
        boot,
        config: boot.config,
        projects: boot.projects,
        skills: boot.skills,
        sources: boot.sources,
        registryPlugins: boot.registryPlugins ?? [],
        injection: boot.injection ?? null,
        opencode: boot.opencode,
        opencodeError: boot.opencodeError ?? null,
        loading: false,
        ready: true
      })
      if (boot.injection?.restartRequired) {
        get().notify('注入插件已更新，请到“默认技能”或设置页重启 OpenCode 服务后生效', 'warning')
      }
    } catch (error) {
      set({
        loading: false,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  },

  async refreshSkills() {
    const seq = ++skillsRequestSeq
    try {
      const [result, injection] = await Promise.all([
        window.writ.skills.scan(),
        window.writ.injection.status().catch(() => get().injection)
      ])
      if (seq !== skillsRequestSeq) return
      set({
        skills: result.skills,
        sources: result.sources,
        registryPlugins: result.registryPlugins ?? [],
        injection: injection ?? null,
        opencodeError: result.opencodeError ?? null
      })
    } catch (error) {
      if (seq !== skillsRequestSeq) return
      const message = error instanceof Error ? error.message : String(error)
      set({ opencodeError: message })
      get().notify(message, 'error')
    }
  },

  async refreshConfig() {
    const seq = ++configRequestSeq
    try {
      const config = await window.writ.settings.get()
      if (seq !== configRequestSeq) return
      set({ config })
    } catch {
      // 配置刷新失败保留上次快照；下一事件或手动刷新重试。
    }
  },

  async refreshProjects() {
    try {
      const projects = await window.writ.projects.list()
      set({ projects })
      await get().refreshSkills()
    } catch (error) {
      get().notify(error instanceof Error ? error.message : String(error), 'error')
    }
  },

  async refreshOpencode() {
    try {
      const status = await window.writ.settings.opencodeStatus(false)
      set({ opencode: status })
    } catch {
      // Status is informational.
    }
  },

  async refreshUsage(force = false) {
    if (get().usageLoading) return
    if (!force && get().usageLoadedAt && Date.now() - get().usageLoadedAt < 15_000) return
    set({ usageLoading: true })
    try {
      if (force) await window.writ.usage.scan({ force: true })
      const overview: UsageOverview = await window.writ.usage.overview()
      get().applyUsage(overview)
    } catch {
      set({ usageLoading: false })
    }
  },

  applyUsage(overview) {
    const counts: Record<string, number> = {}
    const lastUsed: Record<string, number> = {}
    const lastMaintained: Record<string, number> = {}
    for (const skill of overview.skills) {
      const value = skill.useEpisodes ?? skill.calls
      if (value > 0) counts[skill.skillId] = value
      if (skill.lastUsedAt) lastUsed[skill.skillId] = skill.lastUsedAt
      if (skill.lastMaintainedAt) lastMaintained[skill.skillId] = skill.lastMaintainedAt
    }
    const total = overview.totals.useEpisodes ?? overview.totals.calls
    set({
      usageBySkillId: counts,
      usageLastUsedBySkillId: lastUsed,
      usageLastMaintainedBySkillId: lastMaintained,
      usageTotal: total,
      usageLoadedAt: Date.now(),
      usageLoading: false
    })
  },

  clearUsage() {
    set({
      usageBySkillId: {},
      usageLastUsedBySkillId: {},
      usageLastMaintainedBySkillId: {},
      usageTotal: 0,
      usageLoadedAt: 0,
      usageLoading: false
    })
  },

  navigate(view) {
    if (!canNavigate(get)) return
    const current = get()
    if (current.view && viewKey(current.view) === viewKey(view)) {
      set({ view })
      return
    }
    const next = pushHistory(current.history, current.historyIndex, view)
    if (next.history === current.history && next.historyIndex === current.historyIndex) return
    set({ history: next.history, historyIndex: next.historyIndex, view })
  },

  setView(view) {
    get().navigate(view)
  },

  backTo(view) {
    if (!canNavigate(get)) return
    const { history, historyIndex } = get()
    const previous = history[historyIndex - 1]
    if (previous && viewKey(previous) === viewKey(view)) {
      set({ historyIndex: historyIndex - 1, view: previous })
      return
    }
    const next = pushHistory(history, historyIndex, view)
    if (next.history === history && next.historyIndex === historyIndex) return
    set({ history: next.history, historyIndex: next.historyIndex, view })
  },

  goBack() {
    if (!canNavigate(get)) return false
    const step = stepHistory(get().history, get().historyIndex, -1)
    if (!step) return false
    set({ historyIndex: step.historyIndex, view: step.view })
    return true
  },

  goForward() {
    if (!canNavigate(get)) return false
    const step = stepHistory(get().history, get().historyIndex, 1)
    if (!step) return false
    set({ historyIndex: step.historyIndex, view: step.view })
    return true
  },

  openProject(id) {
    get().navigate({ name: 'project', id })
    const stamp = new Date().toISOString()
    set((state) => ({
      projects: state.projects.map((project) =>
        project.id === id ? { ...project, lastOpenedAt: stamp } : project
      )
    }))
    void window.writ.projects.touch(id).catch(() => undefined)
  },

  openSkill(key, tab) {
    get().navigate(tab ? { name: 'skill', key, tab } : { name: 'skill', key })
  },

  closeSkill() {
    get().backTo({ name: 'skills' })
  },

  setSkillsFilter(patch) {
    set({ skillsFilter: { ...get().skillsFilter, ...patch } })
  },

  setSkillsScrollTop(value) {
    set({ skillsScrollTop: value })
  },

  setSkillsSelectedKey(key) {
    set({ skillsSelectedKey: key })
  },

  setNavigationGuard(guard) {
    set({ navigationGuard: guard })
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
  },

  setInjection(injection) {
    set({ injection })
  }
}))

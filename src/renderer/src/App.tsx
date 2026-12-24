import { useCallback, useEffect, useRef, type ReactNode } from 'react'
import {
  Activity,
  BarChart3,
  Boxes,
  ChevronLeft,
  ChevronRight,
  Database,
  FolderKanban,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  Sparkles
} from 'lucide-react'
import { useAppStore } from './store'
import { SkillsPage } from './pages/SkillsPage'
import { PavilionsPage } from './pages/PavilionsPage'
import { SkillDetailPage } from './pages/SkillDetailPage'
import { ProjectsPage } from './pages/ProjectsPage'
import { ProjectPage } from './pages/ProjectPage'
import { DefaultSkillsPage } from './pages/DefaultSkillsPage'
import { UsagePage } from './pages/UsagePage'
import { DataPage } from './pages/DataPage'
import { ResourcesPage } from './pages/ResourcesPage'
import { SettingsPage } from './pages/SettingsPage'
import { IconButton, ToastHost } from './components/ui'
import { cn } from './lib/format'
import { applyAppearance } from './lib/appearance'
import { APP_VERSION } from '../../shared/version'

function Sidebar(): ReactNode {
  const view = useAppStore((state) => state.view)
  const projects = useAppStore((state) => state.projects)
  const skills = useAppStore((state) => state.skills)
  const opencode = useAppStore((state) => state.opencode)
  const injection = useAppStore((state) => state.injection)
  const usageTotal = useAppStore((state) => state.usageTotal)
  const setView = useAppStore((state) => state.setView)
  const openProject = useAppStore((state) => state.openProject)
  const goBack = useAppStore((state) => state.goBack)
  const goForward = useAppStore((state) => state.goForward)
  const canGoBack = useAppStore((state) => state.historyIndex > 0)
  const canGoForward = useAppStore((state) => state.historyIndex < state.history.length - 1)
  const activeProjectId = view.name === 'project' ? view.id : null
  const recentProjects = [...projects].sort((a, b) => {
    const aTime = a.lastOpenedAt ? Date.parse(a.lastOpenedAt) || 0 : 0
    const bTime = b.lastOpenedAt ? Date.parse(b.lastOpenedAt) || 0 : 0
    if (aTime !== bTime) return bTime - aTime
    return a.name.localeCompare(b.name, 'zh-CN')
  })

  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-mark">羽</div>
        <div>
          <div className="brand-title">羽书</div>
          <div className="brand-subtitle">OpenCode 技能与项目管理</div>
        </div>
      </div>

      <div className="flex items-center gap-1 px-2">
        <IconButton label="返回 (Alt+←)" onClick={() => void goBack()} disabled={!canGoBack}>
          <ChevronLeft />
        </IconButton>
        <IconButton label="前进 (Alt+→)" onClick={() => void goForward()} disabled={!canGoForward}>
          <ChevronRight />
        </IconButton>
      </div>

      <div className="nav-group">
        <div className="nav-label">工作区</div>
        <button
          type="button"
          className={cn('nav-item', (view.name === 'skills' || view.name === 'skill') && 'active')}
          onClick={() => setView({ name: 'skills' })}
          title="技能矩阵 (Ctrl+1)"
        >
          <Boxes />
          <span>技能矩阵</span>
          <span className="nav-count">{skills.length}</span>
        </button>
        <button
          type="button"
          className={cn('nav-item', view.name === 'pavilions' && 'active')}
          onClick={() => setView({ name: 'pavilions' })}
          title="五阁 (Ctrl+8)"
        >
          <Sparkles />
          <span>五阁</span>
        </button>
        <button
          type="button"
          className={cn('nav-item', (view.name === 'projects' || view.name === 'project') && 'active')}
          onClick={() => setView({ name: 'projects' })}
          title="项目 (Ctrl+2)"
        >
          <FolderKanban />
          <span>项目</span>
          <span className="nav-count">{projects.length}</span>
        </button>
        <button
          type="button"
          className={cn('nav-item', view.name === 'defaults' && 'active')}
          onClick={() => setView({ name: 'defaults' })}
          title="默认技能 (Ctrl+7)"
        >
          <SlidersHorizontal />
          <span>默认技能</span>
          {injection?.restartRequired ? (
            <span className="nav-count" title="注入插件已更新，需要重启 OpenCode 服务">
              !
            </span>
          ) : null}
        </button>
        <button
          type="button"
          className={cn('nav-item', view.name === 'usage' && 'active')}
          onClick={() => setView({ name: 'usage' })}
          title="用量统计 (Ctrl+4)"
        >
          <BarChart3 />
          <span>用量统计</span>
          {usageTotal > 0 ? <span className="nav-count">{usageTotal}</span> : null}
        </button>
        <button
          type="button"
          className={cn('nav-item', view.name === 'data' && 'active')}
          onClick={() => setView({ name: 'data' })}
          title="数据管理 (Ctrl+5)"
        >
          <Database />
          <span>数据管理</span>
        </button>
        <button
          type="button"
          className={cn('nav-item', view.name === 'resources' && 'active')}
          onClick={() => setView({ name: 'resources' })}
          title="资源 (Ctrl+6)"
        >
          <Activity />
          <span>资源</span>
        </button>
        <button
          type="button"
          className={cn('nav-item', view.name === 'settings' && 'active')}
          onClick={() => setView({ name: 'settings' })}
          title="设置 (Ctrl+3 / Ctrl+,)"
        >
          <Settings />
          <span>设置</span>
        </button>
      </div>

      {projects.length ? (
        <div className="nav-group">
          <div className="nav-label">最近项目</div>
          {recentProjects.slice(0, 6).map((project) => (
            <button
              key={project.id}
              type="button"
              className={cn('nav-item', activeProjectId === project.id && 'active')}
              onClick={() => openProject(project.id)}
              title={project.path}
            >
              <Sparkles />
              <span className="truncate">{project.name}</span>
              {!project.exists ? <span className="nav-count text-[var(--red)]">!</span> : null}
            </button>
          ))}
        </div>
      ) : null}

      <div className="sidebar-footer">
        <div className="status-line">
          <span
            className={cn(
              'status-dot',
              opencode?.installed && opencode.serviceRunning ? 'online' : opencode?.installed ? '' : 'error'
            )}
          />
          <span className="truncate">
            OpenCode{' '}
            {opencode?.error === '正在检测 OpenCode'
              ? '检测中'
              : (opencode?.version ?? (opencode?.installed ? '未连接' : '未安装'))}
          </span>
        </div>
        <div className="px-2 text-[10px] leading-relaxed text-[var(--muted-2)]">
          本地优先 · 无遥测
          <br />
          v{APP_VERSION}
        </div>
      </div>
    </aside>
  )
}

export default function App(): ReactNode {
  const ready = useAppStore((state) => state.ready)
  const loading = useAppStore((state) => state.loading)
  const error = useAppStore((state) => state.error)
  const view = useAppStore((state) => state.view)
  const config = useAppStore((state) => state.config)
  const load = useAppStore((state) => state.load)
  const setView = useAppStore((state) => state.setView)
  const goBack = useAppStore((state) => state.goBack)
  const goForward = useAppStore((state) => state.goForward)
  const refreshSkills = useAppStore((state) => state.refreshSkills)
  const refreshProjects = useAppStore((state) => state.refreshProjects)
  const refreshConfig = useAppStore((state) => state.refreshConfig)
  const refreshOpencode = useAppStore((state) => state.refreshOpencode)
  const refreshUsage = useAppStore((state) => state.refreshUsage)
  const lastHistoryNav = useRef(0)
  const navigateHistory = useCallback(
    (direction: 'back' | 'forward') => {
      const now = Date.now()
      if (now - lastHistoryNav.current < 300) return
      lastHistoryNav.current = now
      if (direction === 'back') void goBack()
      else void goForward()
    },
    [goBack, goForward]
  )

  const initialAppearanceApplied = useRef(false)

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!config || initialAppearanceApplied.current) return
    initialAppearanceApplied.current = true
    applyAppearance(config.ui.appearance)
  }, [config])

  useEffect(() => {
    const offSkills = window.writ.events.onSkillsChanged(() => scheduleRefresh())
    // 事件在一次文件变化中会成对触发；合并刷新避免重复全量扫描并保留检索序号防旧覆盖新。
    let lastRefreshAt = 0
    let refreshTimer: number | null = null
    const scheduleRefresh = () => {
      const now = Date.now()
      const wait = Math.max(0, 120 - (now - lastRefreshAt))
      if (refreshTimer != null) return
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null
        lastRefreshAt = Date.now()
        void refreshConfig()
        // refreshProjects 内部会刷新技能，避免同一次文件事件并发两次全量扫描。
        void refreshProjects()
      }, wait)
    }
    const offProjects = window.writ.events.onProjectsChanged(() => scheduleRefresh())
    const offUsage = window.writ.events.onUsageChanged(() => {
      void refreshUsage()
    })
    const offOpencode = window.writ.events.onOpencodeChanged(() => {
      void refreshOpencode()
    })
    return () => {
      if (refreshTimer != null) window.clearTimeout(refreshTimer)
      offSkills()
      offProjects()
      offUsage()
      offOpencode()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const offBack = window.writ.events.onNavigateBack(() => navigateHistory('back'))
    const offForward = window.writ.events.onNavigateForward(() => navigateHistory('forward'))
    return () => {
      offBack()
      offForward()
    }
  }, [navigateHistory])

  useEffect(() => {
    const isSideButton = (event: MouseEvent) => event.button === 3 || event.button === 4

    const onMouseDown = (event: MouseEvent) => {
      if (!isSideButton(event)) return
      event.preventDefault()
      event.stopPropagation()
    }

    const onMouseUp = (event: MouseEvent) => {
      if (!isSideButton(event)) return
      event.preventDefault()
      event.stopPropagation()
      if (document.querySelector('.modal-backdrop')) return
      navigateHistory(event.button === 3 ? 'back' : 'forward')
    }

    const onAuxClick = (event: MouseEvent) => {
      if (!isSideButton(event)) return
      event.preventDefault()
      event.stopPropagation()
      if (document.querySelector('.modal-backdrop')) return
      navigateHistory(event.button === 3 ? 'back' : 'forward')
    }

    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('mouseup', onMouseUp, true)
    window.addEventListener('auxclick', onAuxClick, true)
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('mouseup', onMouseUp, true)
      window.removeEventListener('auxclick', onAuxClick, true)
    }
  }, [navigateHistory])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === 'F5' ||
        ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'r')
      ) {
        event.preventDefault()
        void refreshSkills()
        return
      }

      if (document.querySelector('.modal-backdrop')) return

      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
      ) {
        const target = event.target as HTMLElement | null
        if (target?.closest('.cm-editor')) return
        event.preventDefault()
        navigateHistory(event.key === 'ArrowLeft' ? 'back' : 'forward')
        return
      }

      if (event.ctrlKey || event.metaKey) {
        if (!event.shiftKey && !event.altKey && event.key === '1') {
          event.preventDefault()
          setView({ name: 'skills' })
          return
        }
        if (!event.shiftKey && !event.altKey && event.key === '2') {
          event.preventDefault()
          setView({ name: 'projects' })
          return
        }
        if (!event.shiftKey && !event.altKey && event.key === '3') {
          event.preventDefault()
          setView({ name: 'settings' })
          return
        }
        if (!event.shiftKey && !event.altKey && event.key === '4') {
          event.preventDefault()
          setView({ name: 'usage' })
          return
        }
        if (!event.shiftKey && !event.altKey && event.key === '5') {
          event.preventDefault()
          setView({ name: 'data' })
          return
        }
        if (!event.shiftKey && !event.altKey && event.key === '6') {
          event.preventDefault()
          setView({ name: 'resources' })
          return
        }
        if (!event.shiftKey && !event.altKey && event.key === '7') {
          event.preventDefault()
          setView({ name: 'defaults' })
          return
        }
        if (!event.shiftKey && !event.altKey && event.key === '8') {
          event.preventDefault()
          setView({ name: 'pavilions' })
          return
        }
        if (!event.shiftKey && !event.altKey && event.key === ',') {
          event.preventDefault()
          setView({ name: 'settings' })
          return
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [navigateHistory, refreshSkills, setView])

  if (!ready) {
    return (
      <>
        <div className="app-backdrop" aria-hidden="true" />
        <div className="app-shell">
          <Sidebar />
          <main className="main">
            <div className="loading-screen">
              {loading ? (
                <>
                  <div className="brand-mark" style={{ width: 52, height: 52, fontSize: 20 }}>
                    羽
                  </div>
                  <span className="spinner" />
                  <div>正在扫描技能与项目…</div>
                </>
              ) : (
                <>
                  <div className="text-[var(--red)]">启动失败</div>
                  <div className="max-w-[640px] text-center text-[12px] text-[var(--muted)]">{error}</div>
                  <button type="button" className="btn btn-primary" onClick={() => void load()}>
                    <RefreshCw size={15} /> 重试
                  </button>
                </>
              )}
            </div>
          </main>
          <ToastHost />
        </div>
      </>
    )
  }

  return (
    <>
      <div className="app-backdrop" aria-hidden="true" />
      <div className="app-shell">
        <Sidebar />
        <main className="main">
          {view.name === 'skills' ? <SkillsPage /> : null}
          {view.name === 'pavilions' ? <PavilionsPage /> : null}
          {view.name === 'skill' ? <SkillDetailPage skillKey={view.key} initialTab={view.tab} /> : null}
          {view.name === 'projects' ? <ProjectsPage /> : null}
          {view.name === 'project' ? <ProjectPage projectId={view.id} /> : null}
          {view.name === 'defaults' ? <DefaultSkillsPage /> : null}
          {view.name === 'usage' ? <UsagePage /> : null}
          {view.name === 'data' ? <DataPage /> : null}
          {view.name === 'resources' ? <ResourcesPage /> : null}
          {view.name === 'settings' ? <SettingsPage /> : null}
        </main>
        <ToastHost />
      </div>
    </>
  )
}

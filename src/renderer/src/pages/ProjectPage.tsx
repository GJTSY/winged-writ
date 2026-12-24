import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { LayoutGroup } from 'motion/react'
import {
  AlertTriangle,
  ChevronLeft,
  FolderOpen,
  ListChecks,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2
} from 'lucide-react'
import { createTwoFilesPatch } from 'diff'
import type {
  ActivationStatus,
  ProjectIntro,
  ProjectOverview,
  ProjectSummary,
  ProjectType,
  SkillSummary
} from '../../../shared/types'
import { useAppStore } from '../store'
import {
  Badge,
  Button,
  Callout,
  EmptyState,
  Field,
  Modal,
  ProgressBar,
  Stat,
  Tabs
} from '../components/ui'
import { SkillCard } from '../components/SkillCard'
import { SkillDetailPanel } from '../components/SkillDetailPanel'
import { AutoRulesPanel } from '../components/AutoRulesPanel'
import { IntroView } from '../components/IntroView'
import { IntroEditor } from '../components/IntroEditor'
import {
  CleanProjectDialog,
  MissingProjectNotice,
  MoveProjectDialog,
  RelocateProjectDialog,
  RemoveProjectDialog,
  RenameProjectDialog
} from '../components/ProjectDialogs'
import { cardColumns, focusCardAt, nextCardIndex, type CardDirection } from '../lib/card-nav'
import {
  introCompleteness,
  projectTypeOptions
} from '../lib/intro'
import {
  formatDate,
  projectTypeLabel,
  syncStateLabel,
  syncStateTone
} from '../lib/format'

type ProjectTab = 'overview' | 'skills' | 'settings'

const LARGE_LIST_THRESHOLD = 60

function isActiveSkill(skill: SkillSummary, activeIds: string[]): boolean {
  return activeIds.includes(skill.id)
}

export function ProjectPage({ projectId }: { projectId: string }): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const refreshProjects = useAppStore((state) => state.refreshProjects)
  const backTo = useAppStore((state) => state.backTo)
  const usageBySkillId = useAppStore((state) => state.usageBySkillId)
  const opencodeError = useAppStore((state) => state.opencodeError)
  const [overview, setOverview] = useState<ProjectOverview | null>(null)
  const overviewRef = useRef<ProjectOverview | null>(null)
  overviewRef.current = overview
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<ProjectTab>('overview')
  const [activeIds, setActiveIds] = useState<string[]>([])
  const [syncing, setSyncing] = useState(false)
  const [verifying, setVerifying] = useState<'static' | 'deep' | null>(null)
  const [focusedSkillKey, setFocusedSkillKey] = useState<string | null>(null)
  const [detailSkillKey, setDetailSkillKey] = useState<string | null>(null)
  const [detailDirty, setDetailDirty] = useState(false)
  const [editorOpen, setEditorOpen] = useState(false)
  const [editorIntro, setEditorIntro] = useState<ProjectIntro | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewDiff, setPreviewDiff] = useState('')
  const [previewTarget, setPreviewTarget] = useState('')
  const [missingSummary, setMissingSummary] = useState<ProjectSummary | null>(null)
  const [renameOpen, setRenameOpen] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [moveOpen, setMoveOpen] = useState(false)
  const [relocateOpen, setRelocateOpen] = useState(false)
  const [cleanOpen, setCleanOpen] = useState(false)
  const savedIdsRef = useRef<string | null>(null)
  const activeIdsRef = useRef<string[]>([])
  const syncingRef = useRef(false)
  const projectIdRef = useRef(projectId)
  const mountedRef = useRef(true)
  const loadSeqRef = useRef(0)
  const syncSeqRef = useRef(0)
  const syncQueueRef = useRef<Promise<void>>(Promise.resolve())
  const syncTimerRef = useRef<number | null>(null)
  const detailSkillKeyRef = useRef<string | null>(detailSkillKey)
  const detailDirtyRef = useRef(detailDirty)
  const sortedSkillsRef = useRef<SkillSummary[]>([])
  detailSkillKeyRef.current = detailSkillKey
  detailDirtyRef.current = detailDirty
  const [settingsForm, setSettingsForm] = useState({
    projectType: 'real' as ProjectType,
    syncEnabled: true,
    injectIntro: true
  })

  const applyActiveIds = (ids: string[]) => {
    activeIdsRef.current = ids
    setActiveIds(ids)
  }

  const enqueueSync = (
    pid: string,
    ids: string[],
    options: { source: 'auto' | 'manual'; needsSave: boolean }
  ): Promise<void> => {
    const seq = ++syncSeqRef.current
    const sentSignature = JSON.stringify([...ids].sort())
    const recordSaved = (savedProject: { activeSkillIds: string[] }) => {
      const savedSignature = JSON.stringify([...savedProject.activeSkillIds].sort())
      savedIdsRef.current = savedSignature
      if (
        savedSignature !== sentSignature &&
        JSON.stringify([...activeIdsRef.current].sort()) === sentSignature
      ) {
        applyActiveIds(savedProject.activeSkillIds)
      }
    }
    if (mountedRef.current && projectIdRef.current === pid) {
      syncingRef.current = true
      setSyncing(true)
    }
    const run = async () => {
      try {
        if (options.source === 'manual') {
          if (options.needsSave) {
            const savedProject = await window.writ.projects.skillsSet(pid, {
              activeSkillIds: ids,
              sync: false
            })
            if (seq === syncSeqRef.current && mountedRef.current && projectIdRef.current === pid) {
              recordSaved(savedProject)
            }
          }
          const status = await window.writ.projects.sync(pid)
          if (seq === syncSeqRef.current && mountedRef.current && projectIdRef.current === pid) {
            setOverview((prev) => (prev ? { ...prev, activation: status } : prev))
            notify(
              status.state === 'synced' ? '项目注入配置已同步' : status.message || '同步完成',
              'success'
            )
          }
        } else {
          const savedProject = await window.writ.projects.skillsSet(pid, {
            activeSkillIds: ids,
            sync: true
          })
          if (seq === syncSeqRef.current && mountedRef.current && projectIdRef.current === pid) {
            recordSaved(savedProject)
          }
          const next = await window.writ.projects.overview(pid)
          if (seq === syncSeqRef.current && mountedRef.current && projectIdRef.current === pid) {
            setOverview((prev) =>
              prev
                ? {
                    ...prev,
                    activeSkillIds: next.activeSkillIds,
                    activation: next.activation,
                    project: next.project
                  }
                : next
            )
          }
        }
      } catch (error) {
        if (seq === syncSeqRef.current) {
          notify(error instanceof Error ? error.message : String(error), 'error')
        }
      } finally {
        if (seq === syncSeqRef.current && mountedRef.current && projectIdRef.current === pid) {
          syncingRef.current = false
          setSyncing(false)
        }
      }
    }
    const task = syncQueueRef.current.catch(() => undefined).then(run)
    syncQueueRef.current = task.catch(() => undefined)
    return task
  }

  const flushPendingFor = (pid: string): Promise<void> | null => {
    if (syncTimerRef.current != null) {
      window.clearTimeout(syncTimerRef.current)
      syncTimerRef.current = null
    }
    if (savedIdsRef.current === null) return null
    const ids = [...activeIdsRef.current]
    const signature = JSON.stringify([...ids].sort())
    if (signature === savedIdsRef.current) return null
    return enqueueSync(pid, ids, { source: 'auto', needsSave: true })
  }

  const load = async (targetProjectId = projectId) => {
    // 切到别的项目后，旧闭包不能再递增全局请求序号污染新项目的加载。
    if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError(null)
    setMissingSummary(null)
    try {
      const data = await window.writ.projects.overview(targetProjectId)
      if (seq !== loadSeqRef.current || projectIdRef.current !== targetProjectId) return
      setOverview(data)
      savedIdsRef.current = JSON.stringify([...data.activeSkillIds].sort())
      applyActiveIds(data.activeSkillIds)
      setSettingsForm({
        projectType: data.project.projectType,
        syncEnabled: data.project.syncEnabled,
        injectIntro: data.project.injectIntro
      })
    } catch (err) {
      if (seq !== loadSeqRef.current || projectIdRef.current !== targetProjectId) return
      try {
        const summary = await window.writ.projects.summary(targetProjectId)
        if (seq !== loadSeqRef.current || projectIdRef.current !== targetProjectId) return
        if (summary && (!summary.exists || (summary.pathState && summary.pathState !== 'ok'))) {
          setOverview(null)
          setMissingSummary(summary)
          return
        }
      } catch {
        // Fall through to the regular error state.
      }
      if (seq !== loadSeqRef.current || projectIdRef.current !== targetProjectId) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (seq === loadSeqRef.current && projectIdRef.current === targetProjectId) {
        setLoading(false)
      }
    }
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    projectIdRef.current = projectId
    savedIdsRef.current = null
    activeIdsRef.current = []
    syncingRef.current = false
    setSyncing(false)
    detailSkillKeyRef.current = null
    detailDirtyRef.current = false
    setDetailDirty(false)
    setTab('overview')
    setFocusedSkillKey(null)
    setDetailSkillKey(null)
    setVerifying(null)
    setRenameOpen(false)
    setRemoveOpen(false)
    setMoveOpen(false)
    setRelocateOpen(false)
    setCleanOpen(false)
    setOverview(null)
    setActiveIds([])
    void load(projectId)
    return () => {
      loadSeqRef.current += 1
      void flushPendingFor(projectId)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  useEffect(() => {
    const off = window.writ.events.onProjectsChanged(() => {
      if (syncingRef.current) return
      if (savedIdsRef.current === null) return
      if (JSON.stringify([...activeIdsRef.current].sort()) !== savedIdsRef.current) return
      void load(projectId)
    })
    return off
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  useEffect(() => {
    if (!overview) return
    if (projectIdRef.current !== projectId) return
    const current = JSON.stringify([...activeIds].sort())
    if (savedIdsRef.current === null || current === savedIdsRef.current) return
    const timer = window.setTimeout(() => {
      if (syncTimerRef.current === timer) syncTimerRef.current = null
      if (!mountedRef.current || projectIdRef.current !== projectId) return
      const latest = [...activeIdsRef.current]
      const signature = JSON.stringify([...latest].sort())
      if (savedIdsRef.current === null || signature === savedIdsRef.current) return
      void enqueueSync(projectId, latest, { source: 'auto', needsSave: true })
    }, 700)
    syncTimerRef.current = timer
    return () => {
      window.clearTimeout(timer)
      if (syncTimerRef.current === timer) syncTimerRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIds, overview, projectId])

  const sourceCounts = useMemo(() => {
    const counts = { file: 0, builtin: 0, mcp: 0, plugin: 0 }
    for (const skill of overview?.availableSkills ?? []) {
      if (skill.scope === 'builtin') counts.builtin += 1
      else if (skill.scope === 'mcp') counts.mcp += 1
      else if (skill.scope === 'plugin') counts.plugin += 1
      else counts.file += 1
    }
    return counts
  }, [overview])
  const sortedSkills = useMemo(() => {
    return [...(overview?.availableSkills ?? [])].sort((a, b) => {
      const aActive = isActiveSkill(a, activeIds)
      const bActive = isActiveSkill(b, activeIds)
      if (aActive !== bActive) return aActive ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })
  }, [overview, activeIds])
  const activeCount = activeIds.length
  const injectedIds = overview?.activation.injectedSkillIds ?? activeIds
  const unexpectedVisibleIds =
    overview?.activation.unexpectedVisibleSkillIds ?? overview?.activation.stillVisibleInactiveSkillIds ?? []
  const selectedSkill = detailSkillKey
    ? overview?.availableSkills.find((skill) => skill.key === detailSkillKey)
    : undefined
  const completeness = overview?.intro ? introCompleteness(overview.intro) : 0
  const introHasContent = Boolean(
    overview?.intro &&
      (overview.intro.summary.trim() ||
        overview.intro.techStack.length ||
        overview.intro.features.length ||
        overview.intro.architecture?.trim())
  )

  sortedSkillsRef.current = sortedSkills

  const toggleSkill = useCallback((skill: SkillSummary) => {
    if (overviewRef.current && !overviewRef.current.project.syncEnabled) {
      notify('项目注入管理已关闭：模型回退到全局默认技能集合，请先在项目设置中启用后再切换技能', 'warning')
      return
    }
    const current = activeIdsRef.current
    const next = current.includes(skill.id)
      ? current.filter((id) => id !== skill.id)
      : [...current, skill.id]
    activeIdsRef.current = next
    setActiveIds(next)
  }, [])

  const handleSelectSkill = useCallback((skill: SkillSummary) => {
    setFocusedSkillKey(skill.key)
  }, [])

  const handleMoveSkill = useCallback((skill: SkillSummary, direction: CardDirection) => {
    const list = sortedSkillsRef.current
    const index = list.findIndex((item) => item.key === skill.key)
    if (index < 0) return
    const next = nextCardIndex(index, list.length, cardColumns(), direction)
    if (next == null) return
    setFocusedSkillKey(list[next].key)
    focusCardAt(next)
  }, [])

  const handleShowDetail = useCallback((skill: SkillSummary) => {
    const currentKey = detailSkillKeyRef.current
    const switching = currentKey !== null && currentKey !== skill.key
    if (switching && detailDirtyRef.current) {
      if (!window.confirm('技能详情有未保存的修改，切换技能将丢失，确定继续吗？')) return
      detailDirtyRef.current = false
      setDetailDirty(false)
    }
    detailSkillKeyRef.current = skill.key
    setFocusedSkillKey(skill.key)
    setDetailSkillKey(skill.key)
  }, [])

  const handleCloseDetail = useCallback(() => {
    detailSkillKeyRef.current = null
    setDetailSkillKey(null)
    detailDirtyRef.current = false
    setDetailDirty(false)
  }, [])

  const handleDetailDirtyChange = useCallback((dirty: boolean) => {
    detailDirtyRef.current = dirty
    setDetailDirty(dirty)
  }, [])

  const handleTabChange = (id: string) => {
    const next = id as ProjectTab
    if (next === tab) return
    if (next !== 'skills' && detailDirtyRef.current) {
      if (!window.confirm('技能详情有未保存的修改，切换页签将丢失，确定继续吗？')) return
      detailDirtyRef.current = false
      setDetailDirty(false)
    }
    setTab(next)
  }

  const setAll = (all: boolean) => {
    if (!overviewRef.current?.project.syncEnabled) {
      notify('项目注入管理已关闭：请先在项目设置中启用后再批量切换技能', 'warning')
      return
    }
    applyActiveIds(
      all
        ? [
            ...new Set(
              (overview?.availableSkills ?? [])
                .filter((skill) => skill.available !== false)
                .map((skill) => skill.id)
            )
          ]
        : []
    )
  }

  const applyPreset = async () => {
    const pid = projectId
    if (syncTimerRef.current != null) {
      window.clearTimeout(syncTimerRef.current)
      syncTimerRef.current = null
    }
    syncingRef.current = true
    setSyncing(true)
    try {
      await syncQueueRef.current.catch(() => undefined)
      await window.writ.projects.preset(pid)
      if (!mountedRef.current || projectIdRef.current !== pid) return
      await load(pid)
      if (!mountedRef.current || projectIdRef.current !== pid) return
      notify('已应用项目类型预设', 'success')
    } catch (error) {
      if (mountedRef.current && projectIdRef.current === pid) {
        notify(error instanceof Error ? error.message : String(error), 'error')
      }
    } finally {
      if (mountedRef.current && projectIdRef.current === pid) {
        syncingRef.current = false
        setSyncing(false)
      }
    }
  }

  const syncNow = async () => {
    if (!overview) return
    if (syncTimerRef.current != null) {
      window.clearTimeout(syncTimerRef.current)
      syncTimerRef.current = null
    }
    const ids = [...activeIdsRef.current]
    const signature = JSON.stringify([...ids].sort())
    const needsSave = savedIdsRef.current === null || signature !== savedIdsRef.current
    await enqueueSync(projectId, ids, { source: 'manual', needsSave })
  }

  const verify = async (deep = false) => {
    const pid = projectId
    setVerifying(deep ? 'deep' : 'static')
    try {
      const status = await window.writ.projects.verify(pid, { deep })
      if (!mountedRef.current || projectIdRef.current !== pid) return
      setOverview((prev) => (prev ? { ...prev, activation: status } : prev))
      notify(
        status.state === 'synced'
          ? deep
            ? '深度验证通过：模型仅能看到已注入技能'
            : '注入检查通过'
          : status.message || '验证未通过',
        status.state === 'synced' ? 'success' : 'error'
      )
    } catch (error) {
      if (!mountedRef.current || projectIdRef.current !== pid) return
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      if (mountedRef.current && projectIdRef.current === pid) setVerifying(null)
    }
  }

  const preview = async () => {
    const pid = projectId
    try {
      const result = await window.writ.projects.preview(pid)
      if (!mountedRef.current || projectIdRef.current !== pid) return
      setPreviewTarget(result.targetPath)
      setPreviewDiff(
        createTwoFilesPatch(result.targetPath, result.targetPath, result.before, result.after, 'before', 'after')
      )
      setPreviewOpen(true)
    } catch (error) {
      if (!mountedRef.current || projectIdRef.current !== pid) return
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const refreshProjectSkills = async () => {
    const pid = projectId
    try {
      const result = await window.writ.projects.skillsScan(pid)
      if (!mountedRef.current || projectIdRef.current !== pid) return
      setOverview((prev) => (prev ? { ...prev, availableSkills: result.skills } : prev))
    } catch (error) {
      if (!mountedRef.current || projectIdRef.current !== pid) return
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const openIntroEditor = (seed?: ProjectIntro | null) => {
    setEditorIntro(seed ?? overview?.intro ?? null)
    setEditorOpen(true)
  }

  const detectIntro = async () => {
    const pid = projectId
    try {
      const draft = await window.writ.projects.introDetect(pid)
      if (!mountedRef.current || projectIdRef.current !== pid) return
      openIntroEditor(draft)
      notify('已生成介绍草稿，检查后保存', 'success')
    } catch (error) {
      if (!mountedRef.current || projectIdRef.current !== pid) return
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const saveSettings = async () => {
    const pid = projectId
    try {
      const pending = flushPendingFor(pid)
      if (pending) await pending
      await window.writ.projects.update(pid, settingsForm)
      if (!mountedRef.current || projectIdRef.current !== pid) return
      await load(pid)
      if (!mountedRef.current || projectIdRef.current !== pid) return
      await refreshProjects()
      if (mountedRef.current && projectIdRef.current === pid) {
        notify('项目设置已保存', 'success')
      }
    } catch (error) {
      if (!mountedRef.current || projectIdRef.current !== pid) return
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const handleRemoved = () => {
    void refreshProjects()
    backTo({ name: 'projects' })
  }

  if (loading && !overview) {
    return (
      <div className="page">
        <div className="loading-screen">
          <span className="spinner" />
          <div>读取项目…</div>
        </div>
      </div>
    )
  }

  if (!overview && missingSummary && !loading) {
    const pathMissing = missingSummary.pathState === 'missing' || !missingSummary.exists
    return (
      <div className="page">
        <div className="mb-4 flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => backTo({ name: 'projects' })}>
            <ChevronLeft /> 项目
          </Button>
          <span className="text-[var(--muted-2)]">/</span>
          <span className="truncate text-[12px] text-[var(--muted)]">{missingSummary.name}</span>
        </div>

        <div className="page-header">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="page-eyebrow">Project</div>
              <Badge tone="cyan">{projectTypeLabel(missingSummary.projectType)}</Badge>
              <Badge tone={pathMissing ? 'red' : 'amber'}>{pathMissing ? '路径丢失' : '元数据异常'}</Badge>
            </div>
            <h1 className="page-title">{missingSummary.name}</h1>
            <p className="page-subtitle mono break-all">{missingSummary.path}</p>
          </div>
        </div>

        <div className="flex flex-col gap-4">
          {pathMissing ? (
            <MissingProjectNotice
              name={missingSummary.name}
              onRelocate={() => setRelocateOpen(true)}
            />
          ) : (
            <Callout tone="warning">
              项目目录仍然存在，但其中的 <span className="mono">.writ/project.json</span>{' '}
              缺失、格式错误或与登记信息不一致。为避免误操作，暂不提供移动或清理；请先检查项目元数据，必要时从列表移除后重新导入。
            </Callout>
          )}

          <div className="panel">
            <div className="panel-header">
              <div>
                <div className="panel-title">登记信息</div>
                <div className="panel-subtitle">以下信息来自羽书项目注册表</div>
              </div>
            </div>
            <div className="panel-body flex flex-col gap-2 text-[11px] text-[var(--muted)]">
              <div>
                <div className="text-[var(--muted-2)]">登记路径</div>
                <div className="mono mt-0.5 break-all">{missingSummary.path}</div>
              </div>
              <div className="flex flex-wrap gap-x-6 gap-y-1">
                <span>类型：{projectTypeLabel(missingSummary.projectType)}</span>
                <span>注入技能：{missingSummary.activeSkillCount} 个</span>
                {missingSummary.lastOpenedAt ? <span>最近打开：{formatDate(missingSummary.lastOpenedAt)}</span> : null}
              </div>
            </div>
          </div>

          <div className="actions-row">
            <Button variant="ghost" onClick={() => backTo({ name: 'projects' })}>
              <ChevronLeft /> 返回项目列表
            </Button>
            {pathMissing ? (
              <Button variant="primary" onClick={() => setRelocateOpen(true)}>
                <RefreshCw /> 重新定位…
              </Button>
            ) : null}
            <Button variant="danger" onClick={() => setRemoveOpen(true)}>
              <Trash2 /> 从列表移除
            </Button>
          </div>
        </div>

        <RelocateProjectDialog
          open={relocateOpen}
          project={{
            id: missingSummary.id,
            name: missingSummary.name,
            path: missingSummary.path,
            exists: missingSummary.exists
          }}
          onClose={() => setRelocateOpen(false)}
          onRelocated={() => {
            setRelocateOpen(false)
            void load()
            void refreshProjects()
          }}
        />
        <RemoveProjectDialog
          open={removeOpen}
          project={{ id: missingSummary.id, name: missingSummary.name, exists: pathMissing ? false : true }}
          onClose={() => setRemoveOpen(false)}
          onRemoved={handleRemoved}
        />
      </div>
    )
  }

  if (error || !overview) {
    return (
      <div className="page">
        <EmptyState
          icon={<AlertTriangle />}
          title="无法读取项目"
          description={error ?? '项目不存在'}
          action={
            <Button variant="ghost" onClick={() => backTo({ name: 'projects' })}>
              <ChevronLeft /> 返回项目列表
            </Button>
          }
        />
      </div>
    )
  }

  const activation = overview.activation
  const tabs = [
    { id: 'overview', label: '概览', icon: <Sparkles /> },
    { id: 'skills', label: '技能', icon: <ShieldCheck />, badge: <span className="nav-count">{activeCount}</span> },
    { id: 'settings', label: '设置', icon: <ListChecks /> }
  ]

  return (
    <div className="page">
      <div className="mb-4 flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={() => backTo({ name: 'projects' })}>
          <ChevronLeft /> 项目
        </Button>
        <span className="text-[var(--muted-2)]">/</span>
        <span className="truncate text-[12px] text-[var(--muted)]">{overview.project.name}</span>
      </div>

      <div className="page-header">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="page-eyebrow">Project</div>
            <Badge tone="cyan">{projectTypeLabel(overview.project.projectType)}</Badge>
            <Badge tone={syncStateTone(activation.state)}>{syncStateLabel(activation.state)}</Badge>
            {!overview.project.exists ? <Badge tone="red">路径丢失</Badge> : null}
          </div>
          <h1 className="page-title">{overview.project.name}</h1>
          <p className="page-subtitle mono break-all">{overview.project.path}</p>
        </div>
        <div className="header-actions">
          <Button variant="ghost" size="sm" onClick={() => window.writ.projects.openFolder(overview.project.path)}>
            <FolderOpen /> 打开文件夹
          </Button>
          <Button
            variant="ghost"
            size="sm"
            title="在 PowerShell 中运行 opencode（优先 Windows Terminal）"
            onClick={() => {
              void window.writ.projects.openOpencode(overview.project.path).catch((error) => {
                notify(error instanceof Error ? error.message : String(error), 'error')
              })
            }}
          >
            <Terminal /> 在 OpenCode 打开
          </Button>
          <Button variant="primary" size="sm" onClick={() => openIntroEditor()}>
            <Pencil /> 编辑介绍
          </Button>
        </div>
      </div>

      <div className="mb-5">
        <Tabs tabs={tabs} active={tab} onChange={handleTabChange} />
      </div>

      {overview.introIssues.length ? (
        <div className="mb-4">
          <Callout tone="warning">
            intro.json 有 {overview.introIssues.length} 个校验问题，项目首页可能显示不完整。
          </Callout>
        </div>
      ) : null}

      {tab === 'overview' ? (
        overview.intro && introHasContent ? (
          <IntroView
            intro={overview.intro}
            projectType={overview.project.projectType}
            projectPath={overview.project.path}
            onEdit={() => openIntroEditor()}
          />
        ) : (
          <div className="info-grid">
            <div className="hero">
              <div className="page-eyebrow">Project</div>
              <h1>{overview.project.name}</h1>
              <div className="summary">
                {overview.intro
                  ? '项目介绍还比较空。可以自动识别技术栈生成草稿，也可以手动补充。'
                  : '还没有项目介绍。可以自动识别技术栈生成草稿，也可以手动填写。'}
              </div>
              <div className="mt-5 flex gap-2">
                <Button variant="primary" onClick={() => void detectIntro()}>
                  <Sparkles /> 自动识别生成
                </Button>
                <Button variant="ghost" onClick={() => openIntroEditor()}>
                  <Pencil /> 手动填写
                </Button>
              </div>
              <div className="mt-5 grid grid-cols-2 gap-2 text-[11px] text-[var(--muted)] md:grid-cols-4">
                <div>注入技能：{activeCount} 个</div>
                <div>文件 {sourceCounts.file} · 内置 {sourceCounts.builtin}</div>
                <div>MCP {sourceCounts.mcp} · 插件 {sourceCounts.plugin}</div>
                <div>同步：{syncStateLabel(activation.state)}</div>
              </div>
            </div>
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">项目状态</div>
              </div>
              <div className="panel-body flex flex-col gap-3">
                <Stat label="介绍完整度" value={`${completeness}%`} />
                <ProgressBar value={completeness} />
                <Stat label="已注入技能" value={activeCount} />
                <Stat label="同步状态" value={syncStateLabel(activation.state)} small />
                <div className="text-[11px] text-[var(--muted)]">{activation.message}</div>
              </div>
            </div>
          </div>
        )
      ) : null}

      {tab === 'skills' ? (
        <div className="flex flex-col gap-4">
          <div className="panel">
            <div className="panel-header">
              <div>
                <div className="panel-title">项目注入技能</div>
                <div className="panel-subtitle">
                  单击选中，双击加入/移出注入集合；已注入的排到左上角。只有勾选的技能会注入当前项目，其余（含内置、MCP、插件技能）不会被模型看到。
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Badge tone={syncing ? 'amber' : 'green'}>{syncing ? '同步中…' : `已注入 ${activeCount} / ${overview.availableSkills.length}`}</Badge>
                <Button size="sm" variant="ghost" onClick={() => void syncNow()} loading={syncing}>
                  <RefreshCw /> 同步项目
                </Button>
              </div>
            </div>
            <div className="panel-body flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="ghost" onClick={() => void applyPreset()}>
                  <Sparkles /> 应用项目类型预设
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!overview.project.syncEnabled}
                  onClick={() => setAll(true)}
                >
                  全部注入
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!overview.project.syncEnabled}
                  onClick={() => setAll(false)}
                >
                  清空注入
                </Button>
                <span className="spacer" />
                <span className="text-[11px] text-[var(--muted-2)]">
                  统一管理：文件 {sourceCounts.file} · 内置 {sourceCounts.builtin} · MCP {sourceCounts.mcp} · 插件 {sourceCounts.plugin}
                </span>
              </div>

              {opencodeError ? (
                <Callout tone="error">
                  OpenCode 技能目录读取失败：{opencodeError}。当前列表可能来自上次缓存。
                </Callout>
              ) : null}
              {!overview.project.syncEnabled ? (
                <Callout tone="warning">
                  项目注入管理已关闭：模型将回退看到全局默认技能集合；当前激活列表仍保留但不再生效。
                </Callout>
              ) : null}

              <Callout tone={activation.state === 'synced' ? 'success' : activation.state === 'error' ? 'error' : 'info'}>
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div>
                    <strong>{syncStateLabel(activation.state)}</strong>
                    {activation.message ? <span> · {activation.message}</span> : null}
                    {activation.targetPath ? (
                      <div className="mono mt-1 break-all text-[10px] opacity-70">{activation.targetPath}</div>
                    ) : null}
                  </div>
                  <div className="flex gap-2">
                    <Button size="sm" variant="ghost" onClick={() => void preview()}>
                      预览同步 diff
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={verifying === 'static'}
                      onClick={() => void verify(false)}
                      title="静态注入检查，不调用模型"
                    >
                      <ShieldCheck /> 注入检查
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={verifying === 'deep'}
                      onClick={() => void verify(true)}
                      title="调用免费模型列出真实可见技能；会创建一个 OpenCode 会话"
                    >
                      <Sparkles /> 深度验证
                    </Button>
                  </div>
                </div>
              </Callout>

              {activation.staticIssues?.length ? (
                <Callout tone="warning">
                  <div className="mb-1">注入检查发现 {activation.staticIssues.length} 个问题：</div>
                  {activation.staticIssues.map((issue) => (
                    <div key={issue}>{issue}</div>
                  ))}
                </Callout>
              ) : null}

              {activation.injectedSkillIds ? (
                activation.injectedSkillIds.length ? (
                  <Callout tone="info">
                    <div>
                      已注入技能（{activation.injectedSkillIds.length} 个）：
                      <span className="mono break-all"> {activation.injectedSkillIds.join(', ')}</span>
                    </div>
                  </Callout>
                ) : (
                  <Callout tone="warning">当前注入集合为空，模型不会看到任何技能。</Callout>
                )
              ) : null}

              {unexpectedVisibleIds.length ? (
                <Callout tone="error">
                  <div>
                    未注入但仍可见（{unexpectedVisibleIds.length} 个）：
                    <span className="mono break-all"> {unexpectedVisibleIds.join(', ')}</span>
                  </div>
                  <div className="mt-1">可能是注入插件未生效、全局配置覆盖或 OpenCode 尚未重载。</div>
                </Callout>
              ) : null}

              {activation.missingActiveSkillIds?.length ? (
                <Callout tone="warning">
                  <div>
                    已注入但模型未列出（{activation.missingActiveSkillIds.length} 个）：
                    <span className="mono break-all"> {activation.missingActiveSkillIds.join(', ')}</span>
                  </div>
                </Callout>
              ) : null}

              {activation.deepVerified || activation.modelVisibleSkillIds ? (
                <Callout
                  tone={
                    unexpectedVisibleIds.length ||
                    activation.missingActiveSkillIds?.length ||
                    activation.staticIssues?.length
                      ? 'error'
                      : 'success'
                  }
                >
                  <div>
                    深度验证{activation.deepVerified ? '已执行' : '结果'}（{activation.deepModel ?? '免费模型'}）：
                    {activation.modelVisibleSkillIds?.length
                      ? `模型可见 ${activation.modelVisibleSkillIds.length} 个技能`
                      : '模型未列出任何技能'}
                    {activation.modelVisibleSkillIds?.length ? (
                      <span className="mono break-all"> {activation.modelVisibleSkillIds.join(', ')}</span>
                    ) : null}
                  </div>
                </Callout>
              ) : null}

              <div className="grid grid-cols-2 gap-2 text-[11px] text-[var(--muted)] md:grid-cols-4">
                <div>最近同步：{activation.lastSyncedAt ? formatDate(activation.lastSyncedAt) : '—'}</div>
                <div>最近验证：{activation.lastVerifiedAt ? formatDate(activation.lastVerifiedAt) : '—'}</div>
                <div>
                  注入检查：
                  {activation.state === 'error'
                    ? '失败'
                    : activation.staticIssues?.length
                      ? `${activation.staticIssues.length} 个问题`
                      : activation.lastVerifiedAt
                        ? activation.state === 'synced'
                          ? '通过'
                          : '未通过'
                        : '未检查'}
                </div>
                <div>
                  深度验证：
                  {activation.deepVerified
                    ? `已执行${activation.deepModel ? `（${activation.deepModel}）` : ''}`
                    : '未执行'}
                </div>
                <div>注入集合：{injectedIds.length} 个</div>
                <div>来源：文件 {sourceCounts.file} · 内置 {sourceCounts.builtin}</div>
                <div>MCP {sourceCounts.mcp} · 插件 {sourceCounts.plugin}</div>
                <div>模型可见：{activation.modelVisibleSkillIds ? `${activation.modelVisibleSkillIds.length} 个` : '—'}</div>
              </div>
            </div>
          </div>

          <AutoRulesPanel
            targetKind="project"
            targetId={overview.project.id}
            title="项目自动启用规则"
            onChanged={() => void refreshProjectSkills()}
          />

          {(() => {
            const useLayoutAnimations = sortedSkills.length <= LARGE_LIST_THRESHOLD
            const grid = (
              <div className="skill-grid">
                {selectedSkill ? (
                  <SkillDetailPanel
                    key={selectedSkill.key}
                    skillKey={selectedSkill.key}
                    projectPath={overview.project.path}
                    onClose={handleCloseDetail}
                    onDirtyChange={handleDetailDirtyChange}
                    onChanged={() => void refreshProjectSkills()}
                  />
                ) : null}
                {sortedSkills.map((skill) => (
                  <SkillCard
                    key={skill.key}
                    skill={skill}
                    mode="activation"
                    layoutAnimation={useLayoutAnimations}
                    active={isActiveSkill(skill, activeIds)}
                    selected={focusedSkillKey === skill.key}
                    usageCount={usageBySkillId[skill.id] ?? 0}
                    onSelect={handleSelectSkill}
                    onToggle={toggleSkill}
                    onShowDetail={handleShowDetail}
                    onMove={handleMoveSkill}
                  />
                ))}
              </div>
            )
            return useLayoutAnimations ? <LayoutGroup>{grid}</LayoutGroup> : grid
          })()}
        </div>
      ) : null}

      {tab === 'settings' ? (
        <div className="info-grid">
          <div className="panel">
            <div className="panel-header">
              <div>
                <div className="panel-title">项目设置</div>
                <div className="panel-subtitle">影响注入集合、项目介绍与 OpenCode 同步</div>
              </div>
            </div>
            <div className="panel-body flex flex-col gap-4">
              <div className="form-grid">
                <Field label="项目显示名称" hint="只影响羽书列表与侧边栏；不建议在这里改介绍标题">
                  <div className="flex gap-2">
                    <input className="input" value={overview.project.name} readOnly />
                    <Button variant="ghost" className="shrink-0" onClick={() => setRenameOpen(true)}>
                      <Pencil /> 编辑名称
                    </Button>
                  </div>
                </Field>
                <Field label="项目类型" hint={projectTypeOptions.find((item) => item.value === settingsForm.projectType)?.hint}>
                  <select
                    className="select"
                    value={settingsForm.projectType}
                    onChange={(event) =>
                      setSettingsForm({ ...settingsForm, projectType: event.target.value as ProjectType })
                    }
                  >
                    {projectTypeOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <div className="flex flex-col gap-2">
                <label className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
                  <span>
                    <span className="block text-[12px] font-semibold">启用注入管理与项目介绍同步</span>
                    <span className="block text-[11px] text-[var(--muted-2)]">
                      把注入集合与 PROJECT.md 同步到 OpenCode；关闭后该项目回退到全局默认技能集合，激活列表保留但不再生效
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={settingsForm.syncEnabled}
                    onChange={(event) => setSettingsForm({ ...settingsForm, syncEnabled: event.target.checked })}
                  />
                </label>
                <label className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
                  <span>
                    <span className="block text-[12px] font-semibold">注入项目介绍</span>
                    <span className="block text-[11px] text-[var(--muted-2)]">
                      把 .writ/PROJECT.md 加入 OpenCode instructions
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={settingsForm.injectIntro}
                    onChange={(event) => setSettingsForm({ ...settingsForm, injectIntro: event.target.checked })}
                  />
                </label>
              </div>
              <Callout tone="info">
                技能可见性由全局 OpenCode 注入插件按项目注入集合（activeSkillIds）控制；同步只维护
                PROJECT.md 等 instructions 并清理旧 deny 策略，不再新写 deny 策略。
              </Callout>
              <div className="actions-row">
                <Button variant="primary" onClick={() => void saveSettings()}>
                  保存设置
                </Button>
                <Button variant="ghost" onClick={() => void load()}>
                  重置
                </Button>
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-4">
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">路径与同步</div>
              </div>
              <div className="panel-body flex flex-col gap-2 text-[11px] text-[var(--muted)]">
                <div>
                  <div className="text-[var(--muted-2)]">项目路径</div>
                  <div className="mono mt-0.5 break-all">{overview.project.path}</div>
                </div>
                <div>
                  <div className="text-[var(--muted-2)]">元数据</div>
                  <div className="mono mt-0.5 break-all">{overview.project.path}\.writ</div>
                </div>
                <div>
                  <div className="text-[var(--muted-2)]">OpenCode 配置</div>
                  <div className="mono mt-0.5 break-all">{activation.targetPath ?? '尚未生成'}</div>
                </div>
                <div>
                  <div className="text-[var(--muted-2)]">创建时间</div>
                  <div className="mt-0.5">{formatDate(overview.project.createdAt)}</div>
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setMoveOpen(true)}>
                    <FolderOpen /> 移动 / 重命名文件夹
                  </Button>
                </div>
                <div className="text-[11px] leading-relaxed text-[var(--muted-2)]">
                  移动/重命名会同步修改项目路径、OpenCode 配置目标与用量归属；项目 ID、注入技能和介绍保持不变。
                </div>
              </div>
            </div>

            <div className="panel" style={{ borderColor: 'rgb(var(--red-rgb) / 0.2)' }}>
              <div className="panel-header">
                <div>
                  <div className="panel-title">危险区域</div>
                  <div className="panel-subtitle">不提供删除源码目录</div>
                </div>
                <Trash2 size={16} className="text-[var(--red)]" />
              </div>
              <div className="panel-body flex flex-wrap gap-2">
                <Button variant="danger" onClick={() => setRemoveOpen(true)}>
                  <Trash2 /> 从项目列表移除
                </Button>
                <Button variant="danger" onClick={() => setCleanOpen(true)}>
                  <Trash2 /> 移除并清理羽书痕迹…
                </Button>
              </div>
              <div className="panel-body pt-0 text-[11px] leading-relaxed text-[var(--muted)]">
                “从项目列表移除”保留源码、.writ 与 OpenCode 配置；“清理羽书痕迹”还会移除托管的
                OpenCode 注入配置/instructions，并把 .writ/.skilldeck 移入回收站，但始终保留源码。
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <IntroEditor
        open={editorOpen}
        project={overview.project}
        intro={editorIntro}
        onClose={() => setEditorOpen(false)}
        onSaved={() => {
          setEditorOpen(false)
          void load()
          void refreshProjects()
        }}
      />

      <Modal
        open={previewOpen}
        title="OpenCode 配置同步预览"
        subtitle={previewTarget}
        onClose={() => setPreviewOpen(false)}
        wide
        footer={
          <Button variant="ghost" onClick={() => setPreviewOpen(false)}>
            关闭
          </Button>
        }
      >
        <div className="mb-3 text-[11px] leading-relaxed text-[var(--muted)]">
          同步只会清理羽书托管的旧 deny 策略并维护 PROJECT.md 的 instructions 引用，不再新写 deny 策略；技能可见性由 OpenCode 注入插件按项目注入集合控制。
        </div>
        <pre className="mono max-h-[550px] overflow-auto rounded-xl border border-[var(--border)] bg-[var(--code-bg)] p-4 text-[11px] leading-relaxed text-[var(--text-soft)]">
          {previewDiff || '没有变化'}
        </pre>
      </Modal>

      <RenameProjectDialog
        open={renameOpen}
        project={{ id: overview.project.id, name: overview.project.name, introName: overview.intro?.name }}
        onClose={() => setRenameOpen(false)}
        onSaved={() => {
          void load()
          void refreshProjects()
        }}
      />
      <RemoveProjectDialog
        open={removeOpen}
        project={{ id: overview.project.id, name: overview.project.name, exists: overview.project.exists }}
        onClose={() => setRemoveOpen(false)}
        onRemoved={handleRemoved}
      />
      <MoveProjectDialog
        open={moveOpen}
        project={{
          id: overview.project.id,
          name: overview.project.name,
          path: overview.project.path,
          exists: overview.project.exists
        }}
        onClose={() => setMoveOpen(false)}
        onMoved={() => {
          setMoveOpen(false)
          void load()
          void refreshProjects()
        }}
      />
      <CleanProjectDialog
        open={cleanOpen}
        project={{
          id: overview.project.id,
          name: overview.project.name,
          exists: overview.project.exists,
          pathState: overview.project.pathState
        }}
        onClose={() => setCleanOpen(false)}
        onCleaned={handleRemoved}
      />
    </div>
  )
}

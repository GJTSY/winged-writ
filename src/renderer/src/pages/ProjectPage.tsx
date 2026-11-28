import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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
import { IntroView } from '../components/IntroView'
import { IntroEditor } from '../components/IntroEditor'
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

function isActiveSkill(skill: SkillSummary, activeIds: string[], includeBuiltins: boolean): boolean {
  return skill.scope === 'builtin' ? includeBuiltins : activeIds.includes(skill.id)
}

export function ProjectPage({ projectId }: { projectId: string }): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const refreshProjects = useAppStore((state) => state.refreshProjects)
  const backTo = useAppStore((state) => state.backTo)
  const usageBySkillId = useAppStore((state) => state.usageBySkillId)
  const [overview, setOverview] = useState<ProjectOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<ProjectTab>('overview')
  const [activeIds, setActiveIds] = useState<string[]>([])
  const [syncing, setSyncing] = useState(false)
  const [verifying, setVerifying] = useState<'static' | 'deep' | null>(null)
  const [focusedSkillKey, setFocusedSkillKey] = useState<string | null>(null)
  const [detailSkillKey, setDetailSkillKey] = useState<string | null>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const [editorIntro, setEditorIntro] = useState<ProjectIntro | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewDiff, setPreviewDiff] = useState('')
  const [previewTarget, setPreviewTarget] = useState('')
  const [removing, setRemoving] = useState(false)
  const savedIdsRef = useRef('')
  const activeIdsRef = useRef<string[]>([])
  const syncingRef = useRef(false)
  const [settingsForm, setSettingsForm] = useState({
    name: '',
    projectType: 'real' as ProjectType,
    includeBuiltins: true,
    strictSkills: false,
    syncEnabled: true,
    injectIntro: true
  })

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      const data = await window.skilldeck.projects.overview(projectId)
      setOverview(data)
      setActiveIds(data.activeSkillIds)
      activeIdsRef.current = data.activeSkillIds
      savedIdsRef.current = JSON.stringify([...data.activeSkillIds].sort())
      setSettingsForm({
        name: data.project.name,
        projectType: data.project.projectType,
        includeBuiltins: data.project.includeBuiltins,
        strictSkills: data.project.strictSkills,
        syncEnabled: data.project.syncEnabled,
        injectIntro: data.project.injectIntro
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    setTab('overview')
    setFocusedSkillKey(null)
    setDetailSkillKey(null)
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  useEffect(() => {
    activeIdsRef.current = activeIds
  }, [activeIds])

  useEffect(() => {
    syncingRef.current = syncing
  }, [syncing])

  useEffect(() => {
    const off = window.skilldeck.events.onProjectsChanged(() => {
      if (syncingRef.current) return
      if (JSON.stringify([...activeIdsRef.current].sort()) !== savedIdsRef.current) return
      void load()
    })
    return off
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  useEffect(() => {
    if (!overview) return
    const current = JSON.stringify([...activeIds].sort())
    if (current === savedIdsRef.current) return
    const timer = setTimeout(async () => {
      setSyncing(true)
      try {
        await window.skilldeck.projects.skillsSet(projectId, { activeSkillIds: activeIds, sync: true })
        savedIdsRef.current = current
        const next = await window.skilldeck.projects.overview(projectId)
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
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), 'error')
      } finally {
        setSyncing(false)
      }
    }, 700)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIds])

  const builtinSkills = useMemo(
    () => (overview?.availableSkills ?? []).filter((skill) => skill.scope === 'builtin'),
    [overview]
  )
  const fileSkills = useMemo(
    () => (overview?.availableSkills ?? []).filter((skill) => skill.scope !== 'builtin'),
    [overview]
  )
  const sortedSkills = useMemo(() => {
    const includeBuiltins = overview?.project.includeBuiltins ?? true
    return [...(overview?.availableSkills ?? [])].sort((a, b) => {
      const aActive = isActiveSkill(a, activeIds, includeBuiltins)
      const bActive = isActiveSkill(b, activeIds, includeBuiltins)
      if (aActive !== bActive) return aActive ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })
  }, [overview, activeIds])
  const activeCount = activeIds.length + (overview?.project.includeBuiltins ? builtinSkills.length : 0)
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

  const toggleSkill = (skill: SkillSummary) => {
    if (skill.scope === 'builtin') return
    setActiveIds((current) =>
      current.includes(skill.id) ? current.filter((id) => id !== skill.id) : [...current, skill.id]
    )
  }

  const moveSkillFocus = (key: string, direction: CardDirection) => {
    const index = sortedSkills.findIndex((skill) => skill.key === key)
    if (index < 0) return
    const next = nextCardIndex(index, sortedSkills.length, cardColumns(), direction)
    if (next == null) return
    setFocusedSkillKey(sortedSkills[next].key)
    focusCardAt(next)
  }

  const setAll = (all: boolean) => {
    setActiveIds(all ? fileSkills.map((skill) => skill.id) : [])
  }

  const applyPreset = async () => {
    setSyncing(true)
    try {
      await window.skilldeck.projects.preset(projectId)
      await load()
      notify('已应用项目类型预设', 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setSyncing(false)
    }
  }

  const syncNow = async () => {
    setSyncing(true)
    try {
      const status = await window.skilldeck.projects.sync(projectId)
      setOverview((prev) => (prev ? { ...prev, activation: status } : prev))
      notify(status.state === 'synced' ? '已同步到 OpenCode' : status.message || '同步完成', 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setSyncing(false)
    }
  }

  const verify = async (deep = false) => {
    setVerifying(deep ? 'deep' : 'static')
    try {
      const status = await window.skilldeck.projects.verify(projectId, { deep })
      setOverview((prev) => (prev ? { ...prev, activation: status } : prev))
      notify(
        status.state === 'synced'
          ? deep
            ? '深度验证通过：模型看不到未激活技能'
            : '策略检查通过'
          : status.message || '验证未通过',
        status.state === 'synced' ? 'success' : 'error'
      )
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setVerifying(null)
    }
  }

  const preview = async () => {
    try {
      const result = await window.skilldeck.projects.preview(projectId)
      setPreviewTarget(result.targetPath)
      setPreviewDiff(
        createTwoFilesPatch(result.targetPath, result.targetPath, result.before, result.after, 'before', 'after')
      )
      setPreviewOpen(true)
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const refreshProjectSkills = async () => {
    try {
      const result = await window.skilldeck.projects.skillsScan(projectId)
      setOverview((prev) => (prev ? { ...prev, availableSkills: result.skills } : prev))
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const openIntroEditor = (seed?: ProjectIntro | null) => {
    setEditorIntro(seed ?? overview?.intro ?? null)
    setEditorOpen(true)
  }

  const detectIntro = async () => {
    try {
      const draft = await window.skilldeck.projects.introDetect(projectId)
      openIntroEditor(draft)
      notify('已生成介绍草稿，检查后保存', 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const saveSettings = async () => {
    try {
      await window.skilldeck.projects.update(projectId, settingsForm)
      await load()
      await refreshProjects()
      notify('项目设置已保存', 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const removeProject = async () => {
    if (!overview) return
    if (!window.confirm(`从 SkillDeck 移除「${overview.project.name}」？不会删除项目源码。`)) return
    setRemoving(true)
    try {
      await window.skilldeck.projects.remove(projectId, false)
      await refreshProjects()
      notify('项目已从列表移除', 'success')
      backTo({ name: 'projects' })
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setRemoving(false)
    }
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
          <Button variant="ghost" size="sm" onClick={() => window.skilldeck.projects.openFolder(overview.project.path)}>
            <FolderOpen /> 打开文件夹
          </Button>
          <Button
            variant="ghost"
            size="sm"
            title="在 PowerShell 中运行 opencode（优先 Windows Terminal）"
            onClick={() => {
              void window.skilldeck.projects.openOpencode(overview.project.path).catch((error) => {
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
        <Tabs tabs={tabs} active={tab} onChange={(id) => setTab(id as ProjectTab)} />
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
                <div>技能：{activeCount} 个已激活</div>
                <div>文件技能：{fileSkills.length}</div>
                <div>内置技能：{builtinSkills.length}</div>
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
                <Stat label="已激活技能" value={activeCount} />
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
                <div className="panel-title">激活技能</div>
                <div className="panel-subtitle">
                  单击选中，双击激活/取消；已激活的排到左上角。未激活的技能会写入 OpenCode 的 deny 策略。
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Badge tone={syncing ? 'amber' : 'green'}>{syncing ? '同步中…' : `已激活 ${activeCount} / ${overview.availableSkills.length}`}</Badge>
                <Button size="sm" variant="ghost" onClick={() => void syncNow()} loading={syncing}>
                  <RefreshCw /> 同步
                </Button>
              </div>
            </div>
            <div className="panel-body flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="ghost" onClick={() => void applyPreset()}>
                  <Sparkles /> 应用项目类型预设
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setAll(true)}>
                  全部激活文件技能
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setAll(false)}>
                  清空文件技能
                </Button>
                <span className="spacer" />
                <label className="flex items-center gap-2 text-[11px] text-[var(--muted)]">
                  <input
                    type="checkbox"
                    checked={overview.project.includeBuiltins}
                    onChange={async (event) => {
                      try {
                        await window.skilldeck.projects.update(projectId, {
                          includeBuiltins: event.target.checked
                        })
                        await load()
                      } catch (error) {
                        notify(error instanceof Error ? error.message : String(error), 'error')
                      }
                    }}
                  />
                  允许 OpenCode 内置技能
                </label>
              </div>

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
                      预览 diff
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={verifying === 'static'}
                      onClick={() => void verify(false)}
                    >
                      <ShieldCheck /> 策略检查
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
                  {activation.staticIssues.map((issue) => (
                    <div key={issue}>{issue}</div>
                  ))}
                </Callout>
              ) : null}

              {activation.modelVisibleSkillIds?.length ? (
                <Callout tone={activation.stillVisibleInactiveSkillIds?.length ? 'error' : 'success'}>
                  <div>
                    模型可见 {activation.modelVisibleSkillIds.length} 个技能（{activation.deepModel ?? '免费模型'}）：
                    <span className="mono"> {activation.modelVisibleSkillIds.join(', ')}</span>
                  </div>
                  {activation.stillVisibleInactiveSkillIds?.length ? (
                    <div className="mt-1">
                      其中未激活但可见：{activation.stillVisibleInactiveSkillIds.join(', ')}
                    </div>
                  ) : null}
                  {activation.missingActiveSkillIds?.length ? (
                    <div className="mt-1">
                      已激活但模型未列出：{activation.missingActiveSkillIds.join(', ')}
                    </div>
                  ) : null}
                </Callout>
              ) : activation.stillVisibleInactiveSkillIds?.length ? (
                <Callout tone="warning">
                  仍有未激活技能可见：{activation.stillVisibleInactiveSkillIds.join(', ')}。可能是全局 policy 覆盖，或
                  OpenCode 尚未重载。
                </Callout>
              ) : null}

              <div className="grid grid-cols-2 gap-2 text-[11px] text-[var(--muted)] md:grid-cols-4">
                <div>最近同步：{activation.lastSyncedAt ? formatDate(activation.lastSyncedAt) : '—'}</div>
                <div>最近验证：{activation.lastVerifiedAt ? formatDate(activation.lastVerifiedAt) : '—'}</div>
                <div>文件技能：{fileSkills.length}</div>
                <div>内置技能：{builtinSkills.length}</div>
              </div>
            </div>
          </div>

          <LayoutGroup>
            <div className="skill-grid">
              {selectedSkill ? (
                <SkillDetailPanel
                  key={selectedSkill.key}
                  skillKey={selectedSkill.key}
                  projectPath={overview.project.path}
                  onClose={() => setDetailSkillKey(null)}
                  onChanged={() => void refreshProjectSkills()}
                />
              ) : null}
              {sortedSkills.map((skill) => (
                <SkillCard
                  key={skill.key}
                  skill={skill}
                  mode="activation"
                  active={isActiveSkill(skill, activeIds, overview.project.includeBuiltins)}
                  builtinLocked={skill.scope === 'builtin'}
                  selected={focusedSkillKey === skill.key}
                  usageCount={usageBySkillId[skill.id] ?? 0}
                  onSelect={() => setFocusedSkillKey(skill.key)}
                  onToggle={() => toggleSkill(skill)}
                  onShowDetail={() => {
                    setFocusedSkillKey(skill.key)
                    setDetailSkillKey(skill.key)
                  }}
                  onMove={(direction) => moveSkillFocus(skill.key, direction)}
                />
              ))}
            </div>
          </LayoutGroup>
        </div>
      ) : null}

      {tab === 'settings' ? (
        <div className="info-grid">
          <div className="panel">
            <div className="panel-header">
              <div>
                <div className="panel-title">项目设置</div>
                <div className="panel-subtitle">影响默认激活和 OpenCode 同步</div>
              </div>
            </div>
            <div className="panel-body flex flex-col gap-4">
              <div className="form-grid">
                <Field label="项目名称">
                  <input
                    className="input"
                    value={settingsForm.name}
                    onChange={(event) => setSettingsForm({ ...settingsForm, name: event.target.value })}
                  />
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
                    <span className="block text-[12px] font-semibold">允许内置技能</span>
                    <span className="block text-[11px] text-[var(--muted-2)]">opencode / report / browser 等</span>
                  </span>
                  <input
                    type="checkbox"
                    checked={settingsForm.includeBuiltins}
                    onChange={(event) => setSettingsForm({ ...settingsForm, includeBuiltins: event.target.checked })}
                  />
                </label>
                <label className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
                  <span>
                    <span className="block text-[12px] font-semibold">严格模式</span>
                    <span className="block text-[11px] text-[var(--muted-2)]">
                      先 deny 所有技能，再 allow 已激活技能。可能受全局 policies 影响
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={settingsForm.strictSkills}
                    onChange={(event) => setSettingsForm({ ...settingsForm, strictSkills: event.target.checked })}
                  />
                </label>
                <label className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
                  <span>
                    <span className="block text-[12px] font-semibold">同步到 OpenCode</span>
                    <span className="block text-[11px] text-[var(--muted-2)]">写入项目配置的 skill.use policies</span>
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
                      把 .skilldeck/PROJECT.md 加入 OpenCode instructions
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={settingsForm.injectIntro}
                    onChange={(event) => setSettingsForm({ ...settingsForm, injectIntro: event.target.checked })}
                  />
                </label>
              </div>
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
                  <div className="mono mt-0.5 break-all">{overview.project.path}\.skilldeck</div>
                </div>
                <div>
                  <div className="text-[var(--muted-2)]">OpenCode 配置</div>
                  <div className="mono mt-0.5 break-all">{activation.targetPath ?? '尚未生成'}</div>
                </div>
                <div>
                  <div className="text-[var(--muted-2)]">创建时间</div>
                  <div className="mt-0.5">{formatDate(overview.project.createdAt)}</div>
                </div>
              </div>
            </div>

            <div className="panel" style={{ borderColor: 'rgba(251,113,133,0.2)' }}>
              <div className="panel-header">
                <div>
                  <div className="panel-title">危险区域</div>
                  <div className="panel-subtitle">只移除注册信息，不删除源码</div>
                </div>
                <Trash2 size={16} className="text-[var(--red)]" />
              </div>
              <div className="panel-body">
                <Button variant="danger" loading={removing} onClick={() => void removeProject()}>
                  <Trash2 /> 从项目列表移除
                </Button>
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
        title="OpenCode 配置预览"
        subtitle={previewTarget}
        onClose={() => setPreviewOpen(false)}
        wide
        footer={
          <Button variant="ghost" onClick={() => setPreviewOpen(false)}>
            关闭
          </Button>
        }
      >
        <pre className="mono max-h-[550px] overflow-auto rounded-xl border border-[var(--border)] bg-[#080c12] p-4 text-[11px] leading-relaxed text-[var(--text-soft)]">
          {previewDiff || '没有变化'}
        </pre>
      </Modal>
    </div>
  )
}

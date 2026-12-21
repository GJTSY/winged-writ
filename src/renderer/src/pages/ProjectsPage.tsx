import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { FolderKanban, FolderPlus, RefreshCw, Search, Upload } from 'lucide-react'
import type {
  DirectoryInspection,
  ProjectOperationRecord,
  ProjectSummary,
  ProjectType
} from '../../../shared/types'
import { useAppStore } from '../store'
import { Badge, Button, Callout, EmptyState, Field, Modal, ProgressBar } from '../components/ui'
import {
  MoveProjectDialog,
  ProjectActionsMenu,
  RelocateProjectDialog,
  RemoveProjectDialog,
  RenameProjectDialog,
  type MoveProjectTarget,
  type RelocateProjectTarget,
  type RemoveProjectTarget,
  type RenameProjectTarget
} from '../components/ProjectDialogs'
import { projectTypeLabel, syncStateLabel, syncStateTone } from '../lib/format'
import { projectTypeOptions } from '../lib/intro'

type StatusFilter = 'all' | 'missing' | 'attention' | 'pending' | 'synced' | 'disabled'
type SortBy = 'recent' | 'name' | 'created'

function joinDisplayPath(parent: string, name: string): string {
  const base = parent.replace(/[\\/]+$/, '')
  const sep = base.includes('\\') || !base.includes('/') ? '\\' : '/'
  return `${base}${sep}${name.trim()}`
}

function projectRecentValue(project: ProjectSummary): number {
  if (!project.lastOpenedAt) return 0
  const value = Date.parse(project.lastOpenedAt)
  return Number.isFinite(value) ? value : 0
}

export function ProjectsPage(): ReactNode {
  const projects = useAppStore((state) => state.projects)
  const config = useAppStore((state) => state.config)
  const refreshProjects = useAppStore((state) => state.refreshProjects)
  const openProject = useAppStore((state) => state.openProject)
  const notify = useAppStore((state) => state.notify)
  const [importOpen, setImportOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [importForm, setImportForm] = useState({ path: '', name: '', projectType: 'real' as ProjectType })
  const [createForm, setCreateForm] = useState({ parentDir: '', name: '', projectType: 'real' as ProjectType })
  const [importCheck, setImportCheck] = useState<DirectoryInspection | null>(null)
  const [createDirCheck, setCreateDirCheck] = useState<DirectoryInspection | null>(null)
  const [query, setQuery] = useState('')
  const [typeFilter, setTypeFilter] = useState<'all' | ProjectType>('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [sortBy, setSortBy] = useState<SortBy>('recent')
  const [renameTarget, setRenameTarget] = useState<RenameProjectTarget | null>(null)
  const [removeTarget, setRemoveTarget] = useState<RemoveProjectTarget | null>(null)
  const [moveTarget, setMoveTarget] = useState<MoveProjectTarget | null>(null)
  const [relocateTarget, setRelocateTarget] = useState<RelocateProjectTarget | null>(null)
  const [operations, setOperations] = useState<ProjectOperationRecord[]>([])
  const [recovering, setRecovering] = useState(false)

  const loadOperations = async () => {
    try {
      setOperations(await window.writ.projects.operations())
    } catch {
      setOperations([])
    }
  }

  useEffect(() => {
    void loadOperations()
  }, [])

  useEffect(() => {
    void loadOperations()
  }, [projects])

  const retryRecovery = async () => {
    setRecovering(true)
    try {
      const results = await window.writ.projects.recoverOperations()
      const failed = results.filter((item) => !item.ok)
      if (failed.length) notify(`仍有 ${failed.length} 个操作需要处理：${failed[0].error ?? ''}`, 'error')
      else if (results.length) notify('未完成的项目操作已恢复', 'success')
      await loadOperations()
      await refreshProjects()
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      setRecovering(false)
    }
  }

  const defaultRoot = (config?.projects.defaultRoot ?? '').trim()

  const openCreateDialog = () => {
    setCreateForm({ parentDir: defaultRoot, name: '', projectType: 'real' })
    setCreateDirCheck(null)
    setCreateOpen(true)
  }

  const openImportDialog = () => {
    setImportForm({ path: '', name: '', projectType: 'real' })
    setImportCheck(null)
    setImportOpen(true)
  }

  useEffect(() => {
    if (!createOpen) return
    const value = createForm.parentDir.trim()
    if (!value) {
      setCreateDirCheck(null)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void window.writ.app
        .checkDirectory(value)
        .then((result) => {
          if (!cancelled) setCreateDirCheck(result)
        })
        .catch(() => {
          if (!cancelled) setCreateDirCheck(null)
        })
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [createOpen, createForm.parentDir])

  useEffect(() => {
    if (!importOpen) return
    const value = importForm.path.trim()
    if (!value) {
      setImportCheck(null)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void window.writ.app
        .checkDirectory(value)
        .then((result) => {
          if (!cancelled) setImportCheck(result)
        })
        .catch(() => {
          if (!cancelled) setImportCheck(null)
        })
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [importOpen, importForm.path])

  const chooseImport = async () => {
    const dir = await window.writ.app.chooseDirectory({
      title: '选择要导入的项目文件夹',
      defaultPath: defaultRoot || undefined
    })
    if (!dir) return
    const name = dir.split(/[\\/]/).filter(Boolean).pop() ?? ''
    setImportForm((current) => ({ ...current, path: dir, name: current.name || name }))
  }

  const chooseParent = async () => {
    const dir = await window.writ.app.chooseDirectory({
      title: '选择项目父目录',
      defaultPath: createForm.parentDir.trim() || defaultRoot || undefined
    })
    if (!dir) return
    setCreateForm((current) => ({ ...current, parentDir: dir }))
  }

  const doImport = async () => {
    const projectPath = importForm.path.trim()
    if (!projectPath) {
      notify('请选择或输入项目路径', 'warning')
      return
    }
    setBusy(true)
    try {
      const check = await window.writ.app.checkDirectory(projectPath)
      setImportCheck(check)
      if (!check.ok) {
        notify(check.message ?? '项目文件夹不可用', 'error')
        return
      }
      const project = await window.writ.projects.import({
        path: projectPath,
        name: importForm.name.trim() || undefined,
        projectType: importForm.projectType
      })
      await refreshProjects()
      setImportOpen(false)
      setImportForm({ path: '', name: '', projectType: 'real' })
      setImportCheck(null)
      notify(`已导入 ${project.name}`, 'success')
      openProject(project.id)
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setBusy(false)
    }
  }

  const doCreate = async () => {
    const parentDir = createForm.parentDir.trim()
    const name = createForm.name.trim()
    if (!parentDir || !name) {
      notify('请选择父目录并填写项目名', 'warning')
      return
    }
    setBusy(true)
    try {
      const check = await window.writ.app.checkDirectory(parentDir)
      setCreateDirCheck(check)
      if (!check.ok) {
        notify(check.message ?? '父目录不可用', 'error')
        return
      }
      const project = await window.writ.projects.create({
        parentDir,
        name,
        projectType: createForm.projectType,
        createReadme: true
      })
      await refreshProjects()
      setCreateOpen(false)
      setCreateForm({ parentDir: '', name: '', projectType: 'real' })
      setCreateDirCheck(null)
      notify(`已创建 ${project.name}`, 'success')
      openProject(project.id)
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setBusy(false)
    }
  }

  const filteredProjects = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const list = projects.filter((project) => {
      if (keyword) {
        const haystack = `${project.name}\n${project.path}\n${project.introName ?? ''}`.toLowerCase()
        if (!haystack.includes(keyword)) return false
      }
      if (typeFilter !== 'all' && project.projectType !== typeFilter) return false
      if (statusFilter === 'missing') return !project.exists
      if (statusFilter === 'attention') return project.syncState === 'conflict' || project.syncState === 'error'
      if (statusFilter === 'pending') return project.syncState === 'pending'
      if (statusFilter === 'synced') return project.syncState === 'synced'
      if (statusFilter === 'disabled') return project.syncState === 'disabled'
      return true
    })
    return list.sort((a, b) => {
      if (sortBy === 'recent') {
        const diff = projectRecentValue(b) - projectRecentValue(a)
        if (diff !== 0) return diff
        return a.name.localeCompare(b.name, 'zh-CN')
      }
      if (sortBy === 'created') {
        const diff = (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
        if (diff !== 0) return diff
        return a.name.localeCompare(b.name, 'zh-CN')
      }
      return a.name.localeCompare(b.name, 'zh-CN')
    })
  }, [projects, query, typeFilter, statusFilter, sortBy])

  const filtersActive = Boolean(query.trim()) || typeFilter !== 'all' || statusFilter !== 'all' || sortBy !== 'recent'
  const clearFilters = () => {
    setQuery('')
    setTypeFilter('all')
    setStatusFilter('all')
    setSortBy('recent')
  }

  const createCheckReady = createDirCheck?.input === createForm.parentDir.trim()
  const importCheckReady = importCheck?.input === importForm.path.trim()
  const createTargetPreview =
    createForm.parentDir.trim() && createForm.name.trim()
      ? joinDisplayPath(createForm.parentDir.trim(), createForm.name)
      : ''

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <div className="page-eyebrow">Workspace</div>
          <h1 className="page-title">项目</h1>
          <p className="page-subtitle">
            每个项目有自己的技能激活列表、项目介绍和 OpenCode 策略。导入现有文件夹不会移动或修改源码。
          </p>
        </div>
        <div className="header-actions">
          <Button variant="ghost" onClick={() => void refreshProjects()}>
            <RefreshCw /> 刷新
          </Button>
          <Button variant="ghost" onClick={openImportDialog}>
            <Upload /> 导入项目
          </Button>
          <Button variant="primary" onClick={openCreateDialog}>
            <FolderPlus /> 新建项目
          </Button>
        </div>
      </div>

      {operations.length ? (
        <div className="mb-4">
          <Callout tone={operations.some((item) => item.error) ? 'error' : 'warning'}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                检测到 {operations.length} 个未完成或需要恢复的项目操作：
                {operations.map((item) => `${item.projectName}（${item.type}/${item.phase}）`).join('、')}
                {operations.some((item) => item.error) ? (
                  <div className="mt-1 text-[11px]">{operations.find((item) => item.error)?.error}</div>
                ) : null}
              </div>
              <Button size="sm" variant="ghost" loading={recovering} onClick={() => void retryRecovery()}>
                <RefreshCw /> 重试恢复
              </Button>
            </div>
          </Callout>
        </div>
      ) : null}

      {projects.length ? (
        <>
          <div className="toolbar project-filters">
            <div className="search-wrap">
              <Search />
              <input
                className="input"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索项目名称、介绍标题或路径"
                aria-label="搜索项目"
              />
            </div>
            <select
              className="select"
              value={typeFilter}
              onChange={(event) => setTypeFilter(event.target.value as 'all' | ProjectType)}
              aria-label="按项目类型筛选"
            >
              <option value="all">全部类型</option>
              {projectTypeOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <select
              className="select"
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value as StatusFilter)}
              aria-label="按项目状态筛选"
            >
              <option value="all">全部状态</option>
              <option value="missing">路径丢失</option>
              <option value="attention">同步异常</option>
              <option value="pending">待同步</option>
              <option value="synced">已同步</option>
              <option value="disabled">同步关闭</option>
            </select>
            <select
              className="select"
              value={sortBy}
              onChange={(event) => setSortBy(event.target.value as SortBy)}
              aria-label="项目排序"
            >
              <option value="recent">最近打开</option>
              <option value="name">名称</option>
              <option value="created">新建时间</option>
            </select>
            <span className="project-filter-count">
              {filteredProjects.length} / {projects.length}
            </span>
            {filtersActive ? (
              <Button variant="ghost" size="sm" onClick={clearFilters}>
                清除筛选
              </Button>
            ) : null}
          </div>

          {filteredProjects.length ? (
            <div className="project-grid">
              {filteredProjects.map((project) => (
                <article key={project.id} className="project-card">
                  <button
                    type="button"
                    className="project-card-main"
                    onClick={() => openProject(project.id)}
                    title={project.path}
                  >
                    <div className="flex items-start gap-3 pr-8">
                      <div className="skill-icon" data-scope="project">
                        <FolderKanban />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="project-name">{project.name}</div>
                        <div className="project-path" title={project.path}>
                          {project.path}
                        </div>
                      </div>
                      {!project.exists ? <Badge tone="red">路径丢失</Badge> : null}
                      {project.exists && project.pathState && project.pathState !== 'ok' ? (
                        <Badge tone="amber">元数据异常</Badge>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      <Badge tone="cyan">{projectTypeLabel(project.projectType)}</Badge>
                      <Badge tone={syncStateTone(project.syncState)}>{syncStateLabel(project.syncState)}</Badge>
                      <Badge tone={project.activeSkillCount ? 'green' : 'slate'}>
                        {project.activeSkillCount} 个技能
                      </Badge>
                      {!project.hasIntro ? <Badge tone="amber">待生成介绍</Badge> : null}
                    </div>

                    <div className="mt-auto">
                      <div className="mb-1.5 flex items-center justify-between text-[10.5px] text-[var(--muted-2)]">
                        <span>介绍完整度</span>
                        <span>{project.introCompleteness}%</span>
                      </div>
                      <ProgressBar value={project.introCompleteness} />
                    </div>
                  </button>
                  <ProjectActionsMenu
                    project={project}
                    onRename={() =>
                      setRenameTarget({ id: project.id, name: project.name, introName: project.introName })
                    }
                    onRemove={() =>
                      setRemoveTarget({ id: project.id, name: project.name, exists: project.exists })
                    }
                    onMove={() =>
                      setMoveTarget({ id: project.id, name: project.name, path: project.path, exists: project.exists })
                    }
                    onRelocate={() =>
                      setRelocateTarget({
                        id: project.id,
                        name: project.name,
                        path: project.path,
                        exists: project.exists
                      })
                    }
                  />
                </article>
              ))}
            </div>
          ) : (
            <EmptyState
              icon={<Search />}
              title="没有匹配的项目"
              description="调整搜索关键词或筛选条件后再试。"
              action={
                <Button variant="ghost" onClick={clearFilters}>
                  清除筛选
                </Button>
              }
            />
          )}
        </>
      ) : (
        <EmptyState
          icon={<FolderKanban />}
          title="还没有项目"
          description="导入一个现有文件夹，或新建一个空项目。导入会创建 .writ 元数据，并自动识别技术栈生成介绍草稿。"
          action={
            <div className="flex gap-2">
              <Button variant="ghost" onClick={openImportDialog}>
                <Upload /> 导入项目
              </Button>
              <Button variant="primary" onClick={openCreateDialog}>
                <FolderPlus /> 新建项目
              </Button>
            </div>
          }
        />
      )}

      <Modal
        open={importOpen}
        title="导入项目"
        subtitle="注册现有文件夹；不会移动、复制或删除源码。"
        onClose={() => setImportOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setImportOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={busy}
              disabled={!importForm.path.trim() || (importCheckReady && !importCheck?.ok)}
              onClick={() => void doImport()}
            >
              <Upload /> 导入
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <Field
            label="项目文件夹"
            hint={
              defaultRoot
                ? `默认项目目录：${defaultRoot}；点击“选择”会从这里开始`
                : '尚未设置默认项目目录，可在“设置 → 项目默认值”中配置'
            }
          >
            <div className="flex gap-2">
              <input
                className="input mono"
                value={importForm.path}
                onChange={(event) => setImportForm({ ...importForm, path: event.target.value })}
                placeholder="选择或输入现有项目文件夹的绝对路径"
              />
              <Button variant="ghost" onClick={() => void chooseImport()}>
                选择
              </Button>
            </div>
          </Field>
          {importForm.path.trim() && importCheckReady && importCheck ? (
            importCheck.ok ? (
              <div className="text-[11px] text-[var(--green)]">目录可用：{importCheck.path}</div>
            ) : (
              <Callout tone="warning">{importCheck.message ?? '目录不可用'}</Callout>
            )
          ) : null}
          <div className="form-grid">
            <Field label="显示名称（可选）" hint="默认使用文件夹名；之后仍可修改">
              <input
                className="input"
                value={importForm.name}
                onChange={(event) => setImportForm({ ...importForm, name: event.target.value })}
                placeholder="默认使用文件夹名"
              />
            </Field>
            <Field label="项目类型" hint="决定默认激活哪些技能">
              <select
                className="select"
                value={importForm.projectType}
                onChange={(event) =>
                  setImportForm({ ...importForm, projectType: event.target.value as ProjectType })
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
          <div className="text-[11px] text-[var(--muted)]">
            {projectTypeOptions.find((option) => option.value === importForm.projectType)?.hint}
          </div>
        </div>
      </Modal>

      <Modal
        open={createOpen}
        title="新建项目"
        subtitle="创建一个空文件夹并写入项目元数据。"
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={busy}
              disabled={
                !createForm.parentDir.trim() ||
                !createForm.name.trim() ||
                (createCheckReady && !createDirCheck?.ok)
              }
              onClick={() => void doCreate()}
            >
              <FolderPlus /> 创建
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <Field
            label="父目录"
            hint={
              defaultRoot
                ? `默认项目目录：${defaultRoot}；可为本次创建改选其他目录`
                : '尚未设置默认项目目录，可在“设置 → 项目默认值”中配置'
            }
          >
            <div className="flex gap-2">
              <input
                className="input mono"
                value={createForm.parentDir}
                onChange={(event) => setCreateForm({ ...createForm, parentDir: event.target.value })}
                placeholder="选择或输入父目录绝对路径"
              />
              <Button variant="ghost" onClick={() => void chooseParent()}>
                选择
              </Button>
            </div>
          </Field>
          {createForm.parentDir.trim() && createCheckReady && createDirCheck ? (
            createDirCheck.ok ? (
              <div className="text-[11px] text-[var(--green)]">父目录可用：{createDirCheck.path}</div>
            ) : (
              <Callout tone="warning">
                {createDirCheck.message ?? '父目录不可用'}；请重新选择或在文件夹选择器中新建目录。
              </Callout>
            )
          ) : null}
          <div className="form-grid">
            <Field label="项目名称" hint={'同时作为新文件夹名；不能包含 < > : " / \\ | ? *'}>
              <input
                className="input"
                value={createForm.name}
                maxLength={80}
                onChange={(event) => setCreateForm({ ...createForm, name: event.target.value })}
                placeholder="my-project"
              />
            </Field>
            <Field label="项目类型">
              <select
                className="select"
                value={createForm.projectType}
                onChange={(event) =>
                  setCreateForm({ ...createForm, projectType: event.target.value as ProjectType })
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
          {createTargetPreview ? (
            <div className="rounded-lg border border-[var(--border)] px-3 py-2 text-[11px]">
              <div className="text-[var(--muted-2)]">将创建项目目录</div>
              <div className="mono mt-0.5 break-all">{createTargetPreview}</div>
            </div>
          ) : null}
          <div className="text-[11px] text-[var(--muted)]">
            {projectTypeOptions.find((option) => option.value === createForm.projectType)?.hint}
          </div>
        </div>
      </Modal>

      <RenameProjectDialog
        open={Boolean(renameTarget)}
        project={renameTarget}
        onClose={() => setRenameTarget(null)}
        onSaved={() => {
          void refreshProjects()
        }}
      />
      <RemoveProjectDialog
        open={Boolean(removeTarget)}
        project={removeTarget}
        onClose={() => setRemoveTarget(null)}
        onRemoved={() => {
          void refreshProjects()
        }}
      />
      <MoveProjectDialog
        open={Boolean(moveTarget)}
        project={moveTarget}
        onClose={() => setMoveTarget(null)}
        onMoved={() => {
          void refreshProjects()
        }}
      />
      <RelocateProjectDialog
        open={Boolean(relocateTarget)}
        project={relocateTarget}
        onClose={() => setRelocateTarget(null)}
        onRelocated={() => {
          void refreshProjects()
        }}
      />
    </div>
  )
}

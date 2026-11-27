import { useState, type ReactNode } from 'react'
import { FolderKanban, FolderPlus, RefreshCw, Upload } from 'lucide-react'
import type { ProjectType } from '../../../shared/types'
import { useAppStore } from '../store'
import { Badge, Button, EmptyState, Field, Modal, ProgressBar } from '../components/ui'
import { projectTypeLabel, syncStateLabel, syncStateTone } from '../lib/format'
import { projectTypeOptions } from '../lib/intro'

export function ProjectsPage(): ReactNode {
  const projects = useAppStore((state) => state.projects)
  const refreshProjects = useAppStore((state) => state.refreshProjects)
  const openProject = useAppStore((state) => state.openProject)
  const notify = useAppStore((state) => state.notify)
  const [importOpen, setImportOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [importForm, setImportForm] = useState({ path: '', name: '', projectType: 'real' as ProjectType })
  const [createForm, setCreateForm] = useState({ parentDir: '', name: '', projectType: 'real' as ProjectType })

  const chooseImport = async () => {
    const dir = await window.skilldeck.app.chooseDirectory()
    if (!dir) return
    const name = dir.split(/[\\/]/).filter(Boolean).pop() ?? ''
    setImportForm((current) => ({ ...current, path: dir, name: current.name || name }))
  }

  const chooseParent = async () => {
    const dir = await window.skilldeck.app.chooseDirectory()
    if (!dir) return
    setCreateForm((current) => ({ ...current, parentDir: dir }))
  }

  const doImport = async () => {
    if (!importForm.path.trim()) {
      notify('请选择或输入项目路径', 'warning')
      return
    }
    setBusy(true)
    try {
      const project = await window.skilldeck.projects.import({
        path: importForm.path.trim(),
        name: importForm.name.trim() || undefined,
        projectType: importForm.projectType
      })
      await refreshProjects()
      setImportOpen(false)
      setImportForm({ path: '', name: '', projectType: 'real' })
      notify(`已导入 ${project.name}`, 'success')
      openProject(project.id)
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setBusy(false)
    }
  }

  const doCreate = async () => {
    if (!createForm.parentDir.trim() || !createForm.name.trim()) {
      notify('请选择父目录并填写项目名', 'warning')
      return
    }
    setBusy(true)
    try {
      const project = await window.skilldeck.projects.create({
        parentDir: createForm.parentDir.trim(),
        name: createForm.name.trim(),
        projectType: createForm.projectType,
        createReadme: true
      })
      await refreshProjects()
      setCreateOpen(false)
      setCreateForm({ parentDir: '', name: '', projectType: 'real' })
      notify(`已创建 ${project.name}`, 'success')
      openProject(project.id)
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setBusy(false)
    }
  }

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
          <Button variant="ghost" onClick={() => setImportOpen(true)}>
            <Upload /> 导入项目
          </Button>
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            <FolderPlus /> 新建项目
          </Button>
        </div>
      </div>

      {projects.length ? (
        <div className="project-grid">
          {projects.map((project) => (
            <button
              key={project.id}
              type="button"
              className="project-card"
              onClick={() => openProject(project.id)}
            >
              <div className="flex items-start gap-3">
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
          ))}
        </div>
      ) : (
        <EmptyState
          icon={<FolderKanban />}
          title="还没有项目"
          description="导入一个现有文件夹，或新建一个空项目。导入会创建 .skilldeck 元数据，并自动识别技术栈生成介绍草稿。"
          action={
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setImportOpen(true)}>
                <Upload /> 导入项目
              </Button>
              <Button variant="primary" onClick={() => setCreateOpen(true)}>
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
            <Button variant="primary" loading={busy} onClick={() => void doImport()}>
              <Upload /> 导入
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <Field label="项目文件夹" hint="会写入 .skilldeck/project.json 和介绍草稿">
            <div className="flex gap-2">
              <input
                className="input mono"
                value={importForm.path}
                onChange={(event) => setImportForm({ ...importForm, path: event.target.value })}
                placeholder="D:\\Projects\\my-project"
              />
              <Button variant="ghost" onClick={() => void chooseImport()}>
                选择
              </Button>
            </div>
          </Field>
          <div className="form-grid">
            <Field label="显示名称（可选）">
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
            <Button variant="primary" loading={busy} onClick={() => void doCreate()}>
              <FolderPlus /> 创建
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <Field label="父目录">
            <div className="flex gap-2">
              <input
                className="input mono"
                value={createForm.parentDir}
                onChange={(event) => setCreateForm({ ...createForm, parentDir: event.target.value })}
                placeholder="D:\\Projects"
              />
              <Button variant="ghost" onClick={() => void chooseParent()}>
                选择
              </Button>
            </div>
          </Field>
          <div className="form-grid">
            <Field label="项目名称">
              <input
                className="input"
                value={createForm.name}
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
          <div className="text-[11px] text-[var(--muted)]">
            {projectTypeOptions.find((option) => option.value === createForm.projectType)?.hint}
          </div>
        </div>
      </Modal>
    </div>
  )
}

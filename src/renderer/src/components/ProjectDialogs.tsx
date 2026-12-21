import { useEffect, useRef, useState, type ReactNode } from 'react'
import { FolderOpen, MoreHorizontal, Pencil, RefreshCw, Trash2 } from 'lucide-react'
import type {
  Project,
  ProjectCleanupPreview,
  ProjectMovePreview,
  ProjectMoveResult,
  ProjectRelocatePreview,
  ProjectRelocateResult,
  ProjectSummary
} from '../../../shared/types'
import type { ProjectRemoveResult } from '../../../shared/ipc'
import { useAppStore } from '../store'
import { Button, Callout, Field, Modal } from './ui'

function parentDir(target: string): string {
  const normalized = target.replace(/[\\/]+$/, '')
  const index = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'))
  if (index < 0) return ''
  if (index === 0) return normalized.slice(0, 1)
  if (index === 2 && /^[a-zA-Z]:/.test(normalized)) return normalized.slice(0, 3)
  return normalized.slice(0, index)
}

function baseName(target: string): string {
  const normalized = target.replace(/[\\/]+$/, '')
  const index = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'))
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

function joinPath(parent: string, name: string): string {
  if (!parent) return name
  const separator = parent.includes('\\') || /^[a-zA-Z]:/.test(parent) ? '\\' : '/'
  return `${parent.replace(/[\\/]+$/, '')}${separator}${name}`
}

function formatBytes(value?: number | null): string {
  if (value === null || value === undefined) return '未知'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function issueTone(severity: 'error' | 'warning'): 'error' | 'warning' {
  return severity === 'error' ? 'error' : 'warning'
}

export interface RenameProjectTarget {
  id: string
  name: string
  introName?: string
}

export function RenameProjectDialog({
  open,
  project,
  onClose,
  onSaved
}: {
  open: boolean
  project: RenameProjectTarget | null
  onClose: () => void
  onSaved?: (project: Project) => void
}): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const [name, setName] = useState('')
  const [syncIntroTitle, setSyncIntroTitle] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !project) return
    setName(project.name)
    const introName = project.introName?.trim() ?? ''
    setSyncIntroTitle(Boolean(introName && introName === project.name.trim()))
    setError(null)
    setSaving(false)
    // 避免父组件每次渲染传入新对象时重置正在输入的名称
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, project?.id, project?.name, project?.introName])

  if (!project) return null
  const trimmed = name.trim()
  const hasIntro = Boolean(project.introName?.trim())
  const introName = project.introName?.trim() ?? ''
  const nameChanged = trimmed !== project.name.trim()
  const introChanged = hasIntro && syncIntroTitle && trimmed !== introName
  const introDiffers = hasIntro && introName !== project.name.trim()
  const canSubmit = Boolean(trimmed) && (nameChanged || introChanged) && !saving

  const submit = async () => {
    if (!canSubmit) return
    setSaving(true)
    setError(null)
    try {
      const updated = await window.writ.projects.update(project.id, {
        name: trimmed,
        ...(hasIntro && syncIntroTitle ? { syncIntroTitle: true } : {})
      })
      notify(nameChanged ? '项目名称已更新' : '项目介绍标题已更新', 'success')
      onSaved?.(updated)
      onClose()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      notify(message, 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      title="编辑项目名称"
      subtitle="只影响羽书列表与侧边栏显示，不会重命名磁盘文件夹"
      onClose={() => {
        if (!saving) onClose()
      }}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" loading={saving} disabled={!canSubmit} onClick={() => void submit()}>
            保存名称
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="项目显示名称" hint="最多 100 个字符；不会改变文件夹名或路径">
          <input
            className="input"
            value={name}
            maxLength={100}
            autoFocus
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void submit()
            }}
          />
        </Field>

        {hasIntro ? (
          <div className="flex flex-col gap-2">
            <label className="flex items-start justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
              <span>
                <span className="block text-[12px] font-semibold">同时更新项目介绍标题</span>
                <span className="block text-[11px] text-[var(--muted-2)]">
                  修改 .writ/intro.json 的 name 并重新生成 .writ/PROJECT.md 标题
                </span>
              </span>
              <input
                type="checkbox"
                checked={syncIntroTitle}
                onChange={(event) => setSyncIntroTitle(event.target.checked)}
              />
            </label>
            {introDiffers ? (
              <Callout tone="info">
                当前介绍标题为「{introName}」，与显示名「{project.name}」不同；默认不会改动它。
              </Callout>
            ) : null}
            {syncIntroTitle ? (
              <div className="text-[11px] text-[var(--muted)]">
                介绍标题将由「{introName}」变为「{trimmed || '（空）'}」。
              </div>
            ) : null}
          </div>
        ) : (
          <Callout tone="info">该项目还没有介绍（intro.json），本次改名不会创建或修改介绍内容。</Callout>
        )}

        {error ? <Callout tone="error">{error}</Callout> : null}
      </div>
    </Modal>
  )
}

export interface MoveProjectTarget {
  id: string
  name: string
  path: string
  exists?: boolean
}

export function MoveProjectDialog({
  open,
  project,
  onClose,
  onMoved
}: {
  open: boolean
  project: MoveProjectTarget | null
  onClose: () => void
  onMoved?: (result: ProjectMoveResult) => void
}): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const [targetParent, setTargetParent] = useState('')
  const [folderName, setFolderName] = useState('')
  const [preview, setPreview] = useState<ProjectMovePreview | null>(null)
  const [checking, setChecking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !project) return
    setTargetParent(parentDir(project.path))
    setFolderName(baseName(project.path))
    setPreview(null)
    setError(null)
    setBusy(false)
    setChecking(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, project?.id, project?.path])

  useEffect(() => {
    if (!open || !project) return
    if (!targetParent.trim() || !folderName.trim()) {
      setPreview(null)
      return
    }
    let cancelled = false
    setChecking(true)
    const timer = setTimeout(() => {
      window.writ.projects
        .previewMove({ projectId: project.id, targetParent: targetParent.trim(), folderName: folderName.trim() })
        .then((result) => {
          if (cancelled) return
          setPreview(result)
          setError(null)
        })
        .catch((caught) => {
          if (cancelled) return
          setPreview(null)
          setError(caught instanceof Error ? caught.message : String(caught))
        })
        .finally(() => {
          if (!cancelled) setChecking(false)
        })
    }, 260)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, project?.id, targetParent, folderName])

  if (!project) return null
  const missing = project.exists === false
  const cross = preview?.volumeMode === 'cross'
  const errorIssues = preview?.issues.filter((item) => item.severity === 'error') ?? []
  const warningIssues = preview?.issues.filter((item) => item.severity === 'warning') ?? []
  const canSubmit = Boolean(preview?.ok) && !checking && !busy && !missing

  const chooseParent = async () => {
    const chosen = await window.writ.app.chooseDirectory({
      title: '选择目标父目录',
      defaultPath: targetParent || undefined
    })
    if (chosen) setTargetParent(chosen)
  }

  const submit = async () => {
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    try {
      const result = await window.writ.projects.move(
        { projectId: project.id, targetParent: targetParent.trim(), folderName: folderName.trim() },
        { sync: true }
      )
      for (const warning of result.warnings) notify(warning.message, 'warning')
      notify(`项目已移动到 ${result.newPath}`, 'success')
      onMoved?.(result)
      onClose()
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setError(message)
      notify(message, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      title="移动 / 重命名项目文件夹"
      subtitle={`项目：${project.name}（项目 ID 与激活技能保持不变）`}
      wide
      onClose={() => {
        if (!busy) onClose()
      }}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" loading={busy} disabled={!canSubmit} onClick={() => void submit()}>
            {cross ? '复制并迁移' : preview?.mode === 'case-rename' || preview?.mode === 'rename' ? '重命名文件夹' : '移动到新位置'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {missing ? (
          <Callout tone="warning">项目路径已丢失，无法移动；请使用“重新定位”或从列表移除。</Callout>
        ) : null}
        <Field label="目标父目录" hint="必须是已存在的文件夹；可点“选择”改变位置">
          <div className="flex gap-2">
            <input
              className="input"
              value={targetParent}
              placeholder="例如 D:\\Projects"
              onChange={(event) => setTargetParent(event.target.value)}
            />
            <Button variant="ghost" className="shrink-0" onClick={() => void chooseParent()}>
              <FolderOpen /> 选择
            </Button>
          </div>
        </Field>
        <Field label="目标文件夹名" hint="只修改磁盘文件夹名；不会修改羽书显示名或介绍标题">
          <input
            className="input"
            value={folderName}
            maxLength={80}
            onChange={(event) => setFolderName(event.target.value)}
          />
        </Field>
        <div className="rounded-lg border border-[var(--border)] px-3 py-2 text-[11px]">
          <div className="text-[var(--muted-2)]">目标路径</div>
          <div className="mono mt-0.5 break-all">
            {preview?.targetPath || joinPath(targetParent.trim(), folderName.trim()) || '—'}
          </div>
          {preview ? (
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[var(--muted)]">
              <span>方式：{cross ? '跨盘迁移（复制 → 校验 → 切换）' : '同卷移动/重命名'}</span>
              {preview.mode === 'case-rename' ? <span>仅大小写改名（使用临时名两步完成）</span> : null}
              {cross ? (
                <span>
                  源大小约 {formatBytes(preview.sourceSizeBytes)}，目标盘可用空间 {formatBytes(preview.targetFreeBytes)}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
        {checking ? <div className="text-[11px] text-[var(--muted)]">正在检查目标路径…</div> : null}
        {errorIssues.map((item) => (
          <Callout key={`${item.code}:${item.message}`} tone={issueTone(item.severity)}>
            {item.message}
          </Callout>
        ))}
        {warningIssues.map((item) => (
          <Callout key={`${item.code}:${item.message}`} tone={issueTone(item.severity)}>
            {item.message}
          </Callout>
        ))}
        {cross ? (
          <Callout tone={errorIssues.length ? 'warning' : 'info'}>
            跨盘迁移会先复制并校验全部文件，再切换项目记录。成功后旧目录会作为<strong>同盘隔离副本</strong>保留，直到你在
            “数据管理”页手动清理；阶段 2 不提供成功后撤销。
          </Callout>
        ) : null}
        <Callout tone="warning">
          请先关闭占用该目录的终端、OpenCode 与编辑器。迁移期间项目会被锁定，完成后会自动重新同步 OpenCode 配置。
        </Callout>
        {error ? <Callout tone="error">{error}</Callout> : null}
      </div>
    </Modal>
  )
}

export interface RelocateProjectTarget {
  id: string
  name: string
  path: string
  exists?: boolean
}

export function RelocateProjectDialog({
  open,
  project,
  onClose,
  onRelocated
}: {
  open: boolean
  project: RelocateProjectTarget | null
  onClose: () => void
  onRelocated?: (result: ProjectRelocateResult) => void
}): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const [targetPath, setTargetPath] = useState('')
  const [preview, setPreview] = useState<ProjectRelocatePreview | null>(null)
  const [checking, setChecking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !project) return
    setTargetPath('')
    setPreview(null)
    setError(null)
    setBusy(false)
    setChecking(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, project?.id])

  useEffect(() => {
    if (!open || !project || !targetPath.trim()) {
      setPreview(null)
      return
    }
    let cancelled = false
    setChecking(true)
    const timer = setTimeout(() => {
      window.writ.projects
        .previewRelocate({ projectId: project.id, path: targetPath.trim() })
        .then((result) => {
          if (cancelled) return
          setPreview(result)
          setError(null)
        })
        .catch((caught) => {
          if (cancelled) return
          setPreview(null)
          setError(caught instanceof Error ? caught.message : String(caught))
        })
        .finally(() => {
          if (!cancelled) setChecking(false)
        })
    }, 260)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, project?.id, targetPath])

  if (!project) return null
  const errorIssues = preview?.issues.filter((item) => item.severity === 'error') ?? []
  const canSubmit = Boolean(preview?.ok) && !checking && !busy

  const chooseFolder = async () => {
    const chosen = await window.writ.app.chooseDirectory({
      title: '选择移动后的项目文件夹',
      defaultPath: targetPath || parentDir(project.path)
    })
    if (chosen) setTargetPath(chosen)
  }

  const submit = async () => {
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    try {
      const result = await window.writ.projects.relocate(
        { projectId: project.id, path: targetPath.trim() },
        { sync: true }
      )
      for (const warning of result.warnings) notify(warning.message, 'warning')
      notify(`项目已重新定位到 ${result.newPath}`, 'success')
      onRelocated?.(result)
      onClose()
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setError(message)
      notify(message, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      title="重新定位项目"
      subtitle={`项目：${project.name}（不移动磁盘文件，只更新羽书记录与路径引用）`}
      wide
      onClose={() => {
        if (!busy) onClose()
      }}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" loading={busy} disabled={!canSubmit} onClick={() => void submit()}>
            确认重新定位
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Callout tone="info">
          原登记路径：<span className="mono break-all">{project.path}</span>
          <br />
          新目录必须已存在，并包含同一项目 ID 的 <span className="mono">.writ/project.json</span>。
        </Callout>
        <Field label="新项目目录" hint="选择或输入已移动后的完整项目文件夹路径">
          <div className="flex gap-2">
            <input
              className="input"
              value={targetPath}
              placeholder="选择移动后的项目文件夹"
              onChange={(event) => setTargetPath(event.target.value)}
            />
            <Button variant="ghost" className="shrink-0" onClick={() => void chooseFolder()}>
              <FolderOpen /> 选择
            </Button>
          </div>
        </Field>
        {checking ? <div className="text-[11px] text-[var(--muted)]">正在检查目录与项目 ID…</div> : null}
        {preview ? (
          <div className="rounded-lg border border-[var(--border)] px-3 py-2 text-[11px]">
            <div className="text-[var(--muted-2)]">新路径</div>
            <div className="mono mt-0.5 break-all">{preview.newPath}</div>
            {preview.configTargetPath ? (
              <>
                <div className="mt-2 text-[var(--muted-2)]">OpenCode 配置目标</div>
                <div className="mono mt-0.5 break-all">{preview.configTargetPath}</div>
              </>
            ) : null}
          </div>
        ) : null}
        {errorIssues.map((item) => (
          <Callout key={`${item.code}:${item.message}`} tone="error">
            {item.message}
          </Callout>
        ))}
        {error ? <Callout tone="error">{error}</Callout> : null}
      </div>
    </Modal>
  )
}

export function CleanProjectDialog({
  open,
  project,
  onClose,
  onCleaned
}: {
  open: boolean
  project: { id: string; name: string; exists?: boolean; pathState?: string } | null
  onClose: () => void
  onCleaned?: () => void
}): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const [preview, setPreview] = useState<ProjectCleanupPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !project) return
    setConfirmed(false)
    setError(null)
    setBusy(false)
    setPreview(null)
    setLoading(true)
    let cancelled = false
    window.writ.projects
      .previewCleanup(project.id)
      .then((result) => {
        if (!cancelled) setPreview(result)
      })
      .catch((caught) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, project?.id])

  if (!project) return null
  const errorIssues = preview?.issues.filter((item) => item.severity === 'error') ?? []
  const canSubmit = Boolean(preview?.ok) && confirmed && !busy && !loading

  const submit = async () => {
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    try {
      const result = await window.writ.projects.clean(project.id)
      notify(`已清理羽书痕迹并移除 ${result.name}（源码保留）`, 'success')
      onCleaned?.()
      onClose()
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setError(message)
      notify(message, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      title="移除并清理羽书痕迹"
      subtitle={`项目：${project.name}（不会删除源码目录）`}
      wide
      onClose={() => {
        if (!busy) onClose()
      }}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button variant="danger" loading={busy} disabled={!canSubmit} onClick={() => void submit()}>
            <Trash2 /> 清理并移除
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {loading ? <div className="text-[12px] text-[var(--muted)]">正在生成影响预览…</div> : null}
        {preview ? (
          <>
            <Callout tone="warning">
              将清理羽书写入当前项目的 OpenCode 托管策略与 <span className="mono">.writ/PROJECT.md</span>{' '}
              instructions（保留用户其他配置与注释），并把下列目录移入集中回收站，然后移除项目记录。
              <strong>项目源码、.opencode/skills、用量历史与技能备份都会保留。</strong>
            </Callout>
            <div className="rounded-lg border border-[var(--border)] px-3 py-2 text-[11px]">
              <div>
                托管策略：{preview.managedPolicyCount} 条；托管说明：{preview.managedInstructionCount} 条
              </div>
              {preview.configTargetPath ? (
                <div className="mt-1">
                  <span className="text-[var(--muted-2)]">OpenCode 配置：</span>
                  <span className="mono break-all">{preview.configTargetPath}</span>
                </div>
              ) : (
                <div className="mt-1 text-[var(--muted-2)]">尚未记录 OpenCode 配置目标</div>
              )}
              <div className="mt-2 text-[var(--muted-2)]">将移入回收站：</div>
              {preview.metadataPaths.length ? (
                preview.metadataPaths.map((item) => (
                  <div key={item} className="mono break-all">
                    {item}
                  </div>
                ))
              ) : (
                <div className="text-[var(--muted-2)]">（没有 .writ/.skilldeck 目录）</div>
              )}
            </div>
            {preview.warnings.map((item) => (
              <Callout key={`${item.code}:${item.message}`} tone="warning">
                {item.message}
              </Callout>
            ))}
            {errorIssues.map((item) => (
              <Callout key={`${item.code}:${item.message}`} tone="error">
                {item.message}
              </Callout>
            ))}
            {preview.ok ? (
              <label className="flex items-start justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
                <span className="text-[12px]">
                  我确认清理羽书托管配置与项目元数据，并了解源码目录会保留在原位置。
                </span>
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.target.checked)}
                />
              </label>
            ) : null}
          </>
        ) : null}
        {error ? <Callout tone="error">{error}</Callout> : null}
      </div>
    </Modal>
  )
}

export interface RemoveProjectTarget {
  id: string
  name: string
  exists?: boolean
}

export function RemoveProjectDialog({
  open,
  project,
  onClose,
  onRemoved
}: {
  open: boolean
  project: RemoveProjectTarget | null
  onClose: () => void
  onRemoved?: (result: ProjectRemoveResult) => void
}): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setRemoving(false)
    setError(null)
  }, [open, project?.id])

  if (!project) return null
  const missing = project.exists === false

  const submit = async () => {
    setRemoving(true)
    setError(null)
    try {
      const result = await window.writ.projects.remove(project.id, false)
      notify(`已从项目列表移除 ${result.name ?? project.name}`, 'success')
      onRemoved?.(result)
      onClose()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      notify(message, 'error')
    } finally {
      setRemoving(false)
    }
  }

  return (
    <Modal
      open={open}
      title={missing ? '移除路径丢失的项目记录' : '从羽书移除项目'}
      subtitle={`项目：${project.name}`}
      onClose={() => {
        if (!removing) onClose()
      }}
      footer={
        <>
          <Button variant="ghost" disabled={removing} onClick={onClose}>
            取消
          </Button>
          <Button variant="danger" loading={removing} onClick={() => void submit()}>
            <Trash2 /> 从列表移除
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Callout tone={missing ? 'warning' : 'info'}>
          {missing ? (
            <>
              项目路径已丢失。仍可移除这条羽书记录；<strong>不会删除任何文件</strong>。
            </>
          ) : (
            <>
              只从项目列表移除，<strong>不会删除项目源码、.writ 元数据或 OpenCode 配置</strong>。
              之后重新导入同一文件夹可恢复原项目。
            </>
          )}
        </Callout>
        <div className="text-[11px] leading-relaxed text-[var(--muted)]">
          如需同时清理羽书托管的 OpenCode 配置与 .writ 元数据，请使用“设置 → 危险区域”中的“移除并清理羽书痕迹”。
        </div>
        {error ? <Callout tone="error">{error}</Callout> : null}
      </div>
    </Modal>
  )
}

export function ProjectActionsMenu({
  project,
  onRename,
  onRemove,
  onMove,
  onRelocate
}: {
  project: ProjectSummary
  onRename: () => void
  onRemove: () => void
  onMove?: () => void
  onRelocate?: () => void
}): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const missing = project.exists === false || project.pathState === 'missing'

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const firstItem = menuRef.current?.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not([disabled])'
    )
    firstItem?.focus()
  }, [open])

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not([disabled])'
      ) ?? []
    )
    if (!items.length) return
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    let next = index
    if (event.key === 'ArrowDown') {
      next = index < 0 ? 0 : (index + 1) % items.length
    } else if (event.key === 'ArrowUp') {
      next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length
    } else if (event.key === 'Home') {
      next = 0
    } else if (event.key === 'End') {
      next = items.length - 1
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
      return
    } else {
      return
    }
    event.preventDefault()
    items[next]?.focus()
  }

  const openFolder = async () => {
    setOpen(false)
    try {
      await window.writ.projects.openFolder(project.path)
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  return (
    <div className="project-actions" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="icon-btn project-actions-trigger"
        aria-label="项目操作"
        aria-haspopup="menu"
        aria-expanded={open}
        title="项目操作"
        onClick={(event) => {
          event.stopPropagation()
          setOpen((value) => !value)
        }}
      >
        <MoreHorizontal />
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="project-actions-menu"
          role="menu"
          onKeyDown={handleMenuKeyDown}
        >
          <button
            type="button"
            role="menuitem"
            className="project-actions-item"
            disabled={!project.exists}
            onClick={() => void openFolder()}
          >
            <FolderOpen /> 打开文件夹
          </button>
          <button
            type="button"
            role="menuitem"
            className="project-actions-item"
            onClick={() => {
              setOpen(false)
              onRename()
            }}
          >
            <Pencil /> 编辑名称
          </button>
          {onMove && !missing ? (
            <button
              type="button"
              role="menuitem"
              className="project-actions-item"
              onClick={() => {
                setOpen(false)
                onMove()
              }}
            >
              <FolderOpen /> 移动 / 重命名文件夹
            </button>
          ) : null}
          {onRelocate && missing ? (
            <button
              type="button"
              role="menuitem"
              className="project-actions-item"
              onClick={() => {
                setOpen(false)
                onRelocate()
              }}
            >
              <RefreshCw /> 重新定位…
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className="project-actions-item danger"
            onClick={() => {
              setOpen(false)
              onRemove()
            }}
          >
            <Trash2 /> 从列表移除
          </button>
        </div>
      ) : null}
    </div>
  )
}

export function MissingProjectNotice({
  name,
  onRelocate
}: {
  name: string
  onRelocate?: () => void
}): ReactNode {
  return (
    <Callout tone="warning">
      <strong>「{name}」的源码目录已丢失。</strong>
      可能是文件夹被移动或删除。你可以选择重新定位到移动后的项目目录，或从列表移除记录。
      {onRelocate ? (
        <div className="mt-2">
          <Button size="sm" variant="primary" onClick={onRelocate}>
            重新定位…
          </Button>
        </div>
      ) : null}
    </Callout>
  )
}

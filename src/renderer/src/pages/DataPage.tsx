import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Archive,
  BarChart3,
  Database,
  Download,
  HardDriveDownload,
  Import,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2
} from 'lucide-react'
import type {
  DatabaseInfo,
  SkillBackupCreateInput,
  SkillBackupRestoreInput,
  SkillBackupRestoreResult,
  SkillBackupSummary,
  UsageDbStatus
} from '../../../shared/types'
import { useAppStore } from '../store'
import { Badge, Button, Callout, EmptyState, Field, Modal, Spinner, Stat } from '../components/ui'
import { formatDate, relativeTime, shortPath } from '../lib/format'

function formatBytes(value?: number): string {
  if (!value) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let size = value
  let index = 0
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  return `${size.toFixed(size >= 100 || index === 0 ? 0 : 1)} ${units[index]}`
}

function kindLabel(kind: SkillBackupSummary['kind']): string {
  if (kind === 'auto') return '自动'
  if (kind === 'pre-delete') return '删除前'
  if (kind === 'pre-restore') return '恢复前'
  return '手动'
}

function scopeLabel(scope: SkillBackupSummary['scope']): string {
  return scope === 'global' ? '全局' : '项目'
}

export function DataPage(): ReactNode {
  const projects = useAppStore((state) => state.projects)
  const notify = useAppStore((state) => state.notify)
  const refreshSkills = useAppStore((state) => state.refreshSkills)
  const [info, setInfo] = useState<DatabaseInfo | null>(null)
  const [usage, setUsage] = useState<UsageDbStatus | null>(null)
  const [backups, setBackups] = useState<SkillBackupSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [scope, setScope] = useState<SkillBackupSummary['scope']>('global')
  const [projectId, setProjectId] = useState('')
  const [includeCompat, setIncludeCompat] = useState(false)
  const [note, setNote] = useState('')
  const [restoring, setRestoring] = useState<SkillBackupSummary | null>(null)
  const [restoreTarget, setRestoreTarget] = useState<'original' | 'global' | 'project'>('original')
  const [restoreProjectId, setRestoreProjectId] = useState('')
  const [restoreConflict, setRestoreConflict] = useState<'skip' | 'overwrite' | 'rename'>('skip')
  const [restorePlan, setRestorePlan] = useState<SkillBackupRestoreResult | null>(null)

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      const [nextInfo, nextUsage, nextBackups] = await Promise.all([
        window.skilldeck.data.info(),
        window.skilldeck.usage.status(),
        window.skilldeck.data.listSkillBackups()
      ])
      setInfo(nextInfo)
      setUsage(nextUsage)
      setBackups(nextBackups)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    const off = window.skilldeck.events.onUsageChanged(() => {
      void window.skilldeck.usage.status().then(setUsage)
    })
    return off
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (scope === 'project' && !projectId && projects[0]) setProjectId(projects[0].id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, projects])

  const createBackup = async () => {
    setBusy('backup')
    try {
      const input: SkillBackupCreateInput = {
        scope,
        ...(scope === 'project' ? { projectId } : {}),
        includeCompat,
        note: note.trim() || undefined
      }
      const created = await window.skilldeck.data.createSkillBackup(input)
      setCreateOpen(false)
      setNote('')
      notify(`技能备份已创建：${created.skillCount} 个技能，${formatBytes(created.archiveSize)}`, 'success')
      await load()
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      setBusy('')
    }
  }

  const importBackup = async () => {
    try {
      const file = await window.skilldeck.data.chooseBackupFile()
      if (!file) return
      setBusy('import')
      const imported = await window.skilldeck.data.importSkillBackup({ archivePath: file })
      notify(`已导入备份：${imported.skillCount} 个技能`, 'success')
      await load()
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      setBusy('')
    }
  }

  const exportBackup = async (backup: SkillBackupSummary) => {
    try {
      const target = await window.skilldeck.data.chooseExportPath(`${backup.id}.zip`)
      if (!target) return
      setBusy(`export:${backup.id}`)
      const path = await window.skilldeck.data.exportSkillBackup(backup.id, target)
      notify(`备份已导出：${path}`, 'success')
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      setBusy('')
    }
  }

  const deleteBackup = async (backup: SkillBackupSummary) => {
    if (!window.confirm(`删除技能备份 ${backup.id}？归档会移动到回收站。`)) return
    setBusy(`delete:${backup.id}`)
    try {
      await window.skilldeck.data.deleteSkillBackup(backup.id)
      notify('技能备份已删除', 'success')
      await load()
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      setBusy('')
    }
  }

  const openRestore = (backup: SkillBackupSummary) => {
    setRestoring(backup)
    setRestoreTarget(backup.scope === 'global' ? 'global' : 'original')
    setRestoreProjectId(backup.projectId ?? '')
    setRestoreConflict('skip')
    setRestorePlan(null)
  }

  const restoreInput = (dryRun: boolean): SkillBackupRestoreInput => ({
    backupId: restoring?.id ?? '',
    target: restoreTarget,
    projectId: restoreTarget === 'project' || restoreTarget === 'original' ? restoreProjectId || undefined : undefined,
    conflict: restoreConflict,
    dryRun,
    confirm: !dryRun
  })

  const dryRun = async () => {
    if (!restoring) return
    setBusy('restore-plan')
    try {
      setRestorePlan(await window.skilldeck.data.restoreSkillBackup(restoreInput(true)))
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      setBusy('')
    }
  }

  const restore = async () => {
    if (!restoring) return
    const label = restoreConflict === 'overwrite' ? '覆盖现有技能（会先自动备份）' : '恢复技能'
    if (!window.confirm(`${label}？`)) return
    setBusy('restore')
    try {
      const result = await window.skilldeck.data.restoreSkillBackup(restoreInput(false))
      setRestorePlan(result)
      notify(
        `恢复完成：新增 ${result.added}，覆盖 ${result.overwritten}，跳过 ${result.skipped}`,
        result.errors.length ? 'warning' : 'success'
      )
      await refreshSkills()
      await load()
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      setBusy('')
    }
  }

  const dbAction = async (action: 'backup' | 'check' | 'vacuum') => {
    setBusy(action)
    try {
      if (action === 'backup') {
        const result = await window.skilldeck.data.backupDatabase()
        notify(`数据库已备份：${result.path}`, 'success')
      } else if (action === 'check') {
        const result = await window.skilldeck.data.check()
        notify(result.ok ? '数据库检查通过' : `数据库检查发现问题：${result.messages.join('; ')}`, result.ok ? 'success' : 'error')
      } else {
        const result = await window.skilldeck.data.vacuum()
        notify(`VACUUM 完成：${formatBytes(result.before)} → ${formatBytes(result.after)}`, 'success')
      }
      await load()
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      setBusy('')
    }
  }

  const scanUsage = async (rebuild = false) => {
    setBusy(rebuild ? 'rebuild' : 'scan')
    try {
      await window.skilldeck.usage.scan({ force: true, rebuild })
      const status = await window.skilldeck.usage.status()
      setUsage(status)
      notify(rebuild ? '正在重建用量索引' : '正在增量更新用量索引', 'success')
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      setBusy('')
    }
  }

  const clearUsage = async () => {
    if (!window.confirm('清除本地用量历史？不会影响 OpenCode 会话库和技能文件。')) return
    setBusy('clear-usage')
    try {
      await window.skilldeck.data.clearUsage()
      useAppStore.getState().clearUsage()
      setUsage(await window.skilldeck.usage.status())
      notify('本地用量历史已清除', 'success')
      await load()
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      setBusy('')
    }
  }

  const totals = useMemo(() => {
    return {
      count: backups.length,
      size: backups.reduce((sum, backup) => sum + backup.archiveSize, 0),
      skills: backups.reduce((sum, backup) => sum + backup.skillCount, 0),
      last: backups[0]?.createdAt
    }
  }, [backups])

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <div className="page-eyebrow">Storage</div>
          <h1 className="page-title">数据管理</h1>
          <p className="page-subtitle">
            数据库、用量索引和技能备份。所有数据都在本机，不上传。
          </p>
        </div>
        <div className="header-actions">
          <Button variant="ghost" loading={loading} onClick={() => void load()}>
            <RefreshCw /> 刷新
          </Button>
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            <Archive /> 备份技能
          </Button>
        </div>
      </div>

      {error ? <Callout tone="warning">{error}</Callout> : null}

      <div className="stat-grid mb-4">
        <Stat label="数据库" value={formatBytes(info?.size)} small />
        <Stat label="WAL" value={formatBytes(info?.walSize)} small />
        <Stat label="技能备份" value={totals.count} />
        <Stat label="备份占用" value={formatBytes(totals.size)} small />
        <Stat label="最近备份" value={relativeTime(totals.last)} small />
        <Stat label="用量事件" value={usage?.events ?? 0} />
      </div>

      <div className="panel mb-4">
        <div className="panel-header">
          <div>
            <div className="panel-title">技能备份</div>
            <div className="panel-subtitle">
              创建、导入、导出和恢复技能。恢复覆盖前会自动备份当前技能。
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" loading={busy === 'import'} onClick={() => void importBackup()}>
              <Import /> 导入备份
            </Button>
            <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
              <Archive /> 备份技能
            </Button>
          </div>
        </div>
        <div className="panel-body">
          {backups.length ? (
            <div className="skill-backup-table">
              <div className="skill-backup-row skill-backup-head">
                <span>时间</span>
                <span>类型</span>
                <span>范围</span>
                <span className="text-right">技能</span>
                <span className="text-right">大小</span>
                <span className="text-right">操作</span>
              </div>
              {backups.map((backup) => (
                <div key={backup.id} className="skill-backup-row">
                  <div>
                    <div className="font-[600]">{formatDate(backup.createdAt)}</div>
                    <div className="mono mt-0.5 text-[10px] text-[var(--muted-2)]">{backup.id}</div>
                  </div>
                  <div>
                    <Badge tone={backup.kind === 'pre-restore' || backup.kind === 'pre-delete' ? 'amber' : 'slate'}>
                      {kindLabel(backup.kind)}
                    </Badge>
                  </div>
                  <div className="text-[11px] text-[var(--muted)]">
                    {scopeLabel(backup.scope)}
                    {backup.note ? <div className="truncate text-[10px]">{backup.note}</div> : null}
                  </div>
                  <div className="text-right">
                    <div className="font-[650]">{backup.skillCount}</div>
                    <div className="text-[10px] text-[var(--muted-2)]">{backup.fileCount} 文件</div>
                  </div>
                  <div className="text-right text-[11px] text-[var(--muted)]">{formatBytes(backup.archiveSize)}</div>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => openRestore(backup)} title="恢复">
                      <RotateCcw />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={busy === `export:${backup.id}`}
                      onClick={() => void exportBackup(backup)}
                      title="导出"
                    >
                      <Download />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={busy === `delete:${backup.id}`}
                      onClick={() => void deleteBackup(backup)}
                      title="删除"
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState
              title="还没有技能备份"
              description="先备份全局技能或某个项目，之后可以导出、导入或恢复到 OpenCode 技能目录。"
              icon={<Archive />}
              action={
                <Button variant="primary" onClick={() => setCreateOpen(true)}>
                  <Archive /> 备份技能
                </Button>
              }
            />
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <div className="panel">
          <div className="panel-header">
            <div>
              <div className="panel-title">用量索引</div>
              <div className="panel-subtitle">只读 OpenCode 会话库，增量写入本地数据库</div>
            </div>
            <BarChart3 size={17} className="text-[var(--accent)]" />
          </div>
          <div className="panel-body flex flex-col gap-3">
            <div className="text-[11px] text-[var(--muted)]">
              <div className="mono break-all">{usage?.sourcePath ? shortPath(usage.sourcePath) : '未找到 OpenCode 会话库'}</div>
              <div className="mt-1">
                扫描于 {relativeTime(usage?.lastScanAt)} · {usage?.events ?? 0} 次调用 · {usage?.fileTouches ?? 0} 次文件访问
              </div>
              {usage?.pendingRows ? <div className="mt-1 text-[var(--amber)]">{usage.pendingRows} 行待回查</div> : null}
            </div>
            <div className="actions-row">
              <Button size="sm" variant="ghost" loading={busy === 'scan'} onClick={() => void scanUsage(false)}>
                <RefreshCw /> 增量扫描
              </Button>
              <Button size="sm" variant="ghost" loading={busy === 'rebuild'} onClick={() => void scanUsage(true)}>
                <RotateCcw /> 重建索引
              </Button>
              <Button size="sm" variant="ghost" loading={busy === 'clear-usage'} onClick={() => void clearUsage()}>
                <Trash2 /> 清除用量历史
              </Button>
            </div>
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <div>
              <div className="panel-title">数据库维护</div>
              <div className="panel-subtitle">备份、检查与压缩本地数据库</div>
            </div>
            <Database size={17} className="text-[var(--accent)]" />
          </div>
          <div className="panel-body flex flex-col gap-3">
            <div className="text-[11px] text-[var(--muted)]">
              <div className="mono break-all">{shortPath(info?.path ?? '')}</div>
              <div className="mt-1">
                schema v{info?.schemaVersion ?? '—'} · {info?.tables.length ?? 0} 张表 · {formatBytes(info?.size)}
              </div>
            </div>
            <div className="actions-row">
              <Button size="sm" variant="ghost" loading={busy === 'backup'} onClick={() => void dbAction('backup')}>
                <HardDriveDownload /> 备份数据库
              </Button>
              <Button size="sm" variant="ghost" loading={busy === 'check'} onClick={() => void dbAction('check')}>
                <ShieldCheck /> 检查
              </Button>
              <Button size="sm" variant="ghost" loading={busy === 'vacuum'} onClick={() => void dbAction('vacuum')}>
                <Trash2 /> VACUUM
              </Button>
            </div>
          </div>
        </div>
      </div>

      <div className="panel mt-4">
        <div className="panel-header">
          <div>
            <div className="panel-title">表统计</div>
            <div className="panel-subtitle">本地数据库各表的行数</div>
          </div>
          <Badge tone="slate">{info?.tables.length ?? 0} 张表</Badge>
        </div>
        <div className="panel-body">
          {info?.tables.length ? (
            <div className="grid grid-cols-1 gap-1 text-[11px] md:grid-cols-2 xl:grid-cols-3">
              {info.tables.map((table) => (
                <div key={table.name} className="flex items-center justify-between rounded-lg border border-[var(--border)] px-2 py-1.5">
                  <span className="mono truncate">{table.name}</span>
                  <span className="text-[var(--muted)]">{table.rows}</span>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-[11px] text-[var(--muted-2)]">暂无数据</div>
          )}
        </div>
      </div>

      <Modal
        open={createOpen}
        title="备份技能"
        subtitle="把当前技能打包为本地归档，默认不包含内置技能"
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button variant="primary" loading={busy === 'backup'} onClick={() => void createBackup()}>
              <Archive /> 创建备份
            </Button>
          </>
        }
      >
        <div className="form-grid">
          <Field label="范围">
            <select className="select" value={scope} onChange={(event) => setScope(event.target.value as 'global' | 'project')}>
              <option value="global">全局 OpenCode 技能</option>
              <option value="project">指定项目</option>
            </select>
          </Field>
          {scope === 'project' ? (
            <Field label="项目">
              <select className="select" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                <option value="">选择项目</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <Field label="备注">
            <input className="input" value={note} onChange={(event) => setNote(event.target.value)} placeholder="例如：升级前备份" />
          </Field>
          <label className="flex items-center gap-2 text-[12px]">
            <input type="checkbox" checked={includeCompat} onChange={(event) => setIncludeCompat(event.target.checked)} />
            同时备份兼容目录（.claude / .agents）
          </label>
        </div>
        <div className="mt-3 text-[11px] leading-relaxed text-[var(--muted-2)]">
          备份归档保存在 SkillDeck 数据目录，不写入技能目录。需要分享或迁移时使用“导出备份”。
        </div>
      </Modal>

      <Modal
        open={Boolean(restoring)}
        title="恢复技能备份"
        subtitle={restoring ? `${restoring.skillCount} 个技能 · ${formatBytes(restoring.archiveSize)}` : undefined}
        onClose={() => setRestoring(null)}
        wide
        footer={
          <>
            <Button variant="ghost" onClick={() => setRestoring(null)}>
              取消
            </Button>
            <Button variant="ghost" loading={busy === 'restore-plan'} onClick={() => void dryRun()}>
              预览
            </Button>
            <Button variant="primary" loading={busy === 'restore'} onClick={() => void restore()}>
              <RotateCcw /> 恢复
            </Button>
          </>
        }
      >
        <div className="form-grid">
          <Field label="目标">
            <select className="select" value={restoreTarget} onChange={(event) => setRestoreTarget(event.target.value as typeof restoreTarget)}>
              <option value="original">原始范围</option>
              <option value="global">全局 OpenCode 技能</option>
              <option value="project">指定项目</option>
            </select>
          </Field>
          {restoreTarget === 'project' || restoreTarget === 'original' ? (
            <Field label="项目">
              <select className="select" value={restoreProjectId} onChange={(event) => setRestoreProjectId(event.target.value)}>
                <option value="">按备份记录/项目名匹配</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <Field label="冲突处理">
            <select className="select" value={restoreConflict} onChange={(event) => setRestoreConflict(event.target.value as typeof restoreConflict)}>
              <option value="skip">跳过已有技能</option>
              <option value="overwrite">覆盖（先自动备份）</option>
              <option value="rename">重命名导入</option>
            </select>
          </Field>
        </div>
        {restorePlan ? (
          <div className="mt-3">
            <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-[var(--muted)]">
              <Badge tone="slate">{restorePlan.dryRun ? '预览' : '已执行'}</Badge>
              <span>{restorePlan.targetPath}</span>
              <span>新增 {restorePlan.added} · 覆盖 {restorePlan.overwritten} · 跳过 {restorePlan.skipped}</span>
            </div>
            <div className="max-h-[260px] overflow-auto rounded-xl border border-[var(--border)]">
              {restorePlan.items.map((item) => (
                <div key={`${item.skillId}:${item.targetPath}`} className="flex items-center justify-between gap-3 border-b border-[var(--border)] px-3 py-2 text-[11px] last:border-b-0">
                  <span className="truncate">
                    {item.name} <span className="mono text-[10px] text-[var(--muted-2)]">{item.skillId}</span>
                  </span>
                  <Badge tone={item.action === 'skip' ? 'slate' : item.action === 'overwrite' ? 'amber' : 'green'}>
                    {item.action}
                  </Badge>
                </div>
              ))}
            </div>
            {restorePlan.errors.length ? (
              <div className="mt-2 text-[11px] text-[var(--red)]">{restorePlan.errors.join('; ')}</div>
            ) : null}
          </div>
        ) : null}
        <div className="mt-3 text-[11px] leading-relaxed text-[var(--muted-2)]">
          恢复只写入 OpenCode 技能目录。覆盖前会创建“恢复前”备份；建议先点“预览”。
        </div>
      </Modal>
    </div>
  )
}

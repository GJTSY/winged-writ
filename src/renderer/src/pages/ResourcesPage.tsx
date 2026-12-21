import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Cpu,
  Database,
  FolderKanban,
  HardDrive,
  Pause,
  Play,
  RefreshCw,
  Search,
  Server
} from 'lucide-react'
import {
  type ProjectDiskUsage,
  type ResourceProcessInfo,
  type ResourceSnapshot,
  type ResourceTotals,
  type ResourceWatchState
} from '../../../shared/resources'
import { useAppStore } from '../store'
import { Badge, Button, Callout, EmptyState, Spinner, Tabs } from '../components/ui'
import { cn } from '../lib/format'

type ResourceTab = 'overview' | 'projects' | 'processes'
type ProcessSort = 'cpu' | 'memory' | 'name'
type ProcessCategoryFilter = 'all' | 'app' | 'project' | 'shared' | 'unattributed'

const CATEGORY_FILTERS: Array<{ id: ProcessCategoryFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'app', label: '羽书自身' },
  { id: 'project', label: '项目' },
  { id: 'shared', label: '共享' },
  { id: 'unattributed', label: '未归属' }
]

function formatResourceBytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  if (value === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = value
  let index = 0
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  const digits = index === 0 ? 0 : size >= 100 ? 0 : size >= 10 ? 1 : 2
  return `${size.toFixed(digits)} ${units[index]}`
}

function formatCpu(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  return `${value.toFixed(1)}%`
}

function formatClock(value?: string): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleTimeString('zh-CN', { hour12: false })
}

function percentOf(used: number | null | undefined, total: number | null | undefined): number {
  if (!used || !total || total <= 0) return 0
  return Math.min(100, Math.max(0, (used / total) * 100))
}

function appKindLabel(kind?: ResourceProcessInfo['appKind']): string {
  if (kind === 'main') return '主进程'
  if (kind === 'renderer') return '渲染进程'
  if (kind === 'gpu') return 'GPU'
  if (kind === 'utility') return '实用进程'
  if (kind === 'collector') return '资源采集器'
  return '其他'
}

function processMemoryTitle(process: ResourceProcessInfo): string {
  const parts: string[] = []
  if (process.workingSetBytes !== null) parts.push(`工作集 ${formatResourceBytes(process.workingSetBytes)}`)
  if (process.privateBytes !== null) parts.push(`私有 ${formatResourceBytes(process.privateBytes)}`)
  return parts.join(' · ') || '内存不可用'
}

function sortProcesses(processes: ResourceProcessInfo[], sortKey: ProcessSort): ResourceProcessInfo[] {
  const value = (item: ResourceProcessInfo): number => {
    if (sortKey === 'cpu') return item.cpuPercent ?? -1
    if (sortKey === 'memory') return item.workingSetBytes ?? -1
    return 0
  }
  return [...processes].sort((a, b) => {
    if (sortKey === 'name') {
      return a.name.localeCompare(b.name, 'zh-CN') || a.pid - b.pid
    }
    const diff = value(b) - value(a)
    if (diff !== 0) return diff
    return a.name.localeCompare(b.name, 'zh-CN') || a.pid - b.pid
  })
}

function AccessBadge({ access }: { access: ResourceProcessInfo['access'] }): ReactNode {
  if (access === 'denied') {
    return (
      <Badge tone="red" title="系统未提供该进程的命令行和指标；不按 0 处理">
        无权限
      </Badge>
    )
  }
  if (access === 'limited') {
    return (
      <Badge tone="amber" title="部分指标或命令行不可读；可用指标正常展示">
        受限
      </Badge>
    )
  }
  return <span className="resource-muted">完整</span>
}

function AttributionBadge({
  process,
  projectNames
}: {
  process: ResourceProcessInfo
  projectNames: Map<string, string>
}): ReactNode {
  if (process.attribution === 'app-electron') {
    return <Badge tone="cyan">羽书 · {appKindLabel(process.appKind)}</Badge>
  }
  if (process.attribution === 'app-collector') {
    return <Badge tone="cyan">羽书 · 资源采集器</Badge>
  }
  if (process.attribution === 'project-path' && process.projectId) {
    return (
      <Badge tone="green" title="根据命令行中的项目路径近似归属">
        项目 · {projectNames.get(process.projectId) ?? '已移除项目'}
      </Badge>
    )
  }
  if (process.attribution === 'shared-opencode') {
    return (
      <Badge tone="violet" title="共享服务不摊入任何项目">
        共享 · OpenCode
      </Badge>
    )
  }
  if (process.attribution === 'ambiguous') {
    return (
      <Badge tone="amber" title="命令行同时命中多个项目路径，不归给任何项目">
        多项目歧义
      </Badge>
    )
  }
  return <Badge tone="slate">未归属</Badge>
}

function ProcessMiniList({
  processes,
  projectNames
}: {
  processes: ResourceProcessInfo[]
  projectNames: Map<string, string>
}): ReactNode {
  if (!processes.length) {
    return <div className="resource-empty-inline">没有可归入该分组的进程。</div>
  }
  return (
    <div className="resource-table-wrap resource-table-mini-wrap">
      <table className="resource-table resource-table-mini">
        <thead>
          <tr>
            <th>进程</th>
            <th>PID</th>
            <th className="text-right">CPU</th>
            <th className="text-right">内存</th>
            <th>访问</th>
          </tr>
        </thead>
        <tbody>
          {sortProcesses(processes, 'cpu').map((process) => (
            <tr key={process.key}>
              <td>
                <div className="resource-process-name">
                  <span className="truncate">{process.name}</span>
                  <AttributionBadge process={process} projectNames={projectNames} />
                </div>
              </td>
              <td className="mono text-[11px] text-[var(--muted)]">{process.pid}</td>
              <td className="text-right tabular-nums">{formatCpu(process.cpuPercent)}</td>
              <td className="text-right tabular-nums" title={processMemoryTitle(process)}>
                {formatResourceBytes(process.workingSetBytes)}
              </td>
              <td>
                <AccessBadge access={process.access} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

interface ProcessDisplayRow {
  process: ResourceProcessInfo
  depth: number
}

function buildProcessRows(
  processes: ResourceProcessInfo[],
  treeMode: boolean,
  sortKey: ProcessSort
): ProcessDisplayRow[] {
  const sorted = sortProcesses(processes, sortKey)
  if (!treeMode) return sorted.map((process) => ({ process, depth: 0 }))

  const byPid = new Map(processes.map((process) => [process.pid, process]))
  const childrenByParent = new Map<number, ResourceProcessInfo[]>()
  const roots: ResourceProcessInfo[] = []
  for (const process of sorted) {
    if (
      process.parentPid !== null &&
      process.parentPid !== process.pid &&
      byPid.has(process.parentPid)
    ) {
      const list = childrenByParent.get(process.parentPid) ?? []
      list.push(process)
      childrenByParent.set(process.parentPid, list)
    } else {
      roots.push(process)
    }
  }
  const rows: ProcessDisplayRow[] = []
  const visited = new Set<number>()
  const visit = (process: ResourceProcessInfo, depth: number): void => {
    if (visited.has(process.pid)) return
    visited.add(process.pid)
    rows.push({ process, depth })
    for (const child of childrenByParent.get(process.pid) ?? []) {
      visit(child, Math.min(depth + 1, 8))
    }
  }
  for (const root of roots) visit(root, 0)
  for (const process of sorted) {
    if (!visited.has(process.pid)) visit(process, 0)
  }
  return rows
}

function SystemProcessTable({
  processes,
  projectNames,
  treeMode,
  sortKey
}: {
  processes: ResourceProcessInfo[]
  projectNames: Map<string, string>
  treeMode: boolean
  sortKey: ProcessSort
}): ReactNode {
  const rows = useMemo(
    () => buildProcessRows(processes, treeMode, sortKey),
    [processes, treeMode, sortKey]
  )
  return (
    <div className="resource-table-wrap">
      <table className="resource-table resource-process-table">
        <thead>
          <tr>
            <th>进程</th>
            <th>归属</th>
            <th>PID / 父 PID</th>
            <th className="text-right">CPU</th>
            <th className="text-right">内存</th>
            <th>访问</th>
          </tr>
        </thead>
        <tbody>
          {rows.length ? (
            rows.map(({ process, depth }) => (
              <tr key={process.key} data-category={process.category}>
                <td>
                  <div
                    className="resource-process-name"
                    style={depth > 0 ? { paddingLeft: Math.min(depth, 8) * 16 } : undefined}
                  >
                    {treeMode && depth > 0 ? (
                      <span className="resource-tree-mark" aria-hidden="true">
                        ↳
                      </span>
                    ) : null}
                    <span className="truncate">{process.name}</span>
                  </div>
                </td>
                <td>
                  <AttributionBadge process={process} projectNames={projectNames} />
                </td>
                <td className="mono text-[11px] text-[var(--muted)]">
                  #{process.pid}
                  {process.parentPid !== null ? (
                    <span className="resource-parent-pid"> ← #{process.parentPid}</span>
                  ) : null}
                </td>
                <td className="text-right tabular-nums">{formatCpu(process.cpuPercent)}</td>
                <td className="text-right tabular-nums" title={processMemoryTitle(process)}>
                  {formatResourceBytes(process.workingSetBytes)}
                </td>
                <td>
                  <AccessBadge access={process.access} />
                </td>
              </tr>
            ))
          ) : (
            <tr>
              <td colSpan={6} className="resource-empty-cell">
                没有匹配当前筛选条件的进程。
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}

function TotalsInline({ totals }: { totals: ResourceTotals }): ReactNode {
  return (
    <div className="resource-totals-inline">
      <span>{totals.processCount} 个进程</span>
      <span>CPU {formatCpu(totals.cpuPercent)}</span>
      <span>内存 {formatResourceBytes(totals.workingSetBytes)}</span>
      {totals.limitedCount > 0 ? <span>受限 {totals.limitedCount}</span> : null}
    </div>
  )
}

function MetricBar({ percent, muted }: { percent: number; muted?: boolean }): ReactNode {
  return (
    <div className="resource-bar" aria-hidden="true">
      <div
        className={cn('resource-bar-fill', muted && 'muted')}
        style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
      />
    </div>
  )
}

function OverviewTab({
  snapshot,
  projectNames,
  sharedExpanded,
  onToggleShared,
  stale
}: {
  snapshot: ResourceSnapshot
  projectNames: Map<string, string>
  sharedExpanded: boolean
  onToggleShared: () => void
  stale?: boolean
}): ReactNode {
  const { system, app, shared, unattributed } = snapshot
  const background = app.background
  const sharedGroup = shared[0]
  const sharedProcesses = useMemo(
    () => snapshot.processes.filter((item) => item.category === 'shared'),
    [snapshot]
  )
  const memoryPercent = percentOf(system.memoryUsedBytes, system.memoryTotalBytes)

  return (
    <div className="resource-stack">
      <div className="resource-card-grid">
        <section className="resource-card" data-testid="resource-system-cpu">
          <div className="resource-card-head">
            <span className="resource-card-label">
              <Cpu /> 系统 CPU
            </span>
            <Badge tone="slate">整机</Badge>
          </div>
          <div className="resource-card-value">{formatCpu(system.cpuPercent)}</div>
          <MetricBar percent={system.cpuPercent ?? 0} muted={system.cpuPercent === null} />
          <div className="resource-card-note">
            100% = 全部逻辑核心。首帧只建立基线，约 0.6 秒后给出 CPU 数值，不会用 0 代替。
          </div>
        </section>

        <section className="resource-card" data-testid="resource-system-memory">
          <div className="resource-card-head">
            <span className="resource-card-label">
              <Database /> 物理内存
            </span>
            <Badge tone="slate">系统</Badge>
          </div>
          <div className="resource-card-value">{formatResourceBytes(system.memoryUsedBytes)}</div>
          <MetricBar percent={memoryPercent} muted={system.memoryUsedBytes === null} />
          <div className="resource-card-note">
            总量 {formatResourceBytes(system.memoryTotalBytes)} · 已用 {system.memoryUsedBytes === null ? '—' : `${memoryPercent.toFixed(0)}%`}
          </div>
          <div className="resource-card-note">
            约每 10 秒更新 · 采样于 {formatClock(system.memorySampledAt)}
          </div>
        </section>

        <section className="resource-card">
          <div className="resource-card-head">
            <span className="resource-card-label">
              <HardDrive /> 磁盘卷
            </span>
            <Badge tone="slate">固定磁盘</Badge>
          </div>
          {system.volumes.length ? (
            <div className="resource-volume-list">
              {system.volumes.map((volume) => {
                const used = Math.max(0, volume.totalBytes - volume.freeBytes)
                const usedPercent = percentOf(used, volume.totalBytes)
                return (
                  <div key={volume.id} className="resource-volume-row">
                    <div className="resource-volume-head">
                      <span className="mono font-semibold">{volume.id}</span>
                      <span className="resource-muted">
                        可用 {formatResourceBytes(volume.freeBytes)} / {formatResourceBytes(volume.totalBytes)}
                      </span>
                    </div>
                    <MetricBar percent={usedPercent} />
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="resource-card-value small">—</div>
          )}
          <div className="resource-card-note">
            约每 10 秒更新 · 采样于 {formatClock(system.volumesSampledAt ?? system.memorySampledAt)}
          </div>
        </section>

        <section className="resource-card">
          <div className="resource-card-head">
            <span className="resource-card-label">
              <Activity /> 羽书自身
            </span>
            <Badge tone="cyan">不含共享服务</Badge>
          </div>
          <div className="resource-card-value">{formatCpu(app.totals.cpuPercent)}</div>
          <div className="resource-card-note">
            {app.totals.processCount} 个进程 · 内存 {formatResourceBytes(app.totals.workingSetBytes)} · 私有{' '}
            {formatResourceBytes(app.totals.privateBytes)}
          </div>
          <div className="resource-card-note">包含 Electron 进程与资源采集器，不摊入任何项目。</div>
        </section>
      </div>

      <div className="panel">
        <div className="panel-header">
          <div>
            <div className="panel-title">羽书后台</div>
            <div className="panel-subtitle">
              文件监听、本地 API、用量扫描与资源采集器状态；全部为本机状态，不上传数据。
            </div>
          </div>
          <div className="flex items-center gap-2">
            {stale ? <Badge tone="amber">旧快照 · 已暂停</Badge> : null}
            <TotalsInline totals={app.totals} />
          </div>
        </div>
        <div className="panel-body resource-stack">
          {stale ? (
            <div className="resource-inline-note">
              系统指标与进程列表为暂停前的旧快照；羽书后台状态在暂停期间仍继续刷新。
            </div>
          ) : null}
          <div className="resource-status-grid">
            <div className="resource-status-item">
              <div className="resource-status-title">文件监听</div>
              <div className="resource-status-value">
                {background.watcher.active
                  ? `运行中 · ${background.watcher.targetCount} 个目标`
                  : background.watcher.suspended
                    ? '已暂停（项目操作中）'
                    : '未启动'}
              </div>
              {background.watcher.lastError ? (
                <div className="resource-status-error">{background.watcher.lastError}</div>
              ) : null}
            </div>
            <div className="resource-status-item">
              <div className="resource-status-title">本地 API</div>
              <div className="resource-status-value">
                {background.api.running
                  ? `运行中 · 127.0.0.1:${background.api.port ?? '—'}`
                  : background.api.enabled
                    ? '已启用但未运行'
                    : '已关闭'}
              </div>
              <div className="resource-status-hint">只监听本机回环地址，需要 Bearer token。</div>
            </div>
            <div className="resource-status-item">
              <div className="resource-status-title">用量扫描</div>
              <div className="resource-status-value">
                {background.usageScan.running
                  ? `扫描中${background.usageScan.progressPercent !== undefined ? ` · ${background.usageScan.progressPercent}%` : ''}`
                  : '空闲'}
              </div>
              <div className="resource-status-hint">
                上次完成 {formatClock(background.usageScan.lastFinishedAt)}
              </div>
              {background.usageScan.lastError ? (
                <div className="resource-status-error">{background.usageScan.lastError}</div>
              ) : null}
            </div>
            <div className="resource-status-item">
              <div className="resource-status-title">资源采集器</div>
              <div className="resource-status-value">
                {stale
                  ? '已暂停（采集器已停止）'
                  : background.sampler.collectorRunning
                    ? '运行中'
                    : '暂不可用'}
                {background.sampler.restartCount > 0
                  ? ` · 重启 ${background.sampler.restartCount} 次`
                  : ''}
              </div>
              <div className="resource-status-hint">
                间隔 {Math.round(background.sampler.intervalMs / 100) / 10} 秒
                {background.sampler.lastSampleDurationMs !== undefined
                  ? ` · 上次耗时 ${background.sampler.lastSampleDurationMs} ms`
                  : ''}
              </div>
              {background.sampler.lastCollectorError ? (
                <div className="resource-status-error">{background.sampler.lastCollectorError}</div>
              ) : null}
            </div>
          </div>

          <div className="resource-table-wrap resource-table-mini-wrap">
            <table className="resource-table resource-table-mini">
              <thead>
                <tr>
                  <th>羽书进程</th>
                  <th>PID</th>
                  <th className="text-right">CPU</th>
                  <th className="text-right">内存</th>
                  <th className="text-right">私有内存</th>
                </tr>
              </thead>
              <tbody>
                {app.processes.map((process) => (
                  <tr key={process.key}>
                    <td>
                      <div className="resource-process-name">
                        <span>{process.label}</span>
                        <Badge tone={process.kind === 'collector' ? 'violet' : 'cyan'}>
                          {process.kind === 'collector' ? '采集器' : 'Electron'}
                        </Badge>
                      </div>
                    </td>
                    <td className="mono text-[11px] text-[var(--muted)]">{process.pid}</td>
                    <td className="text-right tabular-nums">{formatCpu(process.cpuPercent)}</td>
                    <td className="text-right tabular-nums">
                      {formatResourceBytes(process.workingSetBytes)}
                    </td>
                    <td className="text-right tabular-nums">
                      {formatResourceBytes(process.privateBytes)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">
          <div>
            <div className="panel-title">共享与未归属</div>
            <div className="panel-subtitle">
              OpenCode 共享服务与其未明确归属项目的 PTY/MCP 子进程单列；命令行明确命中项目路径的后代会归入项目，不重复计入共享。
            </div>
          </div>
        </div>
        <div className="panel-body resource-shared-grid">
          <div className="resource-shared-box">
            <div className="resource-shared-head">
              <div>
                <div className="resource-shared-title">
                  <Server /> {sharedGroup?.label ?? 'OpenCode 共享服务'}
                </div>
                <div className="resource-card-note">
                  {sharedGroup?.description ?? '跨项目共享服务，不计入任何项目。'}
                </div>
              </div>
              {sharedGroup ? <TotalsInline totals={sharedGroup.totals} /> : null}
            </div>
            {sharedProcesses.length ? (
              <>
                <Button size="sm" variant="ghost" onClick={onToggleShared}>
                  {sharedExpanded ? <ChevronDown /> : <ChevronRight />}
                  {sharedExpanded ? '收起进程' : `展开 ${sharedProcesses.length} 个进程`}
                </Button>
                {sharedExpanded ? (
                  <ProcessMiniList processes={sharedProcesses} projectNames={projectNames} />
                ) : null}
              </>
            ) : (
              <div className="resource-empty-inline">未检测到共享 OpenCode 服务进程。</div>
            )}
          </div>

          <div className="resource-shared-box">
            <div className="resource-shared-head">
              <div>
                <div className="resource-shared-title">
                  <FolderKanban /> 未归属
                </div>
                <div className="resource-card-note">
                  系统进程、无法读取命令行或未匹配到登记项目路径的进程；不猜测归属。
                </div>
              </div>
              <TotalsInline totals={unattributed} />
            </div>
            <div className="resource-card-note">
              其中 {unattributed.limitedCount} 个标记为受限或无权限；相关指标保持“—”，不按 0 显示。
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function DiskUsageControl({
  disk,
  exists,
  canMeasure,
  busy,
  onMeasure,
  onCancel
}: {
  disk: ProjectDiskUsage
  exists: boolean
  canMeasure: boolean
  busy: boolean
  onMeasure: () => void
  onCancel: () => void
}): ReactNode {
  if (disk.state === 'measuring') {
    return (
      <div className="resource-disk-state">
        <div className="resource-disk-line">
          <Spinner /> 正在统计…
          <span className="resource-muted">
            {formatResourceBytes(disk.progressBytes ?? 0)} · {disk.progressFiles ?? 0} 个文件
          </span>
        </div>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          取消
        </Button>
      </div>
    )
  }
  if (disk.state === 'done') {
    return (
      <div className="resource-disk-state">
        <div className="min-w-0">
          <div className="resource-disk-line">
            磁盘占用 <strong>{formatResourceBytes(disk.bytes)}</strong>
            <span className="resource-muted">
              {disk.files ?? 0} 文件 · {disk.directories ?? 0} 目录
              {disk.skipped ? ` · 跳过 ${disk.skipped}` : ''}
            </span>
          </div>
          <div className="resource-disk-hint">
            统计于 {formatClock(disk.measuredAt)} · 耗时 {disk.durationMs ?? 0} ms · 仅保存在内存
          </div>
        </div>
        <Button
          size="sm"
          variant="ghost"
          loading={busy}
          disabled={!exists || !canMeasure}
          title={!exists ? '项目目录不存在' : !canMeasure ? '请先恢复采样' : undefined}
          onClick={onMeasure}
        >
          重新统计
        </Button>
      </div>
    )
  }
  if (disk.state === 'error') {
    return (
      <div className="resource-disk-state">
        <div className="min-w-0">
          <div className="resource-disk-line text-[var(--red)]">统计失败：{disk.error ?? '未知错误'}</div>
          <div className="resource-disk-hint">不影响采样与其他项目。</div>
        </div>
        <Button
          size="sm"
          variant="ghost"
          loading={busy}
          disabled={!exists || !canMeasure}
          onClick={onMeasure}
        >
          重试
        </Button>
      </div>
    )
  }
  if (disk.state === 'cancelled') {
    return (
      <div className="resource-disk-state">
        <span className="resource-muted">磁盘统计已取消</span>
        <Button
          size="sm"
          variant="ghost"
          loading={busy}
          disabled={!exists || !canMeasure}
          onClick={onMeasure}
        >
          重新统计
        </Button>
      </div>
    )
  }
  return (
    <div className="resource-disk-state">
      <span className="resource-muted">磁盘占用未统计（按需触发，不自动扫描）</span>
      <Button
        size="sm"
        variant="ghost"
        loading={busy}
        disabled={!exists || !canMeasure}
        title={!exists ? '项目目录不存在' : !canMeasure ? '请先恢复采样' : undefined}
        onClick={onMeasure}
      >
        统计磁盘占用
      </Button>
    </div>
  )
}

function ProjectsTab({
  snapshot,
  disk,
  diskBusy,
  canMeasure,
  projectNames,
  onMeasure,
  onCancel,
  onOpenProject
}: {
  snapshot: ResourceSnapshot
  disk: Record<string, ProjectDiskUsage>
  diskBusy: Record<string, boolean>
  canMeasure: boolean
  projectNames: Map<string, string>
  onMeasure: (projectId: string) => void
  onCancel: (projectId: string) => void
  onOpenProject: (projectId: string) => void
}): ReactNode {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const processesByProject = useMemo(() => {
    const map = new Map<string, ResourceProcessInfo[]>()
    for (const process of snapshot.processes) {
      if (process.category !== 'project' || !process.projectId) continue
      const list = map.get(process.projectId) ?? []
      list.push(process)
      map.set(process.projectId, list)
    }
    return map
  }, [snapshot])

  return (
    <div className="panel">
      <div className="panel-header">
        <div>
          <div className="panel-title">项目资源</div>
          <div className="panel-subtitle">
            项目归属基于命令行路径近似匹配；共享服务与未归属进程不计入项目合计。磁盘占用按需统计，只保留在内存中。
          </div>
        </div>
        <Badge tone="slate">{snapshot.projects.length} 个项目</Badge>
      </div>
      <div className="panel-body resource-stack">
        {snapshot.projects.length === 0 ? (
          <EmptyState
            icon={<FolderKanban />}
            title="还没有登记项目"
            description="在“项目”页创建或导入项目后，这里会显示按项目归类的进程与磁盘占用。"
          />
        ) : (
          snapshot.projects.map((project) => {
            const projectProcesses = processesByProject.get(project.projectId) ?? []
            const isExpanded = Boolean(expanded[project.projectId])
            const diskState = disk[project.projectId] ?? { state: 'idle' as const }
            return (
              <div
                key={project.projectId}
                className="resource-project"
                data-project-id={project.projectId}
              >
                <div className="resource-project-main">
                  <button
                    type="button"
                    className="resource-project-toggle"
                    aria-label={isExpanded ? '收起进程' : '展开进程'}
                    disabled={projectProcesses.length === 0}
                    onClick={() =>
                      setExpanded((previous) => ({
                        ...previous,
                        [project.projectId]: !previous[project.projectId]
                      }))
                    }
                  >
                    {isExpanded ? <ChevronDown /> : <ChevronRight />}
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="resource-project-title">
                      <span className="resource-project-name">{project.name}</span>
                      {!project.exists ? <Badge tone="amber">路径不可用</Badge> : null}
                    </div>
                    <div className="resource-project-meta">
                      <span>
                        关联进程 {project.totals.processCount}
                        {project.totals.limitedCount > 0
                          ? `（受限 ${project.totals.limitedCount}）`
                          : ''}
                      </span>
                      <span>CPU {formatCpu(project.totals.cpuPercent)}</span>
                      <span>内存 {formatResourceBytes(project.totals.workingSetBytes)}</span>
                    </div>
                  </div>
                </div>

                <div className="resource-project-disk">
                  <DiskUsageControl
                    disk={diskState}
                    exists={project.exists}
                    canMeasure={canMeasure}
                    busy={Boolean(diskBusy[project.projectId])}
                    onMeasure={() => onMeasure(project.projectId)}
                    onCancel={() => onCancel(project.projectId)}
                  />
                </div>

                <div className="resource-project-actions">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!project.exists}
                    onClick={() => onOpenProject(project.projectId)}
                  >
                    查看项目
                  </Button>
                </div>

                {isExpanded ? (
                  <div className="resource-project-processes">
                    <ProcessMiniList
                      processes={projectProcesses}
                      projectNames={projectNames}
                    />
                  </div>
                ) : null}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

function ProcessesTab({
  snapshot,
  projectNames
}: {
  snapshot: ResourceSnapshot
  projectNames: Map<string, string>
}): ReactNode {
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState<ProcessCategoryFilter>('all')
  const [sortKey, setSortKey] = useState<ProcessSort>('cpu')
  const [treeMode, setTreeMode] = useState(false)

  const counts = useMemo(() => {
    const result: Record<ProcessCategoryFilter, number> = {
      all: snapshot.processes.length,
      app: 0,
      project: 0,
      shared: 0,
      unattributed: 0
    }
    for (const process of snapshot.processes) result[process.category] += 1
    return result
  }, [snapshot])

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase()
    return snapshot.processes.filter((process) => {
      if (category !== 'all' && process.category !== category) return false
      if (!query) return true
      return (
        process.name.toLowerCase().includes(query) ||
        String(process.pid).includes(query) ||
        String(process.parentPid ?? '').includes(query)
      )
    })
  }, [snapshot, category, search])

  return (
    <div className="resource-stack">
      <div className="toolbar resource-process-toolbar">
        <div className="search-wrap">
          <Search />
          <input
            className="input"
            placeholder="搜索进程名或 PID"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            aria-label="搜索进程名或 PID"
          />
        </div>
        <div className="chip-row" role="group" aria-label="进程分类筛选">
          {CATEGORY_FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={cn('chip', category === item.id && 'active')}
              onClick={() => setCategory(item.id)}
            >
              {item.label} {counts[item.id]}
            </button>
          ))}
        </div>
        <select
          className="select resource-sort-select"
          value={sortKey}
          onChange={(event) => setSortKey(event.target.value as ProcessSort)}
          aria-label="进程排序方式"
        >
          <option value="cpu">按 CPU 排序</option>
          <option value="memory">按内存排序</option>
          <option value="name">按名称排序</option>
        </select>
        <div className="chip-row" role="group" aria-label="进程列表视图">
          <button
            type="button"
            className={cn('chip', !treeMode && 'active')}
            onClick={() => setTreeMode(false)}
          >
            平铺
          </button>
          <button
            type="button"
            className={cn('chip', treeMode && 'active')}
            onClick={() => setTreeMode(true)}
          >
            进程树
          </button>
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">
          <div>
            <div className="panel-title">系统只读进程列表</div>
            <div className="panel-subtitle">
              仅显示进程名、PID、父 PID、CPU、内存、访问状态和归属；不展示、不记录、不持久化命令行；原始命令行仅在主进程内存中用于归属匹配，不显示用户名与路径。显示 {filtered.length} / {snapshot.processes.length} 个进程。
            </div>
          </div>
          <Badge tone="slate">普通权限</Badge>
        </div>
        <div className="panel-body">
          <SystemProcessTable
            processes={filtered}
            projectNames={projectNames}
            treeMode={treeMode}
            sortKey={sortKey}
          />
          <div className="resource-footnote">
            “受限/无权限”表示当前普通权限下系统未提供部分指标或命令行；CPU 与内存缺省时显示“—”，不按 0 处理。首帧 CPU 为基线，约 0.6 秒后出现。
          </div>
        </div>
      </div>
    </div>
  )
}

function describeStatus(watchState: ResourceWatchState | null): {
  label: string
  tone: 'cyan' | 'green' | 'amber' | 'red' | 'slate'
} {
  if (!watchState) return { label: '连接中', tone: 'slate' }
  if (watchState.status === 'starting') return { label: '正在采样', tone: 'cyan' }
  if (watchState.status === 'running') {
    return watchState.snapshot?.degraded
      ? { label: '系统采集降级', tone: 'amber' }
      : { label: '采集中', tone: 'green' }
  }
  if (watchState.status === 'paused') {
    const manual = watchState.reason === 'manual'
    const suffix = watchState.snapshot ? ' · 旧快照' : ''
    return {
      label: manual ? `已暂停${suffix}` : `窗口不可见，已暂停${suffix}`,
      tone: 'amber'
    }
  }
  if (watchState.status === 'error') return { label: '采样异常', tone: 'red' }
  return { label: '未采样', tone: 'slate' }
}

export function ResourcesPage(): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const openProject = useAppStore((state) => state.openProject)
  const [watchState, setWatchState] = useState<ResourceWatchState | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [manualPaused, setManualPaused] = useState(false)
  const [tab, setTab] = useState<ResourceTab>('overview')
  const [sharedExpanded, setSharedExpanded] = useState(false)
  const [diskBusy, setDiskBusy] = useState<Record<string, boolean>>({})
  const [reloadToken, setReloadToken] = useState(0)

  useEffect(() => {
    let disposed = false
    let receivedEvent = false
    const off = window.writ.events.onResourceState((next) => {
      if (disposed) return
      receivedEvent = true
      setWatchState(next)
    })
    window.writ.resources
      .watch()
      .then((initial) => {
        if (disposed) return
        setLoadError(null)
        setWatchState((previous) => (receivedEvent && previous ? previous : initial))
      })
      .catch((error) => {
        if (disposed) return
        setLoadError(error instanceof Error ? error.message : String(error))
      })
    return () => {
      disposed = true
      off()
      void window.writ.resources.unwatch().catch(() => undefined)
    }
  }, [reloadToken])

  const snapshot = watchState?.snapshot ?? null
  const statusInfo = describeStatus(watchState)
  const projectNames = useMemo(
    () => new Map((snapshot?.projects ?? []).map((item) => [item.projectId, item.name])),
    [snapshot]
  )

  const togglePause = async (): Promise<void> => {
    const next = !manualPaused
    setManualPaused(next)
    try {
      const result = await window.writ.resources.setPaused(next)
      setWatchState(result)
    } catch (error) {
      setManualPaused(!next)
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const refreshNow = async (): Promise<void> => {
    try {
      await window.writ.resources.refresh()
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const measureDisk = async (projectId: string): Promise<void> => {
    setDiskBusy((previous) => ({ ...previous, [projectId]: true }))
    try {
      const result = await window.writ.resources.measureDisk(projectId)
      setWatchState((previous) =>
        previous
          ? { ...previous, disk: { ...previous.disk, [projectId]: result } }
          : previous
      )
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setDiskBusy((previous) => ({ ...previous, [projectId]: false }))
    }
  }

  const cancelDisk = (projectId: string): void => {
    void window.writ.resources.cancelDisk(projectId).catch((error) => {
      notify(error instanceof Error ? error.message : String(error), 'error')
    })
  }

  const tabs = useMemo(
    () => [
      { id: 'overview', label: '概览', icon: <Activity /> },
      {
        id: 'projects',
        label: '项目资源',
        icon: <FolderKanban />,
        badge: snapshot ? <span className="resource-tab-count">{snapshot.projects.length}</span> : undefined
      },
      {
        id: 'processes',
        label: '系统进程',
        icon: <Server />,
        badge: snapshot ? <span className="resource-tab-count">{snapshot.processes.length}</span> : undefined
      }
    ],
    [snapshot]
  )

  const canMeasure = watchState?.status === 'running'

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <div className="page-eyebrow">Resources</div>
          <h1 className="page-title">资源</h1>
          <p className="page-subtitle">
            只读查看羽书自身、项目关联进程与整机占用。项目归属基于命令行路径近似匹配；共享服务单列，不摊入项目。普通权限运行，不显示命令行与用户名。
          </p>
        </div>
        <div className="header-actions">
          <Badge tone={statusInfo.tone}>{statusInfo.label}</Badge>
          <Button
            variant="ghost"
            disabled={!watchState}
            onClick={() => void togglePause()}
            title={manualPaused ? '继续采样' : '暂停采样'}
          >
            {manualPaused ? <Play /> : <Pause />}
            {manualPaused ? '继续采样' : '暂停采样'}
          </Button>
          <Button
            variant="ghost"
            disabled={!watchState || watchState.status === 'paused'}
            onClick={() => void refreshNow()}
            title="立即刷新一次"
          >
            <RefreshCw /> 立即刷新
          </Button>
        </div>
      </div>

      <div className="resource-monitor-bar">
        <div className="resource-monitor-left">
          <span
            className="resource-pulse"
            data-active={watchState?.status === 'running' && !snapshot?.degraded}
          />
          <span>只在资源页打开且窗口可见时采样；离开、最小化或暂停时停止采集。结果只保存在内存中。</span>
        </div>
        <div className="resource-monitor-meta">
          <span>上次采样 {formatClock(snapshot?.collectedAt)}</span>
          <span>耗时 {snapshot ? `${snapshot.durationMs} ms` : '—'}</span>
          <span>间隔 {Math.round((watchState?.intervalMs ?? 2000) / 100) / 10} 秒</span>
          {watchState?.status === 'paused' && snapshot ? (
            <span className="text-[var(--amber)]">数据已暂停（旧快照）</span>
          ) : null}
        </div>
      </div>

      {loadError ? (
        <Callout tone="error">
          {loadError}
          <div className="mt-2">
            <Button size="sm" variant="ghost" onClick={() => setReloadToken((value) => value + 1)}>
              重试
            </Button>
          </div>
        </Callout>
      ) : null}
      {watchState?.error ? <Callout tone="warning">{watchState.error}</Callout> : null}
      {snapshot?.warnings.map((warning, index) => (
        <Callout
          key={`${warning.code}-${index}`}
          tone={
            warning.code === 'collector-unavailable' || warning.code === 'collector-timeout'
              ? 'error'
              : 'info'
          }
        >
          {warning.message}
        </Callout>
      ))}
      {watchState?.status === 'paused' ? (
        <Callout tone="info">
          {watchState.reason === 'manual'
            ? snapshot
              ? `采样已手动暂停，以下为暂停前的旧快照（上次采样 ${formatClock(snapshot.collectedAt)}），不是实时数据。点击“继续采样”恢复。`
              : '采样已手动暂停。点击“继续采样”恢复。'
            : snapshot
              ? `窗口当前不可见或已最小化，采样已暂停，以下为旧快照（上次采样 ${formatClock(snapshot.collectedAt)}）。恢复窗口后会自动继续。`
              : '窗口当前不可见或已最小化，采样已暂停；恢复窗口后会自动继续。'}
        </Callout>
      ) : null}
      {watchState?.status === 'starting' && snapshot ? (
        <div className="resource-inline-note">正在重新采样，短暂显示上次结果…</div>
      ) : null}

      {!snapshot ? (
        loadError ? null : (
          <div className="panel">
            <div className="panel-body">
              {watchState?.status === 'paused' ? (
                <EmptyState
                  icon={<Pause />}
                  title="采样已暂停"
                  description={
                    watchState.reason === 'manual'
                      ? '点击右上角“继续采样”恢复。'
                      : '恢复窗口后会继续采样。'
                  }
                />
              ) : (
                <div className="resource-loading">
                  <Spinner />
                  <div>
                    <div className="font-semibold">正在采集首帧数据…</div>
                    <div className="resource-card-note">
                      CPU 需要前后两次采样计算差值，约 0.6 秒后出现，不会用 0 代替；首帧会先显示内存、进程和归属信息。
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        )
      ) : (
        <>
          <div className="mb-4">
            <Tabs
              tabs={tabs}
              active={tab}
              onChange={(id) => setTab(id as ResourceTab)}
            />
          </div>
          {tab === 'overview' ? (
            <OverviewTab
              snapshot={snapshot}
              projectNames={projectNames}
              sharedExpanded={sharedExpanded}
              onToggleShared={() => setSharedExpanded((value) => !value)}
              stale={watchState?.status === 'paused'}
            />
          ) : null}
          {tab === 'projects' ? (
            <ProjectsTab
              snapshot={snapshot}
              disk={watchState?.disk ?? {}}
              diskBusy={diskBusy}
              canMeasure={Boolean(canMeasure)}
              projectNames={projectNames}
              onMeasure={(projectId) => void measureDisk(projectId)}
              onCancel={cancelDisk}
              onOpenProject={openProject}
            />
          ) : null}
          {tab === 'processes' ? (
            <ProcessesTab snapshot={snapshot} projectNames={projectNames} />
          ) : null}
        </>
      )}
    </div>
  )
}

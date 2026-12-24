import type { ReactNode } from 'react'
import { Hammer, RefreshCw } from 'lucide-react'
import type { SkillMaintenanceAction, SkillMaintenanceSummary } from '../../../shared/types'
import { relativeTime } from '../lib/format'
import { Badge, Button, Spinner } from './ui'

export const MAINTENANCE_ACTION_LABELS: Record<SkillMaintenanceAction, string> = {
  edit: '对话内编辑',
  write: '对话内写入',
  create: '创制',
  update: '更新技能',
  write_file: '改写文件',
  create_file: '新增文件',
  delete_file: '删除文件',
  restore: '备份恢复'
}

function formatWhen(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function SkillMaintenancePanel({
  summary,
  loading,
  onRefresh
}: {
  summary?: SkillMaintenanceSummary
  loading?: boolean
  onRefresh?: () => void
}): ReactNode {
  const total = summary?.episodes ?? 0
  const opencode = summary?.opencodeEpisodes ?? 0
  const writ = summary?.writEpisodes ?? 0
  return (
    <div className="panel">
      <div className="panel-header">
        <div>
          <div className="panel-title flex items-center gap-1.5">
            <Hammer size={14} /> 打磨足迹
          </div>
          <div className="panel-subtitle">
            技能文件被修改性更新的次数（按 15 分钟内的连续修改归并为一次），不代表质量提升
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone="slate">
            共 {total} 次 · 对话内 {opencode} · 羽书更新 {writ}
          </Badge>
          {onRefresh ? (
            <Button size="sm" variant="ghost" onClick={onRefresh} loading={loading}>
              <RefreshCw /> 刷新
            </Button>
          ) : null}
        </div>
      </div>
      <div className="panel-body flex flex-col gap-3">
        {loading && !summary ? (
          <div className="flex items-center gap-2 text-[12px] text-[var(--muted)]">
            <Spinner /> 正在读取打磨记录…
          </div>
        ) : null}
        {summary?.createdAt ? (
          <div className="text-[11px] text-[var(--muted)]">
            创制于 {formatWhen(summary.createdAt)}
          </div>
        ) : null}
        {summary?.records.length ? (
          <div className="maintenance-list">
            {summary.records.map((record, index) => (
              <div key={`${record.source}-${record.at}-${index}`} className="maintenance-row">
                <Badge tone={record.source === 'writ' ? 'cyan' : 'violet'}>
                  {record.source === 'writ' ? '羽书更新' : '对话内修改'}
                </Badge>
                <div className="min-w-0 flex-1">
                  <div className="text-[12px] font-[600]">
                    {MAINTENANCE_ACTION_LABELS[record.action] ?? record.action}
                  </div>
                  <div className="mt-0.5 truncate text-[10px] text-[var(--muted-2)]" title={record.files.join('、')}>
                    {record.files.length ? record.files.join('、') : '未记录涉及文件'}
                  </div>
                </div>
                <div className="shrink-0 text-right text-[10px] text-[var(--muted-2)]" title={formatWhen(record.at)}>
                  {relativeTime(record.at)}
                </div>
              </div>
            ))}
          </div>
        ) : !loading ? (
          <div className="text-[12px] text-[var(--muted)]">
            还没有记录到技能文件改动。通过羽书更新技能，或在对话中编辑技能目录里的文件后，这里会显示打磨足迹。
          </div>
        ) : null}
      </div>
    </div>
  )
}

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { BarChart3, Database, FolderOpen, RefreshCw } from 'lucide-react'
import type { SkillUsageStats, UsageOverview } from '../../../shared/types'
import { useAppStore } from '../store'
import { Badge, Button, Callout, EmptyState, Spinner, Stat } from '../components/ui'
import { relativeTime, scopeLabel, scopeTone, shortPath } from '../lib/format'

const RANGES = [
  { value: 0, label: '全部' },
  { value: 7, label: '7 天' },
  { value: 30, label: '30 天' },
  { value: 90, label: '90 天' }
]

type SortKey = 'calls' | 'files' | 'last'

function sortSkills(skills: SkillUsageStats[], key: SortKey): SkillUsageStats[] {
  return [...skills].sort((a, b) => {
    if (a.matched !== b.matched) return a.matched ? -1 : 1
    if (key === 'files') return b.fileTouches - a.fileTouches || b.calls - a.calls
    if (key === 'last') return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || b.calls - a.calls
    return b.calls - a.calls || b.fileTouches - a.fileTouches
  })
}

export function UsagePage(): ReactNode {
  const projects = useAppStore((state) => state.projects)
  const allSkills = useAppStore((state) => state.skills)
  const openSkill = useAppStore((state) => state.openSkill)
  const applyUsage = useAppStore((state) => state.applyUsage)
  const notify = useAppStore((state) => state.notify)
  const [days, setDays] = useState(0)
  const [projectId, setProjectId] = useState('')
  const [sort, setSort] = useState<SortKey>('calls')
  const [data, setData] = useState<UsageOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = async (force = false) => {
    setLoading(true)
    setError(null)
    try {
      const overview = await window.skilldeck.usage.overview({
        days,
        projectId: projectId || undefined,
        force
      })
      setData(overview)
      if (days === 0 && !projectId) applyUsage(overview)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days, projectId])

  const skills = useMemo(() => sortSkills(data?.skills ?? [], sort), [data, sort])
  const skillKeyById = useMemo(
    () => new Map(allSkills.filter((skill) => !skill.shadowed).map((skill) => [skill.id, skill.key])),
    [allSkills]
  )
  const maxCalls = useMemo(() => Math.max(1, ...skills.map((skill) => skill.calls)), [skills])
  const totals = data?.totals

  const openDataDir = async () => {
    try {
      await window.skilldeck.usage.openDataDir()
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught), 'error')
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <div className="page-eyebrow">Usage</div>
          <h1 className="page-title">用量统计</h1>
          <p className="page-subtitle">
            读取本机 OpenCode 会话数据库，统计技能调用和技能目录内的文件访问。只读，不修改技能文件，不上传数据。
          </p>
        </div>
        <div className="header-actions">
          <Button variant="ghost" onClick={() => void openDataDir()}>
            <FolderOpen /> 打开数据目录
          </Button>
          <Button variant="ghost" loading={loading} onClick={() => void load(true)}>
            <RefreshCw /> 刷新
          </Button>
        </div>
      </div>

      <div className="toolbar">
        <div className="chip-row">
          {RANGES.map((range) => (
            <button
              key={range.value}
              type="button"
              className={`chip ${days === range.value ? 'active' : ''}`}
              onClick={() => setDays(range.value)}
            >
              {range.label}
            </button>
          ))}
        </div>
        <select className="select max-w-[240px]" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
          <option value="">全部项目</option>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
        <span className="spacer" />
        <div className="chip-row">
          <button type="button" className={`chip ${sort === 'calls' ? 'active' : ''}`} onClick={() => setSort('calls')}>
            按调用
          </button>
          <button type="button" className={`chip ${sort === 'files' ? 'active' : ''}`} onClick={() => setSort('files')}>
            按文件
          </button>
          <button type="button" className={`chip ${sort === 'last' ? 'active' : ''}`} onClick={() => setSort('last')}>
            按最近
          </button>
        </div>
      </div>

      {data ? (
        <div className="mb-4">
          {data.available ? (
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--muted)]">
              <Badge tone="green">只读</Badge>
              <Database size={12} />
              <span className="mono break-all">{shortPath(data.dbPath ?? '')}</span>
              <span className="text-[var(--muted-2)]">
                扫描于 {relativeTime(data.scannedAt)}
              </span>
            </div>
          ) : (
            <Callout tone={data.reason === 'disabled' ? 'info' : 'warning'}>
              <div className="flex flex-wrap items-center gap-3">
                <span>{data.message ?? '用量统计不可用'}</span>
                {data.reason !== 'disabled' ? (
                  <Button size="sm" variant="ghost" onClick={() => void openDataDir()}>
                    <FolderOpen /> 打开目录
                  </Button>
                ) : null}
              </div>
            </Callout>
          )}
        </div>
      ) : null}

      {error ? (
        <Callout tone="warning">
          {error}
          <div className="mt-2">
            <Button size="sm" variant="ghost" onClick={() => void load(true)}>
              重试
            </Button>
          </div>
        </Callout>
      ) : null}

      {loading && !data ? (
        <div className="panel p-6">
          <div className="flex items-center gap-2 text-[12px] text-[var(--muted)]">
            <Spinner /> 正在读取 OpenCode 用量…
          </div>
        </div>
      ) : null}

      {totals ? (
        <div className="stat-grid mb-4">
          <Stat label="技能调用" value={totals.calls} />
          <Stat label="模型加载" value={totals.modelCalls} />
          <Stat label="用户 @ 提及" value={totals.userMentions} />
          <Stat label="文件触达" value={totals.fileTouches} />
          <Stat label="使用过的技能" value={totals.skillsUsed} />
          <Stat label="最近调用" value={relativeTime(totals.lastUsedAt)} small />
        </div>
      ) : null}

      {data?.available ? (
        <div className="panel">
          <div className="panel-header">
            <div>
              <div className="panel-title">技能明细</div>
              <div className="panel-subtitle">点击一行打开技能详情的“用量”页签</div>
            </div>
            <Badge tone="slate">{skills.length} 个技能</Badge>
          </div>
          <div className="panel-body">
            {skills.length ? (
              <div className="usage-table">
                <div className="usage-row usage-head">
                  <span>技能</span>
                  <span>范围</span>
                  <span className="text-right">调用</span>
                  <span className="text-right">模型 / 用户</span>
                  <span className="text-right">文件</span>
                  <span className="text-right">最近调用</span>
                </div>
                {skills.map((skill) => {
                  const skillKey = skill.skillKey ?? skillKeyById.get(skill.skillId)
                  return (
                    <div
                      key={skill.skillId}
                      className={`usage-row ${skillKey ? 'clickable' : ''}`}
                      role={skillKey ? 'button' : undefined}
                      tabIndex={skillKey ? 0 : undefined}
                      onClick={() => skillKey && openSkill(skillKey, 'usage')}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && skillKey) openSkill(skillKey, 'usage')
                      }}
                      title={skillKey ? '打开技能用量详情' : '当前技能列表里没有这个 ID'}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-[600]">{skill.name}</span>
                          {!skill.matched && !skill.scope ? <Badge tone="amber">未匹配</Badge> : null}
                        </div>
                        <div className="mono mt-0.5 truncate text-[10px] text-[var(--muted-2)]">
                          {skill.skillId}
                        </div>
                        {skill.calls > 0 ? (
                          <div className="usage-bar mt-1.5">
                            <span style={{ width: `${Math.max(4, (skill.calls / maxCalls) * 100)}%` }} />
                          </div>
                        ) : null}
                      </div>
                      <div>
                        {skill.scope ? (
                          <Badge tone={scopeTone(skill.scope)}>{scopeLabel(skill.scope)}</Badge>
                        ) : (
                          <Badge tone="slate">未知</Badge>
                        )}
                      </div>
                      <div className="text-right font-[650]">{skill.calls}</div>
                      <div className="text-right text-[11px] text-[var(--muted)]">
                        {skill.modelCalls} / {skill.userMentions}
                      </div>
                      <div className="text-right font-[600]">{skill.fileTouches}</div>
                      <div className="text-right text-[11px] text-[var(--muted)]">
                        {relativeTime(skill.lastUsedAt)}
                      </div>
                    </div>
                  )
                })}
              </div>
            ) : (
              <EmptyState
                title="还没有用量记录"
                description="用 OpenCode 加载技能，或使用 @技能 提及后，再刷新这里。"
                icon={<BarChart3 />}
              />
            )}
          </div>
        </div>
      ) : null}

      {data?.warnings.length ? (
        <div className="mt-4">
          <Callout tone="info">
            {data.warnings.map((warning) => (
              <div key={warning}>{warning}</div>
            ))}
          </Callout>
        </div>
      ) : null}

      <div className="mt-4 text-[11px] leading-relaxed text-[var(--muted-2)]">
        调用 = 模型通过 skill 工具成功加载 + 用户 @ 技能；仅出现在可用技能列表不算调用。
        文件触达 = 技能目录内被 read/edit/write/grep/glob 或 shell 命令明确引用的文件；shell 为近似匹配。
      </div>
    </div>
  )
}

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Network, RotateCcw, Search, Star, X } from 'lucide-react'
import {
  SKILL_SCENARIOS,
  SKILL_TIER_CHARS,
  SKILL_TIER_LABELS,
  parseSkillTier,
  type SkillScenario,
  type SkillTierChar
} from '../../../shared/skill-classification'
import { SKILL_DOMAIN_VOCABULARY } from '../../../shared/skill-domains'
import {
  deriveSkillActivityState,
  deriveSkillForm,
  isSkillEnabledLocally,
  SKILL_ACTIVITY_STATE_LABELS,
  SKILL_FORM_LABELS
} from '../../../shared/skill-insights'
import { deriveSkillUsageLevel, SKILL_USAGE_REALMS } from '../../../shared/skill-level'
import { buildSkillGraph, type SkillGraphEdgeKind } from '../../../shared/skill-graph'
import type { SkillActivityState, SkillForm, SkillScope, SkillSummary } from '../../../shared/types'
import { useAppStore } from '../store'
import { relativeTime, scopeLabel, scopeTone } from '../lib/format'
import { Badge, Button, EmptyState } from '../components/ui'
import { SkillTierSeal, skillTierTooltip } from '../components/SkillTierSeal'
import { SkillRadiusRuler } from '../components/SkillRadiusRuler'
import { SkillRealmProgress } from '../components/SkillRealmProgress'
import { SkillGraphView, SKILL_GRAPH_EDGE_LABELS } from '../components/SkillGraphView'
import '../pavilions.css'

type PavilionKey = 'all' | 'unclassified' | SkillTierChar
type PreferenceFilter = '' | 'good' | 'mid' | 'bad' | 'unrated'
type SortKey = 'episodes' | 'last' | 'maintained' | 'reputation' | 'name'

const PAVILION_ALIASES: Record<SkillTierChar, string> = {
  道: '镇派内功',
  法: '通用心法',
  术: '百家绝学',
  器: '神兵谱',
  专: '本门秘录'
}

const ALL_GRAPH_KINDS: SkillGraphEdgeKind[] = ['domain', 'scenario', 'seal', 'project']

interface Filters {
  query: string
  pavilion: PavilionKey
  inner: '' | SkillTierChar
  domain: string
  scenario: '' | SkillScenario
  form: '' | SkillForm
  scope: '' | SkillScope
  state: '' | SkillActivityState
  realm: string
  preference: PreferenceFilter
  sort: SortKey
}

const DEFAULT_FILTERS: Filters = {
  query: '',
  pavilion: 'all',
  inner: '',
  domain: '',
  scenario: '',
  form: '',
  scope: '',
  state: '',
  realm: '',
  preference: '',
  sort: 'episodes'
}

interface SkillRow {
  skill: SkillSummary
  tier?: string
  primary?: SkillTierChar
  inner?: SkillTierChar
  episodes: number
  level: ReturnType<typeof deriveSkillUsageLevel>
  state: SkillActivityState
  form: SkillForm
  domains: string[]
  scenarios: SkillScenario[]
  rating?: number
  lastUsedAt?: number
  lastMaintainedAt?: number
}

function matchesPreference(rating: number | undefined, filter: PreferenceFilter): boolean {
  if (!filter) return true
  if (filter === 'unrated') return rating === undefined
  if (rating === undefined) return false
  if (filter === 'good') return rating >= 4
  if (filter === 'mid') return rating === 3
  return rating <= 2
}

export function PavilionsPage(): ReactNode {
  const skills = useAppStore((state) => state.skills)
  const config = useAppStore((state) => state.config)
  const injection = useAppStore((state) => state.injection)
  const usageBySkillId = useAppStore((state) => state.usageBySkillId)
  const usageLastUsedBySkillId = useAppStore((state) => state.usageLastUsedBySkillId)
  const usageLastMaintainedBySkillId = useAppStore((state) => state.usageLastMaintainedBySkillId)
  const openSkill = useAppStore((state) => state.openSkill)
  const refreshUsage = useAppStore((state) => state.refreshUsage)
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS)
  const [mode, setMode] = useState<'pavilions' | 'graph'>('pavilions')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [graphFocusKey, setGraphFocusKey] = useState<string | null>(null)
  const [graphKinds, setGraphKinds] = useState<SkillGraphEdgeKind[]>(ALL_GRAPH_KINDS)

  useEffect(() => {
    void refreshUsage(false)
  }, [refreshUsage])

  const defaultSkillIds = useMemo(
    () => config?.injection.defaultSkillIds ?? injection?.defaultSkillIds ?? [],
    [config?.injection.defaultSkillIds, injection?.defaultSkillIds]
  )

  const rows = useMemo<SkillRow[]>(() => {
    return skills
      .filter((skill) => !skill.shadowed)
      .map((skill) => {
        const parsed = skill.classification ? parseSkillTier(skill.classification.tier) : null
        const episodes = usageBySkillId[skill.id] ?? 0
        const enabled = isSkillEnabledLocally(skill, defaultSkillIds)
        const lastUsedAt = usageLastUsedBySkillId[skill.id]
        return {
          skill,
          tier: skill.classification?.tier,
          primary: parsed?.primary,
          inner: parsed?.inner,
          episodes,
          level: deriveSkillUsageLevel(episodes),
          state: deriveSkillActivityState({ lastUsedAt, enabled }),
          form: skill.form ?? deriveSkillForm(skill),
          domains: skill.classification?.domains ?? [],
          scenarios: skill.classification?.scenarios ?? [],
          rating: skill.preference?.rating,
          lastUsedAt,
          lastMaintainedAt: usageLastMaintainedBySkillId[skill.id]
        }
      })
  }, [
    skills,
    usageBySkillId,
    usageLastUsedBySkillId,
    usageLastMaintainedBySkillId,
    defaultSkillIds
  ])

  const availableDomains = useMemo(() => {
    const set = new Set<string>(SKILL_DOMAIN_VOCABULARY)
    for (const row of rows) for (const domain of row.domains) set.add(domain)
    return [...set]
  }, [rows])

  const matchesFilters = (row: SkillRow, ignorePavilion = false): boolean => {
    const f = filters
    const needle = f.query.trim().toLowerCase()
    if (needle) {
      const haystack = [
        row.skill.name,
        row.skill.id,
        row.skill.description,
        row.tier ?? '',
        ...row.domains,
        ...row.scenarios
      ]
        .join('\n')
        .toLowerCase()
      if (!haystack.includes(needle)) return false
    }
    if (!ignorePavilion) {
      if (f.pavilion === 'unclassified' && row.primary) return false
      if (f.pavilion !== 'all' && f.pavilion !== 'unclassified' && row.primary !== f.pavilion) return false
    }
    if (f.inner && row.inner !== f.inner) return false
    if (f.domain && !row.domains.some((item) => item.toLowerCase() === f.domain.toLowerCase())) return false
    if (f.scenario && !row.scenarios.includes(f.scenario)) return false
    if (f.form && row.form !== f.form) return false
    if (f.scope && row.skill.scope !== f.scope) return false
    if (f.state && row.state !== f.state) return false
    if (f.realm && row.level.realmKey !== f.realm) return false
    if (!matchesPreference(row.rating, f.preference)) return false
    return true
  }

  const baseRows = useMemo(
    () => rows.filter((row) => matchesFilters(row, true)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, filters]
  )

  const pavilionCounts = useMemo(() => {
    const counts: Record<PavilionKey, number> = {
      all: baseRows.length,
      unclassified: baseRows.filter((row) => !row.primary).length,
      ...Object.fromEntries(SKILL_TIER_CHARS.map((char) => [char, 0]))
    } as Record<PavilionKey, number>
    for (const row of baseRows) if (row.primary) counts[row.primary] += 1
    return counts
  }, [baseRows])

  const filteredRows = useMemo(() => {
    const list = baseRows.filter((row) => matchesFilters(row, false))
    const sorted = [...list]
    sorted.sort((a, b) => {
      switch (filters.sort) {
        case 'name':
          return a.skill.name.localeCompare(b.skill.name, 'zh-CN')
        case 'last':
          return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || b.episodes - a.episodes
        case 'maintained':
          return (b.lastMaintainedAt ?? 0) - (a.lastMaintainedAt ?? 0) || b.episodes - a.episodes
        case 'reputation':
          return (b.rating ?? 0) - (a.rating ?? 0) || b.episodes - a.episodes
        case 'episodes':
        default:
          return b.episodes - a.episodes || a.skill.name.localeCompare(b.skill.name, 'zh-CN')
      }
    })
    return sorted
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseRows, filters])

  const selectedRow = useMemo(
    () => filteredRows.find((row) => row.skill.key === selectedKey) ?? null,
    [filteredRows, selectedKey]
  )

  const graph = useMemo(() => {
    const full = buildSkillGraph(
      filteredRows.map((row) => ({
        key: row.skill.key,
        id: row.skill.id,
        name: row.skill.name,
        classification: row.skill.classification,
        activeInProjectIds: row.skill.activeInProjectIds,
        useEpisodes: row.episodes
      }))
    )
    return {
      nodes: full.nodes,
      edges: full.edges.filter((edge) => edge.kinds.some((kind) => graphKinds.includes(kind)))
    }
  }, [filteredRows, graphKinds])

  const updateFilters = (patch: Partial<Filters>): void => {
    setFilters((current) => ({ ...current, ...patch }))
  }

  const clearFilters = (): void => {
    setFilters(DEFAULT_FILTERS)
    setSelectedKey(null)
  }

  const hasActiveFilters =
    filters.query.trim() !== '' ||
    filters.pavilion !== 'all' ||
    Boolean(
      filters.inner ||
        filters.domain ||
        filters.scenario ||
        filters.form ||
        filters.scope ||
        filters.state ||
        filters.realm ||
        filters.preference
    )

  const tabs: Array<{ key: PavilionKey; label: string; hint?: string }> = [
    { key: 'all', label: '全部' },
    ...SKILL_TIER_CHARS.map((char) => ({
      key: char as PavilionKey,
      label: `${char}阁`,
      hint: PAVILION_ALIASES[char]
    })),
    { key: 'unclassified', label: '未入阁' }
  ]

  return (
    <div className="page pavilions-page">
      <div className="page-header">
        <div>
          <div className="page-eyebrow">Pavilions</div>
          <h1 className="page-title">五阁</h1>
          <p className="page-subtitle">
            按分级主范围浏览技能：道阁 / 法阁 / 术阁 / 器阁 / 专阁。分级只表示适用半径，不代表高低；等级按累计使用回合另算。
          </p>
        </div>
        <div className="header-actions">
          <div className="segmented">
            <button
              type="button"
              className={mode === 'pavilions' ? 'active' : ''}
              onClick={() => setMode('pavilions')}
            >
              阁览
            </button>
            <button
              type="button"
              className={mode === 'graph' ? 'active' : ''}
              onClick={() => setMode('graph')}
            >
              <Network size={14} /> 图谱
            </button>
          </div>
        </div>
      </div>

      <div className="pavilion-tabs" role="tablist" aria-label="五阁">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={filters.pavilion === tab.key}
            className={`pavilion-tab ${filters.pavilion === tab.key ? 'active' : ''}`}
            data-pavilion={tab.key}
            onClick={() => {
              updateFilters({ pavilion: tab.key })
              setSelectedKey(null)
            }}
            title={tab.hint ? `${tab.label} · ${tab.hint}` : tab.label}
          >
            <span className="pavilion-tab-label">{tab.label}</span>
            {tab.hint ? <span className="pavilion-tab-alias">{tab.hint}</span> : null}
            <span className="pavilion-tab-count">{pavilionCounts[tab.key] ?? 0}</span>
          </button>
        ))}
      </div>

      <div className="panel pavilion-filter-panel">
        <div className="panel-body">
          <div className="pavilion-search-row">
            <div className="search-wrap">
              <Search size={14} />
              <input
                value={filters.query}
                placeholder="搜索技能名、ID、描述、分级、方向或场景…"
                aria-label="搜索五阁技能"
                onChange={(event) => updateFilters({ query: event.target.value })}
              />
              {filters.query ? (
                <button type="button" className="search-clear" aria-label="清空搜索" onClick={() => updateFilters({ query: '' })}>
                  <X size={12} />
                </button>
              ) : null}
            </div>
            <Badge tone="slate">
              {filteredRows.length} / {rows.length}
            </Badge>
            <span className="spacer" />
            <label className="pavilion-sort">
              <span>排序</span>
              <select
                className="select"
                value={filters.sort}
                aria-label="五阁排序"
                onChange={(event) => updateFilters({ sort: event.target.value as SortKey })}
              >
                <option value="episodes">按使用回合</option>
                <option value="last">按最近使用</option>
                <option value="maintained">按最近打磨</option>
                <option value="reputation">按人工口碑</option>
                <option value="name">按名称</option>
              </select>
            </label>
            {hasActiveFilters ? (
              <Button size="sm" variant="ghost" onClick={clearFilters}>
                <RotateCcw /> 清除筛选
              </Button>
            ) : null}
          </div>

          <div className="pavilion-filter-grid">
            <label>
              <span>次字（内核）</span>
              <select
                className="select"
                value={filters.inner}
                onChange={(event) => updateFilters({ inner: event.target.value as '' | SkillTierChar })}
              >
                <option value="">不限</option>
                {SKILL_TIER_CHARS.map((char) => (
                  <option key={char} value={char}>
                    {char} · {SKILL_TIER_LABELS[char].inner}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>方向</span>
              <select
                className="select"
                value={filters.domain}
                onChange={(event) => updateFilters({ domain: event.target.value })}
              >
                <option value="">不限</option>
                {availableDomains.map((domain) => (
                  <option key={domain} value={domain}>
                    {domain}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>场景</span>
              <select
                className="select"
                value={filters.scenario}
                onChange={(event) => updateFilters({ scenario: event.target.value as '' | SkillScenario })}
              >
                <option value="">不限</option>
                {SKILL_SCENARIOS.map((scenario) => (
                  <option key={scenario} value={scenario}>
                    {scenario}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>形态</span>
              <select
                className="select"
                value={filters.form}
                onChange={(event) => updateFilters({ form: event.target.value as '' | SkillForm })}
              >
                <option value="">不限</option>
                {(Object.keys(SKILL_FORM_LABELS) as SkillForm[]).map((form) => (
                  <option key={form} value={form}>
                    {SKILL_FORM_LABELS[form]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>来源</span>
              <select
                className="select"
                value={filters.scope}
                onChange={(event) => updateFilters({ scope: event.target.value as '' | SkillScope })}
              >
                <option value="">不限</option>
                {(['global', 'project', 'compat', 'custom', 'builtin', 'mcp', 'plugin'] as SkillScope[]).map(
                  (scope) => (
                    <option key={scope} value={scope}>
                      {scopeLabel(scope)}
                    </option>
                  )
                )}
              </select>
            </label>
            <label>
              <span>状态</span>
              <select
                className="select"
                value={filters.state}
                onChange={(event) => updateFilters({ state: event.target.value as '' | SkillActivityState })}
              >
                <option value="">不限</option>
                {(Object.keys(SKILL_ACTIVITY_STATE_LABELS) as SkillActivityState[]).map((state) => (
                  <option key={state} value={state}>
                    {SKILL_ACTIVITY_STATE_LABELS[state]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>等级境界</span>
              <select
                className="select"
                value={filters.realm}
                onChange={(event) => updateFilters({ realm: event.target.value })}
              >
                <option value="">不限</option>
                {SKILL_USAGE_REALMS.map((realm) => (
                  <option key={realm.key} value={realm.key}>
                    {realm.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>人工口碑</span>
              <select
                className="select"
                value={filters.preference}
                onChange={(event) => updateFilters({ preference: event.target.value as PreferenceFilter })}
              >
                <option value="">不限</option>
                <option value="good">好评（4–5）</option>
                <option value="mid">一般（3）</option>
                <option value="bad">踩坑/别扭（1–2）</option>
                <option value="unrated">未评</option>
              </select>
            </label>
          </div>
        </div>
      </div>

      {selectedRow && mode === 'pavilions' ? (
        <div className="pavilion-selected panel">
          <div className="panel-body flex flex-wrap items-center gap-4">
            {selectedRow.tier && selectedRow.skill.classification ? (
              <SkillTierSeal tier={selectedRow.tier} size="md" />
            ) : null}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="text-[14px]">{selectedRow.skill.name}</strong>
                <span className="mono text-[10px] text-[var(--muted-2)]">{selectedRow.skill.id}</span>
                <Badge tone={scopeTone(selectedRow.skill.scope)}>{scopeLabel(selectedRow.skill.scope)}</Badge>
              </div>
              <SkillRadiusRuler tier={selectedRow.tier} className="mt-2" />
            </div>
            <div className="min-w-[260px] flex-1">
              <SkillRealmProgress episodes={selectedRow.episodes} />
            </div>
            <Button size="sm" variant="ghost" onClick={() => openSkill(selectedRow.skill.key)}>
              打开详情
            </Button>
          </div>
        </div>
      ) : null}

      {mode === 'graph' ? (
        <div className="panel pavilion-graph-panel">
          <div className="panel-header">
            <div>
              <div className="panel-title flex items-center gap-1.5">
                <Network size={14} /> 技能关系图谱
              </div>
              <div className="panel-subtitle">
                边来自共同方向、场景、套印/内核或共同项目启用；是本地确定性关系，不代表语义相似或质量。
              </div>
            </div>
            <div className="chip-row">
              {ALL_GRAPH_KINDS.map((kind) => {
                const active = graphKinds.includes(kind)
                return (
                  <button
                    key={kind}
                    type="button"
                    className={`chip ${active ? 'active' : ''}`}
                    aria-pressed={active}
                    onClick={() =>
                      setGraphKinds((current) =>
                        current.includes(kind)
                          ? current.filter((item) => item !== kind)
                          : [...current, kind]
                      )
                    }
                  >
                    {SKILL_GRAPH_EDGE_LABELS[kind]}
                  </button>
                )
              })}
            </div>
          </div>
          <div className="panel-body">
            <SkillGraphView
              graph={graph}
              focusKey={graphFocusKey ?? undefined}
              onFocus={(key) => setGraphFocusKey(key)}
              onOpen={(key) => openSkill(key)}
            />
            <div className="mt-3 flex flex-wrap items-center gap-2 text-[10px] text-[var(--muted-2)]">
              <span>节点颜色按主分级，大小按使用回合；当前显示选中技能的邻域（最多 10 条关系）。</span>
              {graphFocusKey ? (
                <Button size="sm" variant="ghost" onClick={() => setGraphFocusKey(null)}>
                  重置焦点
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      ) : filteredRows.length ? (
        <div className="pavilion-grid">
          {filteredRows.map((row) => (
            <div
              key={row.skill.key}
              role="button"
              tabIndex={0}
              className={`pavilion-card panel ${selectedKey === row.skill.key ? 'selected' : ''}`}
              data-pavilion={row.primary ?? 'unclassified'}
              onClick={() => {
                setSelectedKey((current) => (current === row.skill.key ? null : row.skill.key))
                setGraphFocusKey(row.skill.key)
              }}
              onDoubleClick={(event) => {
                event.preventDefault()
                openSkill(row.skill.key)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  openSkill(row.skill.key)
                } else if (event.key === ' ') {
                  event.preventDefault()
                  setSelectedKey((current) => (current === row.skill.key ? null : row.skill.key))
                }
              }}
              title={`${row.skill.name}（${row.skill.id}）\n单击选中，双击打开详情`}
            >
              <div className="pavilion-card-top">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-[700]">{row.skill.name}</span>
                    {row.skill.preference ? (
                      <span
                        className="pavilion-rating"
                        title={`人工口碑 ${row.skill.preference.rating}/5 · ${row.skill.preference.note || '无短评'}`}
                      >
                        <Star size={11} fill="currentColor" /> {row.skill.preference.rating}
                      </span>
                    ) : null}
                  </div>
                  <div className="mono mt-0.5 truncate text-[10px] text-[var(--muted-2)]">
                    {row.skill.id}
                  </div>
                </div>
                {row.tier && row.skill.classification ? (
                  <span title={skillTierTooltip(row.tier, row.skill.classification)}>
                    <SkillTierSeal tier={row.tier} size="sm" />
                  </span>
                ) : (
                  <span className="pavilion-unclassified">未分档</span>
                )}
              </div>
              <div className="pavilion-card-desc" title={row.skill.description}>
                {row.skill.description || '（无描述）'}
              </div>
              <div className="pavilion-card-tags">
                <Badge tone={scopeTone(row.skill.scope)}>{scopeLabel(row.skill.scope)}</Badge>
                <Badge tone="slate">{SKILL_FORM_LABELS[row.form]}</Badge>
                <Badge
                  tone={
                    row.state === 'active'
                      ? 'green'
                      : row.state === 'inactive'
                        ? 'slate'
                        : row.state === 'dormant'
                          ? 'amber'
                          : 'cyan'
                  }
                >
                  {SKILL_ACTIVITY_STATE_LABELS[row.state]}
                </Badge>
                <Badge tone="slate">使用回合 {row.episodes}</Badge>
              </div>
              <div className="pavilion-card-tags">
                {row.domains.length ? (
                  row.domains.slice(0, 3).map((domain) => (
                    <span key={domain} className="pavilion-mini-tag">
                      {domain}
                    </span>
                  ))
                ) : (
                  <span className="text-[10px] text-[var(--muted-2)]">未标注方向</span>
                )}
                {row.scenarios.length ? (
                  <span className="text-[10px] text-[var(--muted-2)]" title={row.scenarios.join('、')}>
                    {row.scenarios[0]}
                    {row.scenarios.length > 1 ? ` +${row.scenarios.length - 1}` : ''}
                  </span>
                ) : null}
              </div>
              <div className="pavilion-card-foot">
                <span className="text-[10px] text-[var(--muted-2)]">
                  等级 {row.level.label}
                  {row.lastUsedAt ? ` · 最近使用 ${relativeTime(row.lastUsedAt)}` : ''}
                </span>
                <span className="text-[10px] text-[var(--muted-2)]">
                  {row.lastMaintainedAt ? `最近打磨 ${relativeTime(row.lastMaintainedAt)}` : ''}
                </span>
              </div>
              <div className="pavilion-realm-line">
                <span style={{ width: `${Math.max(3, row.level.progress * 100)}%` }} />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <EmptyState
          title="没有符合条件的技能"
          description="尝试切换阁位、清空搜索词或减少筛选条件。"
          icon={<Search />}
        />
      )}
    </div>
  )
}

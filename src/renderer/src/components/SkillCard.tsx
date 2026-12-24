import { memo, type ReactNode } from 'react'
import { motion } from 'motion/react'
import {
  AlertTriangle,
  BarChart3,
  Boxes,
  Cable,
  FileCode2,
  FolderKanban,
  Info,
  Link2,
  Plug,
  Puzzle,
  Sparkles
} from 'lucide-react'
import type { SkillSummary } from '../../../shared/types'
import { deriveSkillUsageLevel } from '../../../shared/skill-level'
import type { CardDirection } from '../lib/card-nav'
import { formatBytes, relativeTime, scopeLabel, scopeTone, truncate } from '../lib/format'
import { Badge, IconButton } from './ui'
import { SkillTierSeal } from './SkillTierSeal'

function cardScopeLabel(scope: string): string {
  if (scope === 'mcp') return 'MCP'
  if (scope === 'plugin') return '插件'
  return scopeLabel(scope)
}

function cardScopeTone(scope: string): 'cyan' | 'violet' | 'green' | 'amber' | 'slate' {
  if (scope === 'mcp') return 'cyan'
  if (scope === 'plugin') return 'violet'
  return scopeTone(scope)
}

function sourceKindLabel(kind?: SkillSummary['sourceKind']): string {
  if (kind === 'file') return '文件源'
  if (kind === 'builtin') return '内置运行时'
  if (kind === 'mcp') return 'MCP 运行时'
  if (kind === 'plugin') return '插件运行时'
  return ''
}

function provenanceName(confidence: NonNullable<SkillSummary['provenanceConfidence']>): string {
  if (confidence === 'exact') return '精确'
  if (confidence === 'inferred') return '推断'
  return '未知'
}

function ScopeIcon({ scope }: { scope: string }): ReactNode {
  if (scope === 'builtin') return <Sparkles />
  if (scope === 'project') return <FolderKanban />
  if (scope === 'compat') return <Link2 />
  if (scope === 'custom') return <Cable />
  if (scope === 'mcp') return <Plug />
  if (scope === 'plugin') return <Puzzle />
  return <Boxes />
}

function SkillCardComponent({
  skill,
  mode,
  active = false,
  selected = false,
  usageCount = 0,
  layoutAnimation = true,
  onSelect,
  onOpen,
  onToggle,
  onShowDetail,
  onMove
}: {
  skill: SkillSummary
  mode: 'library' | 'activation'
  active?: boolean
  selected?: boolean
  usageCount?: number
  layoutAnimation?: boolean
  onSelect?: (skill: SkillSummary) => void
  onOpen?: (skill: SkillSummary) => void
  onToggle?: (skill: SkillSummary) => void
  onShowDetail?: (skill: SkillSummary) => void
  onMove?: (skill: SkillSummary, direction: CardDirection) => void
}): ReactNode {
  const usageLevel = deriveSkillUsageLevel(usageCount)
  const primaryAction = () => {
    if (mode === 'library') onOpen?.(skill)
    else onToggle?.(skill)
  }

  const hint =
    mode === 'library' ? '单击选中，双击进入详情' : '单击选中，双击加入/移出注入集合'

  const iconStyle =
    skill.scope === 'plugin'
      ? {
          color: 'var(--violet)',
          background: 'var(--violet-soft)',
          borderColor: 'rgb(var(--secondary-rgb) / 0.16)'
        }
      : skill.scope === 'mcp'
        ? {
            color: 'var(--accent-strong)',
            background: 'var(--accent-soft)',
            borderColor: 'rgb(var(--accent-rgb) / 0.16)'
          }
        : undefined

  return (
    <motion.div
      layout={layoutAnimation ? 'position' : false}
      data-active={active}
      data-selected={selected}
      data-shadowed={skill.shadowed}
      className="skill-card group select-none"
      role="button"
      tabIndex={0}
      aria-pressed={mode === 'activation' ? active : undefined}
      title={hint}
      onClick={() => onSelect?.(skill)}
      onDoubleClick={(event) => {
        event.preventDefault()
        primaryAction()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          primaryAction()
          return
        }
        if (event.key === ' ') {
          event.preventDefault()
          onSelect?.(skill)
          if (mode === 'activation') primaryAction()
          return
        }
        if (event.key.startsWith('Arrow') && onMove) {
          event.preventDefault()
          const direction = event.key.slice(5).toLowerCase()
          if (direction === 'left' || direction === 'right' || direction === 'up' || direction === 'down') {
            onMove(skill, direction)
          }
        }
      }}
      transition={layoutAnimation ? { type: 'spring', stiffness: 420, damping: 34 } : undefined}
      whileHover={{ y: -2 }}
    >
      <div className="skill-card-top">
        <div className="skill-icon" data-scope={skill.scope} style={iconStyle}>
          <ScopeIcon scope={skill.scope} />
        </div>
        <div className="skill-title">
          <div className="skill-name" title={skill.name}>
            {skill.name}
          </div>
          <div className="skill-id" title={skill.id}>
            {skill.id}
          </div>
        </div>
        <div className="flex flex-col items-end gap-1">
          {skill.classification ? <SkillTierSeal tier={skill.classification.tier} size="sm" /> : null}
          <Badge tone={cardScopeTone(skill.scope)}>{cardScopeLabel(skill.scope)}</Badge>
          {mode === 'activation' ? (
            <span className="skill-toggle" data-on={active} aria-hidden="true" />
          ) : null}
        </div>
      </div>

      <div className="skill-desc" title={skill.description}>
        {skill.description || '没有 description，模型不会自动发现这个技能。'}
      </div>

      <div className="skill-footer">
        <span
          className="truncate max-w-[150px]"
          title={skill.ownerLabel ? `归属：${skill.ownerLabel}` : skill.sourceLabel}
        >
          {skill.sourceLabel}
        </span>
        <span>·</span>
        <span>{skill.fileCount} 文件</span>
        <span>·</span>
        <span>{formatBytes(skill.size)}</span>
        <span className="spacer" />
        {usageCount > 0 ? (
          <span
            className="badge"
            data-tone="cyan"
            title={`等级：${usageLevel.label}（按累计使用回合 ${usageCount} 次计算，只代表使用量，不代表质量）`}
          >
            <BarChart3 size={10} />
            {usageLevel.label} · {usageCount}
          </span>
        ) : null}
        {skill.sourceKind ? (
          <span
            className="badge"
            data-tone={skill.sourceKind === 'file' ? 'slate' : skill.sourceKind === 'mcp' ? 'cyan' : 'violet'}
            title={`来源类型：${sourceKindLabel(skill.sourceKind)}`}
          >
            {sourceKindLabel(skill.sourceKind)}
          </span>
        ) : null}
        {skill.ownerLabel && skill.ownerLabel !== skill.sourceLabel ? (
          <span className="badge" data-tone="slate" title={`归属：${skill.ownerLabel}`}>
            {truncate(skill.ownerLabel, 16)}
          </span>
        ) : null}
        {skill.provenanceConfidence ? (
          <span
            className="badge"
            data-tone={
              skill.provenanceConfidence === 'exact'
                ? 'green'
                : skill.provenanceConfidence === 'inferred'
                  ? 'amber'
                  : 'slate'
            }
            title={`来源归属置信度：${provenanceName(skill.provenanceConfidence)}`}
          >
            {skill.provenanceConfidence === 'exact'
              ? '归属精确'
              : skill.provenanceConfidence === 'inferred'
                ? '推断归属'
                : '归属未知'}
          </span>
        ) : null}
        {skill.available === false ? (
          <span className="badge" data-tone="red" title="OpenCode 运行时当前未发现该技能，仅保留缓存记录">
            不可用
          </span>
        ) : skill.stale ? (
          <span className="badge" data-tone="amber" title="来自缓存，运行时信息可能已过期">
            缓存过期
          </span>
        ) : null}
        {!skill.autoinvoke ? (
          <span className="badge" data-tone="amber" title="metadata.opencode/autoinvoke 为 false">
            不自动展示
          </span>
        ) : null}
        {skill.shadowed ? (
          <span className="badge" data-tone="red" title="同 ID 的技能被更高优先级来源覆盖">
            被覆盖
          </span>
        ) : null}
        {skill.warnings.length ? (
          <span className="badge" data-tone="amber" title={skill.warnings.map((warning) => warning.message).join('\n')}>
            <AlertTriangle size={10} />
            {skill.warnings.length}
          </span>
        ) : null}
        {mode === 'activation' ? (
          <IconButton
            label="查看详情"
            className="h-6 w-6"
            onClick={(event) => {
              event.stopPropagation()
              onShowDetail?.(skill)
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <Info />
          </IconButton>
        ) : (
          <span className="badge" data-tone="slate" title={relativeTime(skill.mtime)}>
            <FileCode2 size={10} />
            {truncate(skill.fileCount ? `${skill.fileCount} 项` : '只读', 12)}
          </span>
        )}
      </div>
    </motion.div>
  )
}

export const SkillCard = memo(SkillCardComponent)

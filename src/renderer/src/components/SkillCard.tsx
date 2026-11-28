import type { ReactNode } from 'react'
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
  Lock,
  Sparkles
} from 'lucide-react'
import type { SkillSummary } from '../../../shared/types'
import type { CardDirection } from '../lib/card-nav'
import { cn, formatBytes, relativeTime, scopeLabel, scopeTone, truncate } from '../lib/format'
import { Badge, IconButton } from './ui'

function ScopeIcon({ scope }: { scope: string }): ReactNode {
  if (scope === 'builtin') return <Sparkles />
  if (scope === 'project') return <FolderKanban />
  if (scope === 'compat') return <Link2 />
  if (scope === 'custom') return <Cable />
  return <Boxes />
}

export function SkillCard({
  skill,
  mode,
  active = false,
  selected = false,
  builtinLocked = false,
  usageCount = 0,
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
  builtinLocked?: boolean
  usageCount?: number
  onSelect?: () => void
  onOpen?: () => void
  onToggle?: () => void
  onShowDetail?: () => void
  onMove?: (direction: CardDirection) => void
}): ReactNode {
  const primaryAction = () => {
    if (mode === 'library') onOpen?.()
    else if (!builtinLocked) onToggle?.()
  }

  const hint = builtinLocked
    ? '内置技能由项目设置中的统一开关控制'
    : mode === 'library'
      ? '单击选中，双击进入详情'
      : '单击选中，双击激活/取消'

  return (
    <motion.div
      layout="position"
      data-active={active}
      data-selected={selected}
      data-shadowed={skill.shadowed}
      className={cn('skill-card group select-none', selected && 'ring-1 ring-[rgba(167,139,250,0.35)]')}
      role="button"
      tabIndex={0}
      aria-pressed={mode === 'activation' ? active : undefined}
      title={hint}
      onClick={() => onSelect?.()}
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
          onSelect?.()
          if (mode === 'activation') primaryAction()
          return
        }
        if (event.key.startsWith('Arrow') && onMove) {
          event.preventDefault()
          const direction = event.key.slice(5).toLowerCase()
          if (direction === 'left' || direction === 'right' || direction === 'up' || direction === 'down') {
            onMove(direction)
          }
        }
      }}
      transition={{ type: 'spring', stiffness: 420, damping: 34 }}
      whileHover={{ y: -2 }}
    >
      <div className="skill-card-top">
        <div className="skill-icon" data-scope={skill.scope}>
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
          <Badge tone={scopeTone(skill.scope)}>{scopeLabel(skill.scope)}</Badge>
          {mode === 'activation' && !builtinLocked ? (
            <span className="skill-toggle" data-on={active} aria-hidden="true" />
          ) : null}
          {builtinLocked ? (
            <span className="badge" data-tone="slate" title="内置技能由项目设置中的统一开关控制">
              <Lock size={10} /> 统一控制
            </span>
          ) : null}
        </div>
      </div>

      <div className="skill-desc" title={skill.description}>
        {skill.description || '没有 description，模型不会自动发现这个技能。'}
      </div>

      <div className="skill-footer">
        <span className="truncate max-w-[150px]" title={skill.sourceLabel}>
          {skill.sourceLabel}
        </span>
        <span>·</span>
        <span>{skill.fileCount} 文件</span>
        <span>·</span>
        <span>{formatBytes(skill.size)}</span>
        <span className="spacer" />
        {usageCount > 0 ? (
          <span className="badge" data-tone="cyan" title={`累计调用 ${usageCount} 次`}>
            <BarChart3 size={10} />
            {usageCount}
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
              onShowDetail?.()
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

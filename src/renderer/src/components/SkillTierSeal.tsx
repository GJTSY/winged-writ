import type { ReactNode } from 'react'
import {
  SKILL_TIER_LABELS,
  parseSkillTier,
  type SkillClassification
} from '../../../shared/skill-classification'

export function skillTierTooltip(tier?: string, classification?: Pick<SkillClassification, 'domains' | 'scenarios'>): string {
  if (!tier) return '未分档'
  const parsed = parseSkillTier(tier)
  if (!parsed) return `分级：${tier}`
  const primary = SKILL_TIER_LABELS[parsed.primary]
  const parts = [
    `分级：${tier}`,
    `主范围：${parsed.primary}（${primary.primary}）`
  ]
  if (parsed.inner) parts.push(`内核：${parsed.inner}（${SKILL_TIER_LABELS[parsed.inner].inner}）`)
  else parts.push('单字纯档（无次字）')
  if (classification?.domains.length) parts.push(`方向：${classification.domains.join('、')}`)
  if (classification?.scenarios.length) parts.push(`场景：${classification.scenarios.join('、')}`)
  parts.push('分级表示适用范围与性质，不代表高低、质量或强弱。')
  return parts.join('\n')
}

export function SkillTierSeal({
  tier,
  size = 'sm',
  className
}: {
  tier: string
  size?: 'sm' | 'md' | 'lg'
  className?: string
}): ReactNode {
  const parsed = parseSkillTier(tier)
  if (!parsed) return null
  return (
    <span
      className={`skill-tier-seal ${className ?? ''}`.trim()}
      data-size={size}
      data-tier={parsed.primary}
      role="img"
      aria-label={skillTierTooltip(tier)}
      title={skillTierTooltip(tier)}
    >
      <span className="skill-tier-seal-primary">{parsed.primary}</span>
      {parsed.inner ? <span className="skill-tier-seal-inner">{parsed.inner}</span> : null}
    </span>
  )
}

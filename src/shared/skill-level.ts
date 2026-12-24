export interface SkillUsageRealm {
  key: string
  label: string
  minCalls: number
}

/**
 * 等级只按累计调用次数单一刻度计算，不涉及质量、排名或跨技能比较。
 * 阈值为当前校准值；集中在此处，调参不需要改数据库。
 */
export const SKILL_USAGE_REALMS: readonly SkillUsageRealm[] = [
  { key: 'uninitiated', label: '未入门', minCalls: 0 },
  { key: 'novice', label: '初窥', minCalls: 1 },
  { key: 'small', label: '小成', minCalls: 5 },
  { key: 'great', label: '大成', minCalls: 15 },
  { key: 'complete', label: '圆满', minCalls: 50 },
  { key: 'transcendent', label: '化境', minCalls: 200 }
]

export interface SkillUsageLevel {
  calls: number
  realmKey: string
  label: string
  minCalls: number
  nextAt?: number
  nextLabel?: string
  /** 0–1，向下一境界的进度；已到最高境时为 1。 */
  progress: number
}

export function deriveSkillUsageLevel(calls: number): SkillUsageLevel {
  const normalized = Number.isFinite(calls) ? Math.max(0, Math.floor(calls)) : 0
  let index = 0
  for (let i = 0; i < SKILL_USAGE_REALMS.length; i += 1) {
    if (normalized >= SKILL_USAGE_REALMS[i].minCalls) index = i
    else break
  }
  const realm = SKILL_USAGE_REALMS[index]
  const next = SKILL_USAGE_REALMS[index + 1]
  if (!next) {
    return {
      calls: normalized,
      realmKey: realm.key,
      label: realm.label,
      minCalls: realm.minCalls,
      progress: 1
    }
  }
  const span = next.minCalls - realm.minCalls
  const progress = span > 0 ? Math.min(1, Math.max(0, (normalized - realm.minCalls) / span)) : 1
  return {
    calls: normalized,
    realmKey: realm.key,
    label: realm.label,
    minCalls: realm.minCalls,
    nextAt: next.minCalls,
    nextLabel: next.label,
    progress
  }
}

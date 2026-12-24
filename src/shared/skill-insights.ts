import type { SkillActivityState, SkillForm, SkillSummary } from './types.js'

export const SKILL_ACTIVE_DAYS = 14
export const SKILL_LOW_ACTIVITY_DAYS = 90
export const SKILL_STATE_DAY_MS = 86_400_000

interface SkillFileLike {
  path: string
  kind?: string
}

/** 由技能文件构成派生形态；仅作为展示/筛选属性，不参与等级或分级。 */
export function deriveSkillForm(input: {
  scope?: SkillSummary['scope']
  sourceKind?: SkillSummary['sourceKind']
  flat?: boolean
  files?: readonly SkillFileLike[]
}): SkillForm {
  if (
    input.scope === 'builtin' ||
    input.scope === 'mcp' ||
    input.scope === 'plugin' ||
    input.sourceKind === 'builtin' ||
    input.sourceKind === 'mcp' ||
    input.sourceKind === 'plugin'
  ) {
    return 'external'
  }
  const files = input.files ?? []
  if (files.some((file) => file.kind === 'code' && file.path.toLowerCase() !== 'skill.md')) {
    return 'tools'
  }
  if (files.some((file) => file.kind !== 'prompt' && file.path.toLowerCase() !== 'skill.md')) {
    return 'references'
  }
  return 'prompt'
}

export const SKILL_FORM_LABELS: Record<SkillForm, string> = {
  prompt: '纯提示词',
  references: '提示词+参考',
  tools: '提示词+脚本',
  external: '外接能力'
}

export const SKILL_ACTIVITY_STATE_LABELS: Record<SkillActivityState, string> = {
  active: '活跃',
  low: '低频',
  dormant: '沉寂',
  inactive: '未启用'
}

/** 技能在未托管项目/默认集合中的启用集合判定所需信息。 */
export function isSkillEnabledLocally(
  skill: Pick<SkillSummary, 'id' | 'activeInProjectIds'>,
  defaultSkillIds: readonly string[]
): boolean {
  if (skill.activeInProjectIds?.length) return true
  return defaultSkillIds.includes(skill.id)
}

export function deriveSkillActivityState(input: {
  lastUsedAt?: number
  enabled: boolean
  now?: number
}): SkillActivityState {
  if (!input.enabled) return 'inactive'
  if (!input.lastUsedAt) return 'dormant'
  const now = input.now ?? Date.now()
  const age = Math.max(0, now - input.lastUsedAt)
  if (age <= SKILL_ACTIVE_DAYS * SKILL_STATE_DAY_MS) return 'active'
  if (age <= SKILL_LOW_ACTIVITY_DAYS * SKILL_STATE_DAY_MS) return 'low'
  return 'dormant'
}

export const SKILL_EVALUATION_VERDICT_LABELS: Record<'recommend' | 'conditional' | 'not-recommended', string> = {
  recommend: '推荐',
  conditional: '有条件可用',
  'not-recommended': '不建议'
}

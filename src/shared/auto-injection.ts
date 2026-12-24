import {
  SKILL_SCENARIOS,
  SKILL_TIER_CHARS,
  parseSkillTier,
  type SkillClassification,
  type SkillScenario,
  type SkillTierChar
} from './skill-classification.js'
import { canonicalizeSkillDomain } from './skill-domains.js'
import { deriveSkillUsageLevel, SKILL_USAGE_REALMS } from './skill-level.js'
import type {
  AutoInjectionRuleConditions,
  AutoInjectionRuleInput,
  AutoInjectionTargetKind
} from './types.js'

export const AUTO_INJECTION_RULE_NAME_MAX = 80
export const AUTO_INJECTION_MAX_DOMAINS = 20
export const AUTO_INJECTION_MAX_TAG_LENGTH = 32

export type AutoRuleNormalizeResult<T> = { ok: true; value: T } | { ok: false; message: string }

const TIER_SET = new Set<string>(SKILL_TIER_CHARS)
const SCENARIO_SET = new Set<string>(SKILL_SCENARIOS)

const REALM_KEY_BY_LABEL = new Map<string, string>()
for (const realm of SKILL_USAGE_REALMS) {
  REALM_KEY_BY_LABEL.set(realm.key.toLowerCase(), realm.key)
  REALM_KEY_BY_LABEL.set(realm.label, realm.key)
}

function normalizeTierList(value: unknown, label: string): AutoRuleNormalizeResult<SkillTierChar[] | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined }
  if (!Array.isArray(value)) return { ok: false, message: `${label} 必须是数组` }
  const result: SkillTierChar[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !TIER_SET.has(item.trim())) {
      return { ok: false, message: `${label} 只能包含 道/法/术/器/专` }
    }
    const char = item.trim() as SkillTierChar
    if (!result.includes(char)) result.push(char)
  }
  return { ok: true, value: result.length ? result : undefined }
}

function normalizeDomains(value: unknown): AutoRuleNormalizeResult<string[] | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined }
  if (!Array.isArray(value)) return { ok: false, message: 'domains 必须是数组' }
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    if (typeof raw !== 'string') return { ok: false, message: 'domains 必须是字符串数组' }
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (trimmed.length > AUTO_INJECTION_MAX_TAG_LENGTH) {
      return { ok: false, message: `domains 单个标签最长 ${AUTO_INJECTION_MAX_TAG_LENGTH} 个字符` }
    }
    const canonical = canonicalizeSkillDomain(trimmed)
    const key = canonical.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(canonical)
    if (result.length > AUTO_INJECTION_MAX_DOMAINS) {
      return { ok: false, message: `domains 最多 ${AUTO_INJECTION_MAX_DOMAINS} 个标签` }
    }
  }
  return { ok: true, value: result.length ? result : undefined }
}

function normalizeScenarios(value: unknown): AutoRuleNormalizeResult<SkillScenario[] | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined }
  if (!Array.isArray(value)) return { ok: false, message: 'scenarios 必须是数组' }
  const result: SkillScenario[] = []
  for (const raw of value) {
    if (typeof raw !== 'string') return { ok: false, message: 'scenarios 包含非法场景' }
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (!SCENARIO_SET.has(trimmed)) return { ok: false, message: `scenarios 包含不支持的场景：${trimmed}` }
    if (!result.includes(trimmed as SkillScenario)) result.push(trimmed as SkillScenario)
  }
  return { ok: true, value: result.length ? result : undefined }
}

export function normalizeAutoInjectionConditions(
  value: unknown
): AutoRuleNormalizeResult<AutoInjectionRuleConditions> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: 'conditions 必须是对象' }
  }
  const input = value as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (!['primary', 'inner', 'domains', 'scenarios', 'minRealm'].includes(key)) {
      return { ok: false, message: `conditions 包含不支持的字段：${key}` }
    }
  }
  const primary = normalizeTierList(input.primary, 'primary')
  if (!primary.ok) return primary
  const inner = normalizeTierList(input.inner, 'inner')
  if (!inner.ok) return inner
  const domains = normalizeDomains(input.domains)
  if (!domains.ok) return domains
  const scenarios = normalizeScenarios(input.scenarios)
  if (!scenarios.ok) return scenarios
  let minRealm: string | undefined
  if (input.minRealm !== undefined && input.minRealm !== null && input.minRealm !== '') {
    if (typeof input.minRealm !== 'string') return { ok: false, message: 'minRealm 必须是境界键' }
    const key = REALM_KEY_BY_LABEL.get(input.minRealm.trim()) ?? REALM_KEY_BY_LABEL.get(input.minRealm.trim().toLowerCase())
    if (!key) return { ok: false, message: `minRealm 不支持：${input.minRealm}` }
    if (key !== 'uninitiated') minRealm = key
  }
  const conditions: AutoInjectionRuleConditions = {}
  if (primary.value) conditions.primary = primary.value
  if (inner.value) conditions.inner = inner.value
  if (domains.value) conditions.domains = domains.value
  if (scenarios.value) conditions.scenarios = scenarios.value
  if (minRealm) conditions.minRealm = minRealm
  if (!Object.keys(conditions).length) {
    return { ok: false, message: '至少设置一个规则条件，避免无差别自动注入' }
  }
  return { ok: true, value: conditions }
}

export function normalizeAutoInjectionRuleInput(
  value: unknown,
  options: { allowEmptyName?: boolean } = {}
): AutoRuleNormalizeResult<AutoInjectionRuleInput> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: '规则必须是对象' }
  }
  const input = value as Record<string, unknown>
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name && !options.allowEmptyName) return { ok: false, message: '规则名称不能为空' }
  if (name.length > AUTO_INJECTION_RULE_NAME_MAX) {
    return { ok: false, message: `规则名称最长 ${AUTO_INJECTION_RULE_NAME_MAX} 个字符` }
  }
  if (input.targetKind !== 'default' && input.targetKind !== 'project') {
    return { ok: false, message: 'targetKind 只能是 default 或 project' }
  }
  const targetKind = input.targetKind as AutoInjectionTargetKind
  const rawTargetId = typeof input.targetId === 'string' ? input.targetId.trim() : ''
  if (targetKind === 'project' && !rawTargetId) {
    return { ok: false, message: '项目规则需要提供 targetId' }
  }
  const conditions = normalizeAutoInjectionConditions(input.conditions)
  if (!conditions.ok) return conditions
  return {
    ok: true,
    value: {
      name: name || '自动规则',
      targetKind,
      targetId: targetKind === 'project' ? rawTargetId : '',
      enabled: input.enabled === true,
      conditions: conditions.value
    }
  }
}

export function realmRank(realmKeyOrLabel: string): number {
  const key = REALM_KEY_BY_LABEL.get(realmKeyOrLabel) ?? REALM_KEY_BY_LABEL.get(realmKeyOrLabel.toLowerCase())
  const index = SKILL_USAGE_REALMS.findIndex((realm) => realm.key === key)
  return index >= 0 ? index : -1
}

export interface AutoRuleCandidate {
  classification?: Pick<SkillClassification, 'tier' | 'domains' | 'scenarios'>
  useEpisodes: number
}

/** 条件字段之间 AND；同一字段内的取值 OR。 */
export function matchesAutoInjectionRule(
  conditions: AutoInjectionRuleConditions,
  candidate: AutoRuleCandidate
): boolean {
  const parsed = candidate.classification?.tier ? parseSkillTier(candidate.classification.tier) : null
  if (conditions.primary?.length) {
    if (!parsed || !conditions.primary.includes(parsed.primary)) return false
  }
  if (conditions.inner?.length) {
    if (!parsed?.inner || !conditions.inner.includes(parsed.inner)) return false
  }
  if (conditions.domains?.length) {
    const domains = new Set((candidate.classification?.domains ?? []).map((item) => item.trim().toLowerCase()))
    if (!conditions.domains.some((domain) => domains.has(domain.trim().toLowerCase()))) return false
  }
  if (conditions.scenarios?.length) {
    const scenarios = new Set(candidate.classification?.scenarios ?? [])
    if (!conditions.scenarios.some((scenario) => scenarios.has(scenario))) return false
  }
  if (conditions.minRealm) {
    const min = realmRank(conditions.minRealm)
    const actual = realmRank(deriveSkillUsageLevel(candidate.useEpisodes).realmKey)
    if (min < 0 || actual < min) return false
  }
  return true
}

export function ruleConditionsSummary(conditions: AutoInjectionRuleConditions): string[] {
  const parts: string[] = []
  if (conditions.primary?.length) parts.push(`主范围：${conditions.primary.join('/')}`)
  if (conditions.inner?.length) parts.push(`内核：${conditions.inner.join('/')}`)
  if (conditions.domains?.length) parts.push(`方向：${conditions.domains.join('、')}`)
  if (conditions.scenarios?.length) parts.push(`场景：${conditions.scenarios.join('、')}`)
  if (conditions.minRealm) {
    const realm = SKILL_USAGE_REALMS.find((item) => item.key === conditions.minRealm)
    parts.push(`境界≥${realm?.label ?? conditions.minRealm}`)
  }
  return parts
}

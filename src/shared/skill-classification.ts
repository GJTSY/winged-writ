import { canonicalizeSkillDomain, SKILL_DOMAIN_VOCABULARY } from './skill-domains.js'

export const SKILL_CLASSIFICATION_RULE_VERSION = 2

export const SKILL_TIER_CHARS = ['道', '法', '术', '器', '专'] as const
export type SkillTierChar = (typeof SKILL_TIER_CHARS)[number]

export const SKILL_SCENARIOS = [
  '学习/作业',
  '个人/兴趣',
  '生产/团队',
  '开源/协作',
  '开山创制',
  '研究/实验',
  '竞赛/面试',
  '设备/生活折腾'
] as const
export type SkillScenario = (typeof SKILL_SCENARIOS)[number]

export type SkillClassificationOrigin = 'creator' | 'backfill' | 'manual'

export const SKILL_TIER_LABELS: Record<SkillTierChar, { primary: string; inner: string }> = {
  道: { primary: '跨领域通用基底', inner: '通用基底' },
  法: { primary: '软件工程通用方法', inner: '标准工法' },
  术: { primary: '某个 CS 方向/问题族', inner: '专项技法' },
  器: { primary: '某个技术栈/平台/工具/设备', inner: '具体工具' },
  专: { primary: '只对单个项目/流程成立', inner: '个案' }
}

export interface SkillClassification {
  tier: string
  domains: string[]
  scenarios: SkillScenario[]
  origin: SkillClassificationOrigin
  ruleVersion: number
  updatedAt: number
  stale?: boolean
}

export interface SkillClassificationPatch {
  tier?: string
  domains?: string[]
  scenarios?: SkillScenario[]
}

export const SKILL_CLASSIFICATION_MAX_DOMAINS = 3
export const SKILL_CLASSIFICATION_MAX_DOMAIN_LENGTH = 32

export type NormalizedSkillClassificationPatch = {
  tier?: string
  domains?: string[]
  scenarios?: SkillScenario[]
}

export type NormalizeResult<T> =
  | { ok: true; value: T }
  | { ok: false; message: string }

const TIER_PATTERN = /^[道法术器专]{1,2}$/

/** 解析 1–2 字分级：首字=主范围，次字可选=内核性质。 */
export function parseSkillTier(tier: string): { primary: SkillTierChar; inner?: SkillTierChar } | null {
  const normalized = normalizeSkillTier(tier)
  if (!normalized) return null
  const primary = normalized[0] as SkillTierChar
  if (normalized.length === 2) return { primary, inner: normalized[1] as SkillTierChar }
  return { primary }
}

/** 规范化分级字符串；同字重复（如 器器）收成单字，非法返回 null。 */
export function normalizeSkillTier(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!TIER_PATTERN.test(trimmed)) return null
  if (trimmed.length === 2 && trimmed[0] === trimmed[1]) return trimmed[0]
  return trimmed
}

export function normalizeSkillDomains(value: unknown): NormalizeResult<string[]> {
  if (!Array.isArray(value)) return { ok: false, message: 'domains 必须是字符串数组' }
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    if (typeof raw !== 'string') return { ok: false, message: 'domains 必须是字符串数组' }
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (trimmed.length > SKILL_CLASSIFICATION_MAX_DOMAIN_LENGTH) {
      return {
        ok: false,
        message: `domains 单个标签最长 ${SKILL_CLASSIFICATION_MAX_DOMAIN_LENGTH} 个字符`
      }
    }
    const canonical = canonicalizeSkillDomain(trimmed)
    if (!canonical) continue
    const key = canonical.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(canonical)
  }
  if (result.length > SKILL_CLASSIFICATION_MAX_DOMAINS) {
    return { ok: false, message: `domains 最多 ${SKILL_CLASSIFICATION_MAX_DOMAINS} 个标签` }
  }
  return { ok: true, value: result }
}

export function normalizeSkillScenarios(value: unknown): NormalizeResult<SkillScenario[]> {
  if (!Array.isArray(value)) return { ok: false, message: 'scenarios 必须是场景数组' }
  const allowed = new Set<string>(SKILL_SCENARIOS)
  const result: SkillScenario[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    if (typeof raw !== 'string') return { ok: false, message: 'scenarios 包含非法场景' }
    const trimmed = raw.trim()
    if (!allowed.has(trimmed)) return { ok: false, message: `scenarios 包含不支持的场景：${trimmed || '（空）'}` }
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed as SkillScenario)
  }
  return { ok: true, value: result }
}

export function normalizeSkillClassificationPatch(
  input: { tier?: unknown; domains?: unknown; scenarios?: unknown },
  options: { requireTier?: boolean } = {}
): NormalizeResult<NormalizedSkillClassificationPatch> {
  const value: NormalizedSkillClassificationPatch = {}
  if (input.tier !== undefined) {
    const tier = normalizeSkillTier(input.tier)
    if (!tier) return { ok: false, message: 'tier 须为 1–2 个「道/法/术/器/专」字符' }
    value.tier = tier
  }
  if (input.domains !== undefined) {
    const normalized = normalizeSkillDomains(input.domains)
    if (!normalized.ok) return normalized
    value.domains = normalized.value
  }
  if (input.scenarios !== undefined) {
    const normalized = normalizeSkillScenarios(input.scenarios)
    if (!normalized.ok) return normalized
    value.scenarios = normalized.value
  }
  if (options.requireTier && value.tier === undefined) {
    return { ok: false, message: '填写分级/标签时需同时提供 tier' }
  }
  return { ok: true, value }
}

export const SKILL_CREATE_PROMPT_NOTE =
  '创建时如已明确技能定位，请同时填写 tier/domains/scenarios；分级只表示适用范围，不确定可留空。'

export const SKILL_TIER_FIELD_DESCRIPTION =
  '分级（只表示适用半径，不代表质量或强弱；等级由累计使用回合另行统计，无需填写）。1–2 字：首字=主范围——道=跨领域通用基底，法=软件工程通用方法，术=某个 CS 方向/问题族，器=某个技术栈/平台/工具/设备，专=只对单个项目/流程成立；次字可选=首字范围内的内核性质——道=通用基底，法=标准工法，术=专项技法，器=具体工具，专=个案。能单字说清就省略，拿不准时优先单字；只有确实多一层性质才用双字（如：器术=特定平台里的专项技法，术器=某问题族里的具体工具/交付件；专=项目专属流程，器专=平台内的个别设备实例）。按实际适用范围从严，别为显得强而抬高；不确定留空。'

const SKILL_DOMAIN_HINT = SKILL_DOMAIN_VOCABULARY.join('、')

export const SKILL_DOMAINS_FIELD_DESCRIPTION =
  `1–3 个方向/技术栈短标签，优先从规范词表选：${SKILL_DOMAIN_HINT}；确实不在词表内时再用自定义短标签；同一方向不要重复添加。`

export const SKILL_SCENARIOS_FIELD_DESCRIPTION =
  '适用场景，多选（按实际会用的场合选，不要全选）：学习/作业、个人/兴趣、生产/团队、开源/协作、开山创制（造新框架/引擎/平台等）、研究/实验、竞赛/面试、设备/生活折腾。'

export function skillClassificationOriginLabel(origin: SkillClassificationOrigin): string {
  if (origin === 'creator') return '创建时判定'
  if (origin === 'backfill') return '旧技能补录'
  return '人工修改'
}

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Plus, Save, X } from 'lucide-react'
import type { SkillClassification, SkillScenario } from '../../../shared/types'
import {
  SKILL_CLASSIFICATION_MAX_DOMAINS,
  SKILL_CLASSIFICATION_MAX_DOMAIN_LENGTH,
  SKILL_SCENARIOS,
  SKILL_TIER_CHARS,
  SKILL_TIER_LABELS,
  parseSkillTier,
  skillClassificationOriginLabel,
  type SkillTierChar
} from '../../../shared/skill-classification'
import {
  canonicalizeSkillDomain,
  SKILL_DOMAIN_VOCABULARY
} from '../../../shared/skill-domains'
import { relativeTime } from '../lib/format'
import { useAppStore } from '../store'
import { Badge, Button, Callout, Field } from './ui'
import { SkillTierSeal } from './SkillTierSeal'

function initialFrom(classification?: SkillClassification): {
  primary: SkillTierChar | ''
  inner: SkillTierChar | ''
  domains: string[]
  scenarios: SkillScenario[]
} {
  const parsed = classification ? parseSkillTier(classification.tier) : null
  return {
    primary: parsed?.primary ?? '',
    inner: parsed?.inner ?? '',
    domains: classification?.domains ? [...classification.domains] : [],
    scenarios: classification?.scenarios ? [...classification.scenarios] : []
  }
}

export function SkillClassificationEditor({
  skillKey,
  projectPath,
  classification,
  onUpdated
}: {
  skillKey: string
  projectPath?: string
  classification?: SkillClassification
  onUpdated: (classification: SkillClassification | null) => void
}): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const [primary, setPrimary] = useState<SkillTierChar | ''>(() => initialFrom(classification).primary)
  const [inner, setInner] = useState<SkillTierChar | ''>(() => initialFrom(classification).inner)
  const [domains, setDomains] = useState<string[]>(() => initialFrom(classification).domains)
  const [domainDraft, setDomainDraft] = useState('')
  const [scenarios, setScenarios] = useState<SkillScenario[]>(() => initialFrom(classification).scenarios)
  const [saving, setSaving] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const contextRef = useRef({ skillKey, projectPath })
  contextRef.current = { skillKey, projectPath }

  useEffect(() => {
    const next = initialFrom(classification)
    setPrimary(next.primary)
    setInner(next.inner)
    setDomains(next.domains)
    setDomainDraft('')
    setScenarios(next.scenarios)
    setError(null)
    setSaving(false)
    setClearing(false)
  }, [skillKey, projectPath, classification])

  const isCurrent = (context: { skillKey: string; projectPath?: string }): boolean =>
    contextRef.current.skillKey === context.skillKey &&
    contextRef.current.projectPath === context.projectPath

  const tierPreview = primary ? `${primary}${inner && inner !== primary ? inner : ''}` : ''

  const appendDomains = (base: string[], values: string[]): { next: string[]; error?: string } => {
    const next = [...base]
    for (const raw of values) {
      const canonical = canonicalizeSkillDomain(raw.trim())
      if (!canonical) continue
      if (canonical.length > SKILL_CLASSIFICATION_MAX_DOMAIN_LENGTH) {
        return { next, error: `方向标签最长 ${SKILL_CLASSIFICATION_MAX_DOMAIN_LENGTH} 个字符` }
      }
      if (next.some((item) => item.toLowerCase() === canonical.toLowerCase())) continue
      if (next.length >= SKILL_CLASSIFICATION_MAX_DOMAINS) {
        return { next, error: `方向标签最多 ${SKILL_CLASSIFICATION_MAX_DOMAINS} 个` }
      }
      next.push(canonical)
    }
    return { next }
  }

  const addDomain = () => {
    if (!domainDraft.trim()) return
    const result = appendDomains(domains, [domainDraft])
    setError(result.error ?? null)
    setDomains(result.next)
    setDomainDraft('')
  }

  const addVocabularyDomain = (value: string) => {
    if (!value) return
    const result = appendDomains(domains, [value])
    setError(result.error ?? null)
    setDomains(result.next)
  }

  const handleDomainKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' || event.key === ',' || event.key === '，' || event.key === '、') {
      event.preventDefault()
      addDomain()
    }
  }

  const removeDomain = (value: string) => {
    setDomains((current) => current.filter((item) => item !== value))
  }

  const toggleScenario = (scenario: SkillScenario) => {
    setScenarios((current) =>
      current.includes(scenario) ? current.filter((item) => item !== scenario) : [...current, scenario]
    )
  }

  const save = async () => {
    if (!primary) {
      setError('请选择主范围（道/法/术/器/专）')
      return
    }
    const context = { skillKey, projectPath }
    const mergedDomains = appendDomains(domains, domainDraft.trim() ? [domainDraft] : [])
    if (mergedDomains.error) {
      setError(mergedDomains.error)
      return
    }
    setSaving(true)
    setError(null)
    try {
      const updated = await window.writ.skills.setClassification(
        skillKey,
        {
          tier: `${primary}${inner && inner !== primary ? inner : ''}`,
          domains: mergedDomains.next,
          scenarios
        },
        projectPath
      )
      if (!isCurrent(context)) return
      setDomains(mergedDomains.next)
      setDomainDraft('')
      onUpdated(updated)
      notify('分级与标签已保存', 'success')
    } catch (caught) {
      if (isCurrent(context)) {
        const message = caught instanceof Error ? caught.message : String(caught)
        setError(message)
        notify(message, 'error')
      }
    } finally {
      if (isCurrent(context)) setSaving(false)
    }
  }

  const clear = async () => {
    if (!classification) return
    if (!window.confirm('清除该技能的分级与标签？')) return
    const context = { skillKey, projectPath }
    setClearing(true)
    setError(null)
    try {
      await window.writ.skills.clearClassification(skillKey, projectPath)
      if (!isCurrent(context)) return
      setPrimary('')
      setInner('')
      setDomains([])
      setDomainDraft('')
      setScenarios([])
      onUpdated(null)
      notify('已清除分级与标签', 'success')
    } catch (caught) {
      if (isCurrent(context)) {
        const message = caught instanceof Error ? caught.message : String(caught)
        setError(message)
        notify(message, 'error')
      }
    } finally {
      if (isCurrent(context)) setClearing(false)
    }
  }

  return (
    <div className="panel skill-classification-panel">
      <div className="panel-header">
        <div>
          <div className="panel-title">分级与标签</div>
          <div className="panel-subtitle">
            分级只表示适用半径与性质，不代表高低、质量或强弱；等级按累计使用回合另行统计，不自动影响启用或注入
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 justify-end">
          {classification ? (
            <>
              <Badge tone="slate">{skillClassificationOriginLabel(classification.origin)}</Badge>
              <span className="text-[10px] text-[var(--muted-2)]" title={`规则 v${classification.ruleVersion}`}>
                {relativeTime(classification.updatedAt)}
              </span>
              {classification.stale ? <Badge tone="amber">内容已变更，建议复核</Badge> : null}
            </>
          ) : (
            <Badge tone="amber">未分档</Badge>
          )}
        </div>
      </div>
      <div className="panel-body flex flex-col gap-4">
        <div>
          <div className="classification-label-row">
            <span className="text-[11px] text-[var(--muted)]">主范围（首字）</span>
            {primary && tierPreview ? (
              <span className="classification-preview">
                <SkillTierSeal tier={tierPreview} size="sm" />
                <span>{SKILL_TIER_LABELS[primary].primary}</span>
              </span>
            ) : null}
          </div>
          <div className="tier-picker" role="group" aria-label="分级主范围">
            {SKILL_TIER_CHARS.map((char) => (
              <button
                key={char}
                type="button"
                className={`tier-pick ${primary === char ? 'active' : ''}`}
                aria-pressed={primary === char}
                title={`${char}：${SKILL_TIER_LABELS[char].primary}`}
                onClick={() => {
                  setPrimary(char)
                  if (inner === char) setInner('')
                }}
              >
                <span className="tier-pick-char">{char}</span>
                <span className="tier-pick-label">{SKILL_TIER_LABELS[char].primary}</span>
              </button>
            ))}
          </div>
        </div>

        <div>
          <div className="classification-label-row">
            <span className="text-[11px] text-[var(--muted)]">内核性质（可选次字）</span>
            <span className="text-[10px] text-[var(--muted-2)]">能单字说清就选“无”</span>
          </div>
          <div className="tier-inner-options" role="group" aria-label="分级内核性质">
            <button
              type="button"
              className={`chip ${!inner ? 'active' : ''}`}
              aria-pressed={!inner}
              onClick={() => setInner('')}
            >
              无
            </button>
            {SKILL_TIER_CHARS.map((char) => (
              <button
                key={char}
                type="button"
                className={`chip ${inner === char ? 'active' : ''}`}
                aria-pressed={inner === char}
                disabled={!primary || char === primary}
                title={
                  !primary
                    ? '先选择主范围'
                    : char === primary
                      ? '次字与首字相同无意义；能单字说清就选“无”'
                      : `${char}：${SKILL_TIER_LABELS[char].inner}`
                }
                onClick={() => setInner(char)}
              >
                {char}
                <span className="tier-inner-label">{SKILL_TIER_LABELS[char].inner}</span>
              </button>
            ))}
          </div>
        </div>

        <Field
          label="方向 / 领域标签"
          hint="1–3 个短标签；优先从规范词表选择，常见别名会自动归并，也允许自定义短标签"
        >
          <div className="domain-editor">
            {domains.map((domain) => (
              <span key={domain} className="domain-chip">
                {domain}
                <button
                  type="button"
                  aria-label={`移除方向标签 ${domain}`}
                  onClick={() => removeDomain(domain)}
                >
                  <X size={10} />
                </button>
              </span>
            ))}
            <input
              className="input domain-input"
              list="skill-domain-vocab-options"
              value={domainDraft}
              disabled={domains.length >= SKILL_CLASSIFICATION_MAX_DOMAINS}
              placeholder={
                domains.length >= SKILL_CLASSIFICATION_MAX_DOMAINS
                  ? '已达 3 个'
                  : '选择或输入标签后回车/逗号添加'
              }
              onChange={(event) => setDomainDraft(event.target.value)}
              onKeyDown={handleDomainKeyDown}
              onBlur={() => {
                if (domainDraft.trim()) addDomain()
              }}
            />
            <datalist id="skill-domain-vocab-options">
              {SKILL_DOMAIN_VOCABULARY.map((domain) => (
                <option key={domain} value={domain} />
              ))}
            </datalist>
            <Button size="sm" variant="ghost" onClick={addDomain} disabled={!domainDraft.trim() || domains.length >= 3}>
              <Plus /> 添加
            </Button>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="text-[10px] text-[var(--muted-2)]">规范词表快捷添加：</span>
            <select
              className="select max-w-[150px]"
              value=""
              disabled={domains.length >= SKILL_CLASSIFICATION_MAX_DOMAINS}
              aria-label="从规范词表添加方向标签"
              onChange={(event) => {
                addVocabularyDomain(event.target.value)
                event.target.value = ''
              }}
            >
              <option value="">选择方向…</option>
              {SKILL_DOMAIN_VOCABULARY.filter(
                (domain) => !domains.some((item) => item.toLowerCase() === domain.toLowerCase())
              ).map((domain) => (
                <option key={domain} value={domain}>
                  {domain}
                </option>
              ))}
            </select>
          </div>
        </Field>

        <div>
          <div className="text-[11px] text-[var(--muted)]">适用场景（多选）</div>
          <div className="scenario-options">
            {SKILL_SCENARIOS.map((scenario) => (
              <button
                key={scenario}
                type="button"
                className={`chip ${scenarios.includes(scenario) ? 'active' : ''}`}
                aria-pressed={scenarios.includes(scenario)}
                onClick={() => toggleScenario(scenario)}
              >
                {scenario}
              </button>
            ))}
          </div>
        </div>

        {error ? <Callout tone="warning">{error}</Callout> : null}

        <div className="actions-row">
          <Button size="sm" loading={saving} disabled={saving || clearing} onClick={() => void save()}>
            <Save /> 保存分级
          </Button>
          {classification ? (
            <Button
              size="sm"
              variant="ghost"
              loading={clearing}
              disabled={saving || clearing}
              onClick={() => void clear()}
            >
              <X /> 清除分级
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  )
}

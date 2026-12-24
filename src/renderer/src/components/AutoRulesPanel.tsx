import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Pencil, Play, Plus, RefreshCw, RotateCcw, Save, ShieldCheck, Trash2, X } from 'lucide-react'
import {
  normalizeAutoInjectionConditions,
  ruleConditionsSummary,
  type AutoRuleNormalizeResult
} from '../../../shared/auto-injection'
import { SKILL_SCENARIOS, SKILL_TIER_CHARS, type SkillScenario, type SkillTierChar } from '../../../shared/skill-classification'
import { SKILL_DOMAIN_VOCABULARY } from '../../../shared/skill-domains'
import { SKILL_USAGE_REALMS } from '../../../shared/skill-level'
import type {
  AutoInjectionPreview,
  AutoInjectionRule,
  AutoInjectionRuleConditions,
  AutoInjectionRuleInput,
  AutoInjectionTargetKind
} from '../../../shared/types'
import { useAppStore } from '../store'
import { Badge, Button, Callout, Field, Modal, Spinner } from './ui'

interface RuleDraft {
  id?: string
  name: string
  enabled: boolean
  primary: SkillTierChar[]
  inner: SkillTierChar[]
  domains: string[]
  scenarios: SkillScenario[]
  minRealm: string
}

function emptyDraft(targetKind: AutoInjectionTargetKind): RuleDraft {
  return {
    name: targetKind === 'default' ? '默认自动注入规则' : '项目自动启用规则',
    enabled: true,
    primary: [],
    inner: [],
    domains: [],
    scenarios: [],
    minRealm: ''
  }
}

function draftFromRule(rule: AutoInjectionRule): RuleDraft {
  return {
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    primary: [...(rule.conditions.primary ?? [])],
    inner: [...(rule.conditions.inner ?? [])],
    domains: [...(rule.conditions.domains ?? [])],
    scenarios: [...(rule.conditions.scenarios ?? [])],
    minRealm: rule.conditions.minRealm ?? ''
  }
}

function conditionsFromDraft(draft: RuleDraft): AutoInjectionRuleConditions {
  const conditions: AutoInjectionRuleConditions = {}
  if (draft.primary.length) conditions.primary = [...draft.primary]
  if (draft.inner.length) conditions.inner = [...draft.inner]
  if (draft.domains.length) conditions.domains = [...draft.domains]
  if (draft.scenarios.length) conditions.scenarios = [...draft.scenarios]
  if (draft.minRealm) conditions.minRealm = draft.minRealm
  return conditions
}

function draftToInput(
  draft: RuleDraft,
  targetKind: AutoInjectionTargetKind,
  targetId?: string
): AutoInjectionRuleInput {
  return {
    name: draft.name.trim(),
    targetKind,
    ...(targetKind === 'project' ? { targetId: targetId ?? '' } : {}),
    enabled: draft.enabled,
    conditions: conditionsFromDraft(draft)
  }
}

function validateDraft(draft: RuleDraft): string | null {
  if (!draft.name.trim()) return '规则名称不能为空'
  const normalized: AutoRuleNormalizeResult<AutoInjectionRuleConditions> = normalizeAutoInjectionConditions(
    conditionsFromDraft(draft)
  )
  if (!normalized.ok) return normalized.message
  return null
}

export function AutoRulesPanel({
  targetKind,
  targetId,
  title,
  onChanged
}: {
  targetKind: AutoInjectionTargetKind
  targetId?: string
  title?: string
  onChanged?: () => void
}): ReactNode {
  const notify = useAppStore((state) => state.notify)
  const refreshSkills = useAppStore((state) => state.refreshSkills)
  const refreshProjects = useAppStore((state) => state.refreshProjects)
  const refreshConfig = useAppStore((state) => state.refreshConfig)
  const [rules, setRules] = useState<AutoInjectionRule[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState<RuleDraft | null>(null)
  const [preview, setPreview] = useState<AutoInjectionPreview | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [draftError, setDraftError] = useState<string | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const seqRef = useRef(0)
  const loadSeqRef = useRef(0)
  const previewSeqRef = useRef(0)
  const contextRef = useRef({ targetKind, targetId })
  contextRef.current = { targetKind, targetId }

  const matchesTarget = (rule: AutoInjectionRule): boolean =>
    rule.targetKind === targetKind && (targetKind === 'default' || rule.targetId === (targetId ?? ''))

  const load = async (): Promise<void> => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const all = await window.writ.autoRules.list()
      if (seq !== loadSeqRef.current) return
      setRules(all.filter(matchesTarget))
    } catch (caught) {
      if (seq === loadSeqRef.current) setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    setRules([])
    setDraft(null)
    setPreview(null)
    setWarnings([])
    void load()
    return () => {
      seqRef.current += 1
      loadSeqRef.current += 1
      previewSeqRef.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKind, targetId])

  const refreshAfterApply = async (): Promise<void> => {
    await Promise.allSettled([refreshConfig(), refreshSkills(), refreshProjects()])
    onChanged?.()
  }

  const openEditor = (rule?: AutoInjectionRule): void => {
    previewSeqRef.current += 1
    setDraft(rule ? draftFromRule(rule) : emptyDraft(targetKind))
    setPreview(null)
    setPreviewBusy(false)
    setPreviewError(null)
    setDraftError(null)
  }

  const updateDraft = (patch: Partial<RuleDraft>): void => {
    previewSeqRef.current += 1
    setDraft((current) => (current ? { ...current, ...patch } : current))
    setPreview(null)
    setPreviewBusy(false)
    setDraftError(null)
  }

  const toggleTierList = (field: 'primary' | 'inner', char: SkillTierChar): void => {
    if (!draft) return
    const current = draft[field]
    updateDraft({
      [field]: current.includes(char) ? current.filter((item) => item !== char) : [...current, char]
    } as Partial<RuleDraft>)
  }

  const addDomain = (value: string): void => {
    if (!draft || !value || draft.domains.includes(value)) return
    if (draft.domains.length >= 20) return
    updateDraft({ domains: [...draft.domains, value] })
  }

  const toggleScenario = (scenario: SkillScenario): void => {
    if (!draft) return
    updateDraft({
      scenarios: draft.scenarios.includes(scenario)
        ? draft.scenarios.filter((item) => item !== scenario)
        : [...draft.scenarios, scenario]
    })
  }

  const runPreview = async (): Promise<void> => {
    if (!draft) return
    const validation = validateDraft(draft)
    if (validation) {
      setDraftError(validation)
      return
    }
    const seq = ++previewSeqRef.current
    const context = { targetKind, targetId }
    setPreviewBusy(true)
    setPreviewError(null)
    setDraftError(null)
    try {
      const result = await window.writ.autoRules.preview(draftToInput(draft, targetKind, targetId), draft.id)
      if (seq !== previewSeqRef.current || contextRef.current.targetKind !== context.targetKind || contextRef.current.targetId !== context.targetId) return
      setPreview(result)
    } catch (caught) {
      if (seq === previewSeqRef.current) {
        const message = caught instanceof Error ? caught.message : String(caught)
        setPreviewError(message)
      }
    } finally {
      if (seq === previewSeqRef.current) setPreviewBusy(false)
    }
  }

  const save = async (): Promise<void> => {
    if (!draft) return
    const validation = validateDraft(draft)
    if (validation) {
      setDraftError(validation)
      return
    }
    if (draft.enabled && !preview) {
      setDraftError('启用规则前请先点击“预览命中”确认影响范围')
      return
    }
    const seq = ++seqRef.current
    const context = { targetKind, targetId }
    setBusy(true)
    setDraftError(null)
    try {
      const result = await window.writ.autoRules.save(draftToInput(draft, targetKind, targetId), draft.id)
      if (seq !== seqRef.current || contextRef.current.targetKind !== context.targetKind || contextRef.current.targetId !== context.targetId) return
      setRules((current) => {
        const rest = current.filter((rule) => rule.id !== result.rule.id)
        return [...rest, result.rule]
      })
      try {
        const all = await window.writ.autoRules.list()
        if (seq === seqRef.current) setRules(all.filter(matchesTarget))
      } catch {
        // Keep local rule list; refresh later.
      }
      setDraft(null)
      setPreview(null)
      setWarnings(result.warnings)
      if (result.warnings.length) notify(result.warnings.join('；'), 'warning')
      else notify('自动规则已保存并应用', 'success')
      await refreshAfterApply()
    } catch (caught) {
      if (seq === seqRef.current) {
        const message = caught instanceof Error ? caught.message : String(caught)
        setDraftError(message)
        notify(message, 'error')
      }
    } finally {
      if (seq === seqRef.current) setBusy(false)
    }
  }

  const remove = async (rule: AutoInjectionRule): Promise<void> => {
    if (!window.confirm(`删除规则“${rule.name}”？只会移除该规则自动加入的技能，保留手动加入项。`)) return
    const seq = ++seqRef.current
    setBusy(true)
    setError(null)
    try {
      const result = await window.writ.autoRules.remove(rule.id)
      if (seq !== seqRef.current) return
      setRules((current) => current.filter((item) => item.id !== rule.id))
      setWarnings(result.warnings)
      if (result.warnings.length) notify(result.warnings.join('；'), 'warning')
      else notify('已删除规则并移除其自动加入项', 'success')
      await refreshAfterApply()
    } catch (caught) {
      if (seq === seqRef.current) {
        const message = caught instanceof Error ? caught.message : String(caught)
        setError(message)
        notify(message, 'error')
      }
    } finally {
      if (seq === seqRef.current) setBusy(false)
    }
  }

  const resetExclusions = async (rule: AutoInjectionRule): Promise<void> => {
    if (!window.confirm(`清除规则“${rule.name}”的 ${rule.excludedSkillIds.length} 个手动豁免，并按当前条件重新应用？`)) return
    const seq = ++seqRef.current
    setBusy(true)
    try {
      const result = await window.writ.autoRules.resetExclusions(rule.id)
      if (seq !== seqRef.current) return
      setWarnings(result.warnings)
      notify(result.warnings.length ? result.warnings.join('；') : '已清除豁免并重新应用规则', result.warnings.length ? 'warning' : 'success')
      await load()
      await refreshAfterApply()
    } catch (caught) {
      if (seq === seqRef.current) notify(caught instanceof Error ? caught.message : String(caught), 'error')
    } finally {
      if (seq === seqRef.current) setBusy(false)
    }
  }

  const reconcileNow = async (): Promise<void> => {
    const seq = ++seqRef.current
    setBusy(true)
    setError(null)
    try {
      const result = await window.writ.autoRules.reconcile()
      if (seq !== seqRef.current) return
      setWarnings(result.warnings)
      if (result.warnings.length) notify(result.warnings.join('；'), 'warning')
      else notify('已按当前分类与使用情况重算规则', 'success')
      await load()
      await refreshAfterApply()
    } catch (caught) {
      if (seq === seqRef.current) {
        const message = caught instanceof Error ? caught.message : String(caught)
        setError(message)
        notify(message, 'error')
      }
    } finally {
      if (seq === seqRef.current) setBusy(false)
    }
  }

  const domainOptions = useMemo(
    () => [...new Set([...SKILL_DOMAIN_VOCABULARY, ...(draft?.domains ?? [])])].filter((domain) => !draft?.domains.includes(domain)),
    [draft?.domains]
  )

  return (
    <div className="panel auto-rules-panel">
      <div className="panel-header">
        <div>
          <div className="panel-title flex items-center gap-1.5">
            <ShieldCheck size={14} /> {title ?? '自动启用 / 注入规则'}
          </div>
          <div className="panel-subtitle">
            按分级、方向或等级自动把技能加入{targetKind === 'default' ? '默认注入集合' : '项目激活列表'}；规则默认不启用，需先预览再保存。只自动加入、不删除手动加入项；手动移出会记为豁免；不会自动重启 OpenCode。
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="ghost" onClick={() => void load()} loading={loading}>
            <RefreshCw /> 刷新
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void reconcileNow()} loading={busy} disabled={!rules.length && !loading}>
            <Play /> 立即重算
          </Button>
          <Button size="sm" variant="primary" onClick={() => openEditor()} disabled={!targetId && targetKind === 'project'}>
            <Plus /> 新建规则
          </Button>
        </div>
      </div>
      <div className="panel-body flex flex-col gap-3">
        {error ? <Callout tone="warning">{error}</Callout> : null}
        {warnings.length ? (
          <Callout tone="warning">
            {warnings.map((warning, index) => (
              <div key={`${warning}-${index}`}>{warning}</div>
            ))}
          </Callout>
        ) : null}
        {loading && !rules.length ? (
          <div className="flex items-center gap-2 text-[12px] text-[var(--muted)]">
            <Spinner /> 正在读取自动规则…
          </div>
        ) : null}
        {!loading && !rules.length ? (
          <div className="text-[12px] text-[var(--muted)]">
            还没有规则。新建规则后可先预览会命中哪些技能，再保存；应用失败不会影响技能本身。
          </div>
        ) : null}
        {rules.map((rule) => (
          <div key={rule.id} className="auto-rule-row">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[12px] font-[650]">{rule.name}</span>
                <Badge tone={rule.enabled ? 'green' : 'slate'}>{rule.enabled ? '已启用' : '已停用'}</Badge>
                {rule.appliedSkillIds.length ? (
                  <Badge tone="slate">已登记 {rule.appliedSkillIds.length}</Badge>
                ) : null}
                {rule.excludedSkillIds.length ? (
                  <Badge tone="amber">手动豁免 {rule.excludedSkillIds.length}</Badge>
                ) : null}
              </div>
              <div className="mt-1 flex flex-wrap gap-1.5 text-[10px] text-[var(--muted)]">
                {ruleConditionsSummary(rule.conditions).map((part) => (
                  <span key={part} className="pavilion-mini-tag">
                    {part}
                  </span>
                ))}
              </div>
              {rule.appliedSkillIds.length ? (
                <div className="mt-1 truncate text-[10px] text-[var(--muted-2)]" title={rule.appliedSkillIds.join('、')}>
                  已登记：{rule.appliedSkillIds.join('、')}
                </div>
              ) : null}
              {rule.excludedSkillIds.length ? (
                <div className="mt-1 truncate text-[10px] text-[var(--muted-2)]" title={rule.excludedSkillIds.join('、')}>
                  手动豁免：{rule.excludedSkillIds.join('、')}
                </div>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-1">
              <Button size="sm" variant="ghost" onClick={() => openEditor(rule)} disabled={busy}>
                <Pencil /> 编辑
              </Button>
              {rule.excludedSkillIds.length ? (
                <Button size="sm" variant="ghost" onClick={() => void resetExclusions(rule)} disabled={busy}>
                  <RotateCcw /> 清除豁免
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" onClick={() => void remove(rule)} disabled={busy}>
                <Trash2 /> 删除
              </Button>
            </div>
          </div>
        ))}
      </div>

      <Modal
        open={Boolean(draft)}
        title={draft?.id ? '编辑自动规则' : '新建自动规则'}
        subtitle={
          targetKind === 'default'
            ? '目标：默认注入集合（未托管项目）'
            : `目标：项目激活列表${targetId ? `（${targetId}）` : ''}`
        }
        wide
        onClose={() => {
          if (!busy && !previewBusy) {
            setDraft(null)
            setPreview(null)
            setPreviewError(null)
            setDraftError(null)
          }
        }}
        footer={
          <>
            <Button
              variant="ghost"
              disabled={busy || previewBusy}
              onClick={() => {
                setDraft(null)
                setPreview(null)
                setPreviewError(null)
                setDraftError(null)
              }}
            >
              取消
            </Button>
            <Button variant="default" onClick={() => void runPreview()} loading={previewBusy} disabled={busy}>
              <Play /> 预览命中
            </Button>
            <Button
              variant="primary"
              onClick={() => void save()}
              loading={busy}
              disabled={previewBusy || (Boolean(draft?.enabled) && !preview)}
            >
              <Save /> 保存并应用
            </Button>
          </>
        }
      >
        {draft ? (
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="规则名称">
                <input
                  className="input"
                  value={draft.name}
                  maxLength={80}
                  onChange={(event) => updateDraft({ name: event.target.value })}
                />
              </Field>
              <Field label="启用状态">
                <label className="flex items-center gap-2 text-[12px]">
                  <input
                    type="checkbox"
                    checked={draft.enabled}
                    onChange={(event) => updateDraft({ enabled: event.target.checked })}
                  />
                  保存后立即启用该规则
                </label>
              </Field>
            </div>

            <div>
              <div className="text-[11px] text-[var(--muted)]">主范围（可多选；留空不限）</div>
              <div className="tier-picker mt-1">
                {SKILL_TIER_CHARS.map((char) => (
                  <button
                    key={char}
                    type="button"
                    className={`tier-pick ${draft.primary.includes(char) ? 'active' : ''}`}
                    onClick={() => toggleTierList('primary', char)}
                  >
                    <span className="tier-pick-char">{char}</span>
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="text-[11px] text-[var(--muted)]">次字/内核（可多选；要求技能带双字分级）</div>
              <div className="tier-picker mt-1">
                {SKILL_TIER_CHARS.map((char) => (
                  <button
                    key={char}
                    type="button"
                    className={`tier-pick ${draft.inner.includes(char) ? 'active' : ''}`}
                    onClick={() => toggleTierList('inner', char)}
                  >
                    <span className="tier-pick-char">{char}</span>
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="text-[11px] text-[var(--muted)]">方向（命中任一即可）</div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                {draft.domains.map((domain) => (
                  <span key={domain} className="domain-chip">
                    {domain}
                    <button type="button" aria-label={`移除方向 ${domain}`} onClick={() => updateDraft({ domains: draft.domains.filter((item) => item !== domain) })}>
                      <X size={10} />
                    </button>
                  </span>
                ))}
                <select
                  className="select max-w-[170px]"
                  value=""
                  disabled={draft.domains.length >= 20}
                  aria-label="添加方向条件"
                  onChange={(event) => {
                    addDomain(event.target.value)
                    event.target.value = ''
                  }}
                >
                  <option value="">添加方向…</option>
                  {domainOptions.map((domain) => (
                    <option key={domain} value={domain}>
                      {domain}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <div className="text-[11px] text-[var(--muted)]">场景（命中任一即可）</div>
              <div className="scenario-options mt-1">
                {SKILL_SCENARIOS.map((scenario) => (
                  <button
                    key={scenario}
                    type="button"
                    className={`chip ${draft.scenarios.includes(scenario) ? 'active' : ''}`}
                    aria-pressed={draft.scenarios.includes(scenario)}
                    onClick={() => toggleScenario(scenario)}
                  >
                    {scenario}
                  </button>
                ))}
              </div>
            </div>

            <Field label="最低等级境界" hint="达到该境界及以上的技能命中；留空不限">
              <select
                className="select max-w-[220px]"
                value={draft.minRealm}
                onChange={(event) => updateDraft({ minRealm: event.target.value })}
              >
                <option value="">不限</option>
                {SKILL_USAGE_REALMS.filter((realm) => realm.key !== 'uninitiated').map((realm) => (
                  <option key={realm.key} value={realm.key}>
                    {realm.label}（≥{realm.minCalls} 次使用）
                  </option>
                ))}
              </select>
            </Field>

            <div className="text-[11px] text-[var(--muted-2)]">
              条件字段之间为“且”关系：例如主范围选“器”、方向选“移动端”，则需同时满足。至少填写一个条件。
            </div>

            {draftError ? <Callout tone="warning">{draftError}</Callout> : null}
            {previewError ? <Callout tone="warning">{previewError}</Callout> : null}
            {preview ? (
              <div className="auto-rule-preview">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="green">命中 {preview.matchedSkills.length} 个技能</Badge>
                  <Badge tone="slate">将加入 {preview.addSkillIds.length}</Badge>
                  <Badge tone="slate">将移除 {preview.removeSkillIds.length}</Badge>
                  <Badge tone="amber">豁免不加入 {preview.suppressedSkillIds.length}</Badge>
                </div>
                {preview.matchedSkills.length ? (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {preview.matchedSkills.map((skill) => (
                      <span key={skill.id} className="pavilion-mini-tag">
                        {skill.name}
                        {skill.tier ? `（${skill.tier}）` : ''}
                      </span>
                    ))}
                  </div>
                ) : (
                  <div className="mt-2 text-[11px] text-[var(--muted)]">当前条件下没有命中技能。</div>
                )}
                {preview.addSkillIds.length ? (
                  <div className="mt-2 text-[11px] text-[var(--muted)]">
                    加入：{preview.addSkillIds.join('、')}
                  </div>
                ) : null}
                {preview.removeSkillIds.length ? (
                  <div className="mt-1 text-[11px] text-[var(--amber-bright)]">
                    移除（规则不再需要）：{preview.removeSkillIds.join('、')}
                  </div>
                ) : null}
                {preview.suppressedSkillIds.length ? (
                  <div className="mt-1 text-[11px] text-[var(--muted)]">
                    手动豁免中：{preview.suppressedSkillIds.join('、')}
                  </div>
                ) : null}
                {preview.warnings.map((warning, index) => (
                  <div key={`${warning}-${index}`} className="mt-2 text-[11px] text-[var(--amber-bright)]">
                    {warning}
                  </div>
                ))}
              </div>
            ) : null}
            {draft.enabled && !preview ? (
              <div className="text-[10px] text-[var(--muted-2)]">
                启用规则前请先点击“预览命中”；预览只读，不会修改任何技能集合。
              </div>
            ) : null}
          </div>
        ) : null}
      </Modal>
    </div>
  )
}

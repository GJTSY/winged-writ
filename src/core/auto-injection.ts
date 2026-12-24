import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  matchesAutoInjectionRule,
  normalizeAutoInjectionConditions,
  normalizeAutoInjectionRuleInput,
  type AutoRuleCandidate
} from '../shared/auto-injection.js'
import type {
  AutoInjectionApplyResult,
  AutoInjectionPreview,
  AutoInjectionRule,
  AutoInjectionRuleConditions,
  AutoInjectionRuleInput,
  AutoInjectionTargetKind,
  SkillSummary
} from '../shared/types.js'
import { loadAppConfig } from './config.js'
import { getAppDb, transaction } from './db.js'
import { AppError } from './errors.js'
import { withAutoInjectionLock, withProjectLock } from './project-lock.js'
import { getProject, updateProject } from './projects.js'
import { scanSkills } from './scanner.js'
import { setDefaultSkillIds } from './skill-injection.js'

interface RuleRow {
  id?: string
  name?: string
  target_kind?: string
  target_id?: string
  enabled?: number | bigint
  conditions_json?: string
  created_at?: number | bigint
  updated_at?: number | bigint
}

interface ApplicationRow {
  rule_id?: string
  target_kind?: string
  target_id?: string
  skill_id?: string
  auto_added?: number | bigint
  applied_at?: number | bigint
}

interface ExclusionRow {
  rule_id?: string
  target_kind?: string
  target_id?: string
  skill_id?: string
  excluded_at?: number | bigint
}

interface StoredApplication {
  ruleId: string
  skillId: string
  autoAdded: boolean
}

interface TargetKey {
  targetKind: AutoInjectionTargetKind
  targetId: string
}

interface TargetPlan {
  target: TargetKey
  currentSkillIds: string[]
  nextSkillIds: string[]
  addSkillIds: string[]
  removeSkillIds: string[]
  appsToDelete: Array<{ ruleId: string; skillId: string }>
  appsToUpsert: Array<{ ruleId: string; skillId: string; autoAdded: boolean }>
  exclusionsToDelete: Array<{ ruleId: string; skillId: string }>
  exclusionsToInsert: Array<{ ruleId: string; skillId: string }>
  suppressedSkillIds: string[]
  matchedIdsByRule: Map<string, Set<string>>
  warnings: string[]
}

interface CandidateInfo {
  id: string
  name: string
  classification?: SkillSummary['classification']
  useEpisodes: number
}

function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  return undefined
}

function targetKey(kind: AutoInjectionTargetKind, id: string): string {
  return `${kind}:${id}`
}

function parseConditions(json: string): AutoInjectionRuleConditions | null {
  try {
    const result = normalizeAutoInjectionConditions(JSON.parse(json) as unknown)
    return result.ok ? result.value : null
  } catch {
    return null
  }
}

function readRuleRows(db: DatabaseSync): RuleRow[] {
  return db
    .prepare(
      `SELECT id, name, target_kind, target_id, enabled, conditions_json, created_at, updated_at
       FROM injection_rules ORDER BY created_at ASC, id ASC`
    )
    .all() as RuleRow[]
}

function readApplicationRows(db: DatabaseSync): ApplicationRow[] {
  return db
    .prepare(
      `SELECT rule_id, target_kind, target_id, skill_id, auto_added, applied_at
       FROM injection_rule_applications`
    )
    .all() as ApplicationRow[]
}

function readExclusionRows(db: DatabaseSync): ExclusionRow[] {
  return db
    .prepare(
      `SELECT rule_id, target_kind, target_id, skill_id, excluded_at
       FROM injection_rule_exclusions`
    )
    .all() as ExclusionRow[]
}

function rowToRule(
  row: RuleRow,
  applications: ApplicationRow[],
  exclusions: ExclusionRow[]
): AutoInjectionRule | null {
  const id = String(row.id ?? '')
  const name = String(row.name ?? '')
  const targetKind = row.target_kind
  if (!id || !name || (targetKind !== 'default' && targetKind !== 'project')) return null
  const conditions = parseConditions(String(row.conditions_json ?? '{}'))
  if (!conditions) return null
  const targetId = targetKind === 'project' ? String(row.target_id ?? '') : ''
  return {
    id,
    name,
    targetKind,
    targetId,
    enabled: Number(row.enabled ?? 0) === 1,
    conditions,
    createdAt: num(row.created_at) ?? 0,
    updatedAt: num(row.updated_at) ?? 0,
    appliedSkillIds: applications
      .filter((app) => app.rule_id === id)
      .map((app) => String(app.skill_id ?? ''))
      .filter(Boolean),
    excludedSkillIds: exclusions
      .filter((item) => item.rule_id === id)
      .map((item) => String(item.skill_id ?? ''))
      .filter(Boolean)
  }
}

function readRulesWithRelations(db: DatabaseSync): AutoInjectionRule[] {
  const apps = readApplicationRows(db)
  const exclusions = readExclusionRows(db)
  return readRuleRows(db)
    .map((row) => rowToRule(row, apps, exclusions))
    .filter((rule): rule is AutoInjectionRule => Boolean(rule))
}

export async function listInjectionRules(): Promise<AutoInjectionRule[]> {
  const db = await getAppDb()
  return readRulesWithRelations(db)
}

export async function getInjectionRule(id: string): Promise<AutoInjectionRule | null> {
  const rules = await listInjectionRules()
  return rules.find((rule) => rule.id === id) ?? null
}

async function normalizeRuleForSave(
  input: unknown,
  existing: AutoInjectionRule | null
): Promise<{
  id: string
  name: string
  targetKind: AutoInjectionTargetKind
  targetId: string
  enabled: boolean
  conditions: AutoInjectionRuleConditions
}> {
  const normalized = normalizeAutoInjectionRuleInput(input)
  if (!normalized.ok) throw new AppError('VALIDATION_ERROR', normalized.message, 400)
  const value: AutoInjectionRuleInput = normalized.value
  let targetId = value.targetId ?? ''
  if (value.targetKind === 'project') {
    const project = await getProject(targetId)
    if (!project) throw new AppError('PROJECT_NOT_FOUND', `规则目标项目不存在：${targetId}`, 404)
    targetId = project.id
  } else {
    targetId = ''
  }
  if (existing && (existing.targetKind !== value.targetKind || existing.targetId !== targetId)) {
    throw new AppError('VALIDATION_ERROR', '已有规则不能更改目标，请新建规则', 400)
  }
  return {
    id: existing?.id ?? randomUUID(),
    name: value.name,
    targetKind: value.targetKind,
    targetId,
    enabled: value.enabled === true,
    conditions: value.conditions
  }
}

/** 只写规则表；调用方负责重算。上层保存请用 saveInjectionRuleWithApply。 */
export async function saveInjectionRuleRecord(input: unknown, existingId?: string): Promise<AutoInjectionRule> {
  const db = await getAppDb()
  const existing = existingId ? (await getInjectionRule(existingId)) : null
  if (existingId && !existing) throw new AppError('RULE_NOT_FOUND', '规则不存在', 404)
  const value = await normalizeRuleForSave(input, existing)
  const now = Date.now()
  if (existing) {
    db.prepare(
      `UPDATE injection_rules
       SET name = ?, enabled = ?, conditions_json = ?, updated_at = ?
       WHERE id = ?`
    ).run(value.name, value.enabled ? 1 : 0, JSON.stringify(value.conditions), now, existing.id)
  } else {
    db.prepare(
      `INSERT INTO injection_rules
         (id, name, target_kind, target_id, enabled, conditions_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(value.id, value.name, value.targetKind, value.targetId, value.enabled ? 1 : 0, JSON.stringify(value.conditions), now, now)
  }
  const saved = await getInjectionRule(value.id)
  if (!saved) throw new AppError('RULE_NOT_FOUND', '规则保存后无法读取', 500)
  return saved
}

function loadEpisodeCounts(db: DatabaseSync): Map<string, number> {
  const counts = new Map<string, number>()
  const sourceRow = db
    .prepare('SELECT id FROM usage_sources ORDER BY last_scan_finished_at DESC, id ASC LIMIT 1')
    .get() as { id?: number | bigint } | undefined
  const sourceId = sourceRow ? num(sourceRow.id) : undefined
  if (sourceId !== undefined) {
    const rows = db
      .prepare(
        `SELECT skill_id, COUNT(*) AS count FROM usage_episodes
         WHERE source_id = ? AND kind = 'use' GROUP BY skill_id`
      )
      .all(sourceId) as Array<{ skill_id?: string; count?: number | bigint }>
    for (const row of rows) {
      const skillId = String(row.skill_id ?? '')
      const count = num(row.count) ?? 0
      if (skillId && count) counts.set(skillId, count)
    }
  }
  if (!counts.size) {
    const rows = db
      .prepare('SELECT skill_id, COUNT(*) AS count FROM usage_events GROUP BY skill_id')
      .all() as Array<{ skill_id?: string; count?: number | bigint }>
    for (const row of rows) {
      const skillId = String(row.skill_id ?? '')
      const count = num(row.count) ?? 0
      if (skillId && count) counts.set(skillId, count)
    }
  }
  return counts
}

async function loadCandidates(db: DatabaseSync): Promise<{ byId: Map<string, CandidateInfo[]>; list: CandidateInfo[] }> {
  const scan = await scanSkills({ includeBuiltins: true, queryOpencode: false })
  const counts = loadEpisodeCounts(db)
  const byId = new Map<string, CandidateInfo[]>()
  const list: CandidateInfo[] = []
  for (const skill of scan.skills) {
    if (skill.shadowed || skill.available === false) continue
    const candidate: CandidateInfo = {
      id: skill.id,
      name: skill.name || skill.id,
      classification: skill.classification,
      useEpisodes: counts.get(skill.id) ?? 0
    }
    list.push(candidate)
    const bucket = byId.get(candidate.id) ?? []
    bucket.push(candidate)
    byId.set(candidate.id, bucket)
  }
  return { byId, list }
}

function matchedSkillIds(
  rule: AutoInjectionRule,
  candidatesById: Map<string, CandidateInfo[]>
): Set<string> {
  const matched = new Set<string>()
  for (const [id, candidates] of candidatesById) {
    const candidate: AutoRuleCandidate = {
      classification: candidates[0]?.classification,
      useEpisodes: candidates[0]?.useEpisodes ?? 0
    }
    if (matchesAutoInjectionRule(rule.conditions, candidate)) {
      matched.add(id)
      continue
    }
    // 同一 ID 可能来自不同 owner（不同项目分类不同）；任一可用定义命中即视为命中。
    if (
      candidates.length > 1 &&
      candidates.slice(1).some((item) =>
        matchesAutoInjectionRule(rule.conditions, {
          classification: item.classification,
          useEpisodes: item.useEpisodes
        })
      )
    ) {
      matched.add(id)
    }
  }
  return matched
}

function buildPlanForTarget(
  target: TargetKey,
  rules: AutoInjectionRule[],
  applications: ApplicationRow[],
  exclusions: ExclusionRow[],
  currentSkillIds: string[],
  candidatesById: Map<string, CandidateInfo[]>,
  options: { projectWarning?: string } = {}
): TargetPlan {
  const warnings: string[] = []
  if (options.projectWarning) warnings.push(options.projectWarning)
  const normalizedCurrent = [...new Set(currentSkillIds.map((id) => id.trim()).filter(Boolean))]
  const currentSet = new Set(normalizedCurrent)
  const targetApps = applications
    .filter(
      (app) =>
        app.target_kind === target.targetKind &&
        String(app.target_id ?? '') === target.targetId
    )
    .map((app) => ({
      ruleId: String(app.rule_id ?? ''),
      skillId: String(app.skill_id ?? ''),
      autoAdded: Number(app.auto_added ?? 0) === 1
    }))
    .filter((app) => app.ruleId && app.skillId)
  const targetExclusions = exclusions
    .filter(
      (item) =>
        item.target_kind === target.targetKind &&
        String(item.target_id ?? '') === target.targetId
    )
    .map((item) => ({ ruleId: String(item.rule_id ?? ''), skillId: String(item.skill_id ?? '') }))
    .filter((item) => item.ruleId && item.skillId)

  const rulesForTarget = rules.filter(
    (rule) => rule.targetKind === target.targetKind && rule.targetId === target.targetId
  )
  const enabledRules = rulesForTarget.filter((rule) => rule.enabled)
  const enabledRuleIds = new Set(enabledRules.map((rule) => rule.id))
  const appsToDelete: Array<{ ruleId: string; skillId: string }> = []
  const appsToUpsert: Array<{ ruleId: string; skillId: string; autoAdded: boolean }> = []
  const exclusionsToDelete: Array<{ ruleId: string; skillId: string }> = []
  const exclusionsToInsert: Array<{ ruleId: string; skillId: string }> = []
  const matchedIdsByRule = new Map<string, Set<string>>()
  const suppressedSkillIds: string[] = []
  const removalCandidates = new Set<string>()
  const protectedByRule = new Set<string>()
  const additions = new Set<string>()
  const appKey = (ruleId: string, skillId: string): string => `${ruleId}\u0000${skillId}`
  const appMap = new Map<string, { autoAdded: boolean }>()
  for (const app of targetApps) appMap.set(appKey(app.ruleId, app.skillId), { autoAdded: app.autoAdded })
  const exclusionMap = new Map<string, Set<string>>()
  for (const item of targetExclusions) {
    const set = exclusionMap.get(item.ruleId) ?? new Set<string>()
    set.add(item.skillId)
    exclusionMap.set(item.ruleId, set)
  }

  for (const rule of enabledRules) {
    const matched = matchedSkillIds(rule, candidatesById)
    matchedIdsByRule.set(rule.id, matched)
    const ruleExclusions = exclusionMap.get(rule.id) ?? new Set<string>()
    for (const id of matched) {
      const hasApp = appMap.has(appKey(rule.id, id))
      const excluded = ruleExclusions.has(id)
      if (excluded) {
        if (currentSet.has(id)) {
          exclusionsToDelete.push({ ruleId: rule.id, skillId: id })
          if (!hasApp) {
            appsToUpsert.push({ ruleId: rule.id, skillId: id, autoAdded: false })
            appMap.set(appKey(rule.id, id), { autoAdded: false })
          }
          protectedByRule.add(id)
        } else {
          if (hasApp) {
            appsToDelete.push({ ruleId: rule.id, skillId: id })
            appMap.delete(appKey(rule.id, id))
          }
          if (!suppressedSkillIds.includes(id)) suppressedSkillIds.push(id)
        }
        continue
      }
      protectedByRule.add(id)
      if (hasApp) {
        if (currentSet.has(id)) continue
        // 上次已登记但当前目标里没有：视为用户手动移出，记录豁免而不是强行加回。
        appsToDelete.push({ ruleId: rule.id, skillId: id })
        appMap.delete(appKey(rule.id, id))
        exclusionsToInsert.push({ ruleId: rule.id, skillId: id })
        if (!suppressedSkillIds.includes(id)) suppressedSkillIds.push(id)
        removalCandidates.delete(id)
      } else if (currentSet.has(id)) {
        appsToUpsert.push({ ruleId: rule.id, skillId: id, autoAdded: false })
        appMap.set(appKey(rule.id, id), { autoAdded: false })
      } else {
        appsToUpsert.push({ ruleId: rule.id, skillId: id, autoAdded: true })
        appMap.set(appKey(rule.id, id), { autoAdded: true })
        additions.add(id)
      }
    }
  }

  // 清理已停用/已删除/已不匹配规则的登记；规则的自动加入项在不再被任何启用规则需要时移除。
  for (const app of targetApps) {
    if (!enabledRuleIds.has(app.ruleId)) {
      appsToDelete.push({ ruleId: app.ruleId, skillId: app.skillId })
      if (app.autoAdded) removalCandidates.add(app.skillId)
      continue
    }
    const matched = matchedIdsByRule.get(app.ruleId)
    if (matched && !matched.has(app.skillId)) {
      appsToDelete.push({ ruleId: app.ruleId, skillId: app.skillId })
      if (app.autoAdded) removalCandidates.add(app.skillId)
    }
  }
  const appsDeleteKeys = new Set(appsToDelete.map((item) => appKey(item.ruleId, item.skillId)))
  const uniqueAppsToDelete = [...new Map(appsToDelete.map((item) => [appKey(item.ruleId, item.skillId), item])).values()]

  const removeSkillIds: string[] = []
  for (const id of removalCandidates) {
    if (!currentSet.has(id)) continue
    if (protectedByRule.has(id)) continue
    removeSkillIds.push(id)
  }
  const removeSet = new Set(removeSkillIds)
  const addSkillIds = [...additions].filter((id) => !currentSet.has(id) && !removeSet.has(id))
  const nextSkillIds = [
    ...normalizedCurrent.filter((id) => !removeSet.has(id)),
    ...addSkillIds
  ]
  const uniqueUpserts = [...new Map(appsToUpsert.map((item) => [appKey(item.ruleId, item.skillId), item])).values()].filter(
    (item) => !appsDeleteKeys.has(appKey(item.ruleId, item.skillId))
  )
  const uniqueExclusionsInsert = [
    ...new Map(exclusionsToInsert.map((item) => [appKey(item.ruleId, item.skillId), item])).values()
  ]
  const uniqueExclusionsDelete = [
    ...new Map(exclusionsToDelete.map((item) => [appKey(item.ruleId, item.skillId), item])).values()
  ].filter((item) => !uniqueExclusionsInsert.some((next) => next.ruleId === item.ruleId && next.skillId === item.skillId))

  return {
    target,
    currentSkillIds: normalizedCurrent,
    nextSkillIds,
    addSkillIds,
    removeSkillIds,
    appsToDelete: uniqueAppsToDelete,
    appsToUpsert: uniqueUpserts,
    exclusionsToDelete: uniqueExclusionsDelete,
    exclusionsToInsert: uniqueExclusionsInsert,
    suppressedSkillIds,
    matchedIdsByRule,
    warnings
  }
}

function persistPlan(db: DatabaseSync, plan: TargetPlan): void {
  if (
    !plan.appsToDelete.length &&
    !plan.appsToUpsert.length &&
    !plan.exclusionsToDelete.length &&
    !plan.exclusionsToInsert.length
  ) {
    return
  }
  const now = Date.now()
  transaction(db, () => {
    const deleteApp = db.prepare(
      `DELETE FROM injection_rule_applications
       WHERE rule_id = ? AND target_kind = ? AND target_id = ? AND skill_id = ?`
    )
    for (const item of plan.appsToDelete) {
      deleteApp.run(item.ruleId, plan.target.targetKind, plan.target.targetId, item.skillId)
    }
    const upsertApp = db.prepare(
      `INSERT INTO injection_rule_applications
         (rule_id, target_kind, target_id, skill_id, auto_added, applied_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(rule_id, target_kind, target_id, skill_id) DO UPDATE SET
         auto_added = excluded.auto_added`
    )
    for (const item of plan.appsToUpsert) {
      upsertApp.run(item.ruleId, plan.target.targetKind, plan.target.targetId, item.skillId, item.autoAdded ? 1 : 0, now)
    }
    const deleteExclusion = db.prepare(
      `DELETE FROM injection_rule_exclusions
       WHERE rule_id = ? AND target_kind = ? AND target_id = ? AND skill_id = ?`
    )
    for (const item of plan.exclusionsToDelete) {
      deleteExclusion.run(item.ruleId, plan.target.targetKind, plan.target.targetId, item.skillId)
    }
    const insertExclusion = db.prepare(
      `INSERT INTO injection_rule_exclusions
         (rule_id, target_kind, target_id, skill_id, excluded_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(rule_id, target_kind, target_id, skill_id) DO NOTHING`
    )
    for (const item of plan.exclusionsToInsert) {
      insertExclusion.run(item.ruleId, plan.target.targetKind, plan.target.targetId, item.skillId, now)
    }
  })
}

function writeAutoRuleMeta(db: DatabaseSync, key: string, value: string | null): void {
  try {
    if (value === null) {
      db.prepare('DELETE FROM meta WHERE key = ?').run(key)
    } else {
      db.prepare(
        `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).run(key, value, Date.now())
    }
  } catch {
    // Diagnostics only.
  }
}

async function applyPlanToTarget(plan: TargetPlan, db: DatabaseSync): Promise<AutoInjectionApplyResult> {
  const warnings = [...plan.warnings]
  const changed = plan.nextSkillIds.join('\u0000') !== plan.currentSkillIds.join('\u0000')
  if (plan.target.targetKind === 'project') {
    await withProjectLock(plan.target.targetId, async () => {
      const latest = await getProject(plan.target.targetId)
      if (!latest) throw new AppError('PROJECT_NOT_FOUND', `规则目标项目不存在：${plan.target.targetId}`, 404)
      // 锁内重读并补算一次，避免覆盖用户在锁外刚改的 activeSkillIds。
      const latestCurrent = latest.activeSkillIds ?? []
      if (latestCurrent.join('\u0000') !== plan.currentSkillIds.join('\u0000')) {
        const refreshedPlan = buildPlanForTarget(
          plan.target,
          readRulesWithRelations(db),
          readApplicationRows(db),
          readExclusionRows(db),
          latestCurrent,
          (await loadCandidates(db)).byId,
          { projectWarning: plan.warnings[0] }
        )
        const refreshedChanged =
          refreshedPlan.nextSkillIds.join('\u0000') !== refreshedPlan.currentSkillIds.join('\u0000')
        if (refreshedChanged) {
          await updateProject(latest.id, { activeSkillIds: refreshedPlan.nextSkillIds })
        }
        persistPlan(db, refreshedPlan)
        plan.currentSkillIds = refreshedPlan.currentSkillIds
        plan.nextSkillIds = refreshedPlan.nextSkillIds
        plan.addSkillIds = refreshedPlan.addSkillIds
        plan.removeSkillIds = refreshedPlan.removeSkillIds
        return
      }
      if (changed) {
        await updateProject(latest.id, { activeSkillIds: plan.nextSkillIds })
      }
      persistPlan(db, plan)
    })
  } else {
    let committed = false
    let lastConflict: unknown
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const config = await loadAppConfig()
      const current = [...new Set(config.injection.defaultSkillIds)]
      const planForCurrent =
        attempt === 0 && current.join('\u0000') === plan.currentSkillIds.join('\u0000')
          ? plan
          : buildPlanForTarget(
              plan.target,
              readRulesWithRelations(db),
              readApplicationRows(db),
              readExclusionRows(db),
              current,
              (await loadCandidates(db)).byId,
              { projectWarning: plan.warnings[0] }
            )
      const shouldChange =
        planForCurrent.nextSkillIds.join('\u0000') !== planForCurrent.currentSkillIds.join('\u0000')
      try {
        if (shouldChange) {
          await setDefaultSkillIds(planForCurrent.nextSkillIds, { expectedDefaultSkillIds: current })
        }
        persistPlan(db, planForCurrent)
        plan.currentSkillIds = planForCurrent.currentSkillIds
        plan.nextSkillIds = planForCurrent.nextSkillIds
        plan.addSkillIds = planForCurrent.addSkillIds
        plan.removeSkillIds = planForCurrent.removeSkillIds
        committed = true
        break
      } catch (error) {
        const code = error instanceof AppError ? error.code : ''
        if (code === 'DEFAULT_SKILLS_CONFLICT' && attempt < 2) {
          lastConflict = error
          continue
        }
        throw error
      }
    }
    if (!committed) throw lastConflict ?? new AppError('DEFAULT_SKILLS_CONFLICT', '默认技能集合并发冲突，请重试', 409)
  }
  if (warnings.length) writeAutoRuleMeta(db, 'autoInjection.lastError', warnings.join('；'))
  return {
    ruleId: '',
    targetKind: plan.target.targetKind,
    targetId: plan.target.targetId,
    targetSkillIds: plan.nextSkillIds,
    added: plan.addSkillIds,
    removed: plan.removeSkillIds,
    warnings
  }
}

async function reconcileAutoInjectionRulesLocked(reason: string): Promise<AutoInjectionApplyResult[]> {
  const db = await getAppDb()
  const rules = readRulesWithRelations(db)
  const applications = readApplicationRows(db)
  const exclusions = readExclusionRows(db)
  if (!rules.length && !applications.length) {
    writeAutoRuleMeta(db, 'autoInjection.lastError', null)
    return []
  }
  const targets = new Map<string, TargetKey>()
  const addTarget = (kind: string, id: string): void => {
    if (kind !== 'default' && kind !== 'project') return
    const normalizedId = kind === 'project' ? id : ''
    targets.set(targetKey(kind, normalizedId), { targetKind: kind, targetId: normalizedId })
  }
  for (const rule of rules) addTarget(rule.targetKind, rule.targetId ?? '')
  for (const app of applications) addTarget(String(app.target_kind ?? ''), String(app.target_id ?? ''))
  for (const item of exclusions) addTarget(String(item.target_kind ?? ''), String(item.target_id ?? ''))
  const { byId } = await loadCandidates(db)
  const results: AutoInjectionApplyResult[] = []
  const errors: string[] = []
  for (const target of targets.values()) {
    let currentSkillIds: string[] = []
    let projectWarning: string | undefined
    if (target.targetKind === 'project') {
      const project = await getProject(target.targetId).catch(() => null)
      if (!project) {
        errors.push(`规则目标项目不存在：${target.targetId}`)
        continue
      }
      if (!project.syncEnabled) {
        projectWarning = `项目「${project.name}」已关闭注入管理同步，跳过自动规则应用`
      }
      currentSkillIds = project.activeSkillIds ?? []
    } else {
      const config = await loadAppConfig()
      currentSkillIds = [...new Set(config.injection.defaultSkillIds)]
    }
    const plan = buildPlanForTarget(
      target,
      rules,
      applications,
      exclusions,
      currentSkillIds,
      byId,
      { projectWarning }
    )
    if (projectWarning) {
      // 关闭同步的项目不自动改动 activeSkillIds。
      plan.nextSkillIds = plan.currentSkillIds
      plan.addSkillIds = []
      plan.removeSkillIds = []
      plan.appsToDelete = []
      plan.appsToUpsert = []
      plan.exclusionsToDelete = []
      plan.exclusionsToInsert = []
    }
    try {
      const applied = await applyPlanToTarget(plan, db)
      applied.warnings = [...plan.warnings]
      results.push(applied)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push(message)
      results.push({
        ruleId: '',
        targetKind: target.targetKind,
        targetId: target.targetId,
        targetSkillIds: currentSkillIds,
        added: [],
        removed: [],
        warnings: [message]
      })
    }
  }
  const now = Date.now()
  writeAutoRuleMeta(db, 'autoInjection.lastRunAt', JSON.stringify({ at: now, reason }))
  if (errors.length) writeAutoRuleMeta(db, 'autoInjection.lastError', errors.join('；'))
  else writeAutoRuleMeta(db, 'autoInjection.lastError', null)
  return results
}

/** 重算全部启用/停用规则并应用到目标；失败按目标收集警告，不自动重启 OpenCode。 */
export async function reconcileAutoInjectionRules(reason = 'manual'): Promise<AutoInjectionApplyResult[]> {
  return withAutoInjectionLock(() => reconcileAutoInjectionRulesLocked(reason))
}

export async function saveInjectionRuleWithApply(
  input: unknown,
  existingId?: string
): Promise<{ rule: AutoInjectionRule; results: AutoInjectionApplyResult[]; warnings: string[] }> {
  return withAutoInjectionLock(async () => {
    const rule = await saveInjectionRuleRecord(input, existingId)
    const results = await reconcileAutoInjectionRulesLocked('rule-save')
    const warnings = results.flatMap((item) => item.warnings)
    return { rule, results, warnings }
  })
}

export async function deleteInjectionRuleWithApply(id: string): Promise<{ results: AutoInjectionApplyResult[]; warnings: string[] }> {
  return withAutoInjectionLock(async () => {
    const existing = await getInjectionRule(id)
    if (!existing) throw new AppError('RULE_NOT_FOUND', '规则不存在', 404)
    const db = await getAppDb()
    // 先停用并重算，移除该规则自动加入的项；成功后再删除规则本身（豁免随外键级联清除）。
    db.prepare('UPDATE injection_rules SET enabled = 0, updated_at = ? WHERE id = ?').run(Date.now(), id)
    const results = await reconcileAutoInjectionRulesLocked('rule-delete')
    db.prepare('DELETE FROM injection_rules WHERE id = ?').run(id)
    const warnings = results.flatMap((item) => item.warnings)
    return { results, warnings }
  })
}

export async function resetInjectionRuleExclusions(id: string): Promise<{ results: AutoInjectionApplyResult[]; warnings: string[] }> {
  return withAutoInjectionLock(async () => {
    const existing = await getInjectionRule(id)
    if (!existing) throw new AppError('RULE_NOT_FOUND', '规则不存在', 404)
    const db = await getAppDb()
    db.prepare('DELETE FROM injection_rule_exclusions WHERE rule_id = ?').run(id)
    const results = await reconcileAutoInjectionRulesLocked('rule-reset-exclusions')
    const warnings = results.flatMap((item) => item.warnings)
    return { results, warnings }
  })
}

/** 只读预览：不写规则表/目标集合/登记表。 */
export async function previewInjectionRule(input: unknown, existingId?: string): Promise<AutoInjectionPreview> {
  const db = await getAppDb()
  const existing = existingId ? (await getInjectionRule(existingId)) : null
  if (existingId && !existing) throw new AppError('RULE_NOT_FOUND', '规则不存在', 404)
  const value = await normalizeRuleForSave(input, existing)
  const draft: AutoInjectionRule = {
    id: existing?.id ?? '__draft__',
    name: value.name,
    targetKind: value.targetKind,
    targetId: value.targetId ?? '',
    enabled: value.enabled,
    conditions: value.conditions,
    createdAt: existing?.createdAt ?? Date.now(),
    updatedAt: existing?.updatedAt ?? Date.now(),
    appliedSkillIds: existing?.appliedSkillIds ?? [],
    excludedSkillIds: existing?.excludedSkillIds ?? []
  }
  const rules = readRulesWithRelations(db).filter((rule) => rule.id !== draft.id)
  rules.push(draft)
  const applications = readApplicationRows(db)
  const exclusions = readExclusionRows(db)
  const { byId, list } = await loadCandidates(db)
  const target: TargetKey = { targetKind: draft.targetKind, targetId: value.targetId ?? '' }
  let currentSkillIds: string[] = []
  let projectWarning: string | undefined
  if (target.targetKind === 'project') {
    const project = await getProject(target.targetId)
    if (!project) throw new AppError('PROJECT_NOT_FOUND', `规则目标项目不存在：${target.targetId}`, 404)
    currentSkillIds = project.activeSkillIds ?? []
    if (!project.syncEnabled) projectWarning = `项目「${project.name}」已关闭注入管理同步，保存后不会应用`
  } else {
    const config = await loadAppConfig()
    currentSkillIds = [...new Set(config.injection.defaultSkillIds)]
  }
  const plan = buildPlanForTarget(target, rules, applications, exclusions, currentSkillIds, byId, {
    projectWarning
  })
  const matched = plan.matchedIdsByRule.get(draft.id) ?? new Set<string>()
  const firstById = new Map(list.map((item) => [item.id, item]))
  return {
    rule: draft,
    matchedSkills: [...matched]
      .map((id) => {
        const candidate = firstById.get(id)
        return {
          id,
          name: candidate?.name ?? id,
          ...(candidate?.classification?.tier ? { tier: candidate.classification.tier } : {})
        }
      })
      .sort((a, b) => a.id.localeCompare(b.id)),
    currentSkillIds: plan.currentSkillIds,
    nextSkillIds: plan.nextSkillIds,
    addSkillIds: plan.addSkillIds,
    removeSkillIds: plan.removeSkillIds,
    suppressedSkillIds: plan.suppressedSkillIds,
    warnings: plan.warnings
  }
}

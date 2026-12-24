import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  SKILL_CLASSIFICATION_RULE_VERSION,
  SKILL_SCENARIOS,
  normalizeSkillClassificationPatch,
  normalizeSkillTier,
  type SkillClassification,
  type SkillClassificationOrigin,
  type SkillClassificationPatch,
  type SkillScenario
} from '../shared/skill-classification.js'
import type { SkillDetail, SkillSummary } from '../shared/types.js'
import { getAppDb, transaction } from './db.js'
import { AppError } from './errors.js'
import { isSubPath } from './paths.js'
import { findProjectRegistration, listProjects } from './projects.js'

export type SkillClassificationOwnerKind = 'global' | 'project' | 'builtin' | 'mcp' | 'plugin'

export interface SkillClassificationIdentity {
  ownerKind: SkillClassificationOwnerKind
  ownerId: string
  skillId: string
}

export interface StoredSkillClassification {
  classification: SkillClassification
  contentHash: string | null
  classifiedAt: number
}

export interface SkillClassificationWriteOptions {
  origin: SkillClassificationOrigin
  contentHash?: string | null
  ruleVersion?: number
}

export interface SkillClassificationWriteResult {
  classification: SkillClassification
  skipped: boolean
}

export interface SkillClassificationContext {
  projectPath?: string
}

interface ClassificationRow {
  owner_kind: string
  owner_id: string
  skill_id: string
  tier: string
  domains_json: string
  scenarios_json: string
  origin: string
  content_hash: string | null
  rule_version: number
  classified_at: number
  updated_at: number
}

function identityKey(identity: SkillClassificationIdentity): string {
  return JSON.stringify([identity.ownerKind, identity.ownerId, identity.skillId])
}

function cloneClassification(classification: SkillClassification): SkillClassification {
  return {
    ...classification,
    domains: [...classification.domains],
    scenarios: [...classification.scenarios]
  }
}

function parseJsonArray(value: string): unknown[] {
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function rowToStored(row: ClassificationRow): StoredSkillClassification | null {
  const tier = normalizeSkillTier(row.tier)
  if (!tier) return null
  const allowedScenarios = new Set<string>(SKILL_SCENARIOS)
  const domains = parseJsonArray(row.domains_json)
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item, index, list) => item.length > 0 && list.findIndex((other) => other.toLowerCase() === item.toLowerCase()) === index)
    .slice(0, 3)
  const scenarios = parseJsonArray(row.scenarios_json).filter(
    (item): item is SkillScenario => typeof item === 'string' && allowedScenarios.has(item)
  )
  const origin: SkillClassificationOrigin =
    row.origin === 'creator' || row.origin === 'backfill' || row.origin === 'manual' ? row.origin : 'manual'
  const ruleVersion = Number.isFinite(Number(row.rule_version)) ? Number(row.rule_version) : SKILL_CLASSIFICATION_RULE_VERSION
  return {
    classification: {
      tier,
      domains,
      scenarios: [...new Set(scenarios)],
      origin,
      ruleVersion,
      updatedAt: Number(row.updated_at) || 0
    },
    contentHash: row.content_hash ?? null,
    classifiedAt: Number(row.classified_at) || 0
  }
}

async function readRow(identity: SkillClassificationIdentity): Promise<ClassificationRow | undefined> {
  const db = await getAppDb()
  return db
    .prepare(
      `SELECT owner_kind, owner_id, skill_id, tier, domains_json, scenarios_json, origin,
              content_hash, rule_version, classified_at, updated_at
       FROM skill_classifications
       WHERE owner_kind = ? AND owner_id = ? AND skill_id = ?`
    )
    .get(identity.ownerKind, identity.ownerId, identity.skillId) as ClassificationRow | undefined
}

async function readAllRows(): Promise<ClassificationRow[]> {
  const db = await getAppDb()
  return db
    .prepare(
      `SELECT owner_kind, owner_id, skill_id, tier, domains_json, scenarios_json, origin,
              content_hash, rule_version, classified_at, updated_at
       FROM skill_classifications`
    )
    .all() as unknown as ClassificationRow[]
}

export function hashClassificationText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export async function readSkillFileContentHash(skillFilePath: string): Promise<string | null> {
  if (!skillFilePath || !path.isAbsolute(skillFilePath)) return null
  try {
    const raw = await fs.readFile(skillFilePath, 'utf8')
    return hashClassificationText(raw)
  } catch {
    return null
  }
}

function skillPathCandidates(skill: SkillSummary): string[] {
  return [skill.skillFilePath, skill.sourcePath].filter(
    (value): value is string => typeof value === 'string' && path.isAbsolute(value)
  )
}

async function resolveProjectIdFromRegistry(candidates: string[]): Promise<string | undefined> {
  if (!candidates.length) return undefined
  try {
    const projects = (await listProjects())
      .filter((project) => candidates.some((candidate) => isSubPath(project.path, candidate)))
      .sort((a, b) => b.path.length - a.path.length)
    for (const project of projects) {
      const registration = await findProjectRegistration(project.path)
      if (registration) return registration.id
    }
  } catch {
    // Registry read failure should not turn a project skill into a global one.
  }
  return undefined
}

/** 以现有项目注册表解析技能所属项目；仅用于需要归属确认的文件技能。 */
export async function resolveSkillOwnerProjectId(
  skill: SkillSummary,
  options: SkillClassificationContext = {}
): Promise<string | undefined> {
  const paths = skillPathCandidates(skill)
  const candidates: string[] = []
  if (options.projectPath) candidates.push(options.projectPath)
  try {
    for (const project of await listProjects()) {
      if (paths.some((candidate) => isSubPath(project.path, candidate))) candidates.push(project.path)
    }
  } catch {
    // 显式 projectPath 仍参与解析。
  }
  const ordered = [...new Set(candidates.map((candidate) => path.resolve(candidate)))]
    .filter((candidate) => paths.some((candidatePath) => isSubPath(candidate, candidatePath)))
    .sort((a, b) => b.length - a.length)
  for (const candidate of ordered) {
    const registration = await findProjectRegistration(candidate)
    if (registration) return registration.id
  }
  return undefined
}

export function createSkillOwnerResolver(
  options: SkillClassificationContext = {}
): (skill: SkillSummary) => Promise<SkillClassificationIdentity | null> {
  const projectPath = options.projectPath ? path.resolve(options.projectPath) : undefined
  let explicitProjectIdPromise: Promise<string | undefined> | null = null
  const getExplicitProjectId = async (): Promise<string | undefined> => {
    if (!projectPath) return undefined
    if (!explicitProjectIdPromise) {
      explicitProjectIdPromise = findProjectRegistration(projectPath)
        .then((registration) => registration?.id)
        .catch(() => undefined)
    }
    return explicitProjectIdPromise
  }

  return async (skill: SkillSummary): Promise<SkillClassificationIdentity | null> => {
    const skillId = skill.id
    if (skill.scope === 'builtin') return { ownerKind: 'builtin', ownerId: '', skillId }
    if (skill.scope === 'mcp') {
      return { ownerKind: 'mcp', ownerId: skill.ownerId ?? skill.sourceId ?? 'unknown', skillId }
    }
    if (skill.scope === 'plugin') {
      return { ownerKind: 'plugin', ownerId: skill.ownerId ?? skill.sourceId ?? 'runtime', skillId }
    }

    const paths = skillPathCandidates(skill)
    if (projectPath && paths.some((candidate) => isSubPath(projectPath, candidate))) {
      const projectId = await getExplicitProjectId()
      return projectId ? { ownerKind: 'project', ownerId: projectId, skillId } : null
    }
    if (skill.scope === 'project') {
      const projectId = await resolveProjectIdFromRegistry(paths)
      return projectId ? { ownerKind: 'project', ownerId: projectId, skillId } : null
    }
    return { ownerKind: 'global', ownerId: '', skillId }
  }
}

export async function resolveSkillClassificationIdentity(
  skill: SkillSummary,
  options: SkillClassificationContext = {}
): Promise<SkillClassificationIdentity | null> {
  return createSkillOwnerResolver(options)(skill)
}

export async function readAllSkillClassifications(): Promise<Map<string, StoredSkillClassification>> {
  const rows = await readAllRows()
  const map = new Map<string, StoredSkillClassification>()
  for (const row of rows) {
    const stored = rowToStored(row)
    if (!stored) continue
    map.set(
      identityKey({
        ownerKind: row.owner_kind as SkillClassificationOwnerKind,
        ownerId: row.owner_id,
        skillId: row.skill_id
      }),
      stored
    )
  }
  return map
}

export async function readSkillClassificationRecord(
  identity: SkillClassificationIdentity
): Promise<StoredSkillClassification | null> {
  const row = await readRow(identity)
  return row ? rowToStored(row) : null
}

function unwrapClassification(skill: SkillSummary): SkillSummary {
  if (!('classification' in skill)) return skill
  const cloned = { ...skill }
  delete cloned.classification
  return cloned
}

/** 把数据库中的最新分类挂到技能摘要上；数据库读取失败时降级为未分档，且不保留缓存旧值。 */
export async function attachSkillClassifications(
  skills: SkillSummary[],
  options: SkillClassificationContext = {}
): Promise<SkillSummary[]> {
  let storedByKey: Map<string, StoredSkillClassification>
  try {
    storedByKey = await readAllSkillClassifications()
  } catch {
    return skills.map(unwrapClassification)
  }
  const resolveOwner = createSkillOwnerResolver(options)
  const result: SkillSummary[] = []
  for (const skill of skills) {
    const base = unwrapClassification(skill)
    const identity = await resolveOwner(skill)
    const stored = identity ? storedByKey.get(identityKey(identity)) : undefined
    result.push(stored ? { ...base, classification: cloneClassification(stored.classification) } : base)
  }
  return result
}

export async function setSkillClassificationRecord(
  identity: SkillClassificationIdentity,
  patch: SkillClassificationPatch,
  options: SkillClassificationWriteOptions
): Promise<SkillClassificationWriteResult> {
  const db = await getAppDb()
  const outcome = transaction(db, () => {
    const row = db
      .prepare(
        `SELECT owner_kind, owner_id, skill_id, tier, domains_json, scenarios_json, origin,
                content_hash, rule_version, classified_at, updated_at
         FROM skill_classifications
         WHERE owner_kind = ? AND owner_id = ? AND skill_id = ?`
      )
      .get(identity.ownerKind, identity.ownerId, identity.skillId) as ClassificationRow | undefined
    const existing = row ? rowToStored(row) : null

    if (options.origin === 'backfill' && row) {
      if (existing) return { classification: cloneClassification(existing.classification), skipped: true }
      throw new AppError('CLASSIFICATION_CONFLICT', '已有分类记录无法解析，补录不覆盖；请人工修改', 409)
    }

    const normalized = normalizeSkillClassificationPatch(patch, { requireTier: !existing })
    if (!normalized.ok) throw new AppError('VALIDATION_ERROR', normalized.message, 400)

    const now = Date.now()
    const nextTier = normalized.value.tier ?? existing?.classification.tier
    if (!nextTier) throw new AppError('VALIDATION_ERROR', '未分档技能首次保存需要填写 tier', 400)
    const tierChanged = !existing || existing.classification.tier !== nextTier
    const classification: SkillClassification = {
      tier: nextTier,
      domains: normalized.value.domains ?? existing?.classification.domains ?? [],
      scenarios: normalized.value.scenarios ?? existing?.classification.scenarios ?? [],
      origin: options.origin,
      ruleVersion: options.ruleVersion ?? SKILL_CLASSIFICATION_RULE_VERSION,
      updatedAt: now
    }
    const contentHash =
      options.contentHash !== undefined ? options.contentHash : existing?.contentHash ?? null
    const classifiedAt = existing && !tierChanged ? existing.classifiedAt : now

    db.prepare(
      `INSERT INTO skill_classifications
         (owner_kind, owner_id, skill_id, tier, domains_json, scenarios_json, origin,
          content_hash, rule_version, classified_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_kind, owner_id, skill_id) DO UPDATE SET
         tier = excluded.tier,
         domains_json = excluded.domains_json,
         scenarios_json = excluded.scenarios_json,
         origin = excluded.origin,
         content_hash = excluded.content_hash,
         rule_version = excluded.rule_version,
         classified_at = excluded.classified_at,
         updated_at = excluded.updated_at`
    ).run(
      identity.ownerKind,
      identity.ownerId,
      identity.skillId,
      classification.tier,
      JSON.stringify(classification.domains),
      JSON.stringify(classification.scenarios),
      classification.origin,
      contentHash,
      classification.ruleVersion,
      classifiedAt,
      classification.updatedAt
    )
    return { classification: cloneClassification(classification), skipped: false }
  })
  return outcome
}

export async function deleteSkillClassificationRecord(identity: SkillClassificationIdentity): Promise<boolean> {
  const db = await getAppDb()
  const result = db
    .prepare('DELETE FROM skill_classifications WHERE owner_kind = ? AND owner_id = ? AND skill_id = ?')
    .run(identity.ownerKind, identity.ownerId, identity.skillId)
  return Number(result.changes ?? 0) > 0
}

/** 详情页已读入原文时，对比判定时哈希，仅标记可能过期，不修改或清除分类。 */
export async function applySkillClassificationStaleness(
  detail: SkillDetail,
  options: SkillClassificationContext = {}
): Promise<SkillDetail> {
  if (!detail.classification || !detail.raw) return detail
  try {
    const identity = await resolveSkillClassificationIdentity(detail, options)
    if (!identity) return detail
    const stored = await readSkillClassificationRecord(identity)
    if (!stored?.contentHash) return detail
    if (hashClassificationText(detail.raw) === stored.contentHash) return detail
    return {
      ...detail,
      classification: { ...detail.classification, stale: true }
    }
  } catch {
    return detail
  }
}

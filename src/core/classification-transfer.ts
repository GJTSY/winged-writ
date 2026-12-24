import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  normalizeSkillDomains,
  normalizeSkillScenarios,
  normalizeSkillTier,
  type SkillScenario
} from '../shared/skill-classification.js'
import type {
  ClassificationExportResult,
  ClassificationImportOptions,
  ClassificationImportPreview,
  ClassificationTransferFile,
  ClassificationTransferRecord
} from '../shared/types.js'
import { APP_VERSION } from '../shared/version.js'
import { getAppDb, transaction } from './db.js'
import { AppError } from './errors.js'
import { listProjects } from './projects.js'
import { scanSkills } from './scanner.js'
import {
  createSkillOwnerResolver,
  readSkillFileContentHash,
  type SkillClassificationIdentity
} from './skill-classification.js'

export const CLASSIFICATION_TRANSFER_FORMAT = 'writ-skill-classifications'
export const CLASSIFICATION_TRANSFER_SCHEMA_VERSION = 1
export const CLASSIFICATION_TRANSFER_MAX_BYTES = 5 * 1024 * 1024
export const CLASSIFICATION_TRANSFER_MAX_RECORDS = 10_000

const OWNER_KINDS = new Set(['global', 'project', 'builtin', 'mcp', 'plugin'])
const ORIGINS = new Set(['creator', 'backfill', 'manual'])

interface ClassificationDbRow {
  owner_kind?: string
  owner_id?: string
  skill_id?: string
  tier?: string
  domains_json?: string
  scenarios_json?: string
  origin?: string
  content_hash?: string | null
  rule_version?: number | bigint
  classified_at?: number | bigint
  updated_at?: number | bigint
}

function identityKey(identity: { ownerKind: string; ownerId: string; skillId: string }): string {
  return JSON.stringify([identity.ownerKind, identity.ownerId, identity.skillId])
}

function parseJsonArray(value: unknown): unknown[] {
  try {
    const parsed = JSON.parse(String(value ?? '[]')) as unknown
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function rowToTransferRecord(row: ClassificationDbRow): ClassificationTransferRecord | null {
  const ownerKind = String(row.owner_kind ?? '')
  const skillId = String(row.skill_id ?? '')
  const tier = normalizeSkillTier(row.tier)
  if (!OWNER_KINDS.has(ownerKind) || !skillId || !tier) return null
  const domainsResult = normalizeSkillDomains(parseJsonArray(row.domains_json))
  const scenariosResult = normalizeSkillScenarios(parseJsonArray(row.scenarios_json))
  if (!domainsResult.ok || !scenariosResult.ok) return null
  const origin = String(row.origin ?? '')
  if (!ORIGINS.has(origin)) return null
  return {
    ownerKind,
    ownerId: String(row.owner_id ?? ''),
    skillId,
    tier,
    domains: domainsResult.value,
    scenarios: scenariosResult.value,
    origin: origin as ClassificationTransferRecord['origin'],
    ruleVersion: Number(row.rule_version ?? 1) || 1,
    ...(row.content_hash ? { contentHash: String(row.content_hash) } : {}),
    classifiedAt: Number(row.classified_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0)
  }
}

export async function buildClassificationTransferFile(): Promise<ClassificationTransferFile> {
  const db = await getAppDb()
  const rows = db
    .prepare(
      `SELECT owner_kind, owner_id, skill_id, tier, domains_json, scenarios_json, origin,
              content_hash, rule_version, classified_at, updated_at
       FROM skill_classifications
       ORDER BY owner_kind, owner_id, skill_id`
    )
    .all() as ClassificationDbRow[]
  const records: ClassificationTransferRecord[] = []
  for (const row of rows) {
    const record = rowToTransferRecord(row)
    if (record) records.push(record)
  }
  return {
    format: CLASSIFICATION_TRANSFER_FORMAT,
    schemaVersion: CLASSIFICATION_TRANSFER_SCHEMA_VERSION,
    appVersion: APP_VERSION,
    exportedAt: Date.now(),
    records
  }
}

export async function exportSkillClassifications(
  filePath: string,
  options: { overwrite?: boolean } = {}
): Promise<ClassificationExportResult> {
  const target = path.resolve(String(filePath ?? '').trim())
  if (!target) throw new AppError('VALIDATION_ERROR', '导出路径不能为空', 400)
  const exists = await fs
    .stat(target)
    .then(() => true)
    .catch(() => false)
  if (exists && options.overwrite !== true) {
    throw new AppError('FILE_EXISTS', `导出目标已存在：${target}（使用 overwrite 确认覆盖）`, 409)
  }
  if (exists) {
    const stat = await fs.stat(target)
    if (!stat.isFile()) throw new AppError('VALIDATION_ERROR', '导出目标不是文件', 400)
  }
  const payload = await buildClassificationTransferFile()
  const text = `${JSON.stringify(payload, null, 2)}\n`
  const dir = path.dirname(target)
  await fs.mkdir(dir, { recursive: true })
  const temp = path.join(dir, `.${path.basename(target)}.${randomUUID()}.tmp`)
  const rollback = path.join(dir, `.${path.basename(target)}.${randomUUID()}.bak`)
  let movedExisting = false
  try {
    await fs.writeFile(temp, text, { encoding: 'utf8', flag: 'wx' })
    if (exists) {
      await fs.rename(target, rollback)
      movedExisting = true
    }
    try {
      await fs.rename(temp, target)
    } catch (renameError) {
      if (movedExisting) {
        await fs.rename(rollback, target).catch(() => undefined)
        movedExisting = false
      }
      throw renameError
    }
    if (movedExisting) await fs.rm(rollback, { force: true }).catch(() => undefined)
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined)
    if (movedExisting) await fs.rename(rollback, target).catch(() => undefined)
    throw error
  }
  return { path: target, count: payload.records.length, size: Buffer.byteLength(text, 'utf8') }
}

export async function readClassificationTransferText(filePath: string): Promise<string> {
  const target = path.resolve(String(filePath ?? '').trim())
  if (!target) throw new AppError('VALIDATION_ERROR', '导入路径不能为空', 400)
  let stat
  try {
    stat = await fs.stat(target)
  } catch {
    throw new AppError('FILE_NOT_FOUND', `分类文件不存在：${target}`, 404)
  }
  if (!stat.isFile()) throw new AppError('VALIDATION_ERROR', '导入目标不是文件', 400)
  if (stat.size > CLASSIFICATION_TRANSFER_MAX_BYTES) {
    throw new AppError('VALIDATION_ERROR', `分类文件超过 ${CLASSIFICATION_TRANSFER_MAX_BYTES} 字节上限`, 400)
  }
  try {
    return await fs.readFile(target, 'utf8')
  } catch (error) {
    throw new AppError('FILE_READ_FAILED', `读取分类文件失败：${error instanceof Error ? error.message : String(error)}`, 400)
  }
}

export interface ParsedTransfer {
  records: ClassificationTransferRecord[]
  invalid: Array<{ index: number; message: string }>
}

function validateRecord(raw: unknown, index: number): { ok: true; record: ClassificationTransferRecord } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: '记录不是对象' }
  const input = raw as Record<string, unknown>
  const ownerKind = typeof input.ownerKind === 'string' ? input.ownerKind.trim() : ''
  if (!OWNER_KINDS.has(ownerKind)) return { ok: false, message: 'ownerKind 非法' }
  if (typeof input.ownerId !== 'string' && input.ownerId !== undefined) return { ok: false, message: 'ownerId 必须是字符串' }
  const ownerId = typeof input.ownerId === 'string' ? input.ownerId.trim() : ''
  const skillId = typeof input.skillId === 'string' ? input.skillId.trim() : ''
  if (!skillId || skillId.length > 200) return { ok: false, message: 'skillId 缺失或过长' }
  const tier = normalizeSkillTier(input.tier)
  if (!tier) return { ok: false, message: 'tier 非法' }
  const domains = normalizeSkillDomains(input.domains ?? [])
  if (!domains.ok) return { ok: false, message: domains.message }
  const scenarios = normalizeSkillScenarios(input.scenarios ?? [])
  if (!scenarios.ok) return { ok: false, message: scenarios.message }
  const origin = typeof input.origin === 'string' ? input.origin.trim() : ''
  if (!ORIGINS.has(origin)) return { ok: false, message: 'origin 非法' }
  const ruleVersion = Number(input.ruleVersion)
  if (!Number.isInteger(ruleVersion) || ruleVersion < 1 || ruleVersion > 1_000_000) {
    return { ok: false, message: 'ruleVersion 非法' }
  }
  let contentHash: string | undefined
  if (input.contentHash !== undefined && input.contentHash !== null && input.contentHash !== '') {
    if (typeof input.contentHash !== 'string' || input.contentHash.length > 256) {
      return { ok: false, message: 'contentHash 非法' }
    }
    contentHash = input.contentHash
  }
  const classifiedAt = Number(input.classifiedAt)
  const updatedAt = Number(input.updatedAt)
  if (!Number.isFinite(classifiedAt) || classifiedAt < 0 || !Number.isFinite(updatedAt) || updatedAt < 0) {
    return { ok: false, message: '时间字段非法' }
  }
  void index
  return {
    ok: true,
    record: {
      ownerKind,
      ownerId,
      skillId,
      tier,
      domains: domains.value,
      scenarios: scenarios.value as SkillScenario[],
      origin: origin as ClassificationTransferRecord['origin'],
      ruleVersion,
      ...(contentHash ? { contentHash } : {}),
      classifiedAt,
      updatedAt
    }
  }
}

export function parseClassificationTransferText(text: string): ParsedTransfer {
  if (Buffer.byteLength(text, 'utf8') > CLASSIFICATION_TRANSFER_MAX_BYTES) {
    throw new AppError('VALIDATION_ERROR', `分类文件超过 ${CLASSIFICATION_TRANSFER_MAX_BYTES} 字节上限`, 400)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new AppError('VALIDATION_ERROR', '分类文件不是合法 JSON', 400)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError('VALIDATION_ERROR', '分类文件格式无效', 400)
  }
  const root = parsed as Record<string, unknown>
  if (root.format !== CLASSIFICATION_TRANSFER_FORMAT) {
    throw new AppError('VALIDATION_ERROR', '分类文件 format 不匹配', 400)
  }
  if (root.schemaVersion !== CLASSIFICATION_TRANSFER_SCHEMA_VERSION) {
    throw new AppError('VALIDATION_ERROR', `不支持的分类文件 schemaVersion：${String(root.schemaVersion)}`, 400)
  }
  if (!Array.isArray(root.records)) throw new AppError('VALIDATION_ERROR', '分类文件缺少 records 数组', 400)
  if (root.records.length > CLASSIFICATION_TRANSFER_MAX_RECORDS) {
    throw new AppError('VALIDATION_ERROR', `分类文件记录数超过 ${CLASSIFICATION_TRANSFER_MAX_RECORDS} 上限`, 400)
  }
  const records: ClassificationTransferRecord[] = []
  const invalid: Array<{ index: number; message: string }> = []
  const deduped = new Map<string, ClassificationTransferRecord>()
  root.records.forEach((raw, index) => {
    const result = validateRecord(raw, index)
    if (!result.ok) {
      invalid.push({ index, message: result.message })
      return
    }
    deduped.set(identityKey(result.record), result.record)
  })
  for (const record of deduped.values()) records.push(record)
  return { records, invalid }
}

async function loadLocalSkillIdentities(): Promise<Map<string, { skillFilePath: string }>> {
  const map = new Map<string, { skillFilePath: string }>()
  const add = async (skills: Awaited<ReturnType<typeof scanSkills>>['skills'], projectPath?: string): Promise<void> => {
    const resolveOwner = createSkillOwnerResolver({ projectPath })
    for (const skill of skills) {
      try {
        const identity = await resolveOwner(skill)
        if (!identity) continue
        const key = identityKey(identity)
        if (!map.has(key)) map.set(key, { skillFilePath: skill.skillFilePath })
      } catch {
        // Skip unresolvable skill entries.
      }
    }
  }
  try {
    const rootScan = await scanSkills({ includeBuiltins: true, queryOpencode: false })
    await add(rootScan.skills)
  } catch {
    // Continue with project scans.
  }
  let projects: Awaited<ReturnType<typeof listProjects>> = []
  try {
    projects = await listProjects()
  } catch {
    projects = []
  }
  for (const project of projects) {
    try {
      const scan = await scanSkills({
        projectPath: project.path,
        includeBuiltins: false,
        queryOpencode: false
      })
      await add(scan.skills, project.path)
    } catch {
      // Missing/offline project should not block import of other identities.
    }
  }
  return map
}

async function readExistingClassifications(): Promise<Map<string, ClassificationTransferRecord>> {
  const db = await getAppDb()
  const rows = db
    .prepare(
      `SELECT owner_kind, owner_id, skill_id, tier, domains_json, scenarios_json, origin,
              content_hash, rule_version, classified_at, updated_at
       FROM skill_classifications`
    )
    .all() as ClassificationDbRow[]
  const map = new Map<string, ClassificationTransferRecord>()
  for (const row of rows) {
    const record = rowToTransferRecord(row)
    if (!record) continue
    map.set(
      identityKey({ ownerKind: record.ownerKind as SkillClassificationIdentity['ownerKind'], ownerId: record.ownerId, skillId: record.skillId }),
      record
    )
  }
  return map
}

function sameClassification(a: ClassificationTransferRecord, b: ClassificationTransferRecord): boolean {
  return (
    a.tier === b.tier &&
    JSON.stringify(a.domains) === JSON.stringify(b.domains) &&
    JSON.stringify(a.scenarios) === JSON.stringify(b.scenarios) &&
    a.origin === b.origin &&
    a.ruleVersion === b.ruleVersion &&
    (a.contentHash ?? '') === (b.contentHash ?? '')
  )
}

interface ImportPlan {
  preview: ClassificationImportPreview
  records: ClassificationTransferRecord[]
  changesToApply: Array<{ record: ClassificationTransferRecord; action: 'add' | 'overwrite' }>
}

async function planClassificationImport(
  parsed: ParsedTransfer,
  options: ClassificationImportOptions,
  dryRun: boolean
): Promise<ImportPlan> {
  const mode = options.mode === 'prefer-incoming' ? 'prefer-incoming' : 'keep-local'
  const projectMap = options.projectMap ?? {}
  const localIdentities = await loadLocalSkillIdentities()
  const existing = await readExistingClassifications()
  const hashCache = new Map<string, string | null>()
  const changes: ClassificationImportPreview['changes'] = []
  const unmatched: ClassificationImportPreview['unmatched'] = []
  const changesToApply: ImportPlan['changesToApply'] = []
  let added = 0
  let overwritten = 0
  let skipped = 0
  let staleCount = 0
  let appliedRecordsSeen = 0
  for (const rawRecord of parsed.records) {
    const record: ClassificationTransferRecord = { ...rawRecord }
    if (record.ownerKind === 'project' && projectMap[record.ownerId]) {
      record.ownerId = projectMap[record.ownerId]
    }
    const identity: SkillClassificationIdentity = {
      ownerKind: record.ownerKind as SkillClassificationIdentity['ownerKind'],
      ownerId: record.ownerId,
      skillId: record.skillId
    }
    const key = identityKey(identity)
    if (!localIdentities.has(key) && !existing.has(key)) {
      unmatched.push({ ownerKind: record.ownerKind, ownerId: record.ownerId, skillId: record.skillId })
      continue
    }
    appliedRecordsSeen += 1
    let staleContentHash = false
    if (record.contentHash) {
      const local = localIdentities.get(key)
      if (local?.skillFilePath) {
        const cached = hashCache.get(local.skillFilePath)
        let currentHash: string | null
        if (cached !== undefined) currentHash = cached
        else {
          currentHash = await readSkillFileContentHash(local.skillFilePath).catch(() => null)
          hashCache.set(local.skillFilePath, currentHash)
        }
        if (currentHash && currentHash !== record.contentHash) staleContentHash = true
      }
    }
    if (staleContentHash) staleCount += 1
    const local = existing.get(key)
    let action: 'add' | 'overwrite' | 'skip'
    if (!local) action = 'add'
    else if (mode === 'keep-local') action = 'skip'
    else action = sameClassification(local, record) ? 'skip' : 'overwrite'
    if (action === 'add') {
      added += 1
      changesToApply.push({ record, action: 'add' })
    } else if (action === 'overwrite') {
      overwritten += 1
      changesToApply.push({ record, action: 'overwrite' })
    } else skipped += 1
    changes.push({
      ownerKind: record.ownerKind,
      ownerId: record.ownerId,
      skillId: record.skillId,
      action,
      ...(staleContentHash ? { staleContentHash: true } : {})
    })
  }
  void appliedRecordsSeen
  return {
    preview: {
      dryRun,
      mode,
      total: parsed.records.length,
      added,
      overwritten,
      skipped,
      staleContentHash: staleCount,
      unmatched,
      invalid: parsed.invalid,
      changes
    },
    records: parsed.records,
    changesToApply
  }
}

export async function previewClassificationsImport(
  filePath: string,
  options: ClassificationImportOptions = {}
): Promise<ClassificationImportPreview> {
  const text = await readClassificationTransferText(filePath)
  const parsed = parseClassificationTransferText(text)
  const plan = await planClassificationImport(parsed, options, true)
  return { ...plan.preview, resultPath: path.resolve(filePath) }
}

export async function importSkillClassifications(
  filePath: string,
  options: ClassificationImportOptions = {}
): Promise<ClassificationImportPreview> {
  const text = await readClassificationTransferText(filePath)
  const parsed = parseClassificationTransferText(text)
  const plan = await planClassificationImport(parsed, options, options.dryRun === true)
  if (options.dryRun === true) return { ...plan.preview, resultPath: path.resolve(filePath) }
  if (plan.changesToApply.length) {
    const db = await getAppDb()
    transaction(db, () => {
      const upsert = db.prepare(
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
      )
      for (const change of plan.changesToApply) {
        const record = change.record
        upsert.run(
          record.ownerKind,
          record.ownerId,
          record.skillId,
          record.tier,
          JSON.stringify(record.domains),
          JSON.stringify(record.scenarios),
          record.origin,
          record.contentHash ?? null,
          record.ruleVersion,
          record.classifiedAt,
          record.updatedAt
        )
      }
    })
    try {
      const { reconcileAutoInjectionRules } = await import('./auto-injection.js')
      await reconcileAutoInjectionRules('classification-import')
    } catch {
      // 分类已导入；自动规则重算失败会在下次触发时重试。
    }
  }
  return { ...plan.preview, resultPath: path.resolve(filePath) }
}

import type { DatabaseSync } from 'node:sqlite'
import type { SkillMaintenanceAction, SkillMaintenanceRecord, SkillMaintenanceSummary, SkillSummary } from '../shared/types.js'
import { getAppDb } from './db.js'
import {
  resolveSkillClassificationIdentity,
  type SkillClassificationContext,
  type SkillClassificationIdentity
} from './skill-classification.js'
import { USAGE_EPISODE_GAP_MS } from './usage-episodes.js'

export type SkillMaintenanceSourceAction =
  | 'create'
  | 'update'
  | 'write_file'
  | 'create_file'
  | 'delete_file'
  | 'restore'

interface MaintenanceEventRow {
  action?: string
  files_json?: string
  occurred_at?: number | bigint
}

interface OpenCodeMaintenanceRow {
  source_id?: number | bigint
  session_id?: string
  started_at?: number | bigint
  ended_at?: number | bigint
  files_json?: string
}

function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  return undefined
}

function parseFiles(value: unknown): string[] {
  try {
    const parsed = JSON.parse(String(value ?? '[]')) as unknown
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean))]
  } catch {
    return []
  }
}

function normalizeAction(action: string): SkillMaintenanceAction | null {
  if (action === 'create' || action === 'update' || action === 'write_file' || action === 'create_file' || action === 'delete_file' || action === 'restore') {
    return action
  }
  return null
}

/** 直接写入维护事件（供 core 成功写路径调用；异常由调用方 best-effort 吞掉）。 */
export async function insertSkillMaintenanceEvent(
  identity: SkillClassificationIdentity,
  action: SkillMaintenanceSourceAction,
  files: readonly string[],
  occurredAt = Date.now()
): Promise<void> {
  const db = await getAppDb()
  const normalizedFiles = [...new Set(files.map((item) => item.trim()).filter(Boolean))].slice(0, 50)
  db.prepare(
    `INSERT INTO skill_maintenance_events (owner_kind, owner_id, skill_id, action, files_json, occurred_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(identity.ownerKind, identity.ownerId, identity.skillId, action, JSON.stringify(normalizedFiles), occurredAt)
}

/**
 * 技能成功写入后的 best-effort 维护记录：解析不到归属或写库失败都不影响已完成写入。
 * 返回是否记录成功，供测试/诊断使用。
 */
export async function recordSkillMaintenanceEvent(
  skill: SkillSummary,
  action: SkillMaintenanceSourceAction,
  files: readonly string[],
  options: SkillClassificationContext = {}
): Promise<boolean> {
  try {
    const identity = await resolveSkillClassificationIdentity(skill, options)
    if (!identity) return false
    await insertSkillMaintenanceEvent(identity, action, files)
    return true
  } catch {
    return false
  }
}

function getPrimarySourceId(db: DatabaseSync): number | undefined {
  const row = db
    .prepare(
      `SELECT id FROM usage_sources
       ORDER BY last_scan_finished_at DESC, id ASC LIMIT 1`
    )
    .get() as { id?: number | bigint } | undefined
  return row ? num(row.id) : undefined
}

function recordFromRow(row: MaintenanceEventRow): SkillMaintenanceRecord | null {
  const action = normalizeAction(String(row.action ?? ''))
  const at = num(row.occurred_at)
  if (!action || at === undefined) return null
  return {
    source: 'writ',
    action: action as SkillMaintenanceAction,
    files: parseFiles(row.files_json),
    at
  }
}

/**
 * 合并展示打磨足迹：
 * - OpenCode：usage_episodes(kind='maintenance') 已按 15 分钟归并；
 * - 羽书内更新：把非 create 事件按同一技能 15 分钟间隔聚类成打磨回合（原始事件保留）。
 */
export async function getSkillMaintenanceSummary(
  input: { skillId: string; identity?: SkillClassificationIdentity; days?: number },
  existingDb?: DatabaseSync
): Promise<SkillMaintenanceSummary> {
  const db = existingDb ?? (await getAppDb())
  const days = Math.max(0, Math.floor(input.days ?? 0))
  const from = days > 0 ? Date.now() - days * 86_400_000 : 0
  const opencodeRecords: SkillMaintenanceRecord[] = []
  const sourceId = getPrimarySourceId(db)
  if (sourceId !== undefined) {
    const rows = db
      .prepare(
        `SELECT source_id, session_id, started_at, ended_at, files_json
         FROM usage_episodes
         WHERE source_id = ? AND skill_id = ? AND kind = 'maintenance' AND ended_at >= ?
         ORDER BY ended_at DESC`
      )
      .all(sourceId, input.skillId, from) as OpenCodeMaintenanceRow[]
    for (const row of rows) {
      const at = num(row.ended_at)
      if (at === undefined) continue
      opencodeRecords.push({
        source: 'opencode',
        action: 'edit',
        files: parseFiles(row.files_json),
        at
      })
    }
  }

  const localEvents: Array<{ action: SkillMaintenanceAction; files: string[]; at: number }> = []
  let createdAt: number | undefined
  if (input.identity) {
    const rows = db
      .prepare(
        `SELECT action, files_json, occurred_at
         FROM skill_maintenance_events
         WHERE owner_kind = ? AND owner_id = ? AND skill_id = ?
         ORDER BY occurred_at ASC, id ASC`
      )
      .all(input.identity.ownerKind, input.identity.ownerId, input.identity.skillId) as MaintenanceEventRow[]
    for (const row of rows) {
      const at = num(row.occurred_at)
      if (at === undefined) continue
      if (row.action === 'create') {
        if (createdAt === undefined || at < createdAt) createdAt = at
        continue
      }
      const record = recordFromRow(row)
      if (!record) continue
      if (days > 0 && record.at < from) continue
      localEvents.push({ action: record.action, files: record.files, at: record.at })
    }
  }

  // 羽书内更新按 15 分钟聚类成回合；create 不计入打磨。
  const clusters: Array<{ action: SkillMaintenanceAction; files: string[]; at: number }> = []
  for (const event of localEvents) {
    const last = clusters[clusters.length - 1]
    if (last && event.at - last.at <= USAGE_EPISODE_GAP_MS) {
      last.at = Math.max(last.at, event.at)
      last.action = event.action
      for (const file of event.files) {
        if (!last.files.includes(file) && last.files.length < 50) last.files.push(file)
      }
    } else {
      clusters.push({ action: event.action, files: [...event.files], at: event.at })
    }
  }
  const localRecords: SkillMaintenanceRecord[] = clusters.map((cluster) => ({
    source: 'writ',
    action: cluster.action,
    files: cluster.files,
    at: cluster.at
  }))

  const records = [...opencodeRecords, ...localRecords].sort((a, b) => b.at - a.at)
  const lastAt = records[0]?.at
  return {
    episodes: opencodeRecords.length + localRecords.length,
    opencodeEpisodes: opencodeRecords.length,
    writEpisodes: localRecords.length,
    records: records.slice(0, 30),
    ...(lastAt !== undefined ? { lastAt } : {}),
    ...(createdAt !== undefined ? { createdAt } : {})
  }
}

export async function getSkillMaintenanceSummaryForSkill(
  skill: SkillSummary,
  options: SkillClassificationContext & { days?: number } = {}
): Promise<SkillMaintenanceSummary> {
  let identity: SkillClassificationIdentity | undefined
  try {
    identity = (await resolveSkillClassificationIdentity(skill, options)) ?? undefined
  } catch {
    identity = undefined
  }
  return getSkillMaintenanceSummary({ skillId: skill.id, identity, days: options.days })
}

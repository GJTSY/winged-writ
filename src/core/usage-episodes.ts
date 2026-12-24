import type { DatabaseSync } from 'node:sqlite'

/** 同一 (source, session, skill) 内相邻活动间隔不超过 15 分钟算作同一回合。 */
export const USAGE_EPISODE_GAP_MS = 15 * 60 * 1000

export interface UsageEpisodeDrainResult {
  groups: number
  useEpisodes: number
  maintenanceEpisodes: number
}

interface DirtyGroupRow {
  source_id: number
  session_id: string
  skill_id: string
}

function scopedParams(sourceId: number, sessionId?: string, skillId?: string): Array<string | number> {
  if (sessionId === undefined || skillId === undefined) return [sourceId]
  return [sourceId, sessionId, skillId]
}

function scopedWhere(sessionId?: string, skillId?: string): string {
  return sessionId === undefined || skillId === undefined
    ? 'source_id = ?'
    : 'source_id = ? AND session_id = ? AND skill_id = ?'
}

function insertEpisodesForScope(
  db: DatabaseSync,
  scope: { sourceId: number; sessionId?: string; skillId?: string },
  kind: 'use' | 'maintenance'
): number {
  const where = scopedWhere(scope.sessionId, scope.skillId)
  const params = scopedParams(scope.sourceId, scope.sessionId, scope.skillId)
  const gapParams = [USAGE_EPISODE_GAP_MS]
  if (kind === 'use') {
    const sql = `
      WITH act AS (
        SELECT source_id, session_id, skill_id, project_id, timestamp, 1 AS ex, 0 AS rd
        FROM usage_events
        WHERE ${where}
        UNION ALL
        SELECT source_id, session_id, skill_id, project_id, timestamp, 0 AS ex, 1 AS rd
        FROM usage_file_touches
        WHERE ${where} AND tool IN ('read', 'grep', 'glob')
      ),
      lagged AS (
        SELECT *, CASE
          WHEN timestamp - LAG(timestamp) OVER (
            PARTITION BY source_id, session_id, skill_id ORDER BY timestamp
          ) <= ? THEN 0 ELSE 1
        END AS is_new
        FROM act
      ),
      numbered AS (
        SELECT *, SUM(is_new) OVER (
          PARTITION BY source_id, session_id, skill_id ORDER BY timestamp ROWS UNBOUNDED PRECEDING
        ) AS ep
        FROM lagged
      ),
      grouped AS (
        SELECT source_id, session_id, skill_id, ep,
               MIN(timestamp) AS started_at, MAX(timestamp) AS ended_at,
               SUM(ex) AS explicit_count, SUM(rd) AS read_count,
               MAX(project_id) AS project_id
        FROM numbered
        GROUP BY source_id, session_id, skill_id, ep
      )
      INSERT INTO usage_episodes (
        source_id, session_id, skill_id, project_id, kind, started_at, ended_at,
        explicit_count, read_count, write_count, files_json
      )
      SELECT source_id, session_id, skill_id, project_id, 'use', started_at, ended_at,
             explicit_count, read_count, 0, '[]'
      FROM grouped`
    const result = db.prepare(sql).run(...params, ...params, ...gapParams)
    return Number(result.changes ?? 0)
  }
  const sql = `
    WITH act AS (
      SELECT source_id, session_id, skill_id, project_id, timestamp, file_path
      FROM usage_file_touches
      WHERE ${where} AND tool IN ('edit', 'write')
    ),
    lagged AS (
      SELECT *, CASE
        WHEN timestamp - LAG(timestamp) OVER (
          PARTITION BY source_id, session_id, skill_id ORDER BY timestamp
        ) <= ? THEN 0 ELSE 1
      END AS is_new
      FROM act
    ),
    numbered AS (
      SELECT *, SUM(is_new) OVER (
        PARTITION BY source_id, session_id, skill_id ORDER BY timestamp ROWS UNBOUNDED PRECEDING
      ) AS ep
      FROM lagged
    ),
    grouped AS (
      SELECT source_id, session_id, skill_id, ep,
             MIN(timestamp) AS started_at, MAX(timestamp) AS ended_at,
             COUNT(*) AS write_count,
             MAX(project_id) AS project_id,
             json_group_array(DISTINCT file_path) AS files_json
      FROM numbered
      GROUP BY source_id, session_id, skill_id, ep
    )
    INSERT INTO usage_episodes (
      source_id, session_id, skill_id, project_id, kind, started_at, ended_at,
      explicit_count, read_count, write_count, files_json
    )
    SELECT source_id, session_id, skill_id, project_id, 'maintenance', started_at, ended_at,
           0, 0, write_count, files_json
    FROM grouped`
  const result = db.prepare(sql).run(...params, ...gapParams)
  return Number(result.changes ?? 0)
}

export function rebuildUsageEpisodesForSource(db: DatabaseSync, sourceId: number): UsageEpisodeDrainResult {
  db.prepare('DELETE FROM usage_episodes WHERE source_id = ?').run(sourceId)
  const useCount = insertEpisodesForScope(db, { sourceId }, 'use')
  const maintenanceCount = insertEpisodesForScope(db, { sourceId }, 'maintenance')
  db.prepare('DELETE FROM usage_episode_dirty WHERE source_id = ?').run(sourceId)
  return { groups: 0, useEpisodes: useCount, maintenanceEpisodes: maintenanceCount }
}

export function rebuildUsageEpisodesForGroup(
  db: DatabaseSync,
  group: { sourceId: number; sessionId: string; skillId: string }
): UsageEpisodeDrainResult {
  db.prepare(
    'DELETE FROM usage_episodes WHERE source_id = ? AND session_id = ? AND skill_id = ?'
  ).run(group.sourceId, group.sessionId, group.skillId)
  const scope = { sourceId: group.sourceId, sessionId: group.sessionId, skillId: group.skillId }
  const useCount = insertEpisodesForScope(db, scope, 'use')
  const maintenanceCount = insertEpisodesForScope(db, scope, 'maintenance')
  return { groups: 1, useEpisodes: useCount, maintenanceEpisodes: maintenanceCount }
}

/** 处理触发器登记的脏分组；调用方负责持有用量锁或在迁移事务内调用。 */
export function drainDirtyUsageEpisodes(db: DatabaseSync): UsageEpisodeDrainResult {
  const groups = db
    .prepare('SELECT source_id, session_id, skill_id FROM usage_episode_dirty ORDER BY source_id, session_id, skill_id')
    .all() as unknown as DirtyGroupRow[]
  if (!groups.length) return { groups: 0, useEpisodes: 0, maintenanceEpisodes: 0 }
  let useEpisodes = 0
  let maintenanceEpisodes = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const row of groups) {
      const sourceId = Number(row.source_id)
      const sessionId = String(row.session_id ?? '')
      const skillId = String(row.skill_id ?? '')
      if (!Number.isFinite(sourceId) || !sessionId || !skillId) continue
      const result = rebuildUsageEpisodesForGroup(db, { sourceId, sessionId, skillId })
      useEpisodes += result.useEpisodes
      maintenanceEpisodes += result.maintenanceEpisodes
      db.prepare(
        'DELETE FROM usage_episode_dirty WHERE source_id = ? AND session_id = ? AND skill_id = ?'
      ).run(sourceId, sessionId, skillId)
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Ignore rollback failure.
    }
    throw error
  }
  return { groups: groups.length, useEpisodes, maintenanceEpisodes }
}

/** 全量重建所有来源（迁移/显式重建）；不自行开启事务，由调用方负责。 */
export function rebuildAllUsageEpisodes(db: DatabaseSync): UsageEpisodeDrainResult {
  const sources = db.prepare('SELECT id FROM usage_sources ORDER BY id').all() as Array<{ id?: number }>
  let useEpisodes = 0
  let maintenanceEpisodes = 0
  let groups = 0
  for (const row of sources) {
    const sourceId = Number(row.id)
    if (!Number.isFinite(sourceId)) continue
    const result = rebuildUsageEpisodesForSource(db, sourceId)
    groups += 1
    useEpisodes += result.useEpisodes
    maintenanceEpisodes += result.maintenanceEpisodes
  }
  db.exec('DELETE FROM usage_episode_dirty')
  return { groups, useEpisodes, maintenanceEpisodes }
}

export function clearAllUsageEpisodes(db: DatabaseSync): void {
  db.exec('DELETE FROM usage_episodes')
  db.exec('DELETE FROM usage_episode_dirty')
}

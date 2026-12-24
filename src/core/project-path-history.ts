import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { pathKey } from './path-identity.js'
import { drainDirtyUsageEpisodes } from './usage-episodes.js'

export interface ProjectPathRange {
  id: number
  projectId: string
  pathKey: string
  path: string
  validFrom: number
  validTo: number | null
  source: string
}

export interface ProjectPathRef {
  projectId: string
  pathKey: string
  validFrom: number
  validTo: number | null
}

type Row = Record<string, unknown>

function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  return undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined
}

export function listProjectPathRanges(db: DatabaseSync): ProjectPathRange[] {
  const rows = db
    .prepare(
      `SELECT id, project_id, path_key, path, valid_from, valid_to, source
       FROM project_path_ranges ORDER BY id ASC`
    )
    .all() as Row[]
  return rows.map((row) => ({
    id: num(row.id) ?? 0,
    projectId: str(row.project_id) ?? '',
    pathKey: str(row.path_key) ?? '',
    path: str(row.path) ?? '',
    validFrom: num(row.valid_from) ?? 0,
    validTo: row.valid_to === null || row.valid_to === undefined ? null : num(row.valid_to) ?? null,
    source: str(row.source) ?? 'unknown'
  }))
}

export function loadProjectPathRefs(db: DatabaseSync): ProjectPathRef[] {
  return listProjectPathRanges(db)
    .filter((range) => range.projectId && range.pathKey)
    .map((range) => ({
      projectId: range.projectId,
      pathKey: range.pathKey,
      validFrom: range.validFrom,
      validTo: range.validTo
    }))
}

function closeOpenRangesAtPath(db: DatabaseSync, pathKeyValue: string, at: number): void {
  db.prepare(
    `UPDATE project_path_ranges SET valid_to = ?
     WHERE path_key = ? AND valid_to IS NULL`
  ).run(at, pathKeyValue)
}

function closeOpenRangesForProject(db: DatabaseSync, projectId: string, at: number): void {
  db.prepare(
    `UPDATE project_path_ranges SET valid_to = ?
     WHERE project_id = ? AND valid_to IS NULL`
  ).run(at, projectId)
}

function earliestStartForProject(db: DatabaseSync, projectId: string): number | null {
  const row = db
    .prepare('SELECT MIN(valid_from) AS start FROM project_path_ranges WHERE project_id = ?')
    .get(projectId) as { start?: number | null } | undefined
  return row?.start === null || row?.start === undefined ? null : Number(row.start)
}

function hasAnyRangeForPath(db: DatabaseSync, pathKeyValue: string): boolean {
  const row = db.prepare('SELECT 1 AS found FROM project_path_ranges WHERE path_key = ? LIMIT 1').get(pathKeyValue) as
    | { found?: number }
    | undefined
  return Boolean(row?.found)
}

function openRangeForProjectAtPath(db: DatabaseSync, projectId: string, pathKeyValue: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS found FROM project_path_ranges
       WHERE project_id = ? AND path_key = ? AND valid_to IS NULL LIMIT 1`
    )
    .get(projectId, pathKeyValue) as { found?: number } | undefined
  return Boolean(row?.found)
}

export type ProjectPathSource = 'initial' | 'import' | 'move' | 'relocate' | 'backfill'

/**
 * 项目首次登记某个路径：若该路径从未归属过任何项目，区间从 0 开始以涵盖导入前的历史会话；
 * 若历史上曾有其他项目占用，则从当前时刻开始，避免抢占旧项目历史。
 */
export function registerProjectPathRange(
  db: DatabaseSync,
  projectId: string,
  projectPath: string,
  source: Extract<ProjectPathSource, 'initial' | 'import'> = 'initial',
  at = Date.now()
): void {
  const key = pathKey(projectPath)
  if (openRangeForProjectAtPath(db, projectId, key)) return
  // 同一项目在该路径可能已有历史区间（移除后重新导入同 ID）：从当前时刻重新开启。
  const priorOwn = db
    .prepare('SELECT 1 AS found FROM project_path_ranges WHERE project_id = ? AND path_key = ? LIMIT 1')
    .get(projectId, key) as { found?: number } | undefined
  const claimedByAnyone = hasAnyRangeForPath(db, key)
  const from = !claimedByAnyone && !priorOwn?.found ? 0 : at
  closeOpenRangesAtPath(db, key, from)
  db.prepare(
    `INSERT INTO project_path_ranges
       (project_id, path_key, path, valid_from, valid_to, source, created_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?)`
  ).run(projectId, key, projectPath, from, source, at)
}

/**
 * 项目路径切换（移动/重新定位）。关闭该项目所有旧区间，并关闭目标路径上的旧有效区间。
 * relocate 到从未被占用过的路径时，可沿用项目最早区间起点，保留外部移动后到应用重新定位前的历史。
 */
export function switchProjectPathRange(
  db: DatabaseSync,
  projectId: string,
  oldPath: string,
  newPath: string,
  source: Extract<ProjectPathSource, 'move' | 'relocate'>,
  at = Date.now()
): void {
  const oldKey = pathKey(oldPath)
  const newKey = pathKey(newPath)
  let from = at
  if (source === 'relocate') {
    const claimedByAnyone = hasAnyRangeForPath(db, newKey)
    const priorOwnNew = db
      .prepare('SELECT 1 AS found FROM project_path_ranges WHERE project_id = ? AND path_key = ? LIMIT 1')
      .get(projectId, newKey) as { found?: number } | undefined
    if (!claimedByAnyone && !priorOwnNew?.found) {
      const earliest = earliestStartForProject(db, projectId)
      if (earliest !== null) from = Math.min(at, earliest)
    }
  }
  if (oldKey !== newKey) closeOpenRangesForProject(db, projectId, at)
  closeOpenRangesAtPath(db, newKey, from)
  // 同项目同路径仅大小写变化：保留已有有效区间，不重复插入。
  if (oldKey === newKey && openRangeForProjectAtPath(db, projectId, newKey)) return
  db.prepare(
    `INSERT INTO project_path_ranges
       (project_id, path_key, path, valid_from, valid_to, source, created_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?)`
  ).run(projectId, newKey, newPath, from, source, at)
}

export function closeProjectPathRanges(db: DatabaseSync, projectId: string, at = Date.now()): void {
  closeOpenRangesForProject(db, projectId, at)
}

export interface RangeMatcher {
  matchDirectory(directory: string | undefined, timestamp: number): string | undefined
  matchKey(directoryKey: string | undefined, timestamp: number): string | undefined
}

/**
 * 按“最长路径前缀优先 + valid_from 最新优先”匹配项目。
 * 区间为 [valid_from, valid_to)。
 */
export function createRangeMatcher(refs: ProjectPathRef[]): RangeMatcher {
  const sorted = [...refs].sort((a, b) => {
    if (b.pathKey.length !== a.pathKey.length) return b.pathKey.length - a.pathKey.length
    if (b.validFrom !== a.validFrom) return b.validFrom - a.validFrom
    return a.projectId.localeCompare(b.projectId)
  })
  const matchKey = (directoryKey: string | undefined, timestamp: number): string | undefined => {
    if (!directoryKey) return undefined
    for (const ref of sorted) {
      const same = directoryKey === ref.pathKey || directoryKey.startsWith(`${ref.pathKey}/`)
      if (!same) continue
      if (timestamp < ref.validFrom) continue
      if (ref.validTo !== null && timestamp >= ref.validTo) continue
      return ref.projectId
    }
    return undefined
  }
  return {
    matchDirectory(directory, timestamp) {
      if (!directory) return undefined
      return matchKey(pathKey(directory), timestamp)
    },
    matchKey
  }
}

export interface UsageReconcileResult {
  sessionsUpdated: number
  eventsUpdated: number
  touchesUpdated: number
}

const USAGE_PATH_RANGES_SIGNATURE_KEY = 'usage.project_path_ranges_signature'

export function projectPathRangesSignature(db: DatabaseSync): string {
  const rows = db
    .prepare('SELECT id, project_id, path_key, valid_from, valid_to FROM project_path_ranges ORDER BY id ASC')
    .all() as Row[]
  return createHash('sha256')
    .update(JSON.stringify(rows.map((row) => [row.id, row.project_id, row.path_key, row.valid_from, row.valid_to])))
    .digest('hex')
}

export function readUsagePathRangesReconcileSignature(db: DatabaseSync): string | undefined {
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(USAGE_PATH_RANGES_SIGNATURE_KEY) as
      | { value?: string }
      | undefined
    return row?.value
  } catch {
    return undefined
  }
}

function writeUsagePathRangesReconcileSignature(db: DatabaseSync, signature: string): void {
  try {
    db.prepare(
      `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(USAGE_PATH_RANGES_SIGNATURE_KEY, signature, Date.now())
  } catch {
    // 元数据只是优化标记，不能影响归属校正结果。
  }
}

/**
 * 按最新路径区间重新计算已索引会话、事件和文件访问的项目归属。
 * 只更新能匹配到明确项目归属的行；无法匹配时保留原有归属，避免误删 worktree 推导结果。
 */
export function reconcileUsageAttribution(db: DatabaseSync): UsageReconcileResult {
  const matcher = createRangeMatcher(loadProjectPathRefs(db))
  const signature = projectPathRangesSignature(db)
  const result: UsageReconcileResult = { sessionsUpdated: 0, eventsUpdated: 0, touchesUpdated: 0 }
  const sessionRows = db
    .prepare('SELECT source_id, session_id, parent_id, directory, directory_key, time_created, time_updated, project_id FROM usage_sessions')
    .all() as Row[]
  if (!sessionRows.length) {
    writeUsagePathRangesReconcileSignature(db, signature)
    return result
  }
  interface SessionInfo {
    sourceId: number
    sessionId: string
    parentId?: string
    directory?: string
    directoryKey?: string
    timeCreated?: number
    timeUpdated?: number
    projectId?: string
  }
  const sessions = new Map<string, SessionInfo>()
  for (const row of sessionRows) {
    const sessionId = str(row.session_id)
    const sourceId = num(row.source_id)
    if (!sessionId || sourceId === undefined) continue
    sessions.set(`${sourceId}\u0000${sessionId}`, {
      sourceId,
      sessionId,
      parentId: str(row.parent_id),
      directory: str(row.directory),
      directoryKey: str(row.directory_key),
      timeCreated: num(row.time_created),
      timeUpdated: num(row.time_updated),
      projectId: str(row.project_id)
    })
  }
  const resolveSession = (
    sourceId: number,
    sessionId: string,
    timestamp: number,
    seen = new Set<string>()
  ): string | undefined => {
    const key = `${sourceId}\u0000${sessionId}`
    if (seen.has(key)) return undefined
    seen.add(key)
    const session = sessions.get(key)
    if (!session) return undefined
    const direct =
      (session.directoryKey ? matcher.matchKey(session.directoryKey, timestamp) : undefined) ??
      matcher.matchDirectory(session.directory, timestamp)
    if (direct) return direct
    if (session.parentId) return resolveSession(sourceId, session.parentId, timestamp, seen)
    return undefined
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    const updateSession = db.prepare('UPDATE usage_sessions SET project_id = ? WHERE source_id = ? AND session_id = ?')
    for (const [key, session] of sessions) {
      const timestamp = session.timeCreated ?? session.timeUpdated ?? 0
      const resolved =
        (session.directoryKey ? matcher.matchKey(session.directoryKey, timestamp) : undefined) ??
        resolveSession(session.sourceId, session.sessionId, timestamp, new Set())
      if (resolved && resolved !== session.projectId) {
        const [sourcePart, sessionPart] = key.split('\u0000')
        updateSession.run(resolved, Number(sourcePart), sessionPart)
        session.projectId = resolved
        result.sessionsUpdated += 1
      }
    }

    const eventRows = db
      .prepare('SELECT id, source_id, session_id, directory_key, timestamp, project_id FROM usage_events')
      .all() as Row[]
    const updateEvent = db.prepare('UPDATE usage_events SET project_id = ? WHERE id = ?')
    for (const row of eventRows) {
      const id = num(row.id)
      const sourceId = num(row.source_id)
      const sessionId = str(row.session_id)
      const timestamp = num(row.timestamp) ?? 0
      if (id === undefined || sourceId === undefined || !sessionId) continue
      const resolved =
        matcher.matchKey(str(row.directory_key), timestamp) ??
        resolveSession(sourceId, sessionId, timestamp, new Set())
      if (resolved && resolved !== str(row.project_id)) {
        updateEvent.run(resolved, id)
        result.eventsUpdated += 1
      }
    }

    const touchRows = db
      .prepare('SELECT id, source_id, session_id, timestamp, project_id FROM usage_file_touches')
      .all() as Row[]
    const updateTouch = db.prepare('UPDATE usage_file_touches SET project_id = ? WHERE id = ?')
    for (const row of touchRows) {
      const id = num(row.id)
      const sourceId = num(row.source_id)
      const sessionId = str(row.session_id)
      const timestamp = num(row.timestamp) ?? 0
      if (id === undefined || sourceId === undefined || !sessionId) continue
      const resolved = resolveSession(sourceId, sessionId, timestamp, new Set())
      if (resolved && resolved !== str(row.project_id)) {
        updateTouch.run(resolved, id)
        result.touchesUpdated += 1
      }
    }
    writeUsagePathRangesReconcileSignature(db, signature)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Ignore rollback failures.
    }
    throw error
  }
  // 归属更新触发了回合脏标记；提交后补算，失败时脏分组留待下次扫描/启动恢复。
  try {
    if (result.eventsUpdated > 0 || result.touchesUpdated > 0 || result.sessionsUpdated > 0) {
      drainDirtyUsageEpisodes(db)
    }
  } catch {
    // 不阻断项目移动/重定位提交；脏分组会保留。
  }
  return result
}

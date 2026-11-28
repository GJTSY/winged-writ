import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  SkillUsageResult,
  UsageDbStatus,
  UsageFileTool,
  UsageOverview,
  UsageQuery,
  UsageScanMode,
  UsageScanPhase,
  UsageScanProgress,
  UsageSource
} from '../shared/types.js'
import { getAppDb, getDbPath, transaction } from './db.js'
import { scanSkills } from './scanner.js'
import {
  findOpencodeDb,
  getUsageOverviewFromRaw,
  type RawActivation,
  type RawFileTouch,
  type RawSession,
  type RawUsageData
} from './opencode-usage.js'
import { listProjects } from './projects.js'

type Row = Record<string, unknown>

const FILE_TOOLS = new Set<UsageFileTool>(['read', 'edit', 'write', 'grep', 'glob', 'shell'])
const SCAN_PAGE_SIZE = 500

export interface UsageSyncOptions {
  dbPath?: string
  force?: boolean
  rebuild?: boolean
  onProgress?: (progress: UsageScanProgress) => void
  shouldCancel?: () => boolean
}

export interface UsageSyncResult {
  ok: boolean
  skipped: boolean
  reason?: string
  sourcePath?: string
  events: number
  fileTouches: number
  processedRows: number
  durationMs: number
}

interface SourceRow {
  id: number
  path: string
  path_key: string
  db_size: number | null
  db_mtime: number | null
  wal_size: number | null
  wal_mtime: number | null
  last_scan_finished_at: number | null
  last_scan_status: string | null
}

interface ProjectRef {
  id: string
  key: string
}

interface SkillRoots {
  dirs: Array<{ key: string; display: string }>
  flatFiles: Set<string>
  ids: string[]
}

interface SessionRef {
  id: string
  parentId?: string
  directory?: string
  projectId?: string
}

interface ScanContext {
  appDb: DatabaseSync
  source: SourceRow
  sessions: Map<string, SessionRef>
  projects: ProjectRef[]
  opencodeProjects: Map<string, string>
  skillRoots: SkillRoots
  mode: UsageScanMode
  startedAt: number
  processedRows: number
  totalRows: number
  eventsFound: number
  onProgress?: (progress: UsageScanProgress) => void
  shouldCancel?: () => boolean
}

class ScanCancelled extends Error {
  constructor() {
    super('用量扫描已取消')
    this.name = 'ScanCancelled'
  }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  return undefined
}

function pathKey(value: string): string {
  const normalized = path.resolve(value).replaceAll('\\', '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function displayPath(value: string): string {
  return value.replaceAll('\\', '/')
}

function hashKey(value: string): string {
  return createHash('sha1').update(value).digest('hex')
}

function isFailed(status?: string): boolean {
  return status === 'error' || status === 'failed'
}

function isRunning(status?: string): boolean {
  return status === 'running' || status === 'pending'
}

function normalizeTool(value: unknown): UsageFileTool | undefined {
  if (typeof value !== 'string') return undefined
  if (value === 'bash') return 'shell'
  return FILE_TOOLS.has(value as UsageFileTool) ? (value as UsageFileTool) : undefined
}

function fileStats(target: string): { size: number; mtime: number } | undefined {
  try {
    const stat = fs.statSync(target)
    return { size: stat.size, mtime: stat.mtimeMs }
  } catch {
    return undefined
  }
}

async function loadSqlite(): Promise<typeof import('node:sqlite')> {
  const moduleName = 'node:' + 'sqlite'
  return (await import(moduleName)) as typeof import('node:sqlite')
}

async function openOpencodeDb(dbPath: string): Promise<DatabaseSync> {
  const sqlite = await loadSqlite()
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    db.exec('PRAGMA query_only = ON')
    db.exec('PRAGMA cache_size = -16000')
    try {
      db.exec('PRAGMA mmap_size = 268435456')
    } catch {
      // mmap is best effort.
    }
  } catch {
    // Read-only pragmas are best effort.
  }
  return db
}

function tableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[]
  return new Set(rows.map((row) => String(row.name)))
}

function tableMaxRowid(db: DatabaseSync, table: string): number {
  try {
    const row = db.prepare(`SELECT max(rowid) AS value FROM ${table}`).get() as Row | undefined
    return num(row?.value) ?? 0
  } catch {
    return 0
  }
}

function readCursor(db: DatabaseSync, sourceId: number, table: string): number {
  const row = db
    .prepare('SELECT last_rowid FROM usage_cursors WHERE source_id = ? AND table_name = ?')
    .get(sourceId, table) as Row | undefined
  return num(row?.last_rowid) ?? 0
}

function writeCursor(db: DatabaseSync, sourceId: number, table: string, rowid: number, timeUpdated = 0): void {
  db.prepare(
    `INSERT INTO usage_cursors (source_id, table_name, last_rowid, last_time_updated, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(source_id, table_name) DO UPDATE SET
       last_rowid = excluded.last_rowid,
       last_time_updated = excluded.last_time_updated,
       updated_at = excluded.updated_at`
  ).run(sourceId, table, rowid, timeUpdated, Date.now())
}

function ensureSource(db: DatabaseSync, sourcePath: string, stat: { size: number; mtime: number } | undefined, wal: { size: number; mtime: number } | undefined): SourceRow {
  const key = pathKey(sourcePath)
  const existing = db.prepare('SELECT * FROM usage_sources WHERE path_key = ?').get(key) as SourceRow | undefined
  if (existing) {
    db.prepare(
      `UPDATE usage_sources SET path = ?, db_size = ?, db_mtime = ?, wal_size = ?, wal_mtime = ? WHERE id = ?`
    ).run(sourcePath, stat?.size ?? null, stat?.mtime ?? null, wal?.size ?? null, wal?.mtime ?? null, existing.id)
    return {
      ...existing,
      path: sourcePath,
      db_size: stat?.size ?? null,
      db_mtime: stat?.mtime ?? null,
      wal_size: wal?.size ?? null,
      wal_mtime: wal?.mtime ?? null
    }
  }
  const result = db
    .prepare(
      `INSERT INTO usage_sources (path, path_key, db_size, db_mtime, wal_size, wal_mtime, last_scan_status)
       VALUES (?, ?, ?, ?, ?, ?, 'idle')`
    )
    .run(sourcePath, key, stat?.size ?? null, stat?.mtime ?? null, wal?.size ?? null, wal?.mtime ?? null)
  return {
    id: Number(result.lastInsertRowid),
    path: sourcePath,
    path_key: key,
    db_size: stat?.size ?? null,
    db_mtime: stat?.mtime ?? null,
    wal_size: wal?.size ?? null,
    wal_mtime: wal?.mtime ?? null,
    last_scan_finished_at: null,
    last_scan_status: 'idle'
  }
}

function sourceUnchanged(source: SourceRow, stat?: { size: number; mtime: number }, wal?: { size: number; mtime: number }): boolean {
  if (source.last_scan_status !== 'done' || !source.last_scan_finished_at) return false
  return (
    source.db_size === (stat?.size ?? null) &&
    source.db_mtime === (stat?.mtime ?? null) &&
    source.wal_size === (wal?.size ?? null) &&
    source.wal_mtime === (wal?.mtime ?? null)
  )
}

function readSessions(db: DatabaseSync, tables: Set<string>): Map<string, SessionRef> {
  const sessions = new Map<string, SessionRef>()
  const read = (table: 'session_v2' | 'session', overwrite: boolean): void => {
    if (!tables.has(table)) return
    try {
      const rows = db.prepare(`SELECT id, parent_id, directory FROM ${table}`).all() as Row[]
      for (const row of rows) {
        const id = str(row.id)
        if (!id) continue
        if (!overwrite && sessions.has(id)) continue
        sessions.set(id, {
          id,
          parentId: str(row.parent_id),
          directory: str(row.directory)
        })
      }
    } catch {
      // Older databases may lack optional columns.
    }
  }
  read('session_v2', true)
  read('session', false)
  return sessions
}

function readOpencodeProjects(db: DatabaseSync, tables: Set<string>): Map<string, string> {
  const map = new Map<string, string>()
  if (!tables.has('project')) return map
  try {
    const rows = db.prepare('SELECT id, worktree FROM project').all() as Row[]
    for (const row of rows) {
      const id = str(row.id)
      const worktree = str(row.worktree)
      if (id && worktree) map.set(id, worktree)
    }
  } catch {
    // Optional.
  }
  return map
}

async function loadProjectRefs(): Promise<ProjectRef[]> {
  try {
    const projects = await listProjects()
    return projects
      .filter((project) => project.exists)
      .map((project) => ({ id: project.id, key: pathKey(project.path) }))
      .sort((a, b) => b.key.length - a.key.length)
  } catch {
    return []
  }
}

function matchProject(directory: string | undefined, projects: ProjectRef[]): string | undefined {
  if (!directory) return undefined
  const key = pathKey(directory)
  for (const project of projects) {
    if (key === project.key || key.startsWith(`${project.key}/`)) return project.id
  }
  return undefined
}

async function loadSkillRoots(): Promise<SkillRoots> {
  try {
    const scan = await scanSkills({ includeBuiltins: true, queryOpencode: false })
    const dirs: Array<{ key: string; display: string }> = []
    const flatFiles = new Set<string>()
    const ids: string[] = []
    for (const skill of scan.skills) {
      if (!skill.skillFilePath || !path.isAbsolute(skill.skillFilePath)) continue
      ids.push(skill.id)
      if (skill.flat) {
        flatFiles.add(pathKey(skill.skillFilePath))
      } else {
        const dir = path.dirname(skill.skillFilePath)
        dirs.push({ key: pathKey(dir), display: displayPath(dir) })
      }
    }
    dirs.sort((a, b) => b.key.length - a.key.length)
    return { dirs, flatFiles, ids }
  } catch {
    return { dirs: [], flatFiles: new Set(), ids: [] }
  }
}

function isSkillPath(target: string, roots: SkillRoots): boolean {
  const key = pathKey(target)
  if (roots.flatFiles.has(key)) return true
  return roots.dirs.some((root) => key === root.key || key.startsWith(`${root.key}/`))
}

function tokenizeCommand(command: string): string[] {
  const tokens: string[] = []
  const pattern = /"([^"]*)"|'([^']*)'|`([^`]*)`|([^\s"'`]+)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(command)) && tokens.length < 40) {
    const token = match[1] ?? match[2] ?? match[3] ?? match[4] ?? ''
    if (token) tokens.push(token)
  }
  return tokens
}

function shouldStoreFileTouch(
  tool: UsageFileTool,
  filePath: string | undefined,
  workdir: string | undefined,
  command: string | undefined,
  sessionDirectory: string | undefined,
  roots: SkillRoots
): boolean {
  if (!roots.dirs.length && !roots.flatFiles.size) return true
  if (tool === 'shell') {
    if (!command) return false
    const base = workdir || sessionDirectory
    for (const token of tokenizeCommand(command)) {
      const cleaned = token
        .replace(/^[(("'`]+/, '')
        .replace(/[)"'`,;|&]+$/, '')
        .trim()
      if (!cleaned || cleaned.startsWith('-') || cleaned.startsWith('$') || cleaned.startsWith('%')) continue
      if (roots.dirs.some((root) => cleaned.toLowerCase().includes(root.display.toLowerCase()))) return true
      if (!cleaned.includes('/') && !cleaned.includes('\\')) continue
      const target = path.isAbsolute(cleaned) ? cleaned : base ? path.resolve(base, cleaned) : cleaned
      try {
        if (isSkillPath(target, roots)) return true
      } catch {
        // Ignore invalid tokens.
      }
    }
    return false
  }

  const target = filePath || (tool === 'grep' || tool === 'glob' ? workdir || sessionDirectory : undefined)
  if (!target) return false
  if (target.startsWith('skill://')) return false
  const resolved = path.isAbsolute(target)
    ? target
    : path.resolve(workdir || sessionDirectory || process.cwd(), target)
  try {
    return isSkillPath(resolved, roots)
  } catch {
    return false
  }
}

function sessionProject(
  session: SessionRef | undefined,
  ctx: ScanContext,
  seen = new Set<string>()
): string | undefined {
  if (!session || seen.has(session.id)) return undefined
  seen.add(session.id)
  const direct = matchProject(session.directory, ctx.projects)
  if (direct) return direct
  const worktree = session.projectId ? ctx.opencodeProjects.get(session.projectId) : undefined
  const fromWorktree = matchProject(worktree, ctx.projects)
  if (fromWorktree) return fromWorktree
  if (session.parentId) return sessionProject(ctx.sessions.get(session.parentId), ctx, seen)
  return undefined
}

function upsertSession(db: DatabaseSync, sourceId: number, session: SessionRef, projectId?: string): void {
  db.prepare(
    `INSERT INTO usage_sessions (source_id, session_id, parent_id, directory, directory_key, project_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_id, session_id) DO UPDATE SET
       parent_id = excluded.parent_id,
       directory = excluded.directory,
       directory_key = excluded.directory_key,
       project_id = excluded.project_id`
  ).run(
    sourceId,
    session.id,
    session.parentId ?? null,
    session.directory ?? null,
    session.directory ? pathKey(session.directory) : null,
    projectId ?? null
  )
}

function upsertEvent(
  db: DatabaseSync,
  sourceId: number,
  item: {
    key: string
    sessionId: string
    projectId?: string
    skillId: string
    skillName?: string
    source: UsageSource
    callId?: string
    directory?: string
    timestamp: number
  }
): boolean {
  const result = db
    .prepare(
      `INSERT INTO usage_events
         (source_id, event_key, session_id, project_id, skill_id, skill_name, source, call_id, directory_key, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, event_key) DO UPDATE SET
         project_id = excluded.project_id,
         skill_name = COALESCE(excluded.skill_name, usage_events.skill_name),
         directory_key = COALESCE(excluded.directory_key, usage_events.directory_key),
         timestamp = excluded.timestamp`
    )
    .run(
      sourceId,
      hashKey(item.key),
      item.sessionId,
      item.projectId ?? null,
      item.skillId,
      item.skillName ?? null,
      item.source,
      item.callId ?? null,
      item.directory ? pathKey(item.directory) : null,
      item.timestamp
    )
  return Number(result.changes) > 0
}

function upsertFileTouch(
  db: DatabaseSync,
  sourceId: number,
  item: {
    key: string
    sessionId: string
    projectId?: string
    tool: UsageFileTool
    filePath?: string
    workdir?: string
    command?: string
    timestamp: number
  }
): boolean {
  const result = db
    .prepare(
      `INSERT INTO usage_file_touches
         (source_id, event_key, session_id, project_id, tool, file_path, workdir, command, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, event_key) DO UPDATE SET
         project_id = excluded.project_id,
         file_path = COALESCE(excluded.file_path, usage_file_touches.file_path),
         workdir = COALESCE(excluded.workdir, usage_file_touches.workdir),
         command = COALESCE(excluded.command, usage_file_touches.command),
         timestamp = excluded.timestamp`
    )
    .run(
      sourceId,
      hashKey(item.key),
      item.sessionId,
      item.projectId ?? null,
      item.tool,
      item.filePath ?? null,
      item.workdir ?? null,
      item.command ?? null,
      item.timestamp
    )
  return Number(result.changes) > 0
}

function addPending(db: DatabaseSync, sourceId: number, table: string, rowid: number, sessionId?: string, callId?: string): void {
  const now = Date.now()
  db.prepare(
    `INSERT INTO usage_pending_rows (source_id, table_name, row_id, session_id, call_id, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_id, table_name, row_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`
  ).run(sourceId, table, rowid, sessionId ?? null, callId ?? null, now, now)
}

function removePending(db: DatabaseSync, sourceId: number, table: string, rowid: number): void {
  db.prepare('DELETE FROM usage_pending_rows WHERE source_id = ? AND table_name = ? AND row_id = ?').run(
    sourceId,
    table,
    rowid
  )
}

function report(ctx: ScanContext, phase: UsageScanPhase, message?: string): void {
  if (!ctx.onProgress) return
  const percent =
    ctx.totalRows <= 0
      ? phase === 'done'
        ? 100
        : 0
      : Math.min(99, Math.round((ctx.processedRows / ctx.totalRows) * 100))
  const elapsed = Date.now() - ctx.startedAt
  const etaMs =
    ctx.processedRows > 0 && ctx.totalRows > ctx.processedRows
      ? Math.max(0, Math.round((elapsed / ctx.processedRows) * (ctx.totalRows - ctx.processedRows)))
      : undefined
  ctx.onProgress({
    sourcePath: ctx.source.path,
    mode: ctx.mode,
    phase,
    processedRows: ctx.processedRows,
    totalRows: ctx.totalRows,
    percent,
    etaMs,
    startedAt: ctx.startedAt,
    message
  })
}

function checkCancelled(ctx: ScanContext): void {
  if (ctx.shouldCancel?.()) throw new ScanCancelled()
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

function processToolRow(
  ctx: ScanContext,
  table: string,
  row: Row
): void {
  const rowid = num(row.row_id)
  if (!rowid) return
  ctx.processedRows += 1
  const sessionId = str(row.session_id)
  if (!sessionId) return
  const tool = str(row.tool)
  if (!tool) return
  const callId = str(row.call_id) ?? `row:${rowid}`
  const status = str(row.status)
  const timestamp = num(row.time_created) ?? Date.now()
  const session = ctx.sessions.get(sessionId)
  const projectId = sessionProject(session, ctx)
  const directory = str(row.directory) ?? session?.directory

  if (tool === 'skill') {
    if (isRunning(status)) {
      addPending(ctx.appDb, ctx.source.id, table, rowid, sessionId, callId)
      return
    }
    removePending(ctx.appDb, ctx.source.id, table, rowid)
    if (isFailed(status)) return
    const skillId = str(row.input_id) ?? str(row.input_name)
    if (!skillId) return
    const inserted = upsertEvent(ctx.appDb, ctx.source.id, {
      key: `model:${callId}`,
      sessionId,
      projectId,
      skillId,
      skillName: str(row.metadata_name) ?? str(row.input_name),
      source: 'model',
      callId,
      directory,
      timestamp
    })
    if (inserted) ctx.eventsFound += 1
    return
  }

  const fileTool = normalizeTool(tool)
  if (!fileTool) return
  if (isRunning(status)) {
    addPending(ctx.appDb, ctx.source.id, table, rowid, sessionId, callId)
    return
  }
  removePending(ctx.appDb, ctx.source.id, table, rowid)
  if (isFailed(status)) return
  const filePath = str(row.input_path) ?? str(row.input_file_path)
  const workdir = str(row.workdir)
  const command = str(row.command)
  if (
    !shouldStoreFileTouch(
      fileTool,
      filePath,
      workdir,
      command,
      session?.directory,
      ctx.skillRoots
    )
  ) {
    return
  }
  const inserted = upsertFileTouch(ctx.appDb, ctx.source.id, {
    key: `file:${callId}:${fileTool}:${filePath ?? command ?? ''}`,
    sessionId,
    projectId,
    tool: fileTool,
    filePath,
    workdir,
    command,
    timestamp
  })
  if (inserted) ctx.eventsFound += 1
}

const V2_TOOL_SELECT = `
SELECT
  rowid AS row_id,
  session_id AS session_id,
  call_id AS call_id,
  time_created AS time_created,
  time_updated AS time_updated,
  json_extract(data, '$.name') AS tool,
  json_extract(data, '$.state.status') AS status,
  json_extract(data, '$.state.input.id') AS input_id,
  json_extract(data, '$.state.input.name') AS input_name,
  json_extract(data, '$.state.metadata.name') AS metadata_name,
  json_extract(data, '$.state.metadata.directory') AS directory,
  json_extract(data, '$.state.input.path') AS input_path,
  json_extract(data, '$.state.input.filePath') AS input_file_path,
  json_extract(data, '$.state.input.workdir') AS workdir,
  json_extract(data, '$.state.input.command') AS command
FROM session_part`

const V1_TOOL_SELECT = `
SELECT
  rowid AS row_id,
  session_id AS session_id,
  json_extract(data, '$.callID') AS call_id,
  time_created AS time_created,
  time_updated AS time_updated,
  json_extract(data, '$.tool') AS tool,
  json_extract(data, '$.state.status') AS status,
  json_extract(data, '$.state.input.id') AS input_id,
  json_extract(data, '$.state.input.name') AS input_name,
  json_extract(data, '$.state.metadata.name') AS metadata_name,
  json_extract(data, '$.state.metadata.directory') AS directory,
  json_extract(data, '$.state.input.path') AS input_path,
  json_extract(data, '$.state.input.filePath') AS input_file_path,
  json_extract(data, '$.state.input.workdir') AS workdir,
  json_extract(data, '$.state.input.command') AS command
FROM part`

const V2_TOOL_SQL = `${V2_TOOL_SELECT}
WHERE type = 'tool'
  AND rowid > ?
  AND rowid <= ?
ORDER BY rowid
LIMIT ?`

const V1_TOOL_SQL = `${V1_TOOL_SELECT}
WHERE json_extract(data, '$.type') = 'tool'
  AND rowid > ?
  AND rowid <= ?
ORDER BY rowid
LIMIT ?`

const V2_TOOL_ROW_SQL = `${V2_TOOL_SELECT}
WHERE type = 'tool' AND rowid = ?`

const V1_TOOL_ROW_SQL = `${V1_TOOL_SELECT}
WHERE json_extract(data, '$.type') = 'tool' AND rowid = ?`

async function scanToolTable(
  ctx: ScanContext,
  openDb: DatabaseSync,
  table: 'session_part' | 'part',
  pageSql: string,
  rowSql: string,
  upper: number
): Promise<void> {
  let cursor = readCursor(ctx.appDb, ctx.source.id, table)
  if (cursor > upper) {
    // The source was rebuilt or vacuumed; caller resets all cursors.
    cursor = 0
  }

  const pending = ctx.appDb
    .prepare('SELECT row_id FROM usage_pending_rows WHERE source_id = ? AND table_name = ? ORDER BY row_id')
    .all(ctx.source.id, table) as Row[]
  for (const item of pending) {
    checkCancelled(ctx)
    const rowid = num(item.row_id)
    if (!rowid) continue
    const row = openDb.prepare(rowSql).get(rowid) as Row | undefined
    if (!row) {
      removePending(ctx.appDb, ctx.source.id, table, rowid)
      continue
    }
    transaction(ctx.appDb, () => processToolRow(ctx, table, row))
  }

  while (cursor < upper) {
    checkCancelled(ctx)
    const rows = openDb.prepare(pageSql).all(cursor, upper, SCAN_PAGE_SIZE) as Row[]
    if (!rows.length) {
      transaction(ctx.appDb, () => writeCursor(ctx.appDb, ctx.source.id, table, upper))
      cursor = upper
      break
    }
    const next = num(rows[rows.length - 1]?.row_id) ?? upper
    transaction(ctx.appDb, () => {
      for (const row of rows) processToolRow(ctx, table, row)
      writeCursor(ctx.appDb, ctx.source.id, table, next)
    })
    cursor = next
    report(ctx, 'parts', table === 'part' ? '读取旧版会话记录' : '读取 V2 工具调用')
    await yieldToEventLoop()
  }
}

async function scanMessages(ctx: ScanContext, openDb: DatabaseSync, upper: number): Promise<void> {
  const table = 'session_message'
  let cursor = readCursor(ctx.appDb, ctx.source.id, table)
  if (cursor > upper) cursor = 0
  const sql = `
    SELECT
      rowid AS row_id,
      session_id AS session_id,
      type AS message_type,
      time_created AS time_created,
      CASE
        WHEN type = 'user' THEN (
          SELECT json_group_array(json_object(
            'id', json_extract(j.value, '$.id'),
            'name', json_extract(j.value, '$.name')
          ))
          FROM json_each(session_message.data, '$.skills') j
        )
        ELSE json_extract(data, '$.skill')
      END AS payload,
      CASE WHEN type = 'skill' THEN json_extract(data, '$.name') ELSE NULL END AS skill_name
    FROM session_message
    WHERE type IN ('user', 'skill')
      AND rowid > ?
      AND rowid <= ?
      AND json_valid(data)
    ORDER BY rowid
    LIMIT ?`

  while (cursor < upper) {
    checkCancelled(ctx)
    const rows = openDb.prepare(sql).all(cursor, upper, SCAN_PAGE_SIZE) as Row[]
    if (!rows.length) {
      transaction(ctx.appDb, () => writeCursor(ctx.appDb, ctx.source.id, table, upper))
      cursor = upper
      break
    }
    const next = num(rows[rows.length - 1]?.row_id) ?? upper
    transaction(ctx.appDb, () => {
      for (const row of rows) {
        ctx.processedRows += 1
        const rowid = num(row.row_id)
        const sessionId = str(row.session_id)
        if (!rowid || !sessionId) continue
        const session = ctx.sessions.get(sessionId)
        const projectId = sessionProject(session, ctx)
        const directory = session?.directory
        const timestamp = num(row.time_created) ?? Date.now()
        const messageType = str(row.message_type)
        const payload = str(row.payload)
        if (!payload) continue
        if (messageType === 'skill') {
          const skillId = payload
          const inserted = upsertEvent(ctx.appDb, ctx.source.id, {
            key: `message:${skillId}:${timestamp}`,
            sessionId,
            projectId,
            skillId,
            skillName: str(row.skill_name),
            source: 'message',
            directory,
            timestamp
          })
          if (inserted) ctx.eventsFound += 1
          continue
        }
        let skills: unknown
        try {
          skills = JSON.parse(payload)
        } catch {
          continue
        }
        if (!Array.isArray(skills)) continue
        for (const item of skills) {
          if (!item || typeof item !== 'object') continue
          const record = item as Record<string, unknown>
          const skillId = str(record.id) ?? str(record.name)
          if (!skillId) continue
          const inserted = upsertEvent(ctx.appDb, ctx.source.id, {
            key: `user:${skillId}:${timestamp}`,
            sessionId,
            projectId,
            skillId,
            skillName: str(record.name) ?? skillId,
            source: 'user',
            directory,
            timestamp
          })
          if (inserted) ctx.eventsFound += 1
        }
      }
      writeCursor(ctx.appDb, ctx.source.id, table, next)
    })
    cursor = next
    report(ctx, 'messages', '读取用户 @ 技能记录')
    await yieldToEventLoop()
  }
}

function refreshSessions(ctx: ScanContext, openDb: DatabaseSync): void {
  const sessions = readSessions(openDb, tableNames(openDb))
  transaction(ctx.appDb, () => {
    ctx.appDb.prepare('DELETE FROM usage_sessions WHERE source_id = ?').run(ctx.source.id)
    ctx.sessions.clear()
    for (const session of sessions.values()) {
      const projectId = sessionProject(session, { ...ctx, sessions })
      ctx.sessions.set(session.id, { ...session, projectId })
      upsertSession(ctx.appDb, ctx.source.id, session, projectId)
    }
  })
}

function clearSourceData(db: DatabaseSync, sourceId: number): void {
  transaction(db, () => {
    db.prepare('DELETE FROM usage_events WHERE source_id = ?').run(sourceId)
    db.prepare('DELETE FROM usage_file_touches WHERE source_id = ?').run(sourceId)
    db.prepare('DELETE FROM usage_cursors WHERE source_id = ?').run(sourceId)
    db.prepare('DELETE FROM usage_pending_rows WHERE source_id = ?').run(sourceId)
  })
}

function countRows(db: DatabaseSync, sourceId: number): { events: number; fileTouches: number } {
  const events = db.prepare('SELECT COUNT(*) AS count FROM usage_events WHERE source_id = ?').get(sourceId) as Row
  const touches = db.prepare('SELECT COUNT(*) AS count FROM usage_file_touches WHERE source_id = ?').get(sourceId) as Row
  return { events: num(events.count) ?? 0, fileTouches: num(touches.count) ?? 0 }
}

export async function syncUsageDb(options: UsageSyncOptions = {}): Promise<UsageSyncResult> {
  const startedAt = Date.now()
  const dbInfo = await findOpencodeDb(options.dbPath)
  if (!dbInfo.path) {
    return {
      ok: false,
      skipped: false,
      reason: dbInfo.error ?? '未找到 OpenCode 会话数据库',
      events: 0,
      fileTouches: 0,
      processedRows: 0,
      durationMs: Date.now() - startedAt
    }
  }

  const appDb = await getAppDb()
  const stat = fileStats(dbInfo.path)
  const wal = fileStats(`${dbInfo.path}-wal`)
  const source = ensureSource(appDb, dbInfo.path, stat, wal)

  if (!options.force && !options.rebuild && sourceUnchanged(source, stat, wal)) {
    const counts = countRows(appDb, source.id)
    return {
      ok: true,
      skipped: true,
      reason: '源数据库没有变化',
      sourcePath: dbInfo.path,
      events: counts.events,
      fileTouches: counts.fileTouches,
      processedRows: 0,
      durationMs: Date.now() - startedAt
    }
  }

  if (options.rebuild) clearSourceData(appDb, source.id)

  const openDb = await openOpencodeDb(dbInfo.path)
  const runRow = appDb
    .prepare(
      `INSERT INTO usage_scan_runs (source_id, mode, status, started_at)
       VALUES (?, ?, 'running', ?)`
    )
    .run(source.id, options.rebuild ? 'rebuild' : source.last_scan_finished_at ? 'incremental' : 'initial', startedAt)
  const runId = Number(runRow.lastInsertRowid)

  appDb
    .prepare(`UPDATE usage_sources SET last_scan_started_at = ?, last_scan_status = 'running', last_error = NULL WHERE id = ?`)
    .run(startedAt, source.id)

  try {
    const tables = tableNames(openDb)
    if (!tables.has('session') && !tables.has('session_v2')) {
      throw new Error('OpenCode 数据库缺少 session 表')
    }
    if (!tables.has('session_part') && !tables.has('part') && !tables.has('session_message')) {
      throw new Error('OpenCode 数据库缺少会话内容表')
    }

    const projects = await loadProjectRefs()
    const skillRoots = await loadSkillRoots()
    const opencodeProjects = readOpencodeProjects(openDb, tables)
    const sessions = readSessions(openDb, tables)
    const ctx: ScanContext = {
      appDb,
      source,
      sessions,
      projects,
      opencodeProjects,
      skillRoots,
      mode: options.rebuild ? 'rebuild' : source.last_scan_finished_at ? 'incremental' : 'initial',
      startedAt,
      processedRows: 0,
      totalRows: 0,
      eventsFound: 0,
      onProgress: options.onProgress,
      shouldCancel: options.shouldCancel
    }

    // Sessions are cheap and keep project mapping fresh.
    report(ctx, 'sessions', '更新会话目录')
    refreshSessions(ctx, openDb)

    const upperV2 = tables.has('session_part') ? tableMaxRowid(openDb, 'session_part') : 0
    const upperV1 = tables.has('part') ? tableMaxRowid(openDb, 'part') : 0
    const upperMessages = tables.has('session_message') ? tableMaxRowid(openDb, 'session_message') : 0
    const cursorV2 = readCursor(appDb, source.id, 'session_part')
    const cursorV1 = readCursor(appDb, source.id, 'part')
    const cursorMessages = readCursor(appDb, source.id, 'session_message')

    if (upperV2 < cursorV2 || upperV1 < cursorV1 || upperMessages < cursorMessages) {
      clearSourceData(appDb, source.id)
      ctx.processedRows = 0
    }

    const startV2 = Math.max(0, Math.min(readCursor(appDb, source.id, 'session_part'), upperV2))
    const startV1 = Math.max(0, Math.min(readCursor(appDb, source.id, 'part'), upperV1))
    const startMessages = Math.max(0, Math.min(readCursor(appDb, source.id, 'session_message'), upperMessages))
    ctx.totalRows = Math.max(0, upperV2 - startV2) + Math.max(0, upperV1 - startV1) + Math.max(0, upperMessages - startMessages)

    if (tables.has('session_part')) {
      await scanToolTable(ctx, openDb, 'session_part', V2_TOOL_SQL, V2_TOOL_ROW_SQL, upperV2)
    }
    if (tables.has('part')) {
      await scanToolTable(ctx, openDb, 'part', V1_TOOL_SQL, V1_TOOL_ROW_SQL, upperV1)
    }
    if (tables.has('session_message')) {
      await scanMessages(ctx, openDb, upperMessages)
    }

    const counts = countRows(appDb, source.id)
    const finishedAt = Date.now()
    appDb
      .prepare(
        `UPDATE usage_sources SET
           last_scan_finished_at = ?, last_scan_status = 'done', last_error = NULL,
           db_size = ?, db_mtime = ?, wal_size = ?, wal_mtime = ?,
           fingerprint = ?
         WHERE id = ?`
      )
      .run(
        finishedAt,
        stat?.size ?? null,
        stat?.mtime ?? null,
        wal?.size ?? null,
        wal?.mtime ?? null,
        `${upperV2}:${upperV1}:${upperMessages}:${counts.events}:${counts.fileTouches}`,
        source.id
      )
    appDb
      .prepare(
        `UPDATE usage_scan_runs SET status = 'done', finished_at = ?, processed_rows = ?, total_rows = ?, events_found = ? WHERE id = ?`
      )
      .run(finishedAt, ctx.processedRows, ctx.totalRows, ctx.eventsFound, runId)
    ctx.processedRows = ctx.totalRows
    report(ctx, 'done', '用量索引已更新')

    return {
      ok: true,
      skipped: false,
      sourcePath: dbInfo.path,
      events: counts.events,
      fileTouches: counts.fileTouches,
      processedRows: ctx.processedRows,
      durationMs: Date.now() - startedAt
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const cancelled = error instanceof ScanCancelled
    appDb
      .prepare(`UPDATE usage_sources SET last_scan_status = ?, last_error = ? WHERE id = ?`)
      .run(cancelled ? 'cancelled' : 'error', cancelled ? null : message, source.id)
    appDb
      .prepare(`UPDATE usage_scan_runs SET status = ?, finished_at = ?, error = ? WHERE id = ?`)
      .run(cancelled ? 'cancelled' : 'error', Date.now(), message, runId)
    return {
      ok: false,
      skipped: false,
      reason: message,
      sourcePath: dbInfo.path,
      events: 0,
      fileTouches: 0,
      processedRows: 0,
      durationMs: Date.now() - startedAt
    }
  } finally {
    openDb.close()
  }
}

function emptyOverview(days: number, dbPath?: string, scannedAt = 0): UsageOverview {
  const to = Date.now()
  return {
    available: true,
    ...(dbPath ? { dbPath } : {}),
    scannedAt,
    range: {
      days,
      to,
      ...(days > 0 ? { from: to - days * 86_400_000 } : {})
    },
    totals: {
      calls: 0,
      modelCalls: 0,
      userMentions: 0,
      otherCalls: 0,
      fileTouches: 0,
      skillsUsed: 0
    },
    skills: [],
    warnings: []
  }
}

interface SourceSummary {
  id: number
  path: string
  last_scan_finished_at: number | null
  last_error: string | null
}

function primarySource(db: DatabaseSync): SourceSummary | undefined {
  return db
    .prepare(
      `SELECT id, path, last_scan_finished_at, last_error FROM usage_sources
       ORDER BY last_scan_finished_at DESC, id ASC LIMIT 1`
    )
    .get() as SourceSummary | undefined
}

export async function getUsageOverviewFromDb(
  query: UsageQuery = {},
  context: { enabled?: boolean; skills?: unknown[]; projects?: unknown[] } = {}
): Promise<UsageOverview> {
  const days = Math.max(0, Math.floor(query.days ?? 0))
  if (context.enabled === false) {
    return {
      ...emptyOverview(days),
      available: false,
      reason: 'disabled',
      message: '用量统计已在设置中关闭'
    }
  }

  const db = await getAppDb()
  const source = primarySource(db)
  if (!source) {
    const info = await findOpencodeDb(query.dbPath)
    return {
      ...emptyOverview(days, info.path),
      warnings: ['尚未建立用量索引，正在准备首次扫描']
    }
  }

  const from = days > 0 ? Date.now() - days * 86_400_000 : 0
  const where: string[] = ['timestamp >= ?']
  const params: Array<string | number> = [from]
  const touchWhere: string[] = ['timestamp >= ?']
  const touchParams: Array<string | number> = [from]
  if (query.projectId) {
    where.push('project_id = ?')
    params.push(query.projectId)
    touchWhere.push('project_id = ?')
    touchParams.push(query.projectId)
  }
  if (query.skillId) {
    where.push('skill_id = ?')
    params.push(query.skillId)
  }

  const eventRows = db
    .prepare(
      `SELECT event_key, session_id, project_id, skill_id, skill_name, source, call_id, timestamp
       FROM usage_events WHERE ${where.join(' AND ')} ORDER BY timestamp ASC`
    )
    .all(...params) as Row[]
  const touchRows = db
    .prepare(
      `SELECT event_key, session_id, project_id, tool, file_path, workdir, command, timestamp
       FROM usage_file_touches WHERE ${touchWhere.join(' AND ')} ORDER BY timestamp ASC`
    )
    .all(...touchParams) as Row[]
  const sessionRows = db
    .prepare('SELECT session_id, parent_id, directory FROM usage_sessions WHERE source_id = ?')
    .all(source.id) as Row[]

  const sessions = new Map<string, RawSession>()
  for (const row of sessionRows) {
    const id = str(row.session_id)
    if (!id) continue
    sessions.set(id, {
      id,
      parentId: str(row.parent_id),
      directory: str(row.directory)
    })
  }

  const activations: RawActivation[] = []
  for (const row of eventRows) {
    activations.push({
      key: str(row.event_key) ?? '',
      skillId: str(row.skill_id) ?? '',
      skillName: str(row.skill_name),
      source: (str(row.source) as UsageSource) ?? 'model',
      timestamp: num(row.timestamp) ?? 0,
      sessionId: str(row.session_id) ?? '',
      projectId: str(row.project_id)
    })
  }

  const fileTouches: RawFileTouch[] = []
  for (const row of touchRows) {
    const tool = str(row.tool) as UsageFileTool | undefined
    if (!tool || !FILE_TOOLS.has(tool)) continue
    fileTouches.push({
      key: str(row.event_key) ?? '',
      timestamp: num(row.timestamp) ?? 0,
      sessionId: str(row.session_id) ?? '',
      tool,
      filePath: str(row.file_path),
      workdir: str(row.workdir),
      command: str(row.command),
      projectId: str(row.project_id)
    })
  }

  const raw: RawUsageData = {
    dbPath: source.path,
    scannedAt: source.last_scan_finished_at ?? 0,
    sessions,
    opencodeProjects: new Map(),
    activations,
    fileTouches,
    warnings: source.last_error ? [source.last_error] : []
  }

  return getUsageOverviewFromRaw(raw, { ...query, days }, context as never)
}

export async function getSkillUsageFromDb(
  skillId: string,
  query: UsageQuery = {},
  context: { enabled?: boolean } = {}
): Promise<SkillUsageResult> {
  const overview = await getUsageOverviewFromDb({ ...query, skillId }, context)
  return {
    available: overview.available,
    reason: overview.reason,
    message: overview.message,
    dbPath: overview.dbPath,
    scannedAt: overview.scannedAt,
    range: overview.range,
    skill: overview.skills.find((skill) => skill.skillId === skillId),
    warnings: overview.warnings
  }
}

export async function getUsageDbStatus(): Promise<UsageDbStatus> {
  const db = await getAppDb()
  const source = primarySource(db)
  const count = (sql: string): number => {
    const row = db.prepare(sql).get() as Row | undefined
    return num(row?.count) ?? 0
  }
  const status: UsageDbStatus = {
    available: Boolean(source),
    appDbPath: getDbPath(),
    sourcePath: source?.path,
    lastScanAt: source?.last_scan_finished_at ?? undefined,
    events: count('SELECT COUNT(*) AS count FROM usage_events'),
    fileTouches: count('SELECT COUNT(*) AS count FROM usage_file_touches'),
    skills: count('SELECT COUNT(DISTINCT skill_id) AS count FROM usage_events'),
    pendingRows: count('SELECT COUNT(*) AS count FROM usage_pending_rows'),
    sources: count('SELECT COUNT(*) AS count FROM usage_sources'),
    running: false,
    error: source?.last_error ?? undefined
  }
  if (!source) {
    const info = await findOpencodeDb()
    status.reason = info.path ? 'not-found' : 'not-found'
    status.message = info.path ? '尚未建立用量索引' : '未找到 OpenCode 会话数据库'
  }
  return status
}

export async function clearUsageDb(): Promise<void> {
  const db = await getAppDb()
  transaction(db, () => {
    db.prepare('DELETE FROM usage_events').run()
    db.prepare('DELETE FROM usage_file_touches').run()
    db.prepare('DELETE FROM usage_sessions').run()
    db.prepare('DELETE FROM usage_cursors').run()
    db.prepare('DELETE FROM usage_pending_rows').run()
    db.prepare('DELETE FROM usage_scan_runs').run()
  })
}

export async function rebuildUsageDb(options: Omit<UsageSyncOptions, 'rebuild'> = {}): Promise<UsageSyncResult> {
  return syncUsageDb({ ...options, rebuild: true, force: true })
}

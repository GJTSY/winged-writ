import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  SkillSummary,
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
import { listProjects } from './projects.js'
import {
  findOpencodeDb,
  getUsageOverviewFromRaw,
  validateOpencodeSchema,
  type RawActivation,
  type RawFileTouch,
  type RawSession,
  type RawUsageData,
  type ResolvedFileTouch
} from './opencode-usage.js'
import {
  createRangeMatcher,
  loadProjectPathRefs,
  reconcileUsageAttribution,
  type RangeMatcher
} from './project-path-history.js'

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
  fingerprint?: string | null
}

interface SkillRoots {
  baseDirs: Array<{ key: string; dir: string; skillId: string }>
  flatFiles: Map<string, string>
  hasSkills: boolean
}

interface SessionRef {
  id: string
  parentId?: string
  directory?: string
  opencodeProjectId?: string
  projectId?: string
}

interface ScanContext {
  appDb: DatabaseSync
  source: SourceRow
  sessions: Map<string, SessionRef>
  matcher: RangeMatcher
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
  return status === 'error' || status === 'failed' || status === 'cancelled'
}

const COMPLETED_STATUSES = new Set(['completed', 'success', 'done'])

function isCompletedStatus(status?: string): boolean {
  return Boolean(status && COMPLETED_STATUSES.has(status))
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

function sourcePageSignature(db: DatabaseSync): string {
  try {
    const count = db.prepare('PRAGMA page_count').get() as Row | undefined
    const size = db.prepare('PRAGMA page_size').get() as Row | undefined
    const pages = num(Object.values(count ?? {})[0]) ?? 0
    const pageSize = num(Object.values(size ?? {})[0]) ?? 0
    return `pg:${pages}:${pageSize}`
  } catch {
    return 'pg:0:0'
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
    last_scan_status: 'idle',
    fingerprint: null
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
      let rows: Row[]
      try {
        rows = db.prepare(`SELECT id, parent_id, directory, project_id FROM ${table}`).all() as Row[]
      } catch {
        rows = db.prepare(`SELECT id, parent_id, directory FROM ${table}`).all() as Row[]
      }
      for (const row of rows) {
        const id = str(row.id)
        if (!id) continue
        if (!overwrite && sessions.has(id)) continue
        sessions.set(id, {
          id,
          parentId: str(row.parent_id),
          directory: str(row.directory),
          opencodeProjectId: str(row.project_id)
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

function loadMatcher(appDb: DatabaseSync): RangeMatcher {
  try {
    return createRangeMatcher(loadProjectPathRefs(appDb))
  } catch {
    return createRangeMatcher([])
  }
}

async function loadSkillRoots(): Promise<SkillRoots> {
  try {
    const byKey = new Map<string, SkillSummary>()
    const addScan = async (projectPath: string | undefined, includeBuiltins: boolean): Promise<void> => {
      const scan = await scanSkills({ projectPath, includeBuiltins, queryOpencode: false })
      for (const skill of scan.skills) {
        if (!skill.editable || !skill.skillFilePath || !path.isAbsolute(skill.skillFilePath)) continue
        if (!byKey.has(skill.key)) byKey.set(skill.key, skill)
      }
    }
    await addScan(undefined, true)
    try {
      for (const project of await listProjects()) {
        if (project.exists) await addScan(project.path, false)
      }
    } catch {
      // A damaged project registry should not break global skill indexing.
    }
    const ordered = [...byKey.values()].sort((a, b) => Number(a.shadowed) - Number(b.shadowed))
    const claimedIds = new Set<string>()
    const baseDirs: Array<{ key: string; dir: string; skillId: string }> = []
    const flatFiles = new Map<string, string>()
    for (const skill of ordered) {
      if (claimedIds.has(skill.id)) continue
      claimedIds.add(skill.id)
      if (skill.flat) {
        flatFiles.set(pathKey(skill.skillFilePath), skill.id)
      } else {
        const dir = path.dirname(skill.skillFilePath)
        baseDirs.push({ key: pathKey(dir), dir, skillId: skill.id })
      }
    }
    baseDirs.sort((a, b) => b.key.length - a.key.length)
    return { baseDirs, flatFiles, hasSkills: baseDirs.length > 0 || flatFiles.size > 0 }
  } catch {
    return { baseDirs: [], flatFiles: new Map(), hasSkills: false }
  }
}

function isDirectorySafe(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

function mapPathToSkill(
  target: string,
  roots: SkillRoots,
  approximate: boolean
): ResolvedFileTouch | null {
  const key = pathKey(target)
  const flatSkill = roots.flatFiles.get(key)
  if (flatSkill) {
    return { skillId: flatSkill, filePath: path.basename(target), kind: 'file', approximate }
  }
  for (const base of roots.baseDirs) {
    if (key !== base.key && !key.startsWith(`${base.key}/`)) continue
    const relative = displayPath(path.relative(base.dir, target)) || '.'
    const directory = isDirectorySafe(target)
    return {
      skillId: base.skillId,
      filePath: directory && relative !== '.' ? `${relative}/` : relative,
      kind: directory ? 'directory' : 'file',
      approximate
    }
  }
  return null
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

function resolveFileTouches(
  tool: UsageFileTool,
  filePath: string | undefined,
  workdir: string | undefined,
  command: string | undefined,
  sessionDirectory: string | undefined,
  roots: SkillRoots
): ResolvedFileTouch[] {
  if (!roots.hasSkills) return []
  if (tool === 'shell') {
    if (!command) return []
    const base = workdir || sessionDirectory
    const results: ResolvedFileTouch[] = []
    const seen = new Set<string>()
    for (const token of tokenizeCommand(command)) {
      const cleaned = token
        .replace(/^[(("'`]+/, '')
        .replace(/[)"'`,;|&]+$/, '')
        .trim()
      if (!cleaned || cleaned.startsWith('-') || cleaned.startsWith('$') || cleaned.startsWith('%')) continue
      if (/^[a-z]+=/i.test(cleaned) && !cleaned.includes('/') && !cleaned.includes('\\')) continue
      if (
        !cleaned.includes('/') &&
        !cleaned.includes('\\') &&
        !/\.(?:py|js|mjs|cjs|ts|tsx|ps1|sh|bash|rb|go|rs|java|md)$/i.test(cleaned)
      ) {
        continue
      }
      const target = path.isAbsolute(cleaned) ? path.normalize(cleaned) : base ? path.resolve(base, cleaned) : cleaned
      if (isDirectorySafe(target)) continue
      const mapped = mapPathToSkill(target, roots, true)
      if (!mapped) continue
      const key = `${mapped.skillId}:${mapped.filePath}`
      if (seen.has(key)) continue
      seen.add(key)
      results.push(mapped)
    }
    return results
  }

  const target = filePath || (tool === 'grep' || tool === 'glob' ? workdir || sessionDirectory : undefined)
  if (!target) return []
  if (target.startsWith('skill://')) return []
  const base = workdir || sessionDirectory
  const resolved = path.isAbsolute(target) ? path.normalize(target) : base ? path.resolve(base, target) : target
  if (!path.isAbsolute(resolved)) return []
  const mapped = mapPathToSkill(resolved, roots, false)
  return mapped ? [mapped] : []
}

function sessionProject(
  session: SessionRef | undefined,
  ctx: ScanContext,
  timestamp: number,
  seen = new Set<string>()
): string | undefined {
  if (!session || seen.has(session.id)) return undefined
  seen.add(session.id)
  const direct = ctx.matcher.matchDirectory(session.directory, timestamp)
  if (direct) return direct
  const worktree = session.opencodeProjectId ? ctx.opencodeProjects.get(session.opencodeProjectId) : undefined
  const fromWorktree = ctx.matcher.matchDirectory(worktree, timestamp)
  if (fromWorktree) return fromWorktree
  if (session.parentId) return sessionProject(ctx.sessions.get(session.parentId), ctx, timestamp, seen)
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
    skillId: string
    filePath: string
    kind: 'file' | 'directory'
    approximate: boolean
    timestamp: number
  }
): boolean {
  const result = db
    .prepare(
      `INSERT INTO usage_file_touches
         (source_id, event_key, session_id, project_id, tool, skill_id, file_path, kind, approximate, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, event_key) DO UPDATE SET
         project_id = excluded.project_id,
         timestamp = excluded.timestamp`
    )
    .run(
      sourceId,
      hashKey(item.key),
      item.sessionId,
      item.projectId ?? null,
      item.tool,
      item.skillId,
      item.filePath,
      item.kind,
      item.approximate ? 1 : 0,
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
  const directory = str(row.directory) ?? session?.directory
  const projectId = sessionProject(session, ctx, timestamp)

  if (tool === 'skill') {
    if (isFailed(status)) {
      removePending(ctx.appDb, ctx.source.id, table, rowid)
      return
    }
    if (!isCompletedStatus(status)) {
      addPending(ctx.appDb, ctx.source.id, table, rowid, sessionId, callId)
      return
    }
    removePending(ctx.appDb, ctx.source.id, table, rowid)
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
  if (isFailed(status)) {
    removePending(ctx.appDb, ctx.source.id, table, rowid)
    return
  }
  if (!isCompletedStatus(status)) {
    addPending(ctx.appDb, ctx.source.id, table, rowid, sessionId, callId)
    return
  }
  removePending(ctx.appDb, ctx.source.id, table, rowid)
  const filePath = str(row.input_path) ?? str(row.input_file_path)
  const workdir = str(row.workdir)
  const command = str(row.command)
  const resolvedTouches = resolveFileTouches(
    fileTool,
    filePath,
    workdir,
    command,
    session?.directory,
    ctx.skillRoots
  )
  for (const resolved of resolvedTouches) {
    const inserted = upsertFileTouch(ctx.appDb, ctx.source.id, {
      key: `file:${callId}:${fileTool}:${resolved.skillId}:${resolved.filePath}:${resolved.kind}`,
      sessionId,
      projectId,
      tool: fileTool,
      skillId: resolved.skillId,
      filePath: resolved.filePath,
      kind: resolved.kind,
      approximate: Boolean(resolved.approximate),
      timestamp
    })
    if (inserted) ctx.eventsFound += 1
  }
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
        const timestamp = num(row.time_created) ?? Date.now()
        const projectId = sessionProject(session, ctx, timestamp)
        const directory = session?.directory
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
      const projectId = sessionProject(session, { ...ctx, sessions }, Date.now())
      ctx.sessions.set(session.id, { ...session, projectId })
      upsertSession(ctx.appDb, ctx.source.id, { ...session, projectId }, projectId)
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
    const schemaError = validateOpencodeSchema(openDb, tables)
    if (schemaError) {
      throw Object.assign(new Error(schemaError), { code: 'OPENCODE_SCHEMA_UNSUPPORTED' })
    }

    const matcher = loadMatcher(appDb)
    const skillRoots = await loadSkillRoots()
    const opencodeProjects = readOpencodeProjects(openDb, tables)
    const sessions = readSessions(openDb, tables)
    const ctx: ScanContext = {
      appDb,
      source,
      sessions,
      matcher,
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
    const pageSignature = sourcePageSignature(openDb)
    const previousPageSignature = source.fingerprint?.split('|')[0]
    const pageChanged = Boolean(previousPageSignature && previousPageSignature !== pageSignature)
    const cursorInvalid =
      upperV2 < cursorV2 ||
      upperV1 < cursorV1 ||
      upperMessages < cursorMessages ||
      pageChanged

    if (cursorInvalid) {
      // 不删除已索引历史：只重置游标并安全重扫，依靠 event_key 去重保持幂等。
      appDb
        .prepare('DELETE FROM usage_cursors WHERE source_id = ?')
        .run(source.id)
      appDb
        .prepare('DELETE FROM usage_pending_rows WHERE source_id = ?')
        .run(source.id)
      ctx.processedRows = 0
    }

    const startV2 = cursorInvalid ? 0 : Math.max(0, Math.min(cursorV2, upperV2))
    const startV1 = cursorInvalid ? 0 : Math.max(0, Math.min(cursorV1, upperV1))
    const startMessages = cursorInvalid ? 0 : Math.max(0, Math.min(cursorMessages, upperMessages))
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

    // 路径区间可能在扫描期间被迁移/重定位更新，扫描末尾做一次幂等归属校正。
    try {
      reconcileUsageAttribution(appDb)
    } catch {
      // 归属校正失败不应破坏已建立的索引；下次迁移或扫描会重试。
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
        `${pageSignature}|${upperV2}:${upperV1}:${upperMessages}:${counts.events}:${counts.fileTouches}`,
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
    const unsupported = (error as { code?: string }).code === 'OPENCODE_SCHEMA_UNSUPPORTED'
    const status = cancelled ? 'cancelled' : unsupported ? 'unsupported' : 'error'
    appDb
      .prepare(`UPDATE usage_sources SET last_scan_status = ?, last_error = ? WHERE id = ?`)
      .run(status, cancelled ? null : message, source.id)
    appDb
      .prepare(`UPDATE usage_scan_runs SET status = ?, finished_at = ?, error = ? WHERE id = ?`)
      .run(status, Date.now(), message, runId)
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
  last_scan_status?: string | null
  last_error: string | null
}

function primarySource(db: DatabaseSync): SourceSummary | undefined {
  return db
    .prepare(
      `SELECT id, path, last_scan_finished_at, last_scan_status, last_error FROM usage_sources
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
      `SELECT source_id, event_key, session_id, project_id, skill_id, skill_name, source, call_id, timestamp
       FROM usage_events WHERE ${where.join(' AND ')}
       GROUP BY event_key
       ORDER BY timestamp ASC`
    )
    .all(...params) as Row[]
  const touchRows = db
    .prepare(
      `SELECT source_id, event_key, session_id, project_id, tool, skill_id, file_path, kind, approximate, timestamp
       FROM usage_file_touches WHERE ${touchWhere.join(' AND ')}
       GROUP BY event_key
       ORDER BY timestamp ASC`
    )
    .all(...touchParams) as Row[]
  const sessionRows = db
    .prepare(
      'SELECT source_id, session_id, parent_id, directory, project_id FROM usage_sessions ORDER BY source_id ASC'
    )
    .all() as Row[]

  const sessions = new Map<string, RawSession>()
  for (const row of sessionRows) {
    const id = str(row.session_id)
    const sourceId = num(row.source_id)
    if (!id || sourceId === undefined) continue
    sessions.set(`${sourceId}\u0000${id}`, {
      id,
      sourceId,
      parentId: str(row.parent_id),
      directory: str(row.directory),
      storedProjectId: str(row.project_id)
    })
  }

  const activations: RawActivation[] = []
  for (const row of eventRows) {
    activations.push({
      key: str(row.event_key) ?? '',
      skillId: str(row.skill_id) ?? '',
      skillName: str(row.skill_name),
      sourceId: num(row.source_id),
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
    const skillId = str(row.skill_id)
    const filePath = str(row.file_path)
    if (!skillId || !filePath) continue
    const kind = str(row.kind) === 'directory' ? 'directory' : 'file'
    const approximate = num(row.approximate) === 1
    fileTouches.push({
      key: str(row.event_key) ?? '',
      sourceId: num(row.source_id),
      timestamp: num(row.timestamp) ?? 0,
      sessionId: str(row.session_id) ?? '',
      tool,
      projectId: str(row.project_id),
      resolved: [{ skillId, filePath, kind, ...(approximate ? { approximate: true } : {}) }]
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
  const unsupported = source?.last_scan_status === 'unsupported'
  const status: UsageDbStatus = {
    available: Boolean(source) && !unsupported,
    ...(unsupported
      ? { reason: 'unsupported' as const, message: source?.last_error ?? 'OpenCode 数据库结构不受支持' }
      : {}),
    appDbPath: getDbPath(),
    sourcePath: source?.path,
    lastScanAt: source?.last_scan_finished_at ?? undefined,
    events: count('SELECT COUNT(*) AS count FROM usage_events'),
    fileTouches: count('SELECT COUNT(*) AS count FROM usage_file_touches'),
    skills: count('SELECT COUNT(DISTINCT skill_id) AS count FROM usage_events'),
    pendingRows: count('SELECT COUNT(*) AS count FROM usage_pending_rows'),
    sources: count('SELECT COUNT(*) AS count FROM usage_sources'),
    running: false,
    error: unsupported ? undefined : (source?.last_error ?? undefined)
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

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  SkillSummary,
  SkillUsageResult,
  SkillUsageStats,
  UsageDbStatus,
  UsageFileStats,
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
  validateOpencodeSchema,
  type ResolvedFileTouch
} from './opencode-usage.js'
import {
  createRangeMatcher,
  loadProjectPathRefs,
  projectPathRangesSignature,
  readUsagePathRangesReconcileSignature,
  reconcileUsageAttribution,
  type RangeMatcher
} from './project-path-history.js'
import { withUsageLock } from './project-lock.js'
import {
  clearAllUsageEpisodes,
  drainDirtyUsageEpisodes,
  rebuildUsageEpisodesForSource
} from './usage-episodes.js'

type Row = Record<string, unknown>

const FILE_TOOLS = new Set<UsageFileTool>(['read', 'edit', 'write', 'grep', 'glob', 'shell'])
const SCAN_PAGE_SIZE = 500
const PENDING_PAGE_SIZE = 200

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
  directoryCache: Map<string, boolean>
  hasSkills: boolean
}

type PreparedStatement = ReturnType<DatabaseSync['prepare']>

interface ScanStatements {
  upsertSession: PreparedStatement
  insertEvent: PreparedStatement
  updateEvent: PreparedStatement
  insertFileTouch: PreparedStatement
  updateFileTouch: PreparedStatement
  upsertPending: PreparedStatement
  deletePending: PreparedStatement
  upsertCursor: PreparedStatement
}

interface SourceFingerprintV2 {
  version: 2
  schemaVersion: number
  fileIdentity: string
  pageCount: number
  pageSize: number
  tables: Record<string, { upper: number; anchor?: string | null }>
  counts?: { events: number; fileTouches: number }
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
  statements: ScanStatements
  onProgress?: (progress: UsageScanProgress) => void
  shouldCancel?: () => boolean
}

interface ParsedToolRow {
  rowId: number
  sessionId?: string
  callId?: string
  timestamp: number
  tool?: string
  status?: string
  inputId?: string
  inputName?: string
  metadataName?: string
  directory?: string
  inputPath?: string
  inputFilePath?: string
  workdir?: string
  command?: string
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

function sourceSchemaVersion(db: DatabaseSync): number {
  try {
    const row = db.prepare('PRAGMA schema_version').get() as Row | undefined
    return num(Object.values(row ?? {})[0]) ?? 0
  } catch {
    return 0
  }
}

function sourcePageInfo(db: DatabaseSync): { pageCount: number; pageSize: number } {
  try {
    const count = db.prepare('PRAGMA page_count').get() as Row | undefined
    const size = db.prepare('PRAGMA page_size').get() as Row | undefined
    return {
      pageCount: num(Object.values(count ?? {})[0]) ?? 0,
      pageSize: num(Object.values(size ?? {})[0]) ?? 0
    }
  } catch {
    return { pageCount: 0, pageSize: 0 }
  }
}

function sourceFileIdentity(filePath: string): string {
  try {
    const info = fs.statSync(filePath)
    return `${Number(info.dev)}:${Number(info.ino)}`
  } catch {
    return ''
  }
}

function parseSourceFingerprint(value: string | null | undefined): SourceFingerprintV2 | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(value) as Partial<SourceFingerprintV2>
    if (
      parsed.version !== 2 ||
      typeof parsed.schemaVersion !== 'number' ||
      typeof parsed.fileIdentity !== 'string' ||
      typeof parsed.pageCount !== 'number' ||
      !parsed.tables ||
      typeof parsed.tables !== 'object'
    ) {
      return undefined
    }
    return parsed as SourceFingerprintV2
  } catch {
    // 旧版 fingerprint 不是 JSON；调用方会做一次安全重扫。
    return undefined
  }
}

function tableAnchor(db: DatabaseSync, table: string, rowid: number, tables: Set<string>): string | null {
  if (!tables.has(table) || rowid <= 0) return null
  try {
    const row = db.prepare(`SELECT rowid FROM ${table} WHERE rowid = ?`).get(rowid) as Row | undefined
    if (!row) return null
    if (table === 'session_part') {
      const hit = db
        .prepare('SELECT message_id, ordinal FROM session_part WHERE rowid = ?')
        .get(rowid) as Row | undefined
      return hit ? JSON.stringify([hit.message_id ?? null, hit.ordinal ?? null]) : null
    }
    if (table === 'part' || table === 'session_message') {
      const hit = db.prepare(`SELECT id FROM ${table} WHERE rowid = ?`).get(rowid) as Row | undefined
      return hit ? JSON.stringify([hit.id ?? null]) : null
    }
    return JSON.stringify([row.rowid ?? rowid])
  } catch {
    return null
  }
}

function sourceFingerprintChanged(
  previous: SourceFingerprintV2 | undefined,
  current: { schemaVersion: number; fileIdentity: string; pageCount: number },
  hadScan: boolean
): boolean {
  if (!hadScan) return false
  if (!previous) return true
  if (previous.schemaVersion !== current.schemaVersion) return true
  if (previous.fileIdentity && current.fileIdentity && previous.fileIdentity !== current.fileIdentity) return true
  // 正常写入会让 page_count 增长；只有缩小才可能表示 VACUUM/收缩，作为辅助重置信号。
  if (current.pageCount > 0 && previous.pageCount > 0 && current.pageCount < previous.pageCount) return true
  return false
}

function readCursor(db: DatabaseSync, sourceId: number, table: string): number {
  const row = db
    .prepare('SELECT last_rowid FROM usage_cursors WHERE source_id = ? AND table_name = ?')
    .get(sourceId, table) as Row | undefined
  return num(row?.last_rowid) ?? 0
}

function writeCursor(
  db: DatabaseSync,
  sourceId: number,
  table: string,
  rowid: number,
  timeUpdated = 0,
  statement?: PreparedStatement
): void {
  const stmt =
    statement ??
    db.prepare(
      `INSERT INTO usage_cursors (source_id, table_name, last_rowid, last_time_updated, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(source_id, table_name) DO UPDATE SET
         last_rowid = excluded.last_rowid,
         last_time_updated = excluded.last_time_updated,
         updated_at = excluded.updated_at`
    )
  stmt.run(sourceId, table, rowid, timeUpdated, Date.now())
}

function createScanStatements(db: DatabaseSync): ScanStatements {
  return {
    upsertSession: db.prepare(
      `INSERT INTO usage_sessions (source_id, session_id, parent_id, directory, directory_key, project_id)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, session_id) DO UPDATE SET
         parent_id = excluded.parent_id,
         directory = excluded.directory,
         directory_key = excluded.directory_key,
         project_id = excluded.project_id`
    ),
    insertEvent: db.prepare(
      `INSERT INTO usage_events
         (source_id, event_key, session_id, project_id, skill_id, skill_name, source, call_id, directory_key, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, event_key) DO NOTHING`
    ),
    updateEvent: db.prepare(
      `UPDATE usage_events SET
         project_id = ?,
         skill_name = COALESCE(?, skill_name),
         directory_key = COALESCE(?, directory_key),
         timestamp = ?
       WHERE source_id = ? AND event_key = ?`
    ),
    insertFileTouch: db.prepare(
      `INSERT INTO usage_file_touches
         (source_id, event_key, session_id, project_id, tool, skill_id, file_path, kind, approximate, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, event_key) DO NOTHING`
    ),
    updateFileTouch: db.prepare(
      `UPDATE usage_file_touches SET project_id = ?, timestamp = ?
       WHERE source_id = ? AND event_key = ?`
    ),
    upsertPending: db.prepare(
      `INSERT INTO usage_pending_rows (source_id, table_name, row_id, session_id, call_id, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, table_name, row_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`
    ),
    deletePending: db.prepare(
      'DELETE FROM usage_pending_rows WHERE source_id = ? AND table_name = ? AND row_id = ?'
    ),
    upsertCursor: db.prepare(
      `INSERT INTO usage_cursors (source_id, table_name, last_rowid, last_time_updated, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(source_id, table_name) DO UPDATE SET
         last_rowid = excluded.last_rowid,
         last_time_updated = excluded.last_time_updated,
         updated_at = excluded.updated_at`
    )
  }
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
    return {
      baseDirs,
      flatFiles,
      directoryCache: new Map(),
      hasSkills: baseDirs.length > 0 || flatFiles.size > 0
    }
  } catch {
    return { baseDirs: [], flatFiles: new Map(), directoryCache: new Map(), hasSkills: false }
  }
}

function isDirectorySafe(target: string, roots?: SkillRoots): boolean {
  const key = roots ? pathKey(target) : undefined
  if (roots && key !== undefined) {
    const cached = roots.directoryCache.get(key)
    if (cached !== undefined) return cached
  }
  let value = false
  try {
    value = fs.statSync(target).isDirectory()
  } catch {
    value = false
  }
  if (roots && key !== undefined) roots.directoryCache.set(key, value)
  return value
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
    const directory = isDirectorySafe(target, roots)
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
      const mapped = mapPathToSkill(target, roots, true)
      if (!mapped) continue
      // shell 命令本身是近似引用；目录不算被访问的文件。
      if (isDirectorySafe(target, roots)) continue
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

function upsertSession(
  db: DatabaseSync,
  statement: PreparedStatement,
  sourceId: number,
  session: SessionRef,
  projectId?: string
): void {
  statement.run(
    sourceId,
    session.id,
    session.parentId ?? null,
    session.directory ?? null,
    session.directory ? pathKey(session.directory) : null,
    projectId ?? null
  )
}

function upsertEvent(
  ctx: ScanContext,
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
  const eventKey = hashKey(item.key)
  const inserted = ctx.statements.insertEvent.run(
    ctx.source.id,
    eventKey,
    item.sessionId,
    item.projectId ?? null,
    item.skillId,
    item.skillName ?? null,
    item.source,
    item.callId ?? null,
    item.directory ? pathKey(item.directory) : null,
    item.timestamp
  )
  if (Number(inserted.changes) > 0) return true
  ctx.statements.updateEvent.run(
    item.projectId ?? null,
    item.skillName ?? null,
    item.directory ? pathKey(item.directory) : null,
    item.timestamp,
    ctx.source.id,
    eventKey
  )
  return false
}

function upsertFileTouch(
  ctx: ScanContext,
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
  const eventKey = hashKey(item.key)
  const inserted = ctx.statements.insertFileTouch.run(
    ctx.source.id,
    eventKey,
    item.sessionId,
    item.projectId ?? null,
    item.tool,
    item.skillId,
    item.filePath,
    item.kind,
    item.approximate ? 1 : 0,
    item.timestamp
  )
  if (Number(inserted.changes) > 0) return true
  ctx.statements.updateFileTouch.run(item.projectId ?? null, item.timestamp, ctx.source.id, eventKey)
  return false
}

function addPending(
  ctx: ScanContext,
  pendingSet: Set<number>,
  table: string,
  rowid: number,
  sessionId?: string,
  callId?: string
): void {
  const now = Date.now()
  ctx.statements.upsertPending.run(ctx.source.id, table, rowid, sessionId ?? null, callId ?? null, now, now)
  pendingSet.add(rowid)
}

function removePending(ctx: ScanContext, pendingSet: Set<number>, table: string, rowid: number): void {
  // 绝大多数新行从未进入 pending，避免为每条完成记录都准备并执行 DELETE。
  if (!pendingSet.has(rowid)) return
  ctx.statements.deletePending.run(ctx.source.id, table, rowid)
  pendingSet.delete(rowid)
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

function parsePayload(raw: unknown): unknown[] | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function normalizeToolRow(row: Row, table: 'session_part' | 'part'): ParsedToolRow | null {
  const rowId = num(row.row_id)
  if (!rowId) return null
  const values = parsePayload(row.payload)
  if (!values) return null
  const base = table === 'part' ? 1 : 0
  return {
    rowId,
    sessionId: str(row.session_id),
    callId: table === 'part' ? str(values[0]) : str(row.call_id),
    timestamp: num(row.time_created) ?? Date.now(),
    tool: str(values[base]),
    status: str(values[base + 1]),
    inputId: str(values[base + 2]),
    inputName: str(values[base + 3]),
    metadataName: str(values[base + 4]),
    directory: str(values[base + 5]),
    inputPath: str(values[base + 6]),
    inputFilePath: str(values[base + 7]),
    workdir: str(values[base + 8]),
    command: str(values[base + 9])
  }
}

function processToolRow(
  ctx: ScanContext,
  table: string,
  row: ParsedToolRow,
  pendingSet: Set<number>
): void {
  ctx.processedRows += 1
  const sessionId = row.sessionId
  if (!sessionId) return
  const tool = row.tool
  if (!tool) return
  const callId = row.callId ?? `row:${row.rowId}`
  const timestamp = row.timestamp
  const session = ctx.sessions.get(sessionId)
  const directory = row.directory ?? session?.directory
  const projectId = sessionProject(session, ctx, timestamp)

  if (tool === 'skill') {
    if (isFailed(row.status)) {
      removePending(ctx, pendingSet, table, row.rowId)
      return
    }
    if (!isCompletedStatus(row.status)) {
      addPending(ctx, pendingSet, table, row.rowId, sessionId, callId)
      return
    }
    removePending(ctx, pendingSet, table, row.rowId)
    const skillId = row.inputId ?? row.inputName
    if (!skillId) return
    const inserted = upsertEvent(ctx, {
      key: `model:${callId}`,
      sessionId,
      projectId,
      skillId,
      skillName: row.metadataName ?? row.inputName,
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
  if (isFailed(row.status)) {
    removePending(ctx, pendingSet, table, row.rowId)
    return
  }
  if (!isCompletedStatus(row.status)) {
    addPending(ctx, pendingSet, table, row.rowId, sessionId, callId)
    return
  }
  removePending(ctx, pendingSet, table, row.rowId)
  const filePath = row.inputPath ?? row.inputFilePath
  const resolvedTouches = resolveFileTouches(
    fileTool,
    filePath,
    row.workdir,
    row.command,
    session?.directory,
    ctx.skillRoots
  )
  for (const resolved of resolvedTouches) {
    const inserted = upsertFileTouch(ctx, {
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
  json_extract(
    data,
    '$.name',
    '$.state.status',
    '$.state.input.id',
    '$.state.input.name',
    '$.state.metadata.name',
    '$.state.metadata.directory',
    '$.state.input.path',
    '$.state.input.filePath',
    '$.state.input.workdir',
    '$.state.input.command'
  ) AS payload
FROM session_part`

const V1_TOOL_SELECT = `
SELECT
  rowid AS row_id,
  session_id AS session_id,
  time_created AS time_created,
  time_updated AS time_updated,
  json_extract(
    data,
    '$.callID',
    '$.tool',
    '$.state.status',
    '$.state.input.id',
    '$.state.input.name',
    '$.state.metadata.name',
    '$.state.metadata.directory',
    '$.state.input.path',
    '$.state.input.filePath',
    '$.state.input.workdir',
    '$.state.input.command'
  ) AS payload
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

  const pageStmt = openDb.prepare(pageSql)
  const rowStmt = openDb.prepare(rowSql)
  const pending = ctx.appDb
    .prepare('SELECT row_id FROM usage_pending_rows WHERE source_id = ? AND table_name = ? ORDER BY row_id')
    .all(ctx.source.id, table) as Row[]
  const pendingSet = new Set<number>()
  for (const item of pending) {
    const rowid = num(item.row_id)
    if (rowid) pendingSet.add(rowid)
  }

  let pendingChunk: Array<{ rowid: number; row: Row | undefined }> = []
  const flushPending = (): void => {
    if (!pendingChunk.length) return
    const chunk = pendingChunk
    pendingChunk = []
    transaction(ctx.appDb, () => {
      for (const item of chunk) {
        if (!item.row) {
          ctx.statements.deletePending.run(ctx.source.id, table, item.rowid)
          pendingSet.delete(item.rowid)
          continue
        }
        const parsed = normalizeToolRow(item.row, table)
        if (!parsed) {
          ctx.statements.deletePending.run(ctx.source.id, table, item.rowid)
          pendingSet.delete(item.rowid)
          continue
        }
        processToolRow(ctx, table, parsed, pendingSet)
      }
    })
  }
  for (const item of pending) {
    checkCancelled(ctx)
    const rowid = num(item.row_id)
    if (!rowid) continue
    pendingChunk.push({ rowid, row: rowStmt.get(rowid) as Row | undefined })
    if (pendingChunk.length >= PENDING_PAGE_SIZE) flushPending()
  }
  flushPending()

  while (cursor < upper) {
    checkCancelled(ctx)
    const rows = pageStmt.all(cursor, upper, SCAN_PAGE_SIZE) as Row[]
    if (!rows.length) {
      transaction(ctx.appDb, () => writeCursor(ctx.appDb, ctx.source.id, table, upper, 0, ctx.statements.upsertCursor))
      cursor = upper
      break
    }
    const next = num(rows[rows.length - 1]?.row_id) ?? upper
    const parsedRows: ParsedToolRow[] = []
    for (const row of rows) {
      const parsed = normalizeToolRow(row, table)
      if (parsed) parsedRows.push(parsed)
    }
    transaction(ctx.appDb, () => {
      for (const row of parsedRows) processToolRow(ctx, table, row, pendingSet)
      writeCursor(ctx.appDb, ctx.source.id, table, next, 0, ctx.statements.upsertCursor)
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

  const pageStmt = openDb.prepare(sql)
  while (cursor < upper) {
    checkCancelled(ctx)
    const rows = pageStmt.all(cursor, upper, SCAN_PAGE_SIZE) as Row[]
    if (!rows.length) {
      transaction(ctx.appDb, () => writeCursor(ctx.appDb, ctx.source.id, table, upper, 0, ctx.statements.upsertCursor))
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
          const inserted = upsertEvent(ctx, {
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
          const inserted = upsertEvent(ctx, {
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
      writeCursor(ctx.appDb, ctx.source.id, table, next, 0, ctx.statements.upsertCursor)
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
      ctx.sessions.set(session.id, { ...session })
    }
    for (const session of sessions.values()) {
      const projectId = sessionProject(session, ctx, Date.now())
      ctx.sessions.set(session.id, { ...session, projectId })
      upsertSession(ctx.appDb, ctx.statements.upsertSession, ctx.source.id, { ...session, projectId }, projectId)
    }
  })
}

function clearSourceData(db: DatabaseSync, sourceId: number): void {
  transaction(db, () => {
    db.prepare('DELETE FROM usage_events WHERE source_id = ?').run(sourceId)
    db.prepare('DELETE FROM usage_file_touches WHERE source_id = ?').run(sourceId)
    db.prepare('DELETE FROM usage_cursors WHERE source_id = ?').run(sourceId)
    db.prepare('DELETE FROM usage_pending_rows WHERE source_id = ?').run(sourceId)
    db.prepare('DELETE FROM usage_episodes WHERE source_id = ?').run(sourceId)
  })
}

function countRows(db: DatabaseSync, sourceId: number): { events: number; fileTouches: number } {
  const events = db.prepare('SELECT COUNT(*) AS count FROM usage_events WHERE source_id = ?').get(sourceId) as Row
  const touches = db.prepare('SELECT COUNT(*) AS count FROM usage_file_touches WHERE source_id = ?').get(sourceId) as Row
  return { events: num(events.count) ?? 0, fileTouches: num(touches.count) ?? 0 }
}

async function syncUsageDbUnlocked(options: UsageSyncOptions = {}): Promise<UsageSyncResult> {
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

  // 上次扫描可能被强杀/取消，触发器登记的脏分组仍留在库里；扫描前先补算。
  if (!options.rebuild) drainDirtyUsageEpisodes(appDb)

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

  if (options.rebuild) {
    clearSourceData(appDb, source.id)
  }

  const openDb = await openOpencodeDb(dbInfo.path)
  // 使用锁后仍可能看到上次进程被强杀留下的 running 记录；启动新扫描前标记为中断。
  appDb
    .prepare(
      `UPDATE usage_scan_runs
       SET status = 'interrupted', finished_at = ?, error = COALESCE(error, '上次扫描未完成')
       WHERE source_id = ? AND status = 'running'`
    )
    .run(startedAt, source.id)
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
      statements: createScanStatements(appDb),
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
    const sourceSchema = sourceSchemaVersion(openDb)
    const sourcePages = sourcePageInfo(openDb)
    const fileIdentity = sourceFileIdentity(dbInfo.path)
    const previousFingerprint = parseSourceFingerprint(source.fingerprint)
    const fingerprintChanged = sourceFingerprintChanged(
      previousFingerprint,
      { schemaVersion: sourceSchema, fileIdentity, pageCount: sourcePages.pageCount },
      Boolean(source.last_scan_finished_at)
    )
    const cursorTableChecks: Array<[string, number]> = [
      ['session_part', cursorV2],
      ['part', cursorV1],
      ['session_message', cursorMessages]
    ]
    let anchorChanged = false
    if (!fingerprintChanged && previousFingerprint) {
      for (const [table, cursor] of cursorTableChecks) {
        if (cursor <= 0) continue
        const previousTable = previousFingerprint.tables?.[table]
        if (!previousTable || !Object.prototype.hasOwnProperty.call(previousTable, 'anchor')) {
          anchorChanged = true
          break
        }
        const currentAnchor = tableAnchor(openDb, table, cursor, tables)
        if ((previousTable.anchor ?? null) !== currentAnchor) {
          anchorChanged = true
          break
        }
      }
    }
    const cursorInvalid =
      fingerprintChanged ||
      anchorChanged ||
      upperV2 < cursorV2 ||
      upperV1 < cursorV1 ||
      upperMessages < cursorMessages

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

    // 路径区间可能在扫描期间被迁移/重定位更新；区间未变时跳过全量归属校正。
    try {
      const currentRanges = projectPathRangesSignature(appDb)
      if (readUsagePathRangesReconcileSignature(appDb) !== currentRanges) {
        reconcileUsageAttribution(appDb)
      }
    } catch {
      // 归属校正失败不应破坏已建立的索引；下次迁移或扫描会重试。
    }

    if (options.rebuild) {
      rebuildUsageEpisodesForSource(appDb, source.id)
    } else {
      drainDirtyUsageEpisodes(appDb)
    }

    const counts = countRows(appDb, source.id)
    const tablesFingerprint: Record<string, { upper: number; anchor: string | null }> = {}
    if (tables.has('session_part')) {
      tablesFingerprint.session_part = { upper: upperV2, anchor: tableAnchor(openDb, 'session_part', upperV2, tables) }
    }
    if (tables.has('part')) {
      tablesFingerprint.part = { upper: upperV1, anchor: tableAnchor(openDb, 'part', upperV1, tables) }
    }
    if (tables.has('session_message')) {
      tablesFingerprint.session_message = {
        upper: upperMessages,
        anchor: tableAnchor(openDb, 'session_message', upperMessages, tables)
      }
    }
    const fingerprint: SourceFingerprintV2 = {
      version: 2,
      schemaVersion: sourceSchema,
      fileIdentity,
      pageCount: sourcePages.pageCount,
      pageSize: sourcePages.pageSize,
      tables: tablesFingerprint,
      counts
    }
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
        JSON.stringify(fingerprint),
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

export async function syncUsageDb(options: UsageSyncOptions = {}): Promise<UsageSyncResult> {
  return withUsageLock(() => syncUsageDbUnlocked(options))
}

function emptyRange(days: number): UsageOverview['range'] {
  const to = Date.now()
  return { days, to, ...(days > 0 ? { from: to - days * 86_400_000 } : {}) }
}

function emptyTotals(): UsageOverview['totals'] {
  return {
    calls: 0,
    useEpisodes: 0,
    modelCalls: 0,
    userMentions: 0,
    otherCalls: 0,
    fileTouches: 0,
    maintenanceEpisodes: 0,
    skillsUsed: 0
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
      useEpisodes: 0,
      modelCalls: 0,
      userMentions: 0,
      otherCalls: 0,
      fileTouches: 0,
      maintenanceEpisodes: 0,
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

interface UsageProjectRef {
  id: string
  name: string
  path: string
}

interface UsageSkillMeta {
  name: string
  key?: string
  scope?: SkillSummary['scope']
  matched: boolean
}

export interface UsageOverviewContext {
  enabled?: boolean
  skills?: SkillSummary[]
  projects?: UsageProjectRef[]
}

async function loadUsageSkillMetadata(context: UsageOverviewContext): Promise<Map<string, UsageSkillMeta>> {
  const map = new Map<string, UsageSkillMeta>()
  let skills = context.skills
  if (!skills) {
    try {
      skills = (await scanSkills({ includeBuiltins: true, queryOpencode: false })).skills
    } catch {
      skills = []
    }
  }
  const ordered = [...skills].sort((a, b) => Number(a.shadowed) - Number(b.shadowed))
  for (const skill of ordered) {
    if (map.get(skill.id)?.matched) continue
    map.set(skill.id, {
      name: skill.name || skill.id,
      key: skill.key,
      scope: skill.scope,
      matched: true
    })
  }
  return map
}

async function loadUsageProjects(context: UsageOverviewContext): Promise<UsageProjectRef[]> {
  if (context.projects) return context.projects
  try {
    return (await listProjects()).map((project) => ({ id: project.id, name: project.name, path: project.path }))
  } catch {
    return []
  }
}

interface DbSessionRef {
  sourceId: number
  sessionId: string
  parentId?: string
  directory?: string
  storedProjectId?: string
}

function loadDbSessions(db: DatabaseSync): Map<string, DbSessionRef> {
  const rows = db
    .prepare('SELECT source_id, session_id, parent_id, directory, project_id FROM usage_sessions')
    .all() as Row[]
  const sessions = new Map<string, DbSessionRef>()
  for (const row of rows) {
    const sourceId = num(row.source_id)
    const sessionId = str(row.session_id)
    if (sourceId === undefined || !sessionId) continue
    sessions.set(`${sourceId}\u0000${sessionId}`, {
      sourceId,
      sessionId,
      parentId: str(row.parent_id),
      directory: str(row.directory),
      storedProjectId: str(row.project_id)
    })
  }
  return sessions
}

function resolveDbSessionProject(
  sourceId: number | undefined,
  sessionId: string | undefined,
  sessions: Map<string, DbSessionRef>,
  projectPrefixes: Array<{ id: string; key: string }>,
  seen = new Set<string>()
): string | undefined {
  if (sourceId === undefined || !sessionId) return undefined
  const key = `${sourceId}\u0000${sessionId}`
  if (seen.has(key)) return undefined
  seen.add(key)
  const session = sessions.get(key)
  if (!session) return undefined
  if (session.storedProjectId) return session.storedProjectId
  if (session.directory) {
    const directoryKey = pathKey(session.directory)
    for (const project of projectPrefixes) {
      if (directoryKey === project.key || directoryKey.startsWith(`${project.key}/`)) return project.id
    }
  }
  if (session.parentId) {
    return resolveDbSessionProject(sourceId, session.parentId, sessions, projectPrefixes, seen)
  }
  return undefined
}

interface EventGroupRecord {
  skillId: string
  skillName?: string
  source: string
  projectKey?: string
  calls: number
  lastTs: number
  firstTs: number
}

async function queryUsageFromDb(
  db: DatabaseSync,
  source: SourceSummary,
  query: UsageQuery,
  context: UsageOverviewContext
): Promise<UsageOverview> {
  const days = Math.max(0, Math.floor(query.days ?? 0))
  const range = emptyRange(days)
  const from = range.from ?? 0
  const [skillMeta, projects] = await Promise.all([
    loadUsageSkillMetadata(context),
    loadUsageProjects(context)
  ])
  const projectNames = new Map(projects.map((project) => [project.id, project.name]))
  const projectPrefixes = projects
    .map((project) => ({ id: project.id, key: pathKey(project.path) }))
    .filter((project) => Boolean(project.id && project.key))
    .sort((a, b) => b.key.length - a.key.length)

  const records: EventGroupRecord[] = []
  const eventWhere = ['timestamp >= ?', 'project_id IS NOT NULL', "project_id <> ''"]
  const eventParams: Array<string | number> = [from]
  if (query.projectId) {
    eventWhere.push('project_id = ?')
    eventParams.push(query.projectId)
  }
  if (query.skillId) {
    eventWhere.push('skill_id = ?')
    eventParams.push(query.skillId)
  }
  const eventRows = db
    .prepare(
      `SELECT skill_id, source, project_id, skill_name, COUNT(*) AS calls,
              MAX(timestamp) AS last_ts, MIN(timestamp) AS first_ts
       FROM usage_events INDEXED BY ${query.projectId ? 'usage_event_project_group_idx' : 'usage_event_group_idx'}
       WHERE ${eventWhere.join(' AND ')}
       GROUP BY skill_id, source, project_id, skill_name`
    )
    .all(...eventParams) as Row[]
  for (const row of eventRows) {
    const skillId = str(row.skill_id) ?? ''
    const calls = num(row.calls) ?? 0
    if (!calls) continue
    records.push({
      skillId,
      skillName: str(row.skill_name),
      source: str(row.source) ?? 'model',
      projectKey: str(row.project_id),
      calls,
      lastTs: num(row.last_ts) ?? 0,
      firstTs: num(row.first_ts) ?? 0
    })
  }

  if (!query.projectId) {
    const nullWhere = ['timestamp >= ?', "(project_id IS NULL OR project_id = '')"]
    const nullParams: Array<string | number> = [from]
    if (query.skillId) {
      nullWhere.push('skill_id = ?')
      nullParams.push(query.skillId)
    }
    const nullRows = db
      .prepare(
        `SELECT source_id, session_id, skill_id, source, skill_name, COUNT(*) AS calls,
                MAX(timestamp) AS last_ts, MIN(timestamp) AS first_ts
         FROM usage_events
         WHERE ${nullWhere.join(' AND ')}
         GROUP BY source_id, session_id, skill_id, source, skill_name`
      )
      .all(...nullParams) as Row[]
    if (nullRows.length) {
      const sessions = loadDbSessions(db)
      for (const row of nullRows) {
        const skillId = str(row.skill_id) ?? ''
        const calls = num(row.calls) ?? 0
        if (!calls) continue
        const sourceId = num(row.source_id)
        const sessionId = str(row.session_id)
        const projectKey = resolveDbSessionProject(sourceId, sessionId, sessions, projectPrefixes)
        records.push({
          skillId,
          skillName: str(row.skill_name),
          source: str(row.source) ?? 'model',
          projectKey,
          calls,
          lastTs: num(row.last_ts) ?? 0,
          firstTs: num(row.first_ts) ?? 0
        })
      }
    }
  }

  const touchWhere = [
    'timestamp >= ?',
    "skill_id <> ''",
    "file_path <> ''",
    "tool IN ('read', 'edit', 'write', 'grep', 'glob', 'shell')"
  ]
  const touchParams: Array<string | number> = [from]
  if (query.projectId) {
    touchWhere.push('project_id = ?')
    touchParams.push(query.projectId)
  }
  if (query.skillId) {
    touchWhere.push('skill_id = ?')
    touchParams.push(query.skillId)
  }
  const touchRows = db
    .prepare(
      `SELECT skill_id, file_path, kind, tool, COUNT(*) AS count,
              MAX(timestamp) AS last_ts, MAX(approximate) AS approximate
       FROM usage_file_touches INDEXED BY ${query.projectId ? 'usage_file_project_group_idx' : 'usage_file_group_idx'}
       WHERE ${touchWhere.join(' AND ')}
       GROUP BY skill_id, file_path, kind, tool`
    )
    .all(...touchParams) as Row[]

  const episodeWhere = ['ended_at >= ?']
  const episodeParams: Array<string | number> = [from]
  if (query.projectId) {
    episodeWhere.push('project_id = ?')
    episodeParams.push(query.projectId)
  }
  if (query.skillId) {
    episodeWhere.push('skill_id = ?')
    episodeParams.push(query.skillId)
  }
  const episodeRows = db
    .prepare(
      `SELECT skill_id, kind, COUNT(*) AS episodes, MAX(ended_at) AS last_ts
       FROM usage_episodes
       WHERE ${episodeWhere.join(' AND ')}
       GROUP BY skill_id, kind`
    )
    .all(...episodeParams) as Row[]

  // 项目过滤时，project_id 为空的回合沿用当前事件查询的会话目录/父会话回退规则。
  const episodeNullRows: Row[] = []
  if (query.projectId) {
    const nullWhere = ["ended_at >= ?", "(project_id IS NULL OR project_id = '')"]
    const nullParams: Array<string | number> = [from]
    if (query.skillId) {
      nullWhere.push('skill_id = ?')
      nullParams.push(query.skillId)
    }
    const rows = db
      .prepare(
        `SELECT source_id, session_id, skill_id, kind, COUNT(*) AS episodes, MAX(ended_at) AS last_ts
         FROM usage_episodes
         WHERE ${nullWhere.join(' AND ')}
         GROUP BY source_id, session_id, skill_id, kind`
      )
      .all(...nullParams) as Row[]
    if (rows.length) {
      const sessions = loadDbSessions(db)
      for (const row of rows) {
        const sourceId = num(row.source_id)
        const sessionId = str(row.session_id)
        const skillId = str(row.skill_id)
        if (sourceId === undefined || !sessionId || !skillId) continue
        if (resolveDbSessionProject(sourceId, sessionId, sessions, projectPrefixes) !== query.projectId) continue
        episodeNullRows.push(row)
      }
    }
  }

  const nameCandidates = new Map<string, { firstTs: number; skillName?: string }>()
  for (const record of records) {
    const existing = nameCandidates.get(record.skillId)
    if (!existing || record.firstTs < existing.firstTs) {
      nameCandidates.set(record.skillId, { firstTs: record.firstTs, skillName: record.skillName })
    }
  }

  const stats = new Map<string, SkillUsageStats>()
  const fileStats = new Map<string, Map<string, UsageFileStats>>()
  const projectCounts = new Map<string, Map<string, number>>()
  const ensure = (skillId: string): SkillUsageStats => {
    const existing = stats.get(skillId)
    if (existing) return existing
    const meta = skillMeta.get(skillId)
    const candidate = nameCandidates.get(skillId)
    const next: SkillUsageStats = {
      skillId,
      skillKey: meta?.key,
      name: meta?.name ?? (candidate?.skillName || skillId),
      scope: meta?.scope,
      matched: Boolean(meta?.matched),
      calls: 0,
      useEpisodes: 0,
      modelCalls: 0,
      userMentions: 0,
      otherCalls: 0,
      fileTouches: 0,
      maintenanceEpisodes: 0,
      files: [],
      projects: []
    }
    stats.set(skillId, next)
    fileStats.set(skillId, new Map())
    return next
  }

  const episodeLatestUse = new Map<string, number>()
  const applyEpisodeRow = (row: Row): void => {
    const skillId = str(row.skill_id)
    const kind = str(row.kind)
    const count = num(row.episodes) ?? 0
    if (!skillId || !count || (kind !== 'use' && kind !== 'maintenance')) return
    const item = ensure(skillId)
    const lastTs = num(row.last_ts) ?? 0
    if (kind === 'use') {
      item.useEpisodes += count
      if (lastTs > (episodeLatestUse.get(skillId) ?? 0)) episodeLatestUse.set(skillId, lastTs)
    } else {
      item.maintenanceEpisodes += count
      if (lastTs > (item.lastMaintainedAt ?? 0)) item.lastMaintainedAt = lastTs
    }
  }
  for (const row of episodeRows) applyEpisodeRow(row)
  for (const row of episodeNullRows) applyEpisodeRow(row)

  for (const record of records) {
    const item = ensure(record.skillId)
    item.calls += record.calls
    if (record.source === 'model') item.modelCalls += record.calls
    else if (record.source === 'user') item.userMentions += record.calls
    else item.otherCalls += record.calls
    if (!item.lastUsedAt || record.lastTs > item.lastUsedAt) item.lastUsedAt = record.lastTs
    const key = record.projectKey ?? '__none__'
    const counts = projectCounts.get(record.skillId) ?? new Map<string, number>()
    counts.set(key, (counts.get(key) ?? 0) + record.calls)
    projectCounts.set(record.skillId, counts)
  }

  for (const row of touchRows) {
    const skillId = str(row.skill_id)
    const filePath = str(row.file_path)
    const tool = str(row.tool) as UsageFileTool | undefined
    const count = num(row.count) ?? 0
    if (!skillId || !filePath || !tool || !FILE_TOOLS.has(tool) || !count) continue
    const kind = str(row.kind) === 'directory' ? 'directory' : 'file'
    const lastUsedAt = num(row.last_ts) ?? 0
    const approximate = (num(row.approximate) ?? 0) > 0
    const item = ensure(skillId)
    item.fileTouches += count
    const byPath = fileStats.get(skillId) ?? new Map<string, UsageFileStats>()
    const key = `${kind}:${filePath}`
    const existing = byPath.get(key)
    if (existing) {
      existing.count += count
      existing.tools[tool] = (existing.tools[tool] ?? 0) + count
      if (!existing.lastUsedAt || lastUsedAt > existing.lastUsedAt) existing.lastUsedAt = lastUsedAt
      existing.approximate = Boolean(existing.approximate || approximate)
    } else {
      byPath.set(key, {
        path: filePath,
        kind,
        count,
        tools: { [tool]: count },
        lastUsedAt,
        ...(approximate ? { approximate: true } : {})
      })
    }
    fileStats.set(skillId, byPath)
  }

  for (const item of stats.values()) {
    const epLatest = episodeLatestUse.get(item.skillId)
    if (epLatest && (!item.lastUsedAt || epLatest > item.lastUsedAt)) item.lastUsedAt = epLatest
    item.files = [...(fileStats.get(item.skillId)?.values() ?? [])].sort(
      (a, b) => b.count - a.count || a.path.localeCompare(b.path)
    )
    if (!item.lastUsedAt) {
      let latest = 0
      for (const file of item.files) {
        if ((file.lastUsedAt ?? 0) > latest) latest = file.lastUsedAt ?? 0
      }
      if (latest) item.lastUsedAt = latest
    }
    const counts = projectCounts.get(item.skillId)
    item.projects = counts
      ? [...counts.entries()]
          .map(([id, count]) => ({
            projectId: id === '__none__' ? undefined : id,
            name: id === '__none__' ? '未匹配项目' : (projectNames.get(id) ?? id),
            calls: count
          }))
          .sort((a, b) => b.calls - a.calls)
      : []
  }

  const skills = [...stats.values()].sort(
    (a, b) =>
      Number(b.matched) - Number(a.matched) ||
      b.calls - a.calls ||
      b.fileTouches - a.fileTouches ||
      a.name.localeCompare(b.name, 'zh-CN')
  )

  const totals = emptyTotals()
  for (const item of skills) {
    totals.calls += item.calls
    totals.useEpisodes += item.useEpisodes
    totals.modelCalls += item.modelCalls
    totals.userMentions += item.userMentions
    totals.otherCalls += item.otherCalls
    totals.fileTouches += item.fileTouches
    totals.maintenanceEpisodes += item.maintenanceEpisodes
    if (item.calls > 0 || item.useEpisodes > 0) totals.skillsUsed += 1
    if (item.lastUsedAt && (!totals.lastUsedAt || item.lastUsedAt > totals.lastUsedAt)) {
      totals.lastUsedAt = item.lastUsedAt
    }
  }

  return {
    available: true,
    dbPath: source.path,
    scannedAt: source.last_scan_finished_at ?? 0,
    range,
    totals,
    skills,
    warnings: source.last_error ? [source.last_error] : []
  }
}

export async function getUsageOverviewFromDb(
  query: UsageQuery = {},
  context: UsageOverviewContext = {}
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

  return queryUsageFromDb(db, source, query, context)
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
  await withUsageLock(async () => {
    const db = await getAppDb()
    transaction(db, () => {
      db.prepare('DELETE FROM usage_events').run()
      db.prepare('DELETE FROM usage_file_touches').run()
      db.prepare('DELETE FROM usage_sessions').run()
      db.prepare('DELETE FROM usage_cursors').run()
      db.prepare('DELETE FROM usage_pending_rows').run()
      db.prepare('DELETE FROM usage_scan_runs').run()
      clearAllUsageEpisodes(db)
      // 清空后不能继续保持“源库未变化”，否则下一次 refresh 会跳过，历史就一直为空。
      db.prepare(
        `UPDATE usage_sources
         SET last_scan_started_at = NULL,
             last_scan_finished_at = NULL,
             last_scan_status = 'idle',
             last_error = NULL,
             db_size = NULL,
             db_mtime = NULL,
             wal_size = NULL,
             wal_mtime = NULL,
             fingerprint = NULL`
      ).run()
      db.prepare("DELETE FROM meta WHERE key = 'usage.project_path_ranges_signature'").run()
    })
  }, { timeoutMs: 30_000 })
}

export async function rebuildUsageDb(options: Omit<UsageSyncOptions, 'rebuild'> = {}): Promise<UsageSyncResult> {
  return syncUsageDb({ ...options, rebuild: true, force: true })
}

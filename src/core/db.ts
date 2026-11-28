import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { APP_DATA_DIR } from './paths.js'
import { ensureLegacyDataMigrated } from './legacy-migration.js'

export const DB_DIR = path.join(APP_DATA_DIR, 'data')
export const DB_PATH = path.join(DB_DIR, 'writ.db')
export const SCHEMA_VERSION = 1

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  path_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  project_type TEXT NOT NULL DEFAULT 'real',
  include_builtins INTEGER NOT NULL DEFAULT 1,
  strict_skills INTEGER NOT NULL DEFAULT 0,
  sync_enabled INTEGER NOT NULL DEFAULT 1,
  inject_intro INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_opened_at TEXT,
  intro_updated_at TEXT,
  intro_completeness INTEGER NOT NULL DEFAULT 0,
  manifest_mtime INTEGER,
  manifest_size INTEGER,
  missing INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS project_active_skills (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  skill_id TEXT NOT NULL,
  PRIMARY KEY (project_id, skill_id)
);

CREATE TABLE IF NOT EXISTS project_paths (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path_key TEXT NOT NULL,
  path TEXT NOT NULL,
  first_seen_at INTEGER,
  last_seen_at INTEGER,
  PRIMARY KEY (project_id, path_key)
);

CREATE TABLE IF NOT EXISTS project_sync (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  target TEXT,
  last_synced_at TEXT,
  last_verified_at TEXT,
  state TEXT,
  message TEXT
);

CREATE TABLE IF NOT EXISTS skill_cache (
  skill_file_key TEXT PRIMARY KEY,
  skill_key TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_path TEXT,
  skill_file TEXT NOT NULL,
  mtime INTEGER NOT NULL,
  size INTEGER NOT NULL,
  files_mtime INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  project_path TEXT,
  scanned_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS skill_cache_scope_name ON skill_cache(scope, name);
CREATE INDEX IF NOT EXISTS skill_cache_source ON skill_cache(source_id);

CREATE TABLE IF NOT EXISTS usage_sources (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL,
  path_key TEXT NOT NULL UNIQUE,
  db_size INTEGER,
  db_mtime INTEGER,
  wal_size INTEGER,
  wal_mtime INTEGER,
  last_scan_started_at INTEGER,
  last_scan_finished_at INTEGER,
  last_scan_status TEXT,
  last_error TEXT,
  fingerprint TEXT
);

CREATE TABLE IF NOT EXISTS usage_cursors (
  source_id INTEGER NOT NULL REFERENCES usage_sources(id) ON DELETE CASCADE,
  table_name TEXT NOT NULL,
  last_rowid INTEGER NOT NULL DEFAULT 0,
  last_time_updated INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, table_name)
);

CREATE TABLE IF NOT EXISTS usage_pending_rows (
  source_id INTEGER NOT NULL REFERENCES usage_sources(id) ON DELETE CASCADE,
  table_name TEXT NOT NULL,
  row_id INTEGER NOT NULL,
  session_id TEXT,
  call_id TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, table_name, row_id)
);

CREATE TABLE IF NOT EXISTS usage_events (
  id INTEGER PRIMARY KEY,
  source_id INTEGER NOT NULL REFERENCES usage_sources(id) ON DELETE CASCADE,
  event_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  project_id TEXT,
  skill_id TEXT NOT NULL,
  skill_name TEXT,
  source TEXT NOT NULL,
  call_id TEXT,
  directory_key TEXT,
  timestamp INTEGER NOT NULL,
  UNIQUE (source_id, event_key)
);
CREATE INDEX IF NOT EXISTS usage_events_project_time ON usage_events(project_id, timestamp);
CREATE INDEX IF NOT EXISTS usage_events_skill_time ON usage_events(skill_id, timestamp);
CREATE INDEX IF NOT EXISTS usage_events_session ON usage_events(session_id);
CREATE INDEX IF NOT EXISTS usage_events_time ON usage_events(timestamp);

CREATE TABLE IF NOT EXISTS usage_file_touches (
  id INTEGER PRIMARY KEY,
  source_id INTEGER NOT NULL REFERENCES usage_sources(id) ON DELETE CASCADE,
  event_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  project_id TEXT,
  tool TEXT NOT NULL,
  file_path TEXT,
  workdir TEXT,
  command TEXT,
  timestamp INTEGER NOT NULL,
  UNIQUE (source_id, event_key)
);
CREATE INDEX IF NOT EXISTS usage_file_project_time ON usage_file_touches(project_id, timestamp);
CREATE INDEX IF NOT EXISTS usage_file_session ON usage_file_touches(session_id);
CREATE INDEX IF NOT EXISTS usage_file_time ON usage_file_touches(timestamp);

CREATE TABLE IF NOT EXISTS usage_sessions (
  source_id INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  parent_id TEXT,
  directory TEXT,
  directory_key TEXT,
  project_id TEXT,
  time_created INTEGER,
  time_updated INTEGER,
  PRIMARY KEY (source_id, session_id)
);
CREATE INDEX IF NOT EXISTS usage_sessions_directory ON usage_sessions(directory_key);

CREATE TABLE IF NOT EXISTS usage_scan_runs (
  id INTEGER PRIMARY KEY,
  source_id INTEGER,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  processed_rows INTEGER NOT NULL DEFAULT 0,
  total_rows INTEGER NOT NULL DEFAULT 0,
  events_found INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

CREATE TABLE IF NOT EXISTS skill_backups (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  project_id TEXT,
  note TEXT,
  archive_path TEXT NOT NULL,
  archive_size INTEGER NOT NULL,
  archive_sha256 TEXT NOT NULL,
  skill_count INTEGER NOT NULL,
  file_count INTEGER NOT NULL,
  total_bytes INTEGER NOT NULL,
  manifest_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready',
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS skill_backups_created ON skill_backups(created_at);

CREATE TABLE IF NOT EXISTS skill_backup_items (
  backup_id TEXT NOT NULL REFERENCES skill_backups(id) ON DELETE CASCADE,
  skill_id TEXT NOT NULL,
  skill_name TEXT NOT NULL,
  scope TEXT NOT NULL,
  source_path TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  file_count INTEGER NOT NULL,
  total_bytes INTEGER NOT NULL,
  sha256 TEXT,
  PRIMARY KEY (backup_id, skill_id, source_path)
);

CREATE TABLE IF NOT EXISTS skill_restore_runs (
  id INTEGER PRIMARY KEY,
  backup_id TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  target_scope TEXT,
  target_path TEXT,
  mode TEXT,
  conflict TEXT,
  added INTEGER NOT NULL DEFAULT 0,
  overwritten INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  status TEXT,
  detail_json TEXT
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`

let cachedDb: DatabaseSync | null = null
let cachedPath: string | null = null

export function resolveDbPath(explicit?: string): string {
  const value = explicit?.trim() || process.env.WRIT_DB?.trim() || DB_PATH
  return value === ':memory:' ? value : path.resolve(value)
}

export function getDbPath(): string {
  return resolveDbPath()
}

async function loadSqlite(): Promise<typeof import('node:sqlite')> {
  const moduleName = 'node:' + 'sqlite'
  return (await import(moduleName)) as typeof import('node:sqlite')
}

export async function openDatabase(
  dbPath = getDbPath(),
  options: { readOnly?: boolean; migrate?: boolean } = {}
): Promise<DatabaseSync> {
  if (dbPath !== ':memory:' && !options.readOnly) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  }
  const sqlite = await loadSqlite()
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: Boolean(options.readOnly) })
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    if (!options.readOnly) {
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA synchronous = NORMAL')
      db.exec('PRAGMA foreign_keys = ON')
      db.exec('PRAGMA auto_vacuum = INCREMENTAL')
    }
    if (options.migrate !== false && !options.readOnly) migrateDatabase(db)
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

export function migrateDatabase(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  const current = Number(row?.user_version ?? 0)
  if (current > SCHEMA_VERSION) {
    throw new Error(`数据库版本 ${current} 高于当前应用支持的 ${SCHEMA_VERSION}，请升级羽书`)
  }
  if (current === SCHEMA_VERSION) {
    ensureColumns(db)
    return
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(SCHEMA_SQL)
    ensureColumns(db)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Ignore rollback failure.
    }
    throw error
  }
}

export async function getAppDb(): Promise<DatabaseSync> {
  await ensureLegacyDataMigrated()
  const target = getDbPath()
  if (cachedDb && cachedPath === target) return cachedDb
  if (cachedDb) {
    try {
      cachedDb.close()
    } catch {
      // Ignore close failure.
    }
  }
  cachedDb = await openDatabase(target)
  cachedPath = target
  return cachedDb
}

export function closeAppDb(): void {
  if (!cachedDb) return
  try {
    cachedDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {
    // Best effort.
  }
  try {
    cachedDb.close()
  } catch {
    // Ignore close failure.
  }
  cachedDb = null
  cachedPath = null
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Ignore rollback failure.
    }
    throw error
  }
}

function quoteSqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function ensureColumns(db: DatabaseSync): void {
  const tableExists = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'skill_cache'")
    .get() as { name?: string } | undefined
  if (!tableExists) return
  const table = db.prepare('PRAGMA table_info(skill_cache)').all() as Array<{ name?: string }>
  const names = new Set(table.map((column) => String(column.name)))
  if (!names.has('project_path')) {
    db.exec('ALTER TABLE skill_cache ADD COLUMN project_path TEXT')
  }
}

function fileStat(target: string): { size: number; mtime: number } | undefined {
  try {
    const stat = fs.statSync(target)
    return { size: stat.size, mtime: stat.mtimeMs }
  } catch {
    return undefined
  }
}

export interface AppDbFileInfo {
  path: string
  size: number
  mtime?: number
  walSize: number
  walMtime?: number
  shmSize: number
  schemaVersion: number
  pageCount: number
  pageSize: number
  freelistCount: number
}

export function getAppDbFileInfo(db: DatabaseSync, dbPath = getDbPath()): AppDbFileInfo {
  const main = fileStat(dbPath)
  const wal = fileStat(`${dbPath}-wal`)
  const shm = fileStat(`${dbPath}-shm`)
  const pageCount = Number((db.prepare('PRAGMA page_count').get() as { page_count?: number } | undefined)?.page_count ?? 0)
  const pageSize = Number((db.prepare('PRAGMA page_size').get() as { page_size?: number } | undefined)?.page_size ?? 0)
  const freelist = Number(
    (db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0
  )
  const version = Number((db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0)
  return {
    path: dbPath,
    size: main?.size ?? 0,
    mtime: main?.mtime,
    walSize: wal?.size ?? 0,
    walMtime: wal?.mtime,
    shmSize: shm?.size ?? 0,
    schemaVersion: version,
    pageCount,
    pageSize,
    freelistCount: freelist
  }
}

export function backupAppDb(target: string): void {
  const db = cachedDb
  if (!db) throw new Error('数据库尚未打开')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  if (fs.existsSync(target)) throw new Error(`备份文件已存在：${target}`)
  db.exec(`VACUUM INTO ${quoteSqlString(target)}`)
}

export function checkpointAppDb(): void {
  cachedDb?.exec('PRAGMA wal_checkpoint(PASSIVE)')
}

export function quickCheckAppDb(): string[] {
  if (!cachedDb) throw new Error('数据库尚未打开')
  const rows = cachedDb.prepare('PRAGMA quick_check(1)').all() as Array<Record<string, unknown>>
  return rows.map((row) => String(Object.values(row)[0] ?? ''))
}

export function tableCounts(db: DatabaseSync): Array<{ name: string; rows: number }> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>
  return tables.map((table) => {
    let rows = 0
    try {
      const result = db.prepare(`SELECT COUNT(*) AS count FROM "${table.name.replaceAll('"', '""')}"`).get() as
        | { count?: number }
        | undefined
      rows = Number(result?.count ?? 0)
    } catch {
      rows = 0
    }
    return { name: table.name, rows }
  })
}

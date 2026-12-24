import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { APP_DATA_DIR } from './paths.js'
import { normalizeStoredDomainLabels } from '../shared/skill-domains.js'
import { ensureLegacyDataMigrated } from './legacy-migration.js'
import { pathKey as identityPathKey } from './path-identity.js'
import { rebuildAllUsageEpisodes } from './usage-episodes.js'

export const DB_DIR = path.join(APP_DATA_DIR, 'data')
export const DB_PATH = path.join(DB_DIR, 'writ.db')
export const SCHEMA_VERSION = 7
const MISSING_PATH_KEY_PREFIX = '~missing/'

/** 失效项目不占用活动路径：统一用带 id 的 tombstone 作为 path_key。 */
export function missingProjectPathKey(id: string): string {
  return `${MISSING_PATH_KEY_PREFIX}${id}`
}

export function retireMissingProjectPathKeys(db: DatabaseSync): void {
  db.prepare(
    `UPDATE projects
     SET path_key = ? || id
     WHERE missing = 1 AND path_key NOT LIKE ?`
  ).run(MISSING_PATH_KEY_PREFIX, `${MISSING_PATH_KEY_PREFIX}%`)
}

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

CREATE TABLE IF NOT EXISTS project_path_ranges (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path_key TEXT NOT NULL,
  path TEXT NOT NULL,
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS project_path_ranges_lookup
  ON project_path_ranges(path_key, valid_from, valid_to);
CREATE INDEX IF NOT EXISTS project_path_ranges_project
  ON project_path_ranges(project_id, valid_to);

CREATE TABLE IF NOT EXISTS project_leftovers (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  path_key TEXT NOT NULL UNIQUE,
  size_bytes INTEGER,
  created_at INTEGER NOT NULL,
  note TEXT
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

CREATE TABLE IF NOT EXISTS skill_classifications (
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '',
  skill_id TEXT NOT NULL,
  tier TEXT NOT NULL,
  domains_json TEXT NOT NULL DEFAULT '[]',
  scenarios_json TEXT NOT NULL DEFAULT '[]',
  origin TEXT NOT NULL,
  content_hash TEXT,
  rule_version INTEGER NOT NULL DEFAULT 1,
  classified_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_kind, owner_id, skill_id)
);

CREATE TABLE IF NOT EXISTS skill_maintenance_events (
  id INTEGER PRIMARY KEY,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '',
  skill_id TEXT NOT NULL,
  action TEXT NOT NULL,
  files_json TEXT NOT NULL DEFAULT '[]',
  occurred_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS skill_maintenance_events_skill
  ON skill_maintenance_events(owner_kind, owner_id, skill_id, occurred_at);
CREATE INDEX IF NOT EXISTS skill_maintenance_events_time
  ON skill_maintenance_events(occurred_at);

CREATE TABLE IF NOT EXISTS skill_reputation (
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '',
  skill_id TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  note TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_kind, owner_id, skill_id)
);

CREATE TABLE IF NOT EXISTS skill_evaluations (
  id INTEGER PRIMARY KEY,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '',
  skill_id TEXT NOT NULL,
  content_hash TEXT,
  model TEXT NOT NULL,
  verdict TEXT NOT NULL,
  score INTEGER,
  summary TEXT NOT NULL,
  strengths_json TEXT NOT NULL DEFAULT '[]',
  risks_json TEXT NOT NULL DEFAULT '[]',
  suggestions_json TEXT NOT NULL DEFAULT '[]',
  evaluated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS skill_evaluations_skill
  ON skill_evaluations(owner_kind, owner_id, skill_id, evaluated_at DESC);

CREATE TABLE IF NOT EXISTS injection_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 0,
  conditions_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS injection_rules_target
  ON injection_rules(target_kind, target_id, enabled);

CREATE TABLE IF NOT EXISTS injection_rule_applications (
  rule_id TEXT NOT NULL REFERENCES injection_rules(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  skill_id TEXT NOT NULL,
  auto_added INTEGER NOT NULL DEFAULT 1,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (rule_id, target_kind, target_id, skill_id)
);

CREATE TABLE IF NOT EXISTS injection_rule_exclusions (
  rule_id TEXT NOT NULL REFERENCES injection_rules(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  skill_id TEXT NOT NULL,
  excluded_at INTEGER NOT NULL,
  PRIMARY KEY (rule_id, target_kind, target_id, skill_id)
);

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
  skill_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  kind TEXT NOT NULL,
  approximate INTEGER NOT NULL DEFAULT 0,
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

CREATE TABLE IF NOT EXISTS usage_episodes (
  id INTEGER PRIMARY KEY,
  source_id INTEGER NOT NULL REFERENCES usage_sources(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  project_id TEXT,
  kind TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  explicit_count INTEGER NOT NULL DEFAULT 0,
  read_count INTEGER NOT NULL DEFAULT 0,
  write_count INTEGER NOT NULL DEFAULT 0,
  files_json TEXT NOT NULL DEFAULT '[]',
  UNIQUE (source_id, session_id, skill_id, kind, started_at, ended_at)
);
CREATE INDEX IF NOT EXISTS usage_episode_skill_time
  ON usage_episodes(skill_id, ended_at);
CREATE INDEX IF NOT EXISTS usage_episode_project_time
  ON usage_episodes(project_id, ended_at);
CREATE INDEX IF NOT EXISTS usage_episode_kind_time
  ON usage_episodes(kind, ended_at);
CREATE INDEX IF NOT EXISTS usage_episode_group
  ON usage_episodes(source_id, session_id, skill_id);

CREATE TABLE IF NOT EXISTS usage_episode_dirty (
  source_id INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  PRIMARY KEY (source_id, session_id, skill_id)
);

CREATE TRIGGER IF NOT EXISTS usage_events_episode_dirty_ai
AFTER INSERT ON usage_events
BEGIN
  INSERT OR IGNORE INTO usage_episode_dirty (source_id, session_id, skill_id)
  VALUES (NEW.source_id, NEW.session_id, NEW.skill_id);
END;

CREATE TRIGGER IF NOT EXISTS usage_events_episode_dirty_au
AFTER UPDATE ON usage_events
BEGIN
  INSERT OR IGNORE INTO usage_episode_dirty (source_id, session_id, skill_id)
  VALUES (NEW.source_id, NEW.session_id, NEW.skill_id);
  INSERT OR IGNORE INTO usage_episode_dirty (source_id, session_id, skill_id)
  VALUES (OLD.source_id, OLD.session_id, OLD.skill_id);
END;

CREATE TRIGGER IF NOT EXISTS usage_events_episode_dirty_ad
AFTER DELETE ON usage_events
BEGIN
  INSERT OR IGNORE INTO usage_episode_dirty (source_id, session_id, skill_id)
  VALUES (OLD.source_id, OLD.session_id, OLD.skill_id);
END;

CREATE TRIGGER IF NOT EXISTS usage_file_touches_episode_dirty_ai
AFTER INSERT ON usage_file_touches
WHEN NEW.tool IN ('read', 'grep', 'glob', 'edit', 'write')
BEGIN
  INSERT OR IGNORE INTO usage_episode_dirty (source_id, session_id, skill_id)
  VALUES (NEW.source_id, NEW.session_id, NEW.skill_id);
END;

CREATE TRIGGER IF NOT EXISTS usage_file_touches_episode_dirty_au
AFTER UPDATE ON usage_file_touches
WHEN OLD.tool IN ('read', 'grep', 'glob', 'edit', 'write')
  OR NEW.tool IN ('read', 'grep', 'glob', 'edit', 'write')
BEGIN
  INSERT OR IGNORE INTO usage_episode_dirty (source_id, session_id, skill_id)
  VALUES (NEW.source_id, NEW.session_id, NEW.skill_id);
  INSERT OR IGNORE INTO usage_episode_dirty (source_id, session_id, skill_id)
  VALUES (OLD.source_id, OLD.session_id, OLD.skill_id);
END;

CREATE TRIGGER IF NOT EXISTS usage_file_touches_episode_dirty_ad
AFTER DELETE ON usage_file_touches
WHEN OLD.tool IN ('read', 'grep', 'glob', 'edit', 'write')
BEGIN
  INSERT OR IGNORE INTO usage_episode_dirty (source_id, session_id, skill_id)
  VALUES (OLD.source_id, OLD.session_id, OLD.skill_id);
END;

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

CREATE TABLE IF NOT EXISTS registry_skill_cache (
  location_key TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  owner_id TEXT,
  owner_label TEXT,
  provenance_confidence TEXT NOT NULL DEFAULT 'inferred',
  autoinvoke INTEGER NOT NULL DEFAULT 1,
  registered INTEGER NOT NULL DEFAULT 1,
  fingerprint TEXT NOT NULL DEFAULT '',
  available INTEGER NOT NULL DEFAULT 1,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (location_key, skill_id)
);
CREATE INDEX IF NOT EXISTS registry_skill_cache_owner ON registry_skill_cache(location_key, owner_id);

CREATE TABLE IF NOT EXISTS registry_plugin_cache (
  location_key TEXT NOT NULL,
  plugin_key TEXT NOT NULL,
  plugin_id TEXT,
  source_type TEXT NOT NULL,
  target TEXT,
  version TEXT,
  local_path TEXT,
  features_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL,
  error TEXT,
  fingerprint TEXT NOT NULL DEFAULT '',
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (location_key, plugin_key)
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
      db.exec('PRAGMA secure_delete = ON')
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
    ensureUsagePerformanceIndexes(db)
    retireMissingProjectPathKeys(db)
    return
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(SCHEMA_SQL)
    ensureColumns(db)
    retireMissingProjectPathKeys(db)
    if (current < 2) backfillProjectPathRanges(db)
    if (current < 3) migrateUsageFileTouchesV3(db)
    // v4 adds registry_skill_cache / registry_plugin_cache (created by SCHEMA_SQL above).
    // v5 adds usage_file_skill_time (created after v3 table migration so old schemas never
    // try to index a skill_id column before it exists).
    // v6 adds skill_classifications (created by SCHEMA_SQL above; independent of skill_cache / SKILL.md).
    if (current < 7) {
      normalizeSkillClassificationDomainsV7(db)
      rebuildAllUsageEpisodes(db)
    }
    ensureUsagePerformanceIndexes(db)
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
  if (current < 3) {
    // v3 隐私承诺：清空旧 command/workdir 后重写数据库并截断 WAL，避免旧敏感字节留在空闲页/WAL。
    compactLegacyUsageDatabase(db)
  }
}

/** 供测试与迁移复用：VACUUM 与 WAL 截断分开处理，checkpoint busy/失败要重试并显式报错。 */
export function compactLegacyUsageDatabase(db: DatabaseSync, attempts = 3): void {
  db.exec('PRAGMA secure_delete = ON')
  let vacuumError: unknown
  try {
    db.exec('VACUUM')
  } catch (error) {
    vacuumError = error
  }
  let checkpointOk = false
  let checkpointError: unknown
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    try {
      const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number } | undefined
      if (Number(row?.busy ?? 0) === 0) {
        checkpointOk = true
        break
      }
      checkpointError = new Error('WAL checkpoint busy')
    } catch (error) {
      checkpointError = error
    }
  }
  if (!checkpointOk) {
    const detail =
      checkpointError instanceof Error ? checkpointError.message : String(checkpointError ?? '未知错误')
    throw new Error(`旧用量隐私清理失败：WAL checkpoint 未完成（${detail}）`)
  }
  if (vacuumError) {
    const detail = vacuumError instanceof Error ? vacuumError.message : String(vacuumError)
    throw new Error(`旧用量隐私清理失败：VACUUM 未完成（${detail}）`)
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

function normalizeSkillClassificationDomainsV7(db: DatabaseSync): void {
  const rows = db
    .prepare('SELECT owner_kind, owner_id, skill_id, domains_json FROM skill_classifications')
    .all() as Array<{ owner_kind?: string; owner_id?: string; skill_id?: string; domains_json?: string }>
  if (!rows.length) return
  const update = db.prepare(
    'UPDATE skill_classifications SET domains_json = ? WHERE owner_kind = ? AND owner_id = ? AND skill_id = ?'
  )
  for (const row of rows) {
    const ownerKind = String(row.owner_kind ?? '')
    const ownerId = String(row.owner_id ?? '')
    const skillId = String(row.skill_id ?? '')
    if (!ownerKind || !skillId) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(String(row.domains_json ?? '[]'))
    } catch {
      continue
    }
    if (!Array.isArray(parsed)) continue
    const raw = parsed.filter((item): item is string => typeof item === 'string')
    const normalized = normalizeStoredDomainLabels(raw)
    if (JSON.stringify(normalized) === JSON.stringify(raw)) continue
    update.run(JSON.stringify(normalized), ownerKind, ownerId, skillId)
  }
}

function ensureUsagePerformanceIndexes(db: DatabaseSync): void {
  try {
    const table = db.prepare('PRAGMA table_info(usage_file_touches)').all() as Array<{ name?: string }>
    const names = new Set(table.map((column) => String(column.name)))
    if (names.has('skill_id') && names.has('timestamp')) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS usage_file_group_idx
          ON usage_file_touches(skill_id, file_path, kind, tool, timestamp, approximate);
        CREATE INDEX IF NOT EXISTS usage_file_project_group_idx
          ON usage_file_touches(project_id, skill_id, file_path, kind, tool, timestamp, approximate);
      `)
    }
    const eventTable = db.prepare('PRAGMA table_info(usage_events)').all() as Array<{ name?: string }>
    const eventNames = new Set(eventTable.map((column) => String(column.name)))
    if (eventNames.has('skill_id') && eventNames.has('project_id') && eventNames.has('timestamp')) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS usage_event_group_idx
          ON usage_events(skill_id, source, project_id, skill_name, timestamp);
        CREATE INDEX IF NOT EXISTS usage_event_project_group_idx
          ON usage_events(project_id, skill_id, source, skill_name, timestamp);
      `)
    }
  } catch {
    // 索引是查询优化；旧库/测试 fixture 缺表时不阻断打开。
  }
}

function migrateUsageFileTouchesV3(db: DatabaseSync): void {  const table = db.prepare('PRAGMA table_info(usage_file_touches)').all() as Array<{ name?: string }>
  const names = new Set(table.map((column) => String(column.name)))
  if (names.has('skill_id') && names.has('kind') && names.has('approximate') && !names.has('command')) return
  // 旧表存有完整 shell 命令/workdir；隐私契约变更后直接重建派生表并强制重扫来源。
  db.exec(`
    DROP TABLE IF EXISTS usage_file_touches;
    CREATE TABLE usage_file_touches (
      id INTEGER PRIMARY KEY,
      source_id INTEGER NOT NULL REFERENCES usage_sources(id) ON DELETE CASCADE,
      event_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      project_id TEXT,
      tool TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      kind TEXT NOT NULL,
      approximate INTEGER NOT NULL DEFAULT 0,
      timestamp INTEGER NOT NULL,
      UNIQUE (source_id, event_key)
    );
    CREATE INDEX IF NOT EXISTS usage_file_project_time ON usage_file_touches(project_id, timestamp);
    CREATE INDEX IF NOT EXISTS usage_file_session ON usage_file_touches(session_id);
    CREATE INDEX IF NOT EXISTS usage_file_time ON usage_file_touches(timestamp);
    DELETE FROM usage_cursors;
    DELETE FROM usage_pending_rows;
    UPDATE usage_sources
       SET last_scan_status = 'idle', last_scan_finished_at = NULL, last_error = NULL,
           db_size = NULL, db_mtime = NULL, wal_size = NULL, wal_mtime = NULL;
  `)
}

interface BackfillRangeCandidate {
  projectId: string
  path: string
  pathKey: string
  validFrom: number
  lastSeen: number
  active: boolean
}

/**
 * 从 v1 的 project_paths + projects 回填路径归属区间。
 * 同一路径按首次出现时间排序，较早的区间在新区间开始时关闭，最后一条保持有效。
 */
function backfillProjectPathRanges(db: DatabaseSync): void {
  const existing = Number(
    (db.prepare('SELECT COUNT(*) AS count FROM project_path_ranges').get() as { count?: number } | undefined)
      ?.count ?? 0
  )
  if (existing > 0) return
  const candidates: BackfillRangeCandidate[] = []
  const add = (
    projectId: string,
    projectPath: string,
    firstSeen: number | null,
    lastSeen: number | null,
    createdAt: unknown,
    active: boolean
  ): void => {
    const resolved = path.resolve(projectPath)
    let from = typeof firstSeen === 'number' && Number.isFinite(firstSeen) ? firstSeen : NaN
    if (!Number.isFinite(from)) {
      const parsed = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN
      from = Number.isFinite(parsed) ? parsed : 0
    }
    const fromMs = Math.max(0, Math.floor(from))
    const last = typeof lastSeen === 'number' && Number.isFinite(lastSeen) ? Math.max(fromMs, Math.floor(lastSeen)) : fromMs
    candidates.push({
      projectId,
      path: resolved,
      pathKey: identityPathKey(resolved),
      validFrom: fromMs,
      lastSeen: last,
      active
    })
  }
  try {
    const rows = db
      .prepare(
        `SELECT pp.project_id AS project_id, pp.path AS path,
                MIN(COALESCE(pp.first_seen_at, pp.last_seen_at)) AS first_seen,
                MAX(COALESCE(pp.last_seen_at, pp.first_seen_at)) AS last_seen,
                p.path AS current_path, p.created_at AS created_at, COALESCE(p.missing, 0) AS missing
         FROM project_paths pp
         LEFT JOIN projects p ON p.id = pp.project_id
         GROUP BY pp.project_id, pp.path_key`
      )
      .all() as Array<Record<string, unknown>>
    for (const row of rows) {
      const rowPath = String(row.path)
      const currentPath = typeof row.current_path === 'string' ? row.current_path : ''
      const active =
        Number(row.missing ?? 0) === 0 &&
        Boolean(currentPath) &&
        identityPathKey(path.resolve(rowPath)) === identityPathKey(path.resolve(currentPath))
      add(
        String(row.project_id),
        rowPath,
        row.first_seen === null || row.first_seen === undefined ? null : Number(row.first_seen),
        row.last_seen === null || row.last_seen === undefined ? null : Number(row.last_seen),
        row.created_at,
        active
      )
    }
  } catch {
    // project_paths may predate the table in very old data; active projects below still cover it.
  }
  const activeRows = db
    .prepare('SELECT id, path, created_at FROM projects WHERE missing = 0')
    .all() as Array<Record<string, unknown>>
  for (const row of activeRows) {
    const id = String(row.id)
    if (candidates.some((item) => item.projectId === id && item.active)) continue
    const resolved = path.resolve(String(row.path))
    const key = identityPathKey(resolved)
    // 若已有相同 id/path 的历史候选，则沿用；否则追加当前有效区间。
    if (candidates.some((item) => item.projectId === id && item.pathKey === key)) continue
    add(id, resolved, null, null, row.created_at, true)
  }
  if (!candidates.length) return

  const now = Date.now()
  const byPath = new Map<string, BackfillRangeCandidate[]>()
  for (const item of candidates) {
    const list = byPath.get(item.pathKey) ?? []
    list.push(item)
    byPath.set(item.pathKey, list)
  }
  const insert = db.prepare(
    `INSERT INTO project_path_ranges
       (project_id, path_key, path, valid_from, valid_to, source, created_at)
     VALUES (?, ?, ?, ?, ?, 'backfill', ?)`
  )
  for (const list of byPath.values()) {
    list.sort((a, b) => {
      if (a.validFrom !== b.validFrom) return a.validFrom - b.validFrom
      if (a.active !== b.active) return a.active ? 1 : -1
      return a.projectId.localeCompare(b.projectId)
    })
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index]
      const next = list[index + 1]
      let validTo: number | null = null
      if (next) validTo = next.validFrom
      else if (!item.active) validTo = Math.max(item.validFrom + 1, item.lastSeen)
      // 同一毫秒的多个候选：让后一个拥有区间，前一个用 +1 保持可区分。
      if (validTo !== null && validTo <= item.validFrom) validTo = item.validFrom + 1
      insert.run(item.projectId, item.pathKey, item.path, item.validFrom, validTo, now)
    }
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

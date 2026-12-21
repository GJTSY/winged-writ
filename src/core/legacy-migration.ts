import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { APP_DATA_DIR, LEGACY_APP_DATA_DIR } from './paths.js'

const MARKER_NAME = '.migrated-from-skilldeck.json'
const LOCK_NAME = '.migration-from-skilldeck.lock'
const DB_NAME = 'writ.db'
const LEGACY_DB_NAME = 'skilldeck.db'

export interface LegacyMigrationResult {
  migrated: boolean
  from?: string
  to?: string
  reason?: string
}

let pending: Promise<LegacyMigrationResult> | null = null

/**
 * Copies SkillDeck data into the 羽书 data directory once.
 * The legacy directory is intentionally left untouched so users can roll back.
 */
export function ensureLegacyDataMigrated(): Promise<LegacyMigrationResult> {
  if (!pending) {
    pending = runMigration().catch((error) => {
      pending = null
      throw error
    })
  }
  return pending
}

async function runMigration(): Promise<LegacyMigrationResult> {
  if (process.env.WRIT_SKIP_MIGRATION === '1') {
    return { migrated: false, reason: 'WRIT_SKIP_MIGRATION is set' }
  }
  if (process.env.WRIT_DB?.trim()) {
    return { migrated: false, reason: 'WRIT_DB is set' }
  }
  if (process.env.WRIT_HOME?.trim() && process.env.WRIT_MIGRATE_LEGACY !== '1') {
    return { migrated: false, reason: 'WRIT_HOME is set' }
  }

  const targetRoot = APP_DATA_DIR
  const legacyRoot = LEGACY_APP_DATA_DIR
  if (path.resolve(targetRoot) === path.resolve(legacyRoot)) {
    return { migrated: false, reason: 'target and legacy directories are the same' }
  }
  if (!fs.existsSync(legacyRoot)) {
    return { migrated: false, reason: 'legacy directory does not exist' }
  }
  if (fs.existsSync(path.join(targetRoot, MARKER_NAME)) || fs.existsSync(path.join(targetRoot, 'data', DB_NAME))) {
    return { migrated: false, reason: 'target already initialized' }
  }

  return migrateLegacyData(legacyRoot, targetRoot)
}

/**
 * Low-level migration used by the startup path and by tests.
 */
export async function migrateLegacyData(legacyRoot: string, targetRoot: string): Promise<LegacyMigrationResult> {
  const legacyDb = path.join(legacyRoot, 'data', LEGACY_DB_NAME)
  const targetDb = path.join(targetRoot, 'data', DB_NAME)
  const legacyBackups = path.join(legacyRoot, 'backups')
  const targetBackups = path.join(targetRoot, 'backups')
  const markerPath = path.join(targetRoot, MARKER_NAME)

  if (fs.existsSync(markerPath) || fs.existsSync(targetDb)) {
    return { migrated: false, reason: 'target already initialized' }
  }
  if (
    !fs.existsSync(legacyDb) &&
    !fs.existsSync(path.join(legacyRoot, 'config.json')) &&
    !fs.existsSync(path.join(legacyRoot, 'projects.json')) &&
    !fs.existsSync(legacyBackups)
  ) {
    return { migrated: false, reason: 'legacy data is empty' }
  }

  await fsp.mkdir(targetRoot, { recursive: true })
  const release = await acquireLock(targetRoot, () => fs.existsSync(markerPath) || fs.existsSync(targetDb))
  try {
    if (fs.existsSync(markerPath) || fs.existsSync(targetDb)) {
      return { migrated: false, reason: 'target already initialized' }
    }

    await copyFileIfMissing(path.join(legacyRoot, 'config.json'), path.join(targetRoot, 'config.json'))
    await copyFileIfMissing(path.join(legacyRoot, 'projects.json'), path.join(targetRoot, 'projects.json'))
    await copyDirectoryMerge(legacyBackups, targetBackups)

    if (fs.existsSync(legacyDb)) {
      await migrateDatabase(legacyDb, targetDb, legacyBackups, targetBackups)
    }

    const marker = {
      schemaVersion: 1,
      migratedAt: new Date().toISOString(),
      from: legacyRoot,
      to: targetRoot
    }
    const temporary = `${markerPath}.${process.pid}.tmp`
    await fsp.writeFile(temporary, `${JSON.stringify(marker, null, 2)}\n`, 'utf8')
    await fsp.rename(temporary, markerPath)
    return { migrated: true, from: legacyRoot, to: targetRoot }
  } finally {
    release()
  }
}

async function copyFileIfMissing(source: string, target: string): Promise<void> {
  if (!fs.existsSync(source) || fs.existsSync(target)) return
  await fsp.mkdir(path.dirname(target), { recursive: true })
  await fsp.copyFile(source, target)
}

async function copyDirectoryMerge(source: string, target: string): Promise<void> {
  if (!fs.existsSync(source)) return
  await fsp.mkdir(target, { recursive: true })
  await fsp.cp(source, target, { recursive: true, force: false, errorOnExist: false })
}

async function migrateDatabase(
  legacyDb: string,
  targetDb: string,
  legacyBackups: string,
  targetBackups: string
): Promise<void> {
  await fsp.mkdir(path.dirname(targetDb), { recursive: true })
  const temporary = `${targetDb}.migrating-${process.pid}-${Date.now()}`
  // 绝不以读写模式打开旧库：复制 db + WAL/SHM 到临时副本后再 VACUUM INTO，保证旧目录可回滚。
  const sourceCopyDir = `${temporary}.src`
  await fsp.mkdir(sourceCopyDir, { recursive: true })
  const sourceDbCopy = path.join(sourceCopyDir, LEGACY_DB_NAME)
  await fsp.copyFile(legacyDb, sourceDbCopy)
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(`${legacyDb}${suffix}`)) {
      await fsp.copyFile(`${legacyDb}${suffix}`, `${sourceDbCopy}${suffix}`)
    }
  }
  const moduleName = 'node:' + 'sqlite'
  const { DatabaseSync } = (await import(moduleName)) as typeof import('node:sqlite')
  let source: DatabaseSync | undefined
  let target: DatabaseSync | undefined
  try {
    source = new DatabaseSync(sourceDbCopy)
    source.exec('PRAGMA busy_timeout = 5000')
    source.exec(`VACUUM INTO ${quoteSqlString(temporary)}`)
    source.close()
    source = undefined

    target = new DatabaseSync(temporary)
    target.exec('PRAGMA busy_timeout = 5000')
    target.exec('PRAGMA foreign_keys = ON')
    rewriteArchivePaths(target, legacyBackups, targetBackups)
    rewriteProjectSkillIds(target)
    const check = target.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>
    const messages = check.map((row) => String(Object.values(row)[0] ?? '')).filter(Boolean)
    if (messages.some((message) => message.toLowerCase() !== 'ok')) {
      throw new Error(`旧数据库校验失败：${messages.join('; ')}`)
    }
    target.close()
    target = undefined

    if (fs.existsSync(targetDb)) return
    await fsp.rename(temporary, targetDb)
  } finally {
    try {
      source?.close()
    } catch {
      // Ignore close failures.
    }
    try {
      target?.close()
    } catch {
      // Ignore close failures.
    }
    if (fs.existsSync(temporary)) {
      try {
        await fsp.rm(temporary, { force: true })
      } catch {
        // Keep the temporary file for manual recovery.
      }
    }
    await fsp.rm(sourceCopyDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function rewriteProjectSkillIds(db: DatabaseSync): void {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_active_skills'")
    .get() as { name?: string } | undefined
  if (!table) return
  db.prepare("UPDATE project_active_skills SET skill_id = 'winged-writ-dev' WHERE skill_id = 'skilldeck-dev'").run()
}

function rewriteArchivePaths(db: DatabaseSync, legacyBackups: string, targetBackups: string): void {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'skill_backups'")
    .get() as { name?: string } | undefined
  if (!table) return
  const legacyPrefix = `${path.resolve(legacyBackups)}${path.sep}`
  const targetPrefix = `${path.resolve(targetBackups)}${path.sep}`
  if (path.resolve(legacyBackups) === path.resolve(targetBackups)) return
  db.prepare(
    `UPDATE skill_backups
     SET archive_path = replace(archive_path, ?, ?)
     WHERE archive_path LIKE ?`
  ).run(legacyPrefix, targetPrefix, `${legacyPrefix}%`)
}

async function acquireLock(targetRoot: string, targetReady: () => boolean): Promise<() => void> {
  const lockPath = path.join(targetRoot, LOCK_NAME)
  for (let attempt = 0; attempt < 300; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, 'utf8')
      fs.closeSync(fd)
      let released = false
      return () => {
        if (released) return
        released = true
        try {
          fs.rmSync(lockPath, { force: true })
        } catch {
          // Ignore cleanup failures.
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (targetReady()) return () => undefined
      try {
        const stat = fs.statSync(lockPath)
        if (Date.now() - stat.mtimeMs > 120_000) {
          fs.rmSync(lockPath, { force: true })
          continue
        }
      } catch {
        // The lock disappeared; retry immediately.
        continue
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  throw new Error('等待旧数据迁移锁超时，请关闭其它羽书/SkillDeck 进程后重试')
}

function quoteSqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

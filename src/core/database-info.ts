import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { DatabaseInfo } from '../shared/types.js'
import { APP_VERSION } from '../shared/version.js'
import {
  backupAppDb,
  checkpointAppDb,
  getAppDb,
  getAppDbFileInfo,
  getDbPath,
  quickCheckAppDb,
  tableCounts
} from './db.js'
import { DB_BACKUPS_DIR } from './skill-backup.js'

function backupFileName(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return `writ-${stamp}-${randomBytes(2).toString('hex')}.db`
}

export function listDatabaseBackups(): DatabaseInfo['backups'] {
  try {
    return fs
      .readdirSync(DB_BACKUPS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^(?:writ|skilldeck)-.*\.db$/i.test(entry.name))
      .map((entry) => {
        const file = path.join(DB_BACKUPS_DIR, entry.name)
        const stat = fs.statSync(file)
        return { name: entry.name, size: stat.size, createdAt: stat.mtimeMs }
      })
      .sort((a, b) => b.createdAt - a.createdAt)
  } catch {
    return []
  }
}

export async function getDatabaseInfo(): Promise<DatabaseInfo> {
  const db = await getAppDb()
  const file = getAppDbFileInfo(db)
  const usage = db
    .prepare('SELECT MAX(last_scan_finished_at) AS value FROM usage_sources')
    .get() as { value?: number } | undefined
  return {
    path: getDbPath(),
    size: file.size,
    walSize: file.walSize,
    pageCount: file.pageCount,
    pageSize: file.pageSize,
    freelistCount: file.freelistCount,
    schemaVersion: file.schemaVersion,
    appVersion: APP_VERSION,
    lastScanAt: usage?.value ?? undefined,
    backups: listDatabaseBackups(),
    tables: tableCounts(db)
  }
}

export async function backupDatabase(): Promise<{ path: string; size: number }> {
  await getAppDb()
  const dir = DB_BACKUPS_DIR
  fs.mkdirSync(dir, { recursive: true })
  let target = path.join(dir, backupFileName())
  for (let attempt = 0; attempt < 5 && fs.existsSync(target); attempt += 1) {
    target = path.join(dir, backupFileName())
  }
  backupAppDb(target)
  const stat = fs.statSync(target)
  return { path: target, size: stat.size }
}

export async function checkDatabase(): Promise<{ ok: boolean; messages: string[] }> {
  await getAppDb()
  const messages = quickCheckAppDb()
  return { ok: messages.every((message) => message.toLowerCase() === 'ok'), messages }
}

export async function vacuumDatabase(): Promise<{ before: number; after: number }> {
  const db = await getAppDb()
  const before = getAppDbFileInfo(db).size
  checkpointAppDb()
  db.exec('VACUUM')
  db.exec('PRAGMA optimize')
  return { before, after: getAppDbFileInfo(db).size }
}

export { DB_BACKUPS_DIR }

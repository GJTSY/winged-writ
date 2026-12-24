import { afterAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../../src/core/db'
import { listProjectPathRanges } from '../../src/core/project-path-history'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'writ-path-migration-'))
const dbPath = path.join(root, 'writ.db')

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('schema v2 project path range backfill', () => {
  it('backfills ranges from project_paths and active projects when upgrading v1', async () => {
    const legacy = new DatabaseSync(dbPath)
    legacy.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        path_key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        missing INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE project_paths (
        project_id TEXT NOT NULL,
        path_key TEXT NOT NULL,
        path TEXT NOT NULL,
        first_seen_at INTEGER,
        last_seen_at INTEGER,
        PRIMARY KEY (project_id, path_key)
      );
    `)
    legacy
      .prepare('INSERT INTO projects (id, path, path_key, name, created_at, updated_at, missing) VALUES (?, ?, ?, ?, ?, ?, 0)')
      .run('prj_active', 'D:\\Work\\active', 'd:\\work\\active', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    legacy
      .prepare('INSERT INTO projects (id, path, path_key, name, created_at, updated_at, missing) VALUES (?, ?, ?, ?, ?, ?, 1)')
      .run('prj_old', 'D:\\Work\\reused', '~missing/prj_old', 'old', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')
    legacy
      .prepare('INSERT INTO project_paths (project_id, path_key, path, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
      .run('prj_old', 'd:\\work\\reused', 'D:\\Work\\reused', 1000, 2000)
    legacy
      .prepare('INSERT INTO project_paths (project_id, path_key, path, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
      .run('prj_active', 'd:\\work\\reused', 'D:\\Work\\reused', 3000, 4000)
    legacy
      .prepare('INSERT INTO project_paths (project_id, path_key, path, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
      .run('prj_active', 'd:\\work\\active', 'D:\\Work\\active', 5000, 6000)
    legacy.exec('PRAGMA user_version = 1')
    legacy.close()

    const migrated = await openDatabase(dbPath)
    const version = Number((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
    expect(version).toBe(7)
    const ranges = listProjectPathRanges(migrated)
    const reused = ranges.filter((item) => item.pathKey === 'd:/work/reused')
    expect(reused.length).toBeGreaterThanOrEqual(2)
    const oldRange = reused.find((item) => item.projectId === 'prj_old')
    const activeReused = reused.find((item) => item.projectId === 'prj_active' && item.pathKey === 'd:/work/reused')
    expect(oldRange).toBeTruthy()
    expect(activeReused).toBeTruthy()
    expect(oldRange?.validTo).toBe(3000)
    // 活动项目已迁出的历史路径应关闭区间，不能永久敞开抢夺新会话归属。
    expect(activeReused?.validTo).toBe(4000)
    const activeOwn = ranges.find(
      (item) => item.projectId === 'prj_active' && item.pathKey === 'd:/work/active'
    )
    expect(activeOwn?.validTo).toBeNull()
    migrated.close()
  })
})

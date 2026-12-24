import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { strToU8, zipSync } from 'fflate'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = path.join(os.tmpdir(), `writ-review-core-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')
process.env.WRIT_SKIP_MIGRATION = '1'

const fsUtils = await import('../../src/core/fs-utils')
const skills = await import('../../src/core/skills')
const projects = await import('../../src/core/projects')
const intro = await import('../../src/core/intro')
const backups = await import('../../src/core/skill-backup')
const cache = await import('../../src/core/skill-cache')
const locks = await import('../../src/core/project-lock')
const db = await import('../../src/core/db')

const workspace = path.join(root, 'workspace')

beforeAll(async () => {
  await fs.mkdir(workspace, { recursive: true })
})

afterAll(async () => {
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('backup and trash safety', () => {
  it('creates unique backup versions, prunes by maxVersionsPerFile, and throws when backup fails', async () => {
    const source = path.join(workspace, 'config.json')
    await fs.writeFile(source, '{"a":1}\n', 'utf8')
    const paths: string[] = []
    for (let index = 0; index < 5; index += 1) {
      await fs.writeFile(source, `{"a":${index}}\n`, 'utf8')
      const backup = await fsUtils.backupFile(source, 'config', 'test-key', 'config.json')
      paths.push(backup.path)
    }
    expect(new Set(paths).size).toBe(5)
    await fsUtils.cleanupBackups(365, 2)
    const keyDir = path.join(process.env.WRIT_HOME!, 'backups', 'config', 'test-key')
    const versionDirs = (await fs.readdir(keyDir, { withFileTypes: true })).filter((entry) => entry.isDirectory())
    expect(versionDirs.length).toBe(2)

    await expect(
      fsUtils.backupFile(path.join(workspace, 'missing-file.json'), 'config', 'test-key', 'missing.json')
    ).rejects.toThrow()
  })

  it('maps residual validation and backup skill errors to stable API codes with status', async () => {
    const { resolveApiError } = await import('../../src/core/errors')
    const validation = resolveApiError(new Error('项目介绍格式不正确：summary'))
    expect(validation.status).toBe(400)
    expect(validation.error.code).toBe('VALIDATION_ERROR')
    expect(resolveApiError(new Error('不能删除技能根目录，请使用删除技能')).status).toBe(400)
    expect(resolveApiError(new Error('文件路径不合法')).status).toBe(400)
    const backup = resolveApiError(new Error('备份技能清单路径重复：a'))
    expect(backup.status).toBe(409)
    expect(backup.error.code).toBe('BACKUP_INVALID')
    expect(resolveApiError(new Error('项目恢复日志损坏')).status).toBe(500)
    for (const message of [
      '恢复目标经过符号链接或 junction：x',
      '恢复目标不是真实目录或经过符号链接/junction',
      '备份范围不正确',
      '备份里没有技能',
      '备份 manifest.json 无法解析'
    ]) {
      const mapped = resolveApiError(new Error(message))
      expect(mapped.status, message).toBeGreaterThanOrEqual(400)
      expect(mapped.status, message).toBeLessThan(500)
      expect(mapped.error.code, message).not.toBe('INTERNAL_ERROR')
    }
  })

  it('creates unique database backup file names even when called repeatedly in the same second', async () => {
    const databaseInfo = await import('../../src/core/database-info')
    await db.getAppDb()
    const first = await databaseInfo.backupDatabase()
    const second = await databaseInfo.backupDatabase()
    expect(first.path).not.toBe(second.path)
    expect(await fs.stat(first.path)).toBeTruthy()
    expect(await fs.stat(second.path)).toBeTruthy()
    await fs.rm(first.path, { force: true })
    await fs.rm(second.path, { force: true })
  })

  it('prunes old version directories by mtime without deleting old category/key directories', async () => {
    const category = path.join(process.env.WRIT_HOME!, 'backups', 'config-category-old')
    const keyDir = path.join(category, 'some-key')
    const oldVersion = path.join(keyDir, '2020-01-01T00-00-00-000Z-old')
    const newVersion = path.join(keyDir, '2026-01-01T00-00-00-000Z-new')
    await fs.mkdir(oldVersion, { recursive: true })
    await fs.mkdir(newVersion, { recursive: true })
    await fs.writeFile(path.join(oldVersion, 'old.json'), '{"old":true}\n', 'utf8')
    await fs.writeFile(path.join(newVersion, 'new.json'), '{"new":true}\n', 'utf8')
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    await fs.utimes(oldVersion, old, old)
    await fs.utimes(path.join(oldVersion, 'old.json'), old, old)
    // 分类目录与 key 目录本身 mtime 很旧也不能被整目录删除（旧实现会从这里误删）。
    await fs.utimes(keyDir, old, old)
    await fs.utimes(category, old, old)
    await fsUtils.cleanupBackups(1, 30)
    expect(await fs.stat(category)).toBeTruthy()
    expect(await fs.stat(keyDir)).toBeTruthy()
    expect(await fs.stat(newVersion)).toBeTruthy()
    expect(await fs.stat(path.join(newVersion, 'new.json'))).toBeTruthy()
    expect(await fs.stat(oldVersion).catch(() => null)).toBeNull()
  })

  it('keeps all concurrent same-name trash items without overwriting', async () => {
    const trashPaths: string[] = []
    const contents = ['A', 'B', 'C', 'D', 'E', 'F']
    const sources = contents.map((_, index) => path.join(workspace, `trash-${index}`))
    for (let index = 0; index < sources.length; index += 1) {
      await fs.mkdir(sources[index], { recursive: true })
      await fs.writeFile(path.join(sources[index], 'same.txt'), contents[index], 'utf8')
    }
    const results = await Promise.all(sources.map((source) => fsUtils.moveToTrash(source, 'skills/concurrent')))
    trashPaths.push(...results)
    expect(new Set(trashPaths).size).toBe(sources.length)
    const restored = await Promise.all(trashPaths.map((file) => fs.readFile(path.join(file, 'same.txt'), 'utf8')))
    expect(new Set(restored)).toEqual(new Set(contents))
  })

  it('rejects deleting the skill root or SKILL.md through the text file endpoint', async () => {
    const created = await skills.createSkill({
      scope: 'global',
      id: 'delete-guard',
      name: 'Delete Guard',
      description: '用于验证技能文件删除接口不能绕过 SKILL.md 保护与备份流程',
      body: '# Delete Guard\n\n## 何时使用\n\n- 验证删除保护时使用\n'
    })
    await expect(skills.deleteSkillTextFile(created.key, 'scripts/..')).rejects.toThrow()
    await expect(skills.deleteSkillTextFile(created.key, '.')).rejects.toThrow()
    await expect(skills.deleteSkillTextFile(created.key, 'SKILL.md')).rejects.toThrow()
    await expect(skills.deleteSkillTextFile(created.key, 'skill.md')).rejects.toThrow()
    expect(await fs.stat(path.join(created.path, 'SKILL.md'))).toBeTruthy()
  })

  it('keeps an invalid intro.json instead of overwriting it with a generated draft', async () => {
    const projectDir = path.join(workspace, 'invalid-intro-project')
    await fs.mkdir(path.join(projectDir, '.writ'), { recursive: true })
    const introFile = path.join(projectDir, '.writ', 'intro.json')
    const original = '{"schemaVersion":1,"name":""}\n'
    await fs.writeFile(introFile, original, 'utf8')
    await projects.importProject({ path: projectDir, name: 'Invalid Intro Project' })
    expect(await fs.readFile(introFile, 'utf8')).toBe(original)
    const data = await intro.readProjectIntro(projectDir)
    expect(data.intro).toBeNull()
    expect(data.issues.length).toBeGreaterThan(0)
  })

  it('protects backup exports from overwrite and rejects tampered or zip-bomb archives', async () => {
    const created = await skills.createSkill({
      scope: 'global',
      id: 'backup-security',
      name: 'Backup Security',
      description: '用于验证技能备份归档校验与导出覆盖保护的测试技能',
      body: '# Backup Security\n\n## 何时使用\n\n- 验证备份安全时使用\n'
    })
    const backup = await backups.createSkillBackup({ scope: 'global', skillKeys: [created.key] })
    const exportPath = path.join(workspace, 'backup-security.zip')
    await backups.exportSkillBackup(backup.id, exportPath)
    await expect(backups.exportSkillBackup(backup.id, exportPath)).rejects.toThrow()
    await backups.exportSkillBackup(backup.id, exportPath, { overwrite: true })

    const archiveFile = backup.archivePath
    const original = await fs.readFile(archiveFile)
    const tampered = Buffer.from(original)
    tampered[tampered.length - 1] = tampered[tampered.length - 1] ^ 0xff
    await fs.writeFile(archiveFile, tampered)
    await expect(
      backups.restoreSkillBackup({ backupId: backup.id, dryRun: true })
    ).rejects.toThrow()
    await fs.writeFile(archiveFile, original)

    const zero = Buffer.alloc(2 * 1024 * 1024)
    const hash = createHash('sha256').update(zero).digest('hex')
    const manifest = {
      schemaVersion: 1,
      appVersion: 'test',
      createdAt: new Date().toISOString(),
      scope: 'global',
      skills: [
        {
          id: 'bomb',
          name: 'Bomb',
          scope: 'global',
          source: 'test',
          flat: false,
          archivePath: 'files/test/bomb',
          fileCount: 1,
          totalBytes: zero.length,
          files: [{ path: 'SKILL.md', size: zero.length, sha256: hash }]
        }
      ]
    }
    const bombPath = path.join(workspace, 'bomb.zip')
    await fs.writeFile(
      bombPath,
      zipSync(
        {
          'manifest.json': strToU8(JSON.stringify(manifest)),
          'files/test/bomb/SKILL.md': new Uint8Array(zero)
        },
        { level: 9 }
      )
    )
    await expect(backups.importSkillBackup({ archivePath: bombPath })).rejects.toThrow()

    const adsManifest = {
      ...manifest,
      skills: [
        {
          ...manifest.skills[0],
          id: 'ads',
          archivePath: 'files/test/ads',
          totalBytes: 5,
          files: [{ path: 'evil:ads', size: 5, sha256: createHash('sha256').update('hello').digest('hex') }]
        }
      ]
    }
    const adsPath = path.join(workspace, 'ads.zip')
    await fs.writeFile(
      adsPath,
      zipSync({
        'manifest.json': strToU8(JSON.stringify(adsManifest)),
        'files/test/ads/evil:ads': strToU8('hello')
      })
    )
    await expect(backups.importSkillBackup({ archivePath: adsPath })).rejects.toThrow()
  })

  it('migrates old usage_file_touches table by clearing sensitive command/workdir rows', async () => {
    const oldDbPath = path.join(workspace, 'old-v2.db')
    const old = new DatabaseSync(oldDbPath)
    old.exec(`
      CREATE TABLE usage_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, path_key TEXT NOT NULL UNIQUE,
        db_size INTEGER, db_mtime INTEGER, wal_size INTEGER, wal_mtime INTEGER,
        last_scan_started_at INTEGER, last_scan_finished_at INTEGER, last_scan_status TEXT,
        last_error TEXT, fingerprint TEXT
      );
      CREATE TABLE usage_cursors (
        source_id INTEGER, table_name TEXT, last_rowid INTEGER, last_time_updated INTEGER, updated_at INTEGER,
        PRIMARY KEY (source_id, table_name)
      );
      CREATE TABLE usage_file_touches (
        id INTEGER PRIMARY KEY, source_id INTEGER NOT NULL, event_key TEXT NOT NULL, session_id TEXT NOT NULL,
        project_id TEXT, tool TEXT NOT NULL, file_path TEXT, workdir TEXT, command TEXT, timestamp INTEGER NOT NULL,
        UNIQUE (source_id, event_key)
      );
      CREATE TABLE usage_pending_rows (
        source_id INTEGER NOT NULL, table_name TEXT NOT NULL, row_id INTEGER NOT NULL,
        session_id TEXT, call_id TEXT, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (source_id, table_name, row_id)
      );
    `)
    old.prepare('INSERT INTO usage_sources (path, path_key, last_scan_status, fingerprint) VALUES (?, ?, ?, ?)').run(
      'C:\\secret\\opencode.db',
      'c:/secret/opencode.db',
      'done',
      'old-fingerprint'
    )
    old
      .prepare(
        'INSERT INTO usage_file_touches (source_id, event_key, session_id, tool, file_path, workdir, command, timestamp) VALUES (1, ?, ?, ?, ?, ?, ?, 1)'
      )
      .run('hash', 'ses', 'shell', 'x', 'C:\\secret', 'echo TOP-SECRET-OLD-COMMAND')
    old
      .prepare(
        'INSERT INTO usage_pending_rows (source_id, table_name, row_id, session_id, call_id, first_seen_at, last_seen_at) VALUES (1, ?, ?, ?, ?, ?, ?)'
      )
      .run('part', 1, 'ses', 'TOP-SECRET-PENDING', 1, 1)
    old.exec('PRAGMA user_version = 2')
    old.close()
    const migrated = await db.openDatabase(oldDbPath)
    const version = Number((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
    expect(version).toBe(6)
    const columns = (migrated.prepare('PRAGMA table_info(usage_file_touches)').all() as Array<{ name: string }>).map(
      (row) => row.name
    )
    expect(columns).toContain('skill_id')
    expect(columns).not.toContain('command')
    expect(columns).not.toContain('workdir')
    expect((migrated.prepare('SELECT COUNT(*) AS count FROM usage_file_touches').get() as { count: number }).count).toBe(0)
    expect((migrated.prepare('SELECT COUNT(*) AS count FROM usage_cursors').get() as { count: number }).count).toBe(0)
    expect((migrated.prepare('SELECT COUNT(*) AS count FROM usage_pending_rows').get() as { count: number }).count).toBe(0)
    // 不手工 checkpoint：迁移函数自身必须已截断 WAL 且不残留旧敏感字节。
    migrated.close()
    for (const suffix of ['', '-wal', '-shm']) {
      const bytes = await fs.readFile(`${oldDbPath}${suffix}`).catch(() => Buffer.alloc(0))
      expect(bytes.includes(Buffer.from('TOP-SECRET-OLD-COMMAND', 'utf8'))).toBe(false)
      expect(bytes.includes(Buffer.from('TOP-SECRET-PENDING', 'utf8'))).toBe(false)
    }

    const fakeVacuumFail = {
      exec: (sql: string) => {
        if (sql === 'VACUUM') throw new Error('vacuum failed')
      },
      prepare: () => ({ get: () => ({ busy: 0 }) })
    }
    expect(() => db.compactLegacyUsageDatabase(fakeVacuumFail as never)).toThrow(/VACUUM/)
    const fakeCheckpointBusy = {
      exec: () => undefined,
      prepare: () => ({ get: () => ({ busy: 1 }) })
    }
    expect(() => db.compactLegacyUsageDatabase(fakeCheckpointBusy as never, 2)).toThrow(/checkpoint/i)
  })

  it('removes disappeared skills from the global skill cache', async () => {
    const makeSkill = (id: string): Record<string, unknown> => ({
      key: `global-opencode::${id}::${id}`,
      id,
      name: id,
      description: 'cache test skill description long enough',
      scope: 'global',
      sourceId: 'global-opencode',
      sourceLabel: 'global',
      sourcePath: path.join(process.env.XDG_CONFIG_HOME!, 'opencode', 'skills'),
      skillFilePath: path.join(process.env.XDG_CONFIG_HOME!, 'opencode', 'skills', id, 'SKILL.md'),
      editable: true,
      flat: false,
      autoinvoke: true,
      registered: false,
      shadowed: false,
      fileCount: 1,
      size: 10,
      mtime: Date.now(),
      warnings: []
    })
    await cache.saveSkillCache([makeSkill('cache-a'), makeSkill('cache-b')] as never)
    expect((await cache.readSkillCache()).map((item) => item.id).sort()).toEqual(['cache-a', 'cache-b'])
    await cache.saveSkillCache([makeSkill('cache-a')] as never)
    expect((await cache.readSkillCache()).map((item) => item.id)).toEqual(['cache-a'])
  })

  it('checks PID before treating an old project lock as stale', async () => {
    const locksDir = path.join(process.env.WRIT_HOME!, 'locks')
    await fs.mkdir(locksDir, { recursive: true })
    const deadLock = path.join(locksDir, 'project-dead.lock')
    const oldDate = new Date(Date.now() - 120_000)
    await fs.writeFile(
      deadLock,
      JSON.stringify({ pid: 999999, nonce: 'dead-nonce', label: 'dead', createdAt: 1 }),
      'utf8'
    )
    await fs.utimes(deadLock, oldDate, oldDate)
    const result = await locks.withProjectLock('dead', async () => 'reclaimed', { timeoutMs: 3000 })
    expect(result).toBe('reclaimed')
    expect(await fs.stat(deadLock).catch(() => null)).toBeNull()

    const liveLock = path.join(locksDir, 'project-live.lock')
    await fs.writeFile(
      liveLock,
      JSON.stringify({ pid: process.pid, nonce: 'live-nonce', label: 'live', createdAt: 1 }),
      'utf8'
    )
    await fs.utimes(liveLock, oldDate, oldDate)
    await expect(
      locks.withProjectLock('live', async () => 'should-not-run', { timeoutMs: 250 })
    ).rejects.toMatchObject({ code: 'PROJECT_BUSY' })
    await fs.rm(liveLock, { force: true })
  })
})

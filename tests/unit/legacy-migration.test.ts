import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, describe, expect, it } from 'vitest'
import { migrateLegacyData } from '../../src/core/legacy-migration'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'writ-migrate-test-'))
const legacy = path.join(root, 'SkillDeck')
const target = path.join(root, '羽书')
const legacyBackups = path.join(legacy, 'backups', 'skills')
const targetBackups = path.join(target, 'backups', 'skills')

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('legacy data migration', () => {
  it('copies config, database and backups, then rewrites absolute paths', async () => {
    fs.mkdirSync(path.join(legacy, 'data'), { recursive: true })
    fs.mkdirSync(legacyBackups, { recursive: true })
    fs.writeFileSync(path.join(legacy, 'config.json'), JSON.stringify({ api: { token: 'keep-me' } }))
    fs.writeFileSync(path.join(legacy, 'projects.json'), JSON.stringify({ schemaVersion: 1, projects: [] }))
    const archive = path.join(legacyBackups, 'backup-1.zip')
    fs.writeFileSync(archive, 'zip-bytes')

    const legacyDb = new DatabaseSync(path.join(legacy, 'data', 'skilldeck.db'))
    legacyDb.exec(`
      CREATE TABLE skill_backups (id TEXT PRIMARY KEY, archive_path TEXT NOT NULL);
      CREATE TABLE project_active_skills (project_id TEXT NOT NULL, skill_id TEXT NOT NULL);
    `)
    legacyDb
      .prepare('INSERT INTO skill_backups (id, archive_path) VALUES (?, ?)')
      .run('backup-1', archive)
    legacyDb
      .prepare('INSERT INTO project_active_skills (project_id, skill_id) VALUES (?, ?)')
      .run('prj-1', 'skilldeck-dev')
    legacyDb.close()

    const result = await migrateLegacyData(legacy, target)
    expect(result.migrated).toBe(true)
    expect(fs.existsSync(path.join(target, 'config.json'))).toBe(true)
    expect(fs.existsSync(path.join(target, 'projects.json'))).toBe(true)
    expect(fs.existsSync(path.join(targetBackups, 'backup-1.zip'))).toBe(true)

    const migrated = new DatabaseSync(path.join(target, 'data', 'writ.db'), { readOnly: true })
    const backup = migrated.prepare('SELECT archive_path FROM skill_backups WHERE id = ?').get('backup-1') as {
      archive_path: string
    }
    const active = migrated
      .prepare('SELECT skill_id FROM project_active_skills WHERE project_id = ?')
      .get('prj-1') as { skill_id: string }
    const check = migrated.prepare('PRAGMA quick_check').get() as Record<string, unknown>
    migrated.close()

    expect(backup.archive_path.startsWith(targetBackups)).toBe(true)
    expect(backup.archive_path.endsWith('backup-1.zip')).toBe(true)
    expect(active.skill_id).toBe('winged-writ-dev')
    expect(Object.values(check)[0]).toBe('ok')
    expect(fs.existsSync(path.join(target, '.migrated-from-skilldeck.json'))).toBe(true)
    expect(fs.existsSync(path.join(legacy, 'data', 'skilldeck.db'))).toBe(true)

    const second = await migrateLegacyData(legacy, target)
    expect(second.migrated).toBe(false)
  })
})

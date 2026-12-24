import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SkillSummary } from '../../src/shared/types.js'

const rootBase = fs.mkdtempSync(path.join(os.tmpdir(), 'writ-maintenance-'))
process.env.WRIT_HOME = path.join(rootBase, 'appdata')
process.env.WRIT_DB = path.join(rootBase, 'appdata', 'writ.db')
process.env.WRIT_SKIP_MIGRATION = '1'

const { closeAppDb, getAppDb } = await import('../../src/core/db.js')

let root: string
let xdg: string

describe('skill maintenance', () => {
  beforeEach(() => {
    root = path.join(rootBase, randomUUID())
    xdg = path.join(root, 'xdg')
    fs.mkdirSync(xdg, { recursive: true })
    process.env.XDG_CONFIG_HOME = xdg
    process.env.WRIT_DB = path.join(root, 'writ.db')
    closeAppDb()
  })

  afterEach(() => {
    closeAppDb()
    fs.rmSync(root, { recursive: true, force: true })
  })

  afterAll(() => {
    closeAppDb()
    fs.rmSync(rootBase, { recursive: true, force: true })
  })

  it('records core create/update/file operations and merges into polish clusters', async () => {
    const authoring = await import('../../src/core/skill-authoring.js')
    const skills = await import('../../src/core/skills.js')
    const scanner = await import('../../src/core/scanner.js')
    const maintenance = await import('../../src/core/skill-maintenance.js')

    const created = await authoring.createSkillWithActivation({
      scope: 'global',
      id: 'maint-demo',
      name: 'Maintenance Demo',
      description: '用于验证技能维护记录；返回测试结果。',
      body: '# Maintenance Demo\n\n## 步骤\n\n1. 运行测试。',
      activate: false
    })
    await skills.updateSkillBody(created.key, '# Maintenance Demo\n\n## 步骤\n\n1. 运行测试。\n2. 继续。')
    await skills.writeSkillTextFile(created.key, 'references/notes.md', '# Notes\n\nv1\n')
    await skills.createSkillTextFile(created.key, 'references/extra.md', '# Extra\n')
    await skills.deleteSkillTextFile(created.key, 'references/extra.md')

    const detail = await scanner.getSkillDetail(created.key, { queryOpencode: false })
    const summary = await maintenance.getSkillMaintenanceSummaryForSkill(detail, { days: 0 })
    expect(summary.createdAt).toBeGreaterThan(0)
    expect(summary.opencodeEpisodes).toBe(0)
    expect(summary.writEpisodes).toBe(1)
    expect(summary.episodes).toBe(1)
    expect(summary.records.some((record) => record.action === 'create')).toBe(false)
    expect(summary.records[0]?.source).toBe('writ')
    const db = await getAppDb()
    const rows = db
      .prepare('SELECT action, files_json FROM skill_maintenance_events ORDER BY occurred_at, id')
      .all() as Array<{ action: string; files_json: string }>
    expect(rows.map((row) => row.action)).toEqual([
      'create',
      'update',
      'write_file',
      'create_file',
      'delete_file'
    ])
    expect(rows[0]?.files_json).toContain('SKILL.md')
    expect(rows[2]?.files_json).toContain('references/notes.md')
    expect(rows[4]?.files_json).toContain('references/extra.md')
  })

  it('separates writ clusters by 15 min and merges OpenCode maintenance episodes', async () => {
    const maintenance = await import('../../src/core/skill-maintenance.js')
    const identity = { ownerKind: 'global' as const, ownerId: '', skillId: 'skill-x' }
    const T0 = 1_800_000_000_000
    await maintenance.insertSkillMaintenanceEvent(identity, 'create', ['SKILL.md'], T0 - 10 * 60_000)
    await maintenance.insertSkillMaintenanceEvent(identity, 'update', ['SKILL.md'], T0)
    await maintenance.insertSkillMaintenanceEvent(identity, 'write_file', ['references/a.md'], T0 + 20 * 60_000)
    await maintenance.insertSkillMaintenanceEvent(identity, 'update', ['SKILL.md'], T0 + 20 * 60_000 + 60_000)
    await maintenance.insertSkillMaintenanceEvent(identity, 'create_file', ['references/b.md'], T0 + 60 * 60_000)

    const db = await getAppDb()
    db.prepare(
      `INSERT INTO usage_sources (id, path, path_key, last_scan_finished_at, last_scan_status)
       VALUES (1, 'C:/mock/opencode.db', 'mock', ?, 'done')`
    ).run(T0)
    db.prepare(
      `INSERT INTO usage_episodes
         (source_id, session_id, skill_id, project_id, kind, started_at, ended_at, explicit_count, read_count, write_count, files_json)
       VALUES (1, 'ses-1', 'skill-x', 'p1', 'maintenance', ?, ?, 0, 0, 2, ?)`
    ).run(T0 + 5 * 60_000, T0 + 6 * 60_000, JSON.stringify(['SKILL.md', 'references/c.md']))

    const summary = await maintenance.getSkillMaintenanceSummary({ skillId: 'skill-x', identity, days: 0 })
    expect(summary.createdAt).toBe(T0 - 10 * 60_000)
    expect(summary.writEpisodes).toBe(3)
    expect(summary.opencodeEpisodes).toBe(1)
    expect(summary.episodes).toBe(4)
    expect(summary.records).toHaveLength(4)
    expect(summary.records.filter((record) => record.source === 'opencode')).toEqual([
      { source: 'opencode', action: 'edit', files: ['SKILL.md', 'references/c.md'], at: T0 + 6 * 60_000 }
    ])
    expect(summary.records.filter((record) => record.source === 'writ')).toHaveLength(3)

    // days 过滤只影响打磨记录，创制时间仍保留。
    const recent = await maintenance.getSkillMaintenanceSummary({
      skillId: 'skill-x',
      identity,
      days: 1
    })
    expect(recent.createdAt).toBe(T0 - 10 * 60_000)
  })

  it('logs restore overwrite and keeps logging best-effort', async () => {
    const authoring = await import('../../src/core/skill-authoring.js')
    const skills = await import('../../src/core/skills.js')
    const backups = await import('../../src/core/skill-backup.js')
    const scanner = await import('../../src/core/scanner.js')
    const maintenance = await import('../../src/core/skill-maintenance.js')

    const created = await authoring.createSkillWithActivation({
      scope: 'global',
      id: 'restore-demo',
      name: 'Restore Demo',
      description: '用于验证恢复记录；返回测试结果。',
      body: '# Restore Demo\n\n## 步骤\n\n1. 原版。',
      activate: false
    })
    const backup = await backups.createSkillBackup({ scope: 'global', note: 'restore test' })
    await skills.updateSkillBody(created.key, '# Restore Demo\n\n## 步骤\n\n1. 修改版。')
    const restore = await backups.restoreSkillBackup({
      backupId: backup.id,
      confirm: true,
      conflict: 'overwrite'
    })
    expect(restore.errors).toEqual([])
    expect(restore.overwritten).toBeGreaterThanOrEqual(1)
    const db = await getAppDb()
    const restoreRows = db
      .prepare("SELECT COUNT(*) AS c FROM skill_maintenance_events WHERE action = 'restore'")
      .get() as { c?: number }
    expect(Number(restoreRows.c ?? 0)).toBeGreaterThanOrEqual(1)

    const detail = await scanner.getSkillDetail(created.key, { queryOpencode: false })
    const summary = await maintenance.getSkillMaintenanceSummaryForSkill(detail, { days: 0 })
    expect(summary.records.some((record) => record.action === 'restore')).toBe(true)

    // 归属无法解析的假项目技能不得抛错。
    const fake = {
      id: 'ghost',
      scope: 'project',
      sourceId: 'unknown',
      ownerId: 'missing-owner',
      sourcePath: 'C:/definitely-missing-project/.opencode/skills/ghost',
      skillFilePath: 'C:/definitely-missing-project/.opencode/skills/ghost/SKILL.md'
    } as unknown as SkillSummary
    await expect(maintenance.recordSkillMaintenanceEvent(fake, 'update', ['SKILL.md'])).resolves.toBe(false)
  })
})

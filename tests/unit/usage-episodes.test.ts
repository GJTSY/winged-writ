import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

const rootBase = fs.mkdtempSync(path.join(os.tmpdir(), 'writ-episodes-'))
process.env.WRIT_HOME = path.join(rootBase, 'appdata')
process.env.WRIT_DB = path.join(rootBase, 'appdata', 'writ.db')
process.env.WRIT_SKIP_MIGRATION = '1'

const { closeAppDb, getAppDb, openDatabase } = await import('../../src/core/db.js')
const {
  clearAllUsageEpisodes,
  drainDirtyUsageEpisodes,
  rebuildUsageEpisodesForSource,
  USAGE_EPISODE_GAP_MS
} = await import('../../src/core/usage-episodes.js')
const { getUsageOverviewFromDb } = await import('../../src/core/usage-db.js')

let root: string
let appDbPath: string

const T0 = 1_800_000_000_000

function insertSource(db: import('node:sqlite').DatabaseSync, sourceId = 1): void {
  db.prepare(
    `INSERT OR REPLACE INTO usage_sources (id, path, path_key, last_scan_finished_at, last_scan_status)
     VALUES (?, ?, ?, ?, 'done')`
  ).run(sourceId, `C:/mock/opencode-${sourceId}.db`, `mock-${sourceId}`, T0)
}

describe('usage episodes', () => {
  beforeEach(() => {
    root = path.join(rootBase, randomUUID())
    fs.mkdirSync(root, { recursive: true })
    appDbPath = path.join(root, 'writ.db')
    process.env.WRIT_DB = appDbPath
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

  it('merges explicit calls and read-like touches into use episodes and edit/write into maintenance', async () => {
    const db = await getAppDb()
    insertSource(db)
    const insertEvent = db.prepare(
      `INSERT INTO usage_events (source_id, event_key, session_id, project_id, skill_id, skill_name, source, call_id, timestamp)
       VALUES (1, ?, ?, ?, 'skill-a', 'Skill A', ?, ?, ?)`
    )
    const insertTouch = db.prepare(
      `INSERT INTO usage_file_touches (source_id, event_key, session_id, project_id, tool, skill_id, file_path, kind, approximate, timestamp)
       VALUES (1, ?, ?, ?, ?, 'skill-a', ?, 'file', 0, ?)`
    )
    insertEvent.run('ev-1', 's1', 'p1', 'user', 'c1', T0)
    insertEvent.run('ev-2', 's1', 'p1', 'model', 'c2', T0 + 5 * 60_000)
    insertTouch.run('t-read', 's1', 'p1', 'read', 'SKILL.md', T0 + 10 * 60_000)
    insertTouch.run('t-grep', 's1', 'p1', 'grep', 'references/a.md', T0 + 20 * 60_000)
    insertTouch.run('t-shell', 's1', 'p1', 'shell', 'scripts/run.py', T0 + 12 * 60_000)
    insertTouch.run('t-edit', 's1', 'p1', 'edit', 'SKILL.md', T0 + 14 * 60_000)
    insertTouch.run('t-write', 's1', 'p1', 'write', 'references/b.md', T0 + 16 * 60_000)
    insertTouch.run('t-read-late', 's1', 'p1', 'read', 'references/c.md', T0 + 50 * 60_000)
    insertEvent.run('ev-s2', 's2', 'p1', 'model', 'c3', T0 + 60 * 60_000)

    // 插入只登记脏分组（按 source/session/skill 去重），不提前生成回合。
    expect(db.prepare('SELECT COUNT(*) AS c FROM usage_episode_dirty').get()).toMatchObject({ c: 2 })
    expect(db.prepare('SELECT COUNT(*) AS c FROM usage_episodes').get()).toMatchObject({ c: 0 })

    const drained = drainDirtyUsageEpisodes(db)
    expect(drained.groups).toBe(2)
    expect(drained.useEpisodes).toBe(3)
    expect(drained.maintenanceEpisodes).toBe(1)
    expect(drainDirtyUsageEpisodes(db).groups).toBe(0)

    const useRows = db
      .prepare("SELECT * FROM usage_episodes WHERE skill_id = 'skill-a' AND kind = 'use' ORDER BY started_at")
      .all() as Array<Record<string, unknown>>
    expect(useRows).toHaveLength(3)
    expect(useRows[0]).toMatchObject({
      source_id: 1,
      session_id: 's1',
      explicit_count: 2,
      read_count: 2,
      write_count: 0,
      started_at: T0,
      ended_at: T0 + 20 * 60_000,
      project_id: 'p1'
    })
    expect(useRows[1]).toMatchObject({ explicit_count: 0, read_count: 1, started_at: T0 + 50 * 60_000 })
    expect(useRows[2]).toMatchObject({ session_id: 's2', explicit_count: 1, read_count: 0 })

    const maintenance = db
      .prepare("SELECT * FROM usage_episodes WHERE skill_id = 'skill-a' AND kind = 'maintenance'")
      .all() as Array<Record<string, unknown>>
    expect(maintenance).toHaveLength(1)
    expect(maintenance[0]).toMatchObject({
      session_id: 's1',
      write_count: 2,
      explicit_count: 0,
      read_count: 0,
      started_at: T0 + 14 * 60_000,
      ended_at: T0 + 16 * 60_000
    })
    expect(JSON.parse(String(maintenance[0].files_json)) as string[]).toEqual(
      expect.arrayContaining(['SKILL.md', 'references/b.md'])
    )
    // shell 近似命中不进入等级/打磨。
    expect(JSON.stringify(maintenance[0].files_json)).not.toContain('scripts/run.py')

    const overview = await getUsageOverviewFromDb({}, { enabled: true, skills: [], projects: [] })
    expect(overview.available).toBe(true)
    const skill = overview.skills.find((item) => item.skillId === 'skill-a')
    expect(skill).toMatchObject({
      calls: 3,
      useEpisodes: 3,
      maintenanceEpisodes: 1,
      modelCalls: 2,
      userMentions: 1,
      lastUsedAt: T0 + 60 * 60_000,
      lastMaintainedAt: T0 + 16 * 60_000
    })
    expect(overview.totals).toMatchObject({ calls: 3, useEpisodes: 3, maintenanceEpisodes: 1 })
    expect(USAGE_EPISODE_GAP_MS).toBe(15 * 60_000)
  })

  it('handles date boundary exactly at 15 minutes and updates dirty groups on delete/update', async () => {
    const db = await getAppDb()
    insertSource(db)
    const insertRead = db.prepare(
      `INSERT INTO usage_file_touches (source_id, event_key, session_id, project_id, tool, skill_id, file_path, kind, approximate, timestamp)
       VALUES (1, ?, 's1', NULL, 'read', 'skill-b', ?, 'file', 0, ?)`
    )
    insertRead.run('r1', 'a.md', T0)
    insertRead.run('r2', 'b.md', T0 + USAGE_EPISODE_GAP_MS)
    insertRead.run('r3', 'c.md', T0 + 2 * USAGE_EPISODE_GAP_MS + 1)
    drainDirtyUsageEpisodes(db)
    expect(
      db.prepare("SELECT COUNT(*) AS c FROM usage_episodes WHERE skill_id='skill-b'").get()
    ).toMatchObject({ c: 2 })

    db.prepare("UPDATE usage_file_touches SET timestamp = ? WHERE event_key = 'r2'").run(T0 + 30 * 60_000)
    drainDirtyUsageEpisodes(db)
    const rows = db
      .prepare("SELECT started_at, ended_at FROM usage_episodes WHERE skill_id='skill-b' ORDER BY started_at")
      .all() as Array<{ started_at: number; ended_at: number }>
    expect(rows).toEqual([
      { started_at: T0, ended_at: T0 },
      { started_at: T0 + 30 * 60_000, ended_at: T0 + 2 * USAGE_EPISODE_GAP_MS + 1 }
    ])

    db.prepare("DELETE FROM usage_file_touches WHERE event_key = 'r1'").run()
    drainDirtyUsageEpisodes(db)
    expect(
      db.prepare("SELECT COUNT(*) AS c FROM usage_episodes WHERE skill_id='skill-b'").get()
    ).toMatchObject({ c: 1 })
  })

  it('builds episodes and maintenance during a real incremental usage sync', async () => {
    process.env.XDG_CONFIG_HOME = path.join(root, 'config')
    const skillDir = path.join(root, 'config', 'opencode', 'skills', 'demo')
    fs.mkdirSync(skillDir, { recursive: true })
    const skillFile = path.join(skillDir, 'SKILL.md')
    fs.writeFileSync(
      skillFile,
      ['---', 'name: Demo', 'description: Demo skill for manifest sync tests', '---', '', '# Demo'].join('\n')
    )
    const opencodeDbPath = path.join(root, 'opencode.db')
    const { DatabaseSync } = await import('node:sqlite')
    const source = new DatabaseSync(opencodeDbPath)
    source.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
    `)
    source
      .prepare('INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)')
      .run('ses-1', root, T0, T0)
    const insertTool = (callId: string, time: number, tool: string, input: Record<string, unknown>): void => {
      source
        .prepare(
          `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
           VALUES (?, 'ses-1', 0, 'tool', ?, ?, ?, ?)`
        )
        .run(
          `msg-${callId}`,
          callId,
          time,
          time,
          JSON.stringify({ name: tool, state: { status: 'completed', input, metadata: {} } })
        )
    }
    insertTool('call-skill', T0, 'skill', { id: 'demo', name: 'Demo' })
    insertTool('call-read', T0 + 5 * 60_000, 'read', { path: skillFile })
    insertTool('call-edit', T0 + 10 * 60_000, 'edit', { filePath: skillFile })
    source.close()

    const { syncUsageDb } = await import('../../src/core/usage-db.js')
    const first = await syncUsageDb({ force: true, dbPath: opencodeDbPath })
    expect(first.ok, first.reason).toBe(true)
    const db = await getAppDb()
    expect(
      db.prepare("SELECT kind, explicit_count, read_count, write_count FROM usage_episodes WHERE skill_id='demo' ORDER BY kind").all()
    ).toEqual([
      { kind: 'maintenance', explicit_count: 0, read_count: 0, write_count: 1 },
      { kind: 'use', explicit_count: 1, read_count: 1, write_count: 0 }
    ])
    const overview = await getUsageOverviewFromDb({}, { enabled: true, skills: [], projects: [] })
    expect(overview.skills.find((item) => item.skillId === 'demo')).toMatchObject({
      useEpisodes: 1,
      maintenanceEpisodes: 1,
      calls: 1,
      fileTouches: 2
    })

    // 增量追加一条新的 edit（与上次相距超过 15 分钟）：新增打磨回合，不重建整个来源。
    const update = new DatabaseSync(opencodeDbPath)
    update
      .prepare(
        `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
         VALUES ('msg-late', 'ses-1', 0, 'tool', 'call-edit-late', ?, ?, ?)`
      )
      .run(
        T0 + 40 * 60_000,
        T0 + 40 * 60_000,
        JSON.stringify({
          name: 'write',
          state: { status: 'completed', input: { filePath: skillFile }, metadata: {} }
        })
      )
    update.close()
    const second = await syncUsageDb({ force: true, dbPath: opencodeDbPath })
    expect(second.ok, second.reason).toBe(true)
    expect(
      db.prepare("SELECT COUNT(*) AS c FROM usage_episodes WHERE skill_id='demo' AND kind='maintenance'").get()
    ).toMatchObject({ c: 2 })
  })

  it('rebuilds source, clears history and migrates v6 domain aliases + episodes', async () => {
    const db = await getAppDb()
    insertSource(db)
    db.prepare(
      `INSERT INTO usage_events (source_id, event_key, session_id, project_id, skill_id, skill_name, source, call_id, timestamp)
       VALUES (1, 'ev', 's1', 'p1', 'skill-c', 'C', 'model', 'call', ?)`
    ).run(T0)
    drainDirtyUsageEpisodes(db)
    expect(db.prepare('SELECT COUNT(*) AS c FROM usage_episodes').get()).toMatchObject({ c: 1 })

    db.prepare(
      `INSERT INTO skill_classifications (owner_kind, owner_id, skill_id, tier, domains_json, scenarios_json, origin, content_hash, rule_version, classified_at, updated_at)
       VALUES ('global', '', 'legacy-skill', '器术', ?, '[]', 'backfill', NULL, 1, 1, 1)`
    ).run(JSON.stringify(['Android', 'Windows', '刷机']))
    rebuildUsageEpisodesForSource(db, 1)
    expect(db.prepare("SELECT COUNT(*) AS c FROM usage_episodes WHERE skill_id='skill-c'").get()).toMatchObject({ c: 1 })

    clearAllUsageEpisodes(db)
    expect(db.prepare('SELECT COUNT(*) AS c FROM usage_episodes').get()).toMatchObject({ c: 0 })

    // 模拟 v6 旧库：去掉 v7 新数据并把 user_version 降为 6，重新打开触发迁移。
    db.prepare('DELETE FROM usage_episodes').run()
    db.prepare('DELETE FROM usage_episode_dirty').run()
    db.exec('PRAGMA user_version = 6')
    closeAppDb()

    const migrated = await openDatabase(appDbPath)
    try {
      expect(Number((migrated.prepare('PRAGMA user_version').get() as { user_version?: number }).user_version)).toBe(7)
      const classification = migrated
        .prepare("SELECT domains_json FROM skill_classifications WHERE skill_id = 'legacy-skill'")
        .get() as { domains_json?: string }
      expect(JSON.parse(String(classification.domains_json))).toEqual(['移动端', '桌面端', '系统与安全'])
      expect(migrated.prepare('SELECT COUNT(*) AS c FROM usage_episodes').get()).toMatchObject({ c: 1 })
      const trigger = migrated
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'usage_events_episode_dirty_ai'")
        .get()
      expect(trigger).toMatchObject({ name: 'usage_events_episode_dirty_ai' })
    } finally {
      migrated.close()
    }
    // 幂等重开不再产生重复回合。
    closeAppDb()
    const reopened = await openDatabase(appDbPath)
    try {
      expect(reopened.prepare('SELECT COUNT(*) AS c FROM usage_episodes').get()).toMatchObject({ c: 1 })
    } finally {
      reopened.close()
    }
  })
})

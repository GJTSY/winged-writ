import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SkillSummary, UsageFileTool, UsageOverview, UsageQuery, UsageSource } from '../../src/shared/types.js'
import type { RawActivation, RawFileTouch, RawUsageData } from '../../src/core/opencode-usage.js'

const rootBase = path.join(os.tmpdir(), `writ-usage-opt-${randomUUID()}`)
process.env.WRIT_HOME = path.join(rootBase, 'appdata')
process.env.WRIT_DB = path.join(rootBase, 'appdata', 'writ.db')
process.env.WRIT_SKIP_MIGRATION = '1'

const { closeAppDb, getAppDb } = await import('../../src/core/db.js')
const usage = await import('../../src/core/usage-db.js')
const rawUsage = await import('../../src/core/opencode-usage.js')

let root: string
let opencodePath: string
let appDbPath: string

function createSourceDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT,
      time_created INTEGER, time_updated INTEGER
    );
    CREATE TABLE IF NOT EXISTS session_part (
      message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT,
      time_created INTEGER, time_updated INTEGER, data TEXT
    );
    CREATE TABLE IF NOT EXISTS session_message (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
      time_created INTEGER, time_updated INTEGER, data TEXT
    );
    CREATE TABLE IF NOT EXISTS project (id TEXT PRIMARY KEY, worktree TEXT);
  `)
  return db
}

function insertTool(
  db: DatabaseSync,
  options: {
    sessionId: string
    callId: string
    time: number
    tool: string
    status?: string
    input?: Record<string, unknown>
    metadata?: Record<string, unknown>
  }
): void {
  db.prepare(
    `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
     VALUES (?, ?, 0, 'tool', ?, ?, ?, ?)`
  ).run(
    `msg-${options.callId}`,
    options.sessionId,
    options.callId,
    options.time,
    options.time,
    JSON.stringify({
      name: options.tool,
      state: {
        status: options.status ?? 'completed',
        input: options.input ?? {},
        metadata: options.metadata ?? {}
      }
    })
  )
}

function insertPadding(db: DatabaseSync, count: number, start: number): void {
  const stmt = db.prepare(
    `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
     VALUES (?, 'ses-growth', 0, 'reasoning', NULL, ?, ?, ?)`
  )
  const payload = JSON.stringify({ type: 'reasoning', text: 'x'.repeat(1200) })
  for (let index = 0; index < count; index += 1) {
    const time = start + index
    stmt.run(`pad-${start}-${index}`, time, time, payload)
  }
}

function createSkill(id: string, name: string): SkillSummary {
  return {
    key: `global::${id}::${id}`,
    id,
    name,
    description: `${name} description`,
    scope: 'global',
    sourceId: 'global',
    sourceLabel: 'Global',
    sourcePath: path.join(root, 'skills', id),
    skillFilePath: path.join(root, 'skills', id, 'SKILL.md'),
    editable: true,
    flat: false,
    autoinvoke: true,
    registered: true,
    shadowed: false,
    fileCount: 1,
    size: 10,
    mtime: 1000,
    warnings: []
  }
}

beforeEach(() => {
  root = path.join(rootBase, randomUUID())
  opencodePath = path.join(root, 'opencode.db')
  appDbPath = path.join(root, 'appdata', 'writ.db')
  fs.mkdirSync(path.join(root, 'xdg', 'opencode', 'skills'), { recursive: true })
  fs.mkdirSync(path.join(root, 'appdata'), { recursive: true })
  process.env.WRIT_HOME = path.join(root, 'appdata')
  process.env.WRIT_DB = appDbPath
  process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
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

describe('usage index incremental correctness and performance guards', () => {
  it('does not reset cursors when source page_count grows normally', async () => {
    const source = createSourceDb(opencodePath)
    source
      .prepare('INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)')
      .run('ses-growth', root, 1000, 1000)
    insertPadding(source, 500, 1000)
    insertTool(source, {
      sessionId: 'ses-growth',
      callId: 'call-1',
      time: 10_000,
      tool: 'skill',
      input: { id: 'growth-skill' }
    })
    source.close()

    const first = await usage.syncUsageDb({ force: true, dbPath: opencodePath })
    expect(first.ok).toBe(true)
    expect(first.events).toBe(1)
    const appDb = await getAppDb()
    const cursorBefore = Number(
      (appDb.prepare("SELECT last_rowid FROM usage_cursors WHERE table_name = 'session_part'").get() as {
        last_rowid: number
      }).last_rowid
    )

    const writer = createSourceDb(opencodePath)
    const beforePages = Number(
      (writer.prepare('PRAGMA page_count').get() as { page_count: number }).page_count
    )
    insertPadding(writer, 600, 20_000)
    insertTool(writer, {
      sessionId: 'ses-growth',
      callId: 'call-2',
      time: 30_000,
      tool: 'skill',
      input: { id: 'growth-skill' }
    })
    const upperAfter = Number(
      (writer.prepare('SELECT max(rowid) AS value FROM session_part').get() as { value: number }).value
    )
    const afterPages = Number((writer.prepare('PRAGMA page_count').get() as { page_count: number }).page_count)
    writer.close()
    expect(afterPages).toBeGreaterThan(beforePages)

    const second = await usage.syncUsageDb({ force: true, dbPath: opencodePath })
    expect(second.ok).toBe(true)
    expect(second.events).toBe(2)
    expect(second.processedRows).toBe(upperAfter - cursorBefore)
    const cursorAfter = Number(
      (appDb.prepare("SELECT last_rowid FROM usage_cursors WHERE table_name = 'session_part'").get() as {
        last_rowid: number
      }).last_rowid
    )
    expect(cursorAfter).toBe(upperAfter)
    const overview = await usage.getUsageOverviewFromDb({}, { enabled: true, skills: [], projects: [] })
    expect(overview.totals.calls).toBe(2)
  })

  it('resets idempotently after VACUUM and keeps historical rows without duplicates', async () => {
    const source = createSourceDb(opencodePath)
    source
      .prepare('INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)')
      .run('ses-vacuum', root, 1000, 1000)
    insertTool(source, {
      sessionId: 'ses-vacuum',
      callId: 'vacuum-call',
      time: 1000,
      tool: 'skill',
      input: { id: 'vacuum-skill' }
    })
    source
      .prepare(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
         VALUES ('m1', 'ses-vacuum', 'user', 1, 1100, 1100, ?)`
      )
      .run(JSON.stringify({ skills: [{ id: 'vacuum-skill', name: 'Vacuum Skill' }] }))
    const schemaBefore = Number((source.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version)
    source.exec('VACUUM')
    const schemaAfter = Number((source.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version)
    source.close()
    expect(schemaAfter).not.toBe(schemaBefore)

    const first = await usage.syncUsageDb({ force: true, dbPath: opencodePath })
    expect(first.ok).toBe(true)
    expect(first.events).toBe(2)
    // 模拟升级前旧版指纹：第一次同步后写回旧格式，触发一次安全全量重扫。
    const appDb = await getAppDb()
    appDb.prepare("UPDATE usage_sources SET fingerprint = 'pg:1:4096|1:0:1:2:0'").run()
    const second = await usage.syncUsageDb({ force: true, dbPath: opencodePath })
    expect(second.ok).toBe(true)
    expect(second.processedRows).toBeGreaterThanOrEqual(1)
    expect(second.events).toBe(2)
    const counts = appDb.prepare('SELECT COUNT(*) AS count FROM usage_events').get() as { count: number }
    expect(Number(counts.count)).toBe(2)

    // 当前格式指纹遇到 VACUUM 引起的 schema_version 变化也要重扫且保持幂等。
    const vacuumSource = new DatabaseSync(opencodePath)
    vacuumSource.exec('VACUUM')
    vacuumSource.close()
    const third = await usage.syncUsageDb({ force: true, dbPath: opencodePath })
    expect(third.ok).toBe(true)
    expect(third.events).toBe(2)
    const after = appDb.prepare('SELECT COUNT(*) AS count FROM usage_events').get() as { count: number }
    expect(Number(after.count)).toBe(2)
  })

  it('clearing history resets source state so a non-forced sync rebuilds it', async () => {
    const source = createSourceDb(opencodePath)
    source
      .prepare('INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)')
      .run('ses-clear', root, 1000, 1000)
    insertTool(source, {
      sessionId: 'ses-clear',
      callId: 'clear-call',
      time: 1000,
      tool: 'skill',
      input: { id: 'clear-skill' }
    })
    source.close()

    const first = await usage.syncUsageDb({ force: true, dbPath: opencodePath })
    expect(first.events).toBe(1)
    await usage.clearUsageDb()
    const empty = await usage.getUsageOverviewFromDb({}, { enabled: true, skills: [], projects: [] })
    expect(empty.totals.calls).toBe(0)

    const rebuilt = await usage.syncUsageDb({ force: false, dbPath: opencodePath })
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.skipped).toBe(false)
    expect(rebuilt.events).toBe(1)
  })
})

describe('usage query aggregation equivalence', () => {
  function normalize(overview: UsageOverview, sourcePath: string): UsageOverview {
    return {
      ...overview,
      dbPath: overview.dbPath === sourcePath ? sourcePath : overview.dbPath,
      range: { days: overview.range.days, ...(overview.range.from !== undefined ? { hasFrom: true } : {}) } as never,
      scannedAt: 777,
      skills: overview.skills.map((skill) => ({
        ...skill,
        projects: [...skill.projects].sort(
          (a, b) => b.calls - a.calls || a.name.localeCompare(b.name, 'zh-CN')
        ),
        files: skill.files.map((file) => ({ ...file, lastUsedAt: file.lastUsedAt ?? 0 }))
      }))
    }
  }

  it('matches the raw aggregator across days, projects, skills, multi-source dedup and null attribution', async () => {
    const sourcePath = path.join(root, 'opencode.db')
    fs.writeFileSync(sourcePath, '')
    const appDb = await getAppDb()
    const now = Date.now()
    const day = 86_400_000
    const projectOne = path.join(root, 'project-one')
    const projectTwo = path.join(root, 'project-two')
    const outside = path.join(root, 'outside')
    fs.mkdirSync(projectOne, { recursive: true })
    fs.mkdirSync(projectTwo, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })

    const skills = [createSkill('skill-a', 'Skill A'), createSkill('skill-b', 'Skill B')]
    const projects = [
      { id: 'p1', name: 'Project One', path: projectOne },
      { id: 'p2', name: 'Project Two', path: projectTwo }
    ]

    appDb
      .prepare(
        `INSERT INTO usage_sources (id, path, path_key, last_scan_finished_at, last_scan_status)
         VALUES (1, ?, 'source-1', 999, 'done'), (2, ?, 'source-2', 888, 'done')`
      )
      .run(sourcePath, sourcePath)

    const insertSession = appDb.prepare(
      `INSERT INTO usage_sessions (source_id, session_id, parent_id, directory, directory_key, project_id)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    insertSession.run(1, 's1', null, projectOne, path.win32.normalize(projectOne).replaceAll('\\', '/').toLowerCase(), 'p1')
    insertSession.run(1, 's2', null, projectTwo, path.win32.normalize(projectTwo).replaceAll('\\', '/').toLowerCase(), null)
    insertSession.run(1, 's3', null, outside, path.win32.normalize(outside).replaceAll('\\', '/').toLowerCase(), null)
    insertSession.run(1, 's4', 's2', outside, path.win32.normalize(outside).replaceAll('\\', '/').toLowerCase(), null)

    const insertEvent = appDb.prepare(
      `INSERT INTO usage_events
         (source_id, event_key, session_id, project_id, skill_id, skill_name, source, call_id, directory_key, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    )
    const events: Array<{
      sourceId: number
      key: string
      sessionId: string
      projectId?: string
      skillId: string
      skillName?: string
      source: UsageSource
      timestamp: number
    }> = [
      { sourceId: 1, key: 'model:call-a1', sessionId: 's1', projectId: 'p1', skillId: 'skill-a', skillName: 'Skill A', source: 'model', timestamp: now - 2 * day },
      { sourceId: 2, key: 'model:call-a1', sessionId: 's1', projectId: 'p1', skillId: 'skill-a', skillName: 'Skill A', source: 'model', timestamp: now - 2 * day + 1 },
      { sourceId: 1, key: 'user:skill-a:1', sessionId: 's2', projectId: undefined, skillId: 'skill-a', skillName: 'Skill A', source: 'user', timestamp: now - 3 * day },
      { sourceId: 1, key: 'user:skill-b:2', sessionId: 's4', projectId: undefined, skillId: 'skill-b', skillName: 'Skill B', source: 'user', timestamp: now - 4 * day },
      { sourceId: 1, key: 'model:call-p2', sessionId: 's2', projectId: 'p2', skillId: 'skill-a', skillName: 'Skill A', source: 'model', timestamp: now - 6 * day },
      { sourceId: 1, key: 'message:skill-b:3', sessionId: 's3', projectId: undefined, skillId: 'skill-b', skillName: 'Skill B', source: 'message', timestamp: now - 5 * day },
      { sourceId: 2, key: 'user:unknown:4', sessionId: 's1', projectId: 'p1', skillId: 'unknown-skill', skillName: 'Unknown Skill', source: 'user', timestamp: now - 9 * day },
      { sourceId: 1, key: 'model:old:5', sessionId: 's3', projectId: undefined, skillId: 'skill-a', skillName: 'Skill A', source: 'model', timestamp: now - 20 * day }
    ]
    for (const item of events) {
      insertEvent.run(
        item.sourceId,
        item.key,
        item.sessionId,
        item.projectId ?? null,
        item.skillId,
        item.skillName ?? null,
        item.source,
        `call-${item.key}`,
        item.timestamp
      )
    }

    const insertTouch = appDb.prepare(
      `INSERT INTO usage_file_touches
         (source_id, event_key, session_id, project_id, tool, skill_id, file_path, kind, approximate, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    const touches: Array<{
      sourceId: number
      key: string
      sessionId: string
      projectId?: string
      tool: UsageFileTool
      skillId: string
      filePath: string
      kind: 'file' | 'directory'
      approximate: boolean
      timestamp: number
    }> = [
      { sourceId: 1, key: 'file:a:1', sessionId: 's1', projectId: 'p1', tool: 'read', skillId: 'skill-a', filePath: 'SKILL.md', kind: 'file', approximate: false, timestamp: now - day },
      { sourceId: 2, key: 'file:a:2', sessionId: 's1', projectId: 'p1', tool: 'edit', skillId: 'skill-a', filePath: 'SKILL.md', kind: 'file', approximate: false, timestamp: now - day + 5 },
      { sourceId: 1, key: 'file:a:3', sessionId: 's2', projectId: undefined, tool: 'shell', skillId: 'skill-a', filePath: 'SKILL.md', kind: 'file', approximate: true, timestamp: now - 2 * day },
      { sourceId: 1, key: 'file:b:1', sessionId: 's2', projectId: undefined, tool: 'read', skillId: 'skill-b', filePath: 'references/a.md', kind: 'file', approximate: false, timestamp: now - 2 * day },
      { sourceId: 1, key: 'file:b:2', sessionId: 's1', projectId: 'p1', tool: 'glob', skillId: 'skill-b', filePath: 'references/', kind: 'directory', approximate: false, timestamp: now - day },
      { sourceId: 2, key: 'file:unknown:1', sessionId: 's1', projectId: 'p1', tool: 'write', skillId: 'unknown-skill', filePath: 'notes.md', kind: 'file', approximate: false, timestamp: now - 3 * day }
    ]
    for (const item of touches) {
      insertTouch.run(
        item.sourceId,
        item.key,
        item.sessionId,
        item.projectId ?? null,
        item.tool,
        item.skillId,
        item.filePath,
        item.kind,
        item.approximate ? 1 : 0,
        item.timestamp
      )
    }

    const sessions = new Map([
      ['1\u0000s1', { id: 's1', sourceId: 1, parentId: undefined, directory: projectOne, storedProjectId: 'p1' }],
      ['1\u0000s2', { id: 's2', sourceId: 1, parentId: undefined, directory: projectTwo, storedProjectId: undefined }],
      ['1\u0000s3', { id: 's3', sourceId: 1, parentId: undefined, directory: outside, storedProjectId: undefined }],
      ['1\u0000s4', { id: 's4', sourceId: 1, parentId: 's2', directory: outside, storedProjectId: undefined }]
    ])
    const activations: RawActivation[] = [...events]
      .sort((a, b) => a.timestamp - b.timestamp || a.sourceId - b.sourceId)
      .map((item) => ({
        key: item.key,
        skillId: item.skillId,
        skillName: item.skillName,
        sourceId: item.sourceId,
        source: item.source,
        timestamp: item.timestamp,
        sessionId: item.sessionId,
        projectId: item.projectId
      }))
    const fileTouches: RawFileTouch[] = touches.map((item) => ({
      key: item.key,
      sourceId: item.sourceId,
      timestamp: item.timestamp,
      sessionId: item.sessionId,
      tool: item.tool,
      projectId: item.projectId,
      resolved: [
        {
          skillId: item.skillId,
          filePath: item.filePath,
          kind: item.kind,
          ...(item.approximate ? { approximate: true } : {})
        }
      ]
    }))
    const raw: RawUsageData = {
      dbPath: sourcePath,
      scannedAt: 777,
      sessions,
      opencodeProjects: new Map(),
      activations,
      fileTouches,
      warnings: []
    }
    const rawContext = { enabled: true, skills, projects }
    const queries: UsageQuery[] = [
      {},
      { days: 7 },
      { projectId: 'p1' },
      { projectId: 'p2' },
      { skillId: 'skill-a' },
      { skillId: 'skill-b', days: 7 },
      { projectId: 'p2', skillId: 'skill-b' },
      { days: 30 },
      { projectId: 'missing', days: 30 }
    ]
    for (const query of queries) {
      // 旧数据库查询会先在 SQL 中按时间、project_id、skill_id 过滤事件，再走 raw 聚合；
      // 这里构造同样过滤后的 raw 基线，验证新 SQL 聚合与旧口径完全一致。
      const cutoff = query.days && query.days > 0 ? now - query.days * 86_400_000 : 0
      const baselineRaw: RawUsageData = {
        ...raw,
        activations: raw.activations.filter(
          (item) =>
            item.timestamp >= cutoff &&
            (!query.projectId || item.projectId === query.projectId) &&
            (!query.skillId || item.skillId === query.skillId)
        ),
        fileTouches: raw.fileTouches.filter(
          (item) =>
            item.timestamp >= cutoff && (!query.projectId || item.projectId === query.projectId)
        )
      }
      const expected = normalize(
        (await rawUsage.getUsageOverviewFromRaw(baselineRaw, query, rawContext)) as UsageOverview,
        sourcePath
      )
      const actual = normalize(
        await usage.getUsageOverviewFromDb(query, { enabled: true, skills, projects }),
        sourcePath
      )
      expect(actual).toEqual(expected)
    }
    const older = await usage.getUsageOverviewFromDb(
      { days: 7 },
      { enabled: true, skills, projects }
    )
    expect(older.skills.find((skill) => skill.skillId === 'unknown-skill')?.calls ?? 0).toBe(0)
    const projectTwoOverview = await usage.getUsageOverviewFromDb(
      { projectId: 'p2', days: 0 },
      { enabled: true, skills, projects }
    )
    expect(projectTwoOverview.skills.find((skill) => skill.skillId === 'skill-a')?.calls).toBe(1)
  })
})

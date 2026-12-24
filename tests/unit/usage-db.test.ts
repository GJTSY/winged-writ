import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

const lockHome = fs.mkdtempSync(path.join(os.tmpdir(), 'writ-usage-db-home-'))
process.env.WRIT_HOME = lockHome
process.env.WRIT_TEST_TMP = path.join(lockHome, 'tmp')
fs.mkdirSync(process.env.WRIT_TEST_TMP, { recursive: true })
const { closeAppDb, getAppDb } = await import('../../src/core/db.js')
const { getUsageOverviewFromDb, syncUsageDb } = await import('../../src/core/usage-db.js')

function createOpencodeDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER
    );
    CREATE TABLE session_part (
      message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT,
      time_created INTEGER, time_updated INTEGER, data TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT
    );
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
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

describe('usage database', () => {
  let root: string
  let opencodePath: string
  let appDbPath: string
  let previousDb: string | undefined
  let previousXdg: string | undefined

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'writ-usage-db-'))
    opencodePath = path.join(root, 'opencode.db')
    appDbPath = path.join(root, 'writ.db')
    previousDb = process.env.WRIT_DB
    previousXdg = process.env.XDG_CONFIG_HOME
    process.env.WRIT_DB = appDbPath
    process.env.XDG_CONFIG_HOME = path.join(root, 'config')

    const skillDir = path.join(root, 'config', 'opencode', 'skills', 'demo-skill')
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: Demo Skill', 'description: Demo skill for usage tests', '---', '', '# Demo'].join('\n')
    )
    closeAppDb()
  })

  afterEach(() => {
    closeAppDb()
    if (previousDb === undefined) delete process.env.WRIT_DB
    else process.env.WRIT_DB = previousDb
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previousXdg
    fs.rmSync(root, { recursive: true, force: true })
  })

  afterAll(() => {
    closeAppDb()
    fs.rmSync(lockHome, { recursive: true, force: true })
  })

  it('imports skill calls and user mentions incrementally', async () => {
    const source = createOpencodeDb(opencodePath)
    source.prepare('INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)').run(
      'ses-1',
      root,
      1000,
      1000
    )
    insertTool(source, {
      sessionId: 'ses-1',
      callId: 'call-1',
      time: 1000,
      tool: 'skill',
      input: { id: 'demo-skill', name: 'Demo Skill' },
      metadata: { name: 'Demo Skill' }
    })
    source
      .prepare(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
         VALUES (?, ?, 'user', 1, ?, ?, ?)`
      )
      .run('msg-1', 'ses-1', 1100, 1100, JSON.stringify({ skills: [{ id: 'demo-skill', name: 'Demo Skill' }] }))
    source.close()

    const progressEvents: Array<{ phase: string; percent: number }> = []
    const first = await syncUsageDb({
      force: true,
      dbPath: opencodePath,
      onProgress: (progress) => progressEvents.push({ phase: progress.phase, percent: progress.percent })
    })
    expect(first.ok).toBe(true)
    expect(first.events).toBe(2)
    expect(progressEvents.length).toBeGreaterThan(0)
    expect(progressEvents.at(-1)?.phase).toBe('done')
    const overview = await getUsageOverviewFromDb({})
    expect(overview.totals.calls).toBe(2)
    expect(overview.totals.modelCalls).toBe(1)
    expect(overview.totals.userMentions).toBe(1)

    const afterFirst = await syncUsageDb({ dbPath: opencodePath })
    expect(afterFirst.skipped).toBe(true)

    const source2 = new DatabaseSync(opencodePath)
    insertTool(source2, {
      sessionId: 'ses-1',
      callId: 'call-2',
      time: 1200,
      tool: 'skill',
      input: { id: 'demo-skill', name: 'Demo Skill' }
    })
    source2.close()

    const second = await syncUsageDb({ force: true, dbPath: opencodePath })
    expect(second.ok).toBe(true)
    expect(second.events).toBe(3)
    const after = await getUsageOverviewFromDb({})
    expect(after.totals.calls).toBe(3)
  })

  it('counts a running tool once after it completes', async () => {
    const source = createOpencodeDb(opencodePath)
    source.prepare('INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)').run(
      'ses-1',
      root,
      1000,
      1000
    )
    insertTool(source, {
      sessionId: 'ses-1',
      callId: 'call-pending',
      time: 1000,
      tool: 'skill',
      status: 'running',
      input: { id: 'demo-skill' }
    })
    source.close()

    await syncUsageDb({ force: true, dbPath: opencodePath })
    const before = await getUsageOverviewFromDb({})
    expect(before.totals.calls).toBe(0)

    const appDb = await getAppDb()
    expect((appDb.prepare('SELECT COUNT(*) AS count FROM usage_pending_rows').get() as { count: number }).count).toBe(1)

    const update = new DatabaseSync(opencodePath)
    update.prepare("UPDATE session_part SET data = ? WHERE call_id = 'call-pending'").run(
      JSON.stringify({ name: 'skill', state: { status: 'completed', input: { id: 'demo-skill' } } })
    )
    update.close()

    await syncUsageDb({ force: true, dbPath: opencodePath })
    const after = await getUsageOverviewFromDb({})
    expect(after.totals.calls).toBe(1)
    expect((appDb.prepare('SELECT COUNT(*) AS count FROM usage_pending_rows').get() as { count: number }).count).toBe(0)
  })

  it('filters file touches to skill directories and maps them', async () => {
    const source = createOpencodeDb(opencodePath)
    source.prepare('INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)').run(
      'ses-1',
      root,
      1000,
      1000
    )
    const skillFile = path.join(root, 'config', 'opencode', 'skills', 'demo-skill', 'SKILL.md')
    insertTool(source, {
      sessionId: 'ses-1',
      callId: 'read-skill',
      time: 1000,
      tool: 'read',
      input: { path: skillFile }
    })
    insertTool(source, {
      sessionId: 'ses-1',
      callId: 'read-outside',
      time: 1100,
      tool: 'read',
      input: { path: path.join(root, 'outside.txt') }
    })
    source.close()

    await syncUsageDb({ force: true, dbPath: opencodePath })
    const appDb = await getAppDb()
    expect((appDb.prepare('SELECT COUNT(*) AS count FROM usage_file_touches').get() as { count: number }).count).toBe(1)
    const overview = await getUsageOverviewFromDb({})
    const skill = overview.skills.find((item) => item.skillId === 'demo-skill')
    expect(skill?.fileTouches).toBe(1)
    expect(skill?.files[0]?.path).toBe('SKILL.md')
  })
})

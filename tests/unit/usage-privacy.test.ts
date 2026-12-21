import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = path.join(process.env.WRIT_TEST_TMP || process.env.TEMP || process.env.TMP || '.', `writ-usage-privacy-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.WRIT_DB = path.join(root, 'appdata', 'writ.db')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')
process.env.WRIT_SKIP_MIGRATION = '1'

const { closeAppDb, getAppDb } = await import('../../src/core/db')
const { getUsageOverviewFromDb, syncUsageDb } = await import('../../src/core/usage-db')
const projects = await import('../../src/core/projects')

const opencodePath = path.join(root, 'opencode.db')

function createSourceDb(): DatabaseSync {
  fs.mkdirSync(root, { recursive: true })
  const db = new DatabaseSync(opencodePath)
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER
    );
    CREATE TABLE IF NOT EXISTS session_part (
      message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT,
      time_created INTEGER, time_updated INTEGER, data TEXT
    );
    CREATE TABLE IF NOT EXISTS session_message (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT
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
    input?: Record<string, unknown>
    status?: string | null
  }
): void {
  const state: Record<string, unknown> = { input: options.input ?? {}, metadata: {} }
  if (options.status !== null) state.status = options.status ?? 'completed'
  db.prepare(
    `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
     VALUES (?, ?, 0, 'tool', ?, ?, ?, ?)`
  ).run(
    `msg-${options.callId}`,
    options.sessionId,
    options.callId,
    options.time,
    options.time,
    JSON.stringify({ name: options.tool, state })
  )
}

beforeAll(() => {
  fs.mkdirSync(root, { recursive: true })
})

afterAll(() => {
  closeAppDb()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('usage privacy and history', () => {
  it('stores only derived skill file fields and does not persist commands/workdir', async () => {
    const skillDir = path.join(root, 'xdg', 'opencode', 'skills', 'privacy-skill')
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: Privacy Skill', 'description: Privacy test skill description long enough', '---', '', '# Privacy'].join('\n')
    )
    const secret = 'TOPSECRET-COMMAND-ARGUMENT-12345'
    const source = createSourceDb()
    source
      .prepare('INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)')
      .run('ses-privacy', root, 1000, 1000)
    insertTool(source, {
      sessionId: 'ses-privacy',
      callId: 'read-skill',
      time: 1000,
      tool: 'read',
      input: { path: path.join(skillDir, 'SKILL.md') }
    })
    insertTool(source, {
      sessionId: 'ses-privacy',
      callId: 'shell-skill',
      time: 1100,
      tool: 'shell',
      input: { workdir: root, command: `echo ${secret} && cat "${path.join(skillDir, 'SKILL.md')}"` }
    })
    insertTool(source, {
      sessionId: 'ses-privacy',
      callId: 'read-outside',
      time: 1200,
      tool: 'read',
      input: { path: path.join(root, 'outside.txt') }
    })
    insertTool(source, {
      sessionId: 'ses-privacy',
      callId: 'shell-outside',
      time: 1300,
      tool: 'shell',
      input: { workdir: root, command: `echo ${secret} > outside.txt` }
    })
    source.close()

    const result = await syncUsageDb({ force: true, dbPath: opencodePath })
    expect(result.ok).toBe(true)
    const appDb = await getAppDb()
    const columns = (appDb.prepare('PRAGMA table_info(usage_file_touches)').all() as Array<{ name: string }>).map(
      (column) => column.name
    )
    expect(columns).toContain('skill_id')
    expect(columns).toContain('file_path')
    expect(columns).toContain('kind')
    expect(columns).toContain('approximate')
    expect(columns).not.toContain('command')
    expect(columns).not.toContain('workdir')
    const rows = appDb.prepare('SELECT * FROM usage_file_touches').all() as Array<Record<string, unknown>>
    expect(rows.length).toBeGreaterThanOrEqual(2)
    expect(rows.every((row) => row.skill_id === 'privacy-skill')).toBe(true)
    expect(rows.some((row) => row.file_path === 'SKILL.md' && Number(row.approximate) === 0)).toBe(true)
    expect(rows.some((row) => row.file_path === 'SKILL.md' && Number(row.approximate) === 1)).toBe(true)
    expect(rows.some((row) => String(row.file_path).includes('outside.txt'))).toBe(false)
    const dbBytes = fs.readFileSync(process.env.WRIT_DB!)
    expect(dbBytes.includes(Buffer.from(secret))).toBe(false)
    expect(await getUsageOverviewFromDb({})).toBeTruthy()
  })

  it('fails closed when no file skill roots exist', async () => {
    // 删除所有技能目录后重新扫描：无技能根时不能把任意文件/命令写入索引。
    closeAppDb()
    fs.rmSync(path.join(root, 'xdg'), { recursive: true, force: true })
    fs.rmSync(path.join(root, 'appdata', 'writ.db'), { force: true })
    fs.rmSync(path.join(root, 'appdata', 'writ.db-wal'), { force: true })
    fs.rmSync(path.join(root, 'appdata', 'writ.db-shm'), { force: true })
    const result = await syncUsageDb({ force: true, dbPath: opencodePath })
    expect(result.ok).toBe(true)
    const appDb = await getAppDb()
    const count = (appDb.prepare('SELECT COUNT(*) AS count FROM usage_file_touches').get() as { count: number }).count
    expect(count).toBe(0)
  })

  it('treats a missing tool status as pending instead of completed', async () => {
    const skillDir = path.join(root, 'xdg', 'opencode', 'skills', 'privacy-skill')
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: Privacy Skill', 'description: Privacy test skill description long enough', '---', '', '# Privacy'].join('\n')
    )
    const source = createSourceDb()
    source.prepare('DELETE FROM session_part').run()
    source.prepare('DELETE FROM session_v2').run()
    source
      .prepare('INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)')
      .run('ses-privacy', root, 2000, 2000)
    insertTool(source, {
      sessionId: 'ses-privacy',
      callId: 'missing-status',
      time: 2000,
      tool: 'read',
      status: null,
      input: { path: path.join(skillDir, 'SKILL.md') }
    })
    source.close()
    const beforeSync = await getAppDb()
    beforeSync.exec(
      'DELETE FROM usage_file_touches; DELETE FROM usage_events; DELETE FROM usage_cursors; DELETE FROM usage_pending_rows;'
    )
    const result = await syncUsageDb({ force: true, dbPath: opencodePath })
    expect(result.ok).toBe(true)
    const appDb = await getAppDb()
    const touchCount = (appDb.prepare('SELECT COUNT(*) AS count FROM usage_file_touches').get() as { count: number }).count
    expect(touchCount).toBe(0)
    const pending = (appDb.prepare('SELECT COUNT(*) AS count FROM usage_pending_rows').get() as { count: number }).count
    expect(pending).toBe(1)
  })

  it('resolves project attribution through OpenCode session project_id worktree fallback', async () => {
    const skillDir = path.join(root, 'xdg', 'opencode', 'skills', 'privacy-skill')
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: Privacy Skill', 'description: Privacy test skill description long enough', '---', '', '# Privacy'].join('\n')
    )
    const workspaceDir = path.join(root, 'workspace')
    fs.mkdirSync(workspaceDir, { recursive: true })
    const project = await projects.createProject({
      parentDir: workspaceDir,
      name: 'worktree-project',
      projectType: 'real'
    })
    const source = createSourceDb()
    source.exec('DELETE FROM session_part; DELETE FROM session_v2; DELETE FROM session_message; DELETE FROM project;')
    source.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run('oc-prj', project.path)
    source
      .prepare('INSERT INTO session_v2 (id, project_id, directory, time_created, time_updated) VALUES (?, ?, ?, ?, ?)')
      .run('ses-worktree', 'oc-prj', path.join(root, 'unrelated-dir'), 3000, 3000)
    insertTool(source, {
      sessionId: 'ses-worktree',
      callId: 'worktree-call',
      time: 3000,
      tool: 'skill',
      input: { id: 'worktree-skill', name: 'Worktree Skill' }
    })
    source.close()
    const appDb = await getAppDb()
    appDb.exec('DELETE FROM usage_file_touches; DELETE FROM usage_events; DELETE FROM usage_cursors; DELETE FROM usage_pending_rows;')
    const result = await syncUsageDb({ force: true, dbPath: opencodePath })
    expect(result.ok).toBe(true)
    const event = appDb
      .prepare('SELECT project_id FROM usage_events WHERE skill_id = ?')
      .get('worktree-skill') as { project_id?: string } | undefined
    expect(event?.project_id).toBe(project.id)
  })
})

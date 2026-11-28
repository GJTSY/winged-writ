import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearUsageCache,
  findOpencodeDb,
  getSkillUsage,
  getUsageOverview
} from '../../src/core/opencode-usage'
import type { SkillSummary } from '../../src/shared/types'

const DAY = 86_400_000
const tempDirs: string[] = []

async function fixture(): Promise<{
  root: string
  projectRoot: string
  skillDir: string
  dbPath: string
  skill: SkillSummary
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'skilldeck-usage-'))
  tempDirs.push(root)
  const projectRoot = path.join(root, 'project')
  const otherRoot = path.join(root, 'other')
  const skillDir = path.join(projectRoot, '.opencode', 'skills', 'demo')
  await fs.mkdir(path.join(skillDir, 'references'), { recursive: true })
  await fs.mkdir(path.join(skillDir, 'scripts'), { recursive: true })
  await fs.mkdir(otherRoot, { recursive: true })
  await fs.writeFile(path.join(skillDir, 'SKILL.md'), '# Demo\n', 'utf8')
  await fs.writeFile(path.join(skillDir, 'references', 'a.md'), '# A\n', 'utf8')
  await fs.writeFile(path.join(skillDir, 'scripts', 'run.py'), 'print(1)\n', 'utf8')

  const dbPath = path.join(root, 'opencode.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      directory TEXT,
      project_id TEXT
    );
    CREATE TABLE session_part (
      id TEXT,
      session_id TEXT,
      type TEXT,
      seq INTEGER,
      call_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT
    );
    CREATE TABLE session_message (
      id TEXT,
      session_id TEXT,
      type TEXT,
      seq INTEGER,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT
    );
    CREATE TABLE part (
      id TEXT,
      message_id TEXT,
      session_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT
    );
  `)

  const now = Date.now()
  const insertProject = db.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)')
  insertProject.run('opencode-project', projectRoot)
  const insertSession = db.prepare(
    'INSERT INTO session (id, parent_id, directory, project_id) VALUES (?, ?, ?, ?)'
  )
  insertSession.run('s1', null, projectRoot, 'opencode-project')
  insertSession.run('s2', 's1', projectRoot, 'opencode-project')
  insertSession.run('s3', null, otherRoot, 'other-project')

  const insertPart = db.prepare(
    'INSERT INTO session_part (id, session_id, type, seq, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
  const skillPart = (sessionId: string, callId: string, id = 'demo') =>
    JSON.stringify({
      type: 'tool',
      name: 'skill',
      state: {
        status: 'completed',
        input: { id },
        metadata: { name: 'Demo', directory: skillDir }
      }
    })
  insertPart.run('p1', 's1', 'tool', 1, 'call-skill-1', now - 1000, now, skillPart('s1', 'call-skill-1'))
  // A forked session copies the same call ID; it must be counted once.
  insertPart.run('p2', 's2', 'tool', 1, 'call-skill-1', now - 1000, now, skillPart('s2', 'call-skill-1'))
  insertPart.run(
    'p3',
    's1',
    'tool',
    2,
    'call-read-1',
    now - 900,
    now,
    JSON.stringify({
      type: 'tool',
      name: 'read',
      state: { status: 'completed', input: { path: path.join(skillDir, 'references', 'a.md') } }
    })
  )
  insertPart.run(
    'p4',
    's1',
    'tool',
    3,
    'call-shell-1',
    now - 800,
    now,
    JSON.stringify({
      type: 'tool',
      name: 'shell',
      state: {
        status: 'completed',
        input: { command: 'python scripts/run.py', workdir: skillDir }
      }
    })
  )
  insertPart.run(
    'p5',
    's3',
    'tool',
    1,
    'call-other-1',
    now - 700,
    now,
    JSON.stringify({
      type: 'tool',
      name: 'skill',
      state: {
        status: 'completed',
        input: { id: 'demo' },
        metadata: { name: 'Demo', directory: skillDir }
      }
    })
  )

  const insertMessage = db.prepare(
    'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
  insertMessage.run(
    'm1',
    's1',
    'user',
    1,
    now - 600,
    now,
    JSON.stringify({
      time: { created: now - 600 },
      text: 'please use @demo SECRET_MARKER',
      skills: [{ id: 'demo', name: 'Demo', text: 'SECRET_MARKER' }]
    })
  )
  insertMessage.run(
    'm2',
    's3',
    'user',
    1,
    now - 10 * DAY,
    now - 10 * DAY,
    JSON.stringify({
      time: { created: now - 10 * DAY },
      text: 'old skill',
      skills: [{ id: 'old-skill', name: 'Old Skill', text: 'old' }]
    })
  )

  const insertLegacy = db.prepare(
    'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)'
  )
  insertLegacy.run(
    'legacy1',
    'legacy-message',
    's1',
    now - 500,
    now,
    JSON.stringify({
      type: 'tool',
      tool: 'skill',
      callID: 'legacy-call-1',
      state: { status: 'completed', input: { name: 'demo' } }
    })
  )

  db.close()

  const skill: SkillSummary = {
    key: 'project::demo::test',
    id: 'demo',
    name: 'Demo',
    description: 'Demo skill',
    scope: 'project',
    sourceId: 'project',
    sourceLabel: '项目技能',
    sourcePath: projectRoot,
    skillFilePath: path.join(skillDir, 'SKILL.md'),
    editable: true,
    flat: false,
    autoinvoke: true,
    registered: true,
    shadowed: false,
    fileCount: 3,
    size: 10,
    mtime: now,
    warnings: []
  }

  return { root, projectRoot, skillDir, dbPath, skill }
}

afterEach(async () => {
  clearUsageCache()
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('OpenCode usage reader', () => {
  it('finds an explicit database and aggregates skill and file usage', async () => {
    const { dbPath, projectRoot, skill } = await fixture()
    const found = await findOpencodeDb(dbPath)
    expect(found.path).toBe(dbPath)

    const overview = await getUsageOverview(
      { dbPath, force: true },
      {
        skills: [skill],
        projects: [{ id: 'proj1', name: 'Demo Project', path: projectRoot }],
        enabled: true
      }
    )

    expect(overview.available).toBe(true)
    expect(overview.totals.calls).toBe(5)
    expect(overview.totals.modelCalls).toBe(3)
    expect(overview.totals.userMentions).toBe(2)
    expect(overview.totals.fileTouches).toBe(2)

    const demo = overview.skills.find((item) => item.skillId === 'demo')
    expect(demo?.calls).toBe(4)
    expect(demo?.matched).toBe(true)
    expect(demo?.fileTouches).toBe(2)
    expect(demo?.files.map((file) => file.path).sort()).toEqual(['references/a.md', 'scripts/run.py'])
    expect(demo?.files.find((file) => file.path === 'scripts/run.py')?.approximate).toBe(true)
    expect(demo?.projects.find((item) => item.projectId === 'proj1')?.calls).toBe(3)
  })

  it('deduplicates forked calls and filters by project and time', async () => {
    const { dbPath, projectRoot, skill } = await fixture()
    const context = {
      skills: [skill],
      projects: [{ id: 'proj1', name: 'Demo Project', path: projectRoot }],
      enabled: true
    }

    const projectOnly = await getUsageOverview({ dbPath, projectId: 'proj1', force: true }, context)
    expect(projectOnly.totals.calls).toBe(3)
    expect(projectOnly.totals.fileTouches).toBe(2)

    const recent = await getUsageOverview({ dbPath, days: 7, force: true }, context)
    expect(recent.skills.some((item) => item.skillId === 'old-skill')).toBe(false)

    const all = await getUsageOverview({ dbPath, force: true }, context)
    expect(all.skills.find((item) => item.skillId === 'old-skill')?.calls).toBe(1)
  })

  it('returns a single skill with its file breakdown and never leaks prompt text', async () => {
    const { dbPath, projectRoot, skill } = await fixture()
    const result = await getSkillUsage(
      'demo',
      { dbPath, force: true },
      {
        skills: [skill],
        projects: [{ id: 'proj1', name: 'Demo Project', path: projectRoot }],
        enabled: true
      }
    )

    expect(result.available).toBe(true)
    expect(result.skill?.calls).toBe(4)
    expect(result.skill?.files.length).toBe(2)
    expect(JSON.stringify(result)).not.toContain('SECRET_MARKER')
  })

  it('returns a disabled state without touching the database', async () => {
    const overview = await getUsageOverview({}, { enabled: false })
    expect(overview.available).toBe(false)
    expect(overview.reason).toBe('disabled')
    expect(overview.skills).toEqual([])
  })
})

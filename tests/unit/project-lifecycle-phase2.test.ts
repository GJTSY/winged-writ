import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Project } from '../../src/shared/types'
import type { ProjectOperationJournal } from '../../src/core/project-journal'

const root = path.join(os.tmpdir(), `writ-project-phase2-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.WRIT_SKIP_MIGRATION = '1'
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')
process.env.APPDATA = path.join(root, 'appdata-roaming')

const projects = await import('../../src/core/projects')
const lifecycle = await import('../../src/core/project-lifecycle')
const db = await import('../../src/core/db')
const history = await import('../../src/core/project-path-history')
const journal = await import('../../src/core/project-journal')
const activation = await import('../../src/core/activation')
const usage = await import('../../src/core/usage-db')
const { copyAndVerifyTree, digestTree, statTree } = await import('../../src/core/project-fs')
const { pathKey } = await import('../../src/core/path-identity')
const { withProjectLock } = await import('../../src/core/project-lock')

const workspace = path.join(root, 'workspace')
const destination = path.join(root, 'destination')

async function readManifest(projectPath: string): Promise<Record<string, any>> {
  return JSON.parse(await fs.readFile(path.join(projectPath, '.writ', 'project.json'), 'utf8'))
}

async function createSample(name: string): Promise<Project> {
  const project = await projects.createProject({ parentDir: workspace, name })
  await fs.writeFile(path.join(project.path, 'src.txt'), 'hello\n', 'utf8')
  await fs.mkdir(path.join(project.path, 'sub'), { recursive: true })
  await fs.writeFile(path.join(project.path, 'sub', 'data.json'), '{"a":1}\n', 'utf8')
  return project
}

beforeAll(async () => {
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(destination, { recursive: true })
})

afterAll(async () => {
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('phase 2 project lifecycle', () => {
  it('moves and renames a project on the same volume while keeping identity and paths consistent', async () => {
    const project = await createSample('movable')
    const oldPath = project.path
    const targetParent = destination
    const preview = await lifecycle.previewProjectMove({
      projectId: project.id,
      targetParent,
      folderName: 'moved-name'
    })
    expect(preview.ok).toBe(true)
    expect(preview.mode).toBe('move')
    expect(preview.volumeMode).toBe('same')

    const result = await lifecycle.moveProject(
      { projectId: project.id, targetParent, folderName: 'moved-name' },
      { sync: false }
    )
    expect(result.project.id).toBe(project.id)
    expect(result.project.path).toBe(path.join(destination, 'moved-name'))
    expect(await fs.stat(oldPath).catch(() => null)).toBeNull()
    expect(await readManifest(result.newPath)).toMatchObject({ id: project.id, path: result.newPath })
    const registration = await projects.findProjectRegistration(project.id)
    expect(registration?.path).toBe(result.newPath)
    const summary = await projects.getProjectSummary(project.id)
    expect(summary?.pathState).toBe('ok')
    expect(summary?.exists).toBe(true)

    const database = await db.getAppDb()
    const row = database.prepare('SELECT path, path_key, missing FROM projects WHERE id = ?').get(project.id) as {
      path: string
      path_key: string
      missing: number
    }
    expect(row.path).toBe(result.newPath)
    expect(row.missing).toBe(0)
    const ranges = history.listProjectPathRanges(database).filter((item) => item.projectId === project.id)
    const closed = ranges.find((item) => item.path === oldPath)
    const open = ranges.find((item) => item.path === result.newPath && item.validTo === null)
    expect(closed?.validTo).not.toBeNull()
    expect(open).toBeTruthy()
    expect(await journal.listOperationJournals()).toEqual([])
  })

  it('supports case-only folder rename on the same volume', async () => {
    const project = await createSample('case-rename')
    const parent = path.dirname(project.path)
    const targetName = process.platform === 'win32' ? 'CASE-RENAME' : 'Case-Rename'
    const preview = await lifecycle.previewProjectMove({
      projectId: project.id,
      targetParent: parent,
      folderName: targetName
    })
    expect(preview.mode).toBe('case-rename')
    expect(preview.ok).toBe(true)
    const result = await lifecycle.moveProject(
      { projectId: project.id, targetParent: parent, folderName: targetName },
      { sync: false }
    )
    expect(result.project.path).toBe(path.join(parent, targetName))
    expect(result.project.id).toBe(project.id)
    const summary = await projects.getProjectSummary(project.id)
    expect(summary?.pathState).toBe('ok')
  })

  it('recovers a case-only rename after crashing between the two renames without deleting staging', async () => {
    for (const phase of ['case-renaming', 'source-moved'] as const) {
      const project = await createSample(`case-crash-${phase}`)
      const oldPath = project.path
      const parent = path.dirname(oldPath)
      const targetName = process.platform === 'win32' ? `CASE-CRASH-${phase.toUpperCase()}` : `case-crash-${phase}`
      const newPath = path.join(parent, targetName)
      const opId = journal.newOperationId()
      const stagingPath = path.join(parent, `.writ-case-rename-${opId}`)
      await fs.rename(oldPath, stagingPath)
      const now = new Date().toISOString()
      await journal.writeOperationJournal({
        schemaVersion: 1,
        opId,
        type: 'move',
        projectId: project.id,
        projectName: project.name,
        oldPath,
        newPath,
        volumeMode: 'same',
        phase,
        createdAt: now,
        updatedAt: now,
        data: { targetParent: parent, folderName: targetName, stagingPath, sync: false }
      })

      const results = await lifecycle.recoverPendingProjectOperations({ projectId: project.id })
      expect(results.every((item) => item.ok)).toBe(true)
      expect((await fs.stat(newPath)).isDirectory()).toBe(true)
      expect((await fs.stat(stagingPath).catch(() => null))).toBeNull()
      expect((await readManifest(newPath)).path).toBe(newPath)
      expect((await projects.findProjectRegistration(project.id))?.path).toBe(newPath)
      expect(await journal.listOperationJournals()).toEqual([])
    }
  })

  it('recovers a case-only rename that crashed after the second rename before clearing stagingPath', async () => {
    const project = await createSample('case-crash-second')
    const oldPath = project.path
    const parent = path.dirname(oldPath)
    const targetName = process.platform === 'win32' ? 'CASE-CRASH-SECOND' : 'case-crash-second'
    const newPath = path.join(parent, targetName)
    const opId = journal.newOperationId()
    const stagingPath = path.join(parent, `.writ-case-rename-${opId}`)
    await fs.rename(oldPath, stagingPath)
    await fs.rename(stagingPath, newPath)
    const now = new Date().toISOString()
    await journal.writeOperationJournal({
      schemaVersion: 1,
      opId,
      type: 'move',
      projectId: project.id,
      projectName: project.name,
      oldPath,
      newPath,
      volumeMode: 'same',
      phase: 'source-moved',
      createdAt: now,
      updatedAt: now,
      data: { targetParent: parent, folderName: targetName, stagingPath, sync: false }
    })

    const results = await lifecycle.recoverPendingProjectOperations({ projectId: project.id })
    expect(results.every((item) => item.ok)).toBe(true)
    expect((await readManifest(newPath)).path).toBe(newPath)
    expect((await projects.findProjectRegistration(project.id))?.path).toBe(newPath)
    expect(await journal.listOperationJournals()).toEqual([])
  })

  it('blocks project writes while a damaged operation log exists', async () => {
    const project = await createSample('damaged-log-block')
    const incompleteOpId = journal.newOperationId()
    await fs.mkdir(journal.PROJECT_OPS_DIR, { recursive: true })
    await fs.writeFile(
      journal.operationJournalPath(incompleteOpId),
      `${JSON.stringify({ opId: incompleteOpId, projectId: project.id }, null, 2)}\n`,
      'utf8'
    )
    await expect(
      projects.updateProject(project.id, { name: 'should-block' })
    ).rejects.toMatchObject({ code: 'PROJECT_RECOVERY_REQUIRED', status: 409 })
    await expect(
      projects.removeProject(project.id, false)
    ).rejects.toMatchObject({ code: 'PROJECT_RECOVERY_REQUIRED', status: 409 })
    expect((await readManifest(project.path)).name).not.toBe('should-block')
    await fs.rm(journal.operationJournalPath(incompleteOpId), { force: true })

    // 截断到无法解析 projectId 的坏日志也必须保守阻塞项目写。
    const unattributedId = journal.newOperationId()
    await fs.writeFile(
      journal.operationJournalPath(unattributedId),
      '{"schemaVersion":1,"opId":"broken"',
      'utf8'
    )
    await expect(
      projects.updateProject(project.id, { name: 'blocked-by-unattributed' })
    ).rejects.toMatchObject({ code: 'PROJECT_RECOVERY_REQUIRED', status: 409 })
    expect((await readManifest(project.path)).name).not.toBe('blocked-by-unattributed')
    await expect(projects.writeProjectSidecar(project.path, { state: 'error', message: 'x' })).rejects.toMatchObject({
      code: 'PROJECT_RECOVERY_REQUIRED',
      status: 409
    })
    await fs.rm(journal.operationJournalPath(unattributedId), { force: true })
  })

  it('blocks moving a parent of nested projects but allows moving a child out first', async () => {
    const parent = await createSample('nested-parent')
    const child = await createSample('nested-child')
    // Move child physically under parent to create a nested registration.
    await fs.rm(path.join(parent.path, 'nested-child'), { recursive: true, force: true }).catch(() => undefined)
    await fs.rename(child.path, path.join(parent.path, 'nested-child'))
    const registry = await projects.readRegistry()
    const childEntry = registry.projects.find((item) => item.id === child.id)!
    childEntry.path = path.join(parent.path, 'nested-child')
    await projects.saveRegistry(registry)
    const childManifest = await readManifest(childEntry.path)
    await fs.writeFile(
      path.join(childEntry.path, '.writ', 'project.json'),
      JSON.stringify({ ...childManifest, path: childEntry.path }, null, 2),
      'utf8'
    )

    const blocked = await lifecycle.previewProjectMove({
      projectId: parent.id,
      targetParent: destination,
      folderName: 'nested-parent-moved'
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.issues.some((item) => item.code === 'PROJECT_NESTED_CHILDREN')).toBe(true)
    expect(blocked.blockingProjects.some((item) => item.relation === 'source-contains-other')).toBe(true)

    // Moving child out of parent to a location outside any registered project is allowed.
    const childMove = await lifecycle.moveProject(
      { projectId: child.id, targetParent: destination, folderName: 'nested-child-out' },
      { sync: false }
    )
    expect(childMove.project.path).toBe(path.join(destination, 'nested-child-out'))
    // Now parent can be moved.
    const parentMove = await lifecycle.moveProject(
      { projectId: parent.id, targetParent: destination, folderName: 'nested-parent-moved' },
      { sync: false }
    )
    expect(parentMove.project.path).toBe(path.join(destination, 'nested-parent-moved'))
  })

  it('relocates a project whose directory was moved externally', async () => {
    const project = await createSample('relocate-me')
    const oldPath = project.path
    const newPath = path.join(destination, 'relocated-here')
    await fs.rename(oldPath, newPath)
    const manifest = await readManifest(newPath)
    await fs.writeFile(
      path.join(newPath, '.writ', 'project.json'),
      JSON.stringify({ ...manifest, path: newPath }, null, 2),
      'utf8'
    )

    const missingSummary = await projects.getProjectSummary(project.id)
    expect(missingSummary?.exists).toBe(false)
    expect(missingSummary?.pathState).toBe('missing')

    const preview = await lifecycle.previewProjectRelocate({ projectId: project.id, path: newPath })
    expect(preview.ok).toBe(true)
    const result = await lifecycle.relocateProject({ projectId: project.id, path: newPath }, { sync: false })
    expect(result.project.path).toBe(newPath)
    expect(result.project.id).toBe(project.id)
    expect((await projects.getProjectSummary(project.id))?.pathState).toBe('ok')

    // Refuse relocation when the old path still exists.
    const existing = await createSample('relocate-old-exists')
    const previewExisting = await lifecycle.previewProjectRelocate({
      projectId: existing.id,
      path: destination
    })
    expect(previewExisting.ok).toBe(false)
    expect(previewExisting.issues.some((item) => item.code === 'PROJECT_RELOCATE_OLD_EXISTS')).toBe(true)
  })

  it('attributes usage history by path ranges and time, including path reuse by a new project', async () => {
    const first = await createSample('usage-old')
    const oldPath = first.path
    const moveStartedAt = Date.now()
    const moved = await lifecycle.moveProject(
      { projectId: first.id, targetParent: destination, folderName: 'usage-new' },
      { sync: false }
    )
    const database = await db.getAppDb()
    database
      .prepare(`INSERT INTO usage_sources (path, path_key, last_scan_status) VALUES (?, ?, 'done')`)
      .run(path.join(root, 'opencode.db'), 'opencode-test')
    const sourceId = Number((database.prepare('SELECT id FROM usage_sources LIMIT 1').get() as { id: number }).id)
    database
      .prepare(
        `INSERT INTO usage_sessions (source_id, session_id, directory, directory_key, project_id) VALUES (?, ?, ?, ?, NULL)`
      )
      .run(sourceId, 'ses-old', oldPath, pathKey(oldPath))
    database
      .prepare(
        `INSERT INTO usage_sessions (source_id, session_id, directory, directory_key, project_id) VALUES (?, ?, ?, ?, NULL)`
      )
      .run(sourceId, 'ses-new', moved.newPath, pathKey(moved.newPath))
    const insertEvent = database.prepare(
      `INSERT INTO usage_events (source_id, event_key, session_id, project_id, skill_id, source, directory_key, timestamp)
       VALUES (?, ?, ?, NULL, 'demo', 'model', ?, ?)`
    )
    insertEvent.run(sourceId, 'old-before', 'ses-old', pathKey(oldPath), moveStartedAt - 5000)
    insertEvent.run(sourceId, 'new-after', 'ses-new', pathKey(moved.newPath), Date.now() + 100)
    history.reconcileUsageAttribution(database)
    const oldEvent = database
      .prepare('SELECT project_id FROM usage_events WHERE event_key = ?')
      .get('old-before') as { project_id: string | null }
    const newEvent = database
      .prepare('SELECT project_id FROM usage_events WHERE event_key = ?')
      .get('new-after') as { project_id: string | null }
    expect(oldEvent.project_id).toBe(first.id)
    expect(newEvent.project_id).toBe(first.id)

    // A new project reuses the old path: later events belong to the new owner.
    const second = await projects.createProject({ parentDir: workspace, name: 'usage-old' })
    const now = Date.now()
    database
      .prepare(
        `INSERT INTO usage_sessions (source_id, session_id, directory, directory_key, project_id) VALUES (?, ?, ?, ?, NULL)`
      )
      .run(sourceId, 'ses-reuse', oldPath, pathKey(oldPath))
    database
      .prepare(
        `INSERT INTO usage_events (source_id, event_key, session_id, project_id, skill_id, source, directory_key, timestamp)
         VALUES (?, ?, ?, NULL, 'demo', 'model', ?, ?)`
      )
      .run(sourceId, 'reuse-after', 'ses-reuse', pathKey(oldPath), now + 60_000)
    history.reconcileUsageAttribution(database)
    const reuseEvent = database
      .prepare('SELECT project_id FROM usage_events WHERE event_key = ?')
      .get('reuse-after') as { project_id: string | null }
    expect(reuseEvent.project_id).toBe(second.id)
    expect(reuseEvent.project_id).not.toBe(first.id)
  })

  it('keeps stored project attribution across sources that reuse the same session id', async () => {
    const first = await createSample('usage-source-a')
    const second = await createSample('usage-source-b')
    const database = await db.getAppDb()
    const sourceA = Number(
      (
        database
          .prepare(`INSERT INTO usage_sources (path, path_key, last_scan_status) VALUES (?, ?, 'done')`)
          .run(path.join(root, 'opencode-a.db'), 'source-a').lastInsertRowid as number
      ).toString()
    )
    const sourceB = Number(
      (
        database
          .prepare(`INSERT INTO usage_sources (path, path_key, last_scan_status) VALUES (?, ?, 'done')`)
          .run(path.join(root, 'opencode-b.db'), 'source-b').lastInsertRowid as number
      ).toString()
    )
    database
      .prepare(
        `INSERT INTO usage_sessions (source_id, session_id, directory, directory_key, project_id) VALUES (?, 'shared-session', ?, ?, ?)`
      )
      .run(sourceA, first.path, pathKey(first.path), first.id)
    database
      .prepare(
        `INSERT INTO usage_sessions (source_id, session_id, directory, directory_key, project_id) VALUES (?, 'shared-session', ?, ?, ?)`
      )
      .run(sourceB, second.path, pathKey(second.path), second.id)
    const insertEvent = database.prepare(
      `INSERT INTO usage_events (source_id, event_key, session_id, project_id, skill_id, source, timestamp)
       VALUES (?, ?, 'shared-session', ?, 'demo', 'model', ?)`
    )
    insertEvent.run(sourceA, 'event-a', first.id, Date.now() + 10)
    insertEvent.run(sourceB, 'event-b', second.id, Date.now() + 20)
    const overviewA = await usage.getUsageOverviewFromDb(
      { projectId: first.id, days: 0 },
      { enabled: true, skills: [], projects: [] }
    )
    const overviewB = await usage.getUsageOverviewFromDb(
      { projectId: second.id, days: 0 },
      { enabled: true, skills: [], projects: [] }
    )
    expect(overviewA.totals.calls).toBe(1)
    expect(overviewB.totals.calls).toBe(1)

    // 两个来源使用相同 event_key 时都必须计入（唯一约束是 source_id + event_key）。
    const insertSame = database.prepare(
      `INSERT INTO usage_events (source_id, event_key, session_id, project_id, skill_id, source, timestamp)
       VALUES (?, ?, 'shared-session', ?, 'same-key-skill', 'model', ?)`
    )
    insertSame.run(sourceA, 'shared-event-key', first.id, Date.now() + 30)
    insertSame.run(sourceB, 'shared-event-key', second.id, Date.now() + 40)
    const sameKeyOverview = await usage.getUsageOverviewFromDb(
      { skillId: 'same-key-skill', days: 0 },
      { enabled: true, skills: [], projects: [] }
    )
    expect(sameKeyOverview.totals.calls).toBe(2)
  })

  it('cleans managed OpenCode config entries, trashes metadata, keeps source and user config', async () => {
    const project = await createSample('clean-me')
    await fs.writeFile(path.join(project.path, 'keep.txt'), 'source stays', 'utf8')
    const target = path.join(project.path, '.opencode', 'opencode.jsonc')
    await fs.mkdir(path.dirname(target), { recursive: true })
    const configText = `{
  // user comment should survive
  "$schema": "https://opencode.ai/config.json",
  "policies": [
    { "action": "skill.use", "resource": "user-keep", "effect": "deny" },
    { "action": "skill.use", "resource": "managed-skill", "effect": "deny" }
  ],
  "instructions": ["notes/CUSTOM.md", ".writ/PROJECT.md"],
  "theme": "dark"
}
`
    await fs.writeFile(target, configText, 'utf8')
    const sidecar = {
      target,
      targetRelative: '.opencode/opencode.jsonc',
      managedPolicies: [{ action: 'skill.use', resource: 'managed-skill', effect: 'deny' }],
      managedInstructions: ['.writ/PROJECT.md'],
      lastSyncedAt: new Date().toISOString(),
      state: 'synced',
      message: 'synced'
    }
    await fs.writeFile(
      path.join(project.path, '.writ', 'config-sync.json'),
      JSON.stringify(sidecar, null, 2),
      'utf8'
    )
    const database = await db.getAppDb()
    database
      .prepare(
        `INSERT INTO skill_cache
           (skill_file_key, skill_key, id, name, description, scope, source_id, source_path, skill_file, mtime, size, files_mtime, file_count, summary_json, warnings_json, project_path, scanned_at)
         VALUES (?, 'k', 's', 'S', '', 'project', 'project-opencode', ?, ?, 1, 1, 1, 1, '{}', '[]', ?, 1)`
      )
      .run(
        path.join(project.path, '.opencode', 'skills', 's', 'SKILL.md'),
        path.join(project.path, '.opencode', 'skills'),
        path.join(project.path, '.opencode', 'skills', 's', 'SKILL.md'),
        project.path
      )

    const preview = await lifecycle.previewProjectCleanup(project.id)
    expect(preview.ok).toBe(true)
    expect(preview.managedPolicyCount).toBe(1)
    expect(preview.managedInstructionCount).toBe(1)

    const result = await lifecycle.cleanProjectTraces(project.id)
    expect(result.removed).toBe(true)
    expect(result.trashPaths?.length).toBe(1)
    expect(await fs.stat(path.join(project.path, 'keep.txt'))).toBeTruthy()
    await expect(fs.stat(path.join(project.path, '.writ'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await fs.stat(result.trashPaths![0])).toBeTruthy()

    const cleared = await fs.readFile(target, 'utf8')
    expect(cleared).toContain('user comment should survive')
    expect(cleared).toContain('user-keep')
    expect(cleared).toContain('notes/CUSTOM.md')
    expect(cleared).toContain('"theme": "dark"')
    expect(cleared).not.toContain('managed-skill')
    expect(cleared).not.toContain('.writ/PROJECT.md')

    expect((await projects.listProjects()).some((item) => item.id === project.id)).toBe(false)
    const row = database
      .prepare('SELECT missing, path_key FROM projects WHERE id = ?')
      .get(project.id) as { missing: number; path_key: string }
    expect(row.missing).toBe(1)
    expect(row.path_key.startsWith('~missing/')).toBe(true)
  })

  it('refuses cleanup when the sidecar target escapes the project root', async () => {
    const project = await createSample('escape-clean')
    const outside = path.join(root, 'outside-config.json')
    await fs.writeFile(outside, '{"policies":[]}', 'utf8')
    await fs.writeFile(
      path.join(project.path, '.writ', 'config-sync.json'),
      JSON.stringify({
        target: outside,
        targetRelative: '../../../outside-config.json',
        managedPolicies: [],
        managedInstructions: []
      }),
      'utf8'
    )
    const preview = await lifecycle.previewProjectCleanup(project.id)
    expect(preview.ok).toBe(false)
    expect(preview.issues.some((item) => item.code === 'PROJECT_CONFIG_TARGET_OUTSIDE')).toBe(true)
    await expect(lifecycle.cleanProjectTraces(project.id)).rejects.toMatchObject({
      code: 'PROJECT_CONFIG_TARGET_OUTSIDE'
    })
    expect(await fs.stat(path.join(project.path, '.writ', 'project.json'))).toBeTruthy()
    expect(await fs.readFile(outside, 'utf8')).toBe('{"policies":[]}')
  })

  it('copies and verifies a directory tree, detecting source mismatches', async () => {
    const project = await createSample('copy-source')
    const dest = path.join(destination, 'copy-dest')
    const copied = await copyAndVerifyTree(project.path, dest)
    expect(copied.files).toBeGreaterThanOrEqual(2)
    expect((await digestTree(project.path)).digest).toBe(copied.digest)
    expect((await statTree(dest)).length).toBe((await statTree(project.path)).length)

    const dest2 = path.join(destination, 'copy-dest-2')
    await fs.mkdir(dest2)
    await expect(copyAndVerifyTree(project.path, dest2)).rejects.toMatchObject({ code: 'EEXIST' })
  })

  it('recovers a cross-volume move after switch and quarantines the old source as a retained leftover', async () => {
    const project = await createSample('cross-source')
    const oldPath = project.path
    const newPath = path.join(destination, 'cross-target')
    await copyAndVerifyTree(oldPath, newPath)
    const opId = journal.newOperationId()
    const record: ProjectOperationJournal = {
      schemaVersion: 1,
      opId,
      type: 'move',
      projectId: project.id,
      projectName: project.name,
      oldPath,
      newPath,
      volumeMode: 'cross',
      phase: 'switched',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      data: { sync: false, sourceSizeBytes: 100 }
    }
    await journal.writeOperationJournal(record)
    const results = await lifecycle.recoverPendingProjectOperations({ projectId: project.id })
    expect(results[0]?.ok).toBe(true)

    expect(await fs.stat(oldPath).catch(() => null)).toBeNull()
    expect(await readManifest(newPath)).toMatchObject({ id: project.id, path: newPath })
    expect((await projects.findProjectRegistration(project.id))?.path).toBe(newPath)
    expect((await projects.getProjectSummary(project.id))?.pathState).toBe('ok')
    expect(await journal.listOperationJournals()).toEqual([])

    const leftovers = await lifecycle.listProjectLeftovers()
    const leftover = leftovers.find((item) => item.id === opId)
    expect(leftover).toBeTruthy()
    expect(leftover?.exists).toBe(true)
    expect(leftover?.path).not.toBe(oldPath)
    expect(await fs.stat(path.join(leftover!.path, '.writ-quarantine.json'))).toBeTruthy()

    await expect(lifecycle.deleteProjectLeftover(opId, false)).rejects.toMatchObject({
      code: 'CONFIRM_REQUIRED'
    })
    const removed = await lifecycle.deleteProjectLeftover(opId, true)
    expect(removed.removed).toBe(true)
    expect(await fs.stat(leftover!.path).catch(() => null)).toBeNull()
    expect((await lifecycle.listProjectLeftovers()).some((item) => item.id === opId)).toBe(false)
  })

  it('executes a full forced cross-volume move, verifies copy, retains old source and cleans leftover', async () => {
    const project = await createSample('forced-cross')
    const oldPath = project.path
    const result = await lifecycle.moveProject(
      { projectId: project.id, targetParent: destination, folderName: 'forced-cross-target' },
      { sync: false, forceVolumeMode: 'cross' }
    )
    expect(result.volumeMode).toBe('cross')
    expect(result.project.id).toBe(project.id)
    expect(result.project.path).toBe(path.join(destination, 'forced-cross-target'))
    expect(await fs.stat(oldPath).catch(() => null)).toBeNull()
    expect(result.sourceRetained?.status).toBe('retained')
    expect(result.sourceRetained?.path).not.toBe(oldPath)
    expect(await fs.stat(path.join(result.newPath, 'sub', 'data.json'))).toBeTruthy()
    expect((await projects.getProjectSummary(project.id))?.pathState).toBe('ok')
    expect(await journal.listOperationJournals()).toEqual([])
    const leftover = (await lifecycle.listProjectLeftovers()).find((item) => item.projectId === project.id)
    expect(leftover?.exists).toBe(true)
    expect(leftover?.path).toBe(result.sourceRetained?.path)
    await lifecycle.deleteProjectLeftover(leftover!.id, true)
    expect(await fs.stat(leftover!.path).catch(() => null)).toBeNull()
  })

  it('recovers a same-volume move crash after the directory was renamed', async () => {
    const project = await createSample('same-crash')
    const oldPath = project.path
    const newPath = path.join(destination, 'same-crash-target')
    await fs.rename(oldPath, newPath)
    const opId = journal.newOperationId()
    const record: ProjectOperationJournal = {
      schemaVersion: 1,
      opId,
      type: 'move',
      projectId: project.id,
      projectName: project.name,
      oldPath,
      newPath,
      volumeMode: 'same',
      phase: 'source-moved',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      data: { sync: false }
    }
    await journal.writeOperationJournal(record)
    const results = await lifecycle.recoverPendingProjectOperations({ projectId: project.id })
    expect(results[0]?.ok).toBe(true)
    expect(await readManifest(newPath)).toMatchObject({ id: project.id, path: newPath })
    expect((await projects.findProjectRegistration(project.id))?.path).toBe(newPath)
    expect((await projects.getProjectSummary(project.id))?.pathState).toBe('ok')
    expect(await journal.listOperationJournals()).toEqual([])
  })

  it('recovers a cleanup crash after .writ was moved to trash but before registry removal', async () => {
    const project = await createSample('clean-crash')
    const opId = journal.newOperationId()
    const trashTarget = path.join(root, 'appdata', 'trash', 'project-cleanup', opId, '.writ')
    await fs.mkdir(path.dirname(trashTarget), { recursive: true })
    await fs.rename(path.join(project.path, '.writ'), trashTarget)
    const record: ProjectOperationJournal = {
      schemaVersion: 1,
      opId,
      type: 'clean',
      projectId: project.id,
      projectName: project.name,
      oldPath: project.path,
      phase: 'metadata-moved',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      data: {
        metadataMoves: [{ from: path.join(project.path, '.writ'), to: trashTarget }]
      }
    }
    await journal.writeOperationJournal(record)
    const results = await lifecycle.recoverPendingProjectOperations({ projectId: project.id })
    expect(results[0]?.ok).toBe(true)
    expect((await projects.listProjects()).some((item) => item.id === project.id)).toBe(false)
    expect(await fs.stat(trashTarget)).toBeTruthy()
    expect(await fs.stat(path.join(project.path, 'src.txt'))).toBeTruthy()
    const database = await db.getAppDb()
    const row = database.prepare('SELECT missing FROM projects WHERE id = ?').get(project.id) as { missing: number }
    expect(row.missing).toBe(1)
    expect(await journal.listOperationJournals()).toEqual([])
  })

  it('serializes concurrent in-process operations on the same project lock', async () => {
    let active = 0
    let maxActive = 0
    await Promise.all(
      Array.from({ length: 4 }, () =>
        withProjectLock('concurrent-lock-test', async () => {
          active += 1
          maxActive = Math.max(maxActive, active)
          await new Promise((resolve) => setTimeout(resolve, 25))
          active -= 1
        })
      )
    )
    expect(maxActive).toBe(1)
  })

  it('keeps getProject read-only and never recreates missing .writ metadata', async () => {
    const plain = path.join(workspace, 'plain-folder')
    await fs.mkdir(plain, { recursive: true })
    expect(await projects.getProject(plain)).toBeNull()
    await expect(fs.stat(path.join(plain, '.writ'))).rejects.toMatchObject({ code: 'ENOENT' })

    const registered = await createSample('no-auto-manifest')
    await fs.rm(path.join(registered.path, '.writ'), { recursive: true, force: true })
    expect(await projects.getProject(registered.id)).toBeNull()
    await expect(fs.stat(path.join(registered.path, '.writ'))).rejects.toMatchObject({ code: 'ENOENT' })
    const summary = await projects.getProjectSummary(registered.id)
    expect(summary?.exists).toBe(true)
    expect(summary?.pathState).toBe('manifest-missing')
  })

  it('updates sidecar targetRelative when moving a synced project', async () => {
    const project = await createSample('sidecar-move')
    const target = path.join(project.path, '.opencode', 'opencode.json')
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, '{\n  "$schema": "https://opencode.ai/config.json",\n  "policies": []\n}\n', 'utf8')
    await fs.writeFile(
      path.join(project.path, '.writ', 'config-sync.json'),
      JSON.stringify(
        {
          target,
          targetRelative: '.opencode/opencode.json',
          managedPolicies: [],
          managedInstructions: [],
          lastSyncedAt: new Date().toISOString(),
          state: 'synced'
        },
        null,
        2
      ),
      'utf8'
    )
    const result = await lifecycle.moveProject(
      { projectId: project.id, targetParent: destination, folderName: 'sidecar-moved' },
      { sync: false }
    )
    const sidecar = await projects.readProjectSidecar(result.newPath)
    expect(sidecar.targetRelative).toBe('.opencode/opencode.json')
    expect(sidecar.target).toBe(path.join(result.newPath, '.opencode', 'opencode.json'))
    expect(sidecar.state).toBe('pending')
    const resolved = activation.resolveSidecarConfigTarget(result.newPath, sidecar as any)
    expect(resolved.error).toBeUndefined()
    expect(resolved.relative).toBe('.opencode/opencode.json')
  })
})

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = path.join(os.tmpdir(), `writ-review-073-${randomUUID()}`)
const workspace = path.join(root, 'workspace')
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')
process.env.WRIT_SKIP_MIGRATION = '1'
process.env.WRIT_OPENCODE_BIN = path.join(root, 'missing-opencode-bin')

const config = await import('../../src/core/config.js')
const injection = await import('../../src/core/skill-injection.js')
const migration = await import('../../src/core/injection-migration.js')
const projects = await import('../../src/core/projects.js')
const authoring = await import('../../src/core/skill-authoring.js')
const skills = await import('../../src/core/skills.js')
const journal = await import('../../src/core/project-journal.js')
const opencode = await import('../../src/core/opencode.js')
const db = await import('../../src/core/db.js')
const lifecycle = await import('../../src/core/project-lifecycle.js')
const locks = await import('../../src/core/project-lock.js')
const identity = await import('../../src/core/path-identity.js')
const sharedInjection = await import('../../src/shared/injection.js')

beforeAll(async () => {
  await fs.mkdir(workspace, { recursive: true })
  injection.setInjectionServiceProcessResolverForTests(async () => ({ kind: 'not-running' }))
})

afterAll(async () => {
  injection.setInjectionServiceProcessResolverForTests(null)
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
})

describe('0.7.4 review regressions', () => {
  it('serializes default skill add/remove through the cross-process lock and rejects stale baselines', async () => {
    await injection.setDefaultSkillIds(['base'])
    await Promise.all([
      injection.addDefaultSkillIds('alpha'),
      injection.addDefaultSkillIds('beta'),
      injection.addDefaultSkillIds('gamma')
    ])
    expect((await config.loadAppConfig()).injection.defaultSkillIds.sort()).toEqual([
      'alpha',
      'base',
      'beta',
      'gamma'
    ])
    await Promise.all([
      injection.removeDefaultSkillIds('alpha'),
      injection.addDefaultSkillIds('delta')
    ])
    expect((await config.loadAppConfig()).injection.defaultSkillIds.sort()).toEqual([
      'base',
      'beta',
      'delta',
      'gamma'
    ])
    await expect(
      injection.setDefaultSkillIds(['only'], { expectedDefaultSkillIds: ['stale'] })
    ).rejects.toMatchObject({ code: 'DEFAULT_SKILLS_CONFLICT', status: 409 })
    expect((await config.loadAppConfig()).injection.defaultSkillIds).toContain('delta')
  })

  it('keeps committed project writes on post-commit state sync failure with sidecar and meta errors, then clears on recovery', async () => {
    const probe = injection.injectionCatalogProbePath()
    await fs.rm(probe, { recursive: true, force: true })
    await fs.mkdir(path.dirname(probe), { recursive: true })
    await fs.writeFile(probe, 'not-a-directory', 'utf8')
    try {
      const created = await projects.createProject({
        parentDir: workspace,
        name: 'post-commit-create'
      })
      expect(created.id).toBeTruthy()
      expect((await projects.readProjectSidecar(created.path)).state).toBe('error')

      const updated = await projects.updateProject(created.id, { activeSkillIds: ['alpha'] })
      expect(updated.activeSkillIds).toEqual(['alpha'])
      expect((await projects.readProjectSidecar(created.path)).state).toBe('error')

      const existingDir = path.join(workspace, 'post-commit-import')
      await fs.mkdir(existingDir, { recursive: true })
      const imported = await projects.importProject({ path: existingDir })
      expect(imported.id).toBeTruthy()
      expect((await projects.readProjectSidecar(existingDir)).state).toBe('error')

      const removed = await projects.removeProjectRegistration(created.id)
      expect(removed.removed).toBe(true)
      expect(removed.warnings?.[0]?.code).toBe('PROJECT_STATE_SYNC_FAILED')

      const brokenStatus = await injection.getInjectionStatus()
      expect(brokenStatus.metaErrors?.some((item) => item.startsWith('stateSync:'))).toBe(true)
    } finally {
      await fs.rm(probe, { recursive: true, force: true })
      await fs.mkdir(probe, { recursive: true })
    }

    const synced = await injection.syncInjectionState({ force: true })
    expect(synced.changed).toBe(true)
    const status = await injection.getInjectionStatus()
    expect(status.metaErrors ?? []).toEqual([])
  })

  it('does not rebuild a recovery journal when cleanup state sync fails after commit', async () => {
    const project = await projects.createProject({
      parentDir: workspace,
      name: 'clean-sync-failure-project'
    })
    const probe = injection.injectionCatalogProbePath()
    await fs.rm(probe, { recursive: true, force: true })
    await fs.writeFile(probe, 'not-a-directory', 'utf8')
    try {
      const cleaned = await lifecycle.cleanProjectTraces(project.id)
      expect(cleaned.removed).toBe(true)
      expect(cleaned.warnings.some((item) => item.code === 'PROJECT_CLEAN_STATE_SYNC_FAILED')).toBe(true)
      expect(await journal.listOperationJournals()).toEqual([])
      expect((await projects.listProjects()).some((item) => item.id === project.id)).toBe(false)
    } finally {
      await fs.rm(probe, { recursive: true, force: true })
      await fs.mkdir(probe, { recursive: true })
      await injection.syncInjectionState({ force: true })
    }
  })

  it('blocks project skill edits, trash and creation while an old journal exists', async () => {
    const project = await projects.createProject({
      parentDir: workspace,
      name: 'skill-guard-project'
    })
    await projects.updateProject(project.id, { syncEnabled: false })
    const created = await authoring.createSkillWithActivation({
      scope: 'project',
      projectPath: project.path,
      id: 'guarded-skill',
      name: 'Guarded Skill',
      description: '用于验证恢复守卫阻塞技能写入时使用',
      body: '# Guarded Skill\n\n## 何时使用\n\n- 测试恢复阻塞时使用\n',
      activate: false
    })

    const opId = journal.newOperationId()
    await fs.mkdir(journal.PROJECT_OPS_DIR, { recursive: true })
    const corrupted = journal.operationJournalPath(opId)
    await fs.writeFile(corrupted, `{"projectId":"${project.id}",`, 'utf8')
    const expected = { code: 'PROJECT_RECOVERY_REQUIRED', status: 409 }
    await expect(
      skills.updateSkillBody(created.key, '# changed\n', { projectPath: project.path })
    ).rejects.toMatchObject(expected)
    await expect(skills.trashSkill(created.key, { projectPath: project.path })).rejects.toMatchObject(expected)
    await expect(
      authoring.createSkillWithActivation({
        scope: 'project',
        projectPath: project.path,
        id: 'blocked-new-skill',
        name: 'Blocked',
        description: '不应被创建',
        body: '# Blocked\n',
        activate: false
      })
    ).rejects.toMatchObject(expected)
    expect(
      await fs.stat(path.join(project.path, '.opencode', 'skills', 'blocked-new-skill')).catch(() => null)
    ).toBeNull()
    await fs.rm(corrupted, { force: true })
  })

  it('surfaces plugin install errors in migrationErrors and clears them after repair', async () => {
    const pluginPath = injection.injectionPluginPath()
    const pluginsDir = path.dirname(pluginPath)
    await fs.rm(pluginsDir, { recursive: true, force: true })
    await fs.mkdir(path.dirname(pluginsDir), { recursive: true })
    await fs.writeFile(pluginsDir, 'not-a-directory', 'utf8')
    await config.updateAppConfig({ injection: { enabled: true, defaultSkillIds: ['opencode'] } })
    const setup = await migration.ensureInjectionSetup()
    expect(setup.errors.some((item) => item.projectName === 'OpenCode 注入插件')).toBe(true)
    const broken = await injection.getInjectionStatus()
    expect(broken.migrationErrors?.some((item) => item.includes('OpenCode 注入插件'))).toBe(true)

    await fs.rm(pluginsDir, { recursive: true, force: true })
    await migration.repairInjectionSetup()
    const repaired = await injection.getInjectionStatus()
    expect(repaired.migrationErrors ?? []).toEqual([])
    expect(repaired.pluginInstalled).toBe(true)
  })

  it('resolves skill keys case-insensitively and rejects builtin ID collisions on a cold cache', async () => {
    const created = await skills.createSkill({
      scope: 'global',
      id: 'case-key',
      name: 'Case Key',
      description: '用于验证大小写 key 匹配时使用',
      body: '# Case Key\n\n## 何时使用\n\n- 测试 key 大小写时使用\n'
    })
    const updated = await skills.updateSkillBody(
      created.key.toUpperCase(),
      '# Case Key\n\n## 何时使用\n\n- 已更新\n'
    )
    expect(updated.id).toBe('case-key')
    await expect(
      skills.createSkill({
        scope: 'global',
        id: 'opencode',
        name: 'OpenCode',
        description: '不应覆盖内置技能',
        body: '# OpenCode\n'
      })
    ).rejects.toThrow(/已存在/)
  })

  it('rejects a junction at the injection probe path', async () => {
    const probe = injection.injectionCatalogProbePath()
    const target = path.join(root, 'probe-junction-target')
    await fs.mkdir(target, { recursive: true })
    await fs.rm(probe, { recursive: true, force: true })
    await fs.mkdir(path.dirname(probe), { recursive: true })
    await fs.symlink(target, probe, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      await expect(injection.ensureInjectionCatalogProbe()).rejects.toMatchObject({
        code: 'INJECTION_PROBE_UNSAFE',
        status: 409
      })
    } finally {
      try {
        await fs.unlink(probe)
      } catch {
        await fs.rm(probe, { recursive: true, force: true })
      }
      await fs.mkdir(probe, { recursive: true })
    }
  })

  it('does not deadlock across config, injection-state and project locks', async () => {
    const project = await projects.createProject({
      parentDir: workspace,
      name: 'lock-concurrency-project'
    })
    const started = Date.now()
    await Promise.race([
      Promise.all([
        injection.syncInjectionState({ force: true }),
        config.updateAppConfig({ injection: { defaultSkillIds: ['opencode', 'report'] } }),
        projects.updateProject(project.id, { activeSkillIds: ['alpha', 'beta'] }),
        injection.syncInjectionState({ force: true }),
        config.updateAppConfig({ injection: { enabled: true } })
      ]),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('detected lock/queue deadlock')), 4000)
      )
    ])
    expect(Date.now() - started).toBeLessThan(4000)
    const savedConfig = await config.loadAppConfig()
    const state = await injection.readInjectionStateFile()
    expect(state?.enabled).toBe(savedConfig.injection.enabled)
    expect(state?.projects.find((item) => item.id === project.id)?.activeSkillIds).toEqual(
      expect.arrayContaining(['alpha', 'beta'])
    )
  })

  it('returns immediate recovery blocking under registry lock and serializes plugin enable/remove', async () => {
    const project = await projects.createProject({
      parentDir: workspace,
      name: 'registry-lock-project'
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let acquired!: () => void
    const acquiredPromise = new Promise<void>((resolve) => {
      acquired = resolve
    })
    const locked = locks.withProjectLock(project.id, async () => {
      acquired()
      await gate
    })
    await acquiredPromise
    const opId = journal.newOperationId()
    await fs.mkdir(journal.PROJECT_OPS_DIR, { recursive: true })
    await fs.writeFile(
      journal.operationJournalPath(opId),
      `${JSON.stringify({ schemaVersion: 1, opId, type: 'move', projectId: project.id }, null, 2)}\n`,
      'utf8'
    )
    try {
      const started = Date.now()
      await expect(projects.importProject({ path: project.path })).rejects.toMatchObject({
        code: 'PROJECT_RECOVERY_REQUIRED',
        status: 409
      })
      expect(Date.now() - started).toBeLessThan(1500)
    } finally {
      await fs.rm(journal.operationJournalPath(opId), { force: true })
      release()
      await locked
    }

    for (const order of ['enable-first', 'remove-first'] as const) {
      const enable = () => injection.setInjectionEnabled(true)
      const remove = () => injection.removePluginAndDisable()
      const operations = order === 'enable-first' ? [enable(), remove()] : [remove(), enable()]
      await Promise.allSettled(operations)
      const saved = await config.loadAppConfig()
      const status = await injection.getInjectionStatus()
      if (saved.injection.enabled) expect(status.pluginInstalled).toBe(true)
      else expect(status.pluginInstalled).toBe(false)
    }
    await injection.setInjectionEnabled(true)
    await injection.syncInjectionState({ force: true })
  })

  it('guards local open targets for script extensions and junction parents', async () => {
    const dir = path.join(root, 'open-guard')
    await fs.mkdir(dir, { recursive: true })
    const safe = path.join(dir, 'README.md')
    await fs.writeFile(safe, '# safe\n', 'utf8')
    expect(await identity.assertSafeLocalOpenTarget(safe)).toBe(path.resolve(safe))
    for (const ext of ['.py', '.pyw', '.sh', '.jar', '.msc', '.psm1', '.psd1', '.exe']) {
      const target = path.join(dir, `unsafe${ext}`)
      await fs.writeFile(target, 'x', 'utf8')
      await expect(identity.assertSafeLocalOpenTarget(target)).rejects.toMatchObject({
        code: 'PATH_UNSAFE',
        status: 400
      })
    }
    const realDir = path.join(root, 'open-guard-real')
    const linkedDir = path.join(root, 'open-guard-link')
    await fs.mkdir(realDir, { recursive: true })
    await fs.writeFile(path.join(realDir, 'note.txt'), 'note\n', 'utf8')
    await fs.symlink(realDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      await expect(identity.assertSafeLocalOpenTarget(path.join(linkedDir, 'note.txt'))).rejects.toMatchObject({
        code: 'PATH_UNSAFE',
        status: 400
      })
    } finally {
      await fs.unlink(linkedDir).catch(() => fs.rm(linkedDir, { recursive: true, force: true }))
    }
  })

  it('summarizes injection repair health consistently for UI notices', () => {
    const base = {
      enabled: true,
      pluginInstalled: true,
      pluginCurrent: true,
      restartRequired: false
    }
    expect(sharedInjection.summarizeInjectionRepair(base as never)).toMatchObject({ level: 'success' })
    expect(
      sharedInjection.summarizeInjectionRepair({
        ...base,
        runtimePlugin: { status: 'failed', error: 'boom' }
      } as never)
    ).toMatchObject({ level: 'warning', message: expect.stringContaining('boom') })
    expect(
      sharedInjection.summarizeInjectionRepair({
        ...base,
        migrationErrors: ['迁移失败']
      } as never)
    ).toMatchObject({ level: 'error', message: expect.stringContaining('迁移失败') })
    expect(
      sharedInjection.summarizeInjectionRepair({
        ...base,
        restartRequired: true,
        restartReason: 'PID 不一致'
      } as never)
    ).toMatchObject({ level: 'warning', message: expect.stringContaining('PID 不一致') })
  })

  it('parses service process output and treats status failures or missing binaries as unknown', async () => {
    expect(
      opencode.parseWindowsServiceProcessOutput('noise\n{"pid":123,"startedAt":456}\n')
    ).toEqual({ pid: 123, startedAt: 456 })
    expect(opencode.parseWindowsServiceProcessOutput('{"pid":0,"startedAt":1}')).toBeNull()
    expect(opencode.parseOpencodeServiceStatusOutput('url=http://127.0.0.1:4100')).toBe(
      'http://127.0.0.1:4100'
    )
    expect(opencode.parseOpencodeApiData('{"data":[{"id":"x"}]}')).toEqual([{ id: 'x' }])
    expect(() => opencode.parseOpencodeApiData('{not-json')).toThrow(/无法解析/)
    expect(() => opencode.parseOpencodeApiData('{"data":null}')).toThrow(/格式不正确/)

    const previousBin = process.env.WRIT_OPENCODE_BIN
    const script = path.join(root, process.platform === 'win32' ? 'fake-opencode.cmd' : 'fake-opencode.sh')
    try {
      process.env.WRIT_OPENCODE_BIN = path.join(root, 'missing-bin')
      opencode.resetOpencodeServiceProcessCacheForTests()
      expect(await opencode.getOpencodeServiceProcessInfo(true)).toEqual({ kind: 'unknown' })

      if (process.platform === 'win32') {
        await fs.writeFile(script, '@echo off\r\nexit /b 1\r\n', 'utf8')
      } else {
        await fs.writeFile(script, '#!/bin/sh\nexit 1\n', 'utf8')
        await fs.chmod(script, 0o755)
      }
      process.env.WRIT_OPENCODE_BIN = script
      opencode.resetOpencodeServiceProcessCacheForTests()
      expect(await opencode.getOpencodeServiceProcessInfo(true)).toEqual({ kind: 'unknown' })

      if (process.platform === 'win32') {
        await fs.writeFile(script, '@echo off\r\necho service not running\r\nexit /b 0\r\n', 'utf8')
      } else {
        await fs.writeFile(script, '#!/bin/sh\necho service not running\nexit 0\n', 'utf8')
      }
      opencode.resetOpencodeServiceProcessCacheForTests()
      expect(await opencode.getOpencodeServiceProcessInfo(true)).toEqual({ kind: 'not-running' })
    } finally {
      process.env.WRIT_OPENCODE_BIN = previousBin ?? ''
      if (previousBin === undefined) delete process.env.WRIT_OPENCODE_BIN
      opencode.resetOpencodeServiceProcessCacheForTests()
    }
  })

  it('keeps migration idempotent and skips already-migrated projects without rewriting logs', async () => {
    const project = await projects.createProject({
      parentDir: workspace,
      name: 'legacy-migration-project'
    })
    const manifestPath = path.join(project.path, '.writ', 'project.json')
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, any>
    await fs.writeFile(
      manifestPath,
      `${JSON.stringify(
        {
          ...manifest,
          injectionSchemaVersion: 0,
          includeBuiltins: true,
          activeSkillIds: []
        },
        null,
        2
      )}\n`,
      'utf8'
    )
    const first = await migration.migrateProjectsForInjection()
    expect(first.migratedProjects).toBeGreaterThanOrEqual(1)
    const migrated = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, any>
    expect(migrated.injectionSchemaVersion).toBe(1)
    expect(migrated.activeSkillIds).toEqual(expect.arrayContaining(['opencode', 'report', 'browser']))
    const second = await migration.migrateProjectsForInjection()
    expect(second.migratedProjects).toBe(0)

    const manifestWithWhitespace = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, any>
    await fs.writeFile(
      manifestPath,
      `${JSON.stringify(
        {
          ...manifestWithWhitespace,
          activeSkillIds: [' opencode ', 'report', 'opencode', '', '  '],
          presetSkillIds: [' report ', '']
        },
        null,
        2
      )}\n`,
      'utf8'
    )
    const normalized = await projects.readProjectManifest(project.path)
    expect(normalized?.activeSkillIds).toEqual(['opencode', 'report'])
    expect(normalized?.presetSkillIds).toEqual(['report'])
  })
})

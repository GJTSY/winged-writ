import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Project } from '../../src/shared/types'

const root = path.join(os.tmpdir(), `writ-project-lifecycle-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.WRIT_SKIP_MIGRATION = '1'
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')
process.env.APPDATA = path.join(root, 'appdata-roaming')

const config = await import('../../src/core/config')
const projects = await import('../../src/core/projects')
const services = await import('../../src/core/services')
const intro = await import('../../src/core/intro')
const db = await import('../../src/core/db')

const workspace = path.join(root, 'workspace')
const other = path.join(root, 'other')

let defaultProject: Project
let explicitProject: Project

async function readManifest(projectPath: string): Promise<Record<string, any>> {
  return JSON.parse(await fs.readFile(path.join(projectPath, '.writ', 'project.json'), 'utf8'))
}

beforeAll(async () => {
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(other, { recursive: true })
  await config.updateAppConfig({ projects: { defaultRoot: workspace } })
})

afterAll(async () => {
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true })
})

describe('project lifecycle: create defaults, rename, remove and integrity', () => {
  it('creates projects under the default root and validates parent/name strictly', async () => {
    defaultProject = await projects.createProject({ name: '默认项目' })
    expect(defaultProject.path).toBe(path.join(workspace, '默认项目'))
    expect(defaultProject.name).toBe('默认项目')
    expect(await fs.stat(path.join(defaultProject.path, '.writ', 'project.json'))).toBeTruthy()

    explicitProject = await projects.createProject({ parentDir: other, name: 'explicit' })
    expect(explicitProject.path).toBe(path.join(other, 'explicit'))

    const missingParent = path.join(root, 'not-there')
    await expect(
      projects.createProject({ parentDir: missingParent, name: 'should-fail' })
    ).rejects.toMatchObject({ code: 'PARENT_DIR_UNAVAILABLE' })
    await expect(fs.stat(missingParent)).rejects.toMatchObject({ code: 'ENOENT' })

    for (const badName of ['CON', 'bad/name', 'trail.', '   ']) {
      await expect(projects.createProject({ parentDir: workspace, name: badName })).rejects.toMatchObject({
        code: 'PROJECT_NAME_INVALID'
      })
    }
    await expect(projects.createProject({ parentDir: other, name: 'explicit' })).rejects.toMatchObject({
      code: 'PROJECT_PATH_EXISTS'
    })

    await config.updateAppConfig({ projects: { defaultRoot: '' } })
    await expect(projects.createProject({ name: 'no-default-root' })).rejects.toMatchObject({
      code: 'DEFAULT_PROJECT_ROOT_NOT_SET'
    })
    await expect(fs.stat(path.join(workspace, 'no-default-root'))).rejects.toMatchObject({ code: 'ENOENT' })
    await config.updateAppConfig({ projects: { defaultRoot: workspace } })
  })

  it('renames display name without touching folder or intro, preserving lastOpenedAt', async () => {
    await projects.touchProject(defaultProject.id)
    const beforeReg = await projects.findProjectRegistration(defaultProject.id)
    const beforeIntro = await intro.readProjectIntro(defaultProject.path)
    expect(beforeIntro.intro?.name).toBe('默认项目')

    const renamed = await services.setProjectSettings(defaultProject.id, { name: '  羽书演示  ' })
    expect(renamed.name).toBe('羽书演示')
    expect(renamed.path).toBe(defaultProject.path)
    expect((await readManifest(defaultProject.path)).name).toBe('羽书演示')
    const afterIntro = await intro.readProjectIntro(defaultProject.path)
    expect(afterIntro.intro?.name).toBe('默认项目')
    const afterReg = await projects.findProjectRegistration(defaultProject.id)
    expect(afterReg?.lastOpenedAt).toBe(beforeReg?.lastOpenedAt)
    expect(afterReg?.name).toBe('羽书演示')

    await expect(
      services.setProjectSettings(defaultProject.id, { name: 'x', path: path.join(root, 'evil') })
    ).rejects.toMatchObject({ code: 'INVALID_PROJECT_PATCH' })
    await expect(
      services.setProjectSettings(defaultProject.id, { id: 'prj_other' })
    ).rejects.toMatchObject({ code: 'INVALID_PROJECT_PATCH' })
    await expect(
      services.setProjectSettings(defaultProject.id, { syncIntroTitle: true })
    ).rejects.toMatchObject({ code: 'INVALID_PROJECT_PATCH' })
    await expect(
      services.setProjectSettings(defaultProject.id, { name: '   ' })
    ).rejects.toMatchObject({ code: 'PROJECT_NAME_INVALID' })
  })

  it('optionally syncs intro title and PROJECT.md when requested', async () => {
    const before = await intro.readProjectIntro(defaultProject.path)
    const updated = await services.setProjectSettings(defaultProject.id, {
      name: '羽书新标题',
      syncIntroTitle: true
    })
    expect(updated.name).toBe('羽书新标题')
    const after = await intro.readProjectIntro(defaultProject.path)
    expect(after.intro?.name).toBe('羽书新标题')
    const md = await fs.readFile(path.join(defaultProject.path, '.writ', 'PROJECT.md'), 'utf8')
    expect(md.split(/\r?\n/)).toContain('# 羽书新标题')
    expect(after.intro?.updatedAt).not.toBe(before.intro?.updatedAt)

    const noIntro = await projects.createProject({ parentDir: workspace, name: 'no-intro' })
    await fs.rm(path.join(noIntro.path, '.writ', 'intro.json'), { force: true })
    await fs.rm(path.join(noIntro.path, '.writ', 'PROJECT.md'), { force: true })
    await expect(
      services.setProjectSettings(noIntro.id, { name: '没有介绍', syncIntroTitle: true })
    ).rejects.toMatchObject({ code: 'PROJECT_INTRO_NOT_FOUND' })
    // 失败时不应先改显示名
    expect((await projects.findProjectRegistration(noIntro.id))?.name).toBe('no-intro')
    const displayOnly = await services.setProjectSettings(noIntro.id, { name: '只改显示名' })
    expect(displayOnly.name).toBe('只改显示名')
  })

  it('preserves defaults and manual selections when applying a preset, and only presets project-owned skills', async () => {
    const project = await projects.createProject({ parentDir: workspace, name: 'preset-rule' })
    const writeSkill = async (dir: string, id: string) => {
      await fs.mkdir(path.join(dir, id), { recursive: true })
      await fs.writeFile(
        path.join(dir, id, 'SKILL.md'),
        `---\nname: ${id}\ndescription: ${id} coursework report skill\n---\n\n# ${id}\n`,
        'utf8'
      )
    }
    const projectSkills = path.join(project.path, '.opencode', 'skills')
    await writeSkill(projectSkills, 'proj-a')
    await writeSkill(projectSkills, 'old-preset')
    await writeSkill(path.join(project.path, '.claude', 'skills'), 'compat-a')
    await config.updateAppConfig({ injection: { defaultSkillIds: ['opencode', 'report'] } })
    await projects.updateProject(project.id, {
      projectType: 'coursework',
      activeSkillIds: ['opencode', 'manual-keep', 'old-preset', 'proj-a'],
      presetSkillIds: ['old-preset', 'proj-a']
    })
    await fs.rm(path.join(projectSkills, 'old-preset'), { recursive: true, force: true })
    const applied = await services.applyProjectTypePreset(project.id)
    expect(applied.presetSkillIds).toEqual(['proj-a'])
    expect(applied.activeSkillIds).toEqual(
      expect.arrayContaining(['opencode', 'manual-keep', 'proj-a'])
    )
    expect(applied.activeSkillIds).not.toContain('old-preset')
    expect(applied.activeSkillIds).not.toContain('compat-a')
    await projects.removeProject(project.id, false)
  })

  it('removes a missing-path project by id and never creates metadata for unregistered paths', async () => {
    const lost = await projects.createProject({ parentDir: workspace, name: 'lost-project' })
    await fs.rm(lost.path, { recursive: true, force: true })
    expect((await projects.listProjects()).find((item) => item.id === lost.id)?.exists).toBe(false)
    const summary = await projects.getProjectSummary(lost.id)
    expect(summary?.exists).toBe(false)
    expect(summary?.name).toBe('lost-project')

    const result = await projects.removeProject(lost.id, false)
    expect(result).toMatchObject({ removed: true, id: lost.id, name: 'lost-project', path: lost.path })
    expect((await projects.listProjects()).some((item) => item.id === lost.id)).toBe(false)

    const unregistered = path.join(root, 'unregistered-folder')
    await fs.mkdir(unregistered, { recursive: true })
    expect(await projects.removeProject(unregistered, false)).toEqual({ removed: false })
    await expect(fs.stat(path.join(unregistered, '.writ'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects importing a copied manifest whose id is already registered elsewhere', async () => {
    const original = await projects.createProject({ parentDir: workspace, name: 'original-id' })
    const copy = path.join(workspace, 'copied-folder')
    await fs.mkdir(path.join(copy, '.writ'), { recursive: true })
    await fs.copyFile(
      path.join(original.path, '.writ', 'project.json'),
      path.join(copy, '.writ', 'project.json')
    )
    await expect(projects.importProject({ path: copy })).rejects.toMatchObject({
      code: 'PROJECT_ID_CONFLICT'
    })
    await expect(fs.stat(path.join(copy, '.writ', 'intro.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    const owner = await projects.findProjectRegistration(original.id)
    expect(owner?.path).toBe(original.path)
    await projects.removeProject(original.id, false)
  })

  it('retires path_key for missing rows so metadata-deleted projects can be re-imported', async () => {
    const first = await projects.createProject({ parentDir: workspace, name: 'reimport-me' })
    const removed = await projects.removeProject(first.id, true)
    expect(removed.removed).toBe(true)
    expect(removed.trashPaths?.length).toBe(1)
    expect(await fs.stat(first.path)).toBeTruthy()
    await expect(fs.stat(path.join(first.path, '.writ'))).rejects.toMatchObject({ code: 'ENOENT' })

    const reimported = await projects.importProject({ path: first.path })
    expect(reimported.id).not.toBe(first.id)
    expect(reimported.path).toBe(first.path)
    const database = await db.getAppDb()
    const oldRow = database
      .prepare('SELECT id, path_key, missing FROM projects WHERE id = ?')
      .get(first.id) as { id: string; path_key: string; missing: number }
    const newRow = database
      .prepare('SELECT id, path_key, missing FROM projects WHERE id = ?')
      .get(reimported.id) as { id: string; path_key: string; missing: number }
    expect(oldRow.missing).toBe(1)
    expect(oldRow.path_key.startsWith('~missing/')).toBe(true)
    expect(newRow.missing).toBe(0)
    expect(newRow.path_key.startsWith('~missing/')).toBe(false)
    await projects.removeProject(reimported.id, false)
  })

  it('refuses unsafe metadata cleanup when manifest or directory does not match registration', async () => {
    const tampered = await projects.createProject({ parentDir: workspace, name: 'tampered-project' })
    const manifestFile = path.join(tampered.path, '.writ', 'project.json')
    const manifest = await readManifest(tampered.path)
    await fs.writeFile(
      manifestFile,
      JSON.stringify({ ...manifest, path: path.join(root, 'somewhere-else') }, null, 2),
      'utf8'
    )
    await expect(projects.removeProject(tampered.id, true)).rejects.toMatchObject({
      code: 'PROJECT_METADATA_UNSAFE'
    })
    expect(await fs.stat(path.join(tampered.path, '.writ'))).toBeTruthy()
    await projects.removeProject(tampered.id, false)

    const missingDir = await projects.createProject({ parentDir: workspace, name: 'missing-dir-cleanup' })
    await fs.rm(missingDir.path, { recursive: true, force: true })
    await expect(projects.removeProject(missingDir.id, true)).rejects.toMatchObject({
      code: 'PROJECT_METADATA_UNSAFE'
    })
    expect((await projects.removeProject(missingDir.id, false)).removed).toBe(true)
  })

  it('removes all remaining projects without resurrection or DB fallback', async () => {
    const remaining = await projects.listProjects()
    expect(remaining.length).toBeGreaterThan(0)
    const removedIds: string[] = []
    for (const project of remaining) {
      const result = await projects.removeProject(project.id, false)
      expect(result.removed).toBe(true)
      removedIds.push(project.id)
    }
    expect(await projects.listProjects()).toEqual([])

    // 即使 DB 里残留 missing=0 的旧行，只要 projects.json 是合法空注册表，就不能回退或复活
    const database = await db.getAppDb()
    database.prepare('UPDATE projects SET missing = 0 WHERE id = ?').run(removedIds[0])
    expect(await projects.listProjects()).toEqual([])
    db.closeAppDb()
    expect(await projects.listProjects()).toEqual([])

    // 注册表损坏必须显式报错，不能静默清空/回退
    await fs.writeFile(projectsPath(), '{ broken json', 'utf8')
    await expect(projects.listProjects()).rejects.toMatchObject({ code: 'PROJECT_REGISTRY_INVALID' })
    await fs.writeFile(projectsPath(), JSON.stringify({ schemaVersion: 1, projects: [] }), 'utf8')
  })
})

function projectsPath(): string {
  return path.join(process.env.WRIT_HOME!, 'projects.json')
}

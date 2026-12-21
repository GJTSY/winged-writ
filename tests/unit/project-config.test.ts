import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const root = path.join(os.tmpdir(), `writ-project-config-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.WRIT_SKIP_MIGRATION = '1'
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')
process.env.APPDATA = path.join(root, 'appdata-roaming')

const config = await import('../../src/core/config')
const projects = await import('../../src/core/projects')
const db = await import('../../src/core/db')

const workspace = path.join(root, 'workspace')
const other = path.join(root, 'other')

beforeAll(async () => {
  await fs.mkdir(path.join(workspace, 'alpha'), { recursive: true })
  await fs.mkdir(path.join(workspace, 'beta'), { recursive: true })
  await fs.mkdir(path.join(other, 'gamma'), { recursive: true })
})

afterAll(async () => {
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true })
})

describe('project config and default root seeding', () => {
  it('starts uninitialized and infers the common parent once', async () => {
    const initial = await config.loadAppConfig()
    expect(initial.projects.defaultRoot).toBeNull()

    await projects.importProject({ path: path.join(workspace, 'alpha') })
    await projects.importProject({ path: path.join(workspace, 'beta') })
    await projects.importProject({ path: path.join(other, 'gamma') })

    const seeded = await projects.ensureDefaultProjectRootInitialized()
    expect(seeded).toBe(path.resolve(workspace))
    expect((await config.loadAppConfig()).projects.defaultRoot).toBe(path.resolve(workspace))

    // 用户清空后不能再被自动推断覆盖
    await config.updateAppConfig({ projects: { defaultRoot: '' } })
    expect(await projects.ensureDefaultProjectRootInitialized()).toBe('')
    expect((await config.loadAppConfig()).projects.defaultRoot).toBe('')
  })

  it('validates defaultRoot updates and rejects unknown settings fields', async () => {
    const saved = await config.updateAppConfig({ projects: { defaultRoot: workspace } })
    expect(saved.projects.defaultRoot).toBe(path.resolve(workspace))

    await expect(config.updateAppConfig({ projects: { defaultRoot: path.join(root, 'missing') } })).rejects.toMatchObject({
      code: 'INVALID_DEFAULT_PROJECT_ROOT'
    })
    const file = path.join(root, 'not-a-directory.txt')
    await fs.writeFile(file, 'x', 'utf8')
    await expect(config.updateAppConfig({ projects: { defaultRoot: file } })).rejects.toMatchObject({
      code: 'INVALID_DEFAULT_PROJECT_ROOT'
    })

    const driveRoot = path.parse(path.resolve(root)).root
    await expect(config.updateAppConfig({ projects: { defaultRoot: driveRoot } })).rejects.toMatchObject({
      code: 'INVALID_DEFAULT_PROJECT_ROOT'
    })
    await expect(config.updateAppConfig({ projects: { defaultRoot: process.env.WRIT_HOME } })).rejects.toMatchObject({
      code: 'INVALID_DEFAULT_PROJECT_ROOT'
    })

    await expect(config.updateAppConfig({ unknownSection: true })).rejects.toMatchObject({
      code: 'INVALID_SETTINGS_PATCH'
    })
    await expect(config.updateAppConfig({ projects: { defaultRoot: null } })).rejects.toMatchObject({
      code: 'INVALID_SETTINGS_PATCH'
    })
    await expect(
      config.updateAppConfig({ projects: { defaultRoot: workspace, extra: 'x' } })
    ).rejects.toMatchObject({ code: 'INVALID_SETTINGS_PATCH' })

    // 旧版本地配置/完整 AppConfig 表单原样提交仍可保存
    const current = await config.loadAppConfig()
    const savedFull = await config.updateAppConfig({ ...current, projects: { defaultRoot: workspace } })
    expect(savedFull.projects.defaultRoot).toBe(path.resolve(workspace))
    expect(config.DEFAULT_CONFIG.projects.defaultRoot).toBeNull()
  })
})

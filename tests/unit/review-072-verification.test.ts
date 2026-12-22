import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listRegisteredSkills: vi.fn(),
  listOpencodePlugins: vi.fn(),
  listOpencodeMcpServers: vi.fn(),
  listVisibleSkillsWithModel: vi.fn()
}))

vi.mock('../../src/core/opencode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/opencode.js')>()
  return {
    ...actual,
    listRegisteredSkills: mocks.listRegisteredSkills,
    listOpencodePlugins: mocks.listOpencodePlugins,
    listOpencodeMcpServers: mocks.listOpencodeMcpServers,
    listVisibleSkillsWithModel: mocks.listVisibleSkillsWithModel,
    getOpencodeServiceProcessInfo: async () => ({ kind: 'not-running' as const })
  }
})

const root = path.join(os.tmpdir(), `writ-review-072-verify-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')
process.env.WRIT_SKIP_MIGRATION = '1'

const config = await import('../../src/core/config.js')
const projects = await import('../../src/core/projects.js')
const injection = await import('../../src/core/skill-injection.js')
const activation = await import('../../src/core/activation.js')
const db = await import('../../src/core/db.js')

afterAll(async () => {
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('0.7.3 verification persistence', () => {
  it('persists negative deep verification arrays through sidecar and overview status', async () => {
    const projectDir = path.join(root, 'project-verify')
    const skillDir = path.join(projectDir, '.opencode', 'skills', 'proj-a')
    await fs.mkdir(skillDir, { recursive: true })
    await fs.mkdir(path.join(projectDir, '.writ'), { recursive: true })
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: Proj A\ndescription: project skill description\n---\n\n# Proj A\n',
      'utf8'
    )
    const timestamp = new Date().toISOString()
    const manifest = {
      schemaVersion: 1,
      id: 'prj_verify_persist',
      name: 'Verify Persist',
      path: projectDir,
      projectType: 'real',
      activeSkillIds: ['proj-a'],
      includeBuiltins: false,
      strictSkills: false,
      syncEnabled: true,
      injectIntro: false,
      createdAt: timestamp,
      updatedAt: timestamp,
      injectionSchemaVersion: 1
    }
    await fs.writeFile(path.join(projectDir, '.writ', 'project.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await fs.mkdir(process.env.WRIT_HOME!, { recursive: true })
    await fs.writeFile(
      path.join(process.env.WRIT_HOME!, 'projects.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          projects: [{ id: manifest.id, path: projectDir, name: manifest.name, lastOpenedAt: timestamp }]
        },
        null,
        2
      )}\n`,
      'utf8'
    )
    await config.updateAppConfig({ injection: { enabled: true, defaultSkillIds: ['opencode'] } })
    await injection.installInjectionPlugin()
    await injection.syncInjectionState({ force: true })

    const skillFile = path.join(skillDir, 'SKILL.md')
    mocks.listRegisteredSkills.mockResolvedValue([
      { id: 'proj-a', name: 'Proj A', description: 'project skill description', autoinvoke: true, path: skillFile, builtin: false }
    ])
    mocks.listOpencodePlugins.mockResolvedValue([
      {
        id: 'winged-writ.injection',
        source: {
          type: 'local',
          path: path.join(process.env.XDG_CONFIG_HOME!, 'opencode', 'plugins', 'winged-writ-injection.js')
        },
        features: { server: true },
        state: { status: 'active' }
      }
    ])
    mocks.listOpencodeMcpServers.mockResolvedValue([])
    mocks.listVisibleSkillsWithModel.mockResolvedValue({
      skillIds: ['proj-a', 'unexpected-skill'],
      model: 'mock/free-model'
    })

    const project = (await projects.getProject(manifest.id))!
    expect(project).toBeTruthy()
    const result = await activation.verifyProjectConfig(project, { deep: true })
    expect(result.state).toBe('conflict')
    expect(result.staticIssues).toEqual([])
    expect(result.deepVerified).toBe(true)
    expect(result.unexpectedVisibleSkillIds).toEqual(['unexpected-skill'])
    expect(result.missingActiveSkillIds).toEqual([])

    const readBack = await activation.getActivationStatus(project)
    expect(readBack.state).toBe('conflict')
    expect(readBack.deepVerified).toBe(true)
    expect(readBack.unexpectedVisibleSkillIds).toEqual(['unexpected-skill'])
    expect(readBack.stillVisibleInactiveSkillIds).toEqual(['unexpected-skill'])
    expect(readBack.missingActiveSkillIds).toEqual([])
    const sidecar = (await projects.readProjectSidecar(projectDir)) as Record<string, unknown>
    expect(sidecar.unexpectedVisibleSkillIds).toEqual(['unexpected-skill'])
    expect(sidecar.deepVerified).toBe(true)

    // 验证抛错路径清空通过标记，不得在重开后显示通过。
    await fs.rm(path.join(projectDir, '.writ', 'project.json'), { force: true })
    await fs.writeFile(
      path.join(projectDir, '.writ', 'config-sync.json'),
      `${JSON.stringify({ ...sidecar, targetRelative: '../outside' }, null, 2)}\n`,
      'utf8'
    )
    const broken = { ...project, path: projectDir }
    const failed = await activation.verifyProjectConfig(broken)
    expect(failed.state).toBe('error')
    const afterError = await activation.getActivationStatus(broken)
    expect(afterError.state).toBe('error')
    expect(afterError.deepVerified).toBe(false)
    expect(afterError.modelVisibleSkillIds).toBeUndefined()
    expect(afterError.unexpectedVisibleSkillIds).toEqual([])
    expect(afterError.staticIssues).toEqual([])
  })
})

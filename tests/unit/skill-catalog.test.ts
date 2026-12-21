import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listRegisteredSkills: vi.fn(),
  listOpencodePlugins: vi.fn(),
  listOpencodeMcpServers: vi.fn()
}))

vi.mock('../../src/core/opencode.js', () => ({
  listRegisteredSkills: mocks.listRegisteredSkills,
  listOpencodePlugins: mocks.listOpencodePlugins,
  listOpencodeMcpServers: mocks.listOpencodeMcpServers
}))

const root = path.join(os.tmpdir(), `writ-skill-catalog-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')

const catalog = await import('../../src/core/skill-catalog.js')
const injection = await import('../../src/core/skill-injection.js')
const db = await import('../../src/core/db.js')

afterAll(async () => {
  db.closeAppDb()
  await fs.rm(root, { recursive: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined)
})

describe('registry catalog probe', () => {
  it('reads the full catalog from the probe and effective visibility from the project', async () => {
    const project = path.join(root, 'project')
    await fs.mkdir(project, { recursive: true })
    const probe = injection.injectionCatalogProbePath()
    const all = [
      {
        id: 'opencode',
        name: 'OpenCode',
        description: 'builtin',
        autoinvoke: true,
        path: 'skill://opencode/SKILL.md',
        builtin: true
      },
      {
        id: 'demo:lookup',
        name: 'Lookup',
        description: 'mcp skill',
        autoinvoke: true,
        path: 'skill://demo/lookup',
        builtin: true
      },
      {
        id: 'hidden-file',
        name: 'Hidden File',
        description: 'hidden',
        autoinvoke: true,
        path: path.join(project, '.opencode', 'skills', 'hidden-file', 'SKILL.md'),
        builtin: false
      }
    ]
    mocks.listRegisteredSkills.mockImplementation(async (directory: string) => {
      const resolved = path.resolve(directory).toLowerCase()
      if (resolved === path.resolve(probe).toLowerCase()) return all
      if (resolved === path.resolve(project).toLowerCase()) return [all[0]]
      throw new Error(`unexpected location: ${directory}`)
    })
    mocks.listOpencodePlugins.mockResolvedValue([
      {
        id: 'winged-writ.injection',
        source: { type: 'local', path: path.join(root, 'xdg', 'opencode', 'plugins', 'winged-writ-injection.js') },
        features: { server: true },
        state: { status: 'active' }
      }
    ])
    mocks.listOpencodeMcpServers.mockResolvedValue([])

    const result = await catalog.refreshRegistryCatalog({ viewPath: project })
    expect((await fs.stat(probe)).isDirectory()).toBe(true)
    expect(mocks.listRegisteredSkills).toHaveBeenCalledWith(probe)
    expect(mocks.listRegisteredSkills).toHaveBeenCalledWith(path.resolve(project))
    expect(mocks.listOpencodePlugins).toHaveBeenCalledWith(probe)
    expect(result.skills.map((skill) => skill.id)).toEqual(expect.arrayContaining(['opencode', 'demo:lookup']))
    expect(result.registered.map((skill) => skill.id)).toEqual(['opencode'])

    const cached = await catalog.readRegistrySkillCatalog(catalog.GLOBAL_CATALOG_LOCATION_KEY)
    expect(cached.map((skill) => skill.id)).toEqual(expect.arrayContaining(['opencode', 'demo:lookup']))
    const cachedPlugins = await catalog.readRegistryPluginCatalog(catalog.GLOBAL_CATALOG_LOCATION_KEY)
    expect(cachedPlugins.some((plugin) => plugin.id === 'winged-writ.injection')).toBe(true)
  })
})

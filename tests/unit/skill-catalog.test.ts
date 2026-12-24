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
        id: 'ns:tool',
        name: 'Plugin Namespace Tool',
        description: 'plugin namespace with colon',
        autoinvoke: true,
        path: 'skill://plugin/ns-tool',
        builtin: false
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
    mocks.listOpencodeMcpServers.mockResolvedValue([{ name: 'demo', status: 'connected' }])

    const result = await catalog.refreshRegistryCatalog({ viewPath: project })
    expect((await fs.stat(probe)).isDirectory()).toBe(true)
    expect(mocks.listRegisteredSkills).toHaveBeenCalledWith(probe)
    expect(mocks.listRegisteredSkills).toHaveBeenCalledWith(path.resolve(project))
    expect(mocks.listOpencodePlugins).toHaveBeenCalledWith(probe)
    expect(result.skills.map((skill) => skill.id)).toEqual(
      expect.arrayContaining(['opencode', 'demo:lookup', 'ns:tool'])
    )
    expect(result.skills.find((skill) => skill.id === 'demo:lookup')).toMatchObject({
      scope: 'mcp',
      provenanceConfidence: 'exact'
    })
    expect(result.skills.find((skill) => skill.id === 'ns:tool')).toMatchObject({
      scope: 'plugin',
      provenanceConfidence: 'inferred'
    })
    expect(result.registered.map((skill) => skill.id)).toEqual(['opencode'])

    const cached = await catalog.readRegistrySkillCatalog(catalog.GLOBAL_CATALOG_LOCATION_KEY)
    expect(cached.map((skill) => skill.id)).toEqual(expect.arrayContaining(['opencode', 'demo:lookup', 'ns:tool']))
    // 离线缓存 key 必须与在线扫描 key 完全一致，详情页按 key 仍可命中。
    for (const skill of result.skills) {
      expect(cached.find((item) => item.id === skill.id)?.key).toBe(skill.key)
    }
    const cachedPlugins = await catalog.readRegistryPluginCatalog(catalog.GLOBAL_CATALOG_LOCATION_KEY)
    expect(cachedPlugins.some((plugin) => plugin.id === 'winged-writ.injection')).toBe(true)
  })

  it('keeps plugin skillIds from cache when skill source fails but plugin source succeeds', async () => {
    const pluginPath = path.join(root, 'plugins', 'demo-plugin')
    const pluginRaw = {
      id: 'demo-plugin',
      source: { type: 'local', path: pluginPath },
      features: { server: true },
      state: { status: 'active' }
    }
    mocks.listRegisteredSkills.mockResolvedValue([
      {
        id: 'plugin-skill',
        name: 'Plugin Skill',
        description: 'plugin provided skill',
        autoinvoke: true,
        path: path.join(pluginPath, 'SKILL.md'),
        builtin: false
      }
    ])
    mocks.listOpencodePlugins.mockResolvedValue([pluginRaw])
    mocks.listOpencodeMcpServers.mockResolvedValue([])
    const first = await catalog.refreshRegistryCatalog()
    expect(first.plugins.find((plugin) => plugin.id === 'demo-plugin')?.skillIds).toContain('plugin-skill')

    mocks.listRegisteredSkills.mockRejectedValue(new Error('skill source offline'))
    const failed = await catalog.refreshRegistryCatalog()
    expect(failed.errors.skill).toContain('skill source offline')
    expect(failed.plugins.find((plugin) => plugin.id === 'demo-plugin')?.skillIds).toEqual(['plugin-skill'])
  })

  it('does not let project view failure poison global skill source status and filters unavailable plugin skills', async () => {
    const project = path.join(root, 'catalog-view-project')
    await fs.mkdir(project, { recursive: true })
    const probe = injection.injectionCatalogProbePath()
    const basePlugin = {
      id: 'demo-plugin',
      source: { type: 'local', path: path.join(root, 'plugins', 'demo-plugin') },
      features: { server: true },
      state: { status: 'active' }
    }
    mocks.listRegisteredSkills.mockImplementation(async (directory: string) => {
      const resolved = path.resolve(directory).toLowerCase()
      if (resolved === path.resolve(probe).toLowerCase()) {
        return [
          {
            id: 'opencode',
            name: 'OpenCode',
            description: 'builtin',
            autoinvoke: true,
            path: 'skill://opencode/SKILL.md',
            builtin: true
          },
          {
            id: 'plugin-skill',
            name: 'Plugin Skill',
            description: 'plugin provided skill',
            autoinvoke: true,
            path: path.join(root, 'plugins', 'demo-plugin', 'SKILL.md'),
            builtin: false
          }
        ]
      }
      if (resolved === path.resolve(project).toLowerCase()) throw new Error('project view offline')
      throw new Error(`unexpected location: ${directory}`)
    })
    mocks.listOpencodePlugins.mockResolvedValue([basePlugin])
    mocks.listOpencodeMcpServers.mockResolvedValue([])
    const failedView = await catalog.refreshRegistryCatalog({ viewPath: project })
    expect(failedView.errors.skill).toContain('project view offline')
    const statuses = await injection.readCatalogSourceStatuses()
    expect(statuses.skill?.ok).toBe(true)
    const fresh = await catalog.readRegistrySkillCatalog(catalog.GLOBAL_CATALOG_LOCATION_KEY)
    expect(fresh.find((skill) => skill.id === 'opencode')).toMatchObject({ available: true, stale: false })

    // 不可用（available=0）的同 owner 技能不应继续出现在插件 skillIds。
    const db = await import('../../src/core/db.js')
    const database = await db.getAppDb()
    database
      .prepare(
        `INSERT OR REPLACE INTO registry_skill_cache
           (location_key, skill_id, name, description, path, source_kind, scope, owner_id, owner_label,
            provenance_confidence, autoinvoke, registered, fingerprint, available, first_seen_at, last_seen_at)
         VALUES (?, 'gone-skill', 'Gone', '', ?, 'plugin', 'plugin', 'demo-plugin', 'demo-plugin',
                 'exact', 1, 1, 'fp', 0, ?, ?)`
      )
      .run(catalog.GLOBAL_CATALOG_LOCATION_KEY, path.join(root, 'plugins', 'demo-plugin', 'gone'), Date.now(), Date.now())
    const plugins = await catalog.readRegistryPluginCatalog(catalog.GLOBAL_CATALOG_LOCATION_KEY)
    const demo = plugins.find((plugin) => plugin.id === 'demo-plugin')
    expect(demo?.skillIds).toContain('plugin-skill')
    expect(demo?.skillIds).not.toContain('gone-skill')
  })

  it('keeps per-source caches and marks stale on skill, plugin, and MCP failures independently', async () => {
    const baseWritPlugin = {
      id: 'winged-writ.injection',
      source: { type: 'local', path: path.join(root, 'xdg', 'opencode', 'plugins', 'winged-writ-injection.js') },
      features: { server: true },
      state: { status: 'active' }
    }
    // /api/skill 失败：缓存技能行保留并全部标 stale，其他来源正常。
    mocks.listRegisteredSkills.mockRejectedValue(new Error('skill api offline'))
    mocks.listOpencodePlugins.mockResolvedValue([baseWritPlugin])
    mocks.listOpencodeMcpServers.mockResolvedValue([{ name: 'demo', status: 'connected' }])
    const skillFailed = await catalog.refreshRegistryCatalog()
    expect(skillFailed.errors.skill).toContain('skill api offline')
    expect(skillFailed.skills.length).toBeGreaterThan(0)
    expect(skillFailed.skills.every((skill) => skill.available === false && skill.stale === true)).toBe(true)
    const cachedSkills = await catalog.readRegistrySkillCatalog(catalog.GLOBAL_CATALOG_LOCATION_KEY)
    expect(cachedSkills.every((skill) => skill.stale === true && skill.available === false)).toBe(true)
    let sourceStatus = await injection.readCatalogSourceStatuses()
    expect(sourceStatus.skill?.ok).toBe(false)
    expect(sourceStatus.plugin?.ok).toBe(true)
    expect(sourceStatus.mcp?.ok).toBe(true)

    // /api/plugin 失败：插件缓存行不删除并标 stale，技能仍按成功结果 fresh。
    mocks.listRegisteredSkills.mockResolvedValue([
      { id: 'opencode', name: 'OpenCode', description: 'builtin', autoinvoke: true, path: 'skill://opencode/SKILL.md', builtin: true },
      { id: 'demo:lookup', name: 'Lookup', description: 'mcp skill', autoinvoke: true, path: 'skill://demo/lookup', builtin: false }
    ])
    mocks.listOpencodePlugins.mockRejectedValue(new Error('plugin api offline'))
    const pluginFailed = await catalog.refreshRegistryCatalog()
    expect(pluginFailed.errors.plugin).toContain('plugin api offline')
    expect(pluginFailed.plugins.length).toBeGreaterThan(0)
    expect(pluginFailed.plugins.every((plugin) => plugin.available === false && plugin.stale === true)).toBe(true)
    expect(pluginFailed.skills.every((skill) => skill.stale === false)).toBe(true)
    const cachedPluginsAfterFail = await catalog.readRegistryPluginCatalog(catalog.GLOBAL_CATALOG_LOCATION_KEY)
    expect(cachedPluginsAfterFail.some((plugin) => plugin.id === 'winged-writ.injection' && plugin.stale === true)).toBe(true)

    // /api/mcp 失败：保留上次 MCP 服务器列表缓存并标 stale，不降级已归类 MCP 技能。
    mocks.listOpencodePlugins.mockResolvedValue([baseWritPlugin])
    mocks.listOpencodeMcpServers.mockRejectedValue(new Error('mcp api offline'))
    const mcpFailed = await catalog.refreshRegistryCatalog()
    expect(mcpFailed.errors.mcp).toContain('mcp api offline')
    expect(mcpFailed.mcpServers.map((server) => server.name)).toContain('demo')
    expect(mcpFailed.mcpServers.every((server) => server.available === false && server.stale === true)).toBe(true)
    expect(mcpFailed.skills.find((skill) => skill.id === 'demo:lookup')?.scope).toBe('mcp')
    sourceStatus = await injection.readCatalogSourceStatuses()
    expect(sourceStatus.mcp?.ok).toBe(false)

    // 恢复后清除 stale 与错误状态。
    mocks.listOpencodeMcpServers.mockResolvedValue([{ name: 'demo', status: 'connected' }])
    const recovered = await catalog.refreshRegistryCatalog()
    expect(recovered.errors).toEqual({})
    expect(recovered.mcpServers.every((server) => server.stale === false && server.available === true)).toBe(true)
    expect((await injection.readCatalogSourceStatuses()).mcp?.ok).toBe(true)
    const freshSkills = await catalog.readRegistrySkillCatalog(catalog.GLOBAL_CATALOG_LOCATION_KEY)
    expect(
      freshSkills
        .filter((skill) => skill.id === 'opencode' || skill.id === 'demo:lookup')
        .every((skill) => skill.stale === false && skill.available === true)
    ).toBe(true)
  })
})

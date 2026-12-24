import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

const root = path.join(os.tmpdir(), `writ-mcp-${randomUUID()}`)
const appHome = path.join(root, 'appdata')
const xdgConfig = path.join(root, 'xdg')
const homeDir = path.join(root, 'home')
const emptyBin = path.join(root, 'empty-bin')
fs.mkdirSync(emptyBin, { recursive: true })
process.env.WRIT_HOME = appHome
process.env.XDG_CONFIG_HOME = xdgConfig
process.env.USERPROFILE = homeDir
process.env.HOME = homeDir
process.env.PATH = emptyBin

const mcp = await import('../../src/cli/mcp.js')
const projects = await import('../../src/core/projects.js')
const db = await import('../../src/core/db.js')
const errors = await import('../../src/core/errors.js')

let client: Client
let workspace: string

function parseToolResult(result: unknown): { ok: boolean; data?: unknown; error?: { code: string; message: string } } {
  const content = (result as { content?: Array<{ type: string; text: string }> }).content ?? []
  const text = content.find((item) => item.type === 'text')?.text ?? '{}'
  return JSON.parse(text)
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fsPromises.access(target)
    return true
  } catch {
    return false
  }
}

beforeAll(async () => {
  await fsPromises.mkdir(path.join(xdgConfig, 'opencode', 'skills'), { recursive: true })
  await fsPromises.mkdir(path.join(root, 'workspace'), { recursive: true })
  workspace = path.join(root, 'workspace')

  const server = mcp.createMcpServer()
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  client = new Client({ name: 'writ-mcp-test', version: '0.0.0' })
  await client.connect(clientTransport)
})

afterAll(async () => {
  await client?.close()
  db.closeAppDb()
  await fsPromises.rm(root, { recursive: true, force: true })
})

describe('MCP 工具一致性', () => {
  it('注册 recover_project_operations 与注入相关工具，工具总数为 45', async () => {
    const { tools } = await client.listTools()
    const names = tools.map((tool) => tool.name)
    expect(names).toContain('recover_project_operations')
    expect(names).toContain('list_project_operations')
    expect(names).toContain('get_project_skills')
    expect(names).toContain('verify_project_skills')
    expect(names).toContain('get_injection_status')
    expect(names).toContain('sync_injection')
    expect(names).toContain('get_default_skills')
    expect(names).toContain('set_default_skills')
    expect(names).toContain('set_skill_classification')
    expect(names).not.toContain('remove_injection_plugin')
    expect(names.length).toBe(45)
    const statusTool = tools.find((tool) => tool.name === 'get_injection_status')
    expect(statusTool?.description).toContain('lastErrors')
  })

  it('recover_project_operations 支持全部/按项目恢复并映射 PROJECT_NOT_FOUND', async () => {
    const all = await client.callTool({ name: 'recover_project_operations', arguments: {} })
    expect(all.isError).toBeFalsy()
    expect(parseToolResult(all)).toEqual({ ok: true, data: [] })

    const project = await projects.createProject({
      parentDir: workspace,
      name: 'mcp-demo',
      projectType: 'real'
    })
    const byId = await client.callTool({ name: 'recover_project_operations', arguments: { project: project.id } })
    expect(byId.isError).toBeFalsy()
    expect(parseToolResult(byId)).toEqual({ ok: true, data: [] })

    const byPath = await client.callTool({ name: 'recover_project_operations', arguments: { project: project.path } })
    expect(byPath.isError).toBeFalsy()
    expect(parseToolResult(byPath)).toEqual({ ok: true, data: [] })

    const missing = await client.callTool({
      name: 'recover_project_operations',
      arguments: { project: 'missing-project' }
    })
    expect(missing.isError).toBe(true)
    const parsed = parseToolResult(missing)
    expect(parsed.ok).toBe(false)
    expect(parsed.error?.code).toBe('PROJECT_NOT_FOUND')
  })

  it('get_project_skills 返回 sources、registryPlugins 与 opencodeError 等完整扫描字段', async () => {
    const project = await projects.createProject({
      parentDir: workspace,
      name: 'mcp-skills-demo',
      projectType: 'real'
    })
    const skillDir = path.join(project.path, '.opencode', 'skills', 'mcp-project-skill')
    await fsPromises.mkdir(skillDir, { recursive: true })
    await fsPromises.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: MCP Project Skill\ndescription: 当需要验证 MCP get_project_skills 返回项目技能时使用\n---\n\n# MCP Project Skill\n\nUse it carefully.\n',
      'utf8'
    )
    const result = await client.callTool({ name: 'get_project_skills', arguments: { project: project.id } })
    expect(result.isError).toBeFalsy()
    const parsed = parseToolResult(result) as {
      ok: boolean
      data: {
        project: { id: string }
        skills: Array<{ id: string }>
        sources: unknown[]
        registryPlugins: unknown[]
        opencodeError: unknown
      }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.data.project.id).toBe(project.id)
    expect(parsed.data.skills.some((skill) => skill.id === 'mcp-project-skill')).toBe(true)
    expect(Array.isArray(parsed.data.sources)).toBe(true)
    expect(parsed.data.sources.length).toBeGreaterThan(0)
    expect(Array.isArray(parsed.data.registryPlugins)).toBe(true)
    expect('opencodeError' in parsed.data).toBe(true)
  })

  it('MCP 错误码映射 AppError/已知业务错误，未知错误为 INTERNAL_ERROR', async () => {
    const needsConfirm = await client.callTool({ name: 'delete_skill_backup', arguments: { id: 'any' } })
    expect(needsConfirm.isError).toBe(true)
    expect(parseToolResult(needsConfirm).error?.code).toBe('CONFIRM_REQUIRED')

    const missingSkill = await client.callTool({ name: 'get_skill', arguments: { key: 'missing-key' } })
    expect(missingSkill.isError).toBe(true)
    expect(parseToolResult(missingSkill).error?.code).toBe('SKILL_NOT_FOUND')

    const missingProject = await client.callTool({ name: 'remove_project', arguments: { project: 'nope', confirm: true } })
    expect(missingProject.isError).toBe(true)
    expect(parseToolResult(missingProject).error?.code).toBe('PROJECT_NOT_FOUND')

    const unknown = errors.resolveApiError(new Error('unexpected boom'))
    expect(unknown.status).toBe(500)
    expect(unknown.error.code).toBe('INTERNAL_ERROR')
  })
})

describe('MCP 注入管理与默认技能', () => {
  it('get_injection_status 返回注入状态字段', async () => {
    const result = await client.callTool({ name: 'get_injection_status', arguments: {} })
    expect(result.isError).toBeFalsy()
    const parsed = parseToolResult(result) as { ok: boolean; data: Record<string, unknown> }
    expect(parsed.ok).toBe(true)
    expect(typeof parsed.data.enabled).toBe('boolean')
    expect(typeof parsed.data.pluginInstalled).toBe('boolean')
    expect(typeof parsed.data.pluginPath).toBe('string')
    expect(typeof parsed.data.statePath).toBe('string')
    expect(Array.isArray(parsed.data.defaultSkillIds)).toBe(true)
    expect(Array.isArray(parsed.data.lastErrors)).toBe(true)
  })

  it('sync_injection 修复插件与状态并返回最新状态与迁移结果', async () => {
    const result = await client.callTool({ name: 'sync_injection', arguments: {} })
    expect(result.isError).toBeFalsy()
    const parsed = parseToolResult(result) as {
      ok: boolean
      data: {
        enabled: boolean
        pluginInstalled: boolean
        pluginCurrent: boolean
        stateValid: boolean
        pluginPath: string
        statePath: string
        migration: { migratedProjects: number; cleanedPolicies: number; errors: unknown[] }
      }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.data.enabled).toBe(true)
    expect(parsed.data.pluginInstalled).toBe(true)
    expect(parsed.data.pluginCurrent).toBe(true)
    expect(parsed.data.stateValid).toBe(true)
    expect(parsed.data.migration).toMatchObject({
      migratedProjects: expect.any(Number),
      cleanedPolicies: expect.any(Number),
      errors: expect.any(Array)
    })
    expect(await pathExists(parsed.data.pluginPath)).toBe(true)
    expect(await pathExists(parsed.data.statePath)).toBe(true)
  })

  it('get_default_skills / set_default_skills 读写默认技能配置', async () => {
    const initial = await client.callTool({ name: 'get_default_skills', arguments: {} })
    expect(initial.isError).toBeFalsy()
    const initialParsed = parseToolResult(initial) as {
      ok: boolean
      data: { enabled: boolean; defaultSkillIds: string[] }
    }
    expect(initialParsed.ok).toBe(true)
    expect(typeof initialParsed.data.enabled).toBe('boolean')
    expect(Array.isArray(initialParsed.data.defaultSkillIds)).toBe(true)

    const set = await client.callTool({
      name: 'set_default_skills',
      arguments: { defaultSkillIds: ['alpha', 'beta', 'alpha'] }
    })
    expect(set.isError).toBeFalsy()
    expect(parseToolResult(set)).toEqual({
      ok: true,
      data: { enabled: true, defaultSkillIds: ['alpha', 'beta'] }
    })

    const blank = await client.callTool({
      name: 'set_default_skills',
      arguments: { defaultSkillIds: ['   '] }
    })
    expect(blank.isError).toBe(true)

    const after = await client.callTool({ name: 'get_default_skills', arguments: {} })
    expect(after.isError).toBeFalsy()
    expect(parseToolResult(after)).toEqual({
      ok: true,
      data: { enabled: true, defaultSkillIds: ['alpha', 'beta'] }
    })

    const cleared = await client.callTool({ name: 'set_default_skills', arguments: { defaultSkillIds: [] } })
    expect(cleared.isError).toBeFalsy()
    expect(parseToolResult(cleared)).toEqual({ ok: true, data: { enabled: true, defaultSkillIds: [] } })

    const restored = await client.callTool({
      name: 'set_default_skills',
      arguments: { defaultSkillIds: ['opencode', 'report', 'browser'] }
    })
    expect(restored.isError).toBeFalsy()
    expect(parseToolResult(restored)).toEqual({
      ok: true,
      data: { enabled: true, defaultSkillIds: ['opencode', 'report', 'browser'] }
    })
  })

  it('list_skills 保留来源字段与插件清单，verify_project_skills 返回注入状态新字段', async () => {
    const list = await client.callTool({ name: 'list_skills', arguments: {} })
    expect(list.isError).toBeFalsy()
    const listParsed = parseToolResult(list) as {
      ok: boolean
      data: {
        skills: Array<Record<string, unknown>>
        registryPlugins: unknown[]
        opencodeError: unknown
      }
    }
    expect(listParsed.ok).toBe(true)
    expect(Array.isArray(listParsed.data.skills)).toBe(true)
    expect(Array.isArray(listParsed.data.registryPlugins)).toBe(true)
    if (listParsed.data.skills.length) {
      expect('sourceKind' in listParsed.data.skills[0]).toBe(true)
    }

    const project = await projects.createProject({
      parentDir: workspace,
      name: 'mcp-injection-verify',
      projectType: 'real'
    })
    const synced = await client.callTool({ name: 'sync_injection', arguments: {} })
    expect(synced.isError).toBeFalsy()
    const verify = await client.callTool({
      name: 'verify_project_skills',
      arguments: { project: project.id }
    })
    expect(verify.isError).toBeFalsy()
    const verifyParsed = parseToolResult(verify) as {
      ok: boolean
      data: {
        state: string
        injectedSkillIds?: string[]
        unexpectedVisibleSkillIds?: string[]
        stillVisibleInactiveSkillIds?: string[]
      }
    }
    expect(verifyParsed.ok).toBe(true)
    expect(Array.isArray(verifyParsed.data.injectedSkillIds)).toBe(true)
    expect(Array.isArray(verifyParsed.data.unexpectedVisibleSkillIds)).toBe(true)
    expect(Array.isArray(verifyParsed.data.stillVisibleInactiveSkillIds)).toBe(true)
  })

  it('create_skill 写入分级，set_skill_classification 支持更新/清除，list_skills 返回分类', async () => {
    const created = await client.callTool({
      name: 'create_skill',
      arguments: {
        id: 'mcp-classified',
        name: 'MCP Classified',
        description: '当需要测试 MCP 创建分类时使用。',
        body: '# MCP Classified\n\n## 何时使用\n\n- 测试分类时',
        tier: '器术',
        domains: ['Android', 'android'],
        scenarios: ['设备/生活折腾']
      }
    })
    expect(created.isError).toBeFalsy()
    const createdParsed = parseToolResult(created) as {
      ok: boolean
      data: {
        key: string
        classification?: { tier: string; domains: string[]; scenarios: string[]; origin: string }
      }
    }
    expect(createdParsed.ok).toBe(true)
    expect(createdParsed.data.classification).toMatchObject({
      tier: '器术',
      domains: ['Android'],
      scenarios: ['设备/生活折腾'],
      origin: 'creator'
    })

    const key = createdParsed.data.key
    const listed = await client.callTool({ name: 'list_skills', arguments: { query: 'mcp-classified' } })
    expect(listed.isError).toBeFalsy()
    const listedParsed = parseToolResult(listed) as {
      ok: boolean
      data: { skills: Array<{ id: string; classification?: { tier: string } | null }> }
    }
    expect(listedParsed.ok).toBe(true)
    expect(
      listedParsed.data.skills.find((skill) => skill.id === 'mcp-classified')?.classification?.tier
    ).toBe('器术')

    const got = await client.callTool({ name: 'get_skill', arguments: { key } })
    expect(got.isError).toBeFalsy()
    const gotParsed = parseToolResult(got) as {
      ok: boolean
      data: { classification?: { tier: string; origin: string } }
    }
    expect(gotParsed.data.classification).toMatchObject({ tier: '器术', origin: 'creator' })

    const updated = await client.callTool({
      name: 'set_skill_classification',
      arguments: { key, domains: ['Android', '刷机'] }
    })
    expect(updated.isError).toBeFalsy()
    const updatedParsed = parseToolResult(updated) as {
      ok: boolean
      data: { classification: { tier: string; domains: string[]; origin: string } }
    }
    expect(updatedParsed.data.classification).toMatchObject({
      tier: '器术',
      domains: ['Android', '刷机'],
      origin: 'manual'
    })

    const empty = await client.callTool({ name: 'set_skill_classification', arguments: { key } })
    expect(empty.isError).toBe(true)
    expect(parseToolResult(empty).error?.code).toBe('VALIDATION_ERROR')

    const conflict = await client.callTool({
      name: 'set_skill_classification',
      arguments: { key, clear: true, tier: '道' }
    })
    expect(conflict.isError).toBe(true)
    expect(parseToolResult(conflict).error?.code).toBe('VALIDATION_ERROR')

    const cleared = await client.callTool({
      name: 'set_skill_classification',
      arguments: { key, clear: true }
    })
    expect(cleared.isError).toBeFalsy()
    expect(parseToolResult(cleared)).toEqual({ ok: true, data: { classification: null } })

    const listedAgain = await client.callTool({ name: 'list_skills', arguments: { query: 'mcp-classified' } })
    const againParsed = parseToolResult(listedAgain) as {
      ok: boolean
      data: { skills: Array<{ id: string; classification?: unknown }> }
    }
    expect(
      againParsed.data.skills.find((skill) => skill.id === 'mcp-classified')?.classification
    ).toBeNull()

    const invalid = await client.callTool({
      name: 'create_skill',
      arguments: {
        id: 'mcp-bad-tier',
        name: 'MCP Bad Tier',
        description: '当需要测试非法分级时使用。',
        tier: '道法术'
      }
    })
    expect(invalid.isError).toBe(true)
    expect(parseToolResult(invalid).error?.code).toBe('VALIDATION_ERROR')
  })
})

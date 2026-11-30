import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = path.join(os.tmpdir(), `writ-authoring-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')

const projects = await import('../../src/core/projects')
const authoring = await import('../../src/core/skill-authoring')
const db = await import('../../src/core/db')

const workspace = path.join(root, 'workspace')

beforeAll(async () => {
  await fs.mkdir(workspace, { recursive: true })
})

afterAll(async () => {
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true })
})

describe('skill authoring', () => {
  it('creates a project skill with bundled scripts and activates it', async () => {
    const project = await projects.createProject({
      parentDir: workspace,
      name: 'skill-authoring-demo',
      projectType: 'real'
    })
    // Policy sync queries the local OpenCode API; keep the unit test offline.
    await projects.updateProject(project.id, { syncEnabled: false })
    const result = await authoring.createSkillWithActivation({
      scope: 'project',
      projectPath: project.path,
      id: 'json-check',
      name: 'JSON Check',
      description: '当需要检查 JSON 数据并生成问题时使用；输入文件，输出问题列表。',
      body: [
        '# JSON Check',
        '',
        '## 何时使用',
        '',
        '- 需要检查 JSON 时',
        '',
        '## 工具',
        '',
        '运行 `python scripts/check.py --input examples/input.json`。',
        '字段说明见 `references/schema.md`。'
      ].join('\n'),
      files: [
        { path: 'scripts/check.py', content: 'print("ok")\n' },
        { path: 'references/schema.md', content: '# Schema\n' },
        { path: 'examples/input.json', content: '{}\n' }
      ]
    })

    expect(result.active).toBe(true)
    expect(result.activation).toBe('sync-disabled')
    expect(result.files).toContain('scripts/check.py')
    expect(await fs.stat(path.join(result.path, 'SKILL.md'))).toBeTruthy()
    expect(await fs.stat(path.join(result.path, 'scripts', 'check.py'))).toBeTruthy()
    expect(await fs.stat(path.join(result.path, 'references', 'schema.md'))).toBeTruthy()

    const updated = await projects.getProject(project.id)
    expect(updated?.activeSkillIds).toContain('json-check')

    const validation = await authoring.validateSkill(result.key, { projectPath: project.path })
    expect(validation.ok).toBe(true)
    expect(validation.active).toBe(true)
    expect(validation.activation).toBe('active')
  })

  it('rejects duplicate IDs and path escapes without leaving a partial skill', async () => {
    const list = await projects.listProjects()
    const project = list.find((item) => item.name === 'skill-authoring-demo')
    expect(project).toBeTruthy()
    const base = {
      scope: 'project' as const,
      projectPath: project!.path,
      name: 'Duplicate',
      description: '当需要验证重复技能 ID 和路径安全时使用；不应写入任何文件。',
      body: '# Duplicate\n\n## 何时使用\n\n- 测试时',
      activate: false
    }

    await expect(
      authoring.createSkillWithActivation({ ...base, id: 'json-check' })
    ).rejects.toThrow(/已存在/)

    await expect(
      authoring.createSkillWithActivation({
        ...base,
        id: 'escape-demo',
        files: [{ path: '../outside.txt', content: 'bad' }]
      })
    ).rejects.toThrow()

    const skillsRoot = path.join(project!.path, '.opencode', 'skills')
    expect(await fs.stat(path.join(skillsRoot, 'escape-demo')).catch(() => null)).toBeNull()
  })

  it('does not activate when activate is false', async () => {
    const list = await projects.listProjects()
    const project = list.find((item) => item.name === 'skill-authoring-demo')
    expect(project).toBeTruthy()
    const result = await authoring.createSkillWithActivation({
      scope: 'project',
      projectPath: project!.path,
      id: 'manual-only',
      name: 'Manual Only',
      description: '当需要测试不自动激活的项目技能时使用；只创建文件，不改激活列表。',
      body: '# Manual Only\n\n## 何时使用\n\n- 测试时',
      activate: false
    })
    expect(result.active).toBe(false)
    expect(result.activation).toBe('inactive')
    const after = await projects.getProject(project!.id)
    expect(after?.activeSkillIds).not.toContain('manual-only')
  })
})

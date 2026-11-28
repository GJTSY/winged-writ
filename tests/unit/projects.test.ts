import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const root = path.join(os.tmpdir(), `skilldeck-projects-${randomUUID()}`)
process.env.SKILLDECK_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')

const projects = await import('../../src/core/projects')

const parent = path.join(root, 'workspace')
const existing = path.join(root, 'existing-project')

beforeAll(async () => {
  await fs.mkdir(parent, { recursive: true })
  await fs.mkdir(existing, { recursive: true })
  await fs.writeFile(path.join(existing, 'package.json'), JSON.stringify({ name: 'existing', dependencies: { react: '19' } }), 'utf8')
  await fs.writeFile(path.join(existing, 'README.md'), '# Existing\n\nExisting project summary.\n', 'utf8')
})

afterAll(async () => {
  const db = await import('../../src/core/db')
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true })
})

describe('projects', () => {
  it('creates a project with manifest and intro draft', async () => {
    const project = await projects.createProject({
      parentDir: parent,
      name: 'new-demo',
      projectType: 'real'
    })
    expect(project.name).toBe('new-demo')
    expect(await fs.stat(path.join(project.path, '.skilldeck', 'project.json'))).toBeTruthy()
    expect(await fs.stat(path.join(project.path, '.skilldeck', 'intro.json'))).toBeTruthy()
    const list = await projects.listProjects()
    expect(list.some((item) => item.id === project.id)).toBe(true)
  })

  it('updates active skills and re-reads the manifest', async () => {
    const list = await projects.listProjects()
    const target = list.find((item) => item.name === 'new-demo')!
    const updated = await projects.updateProject(target.id, {
      activeSkillIds: ['alpha', 'beta', 'alpha'],
      includeBuiltins: false
    })
    expect(updated.activeSkillIds).toEqual(['alpha', 'beta'])
    const read = await projects.getProject(target.id)
    expect(read?.includeBuiltins).toBe(false)
  })

  it('imports an existing folder without moving it', async () => {
    const project = await projects.importProject({ path: existing, projectType: 'real' })
    expect(project.path).toBe(path.resolve(existing))
    expect(await fs.stat(path.join(existing, 'package.json'))).toBeTruthy()
    expect(await fs.stat(path.join(existing, '.skilldeck', 'intro.json'))).toBeTruthy()
  })

  it('removes only the registry entry by default', async () => {
    const list = await projects.listProjects()
    const target = list.find((item) => path.resolve(item.path) === path.resolve(existing))!
    const result = await projects.removeProject(target.id, false)
    expect(result.removed).toBe(true)
    expect(await fs.stat(path.join(existing, 'package.json'))).toBeTruthy()
    expect(await fs.stat(path.join(existing, '.skilldeck', 'project.json'))).toBeTruthy()
    const after = await projects.listProjects()
    expect(after.some((item) => item.id === target.id)).toBe(false)
  })
})

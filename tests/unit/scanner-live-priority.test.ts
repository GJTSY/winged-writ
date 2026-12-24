import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  refreshRegistryCatalog: vi.fn()
}))

vi.mock('../../src/core/skill-catalog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/skill-catalog.js')>()
  return {
    ...actual,
    refreshRegistryCatalog: mocks.refreshRegistryCatalog
  }
})

const root = path.join(os.tmpdir(), `writ-scanner-live-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')
process.env.WRIT_SKIP_MIGRATION = '1'

const scanner = await import('../../src/core/scanner.js')
const db = await import('../../src/core/db.js')

afterAll(async () => {
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
})

describe('scanner live project view priority', () => {
  it('keeps a project file skill effective when the project registry selects that file', async () => {
    const project = path.join(root, 'project')
    const skillFile = path.join(project, '.opencode', 'skills', 'alpha', 'SKILL.md')
    await fs.mkdir(path.dirname(skillFile), { recursive: true })
    await fs.writeFile(
      skillFile,
      '---\nname: Project Alpha\ndescription: project file skill\n---\n\n# Project Alpha\n',
      'utf8'
    )
    const now = new Date().toISOString()
    mocks.refreshRegistryCatalog.mockResolvedValue({
      skills: [
        {
          key: 'plugin::runtime::alpha::registry',
          id: 'alpha',
          name: 'Registry Alpha',
          description: 'non-file registry definition',
          scope: 'plugin',
          sourceId: 'plugin:runtime',
          sourceLabel: 'OpenCode 插件/运行时',
          sourcePath: 'skill://alpha',
          skillFilePath: 'skill://alpha',
          editable: false,
          flat: false,
          autoinvoke: true,
          registered: true,
          shadowed: false,
          fileCount: 0,
          size: 0,
          mtime: 0,
          warnings: [],
          sourceKind: 'plugin',
          ownerLabel: 'OpenCode 插件/运行时',
          provenanceConfidence: 'inferred',
          available: true,
          stale: false,
          lastSeenAt: now
        }
      ],
      plugins: [],
      registered: [
        {
          id: 'alpha',
          name: 'Project Alpha',
          description: 'project file skill',
          autoinvoke: true,
          path: skillFile,
          builtin: false
        }
      ],
      mcpServers: [],
      errors: {}
    })

    const result = await scanner.scanSkills({
      projectPath: project,
      includeBuiltins: true,
      queryOpencode: true
    })
    const fileSkill = result.skills.find((skill) => skill.id === 'alpha' && skill.scope === 'project')
    expect(fileSkill).toBeTruthy()
    expect(fileSkill?.shadowed).toBe(false)
    expect(fileSkill?.registered).toBe(true)
    expect(
      result.skills.some(
        (skill) =>
          skill.id === 'alpha' &&
          skill.sourceKind === 'plugin' &&
          skill.scope !== 'project'
      )
    ).toBe(false)
    expect(mocks.refreshRegistryCatalog).toHaveBeenCalledWith(
      expect.objectContaining({ viewPath: project })
    )
  })
})

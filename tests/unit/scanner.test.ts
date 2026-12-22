import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const testRoot = path.join(os.tmpdir(), `writ-scanner-${randomUUID()}`)
process.env.WRIT_HOME = path.join(testRoot, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(testRoot, 'xdg')
process.env.USERPROFILE = path.join(testRoot, 'home')
process.env.HOME = path.join(testRoot, 'home')

const scanner = await import('../../src/core/scanner')
const skills = await import('../../src/core/skills')

const globalSkills = path.join(testRoot, 'xdg', 'opencode', 'skills')
const project = path.join(testRoot, 'project')

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, content, 'utf8')
}

beforeAll(async () => {
  await write(
    path.join(globalSkills, 'alpha', 'SKILL.md'),
    '---\nname: Global Alpha\ndescription: global alpha\n---\n\n# Global Alpha\n'
  )
  await write(path.join(globalSkills, 'alpha', 'scripts', 'run.py'), 'print("global")\n')
  await write(path.join(globalSkills, 'beta.md'), '---\nname: Beta\ndescription: flat beta\n---\n\n# Beta\n')
  await write(
    path.join(globalSkills, 'teams', 'release', 'SKILL.md'),
    '---\nname: Release\ndescription: nested release\n---\n\n# Release\n'
  )
  await write(
    path.join(globalSkills, 'node_modules', 'bad', 'SKILL.md'),
    '---\nname: Bad\ndescription: should be skipped\n---\n'
  )
  await write(
    path.join(globalSkills, '.hidden', 'SKILL.md'),
    '---\nname: Hidden\ndescription: should be skipped\n---\n'
  )
  await write(
    path.join(project, '.opencode', 'skills', 'alpha', 'SKILL.md'),
    '---\nname: Project Alpha\ndescription: project alpha wins\n---\n\n# Project Alpha\n'
  )
  await write(path.join(project, '.opencode', 'skills', 'alpha', 'references', 'notes.md'), '# Notes\n')
})

afterAll(async () => {
  const db = await import('../../src/core/db')
  db.closeAppDb()
  await fs.rm(testRoot, { recursive: true, force: true })
})

describe('skill scanner', () => {
  it('discovers nested and flat skills, skips hidden/node_modules, and resolves shadowing', async () => {
    const result = await scanner.scanSkills({
      projectPath: project,
      includeBuiltins: false,
      queryOpencode: false
    })
    const ids = result.skills.map((skill) => skill.id)
    expect(ids).toContain('alpha')
    expect(ids).toContain('beta')
    expect(ids).toContain('release')
    expect(ids).not.toContain('bad')
    expect(ids).not.toContain('hidden')

    const projectAlpha = result.skills.find((skill) => skill.id === 'alpha' && skill.scope === 'project')
    const globalAlpha = result.skills.find((skill) => skill.id === 'alpha' && skill.scope === 'global')
    expect(projectAlpha?.shadowed).toBe(false)
    expect(globalAlpha?.shadowed).toBe(true)
    expect(projectAlpha?.fileCount).toBe(2)
    expect(result.skills.find((skill) => skill.id === 'beta')?.flat).toBe(true)
  })

  it('reads details and edits meta/body safely', async () => {
    const result = await scanner.scanSkills({
      projectPath: project,
      includeBuiltins: false,
      queryOpencode: false
    })
    const alpha = result.skills.find((skill) => skill.id === 'alpha' && skill.scope === 'project')!
    const detail = await scanner.getSkillDetail(alpha.key, {
      projectPath: project,
      includeBuiltins: false,
      queryOpencode: false
    })
    expect(detail.body).toContain('Project Alpha')
    expect(detail.files.some((file) => file.path === 'references/notes.md')).toBe(true)

    const updated = await skills.updateSkillMeta(
      alpha.key,
      { name: 'Alpha Updated', description: 'updated desc' },
      { projectPath: project, includeBuiltins: false, queryOpencode: false }
    )
    expect(updated.name).toBe('Alpha Updated')
    expect(updated.description).toBe('updated desc')

    await skills.updateSkillBody(
      alpha.key,
      '# New Body\n',
      { projectPath: project, includeBuiltins: false, queryOpencode: false }
    )
    const raw = await fs.readFile(path.join(project, '.opencode', 'skills', 'alpha', 'SKILL.md'), 'utf8')
    expect(raw).toContain('Alpha Updated')
    expect(raw).toContain('# New Body')
  })

  it('maps builtin skill IDs to Chinese titles without changing unknown names', () => {
    expect(scanner.builtinSkillTitle('browser', 'Browser')).toBe('应用内浏览器')
    expect(scanner.builtinSkillTitle('OpenCode', 'OpenCode')).toBe('OpenCode 使用指南')
    expect(scanner.builtinSkillTitle('report', 'Report')).toBe('问题报告')
    expect(scanner.builtinSkillTitle('unknown', 'Unknown')).toBe('Unknown')
  })

  it('uses the effective registry definition for the same id and marks file definitions shadowed', async () => {
    const db = await import('../../src/core/db')
    const database = await db.getAppDb()
    database
      .prepare(
        `INSERT OR REPLACE INTO registry_skill_cache
           (location_key, skill_id, name, description, path, source_kind, scope, owner_id, owner_label,
            provenance_confidence, autoinvoke, registered, fingerprint, available, first_seen_at, last_seen_at)
         VALUES ('global', 'alpha', 'Registry Alpha', 'effective builtin', 'skill://opencode/alpha', 'builtin', 'builtin',
                 'opencode.skill', 'OpenCode 内置技能', 'exact', 0, 1, 'fp', 1, ?, ?)`
      )
      .run(Date.now(), Date.now())
    try {
      const result = await scanner.scanSkills({ projectPath: project, includeBuiltins: true, queryOpencode: false })
      const effective = result.skills.find((skill) => skill.id === 'alpha' && skill.scope === 'builtin')
      expect(effective?.sourceKind).toBe('builtin')
      expect(result.skills.filter((skill) => skill.id === 'alpha' && skill.scope === 'project').every((skill) => skill.shadowed)).toBe(true)
    } finally {
      database.prepare("DELETE FROM registry_skill_cache WHERE location_key = 'global' AND skill_id = 'alpha'").run()
    }
  })

  it('rejects file reads outside the skill directory', async () => {
    const result = await scanner.scanSkills({
      projectPath: project,
      includeBuiltins: false,
      queryOpencode: false
    })
    const alpha = result.skills.find((skill) => skill.id === 'alpha' && skill.scope === 'project')!
    await expect(
      skills.readSkillTextFile(alpha.key, '../../../secret.txt', {
        projectPath: project,
        includeBuiltins: false,
        queryOpencode: false
      })
    ).rejects.toThrow()
  })
})

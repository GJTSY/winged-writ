import { describe, expect, it } from 'vitest'
import type { ActivationPolicyStatement, Project, SkillSummary } from '../../src/shared/types'
import { computeActivationPlan, mergeConfigText } from '../../src/core/activation'

function project(partial: Partial<Project> = {}): Project {
  return {
    schemaVersion: 1,
    id: 'prj_test',
    name: 'Test',
    path: 'D:/tmp/test-project',
    projectType: 'real',
    activeSkillIds: [],
    includeBuiltins: true,
    strictSkills: false,
    syncEnabled: true,
    injectIntro: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...partial
  }
}

function skill(id: string, scope: SkillSummary['scope'] = 'global'): SkillSummary {
  return {
    key: `${scope}::${id}::hash`,
    id,
    name: id,
    description: id,
    scope,
    sourceId: scope === 'builtin' ? 'builtin' : 'global-opencode',
    sourceLabel: scope,
    sourcePath: 'D:/tmp',
    skillFilePath: `D:/tmp/${id}/SKILL.md`,
    editable: scope !== 'builtin',
    flat: false,
    autoinvoke: true,
    registered: true,
    shadowed: false,
    fileCount: 1,
    size: 10,
    mtime: Date.now(),
    warnings: []
  }
}

describe('activation plan', () => {
  const skills = [skill('alpha'), skill('beta'), skill('opencode', 'builtin'), skill('report', 'builtin')]

  it('uses unified injection mode and never emits deny policies', () => {
    const plan = computeActivationPlan(
      project({ activeSkillIds: ['alpha'] }),
      skills,
      'D:/tmp/test-project/.opencode/opencode.json'
    )
    expect(plan.mode).toBe('injection')
    expect(plan.activeSkillIds).toEqual(['alpha'])
    expect(plan.inactiveSkillIds).toEqual(['beta', 'opencode', 'report'])
    expect(plan.policies).toEqual([])
    expect(plan.builtinSkillIds).toEqual(['opencode', 'report'])
  })

  it('treats builtins as ordinary injectable skills', () => {
    const plan = computeActivationPlan(
      project({ activeSkillIds: ['opencode'] }),
      skills,
      'D:/tmp/test-project/.opencode/opencode.json'
    )
    expect(plan.activeSkillIds).toEqual(['opencode'])
    expect(plan.inactiveSkillIds).toEqual(['alpha', 'beta', 'report'])
    expect(plan.policies).toEqual([])
  })

  it('ignores legacy strictSkills and keeps injection mode', () => {
    const plan = computeActivationPlan(
      project({ activeSkillIds: ['alpha'], strictSkills: true }),
      skills,
      'D:/tmp/test-project/.opencode/opencode.json'
    )
    expect(plan.mode).toBe('injection')
    expect(plan.policies).toEqual([])
  })
})

describe('config merge', () => {
  const oldPolicy: ActivationPolicyStatement = { action: 'skill.use', resource: 'old', effect: 'deny' }
  const newPolicy: ActivationPolicyStatement = { action: 'skill.use', resource: 'new', effect: 'deny' }

  it('removes old managed policies, keeps comments and unrelated keys, and appends new policies', () => {
    const before = `{
  // keep this comment
  "$schema": "https://opencode.ai/config.json",
  "model": "opencode-go/hy4-flash-free",
  "policies": [
    { "action": "skill.use", "resource": "old", "effect": "deny" },
    { "action": "provider.use", "resource": "openai", "effect": "allow" }
  ],
  "instructions": ["AGENTS.md", ".writ/PROJECT.md"]
}
`
    const result = mergeConfigText(
      before,
      [oldPolicy],
      ['.writ/PROJECT.md'],
      [newPolicy],
      ['.writ/PROJECT.md'],
      true
    )
    expect(result.text).toContain('// keep this comment')
    expect(result.text).toContain('"model": "opencode-go/hy4-flash-free"')
    expect(result.text).not.toContain('"resource": "old"')
    expect(result.text).toContain('"resource": "new"')
    expect(result.text).toContain('provider.use')
    expect(result.text.match(/\.writ\/PROJECT\.md/g)?.length).toBe(1)
  })

  it('creates a valid config with schema when the target is empty', () => {
    const result = mergeConfigText('', [], [], [newPolicy], ['.writ/PROJECT.md'], false)
    expect(result.text).toContain('$schema')
    expect(result.text).toContain('"policies"')
    expect(result.text).toContain('"instructions"')
    expect(() => JSON.parse(result.text)).not.toThrow()
  })

  it('removes trailing comma when deleting the only managed array element so JSONC stays valid', () => {
    const before = `{
  "policies": [
    { "action": "skill.use", "resource": "old", "effect": "deny" },
  ],
  "instructions": [".writ/PROJECT.md",]
}
`
    const result = mergeConfigText(before, [oldPolicy], ['.writ/PROJECT.md'], [], [], true)
    expect(result.text).not.toContain('[,]')
    expect(() => JSON.parse(result.text.replace(/,\s*\]/g, ']'))).not.toThrow()
    const parsed = JSON.parse(result.text.replace(/,\s*\]/g, ']')) as { policies?: unknown[]; instructions?: unknown[] }
    expect(parsed.policies ?? []).toEqual([])
    expect(parsed.instructions ?? []).toEqual([])
  })

  it('preserves user-authored PROJECT.md instructions not recorded in sidecar', () => {
    const before = `{
  "instructions": ["AGENTS.md", ".writ/PROJECT.md"]
}
`
    const result = mergeConfigText(before, [], [], [], [], true)
    expect(result.text).toContain('AGENTS.md')
    expect(result.text).toContain('.writ/PROJECT.md')
    const removed = mergeConfigText(
      `{
  "instructions": ["AGENTS.md", ".writ/PROJECT.md"]
}
`,
      [],
      ['.writ/PROJECT.md'],
      [],
      [],
      true
    )
    expect(removed.text).toContain('AGENTS.md')
    expect(removed.text).not.toContain('.writ/PROJECT.md')
  })

  it('preserves comments inside policy and instruction arrays', () => {
    const before = `{
  "policies": [
    // user policy comment
    {
      /* user policy field */
      "action": "skill.use",
      "resource": "user",
      "effect": "deny"
    },
    // managed policy comment
    { "action": "skill.use", "resource": "old", "effect": "deny" }
  ],
  "instructions": [
    // keep oc comment
    "AGENTS.md",
    ".writ/PROJECT.md"
  ]
}
`
    const userPolicy: ActivationPolicyStatement = { action: 'skill.use', resource: 'user', effect: 'deny' }
    const result = mergeConfigText(before, [oldPolicy], ['.writ/PROJECT.md'], [newPolicy], ['.writ/PROJECT.md'], true)
    expect(result.text).toContain('// user policy comment')
    expect(result.text).toContain('/* user policy field */')
    expect(result.text).toContain('// keep oc comment')
    expect(result.text).toContain('"resource": "new"')
    expect(result.text).not.toContain('"resource": "old"')
    expect(result.policies).toContainEqual(userPolicy)
    const errors: unknown[] = []
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(errors).toEqual([])
  })
})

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

  it('explicitly denies inactive file skills and leaves builtins alone', () => {
    const plan = computeActivationPlan(
      project({ activeSkillIds: ['alpha'] }),
      skills,
      'D:/tmp/test-project/.opencode/opencode.json'
    )
    expect(plan.mode).toBe('explicit')
    expect(plan.inactiveSkillIds).toEqual(['beta'])
    expect(plan.policies).toEqual([{ action: 'skill.use', resource: 'beta', effect: 'deny' }])
  })

  it('denies builtins when includeBuiltins is false', () => {
    const plan = computeActivationPlan(
      project({ activeSkillIds: [], includeBuiltins: false }),
      skills,
      'D:/tmp/test-project/.opencode/opencode.json'
    )
    expect(plan.inactiveSkillIds).toEqual(['alpha', 'beta', 'opencode', 'report'])
  })

  it('builds strict deny-all then allow-active policies', () => {
    const plan = computeActivationPlan(
      project({ activeSkillIds: ['alpha'], strictSkills: true }),
      skills,
      'D:/tmp/test-project/.opencode/opencode.json'
    )
    expect(plan.mode).toBe('strict')
    expect(plan.policies[0]).toEqual({ action: 'skill.use', resource: '*', effect: 'deny' })
    expect(plan.policies).toContainEqual({ action: 'skill.use', resource: 'alpha', effect: 'allow' })
    expect(plan.policies).toContainEqual({ action: 'skill.use', resource: 'opencode', effect: 'allow' })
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
  "instructions": ["AGENTS.md", ".skilldeck/PROJECT.md"]
}
`
    const result = mergeConfigText(
      before,
      [oldPolicy],
      ['.skilldeck/PROJECT.md'],
      [newPolicy],
      ['.skilldeck/PROJECT.md'],
      true
    )
    expect(result.text).toContain('// keep this comment')
    expect(result.text).toContain('"model": "opencode-go/hy4-flash-free"')
    expect(result.text).not.toContain('"resource": "old"')
    expect(result.text).toContain('"resource": "new"')
    expect(result.text).toContain('provider.use')
    expect(result.text.match(/\.skilldeck\/PROJECT\.md/g)?.length).toBe(1)
  })

  it('creates a valid config with schema when the target is empty', () => {
    const result = mergeConfigText('', [], [], [newPolicy], ['.skilldeck/PROJECT.md'], false)
    expect(result.text).toContain('$schema')
    expect(result.text).toContain('"policies"')
    expect(result.text).toContain('"instructions"')
    expect(() => JSON.parse(result.text)).not.toThrow()
  })
})

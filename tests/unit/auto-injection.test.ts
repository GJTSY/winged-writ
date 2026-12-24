import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

const rootBase = await fs.mkdtemp(path.join(os.tmpdir(), 'writ-auto-rules-'))
process.env.WRIT_HOME = path.join(rootBase, 'appdata')
process.env.WRIT_DB = path.join(rootBase, 'appdata', 'writ.db')
process.env.WRIT_SKIP_MIGRATION = '1'

const { closeAppDb } = await import('../../src/core/db.js')
const { loadAppConfig } = await import('../../src/core/config.js')
const { setDefaultSkillIds } = await import('../../src/core/skill-injection.js')
const authoring = await import('../../src/core/skill-authoring.js')
const projects = await import('../../src/core/projects.js')
const auto = await import('../../src/core/auto-injection.js')

let root: string
let workspace: string
let xdg: string

function sameSet(actual: string[], expected: string[]): boolean {
  return actual.length === expected.length && expected.every((item) => actual.includes(item))
}

async function createGlobalSkill(id: string, tier: string, domains: string[], scenarios: string[] = []): Promise<void> {
  await authoring.createSkillWithActivation({
    scope: 'global',
    id,
    name: id,
    description: `用于验证自动规则的技能 ${id}；返回测试结果。`,
    body: `# ${id}\n\n## 步骤\n\n1. 测试。`,
    tier,
    domains,
    scenarios: scenarios as never,
    activate: false
  })
}

describe('auto injection rules', () => {
  beforeEach(async () => {
    root = path.join(rootBase, randomUUID())
    workspace = path.join(root, 'workspace')
    xdg = path.join(root, 'xdg')
    await fs.mkdir(workspace, { recursive: true })
    await fs.mkdir(xdg, { recursive: true })
    process.env.XDG_CONFIG_HOME = xdg
    process.env.WRIT_DB = path.join(root, 'writ.db')
    closeAppDb()
  })

  afterEach(async () => {
    closeAppDb()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined)
  })

  afterAll(async () => {
    closeAppDb()
    await fs.rm(rootBase, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }).catch(() => undefined)
  })

  it('previews, adds, respects manual removals/exclusions, updates conditions and disables cleanly', async () => {
    await createGlobalSkill('rule-a', '器术', ['移动端'], ['设备/生活折腾'])
    await createGlobalSkill('rule-b', '器', ['数据库'])
    await createGlobalSkill('rule-c', '法', ['软件工程'])
    const before = (await loadAppConfig()).injection.defaultSkillIds
    const baseInput = {
      name: '器类默认注入',
      targetKind: 'default' as const,
      enabled: true,
      conditions: { primary: ['器' as const] }
    }

    const preview = await auto.previewInjectionRule(baseInput)
    expect(preview.rule.enabled).toBe(true)
    expect(preview.matchedSkills.map((skill) => skill.id).sort()).toEqual(['rule-a', 'rule-b'])
    expect(preview.addSkillIds.sort()).toEqual(['rule-a', 'rule-b'])
    expect(preview.removeSkillIds).toEqual([])
    // 预览只读。
    expect(await auto.listInjectionRules()).toEqual([])
    expect((await loadAppConfig()).injection.defaultSkillIds).toEqual(before)

    const saved = await auto.saveInjectionRuleWithApply(baseInput)
    expect(saved.rule).toMatchObject({ name: '器类默认注入', enabled: true, targetKind: 'default' })
    expect(saved.warnings).toEqual([])
    expect(sameSet((await loadAppConfig()).injection.defaultSkillIds, [...before, 'rule-a', 'rule-b'])).toBe(true)
    let rules = await auto.listInjectionRules()
    expect(rules).toHaveLength(1)
    expect(rules[0]?.appliedSkillIds.sort()).toEqual(['rule-a', 'rule-b'])
    const ruleId = saved.rule.id

    // 用户手动移出自动加入项：重算后标记豁免，不再强加回来。
    const current = (await loadAppConfig()).injection.defaultSkillIds
    await setDefaultSkillIds(current.filter((id) => id !== 'rule-a'))
    await auto.reconcileAutoInjectionRules('test-manual-remove')
    let config = await loadAppConfig()
    expect(config.injection.defaultSkillIds).not.toContain('rule-a')
    expect(config.injection.defaultSkillIds).toContain('rule-b')
    rules = await auto.listInjectionRules()
    expect(rules[0]?.excludedSkillIds).toContain('rule-a')
    // 再次重算仍不会加回。
    await auto.reconcileAutoInjectionRules('test-again')
    expect((await loadAppConfig()).injection.defaultSkillIds).not.toContain('rule-a')

    // 用户手动重新加入：清除豁免并记录为非自动加入项。
    await setDefaultSkillIds([...(await loadAppConfig()).injection.defaultSkillIds, 'rule-a'])
    await auto.reconcileAutoInjectionRules('test-manual-add')
    rules = await auto.listInjectionRules()
    expect(rules[0]?.excludedSkillIds).not.toContain('rule-a')
    expect((await loadAppConfig()).injection.defaultSkillIds).toContain('rule-a')

    // 再次手动移出并显式清除豁免：规则重新自动加入。
    await setDefaultSkillIds(
      (await loadAppConfig()).injection.defaultSkillIds.filter((id) => id !== 'rule-a')
    )
    await auto.reconcileAutoInjectionRules('test-manual-remove-2')
    expect((await auto.listInjectionRules())[0]?.excludedSkillIds).toContain('rule-a')
    const reset = await auto.resetInjectionRuleExclusions(ruleId)
    expect(reset.warnings).toEqual([])
    expect((await loadAppConfig()).injection.defaultSkillIds).toContain('rule-a')
    expect((await auto.listInjectionRules())[0]?.excludedSkillIds).toEqual([])

    // 修改条件：不再匹配的自动加入项移除，匹配的新项加入。
    const updated = await auto.saveInjectionRuleWithApply(
      {
        name: '法类默认注入',
        targetKind: 'default',
        enabled: true,
        conditions: { primary: ['法'] }
      },
      ruleId
    )
    expect(updated.rule.id).toBe(ruleId)
    config = await loadAppConfig()
    expect(sameSet(config.injection.defaultSkillIds, [...before, 'rule-c'])).toBe(true)
    expect(config.injection.defaultSkillIds).not.toContain('rule-a')
    expect(config.injection.defaultSkillIds).not.toContain('rule-b')

    // 停用规则：只移除它自动加入的项。
    await auto.saveInjectionRuleWithApply(
      {
        name: '法类默认注入',
        targetKind: 'default',
        enabled: false,
        conditions: { primary: ['法'] }
      },
      ruleId
    )
    expect(sameSet((await loadAppConfig()).injection.defaultSkillIds, before)).toBe(true)
    rules = await auto.listInjectionRules()
    expect(rules[0]?.enabled).toBe(false)
    expect(rules[0]?.appliedSkillIds).toEqual([])
  })

  it('applies project-scoped rules with manual protection and skips sync-disabled projects until enabled', async () => {
    await createGlobalSkill('proj-a', '器术', ['移动端'])
    await createGlobalSkill('proj-b', '器', ['数据库'])
    const project = await projects.createProject({
      parentDir: workspace,
      name: 'auto-rules-project',
      projectType: 'real'
    })
    await projects.updateProject(project.id, { activeSkillIds: [], syncEnabled: true })
    const input = {
      name: '项目自动启用',
      targetKind: 'project' as const,
      targetId: project.id,
      enabled: true,
      conditions: { primary: ['器' as const] }
    }
    const preview = await auto.previewInjectionRule(input)
    expect(preview.addSkillIds.sort()).toEqual(['proj-a', 'proj-b'])
    const saved = await auto.saveInjectionRuleWithApply(input)
    expect(saved.warnings).toEqual([])
    let currentProject = await projects.getProject(project.id)
    expect(sameSet(currentProject?.activeSkillIds ?? [], ['proj-a', 'proj-b'])).toBe(true)
    const ruleId = saved.rule.id

    // 手动移出只保护该项，不影响其他自动加入项。
    await projects.updateProject(project.id, {
      activeSkillIds: (currentProject?.activeSkillIds ?? []).filter((id) => id !== 'proj-a')
    })
    await auto.reconcileAutoInjectionRules('test-project-manual-remove')
    currentProject = await projects.getProject(project.id)
    expect(currentProject?.activeSkillIds).not.toContain('proj-a')
    expect(currentProject?.activeSkillIds).toContain('proj-b')
    expect((await auto.getInjectionRule(ruleId))?.excludedSkillIds).toContain('proj-a')

    // 删除规则：移除自动加入项并清理登记/豁免。
    const removed = await auto.deleteInjectionRuleWithApply(ruleId)
    expect(removed.warnings).toEqual([])
    currentProject = await projects.getProject(project.id)
    expect(currentProject?.activeSkillIds).toEqual([])
    expect(await auto.getInjectionRule(ruleId)).toBeNull()

    // syncEnabled=false 的项目不会被自动修改；启用后重算才应用。
    const disabledProject = await projects.createProject({
      parentDir: workspace,
      name: 'auto-rules-disabled-project',
      projectType: 'real'
    })
    await projects.updateProject(disabledProject.id, { activeSkillIds: [], syncEnabled: false })
    const disabledInput = {
      name: '停用同步项目规则',
      targetKind: 'project' as const,
      targetId: disabledProject.id,
      enabled: true,
      conditions: { primary: ['器' as const] }
    }
    const disabledPreview = await auto.previewInjectionRule(disabledInput)
    expect(disabledPreview.warnings.join('')).toContain('已关闭注入管理同步')
    const savedDisabled = await auto.saveInjectionRuleWithApply(disabledInput)
    expect(savedDisabled.warnings.join('')).toContain('已关闭注入管理同步')
    let disabledCurrent = await projects.getProject(disabledProject.id)
    expect(disabledCurrent?.activeSkillIds).toEqual([])

    await projects.updateProject(disabledProject.id, { syncEnabled: true })
    await auto.reconcileAutoInjectionRules('test-project-enabled')
    disabledCurrent = await projects.getProject(disabledProject.id)
    expect(sameSet(disabledCurrent?.activeSkillIds ?? [], ['proj-a', 'proj-b'])).toBe(true)

    // 条件不匹配后移除自动项；手动加入项保留。
    await projects.updateProject(disabledProject.id, {
      activeSkillIds: [...(disabledCurrent?.activeSkillIds ?? []), 'manual-skill']
    })
    await auto.saveInjectionRuleWithApply(
      {
        name: '停用同步项目规则',
        targetKind: 'project',
        targetId: disabledProject.id,
        enabled: true,
        conditions: { primary: ['法'] }
      },
      savedDisabled.rule.id
    )
    disabledCurrent = await projects.getProject(disabledProject.id)
    expect(disabledCurrent?.activeSkillIds).toEqual(['manual-skill'])
  })

  it('validates rule inputs and preview does not write on invalid conditions', async () => {
    await expect(auto.previewInjectionRule({ name: 'x', targetKind: 'default', enabled: true, conditions: {} })).rejects.toMatchObject(
      { code: 'VALIDATION_ERROR' }
    )
    await expect(
      auto.previewInjectionRule({
        name: 'x',
        targetKind: 'default',
        enabled: true,
        conditions: { primary: ['bad'] }
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    const saved = await auto.saveInjectionRuleWithApply({
      name: '  别名方向规则  ',
      targetKind: 'default',
      enabled: false,
      conditions: { domains: ['Android', '数据库'] }
    })
    expect(saved.rule.conditions.domains).toEqual(['移动端', '数据库'])
    expect(saved.rule.enabled).toBe(false)
    const ruleId = saved.rule.id
    await expect(
      auto.saveInjectionRuleWithApply(
        {
          name: '不能改目标',
          targetKind: 'project',
          targetId: 'whatever',
          enabled: false,
          conditions: { primary: ['道'] }
        },
        ruleId
      )
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' })
  })
})

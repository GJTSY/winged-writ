import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = path.join(os.tmpdir(), `writ-classification-${randomUUID()}`)
const appHome = path.join(root, 'appdata')
const xdgConfig = path.join(root, 'xdg')
const homeDir = path.join(root, 'home')
const workspace = path.join(root, 'workspace')
const emptyBin = path.join(root, 'empty-bin')
fsSync.mkdirSync(emptyBin, { recursive: true })
process.env.WRIT_HOME = appHome
process.env.XDG_CONFIG_HOME = xdgConfig
process.env.USERPROFILE = homeDir
process.env.HOME = homeDir
process.env.PATH = emptyBin

const shared = await import('../../src/shared/skill-classification')
const level = await import('../../src/shared/skill-level')
const db = await import('../../src/core/db')
const projects = await import('../../src/core/projects')
const lifecycle = await import('../../src/core/project-lifecycle')
const authoring = await import('../../src/core/skill-authoring')
const scanner = await import('../../src/core/scanner')
const skillCache = await import('../../src/core/skill-cache')
const skills = await import('../../src/core/skills')
const classificationCore = await import('../../src/core/skill-classification')

function summaryForBuiltin(id: string): import('../../src/shared/types').SkillSummary {
  return {
    key: `builtin::${id}::${id}`,
    id,
    name: 'Browser',
    description: 'Open URL',
    scope: 'builtin',
    sourceId: 'builtin',
    sourceLabel: 'OpenCode 内置技能',
    sourcePath: 'skill://',
    skillFilePath: 'skill://browser',
    editable: false,
    flat: false,
    autoinvoke: true,
    registered: true,
    shadowed: false,
    fileCount: 0,
    size: 0,
    mtime: 0,
    warnings: [],
    sourceKind: 'builtin'
  }
}

beforeAll(async () => {
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(path.join(xdgConfig, 'opencode', 'skills'), { recursive: true })
})

afterAll(async () => {
  db.closeAppDb()
  await fs.rm(root, { recursive: true, force: true })
})

describe('技能分级共享契约与等级纯函数', () => {
  it('校验并规范化分级、方向和场景', () => {
    expect(shared.normalizeSkillTier(' 器术 ')).toBe('器术')
    expect(shared.normalizeSkillTier('器器')).toBe('器')
    expect(shared.normalizeSkillTier('道法')).toBe('道法')
    expect(shared.normalizeSkillTier('道法术')).toBeNull()
    expect(shared.normalizeSkillTier('器x')).toBeNull()
    expect(shared.parseSkillTier('器术')).toEqual({ primary: '器', inner: '术' })
    expect(shared.parseSkillTier('道')).toEqual({ primary: '道' })
    expect(shared.parseSkillTier('bad')).toBeNull()

    expect(shared.normalizeSkillDomains([' Android ', 'android', '数据库', ''])).toEqual({
      ok: true,
      value: ['Android', '数据库']
    })
    expect(shared.normalizeSkillDomains(['a', 'b', 'c', 'd'])).toMatchObject({ ok: false })
    expect(shared.normalizeSkillDomains(['x'.repeat(33)])).toMatchObject({ ok: false })
    expect(shared.normalizeSkillDomains('x')).toMatchObject({ ok: false })

    expect(shared.normalizeSkillScenarios(['设备/生活折腾', '个人/兴趣', '设备/生活折腾'])).toEqual({
      ok: true,
      value: ['设备/生活折腾', '个人/兴趣']
    })
    expect(shared.normalizeSkillScenarios(['未知场景'])).toMatchObject({ ok: false })
    expect(
      shared.normalizeSkillClassificationPatch({ domains: ['x'] }, { requireTier: true })
    ).toMatchObject({ ok: false })
    expect(shared.normalizeSkillClassificationPatch({ tier: '器术', domains: ['Android'] })).toEqual({
      ok: true,
      value: { tier: '器术', domains: ['Android'] }
    })
  })

  it('初版提示词覆盖全部档位、场景与防自夸口径且保持精简', () => {
    const prompt = shared.SKILL_TIER_FIELD_DESCRIPTION
    expect(prompt).toContain('不代表质量或强弱')
    expect(prompt).toContain('等级由累计调用次数另行统计')
    expect(prompt).toContain('按实际适用范围从严')
    expect(prompt).toContain('不确定留空')
    expect(prompt).toContain('Android OTA 降级与 Root')
    for (const char of shared.SKILL_TIER_CHARS) expect(prompt).toContain(char)
    for (const scenario of shared.SKILL_SCENARIOS) {
      expect(shared.SKILL_SCENARIOS_FIELD_DESCRIPTION).toContain(scenario)
    }
    expect(shared.SKILL_CREATE_PROMPT_NOTE).toContain('tier/domains/scenarios')
    expect(prompt.length).toBeLessThan(360)
    expect(shared.SKILL_SCENARIOS_FIELD_DESCRIPTION.length).toBeLessThan(180)
  })

  it('等级只按累计调用次数计算且只升不降', () => {
    expect(level.deriveSkillUsageLevel(-5)).toMatchObject({ calls: 0, label: '未入门' })
    expect(level.deriveSkillUsageLevel(Number.NaN)).toMatchObject({ calls: 0, label: '未入门' })
    expect(level.deriveSkillUsageLevel(0)).toMatchObject({ label: '未入门', nextAt: 1, progress: 0 })
    expect(level.deriveSkillUsageLevel(1)).toMatchObject({ label: '初窥', nextAt: 5, progress: 0 })
    expect(level.deriveSkillUsageLevel(4)).toMatchObject({ label: '初窥', progress: 0.75 })
    expect(level.deriveSkillUsageLevel(5)).toMatchObject({ label: '小成', nextAt: 15, progress: 0 })
    expect(level.deriveSkillUsageLevel(14)).toMatchObject({ label: '小成', progress: 0.9 })
    expect(level.deriveSkillUsageLevel(15)).toMatchObject({ label: '大成', nextAt: 50 })
    expect(level.deriveSkillUsageLevel(49)).toMatchObject({ label: '大成' })
    expect(level.deriveSkillUsageLevel(50)).toMatchObject({ label: '圆满', nextAt: 200 })
    expect(level.deriveSkillUsageLevel(199)).toMatchObject({ label: '圆满' })
    expect(level.deriveSkillUsageLevel(200)).toMatchObject({ label: '化境', progress: 1 })
    expect(level.deriveSkillUsageLevel(99999)).toMatchObject({ label: '化境', progress: 1 })
  })

  it('数据库 v5 → v6 只新增分类表并保留旧数据', async () => {
    const legacyPath = path.join(root, 'legacy-v5.db')
    const raw = new DatabaseSync(legacyPath)
    raw.exec('CREATE TABLE legacy_keep (id INTEGER PRIMARY KEY, note TEXT)')
    raw.exec("INSERT INTO legacy_keep (id, note) VALUES (7, 'kept')")
    raw.exec('PRAGMA user_version = 5')
    raw.close()

    const migrated = await db.openDatabase(legacyPath)
    try {
      const version = Number((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
      expect(version).toBe(6)
      const table = migrated
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'skill_classifications'")
        .get() as { name?: string } | undefined
      expect(table?.name).toBe('skill_classifications')
      const kept = migrated.prepare('SELECT id, note FROM legacy_keep').get() as { id: number; note: string }
      expect(kept).toEqual({ id: 7, note: 'kept' })
    } finally {
      migrated.close()
    }
  })
})

describe('技能分类持久化、创建判定与人工保护', () => {
  it('创建全局技能时写入 creator 分类，支持读取、过期提示且不改 SKILL.md', async () => {
    const created = await authoring.createSkillWithActivation({
      scope: 'global',
      id: 'device-tool',
      name: 'Device Tool',
      description: '当需要操作 Android 设备时使用；返回操作结果。',
      body: '# Device Tool\n\n## 何时使用\n\n- 需要操作 Android 设备时',
      tier: '器术',
      domains: ['Android', '刷机', 'android'],
      scenarios: ['设备/生活折腾', '个人/兴趣']
    })
    expect(created.classification).toMatchObject({
      tier: '器术',
      domains: ['Android', '刷机'],
      scenarios: ['设备/生活折腾', '个人/兴趣'],
      origin: 'creator',
      ruleVersion: 1
    })
    expect(created.classification?.updatedAt).toBeGreaterThan(0)

    const raw = await fs.readFile(path.join(created.path, 'SKILL.md'), 'utf8')
    expect(raw).not.toContain('器术')
    expect(raw).not.toContain('domains')
    expect(raw).not.toContain('scenarios')

    const scan = await scanner.scanSkills({ includeBuiltins: false, queryOpencode: false })
    const scanned = scan.skills.find((skill) => skill.key === created.key)
    expect(scanned?.classification?.tier).toBe('器术')

    const detail = await scanner.getSkillDetail(created.key, { includeBuiltins: false, queryOpencode: false })
    expect(detail.classification?.tier).toBe('器术')
    expect(detail.classification?.stale).toBeUndefined()

    await fs.appendFile(path.join(created.path, 'SKILL.md'), '\n\n补充内容。\n', 'utf8')
    const changed = await scanner.getSkillDetail(created.key, { includeBuiltins: false, queryOpencode: false })
    expect(changed.classification?.tier).toBe('器术')
    expect(changed.classification?.stale).toBe(true)

    const after = await scanner.scanSkills({ includeBuiltins: false, queryOpencode: false })
    expect(after.skills.find((skill) => skill.key === created.key)?.classification?.tier).toBe('器术')
  })

  it('创建未填写分类时为未分档，非法分类在建文件前拒绝', async () => {
    const plain = await authoring.createSkillWithActivation({
      scope: 'global',
      id: 'plain-skill',
      name: 'Plain Skill',
      description: '当需要测试未分档技能时使用。',
      body: '# Plain\n\n## 步骤\n\n1. 测试。'
    })
    expect(plain.classification).toBeUndefined()
    const scan = await scanner.scanSkills({ includeBuiltins: false, queryOpencode: false })
    expect(scan.skills.find((skill) => skill.key === plain.key)?.classification).toBeUndefined()

    await skills.setSkillClassification(plain.key, { tier: '法' })
    const cached = await skillCache.readSkillCache()
    expect(cached.find((skill) => skill.key === plain.key)?.classification).toMatchObject({
      tier: '法',
      origin: 'manual'
    })
    await skills.clearSkillClassification(plain.key)
    const cachedAfterClear = await skillCache.readSkillCache()
    expect(cachedAfterClear.find((skill) => skill.key === plain.key)?.classification).toBeUndefined()

    const base = {
      scope: 'global' as const,
      name: 'Bad Classification',
      description: '当需要测试非法分类时使用。',
      body: '# Bad\n'
    }
    await expect(
      authoring.createSkillWithActivation({ ...base, id: 'bad-tier', tier: '道法术' })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(
      authoring.createSkillWithActivation({ ...base, id: 'bad-domain', tier: '道', domains: ['a', 'b', 'c', 'd'] })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(
      authoring.createSkillWithActivation({ ...base, id: 'bad-scenario', tier: '道', scenarios: ['未知' as never] })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(
      authoring.createSkillWithActivation({ ...base, id: 'missing-tier', domains: ['Android'] })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })

    for (const id of ['bad-tier', 'bad-domain', 'bad-scenario', 'missing-tier']) {
      const exists = await fs
        .access(path.join(xdgConfig, 'opencode', 'skills', id))
        .then(() => true)
        .catch(() => false)
      expect(exists).toBe(false)
    }
  })

  it('项目技能归属稳定、补录不覆盖、人工修改覆盖、清除生效且同 ID 不串项目', async () => {
    const project = await projects.createProject({
      parentDir: workspace,
      name: 'classification-demo',
      projectType: 'real'
    })
    await projects.updateProject(project.id, { syncEnabled: false })
    const secondProject = await projects.createProject({
      parentDir: workspace,
      name: 'classification-demo-two',
      projectType: 'real'
    })
    await projects.updateProject(secondProject.id, { syncEnabled: false })

    const created = await authoring.createSkillWithActivation({
      scope: 'project',
      projectPath: project.path,
      id: 'shared-id',
      name: 'Project Skill',
      description: '当需要测试项目技能分级时使用。',
      body: '# Project Skill\n\n## 步骤\n\n1. 测试。',
      activate: false,
      tier: '术法',
      domains: ['数据库'],
      scenarios: ['生产/团队']
    })
    expect(created.classification).toMatchObject({ tier: '术法', origin: 'creator' })

    const scanProject = await scanner.scanSkills({
      projectPath: project.path,
      includeBuiltins: false,
      queryOpencode: false
    })
    const projectSkill = scanProject.skills.find((skill) => skill.key === created.key)
    expect(projectSkill?.classification?.tier).toBe('术法')

    // backfill 不覆盖已有 creator 记录
    await skills.setSkillClassification(
      created.key,
      { tier: '道' },
      { projectPath: project.path, origin: 'backfill' }
    )
    const afterSkip = await scanner.scanSkills({
      projectPath: project.path,
      includeBuiltins: false,
      queryOpencode: false
    })
    expect(afterSkip.skills.find((skill) => skill.key === created.key)?.classification).toMatchObject({
      tier: '术法',
      origin: 'creator'
    })

    // 人工局部更新只改提供的字段
    const manualPatch = await skills.setSkillClassification(
      created.key,
      { domains: ['数据库', 'SQLite'] },
      { projectPath: project.path }
    )
    expect(manualPatch).toMatchObject({
      tier: '术法',
      domains: ['数据库', 'SQLite'],
      scenarios: ['生产/团队'],
      origin: 'manual'
    })

    // 本项目人工修改后，另一项目同 ID 技能保持未分档
    const other = await authoring.createSkillWithActivation({
      scope: 'project',
      projectPath: secondProject.path,
      id: 'shared-id',
      name: 'Other Project Skill',
      description: '当需要测试另一个项目的同名技能时使用。',
      body: '# Other\n\n## 步骤\n\n1. 测试。',
      activate: false
    })
    expect(other.classification).toBeUndefined()
    const secondScan = await scanner.scanSkills({
      projectPath: secondProject.path,
      includeBuiltins: false,
      queryOpencode: false
    })
    expect(secondScan.skills.find((skill) => skill.key === other.key)?.classification).toBeUndefined()

    // 清除后列表不再残留分类
    await skills.clearSkillClassification(created.key, { projectPath: project.path })
    const cleared = await scanner.scanSkills({
      projectPath: project.path,
      includeBuiltins: false,
      queryOpencode: false
    })
    expect(cleared.skills.find((skill) => skill.key === created.key)?.classification).toBeUndefined()
  })

  it('项目移动/改名后按项目 ID 保留分类', async () => {
    const project = await projects.createProject({
      parentDir: workspace,
      name: 'classification-move',
      projectType: 'real'
    })
    await projects.updateProject(project.id, { syncEnabled: false })
    const created = await authoring.createSkillWithActivation({
      scope: 'project',
      projectPath: project.path,
      id: 'move-skill',
      name: 'Move Skill',
      description: '当需要测试项目移动后的分级保留时使用。',
      body: '# Move Skill\n\n## 步骤\n\n1. 测试。',
      activate: false,
      tier: '道',
      domains: ['规划'],
      scenarios: ['个人/兴趣']
    })
    expect(created.classification?.tier).toBe('道')

    const moved = await lifecycle.moveProject(
      { projectId: project.id, targetParent: workspace, folderName: 'classification-moved' },
      { sync: false }
    )
    expect(moved.project.id).toBe(project.id)
    const scan = await scanner.scanSkills({
      projectPath: moved.project.path,
      includeBuiltins: false,
      queryOpencode: false
    })
    const movedSkill = scan.skills.find((skill) => skill.id === 'move-skill')
    expect(movedSkill?.classification).toMatchObject({
      tier: '道',
      domains: ['规划'],
      scenarios: ['个人/兴趣'],
      origin: 'creator'
    })
  })

  it('补录可写未分档技能，之后不会被再次补录覆盖，人工可以覆盖', async () => {
    const created = await authoring.createSkillWithActivation({
      scope: 'global',
      id: 'legacy-alpha',
      name: 'Legacy Alpha',
      description: '当需要测试旧技能补录时使用。',
      body: '# Legacy Alpha\n\n## 步骤\n\n1. 测试。'
    })
    const backfilled = await skills.setSkillClassification(
      created.key,
      { tier: '法', domains: ['软件工程'], scenarios: ['开源/协作'] },
      { origin: 'backfill' }
    )
    expect(backfilled).toMatchObject({ tier: '法', origin: 'backfill', domains: ['软件工程'] })

    const secondBackfill = await skills.setSkillClassification(
      created.key,
      { tier: '道' },
      { origin: 'backfill' }
    )
    expect(secondBackfill).toMatchObject({ tier: '法', origin: 'backfill' })

    const manual = await skills.setSkillClassification(created.key, { tier: '道' })
    expect(manual).toMatchObject({ tier: '道', origin: 'manual', domains: ['软件工程'] })
  })

  it('拒绝空更新、非法分级/标签/场景，并允许只读内置技能写入分类', async () => {
    const scan = await scanner.scanSkills({ includeBuiltins: false, queryOpencode: false })
    const legacy = scan.skills.find((skill) => skill.id === 'legacy-alpha')!
    await expect(skills.setSkillClassification(legacy.key, {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    })
    await expect(skills.setSkillClassification(legacy.key, { tier: 'x' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    })
    await expect(
      skills.setSkillClassification(legacy.key, { domains: ['a', 'b', 'c', 'd'] })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(
      skills.setSkillClassification(legacy.key, { scenarios: ['未知' as never] })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })

    await classificationCore.setSkillClassificationRecord(
      { ownerKind: 'builtin', ownerId: '', skillId: 'browser' },
      { tier: '器', domains: ['前端'], scenarios: ['个人/兴趣'] },
      { origin: 'manual' }
    )
    const attached = await classificationCore.attachSkillClassifications([summaryForBuiltin('browser')])
    expect(attached[0].classification).toMatchObject({
      tier: '器',
      domains: ['前端'],
      scenarios: ['个人/兴趣'],
      origin: 'manual'
    })
  })
})

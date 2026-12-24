import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

const rootBase = await fs.mkdtemp(path.join(os.tmpdir(), 'writ-transfer-'))
process.env.WRIT_HOME = path.join(rootBase, 'appdata')
process.env.WRIT_DB = path.join(rootBase, 'appdata', 'writ.db')
process.env.WRIT_SKIP_MIGRATION = '1'

const { closeAppDb, getAppDb } = await import('../../src/core/db.js')
const authoring = await import('../../src/core/skill-authoring.js')
const skills = await import('../../src/core/skills.js')
const projects = await import('../../src/core/projects.js')
const scanner = await import('../../src/core/scanner.js')
const transfer = await import('../../src/core/classification-transfer.js')

let root: string
let workspace: string
let xdg: string

describe('classification export/import', () => {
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
    await fs.rm(root, { recursive: true, force: true })
  })

  afterAll(async () => {
    closeAppDb()
    await fs
      .rm(rootBase, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 })
      .catch(() => undefined)
  })

  it('exports portable JSON, imports with default keep-local, detects stale and invalid input', async () => {
    const globalSkill = await authoring.createSkillWithActivation({
      scope: 'global',
      id: 'transfer-a',
      name: 'Transfer A',
      description: '用于验证分类导出导入；返回测试结果。',
      body: '# Transfer A\n\n## 步骤\n\n1. 测试。',
      tier: '器术',
      domains: ['Android', '数据库'],
      scenarios: ['个人/兴趣'],
      activate: false
    })
    const project = await projects.createProject({
      parentDir: workspace,
      name: 'transfer-project',
      projectType: 'real'
    })
    await projects.updateProject(project.id, { syncEnabled: false })
    const projectSkill = await authoring.createSkillWithActivation({
      scope: 'project',
      projectPath: project.path,
      id: 'transfer-p',
      name: 'Transfer P',
      description: '用于验证项目技能分类导出导入；返回测试结果。',
      body: '# Transfer P\n\n## 步骤\n\n1. 测试。',
      tier: '法',
      domains: ['软件工程'],
      scenarios: ['生产/团队'],
      activate: false
    })
    expect(globalSkill.classification).toMatchObject({ domains: ['移动端', '数据库'] })
    expect(projectSkill.classification).toMatchObject({ tier: '法', origin: 'creator' })

    const exportPath = path.join(root, 'classifications.json')
    const exported = await transfer.exportSkillClassifications(exportPath)
    expect(exported).toMatchObject({ path: exportPath, count: 2 })
    const exportText = await fs.readFile(exportPath, 'utf8')
    expect(exportText).not.toContain(workspace)
    expect(exportText).not.toContain(xdg)
    expect(exportText).not.toContain('SKILL.md')
    const exportJson = JSON.parse(exportText) as {
      format: string
      schemaVersion: number
      records: Array<Record<string, unknown>>
    }
    expect(exportJson.format).toBe('writ-skill-classifications')
    expect(exportJson.schemaVersion).toBe(1)
    expect(exportJson.records).toHaveLength(2)
    expect(exportJson.records.find((item) => item.skillId === 'transfer-a')).toMatchObject({
      ownerKind: 'global',
      ownerId: '',
      tier: '器术',
      domains: ['移动端', '数据库'],
      scenarios: ['个人/兴趣'],
      origin: 'creator',
      ruleVersion: 2
    })
    expect(exportJson.records.find((item) => item.skillId === 'transfer-p')).toMatchObject({
      ownerKind: 'project',
      ownerId: project.id,
      tier: '法',
      origin: 'creator'
    })
    await expect(transfer.exportSkillClassifications(exportPath)).rejects.toMatchObject({
      code: 'FILE_EXISTS'
    })
    await expect(transfer.exportSkillClassifications(exportPath, { overwrite: true })).resolves.toMatchObject({
      count: 2
    })

    // 清空分类后导入：默认 keep-local 仍能补回全部空缺。
    await skills.clearSkillClassification(globalSkill.key)
    await skills.clearSkillClassification(projectSkill.key, { projectPath: project.path })
    const previewAdd = await transfer.previewClassificationsImport(exportPath)
    expect(previewAdd).toMatchObject({ dryRun: true, mode: 'keep-local', total: 2, added: 2, overwritten: 0, skipped: 0 })
    expect(previewAdd.unmatched).toEqual([])
    const imported = await transfer.importSkillClassifications(exportPath)
    expect(imported).toMatchObject({ dryRun: false, added: 2, overwritten: 0 })
    const db = await getAppDb()
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM skill_classifications').get() as { c: number }).c
    ).toBe(2)

    // keep-local 不覆盖本地已有；prefer-incoming 显式覆盖。
    await skills.setSkillClassification(globalSkill.key, { tier: '道' })
    const keep = await transfer.importSkillClassifications(exportPath)
    expect(keep).toMatchObject({ added: 0, overwritten: 0, skipped: 2 })
    const keptDetail = await scanner.getSkillDetail(globalSkill.key, { queryOpencode: false })
    expect(keptDetail.classification?.tier).toBe('道')
    const override = await transfer.importSkillClassifications(exportPath, { mode: 'prefer-incoming' })
    expect(override).toMatchObject({ added: 0, overwritten: 1, skipped: 1 })
    const restored = await scanner.getSkillDetail(globalSkill.key, { queryOpencode: false })
    expect(restored.classification?.tier).toBe('器术')

    // 文件内容哈希与本地不一致时提示复核。
    const staleFile = path.join(root, 'stale.json')
    const staleJson = JSON.parse(exportText) as typeof exportJson
    const globalRecord = staleJson.records.find((item) => item.skillId === 'transfer-a')
    if (!globalRecord) throw new Error('missing export record')
    globalRecord.contentHash = '0'.repeat(64)
    await fs.writeFile(staleFile, JSON.stringify(staleJson), 'utf8')
    const stalePreview = await transfer.previewClassificationsImport(staleFile, { mode: 'prefer-incoming' })
    expect(stalePreview.staleContentHash).toBeGreaterThanOrEqual(1)
    expect(stalePreview.changes.some((change) => change.staleContentHash)).toBe(true)

    // 记录级非法与文件级格式非法。
    const invalidFile = path.join(root, 'invalid-record.json')
    const invalidJson = JSON.parse(exportText) as { records: unknown[] }
    invalidJson.records.push({ ownerKind: 'global', ownerId: '', skillId: 'bad', tier: 'NOPE' })
    await fs.writeFile(invalidFile, JSON.stringify(invalidJson), 'utf8')
    const invalidPreview = await transfer.previewClassificationsImport(invalidFile)
    expect(invalidPreview.invalid).toHaveLength(1)
    const badFile = path.join(root, 'bad-format.json')
    await fs.writeFile(badFile, JSON.stringify({ format: 'other', schemaVersion: 1, records: [] }), 'utf8')
    await expect(transfer.previewClassificationsImport(badFile)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(transfer.readClassificationTransferText(path.join(root, 'missing.json'))).rejects.toMatchObject({
      code: 'FILE_NOT_FOUND'
    })
  })

  it('remaps project owners explicitly and reports unmatched records', async () => {
    const sourceProject = await projects.createProject({
      parentDir: workspace,
      name: 'source-project',
      projectType: 'real'
    })
    const targetProject = await projects.createProject({
      parentDir: workspace,
      name: 'target-project',
      projectType: 'real'
    })
    await projects.updateProject(sourceProject.id, { syncEnabled: false })
    await projects.updateProject(targetProject.id, { syncEnabled: false })
    const sourceSkill = await authoring.createSkillWithActivation({
      scope: 'project',
      projectPath: sourceProject.path,
      id: 'same-id',
      name: 'Same ID',
      description: '用于验证项目归属映射；返回测试结果。',
      body: '# Same ID\n\n## 步骤\n\n1. 测试。',
      tier: '术法',
      domains: ['数据库'],
      scenarios: ['生产/团队'],
      activate: false
    })
    const targetSkill = await authoring.createSkillWithActivation({
      scope: 'project',
      projectPath: targetProject.path,
      id: 'same-id',
      name: 'Same ID Target',
      description: '用于验证项目归属映射目标；返回测试结果。',
      body: '# Same ID Target\n\n## 步骤\n\n1. 测试。',
      activate: false
    })
    expect(sourceSkill.classification).toMatchObject({ tier: '术法' })
    expect(targetSkill.classification).toBeUndefined()

    const exportPath = path.join(root, 'project-map.json')
    await transfer.exportSkillClassifications(exportPath)
    await skills.clearSkillClassification(sourceSkill.key, { projectPath: sourceProject.path })

    // 未映射的导入：认证到消失的项目归属时视为未匹配，不按 skillId 模糊匹配。
    const ghostPath = path.join(root, 'ghost-project.json')
    const ghostJson = JSON.parse(await fs.readFile(exportPath, 'utf8')) as {
      records: Array<Record<string, unknown>>
    }
    for (const record of ghostJson.records) record.ownerId = 'missing-project-id'
    await fs.writeFile(ghostPath, JSON.stringify(ghostJson), 'utf8')
    const unmatchedPreview = await transfer.previewClassificationsImport(ghostPath)
    expect(unmatchedPreview.added).toBe(0)
    expect(unmatchedPreview.unmatched.map((item) => item.skillId)).toContain('same-id')

    const mappedPreview = await transfer.previewClassificationsImport(exportPath, {
      projectMap: { [sourceProject.id]: targetProject.id }
    })
    expect(mappedPreview.unmatched).toEqual([])
    expect(mappedPreview.changes).toContainEqual(
      expect.objectContaining({
        ownerKind: 'project',
        ownerId: targetProject.id,
        skillId: 'same-id',
        action: 'add'
      })
    )
    const applied = await transfer.importSkillClassifications(exportPath, {
      projectMap: { [sourceProject.id]: targetProject.id }
    })
    expect(applied.added).toBe(1)
    const targetDetail = await scanner.getSkillDetail(targetSkill.key, {
      projectPath: targetProject.path,
      queryOpencode: false
    })
    expect(targetDetail.classification).toMatchObject({ tier: '术法', domains: ['数据库'], origin: 'creator' })
    const sourceDetail = await scanner.getSkillDetail(sourceSkill.key, {
      projectPath: sourceProject.path,
      queryOpencode: false
    })
    expect(sourceDetail.classification).toBeUndefined()
  })
})

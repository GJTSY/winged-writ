import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { stringify } from 'yaml'
import {
  normalizeSkillClassificationPatch,
  type SkillClassification,
  type SkillClassificationPatch
} from '../shared/skill-classification.js'
import type {
  CreateSkillInput,
  CreateSkillResult,
  SkillDetail,
  SkillFileDraft,
  SkillSummary,
  SkillWarning,
  UpdateSkillMetaInput
} from '../shared/types.js'
import { getSkillMeta, parseSkillDocument, replaceSkillBody, updateSkillFrontmatter } from './frontmatter.js'
import {
  atomicWriteText,
  backupFile,
  ensureDir,
  isProbablyTextFile,
  moveToTrash,
  pathExists,
  readTextFile
} from './fs-utils.js'
import { getOpencodeConfigDir, isSubPath, safeRelativePath, toPosix } from './paths.js'
import {
  isCanonicalDirectory,
  isPathComponentChainCanonical,
  isPathWithinCanonicalRoot,
  pathKey
} from './path-identity.js'
import { scanSkills, type ScanOptions } from './scanner.js'
import { createSkillBackup } from './skill-backup.js'
import { findProjectRegistration, listProjects } from './projects.js'
import { withProjectLock } from './project-lock.js'
import { assertProjectWritable } from './project-recovery-guard.js'
import { ensureInjectionMigrated, withInjectionMigrationBypass } from './skill-injection.js'
import { isKnownBuiltinSkillId } from './builtin-skills.js'
import { hasBlockingIssues, lintSkillContent, lintSkillDraftFile } from './skill-lint.js'
import { AppError } from './errors.js'
import {
  deleteSkillClassificationRecord,
  readSkillFileContentHash,
  resolveSkillClassificationIdentity,
  setSkillClassificationRecord
} from './skill-classification.js'
import { recordSkillMaintenanceEvent } from './skill-maintenance.js'

export interface SkillMutationOptions extends ScanOptions {}

export interface SkillClassificationMutationOptions extends SkillMutationOptions {
  /** 人工/GUI/MCP 修改固定 manual；老技能补录走 backfill，不覆盖已有记录。 */
  origin?: 'manual' | 'backfill'
}

async function resolveSkillForClassification(
  key: string,
  options: SkillMutationOptions
): Promise<SkillSummary> {
  const scan = await scanSkills({
    projectPath: options.projectPath,
    queryOpencode: true,
    includeBuiltins: true
  })
  const exact = scan.skills.find((item) => item.key === key)
  const skill = exact ?? scan.skills.find((item) => item.key.toLowerCase() === key.toLowerCase())
  if (!skill) throw new AppError('SKILL_NOT_FOUND', `Skill not found: ${key}`, 404)
  return skill
}

export async function setSkillClassification(
  key: string,
  input: SkillClassificationPatch,
  options: SkillClassificationMutationOptions = {}
): Promise<SkillClassification> {
  if (input.tier === undefined && input.domains === undefined && input.scenarios === undefined) {
    throw new AppError('VALIDATION_ERROR', '至少提供 tier、domains、scenarios 之一', 400)
  }
  const normalized = normalizeSkillClassificationPatch({
    tier: input.tier,
    domains: input.domains,
    scenarios: input.scenarios
  })
  if (!normalized.ok) throw new AppError('VALIDATION_ERROR', normalized.message, 400)
  const skill = await resolveSkillForClassification(key, options)
  const identity = await resolveSkillClassificationIdentity(skill, { projectPath: options.projectPath })
  if (!identity) {
    throw new AppError('VALIDATION_ERROR', '无法确定技能归属；项目技能请指定 project/projectPath', 400)
  }
  const contentHash = await readSkillFileContentHash(skill.skillFilePath)
  const result = await setSkillClassificationRecord(identity, normalized.value, {
    origin: options.origin ?? 'manual',
    contentHash
  })
  try {
    const { reconcileAutoInjectionRules } = await import('./auto-injection.js')
    await reconcileAutoInjectionRules('classification')
  } catch {
    // 分类已保存；规则重算失败留给下一次触发/显式保存规则时重试。
  }
  return result.classification
}

export async function clearSkillClassification(
  key: string,
  options: SkillMutationOptions = {}
): Promise<boolean> {
  const skill = await resolveSkillForClassification(key, options)
  const identity = await resolveSkillClassificationIdentity(skill, { projectPath: options.projectPath })
  if (!identity) {
    throw new AppError('VALIDATION_ERROR', '无法确定技能归属；项目技能请指定 project/projectPath', 400)
  }
  const cleared = await deleteSkillClassificationRecord(identity)
  if (cleared) {
    try {
      const { reconcileAutoInjectionRules } = await import('./auto-injection.js')
      await reconcileAutoInjectionRules('classification')
    } catch {
      // 同上：best-effort。
    }
  }
  return cleared
}

async function resolveSkill(key: string, options: SkillMutationOptions = {}): Promise<SkillSummary> {
  const scan = await scanSkills({ ...options, queryOpencode: false, includeBuiltins: false })
  const exact = scan.skills.find((item) => item.key === key)
  const skill = exact ?? scan.skills.find((item) => item.key.toLowerCase() === key.toLowerCase())
  if (!skill) throw new Error(`Skill not found: ${key}`)
  if (!skill.editable) throw new Error('该技能是只读的')
  return skill
}

async function resolveSkillProjectId(
  skill: SkillSummary,
  options: SkillMutationOptions
): Promise<string | undefined> {
  const candidates: string[] = []
  if (options.projectPath) candidates.push(options.projectPath)
  try {
    for (const project of await listProjects()) {
      if (isSubPath(project.path, skill.skillFilePath)) candidates.push(project.path)
    }
  } catch {
    // Registry read failure should not hide an explicit projectPath candidate.
  }
  const ordered = [...new Set(candidates)]
    .filter((candidate) => isSubPath(candidate, skill.skillFilePath))
    .sort((a, b) => b.length - a.length)
  for (const candidate of ordered) {
    const registration = await findProjectRegistration(candidate)
    if (registration) return registration.id
  }
  return undefined
}

async function withSkillProjectGuard<T>(
  skill: SkillSummary,
  options: SkillMutationOptions,
  fn: () => Promise<T>
): Promise<T> {
  const projectId = await resolveSkillProjectId(skill, options)
  if (!projectId) return withInjectionMigrationBypass(fn)
  return withProjectLock(projectId, async () => {
    await assertProjectWritable(projectId)
    return withInjectionMigrationBypass(fn)
  })
}

async function assertSafeWritePath(root: string, target: string): Promise<void> {
  if (!isSubPath(root, target)) throw new Error('路径超出技能目录')
  if (!(await isPathWithinCanonicalRoot(root, target))) {
    throw new Error('技能目录经过符号链接或 junction，或目标不在真实技能目录内')
  }
  const relative = path.relative(root, target)
  const parts = relative ? relative.split(path.sep) : []
  let cursor = root
  for (const part of parts) {
    cursor = path.join(cursor, part)
    try {
      const stat = await fs.lstat(cursor)
      if (stat.isSymbolicLink()) throw new Error('不允许写入符号链接路径')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      throw error
    }
  }
}

async function assertSafeSkillFilePath(skill: SkillSummary): Promise<void> {
  const root = path.dirname(skill.skillFilePath)
  await assertSafeWritePath(root, skill.skillFilePath)
}

export async function updateSkillMeta(
  key: string,
  update: UpdateSkillMetaInput,
  options: SkillMutationOptions = {}
): Promise<SkillSummary> {
  await ensureInjectionMigrated()
  const skill = await resolveSkill(key, options)
  return withSkillProjectGuard(skill, options, async () => {
    await assertSafeSkillFilePath(skill)
    const info = await readTextFile(skill.skillFilePath)
    await backupFile(skill.skillFilePath, 'skills', `${skill.sourceId}-${skill.id}`, 'SKILL.md')
    const next = updateSkillFrontmatter(info.text, update)
    await atomicWriteText(skill.skillFilePath, next, { bom: info.bom })
    await recordSkillMaintenanceEvent(skill, 'update', ['SKILL.md'], { projectPath: options.projectPath })
    const scan = await scanSkills({ ...options, queryOpencode: false, includeBuiltins: false })
    const updated = scan.skills.find((item) => item.key.toLowerCase() === key.toLowerCase())
    if (!updated) throw new Error('技能保存后无法重新定位')
    return updated
  })
}

export async function updateSkillBody(
  key: string,
  body: string,
  options: SkillMutationOptions = {}
): Promise<SkillSummary> {
  await ensureInjectionMigrated()
  const skill = await resolveSkill(key, options)
  return withSkillProjectGuard(skill, options, async () => {
    await assertSafeSkillFilePath(skill)
    const info = await readTextFile(skill.skillFilePath)
    await backupFile(skill.skillFilePath, 'skills', `${skill.sourceId}-${skill.id}`, 'SKILL.md')
    await atomicWriteText(skill.skillFilePath, replaceSkillBody(info.text, body), { bom: info.bom })
    await recordSkillMaintenanceEvent(skill, 'update', ['SKILL.md'], { projectPath: options.projectPath })
    const scan = await scanSkills({ ...options, queryOpencode: false, includeBuiltins: false })
    const updated = scan.skills.find((item) => item.key.toLowerCase() === key.toLowerCase())
    if (!updated) throw new Error('技能保存后无法重新定位')
    return updated
  })
}

export async function updateSkillRaw(
  key: string,
  raw: string,
  options: SkillMutationOptions = {}
): Promise<SkillSummary> {
  await ensureInjectionMigrated()
  const skill = await resolveSkill(key, options)
  return withSkillProjectGuard(skill, options, async () => {
    await assertSafeSkillFilePath(skill)
    const info = await readTextFile(skill.skillFilePath)
    await backupFile(skill.skillFilePath, 'skills', `${skill.sourceId}-${skill.id}`, 'SKILL.md')
    await atomicWriteText(skill.skillFilePath, raw, { bom: info.bom })
    await recordSkillMaintenanceEvent(skill, 'update', ['SKILL.md'], { projectPath: options.projectPath })
    const scan = await scanSkills({ ...options, queryOpencode: false, includeBuiltins: false })
    const updated = scan.skills.find((item) => item.key.toLowerCase() === key.toLowerCase())
    if (!updated) throw new Error('技能保存后无法重新定位')
    return updated
  })
}

export async function readSkillTextFile(
  key: string,
  relativePath: string,
  options: SkillMutationOptions = {}
): Promise<{
  content: string
  path: string
  size: number
  mtime: number
  readOnly: boolean
  newline: 'lf' | 'crlf'
  bom: boolean
}> {
  const skill = await resolveSkill(key, options)
  if (skill.flat) {
    if (toPosix(relativePath) !== path.basename(skill.skillFilePath)) {
      throw new Error('单文件技能只能读取自身')
    }
    const info = await readTextFile(skill.skillFilePath)
    return {
      content: info.text,
      path: toPosix(relativePath),
      size: info.size,
      mtime: skill.mtime,
      readOnly: false,
      newline: info.newline,
      bom: info.bom
    }
  }
  const root = path.dirname(skill.skillFilePath)
  const target = path.resolve(root, toPosix(relativePath).replaceAll('/', path.sep))
  await assertSafeWritePath(root, target)
  const stat = await fs.stat(target)
  if (!stat.isFile()) throw new Error('目标不是文件')
  if (!(await isProbablyTextFile(target, path.extname(target).toLowerCase()))) {
    throw new Error('二进制文件无法在文本编辑器中打开')
  }
  const info = await readTextFile(target)
  return {
    content: info.text,
    path: toPosix(relativePath),
    size: info.size,
    mtime: stat.mtimeMs,
    readOnly: false,
    newline: info.newline,
    bom: info.bom
  }
}

export async function writeSkillTextFile(
  key: string,
  relativePath: string,
  content: string,
  options: SkillMutationOptions = {}
): Promise<{ path: string; size: number }> {
  await ensureInjectionMigrated()
  const skill = await resolveSkill(key, options)
  return withSkillProjectGuard(skill, options, async () => {
    if (skill.flat) {
      if (toPosix(relativePath) !== path.basename(skill.skillFilePath)) {
        throw new Error('单文件技能只能修改自身')
      }
      await assertSafeSkillFilePath(skill)
      const info = await readTextFile(skill.skillFilePath)
      await backupFile(skill.skillFilePath, 'skills', `${skill.sourceId}-${skill.id}`, 'SKILL.md')
      await atomicWriteText(skill.skillFilePath, content, { bom: info.bom })
      await recordSkillMaintenanceEvent(skill, 'write_file', [toPosix(relativePath)], {
        projectPath: options.projectPath
      })
      return { path: toPosix(relativePath), size: Buffer.byteLength(content, 'utf8') }
    }
    const root = path.dirname(skill.skillFilePath)
    const target = path.resolve(root, toPosix(relativePath).replaceAll('/', path.sep))
    await assertSafeWritePath(root, target)
    if (await pathExists(target)) {
      await backupFile(target, 'skills', `${skill.sourceId}-${skill.id}`, toPosix(relativePath))
    }
    await atomicWriteText(target, content)
    await recordSkillMaintenanceEvent(skill, 'write_file', [toPosix(relativePath)], {
      projectPath: options.projectPath
    })
    return { path: toPosix(relativePath), size: Buffer.byteLength(content, 'utf8') }
  })
}

export async function createSkillTextFile(
  key: string,
  relativePath: string,
  content = '',
  options: SkillMutationOptions = {}
): Promise<{ path: string }> {
  await ensureInjectionMigrated()
  const skill = await resolveSkill(key, options)
  return withSkillProjectGuard(skill, options, async () => {
    if (skill.flat) throw new Error('单文件技能不能创建附属文件')
    const root = path.dirname(skill.skillFilePath)
    const target = path.resolve(root, toPosix(relativePath).replaceAll('/', path.sep))
    await assertSafeWritePath(root, target)
    if (await pathExists(target)) throw new Error('文件已存在')
    await atomicWriteText(target, content)
    await recordSkillMaintenanceEvent(skill, 'create_file', [toPosix(relativePath)], {
      projectPath: options.projectPath
    })
    return { path: toPosix(relativePath) }
  })
}

export async function deleteSkillTextFile(
  key: string,
  relativePath: string,
  options: SkillMutationOptions = {}
): Promise<{ trashPath: string }> {
  await ensureInjectionMigrated()
  const skill = await resolveSkill(key, options)
  return withSkillProjectGuard(skill, options, async () => {
    if (skill.flat) throw new Error('单文件技能不能删除附属文件')
    const root = path.dirname(skill.skillFilePath)
    const normalized = toPosix(String(relativePath ?? '')).trim()
    if (!normalized || normalized === '.' || normalized === '..') {
      throw new Error('不能删除技能根目录，请使用删除技能')
    }
    const parts = normalized.split('/')
    if (parts.some((part) => !part || part === '.' || part === '..')) {
      throw new Error('文件路径不合法')
    }
    const target = path.resolve(root, normalized.replaceAll('/', path.sep))
    await assertSafeWritePath(root, target)
    if (pathKey(target) === pathKey(root) || pathKey(target) === pathKey(skill.skillFilePath)) {
      throw new Error('不能在这里删除 SKILL.md，请使用删除技能')
    }
    if (!(await pathExists(target))) throw new Error('文件不存在')
    const stat = await fs.lstat(target)
    if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error('目标不是文件')
    const trashPath = await moveToTrash(target, `skill-files/${skill.sourceId}-${skill.id}`)
    await recordSkillMaintenanceEvent(skill, 'delete_file', [normalized], { projectPath: options.projectPath })
    return { trashPath }
  })
}

function defaultBody(name: string, description: string): string {
  return `# ${name}\n\n${description}\n\n## 何时使用\n\n- TODO: 补充何时使用这个技能\n\n## 工作流\n\n1. TODO: 补充具体步骤\n\n## 注意事项\n\n- TODO: 补充注意事项\n`
}

const TEMPLATES: Record<NonNullable<CreateSkillInput['template']>, (name: string, description: string) => string> = {
  blank: defaultBody,
  'code-review': (name, description) => `# ${name}\n\n${description}\n\n## 何时使用\n\n- 需要审查代码改动时\n\n## 审查清单\n\n1. 正确性：边界条件、错误处理、并发\n2. 安全：输入校验、权限、密钥\n3. 性能：明显的 N+1、无界循环、内存\n4. 可维护性：命名、重复、测试\n\n## 输出格式\n\n- 先列阻塞问题，再列建议\n- 每条给出文件路径和行号\n`,
  docs: (name, description) => `# ${name}\n\n${description}\n\n## 何时使用\n\n- 需要编写或更新项目文档时\n\n## 步骤\n\n1. 先读现有文档和代码\n2. 只写可验证的事实\n3. 给出示例和命令\n`,
  data: (name, description) => `# ${name}\n\n${description}\n\n## 何时使用\n\n- 需要处理数据或生成报表时\n\n## 流程\n\n1. 确认数据来源和字段\n2. 先小样本验证\n3. 输出 CSV/JSON 时使用 UTF-8\n`
}

const MAX_DRAFT_FILES = 40
const MAX_DRAFT_FILE_BYTES = 1024 * 1024
const MAX_DRAFT_TOTAL_BYTES = 4 * 1024 * 1024
const RESERVED_DRAFT_SEGMENTS = new Set(['.git', '.writ', '.skilldeck', 'node_modules', '__pycache__'])

interface ValidatedDraftFile {
  path: string
  content: string
  bytes: number
}

function validateDraftFiles(files: SkillFileDraft[] | undefined): ValidatedDraftFile[] {
  const drafts = files ?? []
  if (drafts.length > MAX_DRAFT_FILES) {
    throw new Error(`一次最多创建 ${MAX_DRAFT_FILES} 个附属文件`)
  }
  const seen = new Set<string>()
  const result: ValidatedDraftFile[] = []
  let total = 0

  for (const draft of drafts) {
    if (!draft || typeof draft.path !== 'string' || typeof draft.content !== 'string') {
      throw new Error('files 里的每一项都必须是 { path, content } 文本')
    }
    const relative = safeRelativePath(toPosix(draft.path).trim())
    if (relative === 'SKILL.md' || relative.toLowerCase() === 'skill.md') {
      throw new Error('不要通过 files 写 SKILL.md，请使用 body')
    }
    if (relative === '.') throw new Error('附属文件路径不能为空')
    if (['scripts', 'references', 'examples'].includes(relative.toLowerCase())) {
      throw new Error(`附属文件路径不能占用标准目录：${draft.path}`)
    }
    const parts = relative.split('/')
    if (parts.some((part) => !part || part === '.' || part === '..')) {
      throw new Error(`附属文件路径不安全：${draft.path}`)
    }
    if (parts.some((part) => RESERVED_DRAFT_SEGMENTS.has(part.toLowerCase()))) {
      throw new Error(`附属文件不能写入保留目录：${draft.path}`)
    }
    if (parts[0].startsWith('.')) {
      throw new Error(`附属文件不能写入隐藏目录：${draft.path}`)
    }
    if (relative.length > 240) {
      throw new Error(`附属文件路径过长：${draft.path}`)
    }
    const key = relative.toLowerCase()
    if (seen.has(key)) throw new Error(`附属文件路径重复：${relative}`)
    seen.add(key)

    const bytes = Buffer.byteLength(draft.content, 'utf8')
    if (bytes > MAX_DRAFT_FILE_BYTES) {
      throw new Error(`附属文件超过 1MB：${relative}`)
    }
    total += bytes
    if (total > MAX_DRAFT_TOTAL_BYTES) {
      throw new Error('附属文件总量超过 4MB')
    }

    const issues = lintSkillDraftFile(relative, draft.content)
    if (hasBlockingIssues(issues)) {
      throw new Error(issues.filter((issue) => issue.severity === 'error').map((issue) => issue.message).join('；'))
    }
    result.push({ path: relative, content: draft.content, bytes })
  }

  return result
}

function renderSkillDocument(name: string, description: string, body: string): string {
  const frontmatter = stringify({ name, description }, { lineWidth: 0 }).trimEnd()
  return `---\n${frontmatter}\n---\n\n${body.replace(/\r\n/g, '\n')}`
}

async function removeStaging(staging: string): Promise<void> {
  await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined)
}

export async function createSkill(input: CreateSkillInput): Promise<CreateSkillResult> {
  await ensureInjectionMigrated()
  const id = input.id.trim()
  const name = input.name.trim()
  const description = input.description.trim()
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) {
    throw new Error('技能 ID 建议使用小写 kebab-case，例如 my-skill')
  }
  if (!name || !description) {
    throw new Error('名称和 description 不能为空')
  }

  const root =
    input.scope === 'project'
      ? (() => {
          if (!input.projectPath) throw new Error('项目技能需要项目路径')
          return path.join(input.projectPath, '.opencode', 'skills')
        })()
      : path.join(getOpencodeConfigDir(), 'skills')
  const skillDir = path.join(root, id)
  if (input.scope === 'project' && input.projectPath) {
    if (!(await isPathWithinCanonicalRoot(input.projectPath, skillDir))) {
      throw new Error('项目技能目录经过符号链接或 junction，无法安全创建技能')
    }
  }
  // 全局/兼容根同样必须逐段 canonical：~/.config/opencode/skills 为 junction 时不能写到外部。
  if (!(await isPathComponentChainCanonical(skillDir))) {
    throw new Error('技能目录经过符号链接或 junction，无法安全创建技能')
  }
  if (await pathExists(root)) {
    const rootStat = await fs.lstat(root).catch(() => null)
    if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink() || !(await isCanonicalDirectory(root))) {
      throw new Error('技能目录不是真实目录或经过符号链接/junction，无法安全创建技能')
    }
  }
  if (await pathExists(skillDir)) throw new Error(`技能已存在：${skillDir}`)
  if (isKnownBuiltinSkillId(id)) {
    throw new Error(`技能 ID 已存在：OpenCode 内置技能（${id}）`)
  }

  const existing = await scanSkills({
    projectPath: input.projectPath,
    queryOpencode: false,
    includeBuiltins: true
  })
  const duplicate = existing.skills.find((skill) => skill.id === id)
  if (duplicate) {
    throw new Error(`技能 ID 已存在：${duplicate.scope} / ${duplicate.sourceLabel}（${duplicate.key}）`)
  }

  const drafts = validateDraftFiles(input.files)
  const body = input.body ?? TEMPLATES[input.template ?? 'blank'](name, description)
  const content = renderSkillDocument(name, description, body)
  const draftPaths = ['SKILL.md', ...drafts.map((draft) => draft.path)]
  const preflightWarnings: SkillWarning[] = [
    ...lintSkillContent({
      id,
      name,
      description,
      body,
      files: draftPaths,
      autoinvoke: true
    }),
    ...drafts.flatMap((draft) => lintSkillDraftFile(draft.path, draft.content))
  ]
  if (hasBlockingIssues(preflightWarnings)) {
    throw new Error(
      preflightWarnings
        .filter((issue) => issue.severity === 'error')
        .map((issue) => issue.message)
        .join('；')
    )
  }

  await ensureDir(root)
  const staging = path.join(root, `.writ-skill-${randomUUID()}.tmp`)
  try {
    await ensureDir(staging)
    await atomicWriteText(path.join(staging, 'SKILL.md'), content)
    for (const draft of drafts) {
      const target = path.join(staging, ...draft.path.split('/'))
      await atomicWriteText(target, draft.content)
    }
    await ensureDir(path.join(staging, 'scripts'))
    await ensureDir(path.join(staging, 'references'))
    await ensureDir(path.join(staging, 'examples'))
    await fs.rename(staging, skillDir)
  } catch (error) {
    await removeStaging(staging)
    throw error
  }

  const scan = await scanSkills({ projectPath: input.projectPath, queryOpencode: false, includeBuiltins: false })
  const created = scan.skills.find((item) => item.id === id && item.scope === input.scope)
  if (created) {
    await recordSkillMaintenanceEvent(created, 'create', draftPaths, { projectPath: input.projectPath })
  }
  const warnings = [
    ...new Map(
      [...preflightWarnings, ...(created?.warnings ?? [])].map((warning) => [
        `${warning.code}|${warning.path ?? ''}|${warning.message}`,
        warning
      ])
    ).values()
  ]
  return {
    id,
    path: skillDir,
    key: created?.key ?? `${input.scope === 'project' ? 'project-opencode' : 'global-opencode'}::${id}`,
    scope: input.scope,
    files: draftPaths,
    warnings,
    active: false,
    activation: input.scope === 'project' ? 'inactive' : 'not-applicable'
  }
}

export async function trashSkill(
  key: string,
  options: SkillMutationOptions = {}
): Promise<{ trashPath: string }> {
  await ensureInjectionMigrated()
  const skill = await resolveSkill(key, options)
  let projectId: string | undefined
  if (skill.scope === 'project' || skill.scope === 'compat') {
    const candidates: string[] = []
    if (options.projectPath) candidates.push(options.projectPath)
    try {
      for (const project of await listProjects()) {
        if (!candidates.some((item) => item.toLowerCase() === project.path.toLowerCase())) {
          candidates.push(project.path)
        }
      }
    } catch {
      // 注册表损坏时仍继续按 options.projectPath 尝试。
    }
    const containing = candidates
      .filter((candidate) => isSubPath(candidate, skill.skillFilePath))
      .sort((a, b) => b.length - a.length)
    for (const candidate of containing) {
      const registration = await findProjectRegistration(candidate)
      if (registration) {
        projectId = registration.id
        break
      }
    }
    if (skill.scope === 'project' && !projectId) {
      throw new Error('无法确定项目技能所属项目，已取消删除前备份并中止删除')
    }
  }
  const run = async (): Promise<{ trashPath: string }> => {
    await createSkillBackup({
      scope: projectId ? 'project' : 'global',
      projectId,
      includeCompat: true,
      kind: 'pre-delete',
      note: `删除技能 ${skill.id} 前自动备份`,
      skillKeys: [skill.key]
    })
    const target = skill.flat ? skill.skillFilePath : path.dirname(skill.skillFilePath)
    const trashPath = await moveToTrash(target, `skills/${skill.sourceId}-${skill.id}`)
    return { trashPath }
  }
  if (projectId) {
    return withProjectLock(projectId, async () => {
      await assertProjectWritable(projectId)
      return run()
    })
  }
  return run()
}

export function summarizeFrontmatter(detail: SkillDetail): ReturnType<typeof getSkillMeta> {
  return getSkillMeta(parseSkillDocument(detail.raw), detail.id)
}

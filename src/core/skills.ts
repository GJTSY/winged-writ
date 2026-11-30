import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { stringify } from 'yaml'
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
import { scanSkills, type ScanOptions } from './scanner.js'
import { createSkillBackup } from './skill-backup.js'
import { hasBlockingIssues, lintSkillContent, lintSkillDraftFile } from './skill-lint.js'

export interface SkillMutationOptions extends ScanOptions {}

async function resolveSkill(key: string, options: SkillMutationOptions = {}): Promise<SkillSummary> {
  const scan = await scanSkills({ ...options, queryOpencode: false, includeBuiltins: false })
  const skill = scan.skills.find((item) => item.key === key)
  if (!skill) throw new Error(`Skill not found: ${key}`)
  if (!skill.editable) throw new Error('该技能是只读的')
  return skill
}

async function assertSafeWritePath(root: string, target: string): Promise<void> {
  if (!isSubPath(root, target)) throw new Error('路径超出技能目录')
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

export async function updateSkillMeta(
  key: string,
  update: UpdateSkillMetaInput,
  options: SkillMutationOptions = {}
): Promise<SkillSummary> {
  const skill = await resolveSkill(key, options)
  const info = await readTextFile(skill.skillFilePath)
  await backupFile(skill.skillFilePath, 'skills', `${skill.sourceId}-${skill.id}`, 'SKILL.md')
  const next = updateSkillFrontmatter(info.text, update)
  await atomicWriteText(skill.skillFilePath, next, { bom: info.bom })
  const scan = await scanSkills({ ...options, queryOpencode: false, includeBuiltins: false })
  const updated = scan.skills.find((item) => item.key === key)
  if (!updated) throw new Error('技能保存后无法重新定位')
  return updated
}

export async function updateSkillBody(
  key: string,
  body: string,
  options: SkillMutationOptions = {}
): Promise<SkillSummary> {
  const skill = await resolveSkill(key, options)
  const info = await readTextFile(skill.skillFilePath)
  await backupFile(skill.skillFilePath, 'skills', `${skill.sourceId}-${skill.id}`, 'SKILL.md')
  await atomicWriteText(skill.skillFilePath, replaceSkillBody(info.text, body), { bom: info.bom })
  const scan = await scanSkills({ ...options, queryOpencode: false, includeBuiltins: false })
  const updated = scan.skills.find((item) => item.key === key)
  if (!updated) throw new Error('技能保存后无法重新定位')
  return updated
}

export async function updateSkillRaw(
  key: string,
  raw: string,
  options: SkillMutationOptions = {}
): Promise<SkillSummary> {
  const skill = await resolveSkill(key, options)
  const info = await readTextFile(skill.skillFilePath)
  await backupFile(skill.skillFilePath, 'skills', `${skill.sourceId}-${skill.id}`, 'SKILL.md')
  await atomicWriteText(skill.skillFilePath, raw, { bom: info.bom })
  const scan = await scanSkills({ ...options, queryOpencode: false, includeBuiltins: false })
  const updated = scan.skills.find((item) => item.key === key)
  if (!updated) throw new Error('技能保存后无法重新定位')
  return updated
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
  const skill = await resolveSkill(key, options)
  if (skill.flat) {
    if (toPosix(relativePath) !== path.basename(skill.skillFilePath)) {
      throw new Error('单文件技能只能修改自身')
    }
    const info = await readTextFile(skill.skillFilePath)
    await backupFile(skill.skillFilePath, 'skills', `${skill.sourceId}-${skill.id}`, 'SKILL.md')
    await atomicWriteText(skill.skillFilePath, content, { bom: info.bom })
    return { path: toPosix(relativePath), size: Buffer.byteLength(content, 'utf8') }
  }
  const root = path.dirname(skill.skillFilePath)
  const target = path.resolve(root, toPosix(relativePath).replaceAll('/', path.sep))
  await assertSafeWritePath(root, target)
  if (await pathExists(target)) {
    await backupFile(target, 'skills', `${skill.sourceId}-${skill.id}`, toPosix(relativePath))
  }
  await atomicWriteText(target, content)
  return { path: toPosix(relativePath), size: Buffer.byteLength(content, 'utf8') }
}

export async function createSkillTextFile(
  key: string,
  relativePath: string,
  content = '',
  options: SkillMutationOptions = {}
): Promise<{ path: string }> {
  const skill = await resolveSkill(key, options)
  if (skill.flat) throw new Error('单文件技能不能创建附属文件')
  const root = path.dirname(skill.skillFilePath)
  const target = path.resolve(root, toPosix(relativePath).replaceAll('/', path.sep))
  await assertSafeWritePath(root, target)
  if (await pathExists(target)) throw new Error('文件已存在')
  await atomicWriteText(target, content)
  return { path: toPosix(relativePath) }
}

export async function deleteSkillTextFile(
  key: string,
  relativePath: string,
  options: SkillMutationOptions = {}
): Promise<{ trashPath: string }> {
  const skill = await resolveSkill(key, options)
  if (skill.flat) throw new Error('单文件技能不能删除附属文件')
  const root = path.dirname(skill.skillFilePath)
  const target = path.resolve(root, toPosix(relativePath).replaceAll('/', path.sep))
  await assertSafeWritePath(root, target)
  if (path.resolve(target) === path.resolve(skill.skillFilePath)) {
    throw new Error('不能在这里删除 SKILL.md，请使用删除技能')
  }
  if (!(await pathExists(target))) throw new Error('文件不存在')
  const trashPath = await moveToTrash(target, `skill-files/${skill.sourceId}-${skill.id}`)
  return { trashPath }
}

function defaultBody(name: string, description: string): string {
  return `# ${name}\n\n${description}\n\n## 何时使用\n\n- \n\n## 工作流\n\n1. \n\n## 注意事项\n\n- \n`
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
  if (await pathExists(skillDir)) throw new Error(`技能已存在：${skillDir}`)

  const existing = await scanSkills({
    projectPath: input.projectPath,
    queryOpencode: false,
    includeBuiltins: false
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
  const skill = await resolveSkill(key, options)
  try {
    await createSkillBackup({
      scope: options.projectPath ? 'project' : 'global',
      projectId: options.projectPath,
      includeCompat: true,
      kind: 'pre-delete',
      note: `删除技能 ${skill.id} 前自动备份`
    })
  } catch {
    // A backup failure must not block moving the skill to trash.
  }
  const target = skill.flat ? skill.skillFilePath : path.dirname(skill.skillFilePath)
  const trashPath = await moveToTrash(target, `skills/${skill.sourceId}-${skill.id}`)
  return { trashPath }
}

export function summarizeFrontmatter(detail: SkillDetail): ReturnType<typeof getSkillMeta> {
  return getSkillMeta(parseSkillDocument(detail.raw), detail.id)
}

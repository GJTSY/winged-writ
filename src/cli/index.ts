import fs from 'node:fs/promises'
import path from 'node:path'
import { Command } from 'commander'
import { createTwoFilesPatch } from 'diff'
import { z } from 'zod'
import { emptyIntro, detectProjectIntro } from '../core/intro.js'
import { findProjectRegistration, getProject, listProjects } from '../core/projects.js'
import { getSkillDetail, scanSkills } from '../core/scanner.js'
import {
  clearSkillClassification,
  trashSkill,
  setSkillClassification,
  updateSkillBody,
  updateSkillMeta
} from '../core/skills.js'
import {
  exportSkillClassifications,
  importSkillClassifications
} from '../core/classification-transfer.js'
import { createSkillWithActivation, validateSkill } from '../core/skill-authoring.js'
import {
  applyProjectTypePreset,
  backupDatabase,
  checkDatabase,
  clearUsageHistory,
  cleanProjectTraces,
  createProjectAndPreset,
  createSkillBackup,
  deleteProjectLeftover,
  deleteSkillBackup,
  exportSkillBackup,
  getDatabaseInfo,
  getProjectIntroData,
  getProjectOverview,
  getSkillBackup,
  getSkillUsage,
  getUsageDbInfo,
  getUsageOverview,
  getUsageStatus,
  importProjectAndPreset,
  importSkillBackup,
  listProjectLeftovers,
  listProjectOperations,
  listSkillBackups,
  moveProject,
  previewProject,
  previewProjectCleanup,
  previewProjectMove,
  previewProjectRelocate,
  recoverPendingProjectOperations,
  relocateProject,
  restoreSkillBackup,
  scanUsage,
  setProjectActiveSkills,
  setProjectIntro,
  setProjectSettings,
  syncProject,
  vacuumDatabase,
  verifyProject
} from '../core/services.js'
import { removeProject } from '../core/projects.js'
import type { ActivationStatus, InjectionStatus, Project, ProjectType } from '../shared/types.js'
import { loadAppConfig } from '../core/config.js'
import {
  getInjectionStatus,
  addDefaultSkillIds,
  removeDefaultSkillIds,
  removePluginAndDisable,
  setDefaultSkillIds
} from '../core/skill-injection.js'
import {
  repairInjectionSetup,
  restartOpencodeForInjection
} from '../core/injection-migration.js'
import { getOpencodeStatus } from '../core/opencode.js'
import { getGlobalSkillSources, APP_DATA_DIR, CONFIG_PATH, PROJECTS_PATH } from '../core/paths.js'
import { ensureLegacyDataMigrated } from '../core/legacy-migration.js'
import { toApiError } from '../core/errors.js'
import { getRecentErrors, readRecentErrorsFromLog } from '../main/logger.js'
import { APP_VERSION } from '../shared/version.js'
import { DIAGNOSTIC_ERROR_LIMIT } from '../shared/diagnostics.js'
import { startMcpServer } from './mcp.js'

const VERSION = APP_VERSION

export const MIN_NODE_VERSION = '22.13.0'

export function isSupportedNodeVersion(version = process.versions.node): boolean {
  const current = version
    .split('-')[0]
    .split('.')
    .map((part) => Number.parseInt(part, 10))
  const minimum = [22, 13, 0]
  for (let index = 0; index < 3; index += 1) {
    const value = Number.isFinite(current[index]) ? current[index] : 0
    if (value > minimum[index]) return true
    if (value < minimum[index]) return false
  }
  return true
}

export function assertSupportedNodeVersion(version = process.versions.node): void {
  if (isSupportedNodeVersion(version)) return
  throw new Error(
    `羽书 CLI 需要 Node.js >= ${MIN_NODE_VERSION}（当前 ${version}）。请升级 Node.js 后重试；22.13+ 才内置 node:sqlite 用量数据库支持。`
  )
}

interface EnumSchema<T extends string> {
  options: readonly T[]
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: unknown }
}

export const CliScopeSchema = z.enum(['global', 'project'])
export const CliProjectTypeSchema = z.enum(['real', 'coursework', 'experiment', 'other'])
export const CliTemplateSchema = z.enum(['blank', 'code-review', 'docs', 'data'])
export const CliRestoreTargetSchema = z.enum(['original', 'global', 'project'])
export const CliRestoreConflictSchema = z.enum(['skip', 'overwrite', 'rename'])

export function parseEnumOption<T extends string>(
  label: string,
  raw: string | undefined,
  schema: EnumSchema<T>,
  fallback: T
): T {
  if (raw === undefined) return fallback
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(`${label} 只能是 ${schema.options.join(' | ')}，收到：${raw}`)
  }
  return parsed.data
}

export function isSkillValidationPassed(result: { ok: boolean }): boolean {
  return result.ok
}

export function isVerificationPassed(
  status: Pick<ActivationStatus, 'state'> & {
    staticIssues?: string[]
    missingActiveSkillIds?: string[]
    stillVisibleInactiveSkillIds?: string[]
    unexpectedVisibleSkillIds?: string[]
  }
): boolean {
  if (status.state !== 'synced') return false
  if (status.staticIssues?.length) return false
  if (status.missingActiveSkillIds?.length) return false
  if (status.stillVisibleInactiveSkillIds?.length) return false
  if (status.unexpectedVisibleSkillIds?.length) return false
  return true
}

export async function readRecentLogErrors(limit = DIAGNOSTIC_ERROR_LIMIT): Promise<string[]> {
  return readRecentErrorsFromLog({ maxLines: limit })
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

async function readInputFile(file: string): Promise<string> {
  if (file === '-') {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks).toString('utf8')
  }
  return fs.readFile(file, 'utf8')
}

export async function findAncestorProjectRegistration(startDir = process.cwd()) {
  let dir = path.resolve(startDir)
  while (true) {
    const entry = await findProjectRegistration(dir)
    if (entry) return entry
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

export async function findCurrentProject(startDir = process.cwd()): Promise<Project | null> {
  const entry = await findAncestorProjectRegistration(startDir)
  if (!entry) return null
  return await getProject(entry.id)
}

export async function resolveProjectArg(value?: string, cwd = process.cwd()): Promise<Project> {
  const trimmed = value?.trim()
  if (trimmed) {
    const project = await getProject(trimmed)
    if (!project) throw new Error(`项目不存在：${value}`)
    return project
  }
  const discovered = await findCurrentProject(cwd)
  if (!discovered) throw new Error('当前目录不在羽书项目内；请传入项目 ID 或已导入的项目路径')
  return discovered
}

export async function resolveProjectOptional(value?: string, cwd = process.cwd()): Promise<Project | undefined> {
  const trimmed = value?.trim()
  if (trimmed) return await resolveProjectArg(trimmed, cwd)
  return (await findCurrentProject(cwd)) ?? undefined
}

export async function resolveProjectIdForLifecycle(project?: string, cwd = process.cwd()): Promise<string> {
  const ref = project?.trim()
  if (ref) {
    const entry = await findProjectRegistration(ref)
    if (!entry) throw new Error(`项目不存在：${ref}`)
    return entry.id
  }
  const entry = await findAncestorProjectRegistration(cwd)
  if (!entry) throw new Error('当前目录不在羽书项目内；请传入项目 ID 或已导入的项目路径')
  return entry.id
}

function printSkillsTable(skills: Awaited<ReturnType<typeof scanSkills>>['skills']): void {
  for (const skill of skills) {
    const badges = [
      skill.classification?.tier ? `分级:${skill.classification.tier}` : '',
      skill.scope,
      skill.registered ? '已注册' : '未注册',
      skill.shadowed ? '被覆盖' : '',
      skill.autoinvoke ? '' : '不自动展示',
      skill.warnings.length ? `警告:${skill.warnings.length}` : ''
    ].filter(Boolean)
    console.log(`${skill.id.padEnd(32)} ${skill.name.padEnd(28)} [${badges.join(' | ')}]`)
  }
  console.log(`\n共 ${skills.length} 个技能`)
}

function formatUsageTime(value?: number): string {
  if (!value) return '—'
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).format(new Date(value))
}

function printUsageOverview(overview: Awaited<ReturnType<typeof getUsageOverview>>): void {
  if (!overview.available) {
    console.error(overview.message ?? '用量统计不可用')
    return
  }
  console.log(
    `总调用 ${overview.totals.calls} 次 · 模型 ${overview.totals.modelCalls} · 用户 @ ${overview.totals.userMentions} · 文件触达 ${overview.totals.fileTouches}`
  )
  console.log(`数据源: ${overview.dbPath ?? '—'}（只读）\n`)
  console.log('SKILL ID'.padEnd(34) + 'CALLS'.padStart(7) + 'MODEL'.padStart(7) + 'USER'.padStart(6) + 'FILES'.padStart(7) + '  LAST USED')
  for (const skill of overview.skills) {
    console.log(
      skill.skillId.padEnd(34) +
        String(skill.calls).padStart(7) +
        String(skill.modelCalls).padStart(7) +
        String(skill.userMentions).padStart(6) +
        String(skill.fileTouches).padStart(7) +
        '  ' +
        formatUsageTime(skill.lastUsedAt)
    )
  }
  if (!overview.skills.length) console.log('（没有记录）')
}

function printSkillUsage(result: Awaited<ReturnType<typeof getSkillUsage>>): void {
  if (!result.available) {
    console.error(result.message ?? '用量统计不可用')
    return
  }
  const skill = result.skill
  if (!skill) {
    console.log('（这个技能没有用量记录）')
    return
  }
  console.log(`${skill.name} (${skill.skillId})`)
  console.log(
    `总调用 ${skill.calls} 次 · 模型 ${skill.modelCalls} · 用户 @ ${skill.userMentions} · 文件触达 ${skill.fileTouches}`
  )
  console.log(`最近使用: ${formatUsageTime(skill.lastUsedAt)}\n`)
  if (!skill.files.length) {
    console.log('（没有记录到附属文件访问）')
    return
  }
  console.log('FILE'.padEnd(44) + 'COUNT'.padStart(7) + '  TOOLS')
  for (const file of skill.files) {
    const tools = Object.entries(file.tools)
      .map(([tool, count]) => `${tool}×${count}`)
      .join(' ')
    console.log(`${file.path.padEnd(44)}${String(file.count).padStart(7)}  ${tools}${file.approximate ? ' ≈' : ''}`)
  }
}

function defaultSkillsView(config: Awaited<ReturnType<typeof loadAppConfig>>): {
  enabled: boolean
  defaultSkillIds: string[]
} {
  return { enabled: config.injection.enabled, defaultSkillIds: config.injection.defaultSkillIds }
}

function printDefaultSkills(settings: { enabled: boolean; defaultSkillIds: string[] }): void {
  console.log(`注入管理: ${settings.enabled ? '已启用' : '已关闭'}`)
  console.log(`默认技能: ${settings.defaultSkillIds.length ? settings.defaultSkillIds.join(', ') : '（无）'}`)
}

function printInjectionStatus(status: InjectionStatus): void {
  const pluginState = status.pluginInstalled
    ? status.pluginCurrent
      ? '已安装（当前）'
      : '已安装（版本不一致，请修复）'
    : '未安装'
  console.log(`注入管理: ${status.enabled ? '已启用' : '已关闭'}`)
  console.log(`OpenCode 注入插件: ${pluginState}`)
  console.log(`插件路径: ${status.pluginPath}`)
  console.log(`插件版本: ${status.pluginVersion}`)
  console.log(`注入状态文件: ${status.stateValid ? '有效' : '缺失或无效'}`)
  console.log(`状态路径: ${status.statePath}`)
  if (status.stateRevision) console.log(`状态版本: ${status.stateRevision}`)
  if (status.stateUpdatedAt) console.log(`状态更新时间: ${status.stateUpdatedAt}`)
  console.log(`默认技能: ${status.defaultSkillIds.length ? status.defaultSkillIds.join(', ') : '（无）'}`)
  if (status.catalogUpdatedAt) console.log(`技能目录更新时间: ${status.catalogUpdatedAt}`)
  if (status.loadedPluginVersion) console.log(`已加载插件版本: ${status.loadedPluginVersion}`)
  if (status.runtimePlugin) {
    console.log(
      `运行状态: ${status.runtimePlugin.status}${status.runtimePlugin.error ? `（${status.runtimePlugin.error}）` : ''}`
    )
  }
  if (status.restartRequired) {
    console.log('重启提示: 需要重启 OpenCode 服务加载更新后的注入插件（会中断共享会话与运行中任务）')
    if (status.restartReason) console.log(`重启原因: ${status.restartReason}`)
  }
  if (status.error) console.log(`问题: ${status.error}`)
  if (status.migrationErrors?.length) {
    for (const item of status.migrationErrors) console.log(`迁移错误: ${item}`)
  }
  if (status.catalogSources) {
    for (const [source, entry] of Object.entries(status.catalogSources)) {
      if (entry && entry.ok === false) {
        console.log(`目录来源 ${source} 读取失败: ${entry.error ?? '未知错误'}`)
      }
    }
  }
  if (status.metaErrors?.length) {
    for (const item of status.metaErrors) console.log(`诊断元数据写入/读取失败: ${item}`)
  }
}

const program = new Command()
program
  .name('writ')
  .description('羽书 - OpenCode 技能与项目管理器')
  .version(VERSION)
  .enablePositionalOptions()

const skills = program.command('skills').description('技能相关操作')

skills
  .command('list [project]')
  .description('扫描并列出技能')
  .option('--json', '输出 JSON')
  .action(async (project: string | undefined, options: { json?: boolean }) => {
    const resolved = await resolveProjectOptional(project)
    const scan = await scanSkills({ projectPath: resolved?.path, includeBuiltins: true, queryOpencode: true })
    if (options.json) {
      printJson({ skills: scan.skills, sources: scan.sources, opencodeError: scan.opencodeError })
    } else {
      printSkillsTable(scan.skills)
      if (scan.opencodeError) console.error(`OpenCode: ${scan.opencodeError}`)
    }
  })

skills
  .command('show <key>')
  .description('读取技能详情')
  .option('--project <idOrPath>', '项目 ID 或已登记路径；省略时尝试从当前目录向上发现项目')
  .option('--json', '输出 JSON')
  .action(async (key: string, options: { project?: string; json?: boolean }) => {
    const resolved = await resolveProjectOptional(options.project)
    const detail = await getSkillDetail(key, {
      projectPath: resolved?.path,
      includeBuiltins: true,
      queryOpencode: true
    })
    if (options.json) printJson(detail)
    else {
      console.log(`# ${detail.name} (${detail.id})`)
      console.log(detail.description)
      console.log(`source: ${detail.skillFilePath}`)
      console.log(`files: ${detail.files.length}`)
      console.log('')
      console.log(detail.body)
    }
  })

skills
  .command('update <key>')
  .description('更新技能 frontmatter 或提示词')
  .option('--project <idOrPath>', '项目 ID 或已登记路径；省略时尝试从当前目录向上发现项目')
  .option('--name <name>', '技能显示标题（建议中文），不影响技能 ID')
  .option('--description <text>')
  .option('--autoinvoke <boolean>')
  .option('--body-file <file>', '提示词正文文件，- 表示 stdin')
  .option('--json', '输出 JSON')
  .action(
    async (
      key: string,
      options: {
        project?: string
        name?: string
        description?: string
        autoinvoke?: string
        bodyFile?: string
        json?: boolean
      }
    ) => {
      const resolved = await resolveProjectOptional(options.project)
      const projectPath = resolved?.path
      const meta: Record<string, unknown> = {}
      if (options.name !== undefined) meta.name = options.name
      if (options.description !== undefined) meta.description = options.description
      if (options.autoinvoke !== undefined) meta.autoinvoke = options.autoinvoke === 'true'
      if (options.bodyFile) {
        const body = await readInputFile(options.bodyFile)
        await updateSkillBody(key, body, { projectPath })
      }
      if (Object.keys(meta).length) {
        await updateSkillMeta(key, meta, { projectPath })
      }
      const detail = await getSkillDetail(key, {
        projectPath,
        includeBuiltins: false,
        queryOpencode: false
      })
      if (options.json) printJson(detail)
      else console.log(`已更新 ${detail.id} (${detail.skillFilePath})`)
    }
  )

skills
  .command('trash <key>')
  .description('把技能移入回收站')
  .option('--project <idOrPath>', '项目 ID 或已登记路径；省略时尝试从当前目录向上发现项目')
  .option('--confirm', '确认删除')
  .option('--json', '输出 JSON')
  .action(async (key: string, options: { project?: string; confirm?: boolean; json?: boolean }) => {
    if (!options.confirm) throw new Error('删除技能需要 --confirm')
    const resolved = await resolveProjectOptional(options.project)
    const result = await trashSkill(key, { projectPath: resolved?.path })
    if (options.json) printJson(result)
    else console.log(`已移入回收站：${result.trashPath}`)
  })

skills
  .command('create <id>')
  .description('创建技能')
  .option('--name <name>', '技能显示标题（建议中文），不影响技能 ID')
  .option('--description <text>', 'description')
  .option('--scope <scope>', 'global 或 project', 'global')
  .option('--project <idOrPath>', '项目 ID 或已登记路径；省略时尝试从当前目录向上发现项目')
  .option('--template <template>', 'blank | code-review | docs | data', 'blank')
  .option('--body-file <file>', 'SKILL.md 正文文件，- 表示 stdin')
  .option('--files <file>', '附属文本文件 JSON：[{"path":"scripts/x.py","content":"..."}]')
  .option('--no-activate', '项目技能创建后不自动激活')
  .option('--json', '输出 JSON')
  .action(
    async (
      id: string,
      options: {
        name?: string
        description?: string
        scope?: string
        project?: string
        template?: string
        bodyFile?: string
        files?: string
        activate?: boolean
        json?: boolean
      }
    ) => {
      const scope = parseEnumOption('--scope', options.scope, CliScopeSchema, 'global')
      const template = parseEnumOption('--template', options.template, CliTemplateSchema, 'blank')
      const resolved = await resolveProjectOptional(options.project)
      if (scope === 'project' && !resolved) {
        throw new Error('项目技能需要 --project（或在已登记项目目录内运行）')
      }
      const body = options.bodyFile ? await readInputFile(options.bodyFile) : undefined
      let files: Array<{ path: string; content: string }> | undefined
      if (options.files) {
        const parsed = JSON.parse(await readInputFile(options.files)) as unknown
        if (
          !Array.isArray(parsed) ||
          parsed.some(
            (item) =>
              !item ||
              typeof item !== 'object' ||
              typeof (item as { path?: unknown }).path !== 'string' ||
              typeof (item as { content?: unknown }).content !== 'string'
          )
        ) {
          throw new Error('--files 必须是 [{ "path": string, "content": string }]')
        }
        files = parsed as Array<{ path: string; content: string }>
      }
      const result = await createSkillWithActivation({
        id,
        name: options.name ?? id,
        description: options.description ?? '',
        scope,
        projectPath: resolved?.path,
        template,
        body,
        files,
        activate: options.activate !== false
      })
      if (options.json) printJson(result)
      else {
        console.log(`已创建 ${result.path}`)
        if (result.activation === 'active') console.log(`已激活到项目 ${result.id}`)
        else if (result.activation === 'inactive') console.log('未激活；可在项目中启用')
        else if (result.activation === 'sync-disabled') console.log('已加入项目激活列表；项目未开启注入同步')
        else if (result.activation === 'error') console.log(`激活失败：${result.activationError ?? result.activation}`)
        if (result.warnings.length) {
          console.log(`检查发现 ${result.warnings.length} 个提示：`)
          for (const warning of result.warnings) console.log(`- [${warning.severity ?? 'warning'}] ${warning.message}`)
        }
      }
    }
  )

skills
  .command('validate <key>')
  .description('静态检查技能（不执行脚本）')
  .option('--project <idOrPath>', '项目 ID 或已登记路径；省略时尝试从当前目录向上发现项目')
  .option('--json', '输出 JSON')
  .action(async (key: string, options: { project?: string; json?: boolean }) => {
    const project = await resolveProjectOptional(options.project)
    const result = await validateSkill(key, { projectPath: project?.path })
    if (options.json) printJson(result)
    else {
      console.log(`${result.ok ? '通过' : '有错误'}：${result.skill.name}（${result.skill.id}）`)
      if (result.active !== undefined) console.log(`项目激活：${result.active ? '是' : '否'}`)
      for (const issue of result.issues) {
        console.log(`- [${issue.severity ?? 'warning'}] ${issue.message}`)
      }
      if (!result.issues.length) console.log('未发现问题')
    }
    if (!isSkillValidationPassed(result)) process.exitCode = 1
  })

function splitCsvOption(value?: string): string[] | undefined {
  if (value === undefined) return undefined
  return value
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

skills
  .command('classify <key>')
  .description('写入或清除技能分级与标签（人工修改，不写技能文件）')
  .option('--tier <tier>', '1–2 字分级（道/法/术/器/专）')
  .option('--domains <list>', '方向标签，逗号分隔，最多 3 个')
  .option('--scenarios <list>', '场景标签，逗号分隔')
  .option('--clear', '清除该技能的分级与标签')
  .option('--project <idOrPath>', '项目 ID 或已登记路径；省略时尝试从当前目录向上发现项目')
  .option('--json', '输出 JSON')
  .action(
    async (
      key: string,
      options: {
        tier?: string
        domains?: string
        scenarios?: string
        clear?: boolean
        project?: string
        json?: boolean
      }
    ) => {
      const resolved = await resolveProjectOptional(options.project)
      if (options.clear) {
        if (options.tier !== undefined || options.domains !== undefined || options.scenarios !== undefined) {
          throw new Error('--clear 不能与 --tier/--domains/--scenarios 同时使用')
        }
        const cleared = await clearSkillClassification(key, { projectPath: resolved?.path })
        if (options.json) printJson({ cleared })
        else console.log(cleared ? `已清除 ${key} 的分级与标签` : `${key} 原本未分档`)
        return
      }
      const patch = {
        ...(options.tier !== undefined ? { tier: options.tier } : {}),
        ...(options.domains !== undefined ? { domains: splitCsvOption(options.domains) ?? [] } : {}),
        ...(options.scenarios !== undefined
          ? { scenarios: (splitCsvOption(options.scenarios) ?? []) as never }
          : {})
      }
      const classification = await setSkillClassification(key, patch, { projectPath: resolved?.path })
      if (options.json) printJson({ classification })
      else {
        console.log(
          `已更新 ${key}：分级 ${classification.tier}` +
            `；方向 ${classification.domains.join('、') || '无'}` +
            `；场景 ${classification.scenarios.join('、') || '无'}`
        )
      }
    }
  )

const classificationCommand = skills
  .command('classification')
  .description('技能分类导出与跨机导入')

classificationCommand
  .command('export <file>')
  .description('导出全部分类为 JSON 文件')
  .option('--overwrite', '覆盖已存在的导出文件')
  .option('--json', '输出 JSON')
  .action(async (file: string, options: { overwrite?: boolean; json?: boolean }) => {
    const result = await exportSkillClassifications(file, { overwrite: options.overwrite === true })
    if (options.json) printJson(result)
    else console.log(`已导出 ${result.count} 条分类 → ${result.path}`)
  })

classificationCommand
  .command('import <file>')
  .description('导入分类 JSON 文件（默认只补本地空缺，不覆盖已有分类）')
  .option('--mode <mode>', 'keep-local | prefer-incoming', 'keep-local')
  .option('--project-map <map>', '项目归属映射 old=new，可重复', (value: string, previous: string[]) => [...previous, value], [])
  .option('--dry-run', '只预览，不写入')
  .option('--json', '输出 JSON')
  .action(
    async (
      file: string,
      options: { mode?: string; projectMap?: string[]; dryRun?: boolean; json?: boolean }
    ) => {
      const mode = options.mode === 'prefer-incoming' ? 'prefer-incoming' : 'keep-local'
      if (options.mode !== undefined && options.mode !== 'keep-local' && options.mode !== 'prefer-incoming') {
        throw new Error('--mode 只能是 keep-local 或 prefer-incoming')
      }
      const projectMap: Record<string, string> = {}
      for (const raw of options.projectMap ?? []) {
        const index = raw.indexOf('=')
        if (index <= 0 || index === raw.length - 1) throw new Error(`--project-map 格式应为 old=new：${raw}`)
        projectMap[raw.slice(0, index).trim()] = raw.slice(index + 1).trim()
      }
      const result = await importSkillClassifications(file, {
        mode,
        projectMap,
        dryRun: options.dryRun === true
      })
      if (options.json) printJson(result)
      else {
        console.log(
          `${result.dryRun ? '预览' : '已导入'}：新增 ${result.added} / 覆盖 ${result.overwritten} / 跳过 ${result.skipped}` +
            ` / 内容变更 ${result.staleContentHash} / 未匹配 ${result.unmatched.length} / 非法 ${result.invalid.length}`
        )
        if (result.resultPath) console.log(`文件：${result.resultPath}`)
        for (const issue of result.invalid) console.log(`- 第 ${issue.index + 1} 条无效：${issue.message}`)
        if (result.unmatched.length) {
          console.log(`- 未匹配 ${result.unmatched.length} 条（可用 --project-map 映射项目）`)
        }
      }
    }
  )

const projects = program.command('projects').description('项目相关操作')

projects
  .command('list')
  .description('列出项目')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    const items = await listProjects()
    if (options.json) printJson(items)
    else {
      for (const project of items) {
        console.log(
          `${project.id}  ${project.name}  ${project.path}  [${project.syncState}]  active=${project.activeSkillCount}`
        )
      }
      console.log(`\n共 ${items.length} 个项目`)
    }
  })

projects
  .command('show <idOrPath>')
  .description('读取项目概览')
  .option('--json', '输出 JSON')
  .action(async (idOrPath: string, options: { json?: boolean }) => {
    const overview = await getProjectOverview(idOrPath)
    if (options.json) printJson(overview)
    else {
      console.log(`# ${overview.project.name}`)
      console.log(overview.project.path)
      console.log(`激活技能: ${overview.activeSkillIds.join(', ') || '(无)'}`)
      console.log(`同步状态: ${overview.activation.state}`)
      console.log(overview.intro?.summary || '(还没有项目介绍)')
    }
  })

projects
  .command('import <path>')
  .description('导入现有项目')
  .option('--name <name>')
  .option('--type <type>', 'real | coursework | experiment | other', 'real')
  .option('--json', '输出 JSON')
  .action(async (target: string, options: { name?: string; type?: string; json?: boolean }) => {
    const projectType = parseEnumOption('--type', options.type, CliProjectTypeSchema, 'real')
    const project = await importProjectAndPreset({
      path: target,
      name: options.name,
      projectType
    })
    if (options.json) printJson(project)
    else console.log(`已导入 ${project.name} (${project.id}) -> ${project.path}`)
  })

projects
  .command('create <parentDirOrName> [name]')
  .description('新建项目：writ projects create <parentDir> <name>；只给一个参数时视为项目名并使用默认根目录')
  .option('--type <type>', 'real | coursework | experiment | other', 'real')
  .option('--json', '输出 JSON')
  .action(async (parentDirOrName: string, nameArg: string | undefined, options: { type?: string; json?: boolean }) => {
    const projectType = parseEnumOption('--type', options.type, CliProjectTypeSchema, 'real')
    const parentDir = nameArg ? parentDirOrName : undefined
    const name = nameArg ?? parentDirOrName
    const project = await createProjectAndPreset({
      parentDir,
      name,
      projectType
    })
    if (options.json) printJson(project)
    else console.log(`已创建 ${project.name} (${project.id}) -> ${project.path}`)
  })

projects
  .command('update [project]')
  .description('更新项目设置')
  .option('--name <name>')
  .option('--type <type>', 'real | coursework | experiment | other')
  .option('--include-builtins <boolean>', '（已废弃，兼容保留）内置技能开关；内置技能现在也是普通激活 ID')
  .option('--strict <boolean>', '（已废弃，兼容保留）严格模式')
  .option('--sync <boolean>')
  .option('--inject-intro <boolean>')
  .option('--sync-intro-title', '改名时同时更新项目介绍标题（需要 --name）')
  .option('--json', '输出 JSON')
  .action(
    async (
      project: string | undefined,
      options: {
        name?: string
        type?: string
        includeBuiltins?: string
        strict?: string
        sync?: string
        injectIntro?: string
        syncIntroTitle?: boolean
        json?: boolean
      }
    ) => {
      const projectType =
        options.type === undefined
          ? undefined
          : parseEnumOption('--type', options.type, CliProjectTypeSchema, 'real')
      const resolved = await resolveProjectArg(project)
      const patch: {
        name?: string
        syncIntroTitle?: boolean
        projectType?: ProjectType
        includeBuiltins?: boolean
        strictSkills?: boolean
        syncEnabled?: boolean
        injectIntro?: boolean
      } = {}
      if (options.name !== undefined) patch.name = options.name
      if (options.syncIntroTitle) patch.syncIntroTitle = true
      if (projectType !== undefined) patch.projectType = projectType
      if (options.includeBuiltins !== undefined) patch.includeBuiltins = options.includeBuiltins === 'true'
      if (options.strict !== undefined) patch.strictSkills = options.strict === 'true'
      if (options.sync !== undefined) patch.syncEnabled = options.sync === 'true'
      if (options.injectIntro !== undefined) patch.injectIntro = options.injectIntro === 'true'
      if (!Object.keys(patch).length) throw new Error('没有要更新的字段')
      const updated = await setProjectSettings(resolved.id, patch)
      if (options.json) printJson(updated)
      else console.log(`已更新项目 ${updated.name}`)
    }
  )

projects
  .command('remove [project]')
  .description('从羽书移除项目（保留源码、.writ 与 OpenCode 配置）')
  .option('--delete-metadata', '（兼容旧用法）改为执行“清理羽书痕迹”')
  .option('--confirm', '确认移除')
  .option('--json', '输出 JSON')
  .action(
    async (
      project: string | undefined,
      options: { deleteMetadata?: boolean; confirm?: boolean; json?: boolean }
    ) => {
      if (!options.confirm) throw new Error('移除项目需要 --confirm')
      const projectId = await resolveProjectIdForLifecycle(project)
      const result = options.deleteMetadata
        ? await cleanProjectTraces(projectId)
        : await removeProject(projectId, false)
      if (!result.removed) throw new Error(`项目不存在：${project ?? projectId}`)
      if (options.json) printJson(result)
      else console.log(`已从项目列表移除 ${result.name ?? result.id ?? ''}`.trim())
    }
  )

projects
  .command('move [project]')
  .description('移动或重命名项目目录（支持同卷与跨盘）')
  .option('--to <parentDir>', '目标父目录（必填）')
  .option('--folder-name <name>', '目标文件夹名（默认沿用当前文件夹名）')
  .option('--dry-run', '只输出预检结果')
  .option('--confirm', '确认执行移动')
  .option('--no-sync', '移动后不重新同步 OpenCode 配置')
  .option('--json', '输出 JSON')
  .action(
    async (
      project: string | undefined,
      options: {
        to?: string
        folderName?: string
        dryRun?: boolean
        confirm?: boolean
        sync?: boolean
        json?: boolean
      }
    ) => {
      if (!options.to?.trim()) throw new Error('需要 --to <parentDir>')
      const projectId = await resolveProjectIdForLifecycle(project)
      const entry = await findProjectRegistration(projectId)
      if (!entry) throw new Error(`项目不存在：${project ?? process.cwd()}`)
      const folderName = options.folderName?.trim() || path.basename(entry.path)
      const input = { projectId: entry.id, targetParent: options.to, folderName }
      const preview = await previewProjectMove(input)
      if (options.dryRun) {
        if (options.json) printJson(preview)
        else {
          console.log(`目标: ${preview.targetPath}（${preview.volumeMode === 'cross' ? '跨盘' : '同卷'}）`)
          for (const item of preview.issues) console.log(`[${item.severity}] ${item.code}: ${item.message}`)
          console.log(preview.ok ? '预检通过' : '预检未通过')
        }
        if (!preview.ok) process.exitCode = 1
        return
      }
      if (!preview.ok) {
        const first = preview.issues.find((item) => item.severity === 'error')
        throw new Error(first?.message ?? '移动预检未通过')
      }
      if (!options.confirm) throw new Error('移动项目需要 --confirm（可先加 --dry-run 查看预览）')
      const result = await moveProject(input, { sync: options.sync !== false })
      if (options.json) printJson(result)
      else {
        console.log(`已移动 ${result.project.name}: ${result.previousPath} -> ${result.newPath}`)
        if (result.sourceRetained) {
          console.log(
            result.sourceRetained.status === 'pending'
              ? `旧目录仍待隔离: ${result.sourceRetained.path}`
              : `旧目录保留副本: ${result.sourceRetained.path}`
          )
        }
        for (const item of result.warnings) console.log(`[警告] ${item.message}`)
      }
    }
  )

projects
  .command('relocate [project] <path>')
  .description('把路径丢失项目的登记路径重新定位到已有目录（不移动文件）')
  .option('--dry-run', '只输出预检结果')
  .option('--confirm', '确认执行重新定位')
  .option('--no-sync', '重新定位后不重新同步 OpenCode 配置')
  .option('--json', '输出 JSON')
  .action(
    async (
      project: string | undefined,
      targetPath: string,
      options: { dryRun?: boolean; confirm?: boolean; sync?: boolean; json?: boolean }
    ) => {
      const projectId = await resolveProjectIdForLifecycle(project)
      const input = { projectId, path: targetPath }
      const preview = await previewProjectRelocate(input)
      if (options.dryRun) {
        if (options.json) printJson(preview)
        else {
          for (const item of preview.issues) console.log(`[${item.severity}] ${item.code}: ${item.message}`)
          console.log(preview.ok ? '预检通过' : '预检未通过')
        }
        if (!preview.ok) process.exitCode = 1
        return
      }
      if (!preview.ok) {
        const first = preview.issues.find((item) => item.severity === 'error')
        throw new Error(first?.message ?? '重新定位预检未通过')
      }
      if (!options.confirm) throw new Error('重新定位需要 --confirm（可先加 --dry-run 查看预览）')
      const result = await relocateProject(input, { sync: options.sync !== false })
      if (options.json) printJson(result)
      else console.log(`已重新定位 ${result.project.name}: ${result.previousPath} -> ${result.newPath}`)
    }
  )

projects
  .command('clean [project]')
  .description('移除项目并清理羽书痕迹（托管 OpenCode 配置 + .writ/.skilldeck 进回收站；保留源码）')
  .option('--dry-run', '只输出影响预览')
  .option('--confirm', '确认清理')
  .option('--json', '输出 JSON')
  .action(
    async (
      project: string | undefined,
      options: { dryRun?: boolean; confirm?: boolean; json?: boolean }
    ) => {
      const projectId = await resolveProjectIdForLifecycle(project)
      const preview = await previewProjectCleanup(projectId)
      if (options.dryRun) {
        if (options.json) printJson(preview)
        else {
          console.log(`项目: ${preview.projectName} (${preview.path})`)
          console.log(
            `将移除托管策略 ${preview.managedPolicyCount} 条、说明 ${preview.managedInstructionCount} 条`
          )
          for (const item of preview.metadataPaths) console.log(`将移入回收站: ${item}`)
          for (const item of preview.issues) console.log(`[${item.severity}] ${item.code}: ${item.message}`)
          console.log(preview.ok ? '预检通过' : '预检未通过')
        }
        if (!preview.ok) process.exitCode = 1
        return
      }
      if (!preview.ok) {
        const first = preview.issues.find((item) => item.severity === 'error')
        throw new Error(first?.message ?? '清理预检未通过')
      }
      if (!options.confirm) throw new Error('清理羽书痕迹需要 --confirm（可先加 --dry-run 查看预览）')
      const result = await cleanProjectTraces(projectId)
      if (options.json) printJson(result)
      else console.log(`已清理并移除项目 ${result.name}（源码保留）`)
    }
  )

const operationsCommand = projects
  .command('operations')
  .description('列出未完成/需要恢复的项目操作（或使用 recover 子命令恢复）')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    const items = await listProjectOperations()
    if (options.json) printJson(items)
    else if (!items.length) console.log('没有未完成的项目操作')
    else for (const item of items) console.log(`${item.opId}  ${item.type}  ${item.projectName}  ${item.phase}  ${item.status}${item.error ? `  ${item.error}` : ''}`)
  })

operationsCommand
  .command('recover [project]')
  .description('恢复未完成的项目操作（project 可传项目 ID 或路径；省略时恢复全部待恢复操作）')
  .option('--json', '输出 JSON')
  .action(async (project: string | undefined, options: { json?: boolean }) => {
    let projectId: string | undefined
    if (project?.trim()) {
      const entry = await findProjectRegistration(project.trim())
      if (!entry) throw new Error(`项目不存在：${project}`)
      projectId = entry.id
    }
    const results = await recoverPendingProjectOperations(projectId ? { projectId } : {})
    if (options.json) printJson(results)
    else if (!results.length) console.log('没有需要恢复的项目操作')
    else {
      for (const item of results) {
        console.log(
          `${item.opId}  ${item.type}  ${item.projectId}  ${item.ok ? '已恢复' : '恢复失败'}${item.message ? `  ${item.message}` : ''}${item.error ? `  ${item.error}` : ''}`
        )
      }
    }
    if (results.some((item) => !item.ok)) process.exitCode = 1
  })

projects
  .command('leftovers')
  .description('列出跨盘迁移保留的旧源副本')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    const items = await listProjectLeftovers()
    if (options.json) printJson(items)
    else if (!items.length) console.log('没有迁移保留副本')
    else for (const item of items) console.log(`${item.id}  ${item.projectName}  ${item.path}  ${item.sizeBytes ?? '?'}B  ${item.exists ? '存在' : '已不存在'}`)
  })

projects
  .command('leftover-remove <id>')
  .description('永久删除跨盘迁移保留的旧源副本（需校验隔离标记）')
  .option('--confirm', '确认永久删除')
  .option('--json', '输出 JSON')
  .action(async (id: string, options: { confirm?: boolean; json?: boolean }) => {
    if (!options.confirm) throw new Error('删除保留副本需要 --confirm')
    const result = await deleteProjectLeftover(id, true)
    if (options.json) printJson(result)
    else console.log(result.alreadyMissing ? '记录已移除（目录已不存在）' : '已删除保留副本')
  })

const intro = program.command('intro').description('项目介绍')

intro
  .command('get [project]')
  .description('读取项目介绍')
  .option('--json', '输出 JSON')
  .action(async (project: string | undefined, options: { json?: boolean }) => {
    const resolved = await resolveProjectArg(project)
    const data = await getProjectIntroData(resolved.id)
    if (options.json) printJson(data)
    else console.log(JSON.stringify(data.intro, null, 2))
  })

intro
  .command('set [project]')
  .description('写入项目介绍 JSON')
  .option('--file <file>', 'JSON 文件，- 表示 stdin')
  .action(async (project: string | undefined, options: { file?: string }) => {
    if (!options.file) throw new Error('需要 --file')
    const resolved = await resolveProjectArg(project)
    const value = JSON.parse(await readInputFile(options.file)) as unknown
    const saved = await setProjectIntro(resolved.id, value)
    console.log(`已更新 ${resolved.name} 的项目介绍（${saved.name}）`)
  })

intro
  .command('template')
  .description('输出空白介绍模板')
  .action(() => printJson(emptyIntro('项目名')))

intro
  .command('detect [project]')
  .description('根据项目文件自动识别技术栈并生成草稿')
  .option('--save', '直接写入项目')
  .option('--json', '输出 JSON')
  .action(async (project: string | undefined, options: { save?: boolean; json?: boolean }) => {
    const resolved = await resolveProjectArg(project)
    const draft = await detectProjectIntro(resolved.path, resolved.name)
    if (options.save) {
      const saved = await setProjectIntro(resolved.id, draft)
      if (options.json) printJson(saved)
      else console.log('已保存项目介绍草稿')
      return
    }
    if (options.json) printJson(draft)
    else console.log(JSON.stringify(draft, null, 2))
  })

program
  .command('skills-active [project]')
  .description('查看或设置项目激活技能（注入插件只让模型看到这里激活的技能）')
  .option('--set <ids>', '逗号分隔的技能 ID 列表')
  .option('--no-sync', '只保存，不同步到 OpenCode')
  .option('--json', '输出 JSON')
  .action(async (project: string | undefined, options: { set?: string; sync?: boolean; json?: boolean }) => {
    const resolved = await resolveProjectArg(project)
    if (options.set !== undefined) {
      const ids = options.set.split(',').map((id) => id.trim()).filter(Boolean)
      const updated = await setProjectActiveSkills(resolved.id, {
        activeSkillIds: ids,
        sync: options.sync !== false
      })
      if (options.json) printJson(updated)
      else console.log(`已激活 ${updated.activeSkillIds.length} 个技能`)
      return
    }
    const overview = await getProjectOverview(resolved.id)
    if (options.json) {
      printJson({
        project: overview.project,
        activeSkillIds: overview.activeSkillIds,
        activation: overview.activation,
        skills: overview.availableSkills
      })
    } else {
      console.log(`已激活: ${overview.activeSkillIds.join(', ') || '(无)'}`)
      console.log(`同步: ${overview.activation.state} ${overview.activation.message ?? ''}`)
    }
  })

program
  .command('sync [project]')
  .description('同步项目激活技能与全局注入状态到 OpenCode')
  .option('--json', '输出 JSON')
  .action(async (project: string | undefined, options: { json?: boolean }) => {
    const resolved = await resolveProjectArg(project)
    const status = await syncProject(resolved.id)
    if (options.json) printJson(status)
    else console.log(`${status.state}: ${status.message ?? ''}`)
  })

program
  .command('verify [project]')
  .description('验证注入式技能管理是否只让模型看到项目激活技能')
  .option('--deep', '调用免费模型列出真实可见技能（会创建 OpenCode 会话）')
  .option('--model <model>', '深度验证模型（省略时使用 WRIT_VERIFY_MODEL 或内置默认）')
  .option('--json', '输出 JSON')
  .action(async (project: string | undefined, options: { deep?: boolean; model?: string; json?: boolean }) => {
    const resolved = await resolveProjectArg(project)
    const optionsInput: { deep: boolean; model?: string } = { deep: options.deep === true }
    if (options.model !== undefined) optionsInput.model = options.model
    const status = await verifyProject(resolved.id, optionsInput)
    if (options.json) printJson(status)
    else {
      console.log(`${status.state}: ${status.message ?? ''}`)
      if (status.injectedSkillIds?.length) {
        console.log(`已注入: ${status.injectedSkillIds.join(', ')}`)
      }
      if (status.modelVisibleSkillIds?.length) {
        console.log(`模型可见: ${status.modelVisibleSkillIds.join(', ')}`)
      }
      const unexpected = status.unexpectedVisibleSkillIds ?? status.stillVisibleInactiveSkillIds
      if (unexpected?.length) {
        console.log(`仍然可见: ${unexpected.join(', ')}`)
      }
    }
    if (!isVerificationPassed(status)) process.exitCode = 1
  })

const injection = program
  .command('injection')
  .description('OpenCode 注入式技能管理：插件状态、同步修复与移除')

injection
  .command('status')
  .description('查看注入插件、状态文件与默认技能状态')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    const status = await getInjectionStatus()
    if (options.json) printJson(status)
    else printInjectionStatus(status)
  })

async function syncInjectionAndPrint(options: { json?: boolean }): Promise<void> {
  const result = await repairInjectionSetup()
  const status = await getInjectionStatus()
  const payload = { ...status, migration: result.migration }
  if (options.json) printJson(payload)
  else {
    printInjectionStatus(status)
    console.log(
      `迁移结果: 迁移项目 ${result.migration.migratedProjects} 个，清理旧策略 ${result.migration.cleanedPolicies} 个，错误 ${result.migration.errors.length} 个`
    )
  }
  if (status.migrationErrors?.length || result.migration.errors.length) {
    const errors = status.migrationErrors?.length
      ? status.migrationErrors
      : result.migration.errors.map((item) => `${item.projectName || item.projectId}: ${item.error}`)
    for (const item of errors) console.error(`迁移错误：${item}`)
    process.exitCode = 1
  }
}

injection
  .command('sync')
  .description('同步并修复注入管理（与 repair 同义：幂等迁移、强制重建状态并安装/修复 OpenCode 注入插件）')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    await syncInjectionAndPrint(options)
  })

injection
  .command('repair')
  .description('同步并修复注入管理（与 sync 同义：幂等迁移、强制重建状态并安装/修复 OpenCode 注入插件）')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    await syncInjectionAndPrint(options)
  })

injection
  .command('restart-opencode')
  .description('重启 OpenCode 共享服务以加载更新后的注入插件（需要 --yes 确认）')
  .option('--yes', '确认重启 OpenCode 服务（会中断所有共享会话与运行中任务）')
  .option('--json', '输出 JSON')
  .action(async (options: { yes?: boolean; json?: boolean }) => {
    if (!options.yes) throw new Error('重启 OpenCode 服务会中断共享会话和运行中任务，需要 --yes 确认')
    const status = await restartOpencodeForInjection()
    if (options.json) printJson(status)
    else printInjectionStatus(status)
  })

injection
  .command('remove-plugin')
  .description('移除 OpenCode 注入插件并关闭注入管理（需要 --yes 确认）')
  .option('--yes', '确认移除注入插件并关闭注入管理')
  .option('--json', '输出 JSON')
  .action(async (options: { yes?: boolean; json?: boolean }) => {
    if (!options.yes) throw new Error('移除注入插件并关闭注入管理需要 --yes 确认')
    const status = await removePluginAndDisable()
    if (options.json) printJson(status)
    else printInjectionStatus(status)
  })

const defaultSkills = program
  .command('default-skills')
  .description('默认技能集合：未托管项目由 OpenCode 注入插件只展示这些技能')

defaultSkills
  .command('list')
  .description('查看注入管理与默认技能集合')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    const settings = defaultSkillsView(await loadAppConfig())
    if (options.json) printJson(settings)
    else printDefaultSkills(settings)
  })

defaultSkills
  .command('set [ids...]')
  .description('设置默认技能 ID 列表；使用 --clear 清空')
  .option('--clear', '清空默认技能集合')
  .option('--json', '输出 JSON')
  .action(async (ids: string[] | undefined, options: { clear?: boolean; json?: boolean }) => {
    const normalized = (ids ?? []).map((id) => id.trim()).filter(Boolean)
    if (options.clear && normalized.length) {
      throw new Error('--clear 不能与技能 ID 同时使用')
    }
    if (!options.clear && !normalized.length) {
      throw new Error('需要至少一个技能 ID，或使用 --clear 清空默认技能集合')
    }
    const config = await setDefaultSkillIds(options.clear ? [] : normalized)
    const settings = defaultSkillsView(config)
    if (options.json) printJson(settings)
    else {
      console.log(`已设置默认技能: ${settings.defaultSkillIds.length ? settings.defaultSkillIds.join(', ') : '（无）'}`)
    }
  })

defaultSkills
  .command('add <id>')
  .description('把技能 ID 加入默认技能集合')
  .option('--json', '输出 JSON')
  .action(async (id: string, options: { json?: boolean }) => {
    const skillId = id.trim()
    if (!skillId) throw new Error('技能 ID 不能为空')
    const updated = await addDefaultSkillIds(skillId)
    const settings = defaultSkillsView(updated)
    if (options.json) printJson(settings)
    else console.log(`已添加默认技能 ${skillId}: ${settings.defaultSkillIds.join(', ')}`)
  })

defaultSkills
  .command('remove <id>')
  .description('从默认技能集合移除技能 ID')
  .option('--json', '输出 JSON')
  .action(async (id: string, options: { json?: boolean }) => {
    const skillId = id.trim()
    if (!skillId) throw new Error('技能 ID 不能为空')
    const updated = await removeDefaultSkillIds(skillId)
    const settings = defaultSkillsView(updated)
    if (options.json) printJson(settings)
    else {
      console.log(
        `已移除默认技能 ${skillId}: ${settings.defaultSkillIds.length ? settings.defaultSkillIds.join(', ') : '（无）'}`
      )
    }
  })

program
  .command('preview [project]')
  .description('预览将写入 OpenCode 的配置 diff')
  .option('--json', '输出 JSON')
  .action(async (project: string | undefined, options: { json?: boolean }) => {
    const resolved = await resolveProjectArg(project)
    const preview = await previewProject(resolved.id)
    if (options.json) printJson(preview)
    else {
      console.log(`target: ${preview.targetPath}`)
      console.log(
        createTwoFilesPatch(preview.targetPath, preview.targetPath, preview.before, preview.after, 'before', 'after')
      )
    }
  })

program
  .command('usage')
  .description('查看技能调用次数与文件访问统计（只读 OpenCode 会话库，本地增量索引）')
  .option('--days <days>', '统计最近 N 天，0 表示全部', '0')
  .option('--project <idOrPath>', '只看某个项目')
  .option('--skill <id>', '只看某个技能 ID')
  .option('--db <path>', '指定 OpenCode 会话数据库路径')
  .option('--refresh', '先增量扫描 OpenCode 会话库')
  .option('--rebuild', '清空并重建用量索引')
  .option('--json', '输出 JSON')
  .action(
    async (options: {
      days?: string
      project?: string
      skill?: string
      db?: string
      refresh?: boolean
      rebuild?: boolean
      json?: boolean
    }) => {
      const days = Math.max(0, Number(options.days ?? 0) || 0)
      const project = options.project ? await resolveProjectArg(options.project) : undefined
      if (options.refresh || options.rebuild) {
        const result = await scanUsage({
          dbPath: options.db,
          force: true,
          rebuild: options.rebuild,
          onProgress: (progress) => {
            if (!options.json && process.stderr.isTTY) {
              process.stderr.write(
                `\r扫描 ${progress.phase} ${progress.percent}% (${progress.processedRows}/${progress.totalRows})`
              )
            }
          }
        })
        if (!options.json && process.stderr.isTTY) process.stderr.write('\n')
        if (!result.ok && !result.skipped) {
          console.error(result.reason ?? '用量扫描失败')
          process.exitCode = 1
          return
        }
      }
      if (options.skill) {
        const result = await getSkillUsage(options.skill, {
          days,
          projectId: project?.id,
          dbPath: options.db
        })
        if (options.json) printJson(result)
        else printSkillUsage(result)
        if (!result.available) process.exitCode = 1
        return
      }
      const overview = await getUsageOverview({ days, projectId: project?.id, dbPath: options.db })
      if (options.json) printJson(overview)
      else printUsageOverview(overview)
      if (!overview.available) process.exitCode = 1
    }
  )

program
  .command('usage-status')
  .description('查看用量索引状态')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    const status = await getUsageStatus()
    if (options.json) printJson(status)
    else console.log(JSON.stringify(status, null, 2))
  })

const backup = program.command('backup').description('技能备份与恢复')

backup
  .command('create')
  .description('创建技能备份')
  .option('--scope <scope>', 'global 或 project', 'global')
  .option('--project <idOrPath>', '项目备份时的项目')
  .option('--include-compat', '同时备份兼容目录')
  .option('--note <text>', '备注')
  .option('--json', '输出 JSON')
  .action(
    async (options: {
      scope?: string
      project?: string
      includeCompat?: boolean
      note?: string
      json?: boolean
    }) => {
      const scope = parseEnumOption('--scope', options.scope, CliScopeSchema, 'global')
      const project = options.project
        ? await resolveProjectArg(options.project)
        : scope === 'project'
          ? await resolveProjectOptional(undefined)
          : undefined
      if (scope === 'project' && !project) {
        throw new Error('项目备份需要 --project（或在已登记项目目录内运行）')
      }
      const summary = await createSkillBackup({
        scope,
        projectId: project?.id,
        includeCompat: Boolean(options.includeCompat),
        note: options.note
      })
      if (options.json) printJson(summary)
      else console.log(`已创建备份 ${summary.id}：${summary.skillCount} 个技能，${summary.archiveSize} 字节`)
    }
  )

backup
  .command('list')
  .description('列出技能备份')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    const items = await listSkillBackups()
    if (options.json) {
      printJson(items)
      return
    }
    for (const item of items) {
      console.log(
        `${item.id}  ${new Date(item.createdAt).toLocaleString('zh-CN')}  ${item.scope}  ${item.skillCount} skills  ${item.archiveSize} bytes`
      )
    }
    if (!items.length) console.log('还没有技能备份')
  })

backup
  .command('restore <id>')
  .description('恢复技能备份到 OpenCode 技能目录')
  .option('--target <target>', 'original、global 或 project', 'original')
  .option('--project <idOrPath>', '项目备份恢复目标')
  .option('--conflict <mode>', 'skip、overwrite 或 rename', 'skip')
  .option('--dry-run', '只预览，不写入')
  .option('--yes', '确认执行')
  .option('--json', '输出 JSON')
  .action(
    async (
      id: string,
      options: {
        target?: string
        project?: string
        conflict?: string
        dryRun?: boolean
        yes?: boolean
        json?: boolean
      }
    ) => {
      const target = parseEnumOption('--target', options.target, CliRestoreTargetSchema, 'original')
      const conflict = parseEnumOption('--conflict', options.conflict, CliRestoreConflictSchema, 'skip')
      const restore = await getSkillBackup(id)
      if (!restore) throw new Error('备份不存在')
      const project = options.project ? await resolveProjectArg(options.project) : undefined
      const result = await restoreSkillBackup({
        backupId: id,
        target,
        projectId: project?.id ?? restore.projectId,
        conflict,
        dryRun: Boolean(options.dryRun),
        confirm: Boolean(options.yes)
      })
      if (options.json) printJson(result)
      else {
        console.log(`目标：${result.targetPath}`)
        for (const item of result.items) console.log(`${item.action.padEnd(10)} ${item.skillId}`)
        console.log(`新增 ${result.added}，覆盖 ${result.overwritten}，跳过 ${result.skipped}`)
      }
      if (result.errors.length) process.exitCode = 1
    }
  )

backup
  .command('export <id> <path>')
  .description('导出技能备份为 zip')
  .option('--overwrite', '覆盖已有 zip 文件')
  .action(async (id: string, target: string, options: { overwrite?: boolean }) => {
    console.log(await exportSkillBackup(id, target, { overwrite: Boolean(options.overwrite) }))
  })

backup
  .command('import <path>')
  .description('导入技能备份 zip 到备份仓库')
  .option('--note <text>', '备注')
  .option('--json', '输出 JSON')
  .action(async (file: string, options: { note?: string; json?: boolean }) => {
    const summary = await importSkillBackup({ archivePath: file, note: options.note })
    if (options.json) printJson(summary)
    else console.log(`已导入 ${summary.id}：${summary.skillCount} 个技能`)
  })

backup
  .command('delete <id>')
  .description('删除技能备份（移动到回收站）')
  .option('--yes', '确认执行')
  .action(async (id: string, options: { yes?: boolean }) => {
    if (!options.yes) throw new Error('删除备份需要 --yes')
    await deleteSkillBackup(id)
    console.log(`已删除 ${id}`)
  })

const db = program.command('db').description('本地数据库管理')

db.command('info')
  .description('查看数据库信息')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    const info = await getDatabaseInfo()
    if (options.json) printJson(info)
    else console.log(JSON.stringify(info, null, 2))
  })

db.command('backup')
  .description('备份本地数据库')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    const result = await backupDatabase()
    if (options.json) printJson(result)
    else console.log(result.path)
  })

db.command('check')
  .description('快速检查数据库')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    const result = await checkDatabase()
    if (options.json) printJson(result)
    else console.log(result.ok ? 'ok' : result.messages.join('\n'))
    if (!result.ok) process.exitCode = 1
  })

db.command('vacuum')
  .description('压缩数据库')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    const result = await vacuumDatabase()
    if (options.json) printJson(result)
    else console.log(`${result.before} -> ${result.after}`)
  })

db.command('clear-usage')
  .description('清除本地用量历史（不影响 OpenCode 会话库）')
  .option('--yes', '确认执行')
  .action(async (options: { yes?: boolean }) => {
    if (!options.yes) throw new Error('清除用量历史需要 --yes')
    await clearUsageHistory()
    console.log('已清除本地用量历史')
  })

program
  .command('doctor')
  .description('输出环境诊断')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    const [config, opencode, usageDb, injectionStatus] = await Promise.all([
      loadAppConfig(),
      getOpencodeStatus(true),
      getUsageDbInfo(),
      getInjectionStatus().catch(() => undefined)
    ])
    const lastErrors = [
      ...new Set([...(await readRecentLogErrors()), ...getRecentErrors()])
    ].slice(-DIAGNOSTIC_ERROR_LIMIT)
    const data = {
      version: VERSION,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      dataDir: APP_DATA_DIR,
      configPath: CONFIG_PATH,
      projectsPath: PROJECTS_PATH,
      globalSources: getGlobalSkillSources().map((item) => item.path),
      opencode,
      injection: injectionStatus,
      usage: { dbPath: usageDb.path ?? null, dataDir: usageDb.dataDir },
      api: { enabled: config.api.enabled, port: config.api.port },
      lastErrors
    }
    if (options.json) printJson(data)
    else console.log(JSON.stringify(data, null, 2))
  })

program
  .command('mcp')
  .description('启动羽书 MCP stdio 服务器')
  .action(async () => {
    await startMcpServer()
  })

export function isDirectCliInvocation(argv1 = process.argv[1]): boolean {
  if (!argv1) return false
  const normalized = argv1.replace(/\\/g, '/')
  if (/\/writ\.(?:c?js|mjs)$/i.test(normalized)) return true
  return /\/src\/cli\/index\.(?:ts|js|mjs|cjs)$/i.test(normalized)
}

export async function runCli(argv = process.argv): Promise<void> {
  assertSupportedNodeVersion()
  await ensureLegacyDataMigrated()
  await program.parseAsync(argv)
}

if (isDirectCliInvocation()) {
  runCli().catch((error) => {
    const apiError = toApiError(error)
    console.error(`error: ${apiError.message}`)
    if (process.env.WRIT_DEBUG) console.error(error)
    process.exit(1)
  })
}

import fs from 'node:fs'
import path from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { ProjectIntroSchema, validateIntro } from '../core/intro.js'
import { ensureLegacyDataMigrated } from '../core/legacy-migration.js'
import { loadAppConfig } from '../core/config.js'
import { repairInjectionSetup } from '../core/injection-migration.js'
import { getInjectionStatus, setDefaultSkillIds } from '../core/skill-injection.js'
import { findProjectRegistration, getProject, removeProject } from '../core/projects.js'
import { scanSkills, getSkillDetail } from '../core/scanner.js'
import {
  clearSkillClassification,
  readSkillTextFile,
  setSkillClassification,
  updateSkillBody,
  updateSkillMeta,
  writeSkillTextFile
} from '../core/skills.js'
import {
  SKILL_CREATE_PROMPT_NOTE,
  SKILL_DOMAINS_FIELD_DESCRIPTION,
  SKILL_SCENARIOS,
  SKILL_SCENARIOS_FIELD_DESCRIPTION,
  SKILL_TIER_FIELD_DESCRIPTION
} from '../shared/skill-classification.js'
import { createSkillWithActivation, validateSkill } from '../core/skill-authoring.js'
import {
  cleanProjectTraces,
  createProjectAndPreset,
  createSkillBackup,
  deleteSkillBackup,
  exportSkillBackup,
  getDatabaseInfo,
  getProjectIntroData,
  getProjectOverview,
  getSkillBackup,
  getSkillUsage,
  getUsageOverview,
  getUsageStatus,
  importProjectAndPreset,
  importSkillBackup,
  listProjectLeftovers,
  listProjectOperations,
  listProjects,
  listSkillBackups,
  moveProject,
  previewProjectCleanup,
  previewProjectMove,
  previewProjectRelocate,
  recoverPendingProjectOperations,
  relocateProject,
  restoreSkillBackup,
  scanProjectSkills,
  scanUsage,
  setProjectActiveSkills,
  setProjectIntro,
  setProjectSettings,
  syncProject,
  verifyProject
} from '../core/services.js'
import type { Project } from '../shared/types.js'
import { APP_VERSION } from '../shared/version.js'
import { DIAGNOSTIC_ERROR_LIMIT } from '../shared/diagnostics.js'
import { AppError, resolveApiError } from '../core/errors.js'
import { getRecentErrors, readRecentErrorsFromLog } from '../main/logger.js'

async function recentDiagnosticErrors(limit = DIAGNOSTIC_ERROR_LIMIT): Promise<string[]> {
  const historical = await readRecentErrorsFromLog({ maxLines: limit }).catch(() => [])
  return [...new Set([...historical, ...getRecentErrors()])].slice(-limit)
}

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, data }, null, 2) }] }
}

function fail(error: unknown) {
  const apiError = resolveApiError(error).error
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error: apiError }, null, 2) }]
  }
}

function findCurrentProjectPath(): string | null {
  let dir = process.cwd()
  for (let i = 0; i < 8; i += 1) {
    if (
      fs.existsSync(path.join(dir, '.writ', 'project.json')) ||
      fs.existsSync(path.join(dir, '.skilldeck', 'project.json'))
    ) {
      return dir
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

async function resolveProject(value?: string): Promise<Project> {
  if (value?.trim()) {
    const project = await getProject(value.trim())
    if (project) return project
    throw new AppError('PROJECT_NOT_FOUND', `项目不存在或未导入：${value}`, 404)
  }
  const current = findCurrentProjectPath()
  if (!current) throw new AppError('PROJECT_NOT_FOUND', '当前目录不是羽书项目，请显式传 project 参数', 404)
  const project = await getProject(current)
  if (!project) throw new AppError('PROJECT_NOT_FOUND', `当前目录未注册为项目：${current}`, 404)
  return project
}

async function resolveProjectOptional(value?: string): Promise<Project | undefined> {
  try {
    return await resolveProject(value)
  } catch (error) {
    if (!value) return undefined
    throw error
  }
}

async function resolveProjectRegistrationId(value?: string): Promise<string> {
  const ref = value?.trim() || findCurrentProjectPath() || process.cwd()
  const entry = await findProjectRegistration(ref)
  if (!entry) throw new AppError('PROJECT_NOT_FOUND', `项目不存在或未注册：${ref}`, 404)
  return entry.id
}

export function createMcpServer(): McpServer {
  const server = new McpServer(
    { name: 'writ', version: APP_VERSION },
    {
      instructions:
        '羽书 manages OpenCode skills and projects with injection-based skill management: a global OpenCode plugin only exposes the default skills or the active skills of a registered project; projects not managed by 羽书 use the default skill set. Use get_injection_status / sync_injection to inspect or repair injection setup, and get_default_skills / set_default_skills to read or change the default skill set. Use set_project_intro when the user asks to generate or update a project introduction. Use set_project_skills to change which skills are active for a project; activation is synced to global injection state and the project OpenCode config. Project skills are activated by default when created with create_skill; pass activate:false to skip. Put a full SKILL.md body in create_skill.body and bundled scripts/references in create_skill.files, then run validate_skill. Bundled scripts are not registered as OpenCode tools; SKILL.md must explain how to invoke them. Use get_skill_usage to inspect local skill call and file usage statistics. Destructive operations (delete/trash) require explicit user confirmation.'
    }
  )

  server.registerTool(
    'list_skills',
    {
      title: 'List skills',
      description:
        '列出可用的 OpenCode 技能（含文件、内置、MCP 与插件来源）。可按项目路径扫描项目技能，也可列出全局技能；同时返回扫描到的插件清单。',
      inputSchema: {
        project: z.string().optional().describe('项目 ID 或路径；省略时使用当前目录所属项目'),
        query: z.string().optional().describe('按名称、ID、描述过滤'),
        scope: z.enum(['all', 'builtin', 'global', 'project', 'compat', 'custom', 'mcp', 'plugin']).optional().default('all')
      }
    },
    async ({ project, query, scope }) => {
      try {
        const projectPath = project ? (await resolveProject(project)).path : findCurrentProjectPath() ?? undefined
        const scan = projectPath
          ? await scanProjectSkills(projectPath)
          : await scanSkills({ includeBuiltins: true, queryOpencode: true })
        const needle = (query ?? '').trim().toLowerCase()
        const skills = scan.skills
          .filter((skill) => !scope || scope === 'all' || skill.scope === scope)
          .filter((skill) => !needle || `${skill.id} ${skill.name} ${skill.description}`.toLowerCase().includes(needle))
          .map((skill) => ({
            key: skill.key,
            id: skill.id,
            name: skill.name,
            description: skill.description,
            scope: skill.scope,
            source: skill.sourceLabel,
            sourceId: skill.sourceId,
            sourceKind: skill.sourceKind,
            ownerId: skill.ownerId,
            ownerLabel: skill.ownerLabel,
            provenanceConfidence: skill.provenanceConfidence,
            available: skill.available,
            stale: skill.stale,
            lastSeenAt: skill.lastSeenAt,
            editable: skill.editable,
            registered: skill.registered,
            shadowed: skill.shadowed,
            autoinvoke: skill.autoinvoke,
            fileCount: skill.fileCount,
            warnings: skill.warnings.map((warning) => warning.message),
            classification: skill.classification ?? null
          }))
        return ok({
          skills,
          count: skills.length,
          registryPlugins: scan.registryPlugins ?? [],
          opencodeError: scan.opencodeError ?? null
        })
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'get_skill',
    {
      title: 'Get skill',
      description: '读取一个技能的完整提示词、frontmatter 和附属文件列表。',
      inputSchema: {
        key: z.string().describe('技能 key（由 list_skills 返回）'),
        project: z.string().optional().describe('项目 ID 或路径')
      }
    },
    async ({ key, project }) => {
      try {
        const projectPath = (await resolveProjectOptional(project))?.path
        return ok(await getSkillDetail(key, { projectPath, includeBuiltins: true, queryOpencode: true }))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'validate_skill',
    {
      title: 'Validate skill',
      description:
        '静态检查技能：frontmatter、空正文、占位内容、失效文件引用、未说明的脚本、绝对路径、疑似密钥，以及项目激活状态。不会执行脚本。',
      inputSchema: {
        key: z.string().describe('技能 key（由 list_skills 返回）'),
        project: z.string().optional().describe('项目 ID 或路径；省略时使用当前项目')
      }
    },
    async ({ key, project }) => {
      try {
        const projectPath = (await resolveProjectOptional(project))?.path
        return ok(await validateSkill(key, { projectPath }))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'update_skill',
    {
      title: 'Update skill',
      description: '更新技能的 frontmatter 或提示词正文。修改会先备份原文件。',
      inputSchema: {
        key: z.string(),
        project: z.string().optional(),
        name: z.string().optional(),
        description: z.string().optional(),
        autoinvoke: z.boolean().optional(),
        body: z.string().optional(),
        license: z.string().nullable().optional(),
        compatibility: z.string().nullable().optional()
      }
    },
    async ({ key, project, body, ...meta }) => {
      try {
        const projectPath = (await resolveProjectOptional(project))?.path
        if (body !== undefined) {
          await updateSkillBody(key, body, { projectPath })
        }
        const updated = await updateSkillMeta(key, meta, { projectPath })
        return ok(updated)
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'read_skill_file',
    {
      title: 'Read skill file',
      description: '读取技能目录内的一个文本文件。',
      inputSchema: {
        key: z.string(),
        path: z.string().describe('相对技能目录的路径，例如 scripts/run.py'),
        project: z.string().optional()
      }
    },
    async ({ key, path: relativePath, project }) => {
      try {
        const projectPath = (await resolveProjectOptional(project))?.path
        return ok(await readSkillTextFile(key, relativePath, { projectPath }))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'write_skill_file',
    {
      title: 'Write skill file',
      description: '写入技能目录内的文本文件，例如 scripts/ 或 references/；覆盖前备份。SKILL.md 正文优先用 update_skill。这是写入操作，只在用户明确要求修改技能时使用。',
      inputSchema: {
        key: z.string(),
        path: z.string(),
        content: z.string(),
        project: z.string().optional()
      }
    },
    async ({ key, path: relativePath, content, project }) => {
      try {
        const projectPath = (await resolveProjectOptional(project))?.path
        return ok(await writeSkillTextFile(key, relativePath, content, { projectPath }))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'create_skill',
    {
      title: 'Create skill',
      description:
        '创建一个新的技能目录和 SKILL.md。可一次写入 body 与 scripts/references 文本文件；项目技能默认激活并同步注入状态。脚本不会自动注册为工具，SKILL.md 必须说明调用方式。' +
        SKILL_CREATE_PROMPT_NOTE,
      inputSchema: {
        id: z.string().describe('小写 kebab-case ID，决定技能目录名'),
        name: z.string().describe('技能显示标题，建议用简短中文；不改目录和 ID'),
        description: z.string().describe('写清楚“做什么 + 什么时候用”，模型靠它发现技能'),
        scope: z.enum(['global', 'project']).optional().default('global'),
        project: z.string().optional(),
        template: z.enum(['blank', 'code-review', 'docs', 'data']).optional().default('blank'),
        body: z.string().optional().describe('SKILL.md 正文；省略时使用模板'),
        files: z
          .array(z.object({ path: z.string(), content: z.string() }))
          .max(40)
          .optional()
          .describe('技能目录内的文本文件，例如 scripts/check.py、references/schema.md'),
        activate: z.boolean().optional().default(true).describe('项目技能创建后是否自动激活并同步'),
        tier: z.string().optional().describe(SKILL_TIER_FIELD_DESCRIPTION),
        domains: z.array(z.string()).max(3).optional().describe(SKILL_DOMAINS_FIELD_DESCRIPTION),
        scenarios: z.array(z.enum(SKILL_SCENARIOS)).optional().describe(SKILL_SCENARIOS_FIELD_DESCRIPTION)
      }
    },
    async ({ scope, project, ...input }) => {
      try {
        const projectPath = scope === 'project' ? (await resolveProject(project)).path : undefined
        return ok(await createSkillWithActivation({ ...input, scope, projectPath }))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'set_skill_classification',
    {
      title: 'Set skill classification',
      description:
        '人工设置或清除技能的分级/方向/场景（只写羽书本地元数据，不改技能文件）。不设 clear 时至少提供 tier、domains、scenarios 之一；会记为人工修改并覆盖已有分类；只读来源也可设置。',
      inputSchema: {
        key: z.string().describe('技能 key（由 list_skills 返回）'),
        project: z.string().optional().describe('项目 ID 或路径；项目技能需要指定'),
        tier: z.string().optional().describe(SKILL_TIER_FIELD_DESCRIPTION),
        domains: z.array(z.string()).max(3).optional().describe(SKILL_DOMAINS_FIELD_DESCRIPTION),
        scenarios: z.array(z.enum(SKILL_SCENARIOS)).optional().describe(SKILL_SCENARIOS_FIELD_DESCRIPTION),
        clear: z
          .boolean()
          .optional()
          .describe('为 true 时清除该技能的全部分级与标签；不能与 tier/domains/scenarios 同时使用')
      }
    },
    async ({ key, project, tier, domains, scenarios, clear }) => {
      try {
        const projectPath = (await resolveProjectOptional(project))?.path
        if (clear) {
          if (tier !== undefined || domains !== undefined || scenarios !== undefined) {
            throw new AppError('VALIDATION_ERROR', 'clear 不能与 tier/domains/scenarios 同时使用', 400)
          }
          await clearSkillClassification(key, { projectPath })
          return ok({ classification: null })
        }
        if (tier === undefined && domains === undefined && scenarios === undefined) {
          throw new AppError('VALIDATION_ERROR', '未设置 clear 时至少提供 tier、domains、scenarios 之一', 400)
        }
        const classification = await setSkillClassification(
          key,
          { tier, domains, scenarios },
          { projectPath }
        )
        return ok({ classification })
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'list_projects',
    { title: 'List projects', description: '列出已导入羽书的项目。', inputSchema: {} },
    async () => {
      try {
        return ok(await listProjects())
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'get_project',
    {
      title: 'Get project',
      description: '读取项目概览、项目介绍、激活技能和同步状态。',
      inputSchema: { project: z.string().optional().describe('项目 ID 或路径；省略时使用当前项目') }
    },
    async ({ project }) => {
      try {
        const resolved = await resolveProject(project)
        return ok(await getProjectOverview(resolved.id))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'create_project',
    {
      title: 'Create project',
      description: '创建一个新项目目录并注册到羽书。省略 parentDir 时使用设置中的默认项目根目录。',
      inputSchema: {
        parentDir: z.string().optional().describe('父目录绝对路径；省略时使用默认项目根目录'),
        name: z.string(),
        projectType: z.enum(['real', 'coursework', 'experiment', 'other']).optional().default('real')
      }
    },
    async (input) => {
      try {
        return ok(await createProjectAndPreset(input))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'import_project',
    {
      title: 'Import project',
      description: '把现有文件夹导入羽书，写入项目元数据并生成项目介绍草稿。',
      inputSchema: {
        path: z.string(),
        name: z.string().optional(),
        projectType: z.enum(['real', 'coursework', 'experiment', 'other']).optional().default('real')
      }
    },
    async (input) => {
      try {
        return ok(await importProjectAndPreset(input))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'update_project_settings',
    {
      title: 'Update project settings',
      description:
        '更新项目显示名称、类型、同步开关或项目介绍注入；includeBuiltins/strictSkills 已废弃但保留兼容。更改激活相关字段后会重新同步 OpenCode 注入配置。改名时可选 syncIntroTitle=true 同步更新项目介绍标题。',
      inputSchema: {
        project: z.string().optional(),
        name: z.string().optional(),
        syncIntroTitle: z.boolean().optional().describe('仅改名时有效；同时把 .writ/intro.json 的 name 改为新名称'),
        projectType: z.enum(['real', 'coursework', 'experiment', 'other']).optional(),
        includeBuiltins: z.boolean().optional().describe('（已废弃，兼容保留）内置技能开关；会映射为内置技能 ID 的增删'),
        strictSkills: z.boolean().optional().describe('（已废弃，兼容保留）严格模式'),
        syncEnabled: z.boolean().optional(),
        injectIntro: z.boolean().optional()
      }
    },
    async ({ project, ...patch }) => {
      try {
        const resolved = await resolveProject(project)
        return ok(await setProjectSettings(resolved.id, patch))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'remove_project',
    {
      title: 'Remove project',
      description:
        '从羽书项目列表移除项目。只移除注册信息，不删除源码、.writ 元数据或 OpenCode 配置；之后重新导入同一文件夹可恢复。项目路径丢失时仍可用项目 ID 移除。需要用户明确确认并传 confirm=true。',
      inputSchema: {
        project: z.string().min(1).describe('项目 ID 或路径（路径丢失时请传项目 ID）'),
        confirm: z.boolean().optional().default(false)
      }
    },
    async ({ project, confirm }) => {
      try {
        if (!confirm) throw new AppError('CONFIRM_REQUIRED', '从羽书移除项目需要用户明确确认并传 confirm=true', 400)
        const result = await removeProject(project, false)
        if (!result.removed) throw new AppError('PROJECT_NOT_FOUND', `项目不存在：${project}`, 404)
        return ok(result)
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'preview_project_move',
    {
      title: 'Preview project move',
      description: '只读预检移动/重命名项目目录：校验源元数据、目标路径、嵌套项目、跨盘空间与配置目标，不修改任何文件。',
      inputSchema: {
        project: z.string().optional().describe('项目 ID 或路径；省略时使用当前项目'),
        targetParent: z.string().min(1).describe('目标父目录绝对路径'),
        folderName: z.string().min(1).describe('目标文件夹名')
      }
    },
    async ({ project, targetParent, folderName }) => {
      try {
        const projectId = await resolveProjectRegistrationId(project)
        return ok(await previewProjectMove({ projectId, targetParent, folderName }))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'move_project',
    {
      title: 'Move project',
      description:
        '移动或重命名项目目录（支持同卷与跨盘）。需要用户明确确认并传 confirm=true。跨盘迁移成功后旧源目录保留在同盘隔离副本中，需用户在数据管理页手动清理；阶段 2 不支持成功后撤销。',
      inputSchema: {
        project: z.string().optional(),
        targetParent: z.string().min(1),
        folderName: z.string().min(1),
        sync: z.boolean().optional().default(true).describe('迁移后是否重新同步 OpenCode 配置'),
        confirm: z.boolean().optional().default(false)
      }
    },
    async ({ project, targetParent, folderName, sync, confirm }) => {
      try {
        if (!confirm) throw new AppError('CONFIRM_REQUIRED', '移动项目需要用户明确确认并传 confirm=true', 400)
        const projectId = await resolveProjectRegistrationId(project)
        return ok(await moveProject({ projectId, targetParent, folderName }, { sync: sync !== false }))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'preview_project_relocate',
    {
      title: 'Preview project relocate',
      description: '只读预检路径丢失项目的重新定位：校验原路径已消失、新目录存在且 .writ/project.json 的项目 ID 匹配。',
      inputSchema: {
        project: z.string().optional(),
        path: z.string().min(1).describe('已移动后的新项目目录绝对路径')
      }
    },
    async ({ project, path: targetPath }) => {
      try {
        const projectId = await resolveProjectRegistrationId(project)
        return ok(await previewProjectRelocate({ projectId, path: targetPath }))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'relocate_project',
    {
      title: 'Relocate project',
      description: '重新定位路径丢失的项目（不移动文件）。需要用户明确确认并传 confirm=true。',
      inputSchema: {
        project: z.string().min(1).describe('项目 ID 或路径（路径丢失时请传项目 ID）'),
        path: z.string().min(1),
        sync: z.boolean().optional().default(true),
        confirm: z.boolean().optional().default(false)
      }
    },
    async ({ project, path: targetPath, sync, confirm }) => {
      try {
        if (!confirm) throw new AppError('CONFIRM_REQUIRED', '重新定位需要用户明确确认并传 confirm=true', 400)
        const projectId = await resolveProjectRegistrationId(project)
        return ok(await relocateProject({ projectId, path: targetPath }, { sync: sync !== false }))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'preview_project_cleanup',
    {
      title: 'Preview project cleanup',
      description: '只读预览“移除并清理羽书痕迹”：将清理哪些托管 OpenCode 策略/说明、把哪些 .writ/.skilldeck 移入回收站；不会修改文件。',
      inputSchema: { project: z.string().min(1) }
    },
    async ({ project }) => {
      try {
        const projectId = await resolveProjectRegistrationId(project)
        return ok(await previewProjectCleanup(projectId))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'clean_project_traces',
    {
      title: 'Clean project traces',
      description:
        '从羽书移除项目并清理羽书痕迹：移除托管的 OpenCode 策略/instructions，把 .writ/.skilldeck 移入集中回收站，移除注册信息，保留源码、.opencode/skills、用量历史与技能备份。需要用户明确确认并传 confirm=true。',
      inputSchema: {
        project: z.string().min(1),
        confirm: z.boolean().optional().default(false)
      }
    },
    async ({ project, confirm }) => {
      try {
        if (!confirm) throw new AppError('CONFIRM_REQUIRED', '清理羽书痕迹需要用户明确确认并传 confirm=true', 400)
        const projectId = await resolveProjectRegistrationId(project)
        return ok(await cleanProjectTraces(projectId))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'list_project_operations',
    {
      title: 'List project operations',
      description: '列出未完成或需要恢复的项目移动/重定位/清理操作。只读。',
      inputSchema: {}
    },
    async () => {
      try {
        return ok(await listProjectOperations())
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'recover_project_operations',
    {
      title: 'Recover project operations',
      description:
        '恢复未完成或中断的项目移动/重定位/清理操作。可传 project 指定项目 ID 或路径；省略时恢复所有待恢复操作。',
      inputSchema: {
        project: z.string().optional().describe('项目 ID 或登记路径；省略时恢复全部待恢复操作')
      }
    },
    async ({ project }) => {
      try {
        const projectId = project?.trim() ? await resolveProjectRegistrationId(project) : undefined
        return ok(await recoverPendingProjectOperations(projectId ? { projectId } : {}))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'list_project_leftovers',
    {
      title: 'List project leftovers',
      description: '列出跨盘迁移保留的旧源副本（只读；删除仅限 GUI/CLI/API，MCP 不提供删除）。',
      inputSchema: {}
    },
    async () => {
      try {
        return ok(await listProjectLeftovers())
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'get_project_intro',
    {
      title: 'Get project introduction',
      description: '读取项目介绍的 JSON 数据、完整度和校验问题。',
      inputSchema: { project: z.string().optional() }
    },
    async ({ project }) => {
      try {
        const resolved = await resolveProject(project)
        return ok(await getProjectIntroData(resolved.id))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'set_project_intro',
    {
      title: 'Set project introduction',
      description:
        '写入统一格式的项目介绍 JSON，并自动更新项目首页和 .writ/PROJECT.md。字段见 schema；只填可验证的事实，不要编造。',
      inputSchema: {
        project: z.string().optional(),
        intro: ProjectIntroSchema
      }
    },
    async ({ project, intro }) => {
      try {
        const resolved = await resolveProject(project)
        return ok(await setProjectIntro(resolved.id, intro))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'validate_project_intro',
    {
      title: 'Validate project introduction',
      description: '只校验项目介绍 JSON，不写入。',
      inputSchema: { intro: ProjectIntroSchema }
    },
    async ({ intro }) => {
      try {
        return ok(validateIntro(intro))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'get_project_skills',
    {
      title: 'Get project skills',
      description: '读取项目可用技能（含文件、内置、MCP 与插件来源）、已激活技能、插件清单和注入同步状态。',
      inputSchema: { project: z.string().optional() }
    },
    async ({ project }) => {
      try {
        const resolved = await resolveProject(project)
        const result = await scanProjectSkills(resolved.id)
        const activation = await getProjectOverview(resolved.id)
        return ok({
          project: result.project,
          skills: result.skills,
          sources: result.sources,
          registryPlugins: result.registryPlugins ?? [],
          opencodeError: result.opencodeError ?? null,
          activeSkillIds: result.project.activeSkillIds,
          activation: activation.activation
        })
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'set_project_skills',
    {
      title: 'Set project skills',
      description:
        '设置项目激活的技能（可包含文件、内置、MCP 与插件技能 ID）。全局 OpenCode 注入插件只让模型看到项目激活的技能。先调用 get_project_skills 获取可用 ID。',
      inputSchema: {
        project: z.string().optional(),
        activeSkillIds: z.array(z.string().trim().min(1)),
        sync: z.boolean().optional().default(true)
      }
    },
    async ({ project, activeSkillIds, sync }) => {
      try {
        const resolved = await resolveProject(project)
        return ok(await setProjectActiveSkills(resolved.id, { activeSkillIds, sync }))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'sync_project_skills',
    {
      title: 'Sync project skills to OpenCode',
      description: '把项目激活状态同步到全局注入状态并更新项目 OpenCode 配置。',
      inputSchema: { project: z.string().optional() }
    },
    async ({ project }) => {
      try {
        const resolved = await resolveProject(project)
        return ok(await syncProject(resolved.id))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'verify_project_skills',
    {
      title: 'Verify project skills',
      description:
        '检查注入式技能管理状态（插件、状态文件与项目激活一致）；deep=true 时调用免费模型列出真实可见技能（会创建 OpenCode 会话）。',
      inputSchema: {
        project: z.string().optional(),
        deep: z.boolean().optional().default(false),
        model: z.string().optional().describe('深度验证模型；省略时使用 WRIT_VERIFY_MODEL 或内置默认')
      }
    },
    async ({ project, deep, model }) => {
      try {
        const resolved = await resolveProject(project)
        return ok(await verifyProject(resolved.id, { deep, model }))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'get_injection_status',
    {
      title: 'Get injection status',
      description:
        '读取 OpenCode 注入式技能管理状态：注入开关、插件安装与版本、状态文件、默认技能、运行插件情况、restartReason/migrationErrors/catalogSources 与是否需要重启 OpenCode 服务（restartRequired）；附带最近诊断错误 lastErrors。只读。',
      inputSchema: {}
    },
    async () => {
      try {
        const status = await getInjectionStatus()
        return ok({ ...status, lastErrors: await recentDiagnosticErrors() })
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'sync_injection',
    {
      title: 'Sync injection setup',
      description:
        '同步并修复注入管理（与 repair 同义）：幂等迁移旧项目和旧托管策略，强制重建状态文件并安装/更新全局 OpenCode 注入插件；可能置 restartRequired，若返回 true 请告知用户在羽书或 CLI 显式确认后重启 OpenCode 服务（MCP 不自动重启共享服务）。',
      inputSchema: {}
    },
    async () => {
      try {
        const result = await repairInjectionSetup()
        const status = await getInjectionStatus()
        return ok({ ...status, migration: result.migration })
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'get_default_skills',
    {
      title: 'Get default skills',
      description: '读取默认技能集合（未托管项目由注入插件只向模型展示这些技能）以及注入管理开关。',
      inputSchema: {}
    },
    async () => {
      try {
        const config = await loadAppConfig()
        return ok({
          enabled: config.injection.enabled,
          defaultSkillIds: config.injection.defaultSkillIds
        })
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'set_default_skills',
    {
      title: 'Set default skills',
      description:
        '设置默认技能 ID 列表（传空数组可清空）；未托管项目由注入插件只向模型展示这些技能。会同步注入状态并修复插件。',
      inputSchema: {
        defaultSkillIds: z.array(z.string().trim().min(1)).describe('默认技能 ID 列表；传空数组清空')
      }
    },
    async ({ defaultSkillIds }) => {
      try {
        const config = await setDefaultSkillIds(defaultSkillIds)
        return ok({
          enabled: config.injection.enabled,
          defaultSkillIds: config.injection.defaultSkillIds
        })
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'get_current_project',
    { title: 'Get current project', description: '读取当前工作目录所属的羽书项目。', inputSchema: {} },
    async () => {
      try {
        const current = findCurrentProjectPath()
        if (!current) return ok({ project: null, message: '当前目录不在羽书项目内' })
        const project = await getProject(current)
        return ok(project)
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'get_skill_usage',
    {
      title: 'Get skill usage',
      description:
        '读取本机 OpenCode 会话数据库中的技能调用与文件访问统计。只读，不上传；调用次数包含模型加载和用户 @ 技能。',
      inputSchema: {
        skill: z.string().optional().describe('技能 ID；省略时返回全部技能概览'),
        days: z.number().int().min(0).max(3650).optional().default(0).describe('统计最近 N 天，0 表示全部'),
        project: z.string().optional().describe('项目 ID 或路径；省略时统计全部项目'),
        limitFiles: z.number().int().min(1).max(200).optional().default(30)
      }
    },
    async ({ skill, days, project, limitFiles }) => {
      try {
        const resolved = project ? await resolveProject(project) : undefined
        if (skill) {
          const result = await getSkillUsage(skill, { days, projectId: resolved?.id })
          return ok({
            ...result,
            skill: result.skill ? { ...result.skill, files: result.skill.files.slice(0, limitFiles) } : undefined
          })
        }
        const overview = await getUsageOverview({ days, projectId: resolved?.id })
        return ok({
          ...overview,
          skills: overview.skills.map((item) => ({ ...item, files: item.files.slice(0, limitFiles) }))
        })
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'get_usage_status',
    {
      title: 'Get usage status',
      description: '读取羽书本地用量索引状态，包括事件数、待回查行和上次扫描时间。',
      inputSchema: {}
    },
    async () => {
      try {
        return ok(await getUsageStatus())
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'scan_usage',
    {
      title: 'Scan usage',
      description: '增量扫描 OpenCode 会话库到羽书本地数据库。首次全量扫描可能较慢。',
      inputSchema: {
        rebuild: z.boolean().optional().default(false).describe('是否清空并重建索引'),
        days: z.number().int().min(0).max(3650).optional().default(0)
      }
    },
    async ({ rebuild, days }) => {
      try {
        const result = await scanUsage({ force: true, rebuild })
        return ok({ ...result, overview: await getUsageOverview({ days }) })
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'get_database_info',
    {
      title: 'Get database info',
      description: '读取羽书本地数据库的路径、大小、表行数和最近备份信息。',
      inputSchema: {}
    },
    async () => {
      try {
        return ok(await getDatabaseInfo())
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'list_skill_backups',
    {
      title: 'List skill backups',
      description: '列出羽书本地技能备份归档。',
      inputSchema: {}
    },
    async () => {
      try {
        return ok(await listSkillBackups())
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'create_skill_backup',
    {
      title: 'Create skill backup',
      description: '创建全局或项目技能备份。备份归档保存在羽书数据目录。',
      inputSchema: {
        scope: z.enum(['global', 'project']).optional().default('global'),
        project: z.string().optional().describe('项目备份时的项目 ID 或路径'),
        includeCompat: z.boolean().optional().default(false),
        note: z.string().optional()
      }
    },
    async ({ scope, project, includeCompat, note }) => {
      try {
        const resolved = scope === 'project' ? await resolveProject(project) : undefined
        return ok(await createSkillBackup({ scope, projectId: resolved?.id, includeCompat, note }))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'restore_skill_backup',
    {
      title: 'Restore skill backup',
      description: '把技能备份恢复到全局或项目 OpenCode 技能目录。覆盖会先自动备份；默认 dryRun。',
      inputSchema: {
        id: z.string().describe('备份 ID'),
        target: z.enum(['original', 'global', 'project']).optional().default('original'),
        project: z.string().optional().describe('目标项目 ID 或路径'),
        conflict: z.enum(['skip', 'overwrite', 'rename']).optional().default('skip'),
        dryRun: z.boolean().optional().default(true),
        confirm: z.boolean().optional().default(false)
      }
    },
    async ({ id, target, project, conflict, dryRun, confirm }) => {
      try {
        const resolved = project ? await resolveProject(project) : undefined
        const backup = await getSkillBackup(id)
        if (!backup) throw new AppError('BACKUP_NOT_FOUND', '备份不存在', 404)
        return ok(
          await restoreSkillBackup({
            backupId: id,
            target,
            projectId: resolved?.id ?? backup.projectId,
            conflict,
            dryRun,
            confirm
          })
        )
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'export_skill_backup',
    {
      title: 'Export skill backup',
      description: '把技能备份复制到指定 zip 路径。',
      inputSchema: {
        id: z.string(),
        path: z.string().describe('目标 zip 路径'),
        overwrite: z.boolean().optional().describe('是否覆盖已有 zip；默认拒绝覆盖')
      }
    },
    async ({ id, path: target, overwrite }) => {
      try {
        return ok({ path: await exportSkillBackup(id, target, { overwrite: Boolean(overwrite) }) })
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'import_skill_backup',
    {
      title: 'Import skill backup',
      description: '把外部技能备份 zip 导入羽书备份仓库（不直接写入技能目录）。',
      inputSchema: {
        path: z.string().describe('zip 路径'),
        note: z.string().optional()
      }
    },
    async ({ path: file, note }) => {
      try {
        return ok(await importSkillBackup({ archivePath: file, note }))
      } catch (error) {
        return fail(error)
      }
    }
  )

  server.registerTool(
    'delete_skill_backup',
    {
      title: 'Delete skill backup',
      description: '删除技能备份归档（移动到回收站）。需要 confirm=true。',
      inputSchema: {
        id: z.string(),
        confirm: z.boolean().optional().default(false)
      }
    },
    async ({ id, confirm }) => {
      try {
        if (!confirm) throw new AppError('CONFIRM_REQUIRED', '删除备份需要 confirm=true', 400)
        await deleteSkillBackup(id)
        return ok({ removed: true })
      } catch (error) {
        return fail(error)
      }
    }
  )

  return server
}

export async function startMcpServer(): Promise<void> {
  await ensureLegacyDataMigrated()
  const server = createMcpServer()
  const transport = new StdioServerTransport()
  await server.connect(transport)
}

if (process.argv[1] && /mcp\.(?:js|mjs|ts)$/.test(process.argv[1])) {
  startMcpServer().catch((error) => {
    console.error('羽书 MCP failed:', error)
    process.exit(1)
  })
}

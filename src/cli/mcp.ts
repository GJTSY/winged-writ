import fs from 'node:fs'
import path from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { ProjectIntroSchema, validateIntro } from '../core/intro.js'
import { ensureLegacyDataMigrated } from '../core/legacy-migration.js'
import { getProject } from '../core/projects.js'
import { scanSkills, getSkillDetail } from '../core/scanner.js'
import {
  readSkillTextFile,
  updateSkillBody,
  updateSkillMeta,
  writeSkillTextFile
} from '../core/skills.js'
import { createSkillWithActivation, validateSkill } from '../core/skill-authoring.js'
import {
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
  listProjects,
  listSkillBackups,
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
import { toApiError } from '../core/errors.js'

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, data }, null, 2) }] }
}

function fail(error: unknown) {
  const apiError = toApiError(error)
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
    throw new Error(`项目不存在或未导入：${value}`)
  }
  const current = findCurrentProjectPath()
  if (!current) throw new Error('当前目录不是羽书项目，请显式传 project 参数')
  const project = await getProject(current)
  if (!project) throw new Error(`当前目录未注册为项目：${current}`)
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

export async function startMcpServer(): Promise<void> {
  await ensureLegacyDataMigrated()
  const server = new McpServer(
    { name: 'writ', version: APP_VERSION },
    {
      instructions:
        '羽书 manages OpenCode skills and projects. Use set_project_intro when the user asks to generate or update a project introduction. Use set_project_skills to change which skills are active for a project; activation is written to the project OpenCode config. Project skills are activated by default when created with create_skill; pass activate:false to skip. Put a full SKILL.md body in create_skill.body and bundled scripts/references in create_skill.files, then run validate_skill. Bundled scripts are not registered as OpenCode tools; SKILL.md must explain how to invoke them. Use get_skill_usage to inspect local skill call and file usage statistics. Destructive operations (delete/trash) require explicit user confirmation.'
    }
  )

  server.registerTool(
    'list_skills',
    {
      title: 'List skills',
      description: '列出可用的 OpenCode 技能。可按项目路径扫描项目技能，也可列出全局技能。',
      inputSchema: {
        project: z.string().optional().describe('项目 ID 或路径；省略时使用当前目录所属项目'),
        query: z.string().optional().describe('按名称、ID、描述过滤'),
        scope: z.enum(['all', 'builtin', 'global', 'project', 'compat', 'custom']).optional().default('all')
      }
    },
    async ({ project, query, scope }) => {
      try {
        const projectPath = project ? (await resolveProject(project)).path : findCurrentProjectPath() ?? undefined
        const scan = projectPath
          ? await scanProjectSkills(projectPath).then((result) => result.skills)
          : (await scanSkills({ includeBuiltins: true, queryOpencode: true })).skills
        const needle = (query ?? '').trim().toLowerCase()
        const skills = scan
          .filter((skill) => !scope || scope === 'all' || skill.scope === scope)
          .filter((skill) => !needle || `${skill.id} ${skill.name} ${skill.description}`.toLowerCase().includes(needle))
          .map((skill) => ({
            key: skill.key,
            id: skill.id,
            name: skill.name,
            description: skill.description,
            scope: skill.scope,
            source: skill.sourceLabel,
            editable: skill.editable,
            registered: skill.registered,
            shadowed: skill.shadowed,
            autoinvoke: skill.autoinvoke,
            fileCount: skill.fileCount,
            warnings: skill.warnings.map((warning) => warning.message)
          }))
        return ok({ skills, count: skills.length })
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
        '创建一个新的技能目录和 SKILL.md。可一次写入 body 与 scripts/references 文本文件；项目技能默认激活并同步策略。脚本不会自动注册为工具，SKILL.md 必须说明调用方式。',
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
        activate: z.boolean().optional().default(true).describe('项目技能创建后是否自动激活并同步')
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
      description: '创建一个新项目目录并注册到羽书。',
      inputSchema: {
        parentDir: z.string(),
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
        '更新项目名称、类型、内置技能开关、严格模式、同步开关或项目介绍注入。更改激活相关字段后会重新同步 OpenCode 配置。',
      inputSchema: {
        project: z.string().optional(),
        name: z.string().optional(),
        projectType: z.enum(['real', 'coursework', 'experiment', 'other']).optional(),
        includeBuiltins: z.boolean().optional(),
        strictSkills: z.boolean().optional(),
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
      description: '读取项目可用技能、已激活技能和 OpenCode 同步状态。',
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
        '设置项目激活的技能。未激活的技能会通过项目 OpenCode policies 被隐藏。先调用 get_project_skills 获取可用 ID。',
      inputSchema: {
        project: z.string().optional(),
        activeSkillIds: z.array(z.string()),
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
      description: '把项目激活状态写入 OpenCode 配置。',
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
        '检查项目配置里的 deny 策略；deep=true 时调用免费模型列出真实可见技能（会创建 OpenCode 会话）。',
      inputSchema: {
        project: z.string().optional(),
        deep: z.boolean().optional().default(false),
        model: z.string().optional().describe('深度验证模型，默认 opencode-go/hy4-flash-free')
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
        if (!backup) throw new Error('备份不存在')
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
        path: z.string().describe('目标 zip 路径')
      }
    },
    async ({ id, path: target }) => {
      try {
        return ok({ path: await exportSkillBackup(id, target) })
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
        if (!confirm) throw new Error('删除备份需要 confirm=true')
        await deleteSkillBackup(id)
        return ok({ removed: true })
      } catch (error) {
        return fail(error)
      }
    }
  )

  const transport = new StdioServerTransport()
  await server.connect(transport)
}

if (process.argv[1] && /mcp\.(?:js|mjs|ts)$/.test(process.argv[1])) {
  startMcpServer().catch((error) => {
    console.error('羽书 MCP failed:', error)
    process.exit(1)
  })
}

import fs from 'node:fs/promises'
import { Command } from 'commander'
import { createTwoFilesPatch } from 'diff'
import { emptyIntro, detectProjectIntro } from '../core/intro.js'
import { getProject, listProjects } from '../core/projects.js'
import { getSkillDetail, scanSkills } from '../core/scanner.js'
import {
  trashSkill,
  updateSkillBody,
  updateSkillMeta
} from '../core/skills.js'
import { createSkillWithActivation, validateSkill } from '../core/skill-authoring.js'
import {
  applyProjectTypePreset,
  backupDatabase,
  checkDatabase,
  clearUsageHistory,
  createProjectAndPreset,
  createSkillBackup,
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
  listSkillBackups,
  previewProject,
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
import type { ProjectType } from '../shared/types.js'
import { loadAppConfig } from '../core/config.js'
import { getOpencodeStatus } from '../core/opencode.js'
import { getGlobalSkillSources, APP_DATA_DIR, CONFIG_PATH, PROJECTS_PATH } from '../core/paths.js'
import { ensureLegacyDataMigrated } from '../core/legacy-migration.js'
import { toApiError } from '../core/errors.js'
import { APP_VERSION } from '../shared/version.js'
import { startMcpServer } from './mcp.js'

const VERSION = APP_VERSION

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

async function resolveProjectArg(value?: string) {
  if (value?.trim()) {
    const project = await getProject(value.trim())
    if (!project) throw new Error(`项目不存在：${value}`)
    return project
  }
  const current = await getProject(process.cwd())
  if (!current) throw new Error('当前目录不是羽书项目；请传入项目 ID 或已导入的项目路径')
  return current
}

function printSkillsTable(skills: Awaited<ReturnType<typeof scanSkills>>['skills']): void {
  for (const skill of skills) {
    const badges = [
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

const program = new Command()
program
  .name('writ')
  .description('羽书 - OpenCode 技能与项目管理器')
  .version(VERSION)

const skills = program.command('skills').description('技能相关操作')

skills
  .command('list [project]')
  .description('扫描并列出技能')
  .option('--json', '输出 JSON')
  .action(async (project: string | undefined, options: { json?: boolean }) => {
    const scan = await scanSkills({ projectPath: project, includeBuiltins: true, queryOpencode: true })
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
  .option('--project <path>', '项目路径')
  .option('--json', '输出 JSON')
  .action(async (key: string, options: { project?: string; json?: boolean }) => {
    const detail = await getSkillDetail(key, {
      projectPath: options.project,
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
  .option('--project <path>', '项目路径')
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
      const meta: Record<string, unknown> = {}
      if (options.name !== undefined) meta.name = options.name
      if (options.description !== undefined) meta.description = options.description
      if (options.autoinvoke !== undefined) meta.autoinvoke = options.autoinvoke === 'true'
      if (options.bodyFile) {
        const body = await readInputFile(options.bodyFile)
        await updateSkillBody(key, body, { projectPath: options.project })
      }
      if (Object.keys(meta).length) {
        await updateSkillMeta(key, meta, { projectPath: options.project })
      }
      const detail = await getSkillDetail(key, {
        projectPath: options.project,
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
  .option('--project <path>', '项目路径')
  .option('--confirm', '确认删除')
  .option('--json', '输出 JSON')
  .action(async (key: string, options: { project?: string; confirm?: boolean; json?: boolean }) => {
    if (!options.confirm) throw new Error('删除技能需要 --confirm')
    const result = await trashSkill(key, { projectPath: options.project })
    if (options.json) printJson(result)
    else console.log(`已移入回收站：${result.trashPath}`)
  })

skills
  .command('create <id>')
  .description('创建技能')
  .option('--name <name>', '技能显示标题（建议中文），不影响技能 ID')
  .option('--description <text>', 'description')
  .option('--scope <scope>', 'global 或 project', 'global')
  .option('--project <path>', '项目路径')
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
      const scope = options.scope === 'project' ? 'project' : 'global'
      if (scope === 'project' && !options.project) throw new Error('项目技能需要 --project')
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
        projectPath: options.project,
        template: (options.template as 'blank' | 'code-review' | 'docs' | 'data') ?? 'blank',
        body,
        files,
        activate: options.activate !== false
      })
      if (options.json) printJson(result)
      else {
        console.log(`已创建 ${result.path}`)
        if (result.activation === 'active') console.log(`已激活到项目 ${result.id}`)
        else if (result.activation === 'inactive') console.log('未激活；可在项目中启用')
        else if (result.activation === 'sync-disabled') console.log('已加入项目激活列表；项目未开启策略同步')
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
  .option('--project <project>', '项目 ID 或路径')
  .option('--json', '输出 JSON')
  .action(async (key: string, options: { project?: string; json?: boolean }) => {
    const project = options.project ? await resolveProjectArg(options.project) : undefined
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
  })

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
    const project = await importProjectAndPreset({
      path: target,
      name: options.name,
      projectType: options.type as 'real' | 'coursework' | 'experiment' | 'other'
    })
    if (options.json) printJson(project)
    else console.log(`已导入 ${project.name} (${project.id}) -> ${project.path}`)
  })

projects
  .command('create <parentDir> <name>')
  .description('新建项目')
  .option('--type <type>', 'real | coursework | experiment | other', 'real')
  .option('--json', '输出 JSON')
  .action(async (parentDir: string, name: string, options: { type?: string; json?: boolean }) => {
    const project = await createProjectAndPreset({
      parentDir,
      name,
      projectType: options.type as 'real' | 'coursework' | 'experiment' | 'other'
    })
    if (options.json) printJson(project)
    else console.log(`已创建 ${project.name} (${project.id}) -> ${project.path}`)
  })

projects
  .command('update [project]')
  .description('更新项目设置')
  .option('--name <name>')
  .option('--type <type>', 'real | coursework | experiment | other')
  .option('--include-builtins <boolean>')
  .option('--strict <boolean>')
  .option('--sync <boolean>')
  .option('--inject-intro <boolean>')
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
        json?: boolean
      }
    ) => {
      const resolved = await resolveProjectArg(project)
      const patch: {
        name?: string
        projectType?: ProjectType
        includeBuiltins?: boolean
        strictSkills?: boolean
        syncEnabled?: boolean
        injectIntro?: boolean
      } = {}
      if (options.name !== undefined) patch.name = options.name
      if (options.type !== undefined) patch.projectType = options.type as ProjectType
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
  .description('从羽书移除项目（不删除源码）')
  .option('--delete-metadata', '同时把 .writ 移入回收站')
  .option('--confirm', '确认移除')
  .option('--json', '输出 JSON')
  .action(
    async (
      project: string | undefined,
      options: { deleteMetadata?: boolean; confirm?: boolean; json?: boolean }
    ) => {
      if (!options.confirm) throw new Error('移除项目需要 --confirm')
      const resolved = await resolveProjectArg(project)
      const result = await removeProject(resolved.id, Boolean(options.deleteMetadata))
      if (options.json) printJson(result)
      else console.log('已从项目列表移除')
    }
  )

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
  .description('查看或设置项目激活技能')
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
  .description('同步项目技能激活状态到 OpenCode')
  .option('--json', '输出 JSON')
  .action(async (project: string | undefined, options: { json?: boolean }) => {
    const resolved = await resolveProjectArg(project)
    const status = await syncProject(resolved.id)
    if (options.json) printJson(status)
    else console.log(`${status.state}: ${status.message ?? ''}`)
  })

program
  .command('verify [project]')
  .description('验证 OpenCode 是否真的隐藏了未激活技能')
  .option('--deep', '调用免费模型列出真实可见技能（会创建 OpenCode 会话）')
  .option('--model <model>', '深度验证模型', 'opencode-go/hy4-flash-free')
  .option('--json', '输出 JSON')
  .action(async (project: string | undefined, options: { deep?: boolean; model?: string; json?: boolean }) => {
    const resolved = await resolveProjectArg(project)
    const status = await verifyProject(resolved.id, { deep: options.deep, model: options.model })
    if (options.json) printJson(status)
    else {
      console.log(`${status.state}: ${status.message ?? ''}`)
      if (status.modelVisibleSkillIds?.length) {
        console.log(`模型可见: ${status.modelVisibleSkillIds.join(', ')}`)
      }
      if (status.stillVisibleInactiveSkillIds?.length) {
        console.log(`仍然可见: ${status.stillVisibleInactiveSkillIds.join(', ')}`)
      }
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
        return
      }
      const overview = await getUsageOverview({ days, projectId: project?.id, dbPath: options.db })
      if (options.json) printJson(overview)
      else printUsageOverview(overview)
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
      const scope = options.scope === 'project' ? 'project' : 'global'
      const project = options.project ? await resolveProjectArg(options.project) : undefined
      if (scope === 'project' && !project) throw new Error('项目备份需要 --project')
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
      const restore = await getSkillBackup(id)
      if (!restore) throw new Error('备份不存在')
      const project = options.project ? await resolveProjectArg(options.project) : undefined
      const result = await restoreSkillBackup({
        backupId: id,
        target: (options.target as 'original' | 'global' | 'project') ?? 'original',
        projectId: project?.id ?? restore.projectId,
        conflict: (options.conflict as 'skip' | 'overwrite' | 'rename') ?? 'skip',
        dryRun: Boolean(options.dryRun),
        confirm: Boolean(options.yes)
      })
      if (options.json) printJson(result)
      else {
        console.log(`目标：${result.targetPath}`)
        for (const item of result.items) console.log(`${item.action.padEnd(10)} ${item.skillId}`)
        console.log(`新增 ${result.added}，覆盖 ${result.overwritten}，跳过 ${result.skipped}`)
      }
    }
  )

backup
  .command('export <id> <path>')
  .description('导出技能备份为 zip')
  .action(async (id: string, target: string) => {
    console.log(await exportSkillBackup(id, target))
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
    const [config, opencode, usageDb] = await Promise.all([
      loadAppConfig(),
      getOpencodeStatus(true),
      getUsageDbInfo()
    ])
    const data = {
      version: VERSION,
      dataDir: APP_DATA_DIR,
      configPath: CONFIG_PATH,
      projectsPath: PROJECTS_PATH,
      globalSources: getGlobalSkillSources().map((item) => item.path),
      opencode,
      usage: { dbPath: usageDb.path ?? null, dataDir: usageDb.dataDir },
      api: { enabled: config.api.enabled, port: config.api.port }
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

ensureLegacyDataMigrated()
  .then(() => program.parseAsync(process.argv))
  .catch((error) => {
    const apiError = toApiError(error)
    console.error(`error: ${apiError.message}`)
    if (process.env.WRIT_DEBUG) console.error(error)
    process.exit(1)
  })

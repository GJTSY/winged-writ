import fs from 'node:fs/promises'
import { Command } from 'commander'
import { createTwoFilesPatch } from 'diff'
import { emptyIntro, detectProjectIntro } from '../core/intro.js'
import { getProject, listProjects } from '../core/projects.js'
import { getSkillDetail, scanSkills } from '../core/scanner.js'
import {
  createSkill,
  trashSkill,
  updateSkillBody,
  updateSkillMeta
} from '../core/skills.js'
import {
  createProjectAndPreset,
  getProjectIntroData,
  getProjectOverview,
  importProjectAndPreset,
  previewProject,
  setProjectActiveSkills,
  setProjectIntro,
  setProjectSettings,
  syncProject,
  verifyProject
} from '../core/services.js'
import { removeProject } from '../core/projects.js'
import type { ProjectType } from '../shared/types.js'
import { loadAppConfig } from '../core/config.js'
import { getOpencodeStatus } from '../core/opencode.js'
import { getGlobalSkillSources, APP_DATA_DIR, CONFIG_PATH, PROJECTS_PATH } from '../core/paths.js'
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
  if (!current) throw new Error('当前目录不是 SkillDeck 项目；请传入项目 ID 或已导入的项目路径')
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

const program = new Command()
program
  .name('skilldeck')
  .description('SkillDeck - OpenCode 技能与项目管理器')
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
  .option('--name <name>')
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
  .option('--name <name>', '显示名称')
  .option('--description <text>', 'description')
  .option('--scope <scope>', 'global 或 project', 'global')
  .option('--project <path>', '项目路径')
  .option('--template <template>', 'blank | code-review | docs | data', 'blank')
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
        json?: boolean
      }
    ) => {
      const scope = options.scope === 'project' ? 'project' : 'global'
      if (scope === 'project' && !options.project) throw new Error('项目技能需要 --project')
      const result = await createSkill({
        id,
        name: options.name ?? id,
        description: options.description ?? '',
        scope,
        projectPath: options.project,
        template: (options.template as 'blank' | 'code-review' | 'docs' | 'data') ?? 'blank'
      })
      if (options.json) printJson(result)
      else console.log(`已创建 ${result.path}`)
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
  .description('从 SkillDeck 移除项目（不删除源码）')
  .option('--delete-metadata', '同时把 .skilldeck 移入回收站')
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
  .command('doctor')
  .description('输出环境诊断')
  .option('--json', '输出 JSON')
  .action(async (options: { json?: boolean }) => {
    const [config, opencode] = await Promise.all([loadAppConfig(), getOpencodeStatus(true)])
    const data = {
      version: VERSION,
      dataDir: APP_DATA_DIR,
      configPath: CONFIG_PATH,
      projectsPath: PROJECTS_PATH,
      globalSources: getGlobalSkillSources().map((item) => item.path),
      opencode,
      api: { enabled: config.api.enabled, port: config.api.port }
    }
    if (options.json) printJson(data)
    else console.log(JSON.stringify(data, null, 2))
  })

program
  .command('mcp')
  .description('启动 SkillDeck MCP stdio 服务器')
  .action(async () => {
    await startMcpServer()
  })

program.parseAsync(process.argv).catch((error) => {
  const apiError = toApiError(error)
  console.error(`error: ${apiError.message}`)
  if (process.env.SKILLDECK_DEBUG) console.error(error)
  process.exit(1)
})

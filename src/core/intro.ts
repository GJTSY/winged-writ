import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type {
  IntroValidationIssue,
  IntroValidationResult,
  ProjectIntro,
  ProjectType,
  TechItem
} from '../shared/types.js'
import { atomicWriteText, backupFile, pathExists, readJsonFile, readTextFile, writeJsonFile } from './fs-utils.js'

const FeatureStatusSchema = z.enum(['planned', 'in-progress', 'done'])
const IntroStatusSchema = z.enum(['planning', 'active', 'paused', 'done', 'archived'])

export const ProjectIntroSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  name: z.string().trim().min(1, '项目名称不能为空'),
  tagline: z.string().optional().default(''),
  summary: z.string().optional().default(''),
  status: IntroStatusSchema.default('active'),
  techStack: z
    .array(
      z.object({
        name: z.string().trim().min(1),
        category: z.string().optional(),
        version: z.string().optional(),
        note: z.string().optional()
      })
    )
    .default([]),
  features: z
    .array(
      z.object({
        title: z.string().trim().min(1),
        description: z.string().optional(),
        status: FeatureStatusSchema.default('planned')
      })
    )
    .default([]),
  architecture: z.string().optional().default(''),
  directoryGuide: z
    .array(z.object({ path: z.string().trim().min(1), purpose: z.string().trim().min(1) }))
    .default([]),
  gettingStarted: z
    .array(
      z.object({
        step: z.string().trim().min(1),
        command: z.string().optional(),
        note: z.string().optional()
      })
    )
    .default([]),
  conventions: z.array(z.string()).default([]),
  roadmap: z.array(z.string()).default([]),
  links: z.array(z.object({ label: z.string().trim().min(1), url: z.string().trim().min(1) })).default([]),
  updatedAt: z.string().optional()
})

export function emptyIntro(name: string): ProjectIntro {
  return {
    schemaVersion: 1,
    name,
    tagline: '',
    summary: '',
    status: 'active',
    techStack: [],
    features: [],
    architecture: '',
    directoryGuide: [],
    gettingStarted: [],
    conventions: [],
    roadmap: [],
    links: [],
    updatedAt: new Date().toISOString()
  }
}

function issuesFromZod(error: z.ZodError): IntroValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.length ? issue.path.join('.') : '(root)',
    message: issue.message
  }))
}

export function validateIntro(input: unknown): IntroValidationResult {
  const parsed = ProjectIntroSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, issues: issuesFromZod(parsed.error) }
  }
  return { ok: true, data: parsed.data, issues: [] }
}

export function introPath(projectPath: string): string {
  return path.join(projectPath, '.writ', 'intro.json')
}

export function legacyIntroPath(projectPath: string): string {
  return path.join(projectPath, '.skilldeck', 'intro.json')
}

export function projectMarkdownPath(projectPath: string): string {
  return path.join(projectPath, '.writ', 'PROJECT.md')
}

export function legacyProjectMarkdownPath(projectPath: string): string {
  return path.join(projectPath, '.skilldeck', 'PROJECT.md')
}

export async function readProjectIntro(projectPath: string): Promise<{
  intro: ProjectIntro | null
  issues: IntroValidationIssue[]
}> {
  const current = await pathExists(introPath(projectPath))
  const file = current ? introPath(projectPath) : legacyIntroPath(projectPath)
  let text: string
  try {
    text = (await readTextFile(file)).text
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { intro: null, issues: [] }
    return {
      intro: null,
      issues: [{ path: '(file)', message: `无法读取项目介绍：${error instanceof Error ? error.message : String(error)}` }]
    }
  }
  if (!text.trim()) {
    return { intro: null, issues: [{ path: '(json)', message: '项目介绍文件为空' }] }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return {
      intro: null,
      issues: [
        {
          path: '(json)',
          message: `项目介绍 JSON 语法错误：${error instanceof Error ? error.message : String(error)}`
        }
      ]
    }
  }
  const result = validateIntro(raw)
  return { intro: result.data ?? null, issues: result.issues }
}

export async function writeProjectIntro(
  projectPath: string,
  input: unknown,
  options: { projectType?: ProjectType } = {}
): Promise<ProjectIntro> {
  const result = validateIntro(input)
  if (!result.ok || !result.data) {
    throw new Error(`项目介绍格式不正确：${result.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`)
  }
  const intro: ProjectIntro = { ...result.data, updatedAt: new Date().toISOString() }
  if (await pathExists(introPath(projectPath))) {
    await backupFile(introPath(projectPath), 'intro', path.basename(path.resolve(projectPath)), 'intro.json')
  }
  await writeJsonFile(introPath(projectPath), intro)
  await writeProjectMarkdown(projectPath, intro, options.projectType)
  return intro
}

export function introCompleteness(intro: ProjectIntro | null): number {
  if (!intro) return 0
  const checks = [
    Boolean(intro.tagline?.trim()),
    Boolean(intro.summary.trim()),
    intro.techStack.length > 0,
    intro.features.length > 0,
    Boolean(intro.architecture?.trim()),
    intro.directoryGuide.length > 0,
    intro.gettingStarted.length > 0,
    intro.conventions.length > 0,
    intro.roadmap.length > 0,
    intro.links.length > 0
  ]
  return Math.round((checks.filter(Boolean).length / checks.length) * 100)
}

function statusLabel(status: string): string {
  return (
    {
      planning: '规划中',
      active: '进行中',
      paused: '暂停',
      done: '已完成',
      archived: '已归档',
      planned: '计划中',
      'in-progress': '进行中'
    }[status] ?? status
  )
}

export function introToMarkdown(intro: ProjectIntro, projectType?: ProjectType): string {
  const lines: string[] = []
  lines.push('<!-- Generated by 羽书 from .writ/intro.json. Do not edit this file directly. -->')
  lines.push('')
  lines.push(`# ${intro.name}`)
  if (intro.tagline) lines.push('', `> ${intro.tagline}`)
  lines.push('', `状态：${statusLabel(intro.status)}`)
  if (intro.summary.trim()) {
    lines.push('', '## 项目简介', '', intro.summary.trim())
  }
  if (intro.techStack.length) {
    lines.push('', '## 技术栈')
    const groups = new Map<string, TechItem[]>()
    for (const item of intro.techStack) {
      const category = item.category?.trim() || '其他'
      const list = groups.get(category) ?? []
      list.push(item)
      groups.set(category, list)
    }
    for (const [category, items] of groups) {
      lines.push('', `### ${category}`)
      for (const item of items) {
        const version = item.version ? ` ${item.version}` : ''
        lines.push(`- ${item.name}${version}${item.note ? `：${item.note}` : ''}`)
      }
    }
  }
  if (intro.features.length) {
    lines.push('', '## 核心功能')
    for (const feature of intro.features) {
      lines.push(`- [${statusLabel(feature.status)}] ${feature.title}${feature.description ? `：${feature.description}` : ''}`)
    }
  }
  if (intro.architecture?.trim()) {
    lines.push('', '## 架构说明', '', intro.architecture.trim())
  }
  if (intro.directoryGuide.length) {
    lines.push('', '## 目录导览', '', '| 路径 | 说明 |', '| --- | --- |')
    for (const item of intro.directoryGuide) {
      lines.push(`| \`${item.path}\` | ${item.purpose.replace(/\|/g, '\\|')} |`)
    }
  }
  if (intro.gettingStarted.length) {
    lines.push('', '## 快速开始')
    for (const item of intro.gettingStarted) {
      lines.push('', `### ${item.step}`)
      if (item.command) lines.push('', '```sh', item.command, '```')
      if (item.note) lines.push('', item.note)
    }
  }
  if (intro.conventions.length) {
    lines.push('', '## 开发约定')
    for (const item of intro.conventions) lines.push(`- ${item}`)
  }
  if (intro.roadmap.length) {
    lines.push('', '## 路线图')
    for (const item of intro.roadmap) lines.push(`- ${item}`)
  }
  if (intro.links.length) {
    lines.push('', '## 相关链接')
    for (const item of intro.links) lines.push(`- [${item.label}](${item.url})`)
  }
  if (projectType === 'real') {
    lines.push(
      '',
      '## 工作上下文',
      '',
      '这是一个真实软件项目，不是课程作业。除非项目已经明确激活作业/交付类技能，不要套用作业、实验报告、PPT/展板或提交包流程。'
    )
  } else if (projectType === 'coursework') {
    lines.push(
      '',
      '## 工作上下文',
      '',
      '这是一个课程/实验项目，可以使用项目已激活的作业、实验报告、展示或交付类技能。'
    )
  }
  lines.push('')
  return lines.join('\n')
}

export async function writeProjectMarkdown(
  projectPath: string,
  intro: ProjectIntro,
  projectType?: ProjectType
): Promise<string> {
  const file = projectMarkdownPath(projectPath)
  await atomicWriteText(file, introToMarkdown(intro, projectType))
  return file
}

async function readJsonIfExists(file: string): Promise<Record<string, unknown> | null> {
  try {
    const info = await readTextFile(file)
    if (!info.text.trim()) return null
    return JSON.parse(info.text) as Record<string, unknown>
  } catch {
    return null
  }
}

function addTech(items: TechItem[], name: string, category: string, version?: string): void {
  if (!items.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
    items.push({ name, category, version })
  }
}

function packageTech(dependencies: Record<string, string>): TechItem[] {
  const tech: TechItem[] = []
  const map: Array<[string, string, string]> = [
    ['electron', 'Electron', '桌面框架'],
    ['react', 'React', '前端框架'],
    ['react-dom', 'React DOM', '前端框架'],
    ['next', 'Next.js', '前端框架'],
    ['vue', 'Vue', '前端框架'],
    ['nuxt', 'Nuxt', '前端框架'],
    ['svelte', 'Svelte', '前端框架'],
    ['@angular/core', 'Angular', '前端框架'],
    ['vite', 'Vite', '构建工具'],
    ['typescript', 'TypeScript', '语言'],
    ['tailwindcss', 'Tailwind CSS', '样式'],
    ['express', 'Express', '后端框架'],
    ['hono', 'Hono', '后端框架'],
    ['fastify', 'Fastify', '后端框架'],
    ['@nestjs/core', 'NestJS', '后端框架'],
    ['prisma', 'Prisma', '数据库 ORM'],
    ['drizzle-orm', 'Drizzle ORM', '数据库 ORM'],
    ['mongoose', 'Mongoose', '数据库 ORM'],
    ['vitest', 'Vitest', '测试'],
    ['jest', 'Jest', '测试'],
    ['playwright', 'Playwright', '测试']
  ]
  for (const [name, display, category] of map) {
    if (dependencies[name]) addTech(tech, display, category, dependencies[name])
  }
  return tech
}

function pythonTech(files: Record<string, string>): TechItem[] {
  const tech: TechItem[] = []
  const content = `${files['requirements.txt'] ?? ''}\n${files['pyproject.toml'] ?? ''}\n${files['Pipfile'] ?? ''}`.toLowerCase()
  const map: Array<[string, string, string]> = [
    ['fastapi', 'FastAPI', '后端框架'],
    ['django', 'Django', '后端框架'],
    ['flask', 'Flask', '后端框架'],
    ['torch', 'PyTorch', '机器学习'],
    ['ultralytics', 'Ultralytics', '计算机视觉'],
    ['tensorflow', 'TensorFlow', '机器学习'],
    ['pandas', 'Pandas', '数据处理'],
    ['numpy', 'NumPy', '数据处理'],
    ['streamlit', 'Streamlit', '数据应用'],
    ['gradio', 'Gradio', '数据应用']
  ]
  for (const [name, display, category] of map) {
    if (content.includes(name)) addTech(tech, display, category)
  }
  if (Object.keys(files).some((file) => file === 'requirements.txt' || file === 'pyproject.toml' || file === 'Pipfile')) {
    addTech(tech, 'Python', '语言')
  }
  return tech
}

function readFirstParagraph(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const paragraph: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('![') || trimmed.startsWith('[![') || trimmed.startsWith('---')) {
      if (paragraph.length) break
      continue
    }
    paragraph.push(trimmed)
    if (paragraph.join(' ').length > 500) break
  }
  return paragraph.join(' ').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').slice(0, 600)
}

export async function detectProjectIntro(projectPath: string, fallbackName: string): Promise<ProjectIntro> {
  const techStack: TechItem[] = []
  const packageJson = await readJsonIfExists(path.join(projectPath, 'package.json'))
  let name = fallbackName
  let tagline = ''
  if (packageJson) {
    if (typeof packageJson.name === 'string' && packageJson.name.trim()) name = packageJson.name.trim()
    if (typeof packageJson.description === 'string') tagline = packageJson.description.trim()
    const deps = {
      ...((packageJson.dependencies as Record<string, string>) ?? {}),
      ...((packageJson.devDependencies as Record<string, string>) ?? {})
    }
    techStack.push(...packageTech(deps))
  }

  const pythonFiles: Record<string, string> = {}
  for (const file of ['requirements.txt', 'pyproject.toml', 'Pipfile']) {
    try {
      pythonFiles[file] = (await readTextFile(path.join(projectPath, file))).text
    } catch {
      // ignore
    }
  }
  techStack.push(...pythonTech(pythonFiles))

  const rootFiles = await fs.readdir(projectPath).catch(() => [] as string[])
  if (await pathExists(path.join(projectPath, 'pom.xml'))) {
    addTech(techStack, 'Java', '语言')
    addTech(techStack, 'Maven', '构建工具')
    const pom = (await readTextFile(path.join(projectPath, 'pom.xml'))).text
    if (/spring-boot/i.test(pom)) addTech(techStack, 'Spring Boot', '后端框架')
  }
  const gradleKts = await pathExists(path.join(projectPath, 'build.gradle.kts'))
  const gradleGroovy = await pathExists(path.join(projectPath, 'build.gradle'))
  if (gradleKts || gradleGroovy) {
    addTech(techStack, 'Gradle', '构建工具')
    let gradleText = ''
    try {
      gradleText = (await readTextFile(path.join(projectPath, gradleKts ? 'build.gradle.kts' : 'build.gradle'))).text
    } catch {
      gradleText = ''
    }
    if (gradleKts || /kotlin|org\.jetbrains\.kotlin/i.test(gradleText)) {
      addTech(techStack, 'Kotlin', '语言')
    } else if (/\bjava\b/i.test(gradleText) || rootFiles.includes('src')) {
      const hasKotlin = rootFiles.some((file) => file.endsWith('.kt') || file.endsWith('.kts'))
      if (!hasKotlin) addTech(techStack, 'Java', '语言')
    }
  }
  if (await pathExists(path.join(projectPath, 'Cargo.toml'))) {
    addTech(techStack, 'Rust', '语言')
    addTech(techStack, 'Cargo', '构建工具')
  }
  if (await pathExists(path.join(projectPath, 'go.mod'))) {
    addTech(techStack, 'Go', '语言')
  }
  if (rootFiles.some((file) => file.endsWith('.csproj') || file.endsWith('.sln'))) {
    addTech(techStack, 'C#', '语言')
    addTech(techStack, '.NET', '运行时')
  }

  let summary = ''
  try {
    const readme = (await readTextFile(path.join(projectPath, 'README.md'))).text
    summary = readFirstParagraph(readme)
  } catch {
    // ignore
  }

  const directoryGuide: Array<{ path: string; purpose: string }> = []
  const knownDirs: Array<[string, string]> = [
    ['src', '源代码'],
    ['app', '应用代码'],
    ['packages', '多包项目'],
    ['public', '静态资源'],
    ['tests', '测试'],
    ['test', '测试'],
    ['docs', '文档'],
    ['scripts', '脚本'],
    ['resources', '资源'],
    ['assets', '素材']
  ]
  for (const [dir, purpose] of knownDirs) {
    if (rootFiles.includes(dir)) directoryGuide.push({ path: dir, purpose })
  }

  const gettingStarted: ProjectIntro['gettingStarted'] = []
  if (packageJson?.scripts && typeof packageJson.scripts === 'object') {
    const scripts = packageJson.scripts as Record<string, string>
    for (const [script, label] of [
      ['install', '安装依赖'],
      ['dev', '开发模式'],
      ['build', '构建'],
      ['test', '运行测试']
    ] as const) {
      const command = script === 'install' ? 'npm install' : scripts[script] ? `npm run ${script}` : ''
      if (command) gettingStarted.push({ step: label, command })
    }
  }
  if (pythonFiles['requirements.txt']) {
    gettingStarted.push({ step: '安装 Python 依赖', command: 'pip install -r requirements.txt' })
  } else if (pythonFiles['Pipfile']) {
    gettingStarted.push({ step: '安装 Python 依赖', command: 'pipenv install' })
  } else if (pythonFiles['pyproject.toml']) {
    gettingStarted.push({ step: '安装 Python 依赖', command: 'pip install -e .' })
  }
  if (rootFiles.includes('main.py')) gettingStarted.push({ step: '运行', command: 'python main.py' })
  if (rootFiles.includes('app.py')) gettingStarted.push({ step: '运行', command: 'python app.py' })

  return {
    schemaVersion: 1,
    name,
    tagline,
    summary,
    status: 'active',
    techStack,
    features: [],
    architecture: '',
    directoryGuide,
    gettingStarted,
    conventions: [],
    roadmap: [],
    links: rootFiles.includes('README.md') ? [{ label: 'README', url: 'README.md' }] : [],
    updatedAt: new Date().toISOString()
  }
}

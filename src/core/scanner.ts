import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import type {
  RegistryPluginSummary,
  SkillDetail,
  SkillFileInfo,
  SkillSourceInfo,
  SkillSummary,
  SkillWarning
} from '../shared/types.js'
import { builtinSkillTitle } from './builtin-skills.js'
import { getSkillMeta, parseSkillDocument } from './frontmatter.js'
import { isCanonicalDirectory } from './path-identity.js'
import { lintSkillContent } from './skill-lint.js'
import type { RegisteredSkill } from './opencode.js'
import { saveSkillCache } from './skill-cache.js'
import { applySkillClassificationStaleness, attachSkillClassifications } from './skill-classification.js'
import { deriveSkillForm } from '../shared/skill-insights.js'
import { attachSkillPreferences } from './skill-preference.js'
import {
  GLOBAL_CATALOG_LOCATION_KEY,
  readRegistryPluginCatalog,
  readRegistrySkillCatalog,
  refreshRegistryCatalog,
  summarizeRegisteredSkills
} from './skill-catalog.js'
import {
  getGlobalSkillSources,
  getOpencodeConfigDir,
  getProjectSkillSources,
  isSubPath,
  resolveUserPath,
  toPosix
} from './paths.js'
import {
  isProbablyTextFile,
  isTextExtension,
  pathExists,
  readTextFile,
  walkSkillFiles
} from './fs-utils.js'

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode',
  '.pytest_cache',
  '.mypy_cache'
])

const MAX_DEPTH = 6

export interface ScanOptions {
  projectPath?: string
  includeBuiltins?: boolean
  extraSources?: string[]
  queryOpencode?: boolean
}

export interface ScanResult {
  skills: SkillSummary[]
  sources: SkillSourceInfo[]
  registered: RegisteredSkill[]
  registryPlugins?: RegistryPluginSummary[]
  opencodeError?: string
  scannedAt: string
}

interface RawSkill {
  source: SkillSourceInfo
  id: string
  skillFile: string
  flat: boolean
}

function slug(value: string): string {
  const normalized = process.platform === 'win32' ? value.toLowerCase() : value
  return createHash('sha1').update(normalized).digest('hex').slice(0, 10)
}

function skillKey(sourceId: string, id: string, skillFile: string): string {
  return `${sourceId}::${id}::${slug(toPosix(skillFile))}`
}

function source(
  id: string,
  label: string,
  sourcePath: string,
  scope: SkillSourceInfo['scope'],
  priority: number,
  writable: boolean,
  note?: string
): SkillSourceInfo {
  return {
    id,
    label,
    path: sourcePath,
    scope,
    writable,
    kind: 'directory',
    priority,
    note
  }
}

async function readSkillsEntries(configPath: string, baseDir: string): Promise<string[]> {
  try {
    const info = await readTextFile(configPath)
    if (!info.text.trim()) return []
    const parsed = parseJsonc(info.text, [], { allowTrailingComma: true }) as Record<string, unknown> | undefined
    if (!parsed) return []
    const skills = parsed.skills
    let entries: unknown[] = []
    if (Array.isArray(skills)) entries = skills
    else if (skills && typeof skills === 'object') {
      const object = skills as Record<string, unknown>
      if (Array.isArray(object.paths)) entries = object.paths
    }
    return entries
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .filter((entry) => !/^https?:\/\//i.test(entry))
      .map((entry) => resolveUserPath(entry, baseDir))
  } catch {
    return []
  }
}

function configFiles(dir: string): string[] {
  return [
    path.join(dir, 'opencode.jsonc'),
    path.join(dir, 'opencode.json'),
    path.join(dir, '.opencode', 'opencode.jsonc'),
    path.join(dir, '.opencode', 'opencode.json')
  ]
}

export async function discoverSources(options: ScanOptions = {}): Promise<SkillSourceInfo[]> {
  const sources: SkillSourceInfo[] = []
  const projectPath = options.projectPath

  sources.push({
    id: 'builtin',
    label: 'OpenCode 内置技能',
    path: 'skill://',
    scope: 'builtin',
    writable: false,
    kind: 'builtin',
    priority: 0,
    note: '只读；从 OpenCode 服务读取'
  })

  for (const entry of getGlobalSkillSources()) {
    const id = entry.scope === 'global' ? 'global-opencode' : `global-${path.basename(path.dirname(entry.path))}`
    sources.push(
      source(
        id,
        entry.scope === 'global' ? '全局 OpenCode 技能' : `兼容目录 ${entry.path}`,
        entry.path,
        entry.scope,
        entry.scope === 'global' ? 20 : 10,
        true
      )
    )
  }

  if (projectPath) {
    for (const entry of getProjectSkillSources(projectPath)) {
      const id =
        entry.scope === 'project'
          ? 'project-opencode'
          : `project-${path.basename(path.dirname(entry.path))}`
      sources.push(
        source(
          id,
          entry.scope === 'project' ? '项目 OpenCode 技能' : `项目兼容目录 ${entry.path}`,
          entry.path,
          entry.scope,
          entry.scope === 'project' ? 40 : 30,
          true
        )
      )
    }
  }

  const customPaths = new Set<string>()
  const globalConfigDir = getOpencodeConfigDir()
  // 全局配置的相对 skills 路径以配置文件所在目录为基准；同一作用域只取优先级最高的生效配置。
  for (const file of configFiles(globalConfigDir)) {
    if (!(await pathExists(file))) continue
    for (const entry of await readSkillsEntries(file, path.dirname(file))) customPaths.add(entry)
    break
  }
  if (projectPath) {
    for (const file of [
      path.join(projectPath, '.opencode', 'opencode.jsonc'),
      path.join(projectPath, '.opencode', 'opencode.json'),
      path.join(projectPath, 'opencode.jsonc'),
      path.join(projectPath, 'opencode.json')
    ]) {
      if (!(await pathExists(file))) continue
      for (const entry of await readSkillsEntries(file, projectPath)) customPaths.add(entry)
      break
    }
  }
  for (const entry of options.extraSources ?? []) {
    if (!entry.trim()) continue
    customPaths.add(resolveUserPath(entry, projectPath || process.cwd()))
  }

  let index = 0
  for (const customPath of customPaths) {
    index += 1
    sources.push(
      source(
        `custom-${index}`,
        `自定义技能源 ${index}`,
        customPath,
        'custom',
        50,
        true,
        '来自 opencode.json(c) 的 skills 配置'
      )
    )
  }

  return sources
}

async function collectRawSkills(sourceInfo: SkillSourceInfo): Promise<RawSkill[]> {
  if (sourceInfo.kind === 'builtin' || sourceInfo.kind === 'http') return []
  const root = sourceInfo.path
  if (!(await pathExists(root))) return []
  if (!(await isCanonicalDirectory(root))) return []
  const stat = await fs.stat(root).catch(() => null)
  if (!stat || !stat.isDirectory()) return []

  const raw: RawSkill[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) return
    const skillFile = path.join(dir, 'SKILL.md')
    if (await pathExists(skillFile)) {
      raw.push({
        source: sourceInfo,
        id: path.basename(dir),
        skillFile,
        flat: false
      })
      return
    }

    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      const absolute = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        if (entry.name.startsWith('.')) continue
        await walk(absolute, depth + 1)
        continue
      }
      if (depth === 0 && entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        raw.push({
          source: sourceInfo,
          id: path.basename(entry.name, path.extname(entry.name)),
          skillFile: absolute,
          flat: true
        })
      }
    }
  }

  await walk(root, 0)
  return raw
}

async function readSummary(rawSkill: RawSkill): Promise<SkillSummary> {
  const warnings: SkillWarning[] = []
  let name = rawSkill.id
  let description = ''
  let autoinvoke = true
  let mtime = 0
  let size = 0
  let body = ''
  let readFailed = false
  let files: SkillFileInfo[] = []

  try {
    const info = await readTextFile(rawSkill.skillFile)
    size = info.size
    const stat = await fs.stat(rawSkill.skillFile)
    mtime = stat.mtimeMs
    const document = parseSkillDocument(info.text)
    if (document.frontmatterError) {
      warnings.push({
        code: 'FRONTMATTER_ERROR',
        severity: 'error',
        message: `frontmatter 解析失败：${document.frontmatterError}`
      })
    }
    const meta = getSkillMeta(document, rawSkill.id)
    name = meta.name
    description = meta.description
    autoinvoke = meta.autoinvoke
    body = document.body
  } catch (error) {
    readFailed = true
    warnings.push({
      code: 'READ_ERROR',
      severity: 'error',
      message: error instanceof Error ? error.message : String(error)
    })
  }

  const skillDir = rawSkill.flat ? path.dirname(rawSkill.skillFile) : path.dirname(rawSkill.skillFile)
  if (!rawSkill.flat) {
    files = await walkSkillFiles(skillDir)
    size = files.reduce((sum, file) => sum + file.size, 0)
    mtime = Math.max(mtime, ...files.map((file) => file.mtime))
  } else {
    files = [
      {
        path: path.basename(rawSkill.skillFile),
        name: path.basename(rawSkill.skillFile),
        ext: path.extname(rawSkill.skillFile).toLowerCase(),
        size,
        mtime,
        kind: 'prompt',
        isText: true
      }
    ]
  }

  if (!readFailed) {
    warnings.push(
      ...lintSkillContent({
        id: rawSkill.id,
        name,
        description,
        body,
        files: files.map((file) => file.path),
        autoinvoke
      }).filter((warning) => warning.severity !== 'info')
    )
  }

  return {
    key: skillKey(rawSkill.source.id, rawSkill.id, rawSkill.skillFile),
    id: rawSkill.id,
    name,
    description,
    scope: rawSkill.source.scope,
    sourceId: rawSkill.source.id,
    sourceLabel: rawSkill.source.label,
    sourcePath: rawSkill.source.path,
    skillFilePath: rawSkill.skillFile,
    editable: rawSkill.source.writable,
    flat: rawSkill.flat,
    autoinvoke,
    registered: false,
    shadowed: false,
    fileCount: files.length,
    size,
    mtime,
    warnings,
    sourceKind: 'file',
    ownerId: rawSkill.source.id,
    ownerLabel: rawSkill.source.label,
    provenanceConfidence: 'exact',
    available: true,
    stale: false,
    form: deriveSkillForm({
      scope: rawSkill.source.scope,
      sourceKind: 'file',
      flat: rawSkill.flat,
      files
    })
  }
}

export { builtinSkillTitle } from './builtin-skills.js'

function builtinFromRegistered(item: RegisteredSkill): SkillSummary {
  return {
    key: `builtin::${item.id}::${slug(item.path || item.id)}`,
    id: item.id,
    name: builtinSkillTitle(item.id, item.name),
    description: item.description || '',
    scope: 'builtin',
    sourceId: 'builtin',
    sourceLabel: 'OpenCode 内置技能',
    sourcePath: 'skill://',
    skillFilePath: item.path,
    editable: false,
    flat: false,
    autoinvoke: item.autoinvoke !== false,
    registered: true,
    shadowed: false,
    fileCount: 0,
    size: 0,
    mtime: 0,
    warnings: [],
    form: 'external'
  }
}

export async function scanSkills(options: ScanOptions = {}): Promise<ScanResult> {
  const sources = await discoverSources(options)
  const all: SkillSummary[] = []

  for (const sourceInfo of sources) {
    if (sourceInfo.kind === 'builtin') continue
    const rawSkills = await collectRawSkills(sourceInfo)
    for (const rawSkill of rawSkills) {
      all.push(await readSummary(rawSkill))
    }
  }

  // Lowest priority first, so the last one wins and earlier duplicates are marked shadowed.
  all.sort((a, b) => {
    const sourceA = sources.find((item) => item.id === a.sourceId)?.priority ?? 0
    const sourceB = sources.find((item) => item.id === b.sourceId)?.priority ?? 0
    return sourceA - sourceB || a.id.localeCompare(b.id, 'en')
  })
  const winnerById = new Map<string, SkillSummary>()
  for (const skill of all) {
    const previous = winnerById.get(skill.id)
    if (previous) previous.shadowed = true
    winnerById.set(skill.id, skill)
  }

  let registered: RegisteredSkill[] = []
  let registryPlugins: RegistryPluginSummary[] = []
  let opencodeError: string | undefined
  const mergeRegistrySkill = (skill: SkillSummary): void => {
    if (options.includeBuiltins === false && skill.scope === 'builtin') return
    if (!all.some((item) => item.id === skill.id)) {
      all.push(skill)
      return
    }
    if (skill.sourceKind === 'file') return
    const fileDefinitions = all.filter((item) => item.id === skill.id && item.sourceKind === 'file')
    if (fileDefinitions.length > 0) {
      // OpenCode 注册表生效定义不是文件技能：所有同 ID 文件定义仅保留 shadowing 信息，展示生效定义。
      for (const fileSkill of fileDefinitions) {
        fileSkill.shadowed = true
        fileSkill.registered = false
      }
      if (!all.some((item) => item.id === skill.id && item.sourceKind === skill.sourceKind && item.scope === skill.scope)) {
        all.push(skill)
      }
    }
  }

  const locationKey = GLOBAL_CATALOG_LOCATION_KEY
  if (options.queryOpencode !== false) {
    try {
      const registry = await refreshRegistryCatalog({
        viewPath: options.projectPath,
        fileSkills: all
      })
      registered = registry.registered
      registryPlugins = registry.plugins
      const sourceErrors = Object.values(registry.errors).filter((item): item is string => Boolean(item))
      if (sourceErrors.length) opencodeError = sourceErrors.join('；')
      const registeredByPath = new Map(
        registered
          .filter((item) => item.path && !item.builtin)
          .map((item) => [toPosix(item.path).toLowerCase(), item])
      )
      for (const skill of all) {
        const match = registeredByPath.get(toPosix(skill.skillFilePath).toLowerCase())
        if (match) skill.registered = true
      }
      // 项目视图注册表中的生效定义若本身就是项目文件技能，该文件为实际生效项，
      // 不能让探针目录里的同名非文件定义把它标成 shadowed。
      const effectiveProjectFileIds = new Set<string>()
      if (options.projectPath) {
        for (const entry of registered) {
          if (!entry.id || !entry.path || entry.path.startsWith('skill://')) continue
          const entryPath = toPosix(entry.path).toLowerCase()
          const effectiveFile = all.find(
            (skill) =>
              skill.sourceKind === 'file' &&
              skill.id === entry.id &&
              toPosix(skill.skillFilePath).toLowerCase() === entryPath
          )
          if (!effectiveFile) continue
          effectiveProjectFileIds.add(effectiveFile.id)
          for (const other of all) {
            if (other.id === effectiveFile.id && other !== effectiveFile && other.sourceKind === 'file') {
              other.shadowed = true
              other.registered = false
            }
          }
          effectiveFile.shadowed = false
          effectiveFile.registered = true
        }
      }
      for (const skill of registry.skills) {
        if (effectiveProjectFileIds.has(skill.id) && skill.sourceKind !== 'file') continue
        mergeRegistrySkill(skill)
      }
      if (options.projectPath) {
        for (const skill of summarizeRegisteredSkills(
          registered,
          registry.plugins,
          registry.mcpServers,
          all
        )) {
          mergeRegistrySkill(skill)
        }
      }
    } catch (error) {
      opencodeError = error instanceof Error ? error.message : String(error)
      registryPlugins = await readRegistryPluginCatalog(locationKey, { forceStale: true }).catch(() => [])
      for (const skill of await readRegistrySkillCatalog(locationKey, { forceStale: true })) {
        mergeRegistrySkill({ ...skill, available: false, stale: true })
      }
    }
  } else {
    try {
      registryPlugins = await readRegistryPluginCatalog(locationKey)
      for (const skill of await readRegistrySkillCatalog(locationKey)) {
        mergeRegistrySkill(skill)
      }
    } catch {
      // Registry cache is optional.
    }
  }

  all.sort((a, b) => {
    if (a.shadowed !== b.shadowed) return a.shadowed ? 1 : -1
    if (a.scope !== b.scope) {
      const order: Record<string, number> = {
        builtin: 0,
        project: 1,
        global: 2,
        compat: 3,
        custom: 4,
        mcp: 5,
        plugin: 6
      }
      return (order[a.scope] ?? 9) - (order[b.scope] ?? 9)
    }
    return a.name.localeCompare(b.name, 'zh-CN')
  })

  const withForms = all.map((skill) => (skill.form ? skill : { ...skill, form: deriveSkillForm(skill) }))
  const classified = await attachSkillClassifications(withForms, { projectPath: options.projectPath })
  await saveSkillCache(classified, options.projectPath)
  const skills = await attachSkillPreferences(classified, { projectPath: options.projectPath })

  return {
    skills,
    sources,
    registered,
    registryPlugins,
    opencodeError,
    scannedAt: new Date().toISOString()
  }
}

export function findSkill(skills: SkillSummary[], key: string): SkillSummary | undefined {
  return skills.find((skill) => skill.key === key)
}

export async function getSkillDetail(key: string, options: ScanOptions = {}): Promise<SkillDetail> {
  const scan = await scanSkills(options)
  const summary = findSkill(scan.skills, key)
  if (!summary) throw new Error(`Skill not found: ${key}`)
  if (summary.scope === 'builtin' || summary.sourcePath === 'skill://' || !path.isAbsolute(summary.skillFilePath)) {
    return applySkillClassificationStaleness(
      {
        ...summary,
        frontmatter: { name: summary.name, description: summary.description },
        body: summary.description,
        raw: '',
        files: []
      },
      { projectPath: options.projectPath }
    )
  }
  const info = await readTextFile(summary.skillFilePath)
  const document = parseSkillDocument(info.text)
  let files = summary.flat ? [] : await walkSkillFiles(path.dirname(summary.skillFilePath))
  if (summary.flat) {
    files = [
      {
        path: path.basename(summary.skillFilePath),
        name: path.basename(summary.skillFilePath),
        ext: path.extname(summary.skillFilePath).toLowerCase(),
        size: info.size,
        mtime: summary.mtime,
        kind: 'prompt',
        isText: true
      }
    ]
  }
  return applySkillClassificationStaleness(
    {
      ...summary,
      frontmatter: document.frontmatter,
      body: document.body,
      raw: info.text,
      files
    },
    { projectPath: options.projectPath }
  )
}

export async function readSkillFile(
  key: string,
  relativePath: string,
  options: ScanOptions = {}
): Promise<{ content: string; path: string; size: number; mtime: number; readOnly: boolean }> {
  const summary = findSkill((await scanSkills(options)).skills, key)
  if (!summary) throw new Error(`Skill not found: ${key}`)
  if (summary.flat) {
    if (toPosix(relativePath) !== path.basename(summary.skillFilePath)) {
      throw new Error('单文件技能只能读取 SKILL.md 自身')
    }
    const info = await readTextFile(summary.skillFilePath)
    return { content: info.text, path: toPosix(relativePath), size: info.size, mtime: summary.mtime, readOnly: !summary.editable }
  }
  const root = path.dirname(summary.skillFilePath)
  const normalized = toPosix(relativePath).replace(/^\/+/, '')
  const absolute = path.resolve(root, normalized.replaceAll('/', path.sep))
  if (!isSubPath(root, absolute)) {
    throw new Error('非法文件路径')
  }
  const stat = await fs.stat(absolute)
  if (!stat.isFile()) throw new Error('目标不是文件')
  const isText = await isProbablyTextFile(absolute, path.extname(absolute).toLowerCase())
  if (!isText && !isTextExtension(path.extname(absolute).toLowerCase())) {
    throw new Error('二进制文件无法在文本编辑器中打开')
  }
  const info = await readTextFile(absolute)
  return { content: info.text, path: toPosix(relativePath), size: info.size, mtime: stat.mtimeMs, readOnly: !summary.editable }
}

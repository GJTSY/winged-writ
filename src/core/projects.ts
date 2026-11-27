import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type {
  CreateProjectInput,
  ImportProjectInput,
  Project,
  ProjectSummary,
  ProjectType,
  SyncState
} from '../shared/types.js'
import { PROJECTS_PATH } from './paths.js'
import {
  atomicWriteText,
  ensureDir,
  moveToTrash,
  pathExists,
  readJsonFile,
  readTextFile,
  writeJsonFile
} from './fs-utils.js'
import {
  detectProjectIntro,
  introCompleteness,
  introPath,
  readProjectIntro,
  writeProjectIntro
} from './intro.js'

const ProjectTypeSchema = z.enum(['real', 'coursework', 'experiment', 'other'])

export const ProjectManifestSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  id: z.string().min(1),
  name: z.string().trim().min(1),
  path: z.string().min(1),
  projectType: ProjectTypeSchema.default('real'),
  activeSkillIds: z.array(z.string()).default([]),
  includeBuiltins: z.boolean().default(true),
  strictSkills: z.boolean().default(false),
  syncEnabled: z.boolean().default(true),
  injectIntro: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string(),
  introUpdatedAt: z.string().optional()
})

const ProjectIndexSchema = z.object({
  id: z.string(),
  path: z.string(),
  name: z.string(),
  lastOpenedAt: z.string()
})

const RegistrySchema = z.object({
  schemaVersion: z.literal(1).default(1),
  projects: z.array(ProjectIndexSchema).default([])
})

type ProjectIndex = z.infer<typeof ProjectIndexSchema>
type Registry = z.infer<typeof RegistrySchema>

interface ConfigSyncSidecar {
  target?: string
  lastSyncedAt?: string
  lastVerifiedAt?: string
  state?: SyncState
  message?: string
}

function now(): string {
  return new Date().toISOString()
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function projectManifestPath(projectPath: string): string {
  return path.join(projectPath, '.skilldeck', 'project.json')
}

export function configSyncSidecarPath(projectPath: string): string {
  return path.join(projectPath, '.skilldeck', 'config-sync.json')
}

export async function readProjectSidecar(projectPath: string): Promise<ConfigSyncSidecar> {
  return readJsonFile<ConfigSyncSidecar>(configSyncSidecarPath(projectPath), {})
}

export async function writeProjectSidecar(projectPath: string, sidecar: ConfigSyncSidecar): Promise<void> {
  await writeJsonFile(configSyncSidecarPath(projectPath), sidecar)
}

async function loadRegistry(): Promise<Registry> {
  const raw = await readJsonFile<unknown>(PROJECTS_PATH, { schemaVersion: 1, projects: [] })
  const parsed = RegistrySchema.safeParse(raw)
  if (parsed.success) return parsed.data
  return { schemaVersion: 1, projects: [] }
}

async function saveRegistry(registry: Registry): Promise<void> {
  await writeJsonFile(PROJECTS_PATH, registry)
}

function fallbackProject(id: string, name: string, projectPath: string): Project {
  const timestamp = now()
  return {
    schemaVersion: 1,
    id,
    name,
    path: projectPath,
    projectType: 'other',
    activeSkillIds: [],
    includeBuiltins: true,
    strictSkills: false,
    syncEnabled: true,
    injectIntro: true,
    createdAt: timestamp,
    updatedAt: timestamp
  }
}

export async function readProjectManifest(projectPath: string): Promise<Project | null> {
  const file = projectManifestPath(projectPath)
  const raw = await readJsonFile<unknown>(file, null)
  if (raw === null) return null
  const parsed = ProjectManifestSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(
      `项目元数据格式不正确：${file}；${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`
    )
  }
  return parsed.data
}

async function writeProjectManifest(project: Project): Promise<Project> {
  await ensureDir(path.join(project.path, '.skilldeck'))
  await writeJsonFile(projectManifestPath(project.path), project)
  return project
}

export async function ensureProjectManifest(
  projectPath: string,
  options: { name?: string; projectType?: ProjectType } = {}
): Promise<Project> {
  const resolved = path.resolve(projectPath)
  const existing = await readProjectManifest(resolved)
  if (existing) {
    return { ...existing, path: resolved }
  }
  const folderName = path.basename(resolved)
  const project: Project = {
    ...fallbackProject(`prj_${randomUUID()}`, options.name?.trim() || folderName || '未命名项目', resolved),
    projectType: options.projectType ?? 'real'
  }
  return writeProjectManifest(project)
}

async function upsertRegistry(project: Project): Promise<void> {
  const registry = await loadRegistry()
  const normalized = normalizeForCompare(project.path)
  const index = registry.projects.findIndex(
    (item) => item.id === project.id || normalizeForCompare(item.path) === normalized
  )
  const entry: ProjectIndex = {
    id: project.id,
    path: project.path,
    name: project.name,
    lastOpenedAt: now()
  }
  if (index >= 0) registry.projects[index] = entry
  else registry.projects.push(entry)
  await saveRegistry(registry)
}

export async function touchProject(id: string): Promise<void> {
  const registry = await loadRegistry()
  const entry = registry.projects.find((item) => item.id === id)
  if (!entry) return
  entry.lastOpenedAt = now()
  await saveRegistry(registry)
}

function readRootFileNames(projectPath: string): Promise<string[]> {
  return fs.readdir(projectPath).catch(() => [])
}

export async function importProject(input: ImportProjectInput): Promise<Project> {
  const resolved = path.resolve(input.path)
  if (!(await pathExists(resolved))) throw new Error(`项目路径不存在：${resolved}`)
  const stat = await fs.stat(resolved)
  if (!stat.isDirectory()) throw new Error(`项目路径不是文件夹：${resolved}`)

  const registry = await loadRegistry()
  const normalized = normalizeForCompare(resolved)
  const existing = registry.projects.find((item) => normalizeForCompare(item.path) === normalized)
  let project = await ensureProjectManifest(resolved, {
    name: input.name,
    projectType: input.projectType ?? 'real'
  })
  if (existing && !input.name) {
    project = { ...project, id: existing.id, name: existing.name }
  }
  if (input.name?.trim()) project = { ...project, name: input.name.trim() }
  project = { ...project, path: resolved, updatedAt: now() }
  await writeProjectManifest(project)

  const intro = await readProjectIntro(resolved)
  if (!intro.intro) {
    const draft = await detectProjectIntro(resolved, project.name)
    const saved = await writeProjectIntro(resolved, draft, { projectType: project.projectType })
    project = { ...project, introUpdatedAt: saved.updatedAt, updatedAt: now() }
    await writeProjectManifest(project)
  }

  await upsertRegistry(project)
  return project
}

export async function createProject(input: CreateProjectInput): Promise<Project> {
  const name = input.name.trim()
  if (!name) throw new Error('项目名称不能为空')
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name)) throw new Error('项目名称包含非法字符')
  const parentDir = path.resolve(input.parentDir)
  await ensureDir(parentDir)
  const projectPath = path.join(parentDir, name)
  if (await pathExists(projectPath)) throw new Error(`目录已存在：${projectPath}`)
  await ensureDir(projectPath)
  if (input.createReadme !== false) {
    await atomicWriteText(path.join(projectPath, 'README.md'), `# ${name}\n\n`)
  }
  const project = await ensureProjectManifest(projectPath, {
    name,
    projectType: input.projectType ?? 'real'
  })
  const draft = await detectProjectIntro(projectPath, name)
  const saved = await writeProjectIntro(projectPath, draft, { projectType: project.projectType })
  const next = { ...project, introUpdatedAt: saved.updatedAt, updatedAt: now() }
  await writeProjectManifest(next)
  await upsertRegistry(next)
  return next
}

async function toSummary(project: Project): Promise<ProjectSummary> {
  const exists = await pathExists(project.path)
  const intro = await readProjectIntro(project.path).catch(() => ({ intro: null, issues: [] }))
  const sidecar = await readProjectSidecar(project.path).catch(() => ({} as ConfigSyncSidecar))
  let syncState: SyncState = 'unknown'
  if (!project.syncEnabled) syncState = 'disabled'
  else if (sidecar.state === 'conflict') syncState = 'conflict'
  else if (sidecar.target && sidecar.lastSyncedAt) syncState = 'synced'
  else syncState = 'pending'
  return {
    ...project,
    exists,
    hasIntro: Boolean(intro.intro),
    introCompleteness: introCompleteness(intro.intro),
    activeSkillCount: project.activeSkillIds.length,
    configTarget: sidecar.target,
    syncState,
    syncMessage: sidecar.message
  }
}

export async function listProjects(): Promise<ProjectSummary[]> {
  const registry = await loadRegistry()
  const result: ProjectSummary[] = []
  for (const entry of registry.projects) {
    let project: Project | null = null
    try {
      project = await readProjectManifest(entry.path)
    } catch {
      project = null
    }
    const base = project ?? fallbackProject(entry.id, entry.name, entry.path)
    result.push(await toSummary(base))
  }
  return result.sort((a, b) => {
    if (a.exists !== b.exists) return a.exists ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-CN')
  })
}

export async function getProject(idOrPath: string): Promise<Project | null> {
  const registry = await loadRegistry()
  const normalized = normalizeForCompare(idOrPath)
  const entry = registry.projects.find(
    (item) => item.id === idOrPath || normalizeForCompare(item.path) === normalized
  )
  const candidatePath = entry?.path ?? (await pathExists(idOrPath) ? path.resolve(idOrPath) : null)
  if (!candidatePath) return null
  let project = await readProjectManifest(candidatePath)
  if (!project) {
    if (!(await pathExists(candidatePath))) return null
    project = await ensureProjectManifest(candidatePath, { name: entry?.name })
  }
  return project
}

export async function getProjectSummary(idOrPath: string): Promise<ProjectSummary | null> {
  const project = await getProject(idOrPath)
  if (!project) return null
  return toSummary(project)
}

export interface ProjectUpdate {
  name?: string
  projectType?: ProjectType
  activeSkillIds?: string[]
  includeBuiltins?: boolean
  strictSkills?: boolean
  syncEnabled?: boolean
  injectIntro?: boolean
  introUpdatedAt?: string
}

export async function updateProject(idOrPath: string, patch: ProjectUpdate): Promise<Project> {
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  const next: Project = {
    ...project,
    ...patch,
    activeSkillIds: patch.activeSkillIds ? [...new Set(patch.activeSkillIds.filter(Boolean))] : project.activeSkillIds,
    updatedAt: now()
  }
  if (!next.name.trim()) throw new Error('项目名称不能为空')
  await writeProjectManifest(next)
  await upsertRegistry(next)
  return next
}

export async function removeProject(idOrPath: string, deleteMetadata = false): Promise<{ removed: boolean; trashPath?: string }> {
  const project = await getProject(idOrPath)
  if (!project) return { removed: false }
  const registry = await loadRegistry()
  registry.projects = registry.projects.filter((item) => item.id !== project.id)
  await saveRegistry(registry)
  let trashPath: string | undefined
  if (deleteMetadata && (await pathExists(path.join(project.path, '.skilldeck')))) {
    trashPath = await moveToTrash(path.join(project.path, '.skilldeck'), 'project-metadata')
  }
  return { removed: true, trashPath }
}

export async function getProjectRootFiles(projectPath: string): Promise<string[]> {
  return readRootFileNames(projectPath)
}

export { introPath }

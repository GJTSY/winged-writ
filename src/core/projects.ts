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
import { LEGACY_PROJECT_META_DIR, PROJECTS_PATH, PROJECT_META_DIR } from './paths.js'
import { getAppDb, transaction } from './db.js'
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
  return path.join(projectPath, PROJECT_META_DIR, 'project.json')
}

export function legacyProjectManifestPath(projectPath: string): string {
  return path.join(projectPath, LEGACY_PROJECT_META_DIR, 'project.json')
}

export function configSyncSidecarPath(projectPath: string): string {
  return path.join(projectPath, PROJECT_META_DIR, 'config-sync.json')
}

export function legacyConfigSyncSidecarPath(projectPath: string): string {
  return path.join(projectPath, LEGACY_PROJECT_META_DIR, 'config-sync.json')
}

export function migrateSkillId(skillId: string): string {
  return skillId === 'skilldeck-dev' ? 'winged-writ-dev' : skillId
}

async function resolveProjectManifestPath(projectPath: string): Promise<string> {
  const current = projectManifestPath(projectPath)
  if (await pathExists(current)) return current
  const legacy = legacyProjectManifestPath(projectPath)
  if (await pathExists(legacy)) return legacy
  return current
}

async function resolveConfigSyncSidecarPath(projectPath: string): Promise<string> {
  const current = configSyncSidecarPath(projectPath)
  if (await pathExists(current)) return current
  const legacy = legacyConfigSyncSidecarPath(projectPath)
  if (await pathExists(legacy)) return legacy
  return current
}

export async function readProjectSidecar(projectPath: string): Promise<ConfigSyncSidecar> {
  return readJsonFile<ConfigSyncSidecar>(await resolveConfigSyncSidecarPath(projectPath), {})
}

export async function writeProjectSidecar(projectPath: string, sidecar: ConfigSyncSidecar): Promise<void> {
  await writeJsonFile(configSyncSidecarPath(projectPath), sidecar)
}

async function loadRegistry(): Promise<Registry> {
  const raw = await readJsonFile<unknown>(PROJECTS_PATH, { schemaVersion: 1, projects: [] })
  const parsed = RegistrySchema.safeParse(raw)
  if (parsed.success && parsed.data.projects.length) return parsed.data
  try {
    const db = await getAppDb()
    const rows = db
      .prepare('SELECT id, path, name, last_opened_at FROM projects WHERE missing = 0 ORDER BY last_opened_at DESC')
      .all() as Array<{ id: string; path: string; name: string; last_opened_at?: string | null }>
    if (rows.length) {
      return {
        schemaVersion: 1,
        projects: rows.map((row) => ({
          id: row.id,
          path: row.path,
          name: row.name,
          lastOpenedAt: row.last_opened_at ?? now()
        }))
      }
    }
  } catch {
    // Fall back to the JSON registry.
  }
  return parsed.success ? parsed.data : { schemaVersion: 1, projects: [] }
}

async function syncRegistryToDb(registry: Registry): Promise<void> {
  try {
    const db = await getAppDb()
    transaction(db, () => {
      const upsert = db.prepare(
        `INSERT INTO projects
           (id, path, path_key, name, created_at, updated_at, last_opened_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           path = excluded.path,
           path_key = excluded.path_key,
           name = excluded.name,
           last_opened_at = excluded.last_opened_at,
           missing = 0`
      )
      const timestamp = now()
      for (const entry of registry.projects) {
        upsert.run(entry.id, entry.path, normalizeForCompare(entry.path), entry.name, timestamp, timestamp, entry.lastOpenedAt)
      }
    })
  } catch {
    // The JSON registry remains authoritative if the database is unavailable.
  }
}

async function saveRegistry(registry: Registry): Promise<void> {
  await writeJsonFile(PROJECTS_PATH, registry)
  await syncRegistryToDb(registry)
}

async function syncProjectToDb(project: Project): Promise<void> {
  try {
    const db = await getAppDb()
    transaction(db, () => {
      db.prepare(
        `INSERT INTO projects
           (id, path, path_key, name, project_type, include_builtins, strict_skills, sync_enabled,
            inject_intro, created_at, updated_at, last_opened_at, intro_updated_at, missing)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT last_opened_at FROM projects WHERE id = ?), ?), ?, 0)
         ON CONFLICT(id) DO UPDATE SET
           path = excluded.path,
           path_key = excluded.path_key,
           name = excluded.name,
           project_type = excluded.project_type,
           include_builtins = excluded.include_builtins,
           strict_skills = excluded.strict_skills,
           sync_enabled = excluded.sync_enabled,
           inject_intro = excluded.inject_intro,
           updated_at = excluded.updated_at,
           intro_updated_at = excluded.intro_updated_at,
           missing = 0`
      ).run(
        project.id,
        project.path,
        normalizeForCompare(project.path),
        project.name,
        project.projectType,
        project.includeBuiltins ? 1 : 0,
        project.strictSkills ? 1 : 0,
        project.syncEnabled ? 1 : 0,
        project.injectIntro ? 1 : 0,
        project.createdAt,
        project.updatedAt,
        project.id,
        project.createdAt,
        project.introUpdatedAt ?? null
      )
      db.prepare('DELETE FROM project_active_skills WHERE project_id = ?').run(project.id)
      const insert = db.prepare(
        'INSERT INTO project_active_skills (project_id, skill_id) VALUES (?, ?) ON CONFLICT DO NOTHING'
      )
      for (const skillId of project.activeSkillIds) insert.run(project.id, skillId)
      db.prepare(
        `INSERT INTO project_paths (project_id, path_key, path, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, path_key) DO UPDATE SET last_seen_at = excluded.last_seen_at`
      ).run(project.id, normalizeForCompare(project.path), project.path, Date.now(), Date.now())
    })
  } catch {
    // Project files remain the source of truth.
  }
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
  const file = await resolveProjectManifestPath(projectPath)
  const raw = await readJsonFile<unknown>(file, null)
  if (raw === null) return null
  const parsed = ProjectManifestSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(
      `项目元数据格式不正确：${file}；${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`
    )
  }
  return {
    ...parsed.data,
    activeSkillIds: parsed.data.activeSkillIds.map(migrateSkillId)
  }
}

async function writeProjectManifest(project: Project): Promise<Project> {
  const next = {
    ...project,
    activeSkillIds: project.activeSkillIds.map(migrateSkillId)
  }
  await ensureDir(path.join(next.path, PROJECT_META_DIR))
  await writeJsonFile(projectManifestPath(next.path), next)
  await syncProjectToDb(next)
  return next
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

const projectSyncCache = new Set<string>()

async function syncProjectToDbOnce(project: Project): Promise<void> {
  const key = `${project.id}:${project.updatedAt}`
  if (projectSyncCache.has(key)) return
  await syncProjectToDb(project)
  projectSyncCache.add(key)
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
    if (project) await syncProjectToDbOnce(base)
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
  try {
    const db = await getAppDb()
    db.prepare('UPDATE projects SET missing = 1 WHERE id = ?').run(project.id)
  } catch {
    // The JSON registry is enough.
  }
  let trashPath: string | undefined
  if (deleteMetadata) {
    for (const directory of [PROJECT_META_DIR, LEGACY_PROJECT_META_DIR]) {
      const target = path.join(project.path, directory)
      if (!(await pathExists(target))) continue
      const moved = await moveToTrash(target, 'project-metadata')
      trashPath ??= moved
    }
  }
  return { removed: true, trashPath }
}

export async function getProjectRootFiles(projectPath: string): Promise<string[]> {
  return readRootFileNames(projectPath)
}

export { introPath }

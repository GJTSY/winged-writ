import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type {
  CreateProjectInput,
  ImportProjectInput,
  Project,
  ProjectOperationIssue,
  ProjectSummary,
  ProjectType,
  SyncState
} from '../shared/types.js'
import type { ProjectRemoveResult } from '../shared/ipc.js'
import { LEGACY_PROJECT_META_DIR, PROJECTS_PATH, PROJECT_META_DIR } from './paths.js'
import {
  getAppDb,
  missingProjectPathKey,
  retireMissingProjectPathKeys,
  transaction
} from './db.js'
import {
  atomicWriteText,
  backupFile,
  ensureDir,
  moveToTrash,
  pathExists,
  readJsonFile,
  writeJsonFile
} from './fs-utils.js'
import {
  detectProjectIntro,
  introCompleteness,
  introPath,
  readProjectIntro,
  writeProjectIntro
} from './intro.js'
import { AppError } from './errors.js'
import {
  inspectDirectory,
  isRestrictedDefaultRoot,
  validateProjectDisplayName,
  validateProjectFolderName
} from './directories.js'
import { LEGACY_BUILTIN_SKILL_IDS } from './builtin-skills.js'
import { loadAppConfig, updateAppConfig } from './config.js'
import { withProjectLock, withRegistryLock } from './project-lock.js'
import { assertProjectPathWritable, assertProjectWritable } from './project-recovery-guard.js'
import {
  isCanonicalDirectory,
  isSamePath,
  normalizeForCompare as normalizeIdentity,
  pathKey
} from './path-identity.js'
import {
  closeProjectPathRanges,
  registerProjectPathRange,
  switchProjectPathRange
} from './project-path-history.js'
import type { ProjectPathState } from '../shared/types.js'

const ProjectTypeSchema = z.enum(['real', 'coursework', 'experiment', 'other'])

export const ProjectManifestSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  id: z.string().min(1),
  name: z.string().trim().min(1),
  path: z.string().min(1),
  projectType: ProjectTypeSchema.default('real'),
  activeSkillIds: z.array(z.string()).default([]),
  presetSkillIds: z.array(z.string()).optional(),
  includeBuiltins: z.boolean().default(true),
  strictSkills: z.boolean().default(false),
  syncEnabled: z.boolean().default(true),
  injectIntro: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string(),
  introUpdatedAt: z.string().optional(),
  injectionSchemaVersion: z.number().int().min(0).default(0)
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

export type ProjectIndex = z.infer<typeof ProjectIndexSchema>
export type Registry = z.infer<typeof RegistrySchema>
export type ConfigSyncSidecar = {
  target?: string
  targetRelative?: string
  lastSyncedAt?: string
  lastVerifiedAt?: string
  state?: SyncState
  message?: string
}

function now(): string {
  return new Date().toISOString()
}

function normalizeForCompare(value: string): string {
  return normalizeIdentity(value)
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
  await assertProjectPathWritable(projectPath)
  await writeJsonFile(configSyncSidecarPath(projectPath), sidecar)
}

async function markSidecarError(projectPath: string, message: string): Promise<void> {
  try {
    const sidecar = await readProjectSidecar(projectPath).catch(() => ({} as ConfigSyncSidecar))
    await writeJsonFile(configSyncSidecarPath(projectPath), {
      ...sidecar,
      state: 'error',
      message
    })
  } catch {
    // Best effort: the primary operation is already committed.
  }
}

async function ensureInjectionMigrationBeforeWrite(): Promise<void> {
  const { ensureInjectionMigrated } = await import('./skill-injection.js')
  await ensureInjectionMigrated()
}

/**
 * 项目元数据/注册表已经提交后同步注入状态。同步失败不能把已提交操作伪装成失败，
 * 也不能吞掉：写入 sidecar error 供项目摘要/界面提示，后续修复/同步可重试。
 */
async function syncInjectionStateAfterProjectCommit(projectPath?: string): Promise<string | undefined> {
  try {
    const { syncInjectionState } = await import('./skill-injection.js')
    await syncInjectionState()
    return undefined
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (projectPath) await markSidecarError(projectPath, `项目已保存，但同步注入状态失败：${message}`)
    try {
      const { recordInjectionStateSyncError } = await import('./skill-injection.js')
      await recordInjectionStateSyncError(message)
    } catch {
      // Meta error reporting is best effort; the operation remains committed.
    }
    return message
  }
}

async function loadRegistryFromDb(): Promise<Registry> {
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
    // DB fallback is best-effort when the JSON registry has not been created yet.
  }
  return { schemaVersion: 1, projects: [] }
}

export async function loadRegistry(): Promise<Registry> {
  let text: string
  try {
    text = await fs.readFile(PROJECTS_PATH, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return loadRegistryFromDb()
    throw new AppError(
      'PROJECT_REGISTRY_INVALID',
      `无法读取项目注册表：${PROJECTS_PATH}；${error instanceof Error ? error.message : String(error)}`,
      409
    )
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new AppError(
      'PROJECT_REGISTRY_INVALID',
      `项目注册表格式不正确：${PROJECTS_PATH}；${error instanceof Error ? error.message : String(error)}`,
      409
    )
  }
  const parsed = RegistrySchema.safeParse(raw)
  if (!parsed.success) {
    throw new AppError(
      'PROJECT_REGISTRY_INVALID',
      `项目注册表内容不正确：${PROJECTS_PATH}；${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
      409
    )
  }
  // 关键：合法但为空的注册表就是“空”，绝不回退 DB，避免被移除的项目复活。
  return parsed.data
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

export async function readRegistry(): Promise<Registry> {
  return loadRegistry()
}

/** 只写 projects.json，不触碰 DB；用于需要显式控制 DB 事务/补偿的生命周期流程。 */
export async function writeRegistryOnly(registry: Registry): Promise<void> {
  await writeJsonFile(PROJECTS_PATH, registry)
}

export async function saveRegistry(registry: Registry, options: { strictDb?: boolean } = {}): Promise<void> {
  await writeJsonFile(PROJECTS_PATH, registry)
  if (options.strictDb) await syncRegistryToDbStrict(registry)
  else await syncRegistryToDb(registry)
}

async function syncRegistryToDbStrict(registry: Registry): Promise<void> {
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
      upsert.run(
        entry.id,
        entry.path,
        normalizeForCompare(entry.path),
        entry.name,
        timestamp,
        timestamp,
        entry.lastOpenedAt
      )
    }
  })
}

export async function syncProjectToDb(project: Project): Promise<void> {
  const db = await getAppDb()
  const timestamp = now()
  transaction(db, () => {
    const existing = db.prepare('SELECT path, missing FROM projects WHERE id = ?').get(project.id) as
      | { path?: string; missing?: number }
      | undefined
    const sameActivePath =
      existing && Number(existing.missing ?? 0) === 0 && isSamePath(String(existing.path ?? ''), project.path)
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

    if (!sameActivePath) {
      if (existing && Number(existing.missing ?? 0) === 0 && existing.path) {
        switchProjectPathRange(db, project.id, String(existing.path), project.path, 'move', Date.now())
      } else {
        registerProjectPathRange(db, project.id, project.path, 'initial', Date.now())
      }
    } else {
      // 确保回填缺失或历史遗留项目也有有效区间。
      const open = db
        .prepare('SELECT 1 AS found FROM project_path_ranges WHERE project_id = ? AND valid_to IS NULL LIMIT 1')
        .get(project.id) as { found?: number } | undefined
      if (!open?.found) registerProjectPathRange(db, project.id, project.path, 'initial', Date.now())
    }
  })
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
    updatedAt: timestamp,
    injectionSchemaVersion: 1
  }
}

export function legacyBuiltinsForProject(project: Pick<Project, 'includeBuiltins'>): string[] {
  return project.includeBuiltins ? [...LEGACY_BUILTIN_SKILL_IDS] : []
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
    activeSkillIds: normalizeManifestSkillIds(parsed.data.activeSkillIds),
    ...(parsed.data.presetSkillIds !== undefined
      ? { presetSkillIds: normalizeManifestSkillIds(parsed.data.presetSkillIds) }
      : {})
  }
}

function normalizeManifestSkillIds(ids: string[]): string[] {
  return [...new Set(ids.map((id) => migrateSkillId(id.trim())).filter(Boolean))]
}

export async function writeProjectManifest(project: Project): Promise<Project> {
  await assertProjectWritable(project.id)
  const next = {
    ...project,
    activeSkillIds: normalizeManifestSkillIds(project.activeSkillIds),
    ...(project.presetSkillIds !== undefined
      ? { presetSkillIds: normalizeManifestSkillIds(project.presetSkillIds) }
      : {})
  }
  const checked = ProjectManifestSchema.safeParse(next)
  if (!checked.success) {
    throw new AppError(
      'PROJECT_METADATA_INVALID',
      `项目元数据不合法：${checked.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
      400
    )
  }
  const manifestPath = projectManifestPath(next.path)
  if (await pathExists(manifestPath)) {
    await backupFile(manifestPath, 'projects', next.id, 'project.json')
  }
  await ensureDir(path.join(next.path, PROJECT_META_DIR))
  await writeJsonFile(manifestPath, checked.data as Project)
  await syncProjectToDb(checked.data as Project)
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
  const name = validateProjectDisplayName(options.name?.trim() || folderName || '未命名项目')
  const typeResult = ProjectTypeSchema.safeParse(options.projectType ?? 'real')
  if (!typeResult.success) {
    throw new AppError('PROJECT_TYPE_INVALID', '项目类型不合法，应为 real / coursework / experiment / other', 400)
  }
  const project: Project = {
    ...fallbackProject(`prj_${randomUUID()}`, name, resolved),
    projectType: typeResult.data
  }
  return writeProjectManifest(project)
}

export async function upsertRegistry(project: Project): Promise<void> {
  await withRegistryLock(async () => {
    const registry = await loadRegistry()
    const normalized = normalizeForCompare(project.path)
    const byId = registry.projects.findIndex((item) => item.id === project.id)
    const byPath = registry.projects.findIndex((item) => normalizeForCompare(item.path) === normalized)
    if (byId >= 0 && byPath >= 0 && byId !== byPath) {
      throw new AppError(
        'PROJECT_PATH_CONFLICT',
        `目标路径已被项目「${registry.projects[byPath].name}」占用：${project.path}`,
        409
      )
    }
    if (byId < 0 && byPath >= 0) {
      throw new AppError(
        'PROJECT_PATH_CONFLICT',
        `目标路径已被项目「${registry.projects[byPath].name}」占用：${project.path}`,
        409
      )
    }
    const existing = byId >= 0 ? registry.projects[byId] : undefined
    const entry: ProjectIndex = {
      id: project.id,
      path: project.path,
      name: project.name,
      // 改名/更新设置不应刷新“最近打开”时间；只有新登记或 touchProject 才更新。
      lastOpenedAt: existing?.lastOpenedAt ?? now()
    }
    if (byId >= 0) registry.projects[byId] = entry
    else registry.projects.push(entry)
    await saveRegistry(registry)
  })
}

/** 仅按 ID 更新注册表条目的 path（保留 name 与 lastOpenedAt），返回更新前后条目。 */
export async function updateRegistryPath(
  projectId: string,
  newPath: string
): Promise<{ previous: ProjectIndex; next: ProjectIndex } | null> {
  return withRegistryLock(async () => {
    const registry = await loadRegistry()
    const index = registry.projects.findIndex((item) => item.id === projectId)
    if (index < 0) return null
    const previous = registry.projects[index]
    const conflict = registry.projects.find(
      (item, itemIndex) => itemIndex !== index && normalizeForCompare(item.path) === normalizeForCompare(newPath)
    )
    if (conflict) {
      throw new AppError(
        'PROJECT_PATH_CONFLICT',
        `目标路径已被项目「${conflict.name}」占用：${newPath}`,
        409,
        { id: conflict.id, name: conflict.name, path: conflict.path }
      )
    }
    const next: ProjectIndex = { ...previous, path: newPath }
    registry.projects[index] = next
    await saveRegistry(registry)
    return { previous, next }
  })
}

export type ProjectRegistration = ProjectIndex

/** 只查注册表（不访问目录、不创建/修复 manifest），路径丢失项目也能定位。 */
export async function findProjectRegistration(idOrPath: string): Promise<ProjectRegistration | null> {
  const raw = String(idOrPath ?? '').trim()
  if (!raw) return null
  const registry = await loadRegistry()
  const byId = registry.projects.find((item) => item.id === raw)
  if (byId) return byId
  const normalized = normalizeForCompare(raw)
  return registry.projects.find((item) => normalizeForCompare(item.path) === normalized) ?? null
}

export async function touchProject(id: string): Promise<void> {
  await withRegistryLock(async () => {
    const registry = await loadRegistry()
    const entry = registry.projects.find((item) => item.id === id)
    if (!entry) return
    entry.lastOpenedAt = now()
    await saveRegistry(registry)
  })
}

function readRootFileNames(projectPath: string): Promise<string[]> {
  return fs.readdir(projectPath).catch(() => [])
}

export async function importProject(input: ImportProjectInput): Promise<Project> {
  await ensureInjectionMigrationBeforeWrite()
  return withRegistryLock(async () => {
    const resolved = path.resolve(input.path)
    if (!(await pathExists(resolved))) throw new Error(`项目路径不存在：${resolved}`)
    const stat = await fs.stat(resolved)
    if (!stat.isDirectory()) throw new Error(`项目路径不是文件夹：${resolved}`)
    const inputName = input.name?.trim() ? validateProjectDisplayName(input.name) : undefined
    if (input.projectType !== undefined && !ProjectTypeSchema.safeParse(input.projectType).success) {
      throw new AppError('PROJECT_TYPE_INVALID', '项目类型不合法，应为 real / coursework / experiment / other', 400)
    }

    const registry = await loadRegistry()
    const normalized = normalizeForCompare(resolved)
    const existing = registry.projects.find((item) => normalizeForCompare(item.path) === normalized)
    const existingManifest = await readProjectManifest(resolved)
    if (existingManifest) {
      const idOwner = registry.projects.find((item) => item.id === existingManifest.id)
      if (idOwner && normalizeForCompare(idOwner.path) !== normalized) {
        throw new AppError(
          'PROJECT_ID_CONFLICT',
          `该文件夹包含的项目 ID 已登记在另一个路径：${idOwner.name}（${idOwner.path}）。如果这是项目副本，请先移除副本中的 .writ 元数据再导入。`,
          409,
          { id: idOwner.id, name: idOwner.name }
        )
      }
      if (existing && existing.id !== existingManifest.id) {
        throw new AppError(
          'PROJECT_PATH_CONFLICT',
          `目标路径已登记为项目「${existing.name}」，但文件夹中的项目 ID 不一致`,
          409,
          { id: existing.id, name: existing.name }
        )
      }
    }

    let project = await ensureProjectManifest(resolved, {
      name: inputName,
      projectType: input.projectType ?? 'real'
    })
    if (existing) {
      if (project.id !== existing.id) {
        if (existingManifest) {
          throw new AppError('PROJECT_PATH_CONFLICT', `目标路径已登记为项目「${existing.name}」`, 409)
        }
        project = { ...project, id: existing.id }
      }
      if (!inputName) project = { ...project, name: existing.name }
    }
    if (inputName) project = { ...project, name: inputName }
    project = { ...project, path: resolved, updatedAt: now() }
    await writeProjectManifest(project)

    const intro = await readProjectIntro(resolved)
    // 已有但不合规的 intro.json 必须保留原文件并暴露 issues，不能用自动草稿静默覆盖。
    if (!intro.intro && intro.issues.length === 0) {
      const draft = await detectProjectIntro(resolved, project.name)
      const saved = await writeProjectIntro(resolved, draft, { projectType: project.projectType })
      project = { ...project, introUpdatedAt: saved.updatedAt, updatedAt: now() }
      await writeProjectManifest(project)
    }

    await upsertRegistry(project)
    await syncInjectionStateAfterProjectCommit(resolved)
    return project
  })
}

async function inferDefaultProjectRoot(entries: ProjectIndex[]): Promise<string> {
  if (entries.length < 2) return ''
  const groups = new Map<string, { parent: string; count: number }>()
  for (const entry of entries) {
    const parent = path.dirname(path.resolve(entry.path))
    if (isRestrictedDefaultRoot(parent)) continue
    const key = normalizeForCompare(parent)
    const current = groups.get(key)
    if (current) current.count += 1
    else groups.set(key, { parent, count: 1 })
  }
  const ranked = [...groups.values()].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count
    return a.parent.localeCompare(b.parent)
  })
  const best = ranked[0]
  if (!best || best.count < 2 || best.count / entries.length < 0.6) return ''
  const info = await inspectDirectory(best.parent, { canonical: true })
  if (!info.ok || !info.path || isRestrictedDefaultRoot(info.path)) return ''
  return info.path
}

/**
 * 仅当配置里的 defaultRoot 为 null（尚未初始化）时，从已登记项目的共同父目录推断一次。
 * 用户之后清空为 '' 不会再被重新推断。
 */
export async function ensureDefaultProjectRootInitialized(): Promise<string | null> {
  const config = await loadAppConfig()
  if (config.projects.defaultRoot !== null) return config.projects.defaultRoot
  let candidate = ''
  try {
    const registry = await loadRegistry()
    candidate = await inferDefaultProjectRoot(registry.projects)
  } catch {
    candidate = ''
  }
  try {
    const saved = await updateAppConfig({ projects: { defaultRoot: candidate } })
    return saved.projects.defaultRoot
  } catch {
    return null
  }
}

async function resolveDefaultProjectRoot(): Promise<string> {
  await ensureDefaultProjectRootInitialized()
  const config = await loadAppConfig()
  const root = config.projects.defaultRoot
  if (!root) {
    throw new AppError(
      'DEFAULT_PROJECT_ROOT_NOT_SET',
      '尚未设置默认项目目录；请选择父目录，或到“设置 → 项目默认值”中配置默认项目根目录',
      400
    )
  }
  const info = await inspectDirectory(root, { canonical: true })
  if (!info.ok || !info.path) {
    throw new AppError(
      'DEFAULT_PROJECT_ROOT_UNAVAILABLE',
      `默认项目根目录不可用：${info.message ?? '路径无效'}。请重新选择父目录或到设置中修改`,
      400,
      info
    )
  }
  return info.path
}

export async function createProject(input: CreateProjectInput): Promise<Project> {
  await ensureInjectionMigrationBeforeWrite()
  return withRegistryLock(async () => {
  const name = validateProjectFolderName(input.name)
  if (input.projectType !== undefined && !ProjectTypeSchema.safeParse(input.projectType).success) {
    throw new AppError('PROJECT_TYPE_INVALID', '项目类型不合法，应为 real / coursework / experiment / other', 400)
  }
  const parentInput = String(input.parentDir ?? '').trim()
  let parentDir: string
  if (parentInput) {
    const info = await inspectDirectory(parentInput, { canonical: true })
    if (!info.ok || !info.path) {
      throw new AppError(
        'PARENT_DIR_UNAVAILABLE',
        `父目录不可用：${info.message ?? '路径无效'}`,
        400,
        info
      )
    }
    parentDir = info.path
  } else {
    parentDir = await resolveDefaultProjectRoot()
  }

  const projectPath = path.join(parentDir, name)
  try {
    await fs.mkdir(projectPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new AppError('PROJECT_PATH_EXISTS', `目录已存在：${projectPath}`, 409)
    }
    throw error
  }
  try {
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
    await syncInjectionStateAfterProjectCommit(projectPath)
    return next
  } catch (error) {
    // 仅清理本次新建且尚未完成登记的目录，失败不留下半创建项目。
    const registered = (await loadRegistry().catch(() => ({ projects: [] as ProjectIndex[] }))).projects.some(
      (item) => normalizeForCompare(item.path) === normalizeForCompare(projectPath)
    )
    if (!registered) await fs.rm(projectPath, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
  })
}

export interface ProjectPathInspection {
  state: ProjectPathState
  exists: boolean
  manifest: Project | null
  manifestError?: string
}

/** 只读检查登记项目路径与 manifest 的一致性，供摘要、预检与迁移共用。 */
export async function inspectProjectPath(entry: ProjectIndex): Promise<ProjectPathInspection> {
  const stat = await fs.stat(entry.path).catch(() => null)
  const exists = Boolean(stat?.isDirectory())
  if (!exists) return { state: 'missing', exists: false, manifest: null }
  if (!(await isCanonicalDirectory(entry.path))) {
    return { state: 'not-canonical', exists: true, manifest: null }
  }
  let manifest: Project | null = null
  try {
    manifest = await readProjectManifest(entry.path)
  } catch (error) {
    return {
      state: 'manifest-invalid',
      exists: true,
      manifest: null,
      manifestError: error instanceof Error ? error.message : String(error)
    }
  }
  if (!manifest) return { state: 'manifest-missing', exists: true, manifest: null }
  if (manifest.id !== entry.id || !isSamePath(manifest.path, entry.path)) {
    return { state: 'path-mismatch', exists: true, manifest }
  }
  return { state: 'ok', exists: true, manifest }
}

async function toSummary(project: Project, entry?: ProjectIndex): Promise<ProjectSummary> {
  const inspection = entry
    ? await inspectProjectPath(entry)
    : {
        state: ((await pathExists(project.path)) ? 'ok' : 'missing') as ProjectPathState,
        exists: await pathExists(project.path),
        manifest: project
      }
  const exists = inspection.exists
  const intro = exists
    ? await readProjectIntro(project.path).catch(() => ({ intro: null, issues: [] }))
    : { intro: null, issues: [] }
  const sidecar = exists
    ? await readProjectSidecar(project.path).catch(() => ({} as ConfigSyncSidecar))
    : ({} as ConfigSyncSidecar)
  let syncState: SyncState = 'unknown'
  if (!project.syncEnabled) syncState = 'disabled'
  else if (inspection.state !== 'ok' && exists) syncState = 'conflict'
  else if (sidecar.state === 'conflict' || sidecar.state === 'error') syncState = sidecar.state
  else if ((sidecar.target || sidecar.targetRelative) && sidecar.lastSyncedAt) syncState = 'synced'
  else syncState = 'pending'
  return {
    ...project,
    exists,
    pathState: inspection.state,
    hasIntro: Boolean(intro.intro),
    introCompleteness: introCompleteness(intro.intro),
    activeSkillCount: project.activeSkillIds.length,
    configTarget: sidecar.target,
    syncState,
    syncMessage: sidecar.message,
    lastOpenedAt: entry?.lastOpenedAt,
    introName: intro.intro?.name
  }
}

const projectSyncCache = new Set<string>()

async function syncProjectToDbOnce(project: Project): Promise<void> {
  const key = `${project.id}:${project.updatedAt}`
  if (projectSyncCache.has(key)) return
  await syncProjectToDb(project).catch(() => undefined)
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
    result.push(await toSummary(base, entry))
  }
  return result.sort((a, b) => {
    if (a.exists !== b.exists) return a.exists ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-CN')
  })
}

/**
 * 只读读取项目 manifest；绝不自动创建 .writ。
 * 已登记项目仅在路径存在且 manifest 可读时返回；未登记目录只有已有 manifest 时才返回。
 */
export async function getProject(idOrPath: string): Promise<Project | null> {
  const registry = await loadRegistry()
  const normalized = normalizeForCompare(idOrPath)
  const entry = registry.projects.find(
    (item) => item.id === idOrPath || normalizeForCompare(item.path) === normalized
  )
  const candidatePath = entry?.path ?? ((await pathExists(idOrPath)) ? path.resolve(idOrPath) : null)
  if (!candidatePath) return null
  const stat = await fs.stat(candidatePath).catch(() => null)
  if (!stat?.isDirectory()) return null
  const project = await readProjectManifest(candidatePath)
  if (!project) return null
  return project
}

export async function getProjectSummary(idOrPath: string): Promise<ProjectSummary | null> {
  const entry = await findProjectRegistration(idOrPath)
  if (entry) {
    let project: Project | null = null
    try {
      project = await readProjectManifest(entry.path)
    } catch {
      project = null
    }
    const base = project ?? fallbackProject(entry.id, entry.name, entry.path)
    if (project) await syncProjectToDbOnce(base)
    return toSummary(base, entry)
  }
  const project = await getProject(idOrPath)
  if (!project) return null
  return toSummary(project)
}

export interface ProjectUpdate {
  name?: string
  projectType?: ProjectType
  activeSkillIds?: string[]
  presetSkillIds?: string[]
  includeBuiltins?: boolean
  strictSkills?: boolean
  syncEnabled?: boolean
  injectIntro?: boolean
  introUpdatedAt?: string
  injectionSchemaVersion?: number
}

const ProjectSettingsPatchSchema = z
  .object({
    name: z.string().optional(),
    syncIntroTitle: z.boolean().optional(),
    projectType: ProjectTypeSchema.optional(),
    includeBuiltins: z.boolean().optional(),
    strictSkills: z.boolean().optional(),
    syncEnabled: z.boolean().optional(),
    injectIntro: z.boolean().optional()
  })
  .strict()

export type ParsedProjectSettingsPatch = z.infer<typeof ProjectSettingsPatchSchema>

/** 项目设置更新只接受显式白名单字段；REST/IPC/CLI/MCP 都经这里校验。 */
export function parseProjectSettingsPatch(raw: unknown): ParsedProjectSettingsPatch {
  const parsed = ProjectSettingsPatchSchema.safeParse(raw ?? {})
  if (!parsed.success) {
    throw new AppError(
      'INVALID_PROJECT_PATCH',
      `项目设置参数不正确：${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'patch'}: ${issue.message}`).join('; ')}`,
      400,
      parsed.error.issues
    )
  }
  const patch = parsed.data
  if (!Object.keys(patch).length) {
    throw new AppError('INVALID_PROJECT_PATCH', '没有要更新的项目设置', 400)
  }
  if (patch.syncIntroTitle !== undefined && patch.name === undefined) {
    throw new AppError('INVALID_PROJECT_PATCH', 'syncIntroTitle 只能与 name 一起使用', 400)
  }
  return patch
}

export async function updateProject(idOrPath: string, patch: ProjectUpdate): Promise<Project> {
  await ensureInjectionMigrationBeforeWrite()
  if (patch.projectType !== undefined && !ProjectTypeSchema.safeParse(patch.projectType).success) {
    throw new AppError('INVALID_PROJECT_PATCH', '项目类型不合法，应为 real / coursework / experiment / other', 400)
  }
  const registration = await findProjectRegistration(idOrPath)
  const project = await getProject(idOrPath)
  if (!project) throw new AppError('PROJECT_NOT_FOUND', '项目不存在', 404)
  return withProjectLock(registration?.id ?? project.id, async () => {
    const latest = await getProject(registration ? project.id : idOrPath)
    if (!latest) throw new AppError('PROJECT_NOT_FOUND', '项目不存在', 404)
    await assertProjectWritable(latest.id)
    const next: Project = {
      ...latest,
      name: patch.name !== undefined ? validateProjectDisplayName(patch.name) : latest.name,
      projectType: patch.projectType !== undefined ? patch.projectType : latest.projectType,
      activeSkillIds: patch.activeSkillIds
        ? [...new Set(patch.activeSkillIds.map((id) => id.trim()).filter(Boolean))]
        : latest.activeSkillIds,
      ...(patch.presetSkillIds !== undefined
        ? { presetSkillIds: [...new Set(patch.presetSkillIds.map((id) => id.trim()).filter(Boolean))] }
        : latest.presetSkillIds !== undefined
          ? { presetSkillIds: latest.presetSkillIds }
          : {}),
      includeBuiltins: patch.includeBuiltins !== undefined ? patch.includeBuiltins : latest.includeBuiltins,
      strictSkills: patch.strictSkills !== undefined ? patch.strictSkills : latest.strictSkills,
      syncEnabled: patch.syncEnabled !== undefined ? patch.syncEnabled : latest.syncEnabled,
      injectIntro: patch.injectIntro !== undefined ? patch.injectIntro : latest.injectIntro,
      introUpdatedAt: patch.introUpdatedAt !== undefined ? patch.introUpdatedAt : latest.introUpdatedAt,
      injectionSchemaVersion:
        patch.injectionSchemaVersion !== undefined
          ? patch.injectionSchemaVersion
          : (latest.injectionSchemaVersion ?? 0),
      updatedAt: now()
    }
    await writeProjectManifest(next)
    await upsertRegistry(next)
    await syncInjectionStateAfterProjectCommit(next.path)
    return next
  })
}

async function restoreTrashedDirectory(from: string, to: string): Promise<void> {
  await fs.mkdir(path.dirname(from), { recursive: true })
  try {
    await fs.rename(to, from)
  } catch {
    await fs.cp(to, from, { recursive: true, force: true })
    await fs.rm(to, { recursive: true, force: true })
  }
}

async function restoreTrashedDirectories(moved: Array<{ from: string; to: string }>): Promise<void> {
  for (const item of [...moved].reverse()) {
    try {
      await restoreTrashedDirectory(item.from, item.to)
    } catch {
      // 恢复失败时保留回收站副本；错误信息由调用方补充恢复位置。
    }
  }
}

export async function removeProject(idOrPath: string, deleteMetadata = false): Promise<ProjectRemoveResult> {
  const raw = String(idOrPath ?? '').trim()
  if (!raw) return { removed: false }
  await ensureInjectionMigrationBeforeWrite()
  const previewRegistry = await loadRegistry()
  const normalized = normalizeForCompare(raw)
  const preEntry = previewRegistry.projects.find(
    (item) => item.id === raw || normalizeForCompare(item.path) === normalized
  )
  if (!preEntry) return { removed: false }
  return withProjectLock(preEntry.id, async () => {
    if (deleteMetadata) {
      const { cleanProjectTraces } = await import('./project-lifecycle.js')
      const result = await cleanProjectTraces(preEntry.id)
      return {
        removed: result.removed,
        id: result.id,
        name: result.name,
        path: result.path,
        trashPath: result.trashPaths?.[0],
        trashPaths: result.trashPaths,
        ...(result.warnings?.length ? { warnings: result.warnings } : {})
      }
    }
    return removeProjectRegistration(preEntry.id)
  })
}

export async function removeProjectRegistration(projectId: string): Promise<ProjectRemoveResult> {
  await ensureInjectionMigrationBeforeWrite()
  return withProjectLock(projectId, async () => {
  await assertProjectWritable(projectId)
  return withRegistryLock(async () => {
  const registry = await loadRegistry()
  const index = registry.projects.findIndex((item) => item.id === projectId)
  if (index < 0) return { removed: false }
  const entry = registry.projects[index]
  const nextRegistry: Registry = {
    schemaVersion: 1,
    projects: registry.projects.filter((_, itemIndex) => itemIndex !== index)
  }
  try {
    await writeJsonFile(PROJECTS_PATH, nextRegistry)
  } catch (error) {
    throw new AppError(
      'PROJECT_REMOVE_FAILED',
      `写入项目注册表失败：${error instanceof Error ? error.message : String(error)}`,
      500
    )
  }

  try {
    const db = await getAppDb()
    transaction(db, () => {
      db.prepare('UPDATE projects SET missing = 1, path_key = ? WHERE id = ?').run(
        missingProjectPathKey(entry.id),
        entry.id
      )
      closeProjectPathRanges(db, entry.id)
    })
  } catch (error) {
    let registryRestored = true
    try {
      await writeJsonFile(PROJECTS_PATH, registry)
    } catch {
      registryRestored = false
    }
    throw new AppError(
      'PROJECT_REMOVE_FAILED',
      `更新项目索引失败：${error instanceof Error ? error.message : String(error)}${registryRestored ? '' : '；项目注册表恢复失败，请检查 projects.json'}`,
      500,
      { registryRestored }
    )
  }

  let warnings: ProjectOperationIssue[] | undefined
  try {
    const { syncInjectionState } = await import('./skill-injection.js')
    await syncInjectionState()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await markSidecarError(entry.path, `项目已从列表移除，但同步注入状态失败：${message}`)
    warnings = [
      {
        code: 'PROJECT_STATE_SYNC_FAILED',
        severity: 'warning',
        message: `项目已从列表移除，但同步注入状态失败，可稍后修复同步：${message}`
      }
    ]
  }
  return {
    removed: true,
    id: entry.id,
    name: entry.name,
    path: entry.path,
    ...(warnings ? { warnings } : {})
  }
  })
  })
}

export async function getProjectRootFiles(projectPath: string): Promise<string[]> {
  return readRootFileNames(projectPath)
}

export { introPath }

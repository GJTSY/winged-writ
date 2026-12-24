import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  Project,
  ProjectBlockingProject,
  ProjectCleanupPreview,
  ProjectCleanupResult,
  ProjectLeftover,
  ProjectMoveInput,
  ProjectMovePreview,
  ProjectMoveResult,
  ProjectOperationIssue,
  ProjectOperationRecord,
  ProjectRelocateInput,
  ProjectRelocatePreview,
  ProjectRelocateResult
} from '../shared/types.js'
import { AppError, errorMessage } from './errors.js'
import { getAppDb, missingProjectPathKey, transaction } from './db.js'
import {
  inspectDirectory,
  isRestrictedDefaultRoot,
  validateProjectFolderName
} from './directories.js'
import {
  getFreeSpace,
  isCanonicalDirectory,
  isPathWithinCanonicalRoot,
  isSameOrInside,
  isSamePath,
  isSameVolume,
  isStrictSubPath,
  measureTree,
  pathKey,
  safePathSegment
} from './path-identity.js'
import {
  configSyncSidecarPath,
  findProjectRegistration,
  inspectProjectPath,
  loadRegistry,
  projectManifestPath,
  readProjectManifest,
  readProjectSidecar,
  writeRegistryOnly,
  type ProjectIndex
} from './projects.js'
import {
  mergeConfigText,
  relativeConfigTarget,
  resolveSidecarConfigTarget,
  syncProjectConfig,
  type ConfigSyncSidecar
} from './activation.js'
import {
  closeProjectPathRanges,
  reconcileUsageAttribution,
  switchProjectPathRange
} from './project-path-history.js'
import { withProjectLock, withRegistryLock } from './project-lock.js'
import { withRecoveryGuardBypass } from './project-recovery-guard.js'
import {
  deleteOperationJournal,
  listDamagedOperationJournals,
  listOperationJournals,
  newOperationId,
  operationBackupDir,
  readOperationJournal,
  updateOperationJournal,
  writeOperationJournal,
  type ProjectMoveVolumeMode,
  type ProjectOperationData,
  type ProjectOperationJournal
} from './project-journal.js'
import {
  copyAndVerifyTree,
  moveDirectoryVerified,
  removeDirectorySafe
} from './project-fs.js'
import {
  atomicWriteText,
  ensureDir,
  hashText,
  pathExists,
  readJsonFile,
  readTextFile,
  writeJsonFile
} from './fs-utils.js'
import { LEGACY_PROJECT_META_DIR, PROJECTS_PATH, PROJECT_META_DIR, TRASH_DIR } from './paths.js'

const QUARANTINE_MARKER = '.writ-quarantine.json'
const CROSS_VOLUME_SPACE_MARGIN = 16 * 1024 * 1024

export interface ProjectOperationHooks {
  beforeFilesystemChange?: () => Promise<void> | void
  afterFilesystemChange?: () => Promise<void> | void
}

let operationHooks: ProjectOperationHooks = {}
let operationHookDepth = 0

/**
 * 主进程可注册钩子：在 Windows 上 chokidar 监听项目内 .writ/.opencode 时会持有目录句柄，
 * 阻塞目录 rename；因此文件系统变更前需暂停监听，完成后恢复。
 */
export function setProjectOperationHooks(hooks: ProjectOperationHooks): void {
  operationHooks = { ...hooks }
}

async function withOperationHooks<T>(fn: () => Promise<T>): Promise<T> {
  const outer = operationHookDepth === 0
  operationHookDepth += 1
  if (outer) {
    try {
      await operationHooks.beforeFilesystemChange?.()
    } catch {
      // Watcher pause failure should not block the operation.
    }
  }
  try {
    return await fn()
  } finally {
    operationHookDepth -= 1
    if (operationHookDepth === 0) {
      try {
        await operationHooks.afterFilesystemChange?.()
      } catch {
        // Watcher resume failure is logged by the adapter.
      }
    }
  }
}

function issue(
  code: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
  details?: unknown
): ProjectOperationIssue {
  return { code, message, severity, details }
}

function errorIssues(issues: ProjectOperationIssue[]): ProjectOperationIssue[] {
  return issues.filter((item) => item.severity === 'error')
}

function throwPreviewError(preview: { issues: ProjectOperationIssue[] }, codeFallback: string): void {
  const first = errorIssues(preview.issues)[0]
  if (first) {
    const status = first.code === 'PROJECT_NOT_FOUND' ? 404 : first.code === 'PROJECT_BUSY' ? 409 : 409
    throw new AppError(first.code || codeFallback, first.message, status, { issue: first, preview })
  }
}

async function getRegistrationOrThrow(idOrPath: string): Promise<ProjectIndex> {
  const entry = await findProjectRegistration(idOrPath)
  if (!entry) throw new AppError('PROJECT_NOT_FOUND', '项目不存在', 404)
  return entry
}

async function lstatExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    return false
  }
}

async function dirHasProjectManifest(dir: string, projectId: string): Promise<Project | null> {
  const stat = await fs.stat(dir).catch(() => null)
  if (!stat?.isDirectory()) return null
  try {
    const manifest = await readProjectManifest(dir)
    if (!manifest || manifest.id !== projectId) return null
    return manifest
  } catch {
    return null
  }
}

async function resolveSidecarForExistingProject(projectPath: string): Promise<{
  sidecar: ConfigSyncSidecar | null
  relative?: string
  configTargetPath?: string
  error?: string
}> {
  let raw: ConfigSyncSidecar
  try {
    raw = (await readProjectSidecar(projectPath)) as ConfigSyncSidecar
  } catch (error) {
    return { sidecar: null, error: `项目配置同步记录损坏：${errorMessage(error)}` }
  }
  const resolved = resolveSidecarConfigTarget(projectPath, raw)
  if (resolved.error) return { sidecar: raw, error: resolved.error }
  if (!(await isPathWithinCanonicalRoot(projectPath, resolved.targetPath))) {
    return { sidecar: raw, error: '配置目标经过符号链接或 junction，或不在真实项目目录内' }
  }
  return {
    sidecar: raw,
    relative: resolved.relative,
    configTargetPath: resolved.targetPath
  }
}

/**
 * 重新定位时 sidecar.target 仍可能指向旧根目录；仅当目标位于新根或旧根内才接受。
 */
function resolveRelocateSidecar(projectPath: string, oldPath: string, sidecar: ConfigSyncSidecar): {
  relative?: string
  targetPath?: string
  error?: string
} {
  if (typeof sidecar.targetRelative === 'string' && sidecar.targetRelative.trim()) {
    const normalized = path.normalize(sidecar.targetRelative)
    if (path.isAbsolute(normalized) || normalized.startsWith('..') || normalized === '.') {
      return { error: '配置目标的相对路径不合法' }
    }
    const targetPath = path.resolve(projectPath, sidecar.targetRelative)
    const relative = relativeConfigTarget(projectPath, targetPath)
    if (!relative) return { error: '配置目标不在项目目录内' }
    return { relative, targetPath }
  }
  if (typeof sidecar.target === 'string' && sidecar.target.trim()) {
    const target = path.resolve(sidecar.target)
    const relNew = relativeConfigTarget(projectPath, target)
    if (relNew) return { relative: relNew, targetPath: target }
    const relOld = relativeConfigTarget(oldPath, target)
    if (relOld) {
      const relative = relOld.replaceAll('\\', '/')
      return { relative, targetPath: path.resolve(projectPath, relative) }
    }
    return { error: `配置目标不在项目目录内：${target}` }
  }
  return { relative: '.opencode/opencode.json', targetPath: path.join(projectPath, '.opencode', 'opencode.json') }
}

function inspectStateIssue(entry: ProjectIndex, state: string): ProjectOperationIssue | null {
  switch (state) {
    case 'missing':
      return issue('PROJECT_PATH_MISSING', '项目路径已丢失，无法移动或清理；请使用重新定位或从列表移除')
    case 'not-canonical':
      return issue(
        'PROJECT_PATH_NOT_CANONICAL',
        '项目路径经过符号链接/junction 或不是真实规范路径，已拒绝操作；请使用真实路径重新定位'
      )
    case 'manifest-missing':
      return issue('PROJECT_METADATA_UNSAFE', '项目目录存在但缺少 .writ/project.json，已拒绝操作', 'error', {
        id: entry.id
      })
    case 'manifest-invalid':
      return issue('PROJECT_METADATA_UNSAFE', '项目元数据格式不正确，已拒绝操作', 'error', { id: entry.id })
    case 'path-mismatch':
      return issue('PROJECT_METADATA_UNSAFE', '项目元数据与登记信息不一致，已拒绝操作', 'error', {
        id: entry.id
      })
    default:
      return null
  }
}

export async function previewProjectMove(input: ProjectMoveInput): Promise<ProjectMovePreview> {
  const entry = await getRegistrationOrThrow(input.projectId)
  const issues: ProjectOperationIssue[] = []
  const blockingProjects: ProjectBlockingProject[] = []
  const sourcePath = path.resolve(entry.path)
  const inspection = await inspectProjectPath(entry)
  if (inspection.state !== 'ok') {
    const stateIssue = inspectStateIssue(entry, inspection.state)
    if (stateIssue) issues.push(stateIssue)
  }

  const targetParentInput = String(input.targetParent ?? '').trim()
  const folderNameInput = String(input.folderName ?? '').trim()
  const parentInfo = await inspectDirectory(targetParentInput, { canonical: true })
  const targetParent = parentInfo.path ?? targetParentInput
  if (!parentInfo.ok) {
    issues.push(
      issue('PROJECT_TARGET_INVALID', `目标父目录不可用：${parentInfo.message ?? '路径无效'}`, 'error', parentInfo)
    )
  }
  let folderName = folderNameInput
  try {
    folderName = validateProjectFolderName(folderNameInput)
  } catch (error) {
    issues.push(issue('PROJECT_NAME_INVALID', errorMessage(error)))
  }
  const targetPath = targetParent && folderName ? path.resolve(path.join(targetParent, folderName)) : ''
  const exactSame = Boolean(targetPath) && sourcePath === targetPath
  const caseOnly = Boolean(targetPath) && isSamePath(sourcePath, targetPath) && !exactSame
  if (targetPath && isRestrictedDefaultRoot(targetPath)) {
    issues.push(issue('PROJECT_TARGET_INVALID', '目标路径不能是磁盘根目录、用户主目录或羽书数据目录'))
  }
  if (exactSame) {
    issues.push(issue('PROJECT_MOVE_NOOP', '目标路径与当前路径相同'))
  }
  if (targetPath && !exactSame && !caseOnly) {
    if (isSameOrInside(sourcePath, targetPath)) {
      issues.push(issue('PROJECT_TARGET_INSIDE_SOURCE', '不能把项目移动到它自己的子目录中'))
    }
    const targetExists = await lstatExists(targetPath)
    if (caseOnly) {
      if (targetExists) {
        const realTarget = await fs.realpath(targetPath).catch(() => targetPath)
        if (!isSamePath(realTarget, sourcePath)) {
          issues.push(issue('PROJECT_TARGET_EXISTS', `目标路径已存在：${targetPath}`))
        }
      }
    } else if (targetExists) {
      issues.push(issue('PROJECT_TARGET_EXISTS', `目标路径已存在：${targetPath}`))
    }
  }

  let configTargetPath: string | undefined
  let sidecarRelative: string | undefined
  if (inspection.state === 'ok') {
    const sidecarInfo = await resolveSidecarForExistingProject(entry.path)
    if (sidecarInfo.error) {
      issues.push(issue('PROJECT_CONFIG_TARGET_OUTSIDE', sidecarInfo.error))
    } else {
      sidecarRelative = sidecarInfo.relative
      configTargetPath = sidecarInfo.configTargetPath
    }
  }

  if (targetPath && inspection.state === 'ok') {
    const registry = await loadRegistry()
    for (const other of registry.projects) {
      if (other.id === entry.id) continue
      const otherPath = path.resolve(other.path)
      if (isStrictSubPath(sourcePath, otherPath)) {
        issues.push(
          issue(
            'PROJECT_NESTED_CHILDREN',
            `项目包含嵌套登记项目「${other.name}」（${other.path}），请先迁出子项目后再移动`,
            'error',
            { id: other.id, name: other.name, path: other.path }
          )
        )
        blockingProjects.push({
          id: other.id,
          name: other.name,
          path: other.path,
          relation: 'source-contains-other'
        })
        continue
      }
      if (isSamePath(otherPath, targetPath)) {
        issues.push(issue('PROJECT_TARGET_OVERLAP', `目标路径已是登记项目「${other.name}」的路径`))
        blockingProjects.push({ id: other.id, name: other.name, path: other.path, relation: 'target-same' })
      } else if (isStrictSubPath(otherPath, targetPath)) {
        issues.push(issue('PROJECT_TARGET_OVERLAP', `目标路径位于登记项目「${other.name}」内部`))
        blockingProjects.push({
          id: other.id,
          name: other.name,
          path: other.path,
          relation: 'target-inside-other'
        })
      } else if (isStrictSubPath(targetPath, otherPath)) {
        issues.push(issue('PROJECT_TARGET_OVERLAP', `目标路径包含登记项目「${other.name}」`))
        blockingProjects.push({
          id: other.id,
          name: other.name,
          path: other.path,
          relation: 'target-contains-other'
        })
      } else if (isStrictSubPath(otherPath, sourcePath)) {
        // 子项目只有在迁出所有登记项目之外时才允许移动；target 已不在 other 内，故不阻止。
      }
    }
  }

  let volumeMode: ProjectMoveVolumeMode = 'same'
  let sourceSizeBytes: number | undefined
  let targetFreeBytes: number | null | undefined
  if (targetParent && parentInfo.ok) {
    const parentForVolume = parentInfo.path ?? targetParent
    volumeMode = (await isSameVolume(sourcePath, parentForVolume)) ? 'same' : 'cross'
    if (volumeMode === 'cross' && inspection.state === 'ok') {
      try {
        const measured = await measureTree(sourcePath)
        sourceSizeBytes = measured.totalBytes
        targetFreeBytes = await getFreeSpace(parentForVolume)
        if (targetFreeBytes !== null && targetFreeBytes < measured.totalBytes + CROSS_VOLUME_SPACE_MARGIN) {
          issues.push(
            issue(
              'PROJECT_INSUFFICIENT_SPACE',
              `目标磁盘可用空间不足（需要约 ${formatBytes(measured.totalBytes)}，可用 ${formatBytes(targetFreeBytes)}）`,
              'error',
              { requiredBytes: measured.totalBytes, freeBytes: targetFreeBytes }
            )
          )
        }
      } catch (error) {
        issues.push(issue('PROJECT_SOURCE_UNREADABLE', `无法读取源目录大小：${errorMessage(error)}`))
      }
    }
  }

  const mode: ProjectMovePreview['mode'] = caseOnly
    ? 'case-rename'
    : targetParent && isSamePath(path.dirname(sourcePath), targetParent)
      ? 'rename'
      : 'move'

  const validIssues = errorIssues(issues)
  return {
    ok: validIssues.length === 0,
    projectId: entry.id,
    projectName: entry.name,
    sourcePath,
    targetParent,
    folderName,
    targetPath,
    mode,
    volumeMode,
    issues,
    blockingProjects,
    sourceSizeBytes,
    targetFreeBytes,
    configTargetPath,
    requiresCloseApps: true
  }
}

export async function previewProjectRelocate(input: ProjectRelocateInput): Promise<ProjectRelocatePreview> {
  const entry = await getRegistrationOrThrow(input.projectId)
  const issues: ProjectOperationIssue[] = []
  const previousPath = path.resolve(entry.path)
  const previousExists = await fs
    .stat(previousPath)
    .then((stat) => stat.isDirectory())
    .catch(() => false)
  if (previousExists) {
    issues.push(
      issue('PROJECT_RELOCATE_OLD_EXISTS', '原路径仍然存在，不能重新定位到其他目录；如需移动请使用“移动/重命名”')
    )
  }

  const rawPath = String(input.path ?? '').trim()
  const info = await inspectDirectory(rawPath, { canonical: true })
  const newPath = info.path ?? rawPath
  if (!info.ok) {
    issues.push(issue('PROJECT_TARGET_INVALID', `新目录不可用：${info.message ?? '路径无效'}`, 'error', info))
  }
  let manifest: Project | null = null
  if (info.ok && info.path) {
    if (!(await isCanonicalDirectory(info.path))) {
      issues.push(issue('PROJECT_PATH_NOT_CANONICAL', '新目录路径经过符号链接/junction，请选择真实路径'))
    }
    try {
      manifest = await readProjectManifest(info.path)
    } catch (error) {
      issues.push(issue('PROJECT_METADATA_UNSAFE', `新目录的项目元数据格式不正确：${errorMessage(error)}`))
    }
    if (!manifest) {
      issues.push(issue('PROJECT_RELOCATE_MANIFEST_MISSING', '新目录中缺少 .writ/project.json，无法重新定位'))
    } else if (manifest.id !== entry.id) {
      issues.push(
        issue('PROJECT_PATH_MISMATCH', `新目录的项目 ID 与当前项目不一致（期望 ${entry.id}，实际 ${manifest.id}）`)
      )
    }
    if (isRestrictedDefaultRoot(info.path)) {
      issues.push(issue('PROJECT_TARGET_INVALID', '新目录不能是磁盘根目录、用户主目录或羽书数据目录'))
    }
    const registry = await loadRegistry()
    for (const other of registry.projects) {
      if (other.id === entry.id) continue
      const otherPath = path.resolve(other.path)
      if (isSamePath(otherPath, info.path)) {
        issues.push(issue('PROJECT_TARGET_OVERLAP', `新目录已是登记项目「${other.name}」的路径`))
      } else if (isStrictSubPath(otherPath, info.path)) {
        issues.push(issue('PROJECT_TARGET_OVERLAP', `新目录位于登记项目「${other.name}」内部`))
      } else if (isStrictSubPath(info.path, otherPath)) {
        issues.push(issue('PROJECT_TARGET_OVERLAP', `新目录包含登记项目「${other.name}」`))
      }
    }
  }

  let configTargetPath: string | undefined
  if (manifest && info.ok && info.path) {
    try {
      const sidecar = (await readProjectSidecar(info.path)) as ConfigSyncSidecar
      const resolved = resolveRelocateSidecar(info.path, previousPath, sidecar)
      if (resolved.error) {
        issues.push(issue('PROJECT_CONFIG_TARGET_OUTSIDE', resolved.error))
      } else if (!resolved.targetPath || !(await isPathWithinCanonicalRoot(info.path, resolved.targetPath))) {
        issues.push(issue('PROJECT_CONFIG_TARGET_OUTSIDE', '配置目标经过符号链接或 junction，或不在真实项目目录内'))
      } else {
        configTargetPath = resolved.targetPath
      }
    } catch (error) {
      issues.push(issue('PROJECT_CONFIG_TARGET_OUTSIDE', `项目配置同步记录损坏：${errorMessage(error)}`))
    }
  }

  return {
    ok: errorIssues(issues).length === 0,
    projectId: entry.id,
    projectName: entry.name,
    previousPath,
    newPath,
    issues,
    configTargetPath
  }
}

export async function previewProjectCleanup(idOrPath: string): Promise<ProjectCleanupPreview> {
  const entry = await getRegistrationOrThrow(idOrPath)
  const issues: ProjectOperationIssue[] = []
  const warnings: ProjectOperationIssue[] = []
  const inspection = await inspectProjectPath(entry)
  if (inspection.state !== 'ok') {
    issues.push(
      issue(
        'PROJECT_METADATA_UNSAFE',
        inspection.state === 'missing'
          ? '项目目录不存在，无法清理项目元数据'
          : '项目元数据与登记信息不一致，已拒绝清理 .writ/.skilldeck',
        'error',
        { state: inspection.state }
      )
    )
  }
  const metadataPaths: string[] = []
  for (const directory of [PROJECT_META_DIR, LEGACY_PROJECT_META_DIR]) {
    const target = path.join(entry.path, directory)
    if (await pathExists(target)) metadataPaths.push(target)
  }
  let managedPolicyCount = 0
  let managedInstructionCount = 0
  let configTargetPath: string | undefined
  if (inspection.state === 'ok') {
    let sidecar: ConfigSyncSidecar | null = null
    try {
      sidecar = (await readProjectSidecar(entry.path)) as ConfigSyncSidecar
    } catch (error) {
      issues.push(issue('PROJECT_CONFIG_INVALID', `项目配置同步记录损坏：${errorMessage(error)}`))
    }
    if (sidecar) {
      managedPolicyCount = Array.isArray(sidecar.managedPolicies) ? sidecar.managedPolicies.length : 0
      managedInstructionCount = Array.isArray(sidecar.managedInstructions)
        ? sidecar.managedInstructions.length
        : 0
      const resolved = resolveSidecarConfigTarget(entry.path, sidecar)
      if (resolved.error) {
        issues.push(issue('PROJECT_CONFIG_TARGET_OUTSIDE', resolved.error))
      } else if (!(await isPathWithinCanonicalRoot(entry.path, resolved.targetPath))) {
        issues.push(issue('PROJECT_CONFIG_TARGET_OUTSIDE', '配置目标经过符号链接或 junction，或不在真实项目目录内'))
      } else {
        configTargetPath = resolved.targetPath
        if (await pathExists(configTargetPath)) {
          try {
            const text = (await readTextFile(configTargetPath)).text
            if (text.trim()) {
              mergeConfigText(
                text,
                sidecar.managedPolicies ?? [],
                sidecar.managedInstructions ?? [],
                [],
                [],
                true
              )
            }
          } catch (error) {
            issues.push(issue('PROJECT_CONFIG_INVALID', `OpenCode 配置解析失败，无法清理：${errorMessage(error)}`))
          }
        } else {
          warnings.push(issue('PROJECT_CONFIG_TARGET_MISSING', 'OpenCode 配置文件不存在，将只清理项目元数据', 'warning'))
        }
      }
    }
  }
  return {
    ok: errorIssues(issues).length === 0,
    projectId: entry.id,
    projectName: entry.name,
    path: entry.path,
    configTargetPath,
    managedPolicyCount,
    managedInstructionCount,
    metadataPaths,
    issues,
    warnings
  }
}

// ---------------------------------------------------------------------------
// 元数据切换、备份与后处理
// ---------------------------------------------------------------------------

async function backupFileTo(src: string, dest: string): Promise<boolean> {
  try {
    const stat = await fs.stat(src)
    if (!stat.isFile()) return false
    await fs.mkdir(path.dirname(dest), { recursive: true })
    await fs.copyFile(src, dest)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function writeManifestFileOnly(project: Project): Promise<void> {
  await ensureDir(path.join(project.path, PROJECT_META_DIR))
  await writeJsonFile(projectManifestPath(project.path), project)
}

async function updateSidecarForNewPath(
  project: Project,
  relative: string,
  options: { pending?: boolean } = {}
): Promise<void> {
  const sidecarPath = configSyncSidecarPath(project.path)
  let sidecar: Record<string, unknown> = {}
  try {
    const existing = await readJsonFile<Record<string, unknown> | null>(sidecarPath, null)
    if (existing && typeof existing === 'object') sidecar = existing
    else {
      // 兼容旧 .skilldeck/config-sync.json：移动后以 .writ 侧车为准写入新目标。
      const legacy = await readProjectSidecar(project.path).catch(() => ({}))
      sidecar = legacy as unknown as Record<string, unknown>
    }
  } catch {
    sidecar = {}
  }
  const target = path.resolve(project.path, relative)
  const targetRelative = relativeConfigTarget(project.path, target) ?? relative.replaceAll('\\', '/')
  const next: Record<string, unknown> = {
    ...sidecar,
    target,
    targetRelative,
    lastVerifiedAt: undefined,
    staticIssues: undefined,
    modelVisibleSkillIds: undefined,
    deepVerified: false,
    deepModel: undefined
  }
  if (project.syncEnabled) {
    next.state = 'pending'
    next.message = '项目路径已变更，等待重新同步'
    next.lastSyncedAt = undefined
  } else {
    next.state = 'disabled'
  }
  await writeJsonFile(sidecarPath, next)
}

function deleteSkillCacheForPath(db: ReturnType<typeof getAppDb> extends Promise<infer T> ? T : never, oldPath: string): void {
  const key = pathKey(oldPath)
  const rows = db.prepare('SELECT skill_file_key, skill_file, project_path FROM skill_cache').all() as Array<
    Record<string, unknown>
  >
  const del = db.prepare('DELETE FROM skill_cache WHERE skill_file_key = ?')
  for (const row of rows) {
    const projectPath = typeof row.project_path === 'string' ? pathKey(row.project_path) : null
    const skillFile = typeof row.skill_file === 'string' ? pathKey(row.skill_file) : null
    const inProject =
      (projectPath && (projectPath === key || projectPath.startsWith(`${key}/`))) ||
      (skillFile && (skillFile === key || skillFile.startsWith(`${key}/`)))
    if (inProject) del.run(String(row.skill_file_key))
  }
}

async function switchDatabasePathAsync(
  project: Project,
  oldPath: string,
  newPath: string,
  source: 'move' | 'relocate',
  at = Date.now()
): Promise<void> {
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
      newPath,
      pathKey(newPath).replaceAll('/', '\\'),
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
    const openNew = db
      .prepare(
        'SELECT 1 AS found FROM project_path_ranges WHERE project_id = ? AND path_key = ? AND valid_to IS NULL LIMIT 1'
      )
      .get(project.id, pathKey(newPath)) as { found?: number } | undefined
    if (!openNew?.found) {
      switchProjectPathRange(db, project.id, oldPath, newPath, source, at)
    }
    deleteSkillCacheForPath(db, oldPath)
  })
}

async function applyMetadataSwitch(
  journal: ProjectOperationJournal,
  project: Project,
  newPath: string,
  relative: string,
  source: 'move' | 'relocate'
): Promise<Project> {
  const oldPath = journal.oldPath
  const next: Project = { ...project, path: newPath, updatedAt: new Date().toISOString() }
  await withRegistryLock(async () => {
    const registry = await loadRegistry()
    const index = registry.projects.findIndex((item) => item.id === next.id)
    if (index < 0) throw new AppError('PROJECT_NOT_FOUND', '项目注册表条目不存在，无法完成迁移', 404)
    for (let itemIndex = 0; itemIndex < registry.projects.length; itemIndex += 1) {
      if (itemIndex === index) continue
      const other = registry.projects[itemIndex]
      if (isSamePath(other.path, newPath)) {
        throw new AppError('PROJECT_PATH_CONFLICT', `目标路径已被项目「${other.name}」占用`, 409, {
          id: other.id,
          path: other.path
        })
      }
      if (isStrictSubPath(oldPath, other.path)) {
        throw new AppError(
          'PROJECT_NESTED_CHILDREN',
          `提交前复核发现项目包含嵌套登记项目「${other.name}」，已中止迁移`,
          409,
          { id: other.id, name: other.name, path: other.path }
        )
      }
      if (isStrictSubPath(other.path, newPath)) {
        throw new AppError('PROJECT_TARGET_OVERLAP', `目标路径位于登记项目「${other.name}」内部`, 409, {
          id: other.id,
          path: other.path
        })
      }
      if (isStrictSubPath(newPath, other.path)) {
        throw new AppError('PROJECT_TARGET_OVERLAP', `目标路径包含登记项目「${other.name}」`, 409, {
          id: other.id,
          path: other.path
        })
      }
    }
    await writeManifestFileOnly(next)
    await updateSidecarForNewPath(next, relative)
    registry.projects[index] = { ...registry.projects[index], path: newPath }
    await writeRegistryOnly(registry)
  })
  await switchDatabasePathAsync(next, oldPath, newPath, source)
  await syncInjectionStateSafe()
  try {
    reconcileUsageAttribution(await getAppDb())
  } catch {
    // 归属校正失败不阻止迁移提交；后续扫描/恢复会重试。
  }
  return next
}

function syncInjectionStateSafe(): Promise<void> {
  return (async () => {
    const { syncInjectionState } = await import('./skill-injection.js')
    await syncInjectionState()
  })()
}

async function markSidecarError(projectPath: string, message: string): Promise<void> {
  const file = configSyncSidecarPath(projectPath)
  try {
    const sidecar = await readJsonFile<Record<string, unknown> | null>(file, null)
    if (!sidecar) return
    await writeJsonFile(file, { ...sidecar, state: 'error', message })
  } catch {
    // Best effort.
  }
}

async function postCommitMoveSteps(
  project: Project,
  options: { sync?: boolean } = {}
): Promise<ProjectOperationIssue[]> {
  const warnings: ProjectOperationIssue[] = []
  if (project.syncEnabled && options.sync !== false) {
    const sidecar = await readProjectSidecar(project.path).catch(() => ({} as Record<string, unknown>))
    const alreadySynced = sidecar?.state === 'synced' && Boolean(sidecar?.lastSyncedAt)
    if (!alreadySynced) {
      try {
        await syncProjectConfig(project)
      } catch (error) {
        const message = errorMessage(error)
        await markSidecarError(project.path, message)
        warnings.push(issue('PROJECT_SYNC_FAILED', `项目已迁移，但重新同步 OpenCode 配置失败：${message}`, 'warning'))
      }
    }
  }
  try {
    reconcileUsageAttribution(await getAppDb())
  } catch (error) {
    warnings.push(issue('USAGE_RECONCILE_FAILED', `用量归属校正失败：${errorMessage(error)}`, 'warning'))
  }
  return warnings
}

// ---------------------------------------------------------------------------
// 跨盘旧源隔离与保留副本
// ---------------------------------------------------------------------------

function quarantineMarkerFile(dir: string): string {
  return path.join(dir, QUARANTINE_MARKER)
}

async function chooseQuarantinePath(
  oldPath: string,
  projectId: string,
  projectName: string,
  opId: string,
  journal?: ProjectOperationJournal
): Promise<string> {
  const registry = await loadRegistry()
  const others = registry.projects.filter((item) => item.id !== projectId)
  let ancestor = path.dirname(path.resolve(oldPath))
  const root = path.parse(ancestor).root
  for (;;) {
    const insideOther = others.some((other) => isSameOrInside(other.path, ancestor))
    if (!insideOther) {
      const info = await inspectDirectory(ancestor)
      if (info.ok) break
    }
    if (isSamePath(ancestor, root)) break
    const parent = path.dirname(ancestor)
    if (parent === ancestor) break
    ancestor = parent
  }
  if (others.some((other) => isSameOrInside(other.path, ancestor))) {
    ancestor = path.dirname(path.resolve(oldPath))
  }
  const baseName = `.writ-migrated-${safePathSegment(projectName)}-${opId.slice(-8)}`
  let candidate = path.join(ancestor, baseName)
  let suffix = 1
  while (await lstatExists(candidate)) {
    candidate = path.join(ancestor, `${baseName}-${suffix}`)
    suffix += 1
  }
  void journal
  return candidate
}

async function ensureLeftoverRecord(
  journal: ProjectOperationJournal,
  quarantinePath: string,
  sizeBytes?: number
): Promise<void> {
  const db = await getAppDb()
  const now = Date.now()
  db.prepare(
    `INSERT INTO project_leftovers
       (id, project_id, project_name, kind, path, path_key, size_bytes, created_at, note)
     VALUES (?, ?, ?, 'source-quarantine', ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       path = excluded.path,
       path_key = excluded.path_key,
       size_bytes = COALESCE(excluded.size_bytes, project_leftovers.size_bytes)`
  ).run(
    journal.opId,
    journal.projectId,
    journal.projectName,
    quarantinePath,
    pathKey(quarantinePath),
    sizeBytes ?? null,
    now,
    `跨盘迁移 ${journal.oldPath} -> ${journal.newPath ?? ''} 的旧源保留副本`
  )
}

async function writeQuarantineMarker(
  journal: ProjectOperationJournal,
  quarantinePath: string
): Promise<void> {
  const marker = {
    schemaVersion: 1,
    opId: journal.opId,
    projectId: journal.projectId,
    projectName: journal.projectName,
    fromPath: journal.oldPath,
    toPath: journal.newPath,
    createdAt: new Date().toISOString()
  }
  await fs.writeFile(quarantineMarkerFile(quarantinePath), `${JSON.stringify(marker, null, 2)}\n`, 'utf8')
}

async function finalizeQuarantineArtifact(
  journal: ProjectOperationJournal,
  quarantinePath: string,
  sizeBytes?: number
): Promise<void> {
  if (!(await pathExists(quarantineMarkerFile(quarantinePath)))) {
    await writeQuarantineMarker(journal, quarantinePath)
  }
  await ensureLeftoverRecord(journal, quarantinePath, sizeBytes)
}

/**
 * 尝试把旧源目录移到同卷隔离副本。返回 journal（可能被更新）。
 * 失败（如目录被占用）时保留日志并标记 pending，不删除任何文件。
 */
async function tryQuarantineOldSource(
  journal: ProjectOperationJournal,
  warnings: ProjectOperationIssue[]
): Promise<ProjectOperationJournal> {
  let current = journal
  const retained = current.data.sourceRetained
  if (retained?.status === 'retained') return current
  if (current.data.quarantinePath) {
    const existing = current.data.quarantinePath
    if (await pathExists(existing)) {
      try {
        await finalizeQuarantineArtifact(current, existing, current.data.sourceSizeBytes)
        current = await updateOperationJournal(current, {
          phase: 'source-retained',
          data: { sourceRetained: { path: existing, status: 'retained', sizeBytes: current.data.sourceSizeBytes } }
        })
        return current
      } catch (error) {
        warnings.push(
          issue('PROJECT_SOURCE_RETAIN_FAILED', `旧目录已隔离，但写入保留记录失败：${errorMessage(error)}`, 'warning')
        )
        return current
      }
    }
  }
  const oldPath = current.oldPath
  const oldManifest = await dirHasProjectManifest(oldPath, current.projectId)
  if (!oldManifest) {
    // 旧路径已不存在或被其他内容占用，不能触碰。
    if (current.data.quarantinePath) {
      current = await updateOperationJournal(current, {
        phase: 'completed-with-warnings',
        error: '旧源目录与隔离副本均不存在，无法确认保留副本',
        data: {
          sourceRetained: {
            path: current.data.quarantinePath,
            status: 'retained',
            sizeBytes: current.data.sourceSizeBytes
          }
        }
      })
    }
    return current
  }
  let quarantinePath = current.data.quarantinePath
  if (!quarantinePath) {
    quarantinePath = await chooseQuarantinePath(
      oldPath,
      current.projectId,
      current.projectName,
      current.opId,
      current
    )
    current = await updateOperationJournal(current, { data: { quarantinePath } })
  }
  try {
    await fs.rename(oldPath, quarantinePath)
  } catch (error) {
    const message = `项目已迁移，但旧目录仍保留在原位置（${oldPath}），无法移入隔离副本：${errorMessage(error)}。请关闭占用该目录的终端/编辑器后重试恢复。`
    current = await updateOperationJournal(current, {
      data: { sourceRetained: { path: quarantinePath, status: 'pending', sizeBytes: current.data.sourceSizeBytes } },
      error: undefined
    })
    warnings.push(issue('PROJECT_SOURCE_RETAIN_PENDING', message, 'warning', { oldPath, quarantinePath }))
    return current
  }
  try {
    await finalizeQuarantineArtifact(current, quarantinePath, current.data.sourceSizeBytes)
    current = await updateOperationJournal(current, {
      phase: 'source-retained',
      data: {
        sourceRetained: {
          path: quarantinePath,
          status: 'retained',
          sizeBytes: current.data.sourceSizeBytes
        }
      }
    })
  } catch (error) {
    current = await updateOperationJournal(current, {
      data: {
        sourceRetained: { path: quarantinePath, status: 'pending', sizeBytes: current.data.sourceSizeBytes }
      }
    })
    warnings.push(
      issue(
        'PROJECT_SOURCE_RETAIN_PENDING',
        `旧目录已放入隔离位置 ${quarantinePath}，但写入保留记录失败：${errorMessage(error)}；下次启动会重试`,
        'warning'
      )
    )
  }
  return current
}

// ---------------------------------------------------------------------------
// 操作执行：移动 / 重定位 / 清理
// ---------------------------------------------------------------------------

async function createBackups(
  opId: string,
  entry: ProjectIndex,
  configTargetPath?: string
): Promise<{ registryBackup: string; manifestBackup: string; configBackup?: string; configExisted: boolean }> {
  const dir = operationBackupDir(opId)
  await fs.mkdir(dir, { recursive: true })
  const registryBackup = path.join(dir, 'projects.json')
  const manifestBackup = path.join(dir, 'project.json')
  await backupFileTo(PROJECTS_PATH, registryBackup)
  await backupFileTo(projectManifestPath(entry.path), manifestBackup)
  let configBackup: string | undefined
  let configExisted = false
  if (configTargetPath) {
    configBackup = path.join(dir, 'config-target.json')
    configExisted = await backupFileTo(configTargetPath, configBackup)
    if (!configExisted) {
      await fs.rm(configBackup, { force: true }).catch(() => undefined)
      configBackup = undefined
    }
  }
  return { registryBackup, manifestBackup, configBackup, configExisted }
}

function previewWarnings(preview: { issues: ProjectOperationIssue[] }): ProjectOperationIssue[] {
  return preview.issues.filter((item) => item.severity === 'warning')
}

async function ensureRecoveredOrThrow(projectId: string): Promise<void> {
  const results = await recoverPendingProjectOperations({ projectId })
  const failed = results.filter((item) => !item.ok)
  if (failed.length) {
    const detail = failed
      .map((item) => `${item.opId}${item.error ? `：${item.error}` : ''}`)
      .join('；')
    throw new AppError(
      'PROJECT_RECOVERY_REQUIRED',
      `存在未完成的旧项目操作，请先恢复后再继续：${detail}`,
      409,
      { projectId, results: failed }
    )
  }
  const remaining = (await listOperationJournals()).filter((item) => item.projectId === projectId)
  if (remaining.length) {
    // 例如跨盘旧源仍处于 sourceRetained=pending：恢复结果为 ok 但旧日志需保留重试，
    // 此时不能让同项目再次移动而叠加新日志。
    throw new AppError(
      'PROJECT_RECOVERY_REQUIRED',
      '存在尚未完成收尾的旧项目操作（例如旧源隔离待重试），请先等待恢复完成后再继续',
      409,
      { projectId, opIds: remaining.map((item) => item.opId) }
    )
  }
}

export async function moveProject(
  input: ProjectMoveInput,
  options: { sync?: boolean; forceVolumeMode?: ProjectMoveVolumeMode } = {}
): Promise<ProjectMoveResult> {
  const { ensureInjectionMigrated } = await import('./skill-injection.js')
  await ensureInjectionMigrated()
  return withRecoveryGuardBypass(() => withOperationHooks(() => moveProjectInternal(input, options)))
}

async function moveProjectInternal(
  input: ProjectMoveInput,
  options: { sync?: boolean; forceVolumeMode?: ProjectMoveVolumeMode } = {}
): Promise<ProjectMoveResult> {
  const initialEntry = await getRegistrationOrThrow(input.projectId)
  return withProjectLock(initialEntry.id, async () => {
    await ensureRecoveredOrThrow(initialEntry.id)
    const entry = await getRegistrationOrThrow(initialEntry.id)
    const preview = await previewProjectMove({ ...input, projectId: entry.id })
    if (options.forceVolumeMode) {
      preview.volumeMode = options.forceVolumeMode
      if (options.forceVolumeMode === 'cross' && preview.sourceSizeBytes === undefined) {
        try {
          preview.sourceSizeBytes = (await measureTree(preview.sourcePath)).totalBytes
        } catch {
          // Size is informational for tests/forced mode.
        }
      }
    }
    if (!preview.ok) throwPreviewError(preview, 'PROJECT_MOVE_FAILED')
    const project = await readProjectManifest(entry.path)
    if (!project) throw new AppError('PROJECT_METADATA_UNSAFE', '项目元数据缺失', 409)
    const sidecarInfo = await resolveSidecarForExistingProject(entry.path)
    if (sidecarInfo.error || !sidecarInfo.relative) {
      throw new AppError('PROJECT_CONFIG_TARGET_OUTSIDE', sidecarInfo.error ?? '无法解析配置目标', 409)
    }
    const relative = sidecarInfo.relative
    const opId = newOperationId()
    const backups = await createBackups(opId, entry, sidecarInfo.configTargetPath)
    const warnings: ProjectOperationIssue[] = previewWarnings(preview)
    let journal: ProjectOperationJournal = {
      schemaVersion: 1,
      opId,
      type: 'move',
      projectId: entry.id,
      projectName: entry.name,
      oldPath: preview.sourcePath,
      newPath: preview.targetPath,
      volumeMode: preview.volumeMode,
      phase: 'prepared',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      data: {
        targetParent: preview.targetParent,
        folderName: preview.folderName,
        sourceSizeBytes: preview.sourceSizeBytes,
        configTarget: sidecarInfo.configTargetPath,
        configBackup: backups.configBackup,
        configExisted: backups.configExisted,
        registryBackup: backups.registryBackup,
        manifestBackup: backups.manifestBackup,
        warnings: [],
        sync: options.sync !== false
      }
    }
    await writeOperationJournal(journal)
    const oldPath = preview.sourcePath
    const newPath = preview.targetPath

    if (preview.volumeMode === 'same') {
      try {
        if (preview.mode === 'case-rename') {
          const tempPath = path.join(path.dirname(oldPath), `.writ-case-rename-${opId}`)
          // 先持久化阶段与临时路径，再移动目录；保证中间崩溃可知 tempPath 位置。
          journal = await updateOperationJournal(journal, {
            phase: 'case-renaming',
            data: { stagingPath: tempPath }
          })
          await fs.rename(oldPath, tempPath)
          journal = await updateOperationJournal(journal, { phase: 'source-moved' })
          try {
            await fs.rename(tempPath, newPath)
          } catch (error) {
            await fs.rename(tempPath, oldPath).catch(() => undefined)
            throw error
          }
          journal = await updateOperationJournal(journal, { data: { stagingPath: undefined } })
        } else {
          await fs.rename(oldPath, newPath)
          journal = await updateOperationJournal(journal, { phase: 'source-moved' })
        }
      } catch (error) {
        const hasStaging = journal.data.stagingPath && (await lstatExists(journal.data.stagingPath))
        if (!hasStaging) {
          await deleteOperationJournal(opId).catch(() => undefined)
          throw new AppError(
            'PROJECT_MOVE_FAILED',
            `移动目录失败：${errorMessage(error)}。请关闭占用该目录的终端、编辑器或 OpenCode 后重试`,
            409,
            { cause: (error as NodeJS.ErrnoException).code, oldPath, newPath }
          )
        }
        await updateOperationJournal(journal, { error: errorMessage(error) })
        throw new AppError(
          'PROJECT_RECOVERY_REQUIRED',
          `迁移中断，需要恢复：${errorMessage(error)}`,
          409,
          { opId }
        )
      }
    } else {
      const stagingPath = path.join(path.dirname(newPath), `.writ-migrate-${opId}`)
      journal = await updateOperationJournal(journal, { phase: 'copying', data: { stagingPath } })
      try {
        await copyAndVerifyTree(oldPath, stagingPath)
        journal = await updateOperationJournal(journal, { phase: 'verified' })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        let cleaned = true
        try {
          if (await lstatExists(stagingPath)) await removeDirectorySafe(stagingPath)
        } catch {
          cleaned = false
        }
        if (cleaned) await deleteOperationJournal(opId).catch(() => undefined)
        else await updateOperationJournal(journal, { error: errorMessage(error) }).catch(() => undefined)
        const errorCode =
          code === 'SOURCE_CHANGED'
            ? 'PROJECT_MOVE_SOURCE_CHANGED'
            : code === 'VERIFY_FAILED'
              ? 'PROJECT_MOVE_VERIFY_FAILED'
              : 'PROJECT_MOVE_COPY_FAILED'
        const message =
          code === 'SOURCE_CHANGED'
            ? '源目录在复制期间被修改，已中止迁移并保留原项目'
            : code === 'VERIFY_FAILED'
              ? '复制后的目录校验失败，已中止迁移并保留原项目'
              : `复制项目目录失败：${errorMessage(error)}`
        if (!cleaned) {
          throw new AppError(
            'PROJECT_RECOVERY_REQUIRED',
            `${message}；临时目录未能清理，已保留恢复日志`,
            409,
            { opId, stagingPath }
          )
        }
        throw new AppError(errorCode, message, 409, { cause: code, stagingPath })
      }
      try {
        if (await lstatExists(newPath)) {
          throw Object.assign(new Error(`目标路径已存在：${newPath}`), { code: 'EEXIST' })
        }
        await fs.rename(stagingPath, newPath)
        journal = await updateOperationJournal(journal, { phase: 'switched', data: { stagingPath: undefined } })
      } catch (error) {
        try {
          if (await lstatExists(stagingPath)) await removeDirectorySafe(stagingPath)
        } catch {
          // Keep journal below if cleanup fails.
        }
        await deleteOperationJournal(opId).catch(() => undefined)
        throw new AppError('PROJECT_MOVE_SWITCH_FAILED', `切换到目标目录失败：${errorMessage(error)}`, 409)
      }
    }

    try {
      const switched = await applyMetadataSwitch(journal, project, newPath, relative, 'move')
      journal = await updateOperationJournal(journal, { phase: 'metadata-committed' })
      if (preview.volumeMode === 'cross') {
        journal = await tryQuarantineOldSource(journal, warnings)
      }
      const postWarnings = await postCommitMoveSteps(switched, options)
      warnings.push(...postWarnings)
      const uniqueWarnings = dedupeIssues(warnings)
      const sourceRetained = journal.data.sourceRetained
      const sourcePending = preview.volumeMode === 'cross' && sourceRetained?.status === 'pending'
      if (sourcePending) {
        await updateOperationJournal(journal, {
          data: { warnings: uniqueWarnings },
          error: undefined
        }).catch(() => undefined)
      } else {
        await deleteOperationJournal(opId)
      }
      return {
        project: switched,
        previousPath: oldPath,
        newPath,
        volumeMode: preview.volumeMode,
        warnings: uniqueWarnings,
        sourceRetained: sourceRetained
          ? { path: sourceRetained.path, status: sourceRetained.status, sizeBytes: sourceRetained.sizeBytes }
          : undefined
      }
    } catch (error) {
      await updateOperationJournal(journal, { error: errorMessage(error) }).catch(() => undefined)
      throw new AppError(
        'PROJECT_OPERATION_RECOVERY_REQUIRED',
        `项目目录已切换，但后续元数据/同步步骤失败，需要恢复：${errorMessage(error)}`,
        409,
        { opId }
      )
    }
  })
}

function dedupeIssues(issues: ProjectOperationIssue[]): ProjectOperationIssue[] {
  const seen = new Set<string>()
  const result: ProjectOperationIssue[] = []
  for (const item of issues) {
    const key = `${item.code}\u0000${item.message}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(item)
  }
  return result
}

export async function relocateProject(
  input: ProjectRelocateInput,
  options: { sync?: boolean } = {}
): Promise<ProjectRelocateResult> {
  const { ensureInjectionMigrated } = await import('./skill-injection.js')
  await ensureInjectionMigrated()
  return withRecoveryGuardBypass(() => withOperationHooks(() => relocateProjectInternal(input, options)))
}

async function relocateProjectInternal(
  input: ProjectRelocateInput,
  options: { sync?: boolean } = {}
): Promise<ProjectRelocateResult> {
  const initialEntry = await getRegistrationOrThrow(input.projectId)
  return withProjectLock(initialEntry.id, async () => {
    await ensureRecoveredOrThrow(initialEntry.id)
    const entry = await getRegistrationOrThrow(initialEntry.id)
    const preview = await previewProjectRelocate({ ...input, projectId: entry.id })
    if (!preview.ok) throwPreviewError(preview, 'PROJECT_RELOCATE_FAILED')
    const manifest = await readProjectManifest(preview.newPath)
    if (!manifest) throw new AppError('PROJECT_RELOCATE_MANIFEST_MISSING', '新目录缺少项目元数据', 409)
    const sidecar = (await readProjectSidecar(preview.newPath)) as ConfigSyncSidecar
    const resolved = resolveRelocateSidecar(preview.newPath, preview.previousPath, sidecar)
    if (
      resolved.error ||
      !resolved.relative ||
      !resolved.targetPath ||
      !(await isPathWithinCanonicalRoot(preview.newPath, resolved.targetPath))
    ) {
      throw new AppError(
        'PROJECT_CONFIG_TARGET_OUTSIDE',
        resolved.error ?? '配置目标经过符号链接或 junction，或不在真实项目目录内',
        409
      )
    }
    const opId = newOperationId()
    const backups = await createBackups(opId, entry, resolved.targetPath)
    const warnings = previewWarnings(preview)
    let journal: ProjectOperationJournal = {
      schemaVersion: 1,
      opId,
      type: 'relocate',
      projectId: entry.id,
      projectName: entry.name,
      oldPath: preview.previousPath,
      newPath: preview.newPath,
      phase: 'prepared',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      data: {
        configTarget: resolved.targetPath,
        configBackup: backups.configBackup,
        configExisted: backups.configExisted,
        registryBackup: backups.registryBackup,
        manifestBackup: backups.manifestBackup,
        warnings: [],
        sync: options.sync !== false
      }
    }
    await writeOperationJournal(journal)
    try {
      const switched = await applyMetadataSwitch(
        journal,
        manifest,
        preview.newPath,
        resolved.relative,
        'relocate'
      )
      journal = await updateOperationJournal(journal, { phase: 'metadata-committed' })
      const postWarnings = await postCommitMoveSteps(switched, options)
      warnings.push(...postWarnings)
      await deleteOperationJournal(opId)
      return {
        project: switched,
        previousPath: preview.previousPath,
        newPath: preview.newPath,
        warnings: dedupeIssues(warnings)
      }
    } catch (error) {
      await updateOperationJournal(journal, { error: errorMessage(error) }).catch(() => undefined)
      throw new AppError(
        'PROJECT_OPERATION_RECOVERY_REQUIRED',
        `重新定位失败，已保留恢复日志：${errorMessage(error)}`,
        409,
        { opId }
      )
    }
  })
}

function trashTargetForMetadata(opId: string, directory: string): string {
  return path.join(TRASH_DIR, 'project-cleanup', opId, directory)
}

async function performConfigClear(
  sidecar: ConfigSyncSidecar,
  targetPath: string
): Promise<void> {
  if (!(await pathExists(targetPath))) return
  const text = (await readTextFile(targetPath)).text
  if (!text.trim()) return
  const { text: cleared } = mergeConfigText(
    text,
    sidecar.managedPolicies ?? [],
    sidecar.managedInstructions ?? [],
    [],
    [],
    true
  )
  await atomicWriteText(targetPath, cleared)
}

async function compensateCleanup(journal: ProjectOperationJournal): Promise<boolean> {
  let ok = true
  try {
    const target = journal.data.configTarget
    if (target && journal.data.configExisted && journal.data.configBackup) {
      let currentHash: string | null = null
      try {
        currentHash = hashText((await readTextFile(target)).text)
      } catch {
        currentHash = null
      }
      // 只有配置仍保持本次清理后的内容才恢复；用户并发修改过的配置不覆盖。
      if (currentHash !== null && currentHash === journal.data.configClearedHash) {
        if (await pathExists(journal.data.configBackup)) {
          await fs.mkdir(path.dirname(target), { recursive: true })
          await fs.copyFile(journal.data.configBackup, target)
        }
      } else if (currentHash !== null) {
        ok = false
      }
    }
  } catch {
    ok = false
  }
  const moves = journal.data.metadataMoves ?? []
  for (const move of [...moves].reverse()) {
    try {
      if ((await pathExists(move.to)) && !(await pathExists(move.from))) {
        await moveDirectoryVerified(move.to, move.from)
      }
    } catch {
      ok = false
    }
  }
  try {
    const db = await getAppDb()
    if (journal.data.registryBackup && (await pathExists(journal.data.registryBackup))) {
      const backup = await readJsonFile<{ projects?: ProjectIndex[] } | null>(
        journal.data.registryBackup,
        null
      )
      const entry = backup?.projects?.find((item) => item.id === journal.projectId)
      if (entry) {
        await withRegistryLock(async () => {
          const registry = await loadRegistry()
          if (!registry.projects.some((item) => item.id === journal.projectId)) {
            registry.projects.push(entry)
            await writeRegistryOnly(registry)
          }
        })
      }
    }
    const registry = await loadRegistry()
    if (registry.projects.some((item) => item.id === journal.projectId)) {
      db.prepare('UPDATE projects SET missing = 0, path_key = ? WHERE id = ?').run(
        pathKey(journal.oldPath).replaceAll('/', '\\'),
        journal.projectId
      )
    }
  } catch {
    ok = false
  }
  return ok
}

async function executeCleanupLocked(
  entry: ProjectIndex,
  preview: ProjectCleanupPreview
): Promise<ProjectCleanupResult> {
  const project = await readProjectManifest(entry.path)
  if (!project) throw new AppError('PROJECT_METADATA_UNSAFE', '项目元数据缺失', 409)
  const sidecar = (await readProjectSidecar(entry.path)) as ConfigSyncSidecar
  const targetPath = preview.configTargetPath
  const opId = newOperationId()
  const backups = await createBackups(opId, entry, targetPath)
  const metadataMoves: Array<{ from: string; to: string }> = []
  for (const directory of [PROJECT_META_DIR, LEGACY_PROJECT_META_DIR]) {
    const from = path.join(entry.path, directory)
    if (await pathExists(from)) {
      metadataMoves.push({ from, to: trashTargetForMetadata(opId, directory) })
    }
  }
  let journal: ProjectOperationJournal = {
    schemaVersion: 1,
    opId,
    type: 'clean',
    projectId: entry.id,
    projectName: entry.name,
    oldPath: entry.path,
    phase: 'prepared',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    data: {
      configTarget: targetPath,
      configBackup: backups.configBackup,
      configExisted: backups.configExisted,
      registryBackup: backups.registryBackup,
      manifestBackup: backups.manifestBackup,
      metadataMoves,
      warnings: []
    }
  }
  await writeOperationJournal(journal)
  try {
    if (targetPath) await performConfigClear(sidecar, targetPath)
    let clearedHash: string | undefined
    if (targetPath && (await pathExists(targetPath))) {
      clearedHash = hashText((await readTextFile(targetPath)).text)
    }
    journal = await updateOperationJournal(journal, {
      phase: 'config-cleared',
      data: { configClearedHash: clearedHash }
    })
    for (const move of metadataMoves) {
      await moveDirectoryVerified(move.from, move.to)
    }
    journal = await updateOperationJournal(journal, { phase: 'metadata-moved' })
    await withRegistryLock(async () => {
      const registry = await loadRegistry()
      const next = {
        schemaVersion: 1 as const,
        projects: registry.projects.filter((item) => item.id !== entry.id)
      }
      await writeRegistryOnly(next)
    })
    try {
      const db = await getAppDb()
      transaction(db, () => {
        db.prepare('UPDATE projects SET missing = 1, path_key = ? WHERE id = ?').run(
          missingProjectPathKey(entry.id),
          entry.id
        )
        closeProjectPathRanges(db, entry.id)
        deleteSkillCacheForPath(db, entry.path)
      })
    } catch (error) {
      // 恢复注册表并尝试补偿文件改动。
      const compensated = await compensateCleanup(journal)
      if (compensated) await deleteOperationJournal(opId).catch(() => undefined)
      else await updateOperationJournal(journal, { error: errorMessage(error) }).catch(() => undefined)
      throw new AppError(
        'PROJECT_CLEAN_FAILED',
        `更新项目索引失败：${errorMessage(error)}${compensated ? '；已恢复改动' : '；部分改动未能恢复，已保留恢复日志'}`,
        500,
        { opId, compensated }
      )
    }
    journal = await updateOperationJournal(journal, { phase: 'registry-removed' })
    let syncWarning: ProjectOperationIssue | undefined
    try {
      await syncInjectionStateSafe()
    } catch (error) {
      syncWarning = {
        code: 'PROJECT_CLEAN_STATE_SYNC_FAILED',
        severity: 'warning',
        message: `项目已清理，但同步注入状态失败，可稍后运行修复同步：${errorMessage(error)}`
      }
    }
    await deleteOperationJournal(opId)
    return {
      removed: true,
      id: entry.id,
      name: entry.name,
      path: entry.path,
      trashPaths: metadataMoves.map((item) => item.to),
      trashPath: metadataMoves[0]?.to,
      configCleared: targetPath,
      warnings: dedupeIssues([...preview.warnings, ...(syncWarning ? [syncWarning] : [])])
    }
  } catch (error) {
    if (error instanceof AppError && error.code === 'PROJECT_CLEAN_FAILED') throw error
    // 执行期失败：若注册表尚未移除，尝试补偿；已移除说明清理提交完成，不重建悬空恢复日志。
    const registry = await loadRegistry().catch(() => ({ schemaVersion: 1 as const, projects: [] }))
    const stillRegistered = registry.projects.some((item) => item.id === entry.id)
    if (!stillRegistered) {
      await deleteOperationJournal(opId).catch(() => undefined)
      throw error
    }
    const compensated = await compensateCleanup(journal)
    if (compensated) {
      await deleteOperationJournal(opId).catch(() => undefined)
      throw new AppError('PROJECT_CLEAN_FAILED', `清理失败，已恢复改动：${errorMessage(error)}`, 500)
    }
    await updateOperationJournal(journal, { error: errorMessage(error) }).catch(() => undefined)
    throw new AppError(
      'PROJECT_OPERATION_RECOVERY_REQUIRED',
      `清理羽书痕迹中断，已保留恢复日志：${errorMessage(error)}`,
      409,
      { opId }
    )
  }
}

export async function cleanProjectTraces(idOrPath: string): Promise<ProjectCleanupResult> {
  const { ensureInjectionMigrated } = await import('./skill-injection.js')
  await ensureInjectionMigrated()
  return withRecoveryGuardBypass(() => withOperationHooks(() => cleanProjectTracesInternal(idOrPath)))
}

async function cleanProjectTracesInternal(idOrPath: string): Promise<ProjectCleanupResult> {
  const initialEntry = await getRegistrationOrThrow(idOrPath)
  return withProjectLock(initialEntry.id, async () => {
    await ensureRecoveredOrThrow(initialEntry.id)
    const entry = await getRegistrationOrThrow(initialEntry.id)
    const preview = await previewProjectCleanup(entry.id)
    if (!preview.ok) {
      const first = errorIssues(preview.issues)[0]
      throw new AppError(first?.code ?? 'PROJECT_METADATA_UNSAFE', first?.message ?? '无法清理项目', 409)
    }
    return executeCleanupLocked(entry, preview)
  })
}

// ---------------------------------------------------------------------------
// 恢复
// ---------------------------------------------------------------------------

async function recoverMoveJournal(journal: ProjectOperationJournal): Promise<string> {
  const targetPath = journal.newPath
  if (!targetPath) throw new Error('迁移日志缺少目标路径')
  const newPath = targetPath
  const oldPath = journal.oldPath
  const registry = await loadRegistry()
  const registered = registry.projects.find((item) => item.id === journal.projectId)
  if (!registered) throw new Error('项目已不在注册表中，无法恢复迁移')

  let current = journal
  const warnings: ProjectOperationIssue[] = [...(current.data.warnings ?? [])]
  const targetManifest = await dirHasProjectManifest(newPath, current.projectId)
  const caseSame = isSamePath(oldPath, newPath)

  if (current.type === 'relocate') {
    if (!targetManifest) throw new Error('新路径缺少匹配的项目元数据，无法完成重新定位')
    const alreadyCommitted = path.resolve(registered.path) === path.resolve(newPath)
    let switched: Project
    if (alreadyCommitted) {
      switched = { ...targetManifest, path: newPath }
      // 崩溃点在注册表已更新而 DB 尚未切换之后：按 journal old/new 幂等修正 DB 路径/区间/缓存。
      await switchDatabasePathAsync(switched, oldPath, newPath, 'relocate')
      await syncInjectionStateSafe()
      current = await updateOperationJournal(current, { phase: 'metadata-committed', error: undefined })
    } else {
      const oldStillExists = await fs
        .stat(oldPath)
        .then((stat) => stat.isDirectory())
        .catch(() => false)
      if (oldStillExists) {
        throw new Error('原路径重新出现，无法自动完成重新定位；请手动检查两个目录')
      }
      const sidecar = (await readProjectSidecar(newPath)) as ConfigSyncSidecar
      const resolved = resolveRelocateSidecar(newPath, oldPath, sidecar)
      if (
        resolved.error ||
        !resolved.relative ||
        !resolved.targetPath ||
        !(await isPathWithinCanonicalRoot(newPath, resolved.targetPath))
      ) {
        throw new Error(
          resolved.error ?? '配置目标经过符号链接或 junction，或不在真实项目目录内'
        )
      }
      switched = await applyMetadataSwitch(current, targetManifest, newPath, resolved.relative, 'relocate')
      current = await updateOperationJournal(current, { phase: 'metadata-committed', error: undefined })
    }
    const postWarnings = await postCommitMoveSteps(switched, {
      sync: current.data.sync !== false
    })
    warnings.push(...postWarnings)
    await deleteOperationJournal(current.opId)
    return '重新定位已恢复完成'
  }

  if (targetManifest) {
    // 目标目录已就位（同卷 rename 或跨盘 switch 后崩溃）：继续完成元数据切换。
    const staging = current.data.stagingPath
    if (staging && (await lstatExists(staging)) && !isSamePath(staging, newPath)) {
      await removeDirectorySafe(staging).catch(() => undefined)
    }
    const alreadyCommitted = path.resolve(registered.path) === path.resolve(newPath)
    let switched: Project
    if (alreadyCommitted) {
      // 元数据已切到新路径（例如旧源 pending 重试）：保留 sidecar 已同步/验证状态，不重新标记 pending；
      // 但仍需幂等补齐 DB 路径/区间/技能缓存，避免注册表与新路径已更新而 DB 永久停在旧路径。
      switched = { ...targetManifest, path: newPath }
      await switchDatabasePathAsync(switched, oldPath, newPath, 'move')
      await syncInjectionStateSafe()
      current = await updateOperationJournal(current, { phase: 'metadata-committed', error: undefined })
    } else {
      const sidecar = (await readProjectSidecar(newPath)) as ConfigSyncSidecar
      const resolved = isSamePath(oldPath, newPath)
        ? await resolveSidecarForExistingProject(newPath)
        : resolveRelocateSidecar(newPath, oldPath, sidecar)
      if (resolved.error || !resolved.relative) throw new Error(resolved.error ?? '无法解析配置目标')
      const targetCandidate =
        'configTargetPath' in resolved && resolved.configTargetPath
          ? resolved.configTargetPath
          : 'targetPath' in resolved && resolved.targetPath
            ? resolved.targetPath
            : path.resolve(newPath, resolved.relative)
      if (!(await isPathWithinCanonicalRoot(newPath, targetCandidate))) {
        throw new Error('配置目标经过符号链接或 junction，或不在真实项目目录内')
      }
      switched = await applyMetadataSwitch(current, targetManifest, newPath, resolved.relative, 'move')
      current = await updateOperationJournal(current, { phase: 'metadata-committed', error: undefined })
    }
    if (current.volumeMode === 'cross') {
      current = await tryQuarantineOldSource(current, warnings)
    }
    const postWarnings = await postCommitMoveSteps(switched, {
      sync: current.data.sync !== false
    })
    warnings.push(...postWarnings)
    if (current.volumeMode === 'cross' && current.data.sourceRetained?.status === 'pending') {
      await updateOperationJournal(current, {
        data: { warnings, sourceRetained: current.data.sourceRetained },
        error: undefined
      })
      return '项目已在新路径可用，但旧目录仍被占用；稍后会重试移入隔离副本'
    }
    await deleteOperationJournal(current.opId)
    return '迁移已恢复完成'
  }

  // 目标目录不存在或不含本项目 manifest。
  const targetExists = await lstatExists(newPath)
  if (targetExists) {
    throw new Error(`目标路径 ${newPath} 已存在但不是本项目目录，无法自动恢复`)
  }
  const sourceValid = await dirHasProjectManifest(oldPath, current.projectId)
  const stagingPath = current.data.stagingPath
  const stagingExists = Boolean(stagingPath && (await lstatExists(stagingPath!)))
  if (stagingExists && stagingPath) {
    const stagingManifest = await dirHasProjectManifest(stagingPath, current.projectId)
    // 大小写改名在 rename(oldPath -> stagingPath) 成功后、rename(stagingPath -> newPath)
    // 完成前后都可能崩溃：此时 oldPath/newPath 均不存在，stagingPath 是唯一副本，
    // 必须转发回 newPath（失败则回滚 oldPath），绝不能按普通清理删除 staging。
    const caseRenameStagingRecovery =
      current.volumeMode === 'same' &&
      caseSame &&
      (current.phase === 'case-renaming' || current.phase === 'source-moved')
    const canForwardStage =
      Boolean(stagingManifest) &&
      ((current.volumeMode === 'same' && !caseSame) ||
        current.phase === 'verified' ||
        caseRenameStagingRecovery)
    if (!sourceValid && canForwardStage) {
      try {
        await fs.rename(stagingPath, newPath)
      } catch (error) {
        if (caseRenameStagingRecovery) {
          try {
            await fs.rename(stagingPath, oldPath)
            await deleteOperationJournal(current.opId)
            return '大小写改名恢复失败，已回滚原路径'
          } catch {
            throw new Error(
              `大小写改名恢复失败，无法转发到目标路径或回滚原路径：${errorMessage(error)}；唯一副本保留在 ${stagingPath}`
            )
          }
        }
        throw error
      }
      const manifest = await dirHasProjectManifest(newPath, current.projectId)
      if (!manifest) throw new Error('临时目录缺少匹配的项目元数据，无法完成恢复')
      const sidecar = (await readProjectSidecar(newPath)) as ConfigSyncSidecar
      const resolved = resolveRelocateSidecar(newPath, oldPath, sidecar)
      if (
        resolved.error ||
        !resolved.relative ||
        !resolved.targetPath ||
        !(await isPathWithinCanonicalRoot(newPath, resolved.targetPath))
      ) {
        throw new Error(resolved.error ?? '配置目标经过符号链接或 junction，或不在真实项目目录内')
      }
      const switched = await applyMetadataSwitch(current, manifest, newPath, resolved.relative, 'move')
      current = await updateOperationJournal(current, { phase: 'metadata-committed', error: undefined })
      const postWarnings = await postCommitMoveSteps(switched, {
        sync: current.data.sync !== false
      })
      warnings.push(...postWarnings)
      await deleteOperationJournal(current.opId)
      return '迁移已恢复完成'
    }
    // 只有在源目录仍有完整副本时才清理 staging；没有任何其他有效副本时必须保留现场。
    if (sourceValid) {
      await removeDirectorySafe(stagingPath).catch(() => undefined)
    } else {
      throw new Error(
        `临时目录 ${stagingPath} 缺少匹配的项目元数据，且新旧路径均不存在可用项目目录，已保留现场等待人工处理`
      )
    }
  }
  if (sourceValid) {
    await deleteOperationJournal(current.opId)
    return '未切换到新目录，已保留原项目并清理未完成操作'
  }
  throw new Error('新旧路径均不存在可用的项目目录，无法自动恢复')
}

async function recoverCleanJournal(journal: ProjectOperationJournal): Promise<string> {
  let current = journal
  const pathInUse = current.oldPath
  const dirExists = await fs
    .stat(pathInUse)
    .then((stat) => stat.isDirectory())
    .catch(() => false)
  const metadataMoves = current.data.metadataMoves ?? []
  if (dirExists) {
    const sidecarPath = path.join(pathInUse, PROJECT_META_DIR, 'config-sync.json')
    const writExists = await pathExists(path.join(pathInUse, PROJECT_META_DIR))
    if (writExists) {
      const sidecar = (await readProjectSidecar(pathInUse).catch(() => null)) as ConfigSyncSidecar | null
      const resolved = sidecar ? resolveSidecarConfigTarget(pathInUse, sidecar) : null
      const target = resolved && !resolved.error ? resolved.targetPath : current.data.configTarget
      if (sidecar && target) {
        if (!(await isPathWithinCanonicalRoot(pathInUse, target))) {
          throw new Error('清理恢复目标经过符号链接或 junction，或不在真实项目目录内')
        }
        await performConfigClear(sidecar, target)
      }
      void sidecarPath
    }
    for (const move of metadataMoves) {
      if (!(await pathExists(move.from))) continue
      await fs.mkdir(path.dirname(move.to), { recursive: true })
      if (await lstatExists(move.to)) await removeDirectorySafe(move.to)
      await moveDirectoryVerified(move.from, move.to)
    }
  }
  await withRegistryLock(async () => {
    const registry = await loadRegistry()
    if (registry.projects.some((item) => item.id === current.projectId)) {
      await writeRegistryOnly({
        schemaVersion: 1,
        projects: registry.projects.filter((item) => item.id !== current.projectId)
      })
    }
  })
  const db = await getAppDb()
  transaction(db, () => {
    db.prepare('UPDATE projects SET missing = 1, path_key = ? WHERE id = ?').run(
      missingProjectPathKey(current.projectId),
      current.projectId
    )
    closeProjectPathRanges(db, current.projectId)
    deleteSkillCacheForPath(db, current.oldPath)
  })
  await syncInjectionStateSafe()
  await deleteOperationJournal(current.opId)
  current = { ...current, updatedAt: new Date().toISOString() }
  return '清理操作已恢复完成'
}

export interface RecoveryResult {
  opId: string
  type: string
  projectId: string
  ok: boolean
  message?: string
  error?: string
}

export async function recoverPendingProjectOperations(
  options: { projectId?: string; lockTimeoutMs?: number } = {}
): Promise<RecoveryResult[]> {
  return withRecoveryGuardBypass(() =>
    withOperationHooks(() => recoverPendingProjectOperationsInternal(options))
  )
}

async function recoverPendingProjectOperationsInternal(
  options: { projectId?: string; lockTimeoutMs?: number } = {}
): Promise<RecoveryResult[]> {
  const journals = await listOperationJournals()
  const results: RecoveryResult[] = []
  for (const summary of journals) {
    if (options.projectId && summary.projectId !== options.projectId) continue
    try {
      await withProjectLock(
        summary.projectId,
        async () => {
          const journal = await readOperationJournal(summary.opId)
          if (!journal) return
          try {
            const message =
              journal.type === 'clean'
                ? await recoverCleanJournal(journal)
                : await recoverMoveJournal(journal)
            results.push({
              opId: journal.opId,
              type: journal.type,
              projectId: journal.projectId,
              ok: true,
              message
            })
          } catch (error) {
            await updateOperationJournal(journal, { error: errorMessage(error) }).catch(() => undefined)
            results.push({
              opId: journal.opId,
              type: journal.type,
              projectId: journal.projectId,
              ok: false,
              error: errorMessage(error)
            })
          }
        },
        { timeoutMs: options.lockTimeoutMs ?? 3000 }
      )
    } catch (error) {
      results.push({
        opId: summary.opId,
        type: summary.type,
        projectId: summary.projectId,
        ok: false,
        error: errorMessage(error)
      })
    }
  }
  const damaged = await listDamagedOperationJournals()
  for (const item of damaged) {
    // 无法解析 projectId 的损坏日志保守计入所有项目查询，避免被静默跳过。
    if (options.projectId && item.projectId && item.projectId !== options.projectId) continue
    results.push({
      opId: item.opId,
      type: 'corrupt',
      projectId: item.projectId ?? '',
      ok: false,
      error: `恢复日志损坏，已保留文件等待人工处理：${item.error}`
    })
  }
  return results
}

export async function listProjectOperations(): Promise<ProjectOperationRecord[]> {
  const journals = await listOperationJournals()
  const records: ProjectOperationRecord[] = journals.map((journal) => {
    const pendingSource = journal.data.sourceRetained?.status === 'pending'
    const status: ProjectOperationRecord['status'] = journal.error
      ? 'recovery-required'
      : pendingSource
        ? 'pending'
        : 'pending'
    return {
      opId: journal.opId,
      type: journal.type,
      projectId: journal.projectId,
      projectName: journal.projectName,
      oldPath: journal.oldPath,
      newPath: journal.newPath,
      phase: journal.phase,
      status,
      createdAt: journal.createdAt,
      updatedAt: journal.updatedAt,
      error: journal.error,
      warnings: journal.data.warnings ?? []
    }
  })
  const damaged = await listDamagedOperationJournals()
  const now = new Date().toISOString()
  for (const item of damaged) {
    records.push({
      opId: item.opId,
      type: 'corrupt',
      projectId: item.projectId ?? '',
      projectName: '损坏的操作日志',
      oldPath: '',
      phase: 'recovery-required',
      status: 'recovery-required',
      createdAt: now,
      updatedAt: now,
      error: `恢复日志损坏：${item.error}`,
      warnings: [],
      corrupted: true
    })
  }
  return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

// ---------------------------------------------------------------------------
// 保留副本管理
// ---------------------------------------------------------------------------

interface LeftoverRow {
  id: string
  project_id: string
  project_name: string
  kind: string
  path: string
  size_bytes: number | null
  created_at: number
  note: string | null
}

export async function listProjectLeftovers(): Promise<ProjectLeftover[]> {
  const db = await getAppDb()
  const rows = db.prepare('SELECT * FROM project_leftovers ORDER BY created_at DESC').all() as unknown as LeftoverRow[]
  const result: ProjectLeftover[] = []
  for (const row of rows) {
    result.push({
      id: row.id,
      projectId: row.project_id,
      projectName: row.project_name,
      kind: 'source-quarantine',
      path: row.path,
      sizeBytes: row.size_bytes ?? undefined,
      createdAt: new Date(Number(row.created_at)).toISOString(),
      exists: await lstatExists(row.path)
    })
  }
  return result
}

export async function deleteProjectLeftover(
  id: string,
  confirm: boolean
): Promise<{ removed: boolean; alreadyMissing?: boolean }> {
  if (confirm !== true) {
    throw new AppError('CONFIRM_REQUIRED', '删除迁移保留副本需要 confirm=true', 400)
  }
  const db = await getAppDb()
  const row = db.prepare('SELECT * FROM project_leftovers WHERE id = ?').get(id) as unknown as
    | LeftoverRow
    | undefined
  if (!row) throw new AppError('PROJECT_LEFTOVER_NOT_FOUND', '保留副本记录不存在', 404)
  if (!(await lstatExists(row.path))) {
    db.prepare('DELETE FROM project_leftovers WHERE id = ?').run(id)
    return { removed: true, alreadyMissing: true }
  }
  if (isRestrictedDefaultRoot(row.path)) {
    throw new AppError('PROJECT_LEFTOVER_UNSAFE', '保留副本路径位于受限位置，已拒绝删除', 409)
  }
  if (!(await isCanonicalDirectory(row.path))) {
    throw new AppError('PROJECT_LEFTOVER_UNSAFE', '保留副本路径不是真实目录，已拒绝删除', 409)
  }
  let marker: Record<string, unknown> | null = null
  try {
    marker = await readJsonFile<Record<string, unknown> | null>(quarantineMarkerFile(row.path), null)
  } catch {
    marker = null
  }
  if (!marker || marker.opId !== row.id || marker.projectId !== row.project_id) {
    throw new AppError(
      'PROJECT_LEFTOVER_UNSAFE',
      '保留副本缺少匹配的隔离标记，已拒绝删除；请确认目录后可手动删除并从列表移除记录',
      409
    )
  }
  await fs.rm(row.path, { recursive: true, force: false, maxRetries: 3, retryDelay: 150 })
  db.prepare('DELETE FROM project_leftovers WHERE id = ?').run(id)
  return { removed: true }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

import type {
  AppBootstrap,
  CreateProjectInput,
  ImportProjectInput,
  Project,
  ProjectIntro,
  ProjectOverview,
  ProjectSummary,
  ProjectType,
  RegistryPluginSummary,
  SetActiveSkillsInput,
  SkillSummary,
  SkillUsageResult,
  UsageOverview,
  UsageQuery
} from '../shared/types.js'
import { loadAppConfig } from './config.js'
import { getCachedOpencodeStatus } from './opencode.js'
import { APP_DATA_DIR } from './paths.js'
import { discoverSources, scanSkills } from './scanner.js'
import { attachSkillClassifications } from './skill-classification.js'
import { attachSkillPreferences } from './skill-preference.js'
import { readSkillCache } from './skill-cache.js'
import {
  catalogLocationKey,
  readRegistryPluginCatalog,
  readRegistrySkillCatalog
} from './skill-catalog.js'
import { ensureInjectionMigrated, getInjectionStatus, syncInjectionState } from './skill-injection.js'
import { KNOWN_BUILTIN_SKILL_IDS } from './builtin-skills.js'
import { APP_VERSION } from '../shared/version.js'
import {
  createProject,
  ensureDefaultProjectRootInitialized,
  findProjectRegistration,
  getProject,
  getProjectSummary,
  importProject,
  listProjects,
  parseProjectSettingsPatch,
  readProjectSidecar,
  touchProject,
  updateProject,
  writeProjectSidecar
} from './projects.js'
import { validateProjectDisplayName } from './directories.js'
import { AppError } from './errors.js'
import {
  clearProjectConfig,
  getActivationStatus,
  previewProjectConfig,
  syncProjectConfig,
  verifyProjectConfig,
  type VerifyProjectOptions
} from './activation.js'
import { withProjectLock } from './project-lock.js'
import { assertProjectWritable } from './project-recovery-guard.js'
import {
  introCompleteness,
  readProjectIntro,
  writeProjectIntro
} from './intro.js'
import { findOpencodeDb } from './opencode-usage.js'
import {
  clearUsageDb,
  getSkillUsageFromDb,
  getUsageDbStatus,
  getUsageOverviewFromDb,
  rebuildUsageDb,
  syncUsageDb,
  type UsageSyncOptions,
  type UsageSyncResult
} from './usage-db.js'

const PRESET_PATTERN =
  /assignment|delivery|exam|docx|pdf|ppt|report|homework|coursework|作业|实验|报告|交付|展板|课程|竞赛|文创/i

function withActiveProjects(skills: SkillSummary[], projects: ProjectSummary[]): SkillSummary[] {
  const activeById = new Map<string, string[]>()
  for (const project of projects) {
    for (const id of project.activeSkillIds) {
      const list = activeById.get(id) ?? []
      list.push(project.id)
      activeById.set(id, list)
    }
  }
  return skills.map((skill) => ({ ...skill, activeInProjectIds: activeById.get(skill.id) ?? [] }))
}

export async function scanAllSkills(): Promise<{
  skills: SkillSummary[]
  sources: Awaited<ReturnType<typeof scanSkills>>['sources']
  registryPlugins?: RegistryPluginSummary[]
  opencodeError?: string
}> {
  const projects = await listProjects()
  const scan = await scanSkills({ includeBuiltins: true, queryOpencode: true })
  return {
    skills: withActiveProjects(scan.skills, projects),
    sources: scan.sources,
    registryPlugins: scan.registryPlugins,
    opencodeError: scan.opencodeError
  }
}

export async function scanProjectSkills(projectIdOrPath: string): Promise<{
  project: Project
  skills: SkillSummary[]
  sources: Awaited<ReturnType<typeof scanSkills>>['sources']
  registryPlugins?: RegistryPluginSummary[]
  opencodeError?: string
}> {
  const project = await getProject(projectIdOrPath)
  if (!project) throw new Error('项目不存在')
  const projects = await listProjects()
  const scan = await scanSkills({
    projectPath: project.path,
    includeBuiltins: true,
    queryOpencode: true
  })
  return {
    project,
    skills: withActiveProjects(scan.skills, projects),
    sources: scan.sources,
    registryPlugins: scan.registryPlugins,
    opencodeError: scan.opencodeError
  }
}

export async function getBootstrap(): Promise<AppBootstrap> {
  await ensureDefaultProjectRootInitialized().catch(() => null)
  const cachedSkills = await readSkillCache()
  const scan = cachedSkills.length
    ? {
        skills: cachedSkills,
        sources: await discoverSources({ includeBuiltins: true }),
        registered: [],
        scannedAt: new Date().toISOString(),
        opencodeError: undefined as string | undefined
      }
    : await scanSkills({ includeBuiltins: true, queryOpencode: false })
  const [config, projects, cachedOpencode, cachedRegistry, registryPlugins, injection] = await Promise.all([
    loadAppConfig(),
    listProjects(),
    // Do not spawn the OpenCode CLI on the startup critical path. Builtins are
    // refreshed in the background and arrive through the skills-changed event.
    getCachedOpencodeStatus(),
    readRegistrySkillCatalog(catalogLocationKey()),
    readRegistryPluginCatalog(catalogLocationKey()),
    getInjectionStatus().catch(() => undefined)
  ])
  const existingIds = new Set(scan.skills.map((skill) => skill.id))
  const mergedSkills = [...scan.skills]
  for (const skill of cachedRegistry) {
    if (!existingIds.has(skill.id)) {
      mergedSkills.push(skill)
      existingIds.add(skill.id)
    }
  }
  const classifiedSkills = await attachSkillClassifications(mergedSkills)
  const decoratedSkills = await attachSkillPreferences(classifiedSkills)
  return {
    appVersion: process.env.WRIT_VERSION || APP_VERSION,
    config,
    projects,
    skills: withActiveProjects(decoratedSkills, projects),
    sources: scan.sources,
    registryPlugins,
    injection,
    opencode: cachedOpencode ?? {
      installed: false,
      serviceRunning: false,
      error: '正在检测 OpenCode'
    },
    opencodeError: scan.opencodeError,
    dataDir: APP_DATA_DIR
  }
}

async function choosePresetSkills(project: Project, projectType: ProjectType): Promise<string[]> {
  const scan = await scanSkills({
    projectPath: project.path,
    includeBuiltins: true,
    queryOpencode: false
  })
  // Q9：预设只自动激活项目自有 scope==='project' 技能，排除项目 compat/全局/
  // 自定义/MCP/插件与缓存技能；coursework 关键词匹配同样只在该范围内生效。
  const projectOwned = scan.skills.filter((skill) => skill.scope === 'project')
  if (projectType === 'coursework') {
    const matching = projectOwned.filter((skill) =>
      PRESET_PATTERN.test(`${skill.id} ${skill.name} ${skill.description}`)
    )
    return [...new Set([...projectOwned, ...matching].map((skill) => skill.id))]
  }
  return [...new Set(projectOwned.map((skill) => skill.id))]
}

export async function applyProjectTypePreset(idOrPath: string): Promise<Project> {
  await ensureInjectionMigrated()
  const initial = await getProject(idOrPath)
  if (!initial) throw new Error('项目不存在')
  return withProjectLock(initial.id, async () => {
    await assertProjectWritable(initial.id)
    const project = (await getProject(initial.id)) ?? initial
    const newPreset = await choosePresetSkills(project, project.projectType)
    const oldPreset = Array.isArray(project.presetSkillIds) ? new Set(project.presetSkillIds) : null
    const active = oldPreset
      ? [
          ...new Set([
            ...project.activeSkillIds.filter((id) => !oldPreset.has(id)),
            ...newPreset
          ])
        ]
      : [...new Set([...project.activeSkillIds, ...newPreset])]
    const next = await updateProject(project.id, {
      activeSkillIds: active,
      presetSkillIds: newPreset
    })
    if (next.syncEnabled) await syncProjectWithErrorSidecar(next, '预设已应用')
    return next
  })
}

async function syncProjectWithErrorSidecar<T>(project: Project, label: string): Promise<T> {
  try {
    return (await syncProjectConfig(project)) as T
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const sidecar = await readProjectSidecar(project.path).catch(() => ({}))
    await writeProjectSidecar(project.path, {
      ...sidecar,
      state: 'error',
      message: `${label}，但同步 OpenCode 配置失败：${message}`
    }).catch(() => undefined)
    throw error
  }
}

async function applyPresetAndSync(project: Project): Promise<Project> {
  return withProjectLock(project.id, async () => {
    await assertProjectWritable(project.id)
    const latest = (await getProject(project.id)) ?? project
    const config = await loadAppConfig()
    const presetSkillIds = await choosePresetSkills(latest, latest.projectType ?? 'real')
    const active = [
      ...new Set([...config.injection.defaultSkillIds, ...presetSkillIds])
    ]
    const next = await updateProject(latest.id, {
      activeSkillIds: active,
      presetSkillIds
    })
    if (next.syncEnabled) {
      await syncProjectWithErrorSidecar(next, '预设已应用')
    }
    return next
  })
}

export async function importProjectAndPreset(input: ImportProjectInput): Promise<Project> {
  const project = await importProject(input)
  return applyPresetAndSync(project)
}

export async function createProjectAndPreset(input: CreateProjectInput): Promise<Project> {
  const project = await createProject(input)
  return applyPresetAndSync(project)
}

export async function getProjectOverview(idOrPath: string): Promise<ProjectOverview> {
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  const summary = await getProjectSummary(project.id)
  if (!summary) throw new Error('项目不存在')
  const scan = await scanProjectSkills(project.id)
  const intro = await readProjectIntro(project.path)
  const activation = await getActivationStatus(project)
  return {
    project: summary,
    intro: intro.intro,
    introIssues: intro.issues,
    availableSkills: scan.skills,
    activeSkillIds: project.activeSkillIds,
    activation
  }
}

export async function setProjectIntro(idOrPath: string, input: unknown): Promise<ProjectIntro> {
  await ensureInjectionMigrated()
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  return withProjectLock(project.id, async () => {
    await assertProjectWritable(project.id)
    const latest = (await getProject(project.id)) ?? project
    const intro = await writeProjectIntro(latest.path, input, { projectType: latest.projectType })
    const next = await updateProject(latest.id, { introUpdatedAt: intro.updatedAt })
    if (next.syncEnabled) await syncProjectWithErrorSidecar(next, '项目介绍已保存')
    return intro
  })
}

export async function getProjectIntroData(idOrPath: string): Promise<{
  intro: ProjectIntro | null
  completeness: number
  issues: Awaited<ReturnType<typeof readProjectIntro>>['issues']
}> {
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  const result = await readProjectIntro(project.path)
  return { intro: result.intro, completeness: introCompleteness(result.intro), issues: result.issues }
}

export async function setProjectActiveSkills(
  idOrPath: string,
  input: SetActiveSkillsInput
): Promise<Project> {
  await ensureInjectionMigrated()
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  return withProjectLock(project.id, async () => {
    await assertProjectWritable(project.id)
    const next = await updateProject(project.id, { activeSkillIds: input.activeSkillIds })
    if (input.sync !== false && next.syncEnabled) await syncProjectWithErrorSidecar(next, '技能激活状态已保存')
    return next
  })
}

export async function setProjectSettings(idOrPath: string, rawPatch: unknown): Promise<Project> {
  const patch = parseProjectSettingsPatch(rawPatch)
  await ensureInjectionMigrated()
  const initial = await getProject(idOrPath)
  if (!initial) throw new AppError('PROJECT_NOT_FOUND', '项目不存在', 404)
  return withProjectLock(initial.id, async () => {
    await assertProjectWritable(initial.id)
    const project = await getProject(initial.id)
    if (!project) throw new AppError('PROJECT_NOT_FOUND', '项目不存在', 404)

    let activeSkillIds: string[] | undefined
    if (patch.includeBuiltins !== undefined) {
      const active = new Set(project.activeSkillIds)
      for (const id of KNOWN_BUILTIN_SKILL_IDS) {
        if (patch.includeBuiltins) active.add(id)
        else active.delete(id)
      }
      activeSkillIds = [...active]
    }
    const fields = {
      projectType: patch.projectType,
      activeSkillIds,
      includeBuiltins: patch.includeBuiltins,
      strictSkills: patch.strictSkills,
      syncEnabled: patch.syncEnabled,
      injectIntro: patch.injectIntro
    }

    let next: Project
    if (patch.name !== undefined) {
      const newName = validateProjectDisplayName(patch.name)
      let previousIntro: ProjectIntro | null = null
      let savedIntro: ProjectIntro | null = null
      if (patch.syncIntroTitle) {
        const current = await readProjectIntro(project.path)
        if (!current.intro) {
          throw new AppError('PROJECT_INTRO_NOT_FOUND', '项目还没有介绍，无法同步介绍标题', 404)
        }
        previousIntro = current.intro
        savedIntro = await writeProjectIntro(
          project.path,
          { ...current.intro, name: newName },
          { projectType: project.projectType }
        )
      }
      try {
        next = await updateProject(project.id, {
          ...fields,
          name: newName,
          introUpdatedAt: savedIntro?.updatedAt
        })
      } catch (error) {
        if (previousIntro) {
          await writeProjectIntro(project.path, previousIntro, { projectType: project.projectType }).catch(() => undefined)
        }
        throw error
      }
    } else {
      next = await updateProject(project.id, fields)
    }

    if (patch.syncEnabled === false) {
      await clearProjectConfig(next)
      return next
    }
    const affectsActivation =
      patch.syncEnabled === true ||
      patch.projectType !== undefined ||
      patch.includeBuiltins !== undefined ||
      patch.strictSkills !== undefined ||
      patch.injectIntro !== undefined
    if (next.syncEnabled && affectsActivation) {
      try {
        await syncProjectConfig(next)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const sidecar = await readProjectSidecar(next.path).catch(() => ({}))
        await writeProjectSidecar(next.path, {
          ...sidecar,
          state: 'error',
          message: `设置已保存，但同步 OpenCode 配置失败：${message}`
        }).catch(() => undefined)
        throw error
      }
    }
    return next
  })
}

export async function syncProject(idOrPath: string) {
  await ensureInjectionMigrated()
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  return withProjectLock(project.id, async () => {
    await assertProjectWritable(project.id)
    const latest = (await getProject(project.id)) ?? project
    await syncInjectionState()
    return syncProjectWithErrorSidecar<Awaited<ReturnType<typeof syncProjectConfig>>>(latest, '项目同步')
  })
}

export async function previewProject(idOrPath: string) {
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  return previewProjectConfig(project)
}

export async function verifyProject(idOrPath: string, options: VerifyProjectOptions = {}) {
  await ensureInjectionMigrated()
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  return withProjectLock(project.id, async () => {
    await assertProjectWritable(project.id)
    const latest = (await getProject(project.id)) ?? project
    return verifyProjectConfig(latest, options)
  })
}

export async function touchProjectById(idOrPath: string): Promise<void> {
  const project = await getProject(idOrPath)
  if (project) {
    await touchProject(project.id)
    return
  }
  const entry = await findProjectRegistration(idOrPath)
  if (entry) await touchProject(entry.id)
}

export async function getUsageOverview(query: UsageQuery = {}): Promise<UsageOverview> {
  const config = await loadAppConfig()
  return getUsageOverviewFromDb(query, { enabled: config.usage.enabled })
}

export async function getSkillUsage(
  skillId: string,
  query: UsageQuery = {}
): Promise<SkillUsageResult> {
  const config = await loadAppConfig()
  return getSkillUsageFromDb(skillId, query, { enabled: config.usage.enabled })
}

export async function refreshUsage(): Promise<UsageOverview> {
  const config = await loadAppConfig()
  if (!config.usage.enabled) return getUsageOverview({ force: true })
  await syncUsageDb({ force: true })
  return getUsageOverview({ force: true })
}

async function triggerAutoRules(reason: string): Promise<void> {
  try {
    const { reconcileAutoInjectionRules } = await import('./auto-injection.js')
    await reconcileAutoInjectionRules(reason)
  } catch {
    // 自动规则重算失败不应改变用量扫描结果；错误由规则侧元信息记录。
  }
}

export async function scanUsage(options: UsageSyncOptions = {}): Promise<UsageSyncResult> {
  const config = await loadAppConfig()
  if (!config.usage.enabled) {
    return {
      ok: false,
      skipped: true,
      reason: '用量统计已在设置中关闭',
      events: 0,
      fileTouches: 0,
      processedRows: 0,
      durationMs: 0
    }
  }
  const result = await syncUsageDb(options)
  if (result.ok && !result.skipped) await triggerAutoRules('usage-scan')
  return result
}

export async function rebuildUsage(options: Omit<UsageSyncOptions, 'rebuild'> = {}): Promise<UsageSyncResult> {
  const config = await loadAppConfig()
  if (!config.usage.enabled) {
    return {
      ok: false,
      skipped: true,
      reason: '用量统计已在设置中关闭',
      events: 0,
      fileTouches: 0,
      processedRows: 0,
      durationMs: 0
    }
  }
  const result = await rebuildUsageDb(options)
  if (result.ok) await triggerAutoRules('usage-rebuild')
  return result
}

export async function getUsageStatus() {
  return getUsageDbStatus()
}

export async function clearUsageHistory(): Promise<void> {
  await clearUsageDb()
}

export async function getUsageDbInfo() {
  return findOpencodeDb()
}

export { getProject, getProjectSummary, listProjects, updateProject }

export {
  moveProject,
  relocateProject,
  cleanProjectTraces,
  previewProjectMove,
  previewProjectRelocate,
  previewProjectCleanup,
  listProjectOperations,
  recoverPendingProjectOperations,
  listProjectLeftovers,
  deleteProjectLeftover
} from './project-lifecycle.js'

export {
  createSkillBackup,
  listSkillBackups,
  getSkillBackup,
  exportSkillBackup,
  deleteSkillBackup,
  importSkillBackup,
  restoreSkillBackup,
  latestSkillBackupAt
} from './skill-backup.js'

export {
  getDatabaseInfo,
  backupDatabase,
  checkDatabase,
  vacuumDatabase,
  listDatabaseBackups
} from './database-info.js'

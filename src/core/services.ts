import type {
  AppBootstrap,
  CreateProjectInput,
  ImportProjectInput,
  Project,
  ProjectIntro,
  ProjectOverview,
  ProjectSummary,
  ProjectType,
  SetActiveSkillsInput,
  SkillSummary,
  SkillUsageResult,
  UsageOverview,
  UsageQuery
} from '../shared/types.js'
import { loadAppConfig } from './config.js'
import { getOpencodeStatus } from './opencode.js'
import { APP_DATA_DIR } from './paths.js'
import { scanSkills } from './scanner.js'
import { APP_VERSION } from '../shared/version.js'
import {
  createProject,
  getProject,
  getProjectSummary,
  importProject,
  listProjects,
  touchProject,
  updateProject
} from './projects.js'
import {
  clearProjectConfig,
  getActivationStatus,
  previewProjectConfig,
  syncProjectConfig,
  verifyProjectConfig,
  type VerifyProjectOptions
} from './activation.js'
import {
  introCompleteness,
  readProjectIntro,
  writeProjectIntro
} from './intro.js'
import {
  clearUsageCache,
  findOpencodeDb,
  getSkillUsage as readSkillUsage,
  getUsageOverview as readUsageOverview
} from './opencode-usage.js'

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
  opencodeError?: string
}> {
  const projects = await listProjects()
  const scan = await scanSkills({ includeBuiltins: true, queryOpencode: true })
  return {
    skills: withActiveProjects(scan.skills, projects),
    sources: scan.sources,
    opencodeError: scan.opencodeError
  }
}

export async function scanProjectSkills(projectIdOrPath: string): Promise<{
  project: Project
  skills: SkillSummary[]
  sources: Awaited<ReturnType<typeof scanSkills>>['sources']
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
    opencodeError: scan.opencodeError
  }
}

export async function getBootstrap(): Promise<AppBootstrap> {
  const [config, projects, scan, opencode] = await Promise.all([
    loadAppConfig(),
    listProjects(),
    scanSkills({ includeBuiltins: true, queryOpencode: true }),
    getOpencodeStatus()
  ])
  return {
    appVersion: process.env.SKILLDECK_VERSION || APP_VERSION,
    config,
    projects,
    skills: withActiveProjects(scan.skills, projects),
    sources: scan.sources,
    opencode,
    dataDir: APP_DATA_DIR
  }
}

async function choosePresetSkills(project: Project, projectType: ProjectType): Promise<string[]> {
  const scan = await scanSkills({
    projectPath: project.path,
    includeBuiltins: true,
    queryOpencode: false
  })
  const local = scan.skills.filter((skill) => skill.scope === 'project').map((skill) => skill.id)
  if (projectType === 'coursework') {
    const matching = scan.skills
      .filter((skill) => skill.scope !== 'builtin')
      .filter((skill) => PRESET_PATTERN.test(`${skill.id} ${skill.name} ${skill.description}`))
      .map((skill) => skill.id)
    return [...new Set([...local, ...matching])]
  }
  return [...new Set(local)]
}

export async function applyProjectTypePreset(idOrPath: string): Promise<Project> {
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  const active = await choosePresetSkills(project, project.projectType)
  const next = await updateProject(project.id, { activeSkillIds: active })
  if (next.syncEnabled) await syncProjectConfig(next)
  return next
}

export async function importProjectAndPreset(input: ImportProjectInput): Promise<Project> {
  let project = await importProject(input)
  const active = await choosePresetSkills(project, project.projectType ?? 'real')
  project = await updateProject(project.id, { activeSkillIds: active })
  if (project.syncEnabled) await syncProjectConfig(project)
  return project
}

export async function createProjectAndPreset(input: CreateProjectInput): Promise<Project> {
  let project = await createProject(input)
  const active = await choosePresetSkills(project, project.projectType ?? 'real')
  project = await updateProject(project.id, { activeSkillIds: active })
  if (project.syncEnabled) await syncProjectConfig(project)
  return project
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
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  const intro = await writeProjectIntro(project.path, input, { projectType: project.projectType })
  const next = await updateProject(project.id, { introUpdatedAt: intro.updatedAt })
  if (next.syncEnabled) await syncProjectConfig(next)
  return intro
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
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  const next = await updateProject(project.id, { activeSkillIds: input.activeSkillIds })
  if (input.sync !== false && next.syncEnabled) await syncProjectConfig(next)
  return next
}

export async function setProjectSettings(
  idOrPath: string,
  patch: {
    name?: string
    projectType?: ProjectType
    includeBuiltins?: boolean
    strictSkills?: boolean
    syncEnabled?: boolean
    injectIntro?: boolean
  }
): Promise<Project> {
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  const next = await updateProject(project.id, patch)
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
    await syncProjectConfig(next)
  }
  return next
}

export async function syncProject(idOrPath: string) {
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  return syncProjectConfig(project)
}

export async function previewProject(idOrPath: string) {
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  return previewProjectConfig(project)
}

export async function verifyProject(idOrPath: string, options: VerifyProjectOptions = {}) {
  const project = await getProject(idOrPath)
  if (!project) throw new Error('项目不存在')
  return verifyProjectConfig(project, options)
}

export async function touchProjectById(idOrPath: string): Promise<void> {
  const project = await getProject(idOrPath)
  if (project) await touchProject(project.id)
}

export async function getUsageOverview(query: UsageQuery = {}): Promise<UsageOverview> {
  const config = await loadAppConfig()
  return readUsageOverview(query, { enabled: config.usage.enabled })
}

export async function getSkillUsage(
  skillId: string,
  query: UsageQuery = {}
): Promise<SkillUsageResult> {
  const config = await loadAppConfig()
  return readSkillUsage(skillId, query, { enabled: config.usage.enabled })
}

export async function refreshUsage(): Promise<UsageOverview> {
  clearUsageCache()
  return getUsageOverview({ force: true })
}

export async function getUsageDbInfo() {
  return findOpencodeDb()
}

export { getProject, getProjectSummary, listProjects, updateProject }

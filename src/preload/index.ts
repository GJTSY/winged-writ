import { contextBridge, ipcRenderer } from 'electron'
import { IPC, type IpcError, type IpcResult, type SkilldeckApi } from '../shared/ipc.js'
import type {
  AppBootstrap,
  AppConfig,
  CreateProjectInput,
  CreateSkillInput,
  DiagnosticsInfo,
  ImportProjectInput,
  IntroValidationResult,
  OpencodeStatus,
  Project,
  ProjectIntro,
  ProjectOverview,
  ProjectSummary,
  SetActiveSkillsInput,
  SkillDetail,
  SkillSummary,
  SkillUsageResult,
  UpdateSkillMetaInput,
  UsageOverview,
  UsageQuery
} from '../shared/types.js'

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const result = (await ipcRenderer.invoke(channel, ...args)) as IpcResult<T>
  if (!result.ok) {
    const error = new Error(result.error.message) as Error & IpcError
    error.code = result.error.code
    ;(error as unknown as { details?: unknown }).details = result.error.details
    throw error
  }
  return result.data
}

function subscribe(channel: string, callback: () => void): () => void {
  const listener = () => callback()
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: SkilldeckApi = {
  app: {
    bootstrap: () => invoke<AppBootstrap>(IPC.appBootstrap),
    diagnostics: () => invoke<DiagnosticsInfo>(IPC.appDiagnostics),
    chooseDirectory: () => invoke<string | null>(IPC.appChooseDirectory),
    openDataDir: () => invoke<void>(IPC.appOpenDataDir),
    openExternal: (url: string) => invoke<void>(IPC.appOpenExternal, url),
    showItemInFolder: (target: string) => invoke<void>(IPC.appShowItemInFolder, target),
    copyText: (text: string) => invoke<void>(IPC.appCopyText, text)
  },
  skills: {
    scan: (projectPath?: string) => invoke(IPC.skillsScan, projectPath),
    get: (key: string, projectPath?: string) => invoke<SkillDetail>(IPC.skillsGet, key, projectPath),
    updateMeta: (key: string, update: UpdateSkillMetaInput, projectPath?: string) =>
      invoke<SkillSummary>(IPC.skillsUpdateMeta, key, update, projectPath),
    updateBody: (key: string, body: string, projectPath?: string) =>
      invoke<SkillSummary>(IPC.skillsUpdateBody, key, body, projectPath),
    updateRaw: (key: string, raw: string, projectPath?: string) =>
      invoke<SkillSummary>(IPC.skillsUpdateRaw, key, raw, projectPath),
    readFile: (key: string, relativePath: string, projectPath?: string) =>
      invoke(IPC.skillsReadFile, key, relativePath, projectPath),
    writeFile: (key: string, relativePath: string, content: string, projectPath?: string) =>
      invoke(IPC.skillsWriteFile, key, relativePath, content, projectPath),
    createFile: (key: string, relativePath: string, content: string | undefined, projectPath?: string) =>
      invoke(IPC.skillsCreateFile, key, relativePath, content, projectPath),
    deleteFile: (key: string, relativePath: string, projectPath?: string) =>
      invoke(IPC.skillsDeleteFile, key, relativePath, projectPath),
    create: (input: CreateSkillInput) => invoke(IPC.skillsCreate, input),
    trash: (key: string, projectPath?: string) => invoke(IPC.skillsTrash, key, projectPath)
  },
  projects: {
    list: () => invoke<ProjectSummary[]>(IPC.projectsList),
    get: (idOrPath: string) => invoke<Project>(IPC.projectsGet, idOrPath),
    overview: (idOrPath: string) => invoke<ProjectOverview>(IPC.projectsOverview, idOrPath),
    create: (input: CreateProjectInput) => invoke<Project>(IPC.projectsCreate, input),
    import: (input: ImportProjectInput) => invoke<Project>(IPC.projectsImport, input),
    update: (idOrPath: string, patch) => invoke<Project>(IPC.projectsUpdate, idOrPath, patch),
    remove: (idOrPath: string, deleteMetadata?: boolean) =>
      invoke(IPC.projectsRemove, idOrPath, deleteMetadata),
    touch: (idOrPath: string) => invoke<void>(IPC.projectsTouch, idOrPath),
    preset: (idOrPath: string) => invoke<Project>(IPC.projectsPreset, idOrPath),
    introGet: (idOrPath: string) => invoke(IPC.projectsIntroGet, idOrPath),
    introSet: (idOrPath: string, intro: unknown) =>
      invoke<ProjectIntro>(IPC.projectsIntroSet, idOrPath, intro),
    introValidate: (intro: unknown) =>
      invoke<IntroValidationResult>(IPC.projectsIntroValidate, intro),
    introDetect: (idOrPath: string) => invoke<ProjectIntro>(IPC.projectsIntroDetect, idOrPath),
    skillsScan: (idOrPath: string) => invoke(IPC.projectsSkillsScan, idOrPath),
    skillsSet: (idOrPath: string, input: SetActiveSkillsInput) =>
      invoke<Project>(IPC.projectsSkillsSet, idOrPath, input),
    sync: (idOrPath: string) => invoke(IPC.projectsSync, idOrPath),
    preview: (idOrPath: string) => invoke(IPC.projectsPreview, idOrPath),
    verify: (idOrPath: string, options?: { deep?: boolean; model?: string }) =>
      invoke(IPC.projectsVerify, idOrPath, options),
    openFolder: (target: string) => invoke<void>(IPC.projectsOpenFolder, target),
    openOpencode: (target: string) => invoke<void>(IPC.projectsOpenOpencode, target)
  },
  settings: {
    get: () => invoke<AppConfig>(IPC.settingsGet),
    update: (patch: Partial<AppConfig>) => invoke<AppConfig>(IPC.settingsUpdate, patch),
    rotateToken: () => invoke<AppConfig>(IPC.settingsRotateToken),
    opencodeStatus: (force?: boolean) => invoke<OpencodeStatus>(IPC.settingsOpencodeStatus, force),
    installCli: () => invoke(IPC.settingsInstallCli),
    installMcp: () => invoke(IPC.settingsInstallMcp),
    diagnostics: () => invoke<DiagnosticsInfo>(IPC.settingsDiagnostics),
    cleanupBackups: () => invoke<{ removed: number }>(IPC.settingsCleanupBackups),
    apiInfo: () => invoke<{ port?: number; url?: string }>(IPC.settingsApiInfo)
  },
  usage: {
    overview: (query?: UsageQuery) => invoke<UsageOverview>(IPC.usageOverview, query),
    skill: (skillId: string, query?: UsageQuery) =>
      invoke<SkillUsageResult>(IPC.usageSkill, skillId, query),
    refresh: () => invoke<UsageOverview>(IPC.usageRefresh),
    openDataDir: () => invoke<void>(IPC.usageOpenDataDir)
  },
  events: {
    onSkillsChanged: (callback: () => void) => subscribe(IPC.eventSkillsChanged, callback),
    onProjectsChanged: (callback: () => void) => subscribe(IPC.eventProjectsChanged, callback),
    onOpencodeChanged: (callback: () => void) => subscribe(IPC.eventOpencodeChanged, callback),
    onNavigateBack: (callback: () => void) => subscribe(IPC.eventNavigateBack, callback),
    onNavigateForward: (callback: () => void) => subscribe(IPC.eventNavigateForward, callback)
  }
}

contextBridge.exposeInMainWorld('skilldeck', api)

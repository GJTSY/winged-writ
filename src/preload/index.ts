import { contextBridge, ipcRenderer } from 'electron'
import { IPC, type IpcError, type IpcResult, type SettingsUpdateOptions, type WritApi } from '../shared/ipc.js'
import type { AppearanceConfig } from '../shared/appearance.js'
import type {
  AppBootstrap,
  AppConfig,
  CreateProjectInput,
  CreateSkillInput,
  CreateSkillResult,
  DatabaseInfo,
  DiagnosticsInfo,
  ImportProjectInput,
  IntroValidationResult,
  OpencodeStatus,
  Project,
  ProjectIntro,
  ProjectOverview,
  ProjectSummary,
  SetActiveSkillsInput,
  SkillBackupCreateInput,
  SkillBackupImportInput,
  SkillBackupRestoreInput,
  SkillBackupRestoreResult,
  SkillBackupSummary,
  SkillDetail,
  SkillSummary,
  SkillUsageResult,
  UpdateSkillMetaInput,
  UsageDbStatus,
  UsageOverview,
  UsageQuery,
  UsageScanState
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

function subscribePayload<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: unknown, payload: T) => callback(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

function readInitialAppearance(): AppearanceConfig | null {
  const prefix = '--writ-appearance='
  const arg = process.argv.find((value) => value.startsWith(prefix))
  if (!arg) return null
  try {
    return JSON.parse(decodeURIComponent(arg.slice(prefix.length))) as AppearanceConfig
  } catch {
    return null
  }
}

const api: WritApi = {
  app: {
    bootstrap: () => invoke<AppBootstrap>(IPC.appBootstrap),
    initialAppearance: readInitialAppearance(),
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
    create: (input: CreateSkillInput) => invoke<CreateSkillResult>(IPC.skillsCreate, input),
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
  appearance: {
    chooseImage: () => invoke(IPC.appearanceChooseImage)
  },
  settings: {
    get: () => invoke<AppConfig>(IPC.settingsGet),
    update: (patch: Partial<AppConfig>, options?: SettingsUpdateOptions) =>
      invoke<AppConfig>(IPC.settingsUpdate, patch, options),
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
    scan: (options?: { force?: boolean; rebuild?: boolean; dbPath?: string }) =>
      invoke<UsageScanState>(IPC.usageScan, options),
    status: () => invoke<UsageDbStatus>(IPC.usageStatus),
    cancel: () => invoke<void>(IPC.usageCancel),
    openDataDir: () => invoke<void>(IPC.usageOpenDataDir)
  },
  data: {
    info: () => invoke<DatabaseInfo>(IPC.dataInfo),
    backupDatabase: () => invoke<{ path: string; size: number }>(IPC.dataBackup),
    check: () => invoke<{ ok: boolean; messages: string[] }>(IPC.dataCheck),
    vacuum: () => invoke<{ before: number; after: number }>(IPC.dataVacuum),
    clearUsage: () => invoke<void>(IPC.dataClearUsage),
    listSkillBackups: () => invoke<SkillBackupSummary[]>(IPC.skillBackups),
    createSkillBackup: (input: SkillBackupCreateInput) =>
      invoke<SkillBackupSummary>(IPC.skillBackupCreate, input),
    getSkillBackup: (id: string) => invoke<SkillBackupSummary | null>(IPC.skillBackupGet, id),
    importSkillBackup: (input: SkillBackupImportInput) =>
      invoke<SkillBackupSummary>(IPC.skillBackupImport, input),
    exportSkillBackup: (id: string, targetPath: string) =>
      invoke<string>(IPC.skillBackupExport, id, targetPath),
    deleteSkillBackup: (id: string) => invoke<void>(IPC.skillBackupDelete, id),
    restoreSkillBackup: (input: SkillBackupRestoreInput) =>
      invoke<SkillBackupRestoreResult>(IPC.skillBackupRestore, input),
    chooseBackupFile: () => invoke<string | null>(IPC.dataChooseBackupFile),
    chooseExportPath: (defaultName?: string) =>
      invoke<string | null>(IPC.dataChooseExportPath, defaultName)
  },
  events: {
    onSkillsChanged: (callback: () => void) => subscribe(IPC.eventSkillsChanged, callback),
    onProjectsChanged: (callback: () => void) => subscribe(IPC.eventProjectsChanged, callback),
    onOpencodeChanged: (callback: () => void) => subscribe(IPC.eventOpencodeChanged, callback),
    onNavigateBack: (callback: () => void) => subscribe(IPC.eventNavigateBack, callback),
    onNavigateForward: (callback: () => void) => subscribe(IPC.eventNavigateForward, callback),
    onUsageChanged: (callback: () => void) => subscribe(IPC.eventUsageChanged, callback),
    onUsageProgress: (callback) => subscribePayload(IPC.eventUsageProgress, callback)
  }
}

contextBridge.exposeInMainWorld('writ', api)

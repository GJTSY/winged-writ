import { contextBridge, ipcRenderer } from 'electron'
import {
  IPC,
  type ChooseDirectoryOptions,
  type IpcError,
  type IpcResult,
  type SettingsUpdateOptions,
  type WritApi
} from '../shared/ipc.js'
import type { AppearanceConfig } from '../shared/appearance.js'
import type { SkillClassificationPatch } from '../shared/skill-classification.js'
import type { ProjectDiskUsage, ResourceWatchState } from '../shared/resources.js'
import type {
  AppBootstrap,
  AppConfig,
  AutoInjectionApplySummary,
  AutoInjectionPreview,
  AutoInjectionRule,
  AutoInjectionRuleInput,
  AutoInjectionRuleSaveResult,
  ClassificationExportResult,
  ClassificationImportOptions,
  ClassificationImportPreview,
  CreateProjectInput,
  CreateSkillInput,
  CreateSkillResult,
  DatabaseInfo,
  DiagnosticsInfo,
  DirectoryInspection,
  EvaluateSkillInput,
  ImportProjectInput,
  InjectionStatus,
  IntroValidationResult,
  OpencodeStatus,
  Project,
  ProjectCleanupPreview,
  ProjectCleanupResult,
  ProjectIntro,
  ProjectLeftover,
  ProjectMoveInput,
  ProjectMovePreview,
  ProjectMoveResult,
  ProjectOperationRecord,
  ProjectOverview,
  ProjectRelocateInput,
  ProjectRelocatePreview,
  ProjectRelocateResult,
  ProjectSummary,
  SetActiveSkillsInput,
  SkillBackupCreateInput,
  SkillBackupImportInput,
  SkillBackupRestoreInput,
  SkillBackupRestoreResult,
  SkillBackupSummary,
  SkillDetail,
  SkillEvaluation,
  SkillMaintenanceSummary,
  SkillPreference,
  SkillPreferenceInput,
  SkillReviewData,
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
    chooseDirectory: (options?: ChooseDirectoryOptions) =>
      invoke<string | null>(IPC.appChooseDirectory, options),
    checkDirectory: (input: string) => invoke<DirectoryInspection>(IPC.appCheckDirectory, input),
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
    trash: (key: string, projectPath?: string) => invoke(IPC.skillsTrash, key, projectPath),
    setClassification: (key: string, input: SkillClassificationPatch, projectPath?: string) =>
      invoke(IPC.skillsSetClassification, key, input, projectPath),
    clearClassification: (key: string, projectPath?: string) =>
      invoke(IPC.skillsClearClassification, key, projectPath),
    maintenance: (key: string, projectPath?: string, query?: { days?: number }) =>
      invoke<SkillMaintenanceSummary>(IPC.skillsMaintenance, key, projectPath, query),
    review: (key: string, projectPath?: string) =>
      invoke<SkillReviewData>(IPC.skillsReview, key, projectPath),
    setPreference: (key: string, input: SkillPreferenceInput, projectPath?: string) =>
      invoke<SkillPreference>(IPC.skillsSetPreference, key, input, projectPath),
    clearPreference: (key: string, projectPath?: string) =>
      invoke<void>(IPC.skillsClearPreference, key, projectPath),
    evaluate: (key: string, input: EvaluateSkillInput, projectPath?: string) =>
      invoke<SkillEvaluation>(IPC.skillsEvaluate, key, input, projectPath)
  },
  classifications: {
    chooseExportPath: (defaultName?: string) =>
      invoke<string | null>(IPC.classificationsChooseExportPath, defaultName),
    chooseImportFile: () => invoke<string | null>(IPC.classificationsChooseImportFile),
    export: (path: string, options?: { overwrite?: boolean }) =>
      invoke<ClassificationExportResult>(IPC.classificationsExport, path, options),
    previewImport: (path: string, options?: ClassificationImportOptions) =>
      invoke<ClassificationImportPreview>(IPC.classificationsPreviewImport, path, options),
    import: (path: string, options?: ClassificationImportOptions) =>
      invoke<ClassificationImportPreview>(IPC.classificationsImport, path, options)
  },
  autoRules: {
    list: () => invoke<AutoInjectionRule[]>(IPC.autoRulesList),
    preview: (input: AutoInjectionRuleInput, id?: string) =>
      invoke<AutoInjectionPreview>(IPC.autoRulesPreview, input, id),
    save: (input: AutoInjectionRuleInput, id?: string) =>
      invoke<AutoInjectionRuleSaveResult>(IPC.autoRulesSave, input, id),
    remove: (id: string) => invoke<AutoInjectionApplySummary>(IPC.autoRulesRemove, id),
    resetExclusions: (id: string) =>
      invoke<AutoInjectionApplySummary>(IPC.autoRulesResetExclusions, id),
    reconcile: () => invoke<AutoInjectionApplySummary>(IPC.autoRulesReconcile)
  },
  projects: {
    list: () => invoke<ProjectSummary[]>(IPC.projectsList),
    summary: (idOrPath: string) => invoke<ProjectSummary | null>(IPC.projectsSummary, idOrPath),
    get: (idOrPath: string) => invoke<Project>(IPC.projectsGet, idOrPath),
    overview: (idOrPath: string) => invoke<ProjectOverview>(IPC.projectsOverview, idOrPath),
    create: (input: CreateProjectInput) => invoke<Project>(IPC.projectsCreate, input),
    import: (input: ImportProjectInput) => invoke<Project>(IPC.projectsImport, input),
    update: (idOrPath: string, patch) => invoke<Project>(IPC.projectsUpdate, idOrPath, patch),
    remove: (idOrPath: string, deleteMetadata?: boolean) =>
      invoke(IPC.projectsRemove, idOrPath, deleteMetadata),
    previewMove: (input: ProjectMoveInput) =>
      invoke<ProjectMovePreview>(IPC.projectsPreviewMove, input),
    move: (input: ProjectMoveInput, options?: { sync?: boolean }) =>
      invoke<ProjectMoveResult>(IPC.projectsMove, input, options),
    previewRelocate: (input: ProjectRelocateInput) =>
      invoke<ProjectRelocatePreview>(IPC.projectsPreviewRelocate, input),
    relocate: (input: ProjectRelocateInput, options?: { sync?: boolean }) =>
      invoke<ProjectRelocateResult>(IPC.projectsRelocate, input, options),
    previewCleanup: (idOrPath: string) =>
      invoke<ProjectCleanupPreview>(IPC.projectsPreviewCleanup, idOrPath),
    clean: (idOrPath: string) => invoke<ProjectCleanupResult>(IPC.projectsClean, idOrPath),
    operations: () => invoke<ProjectOperationRecord[]>(IPC.projectsOperations),
    recoverOperations: () =>
      invoke<Array<{ opId: string; ok: boolean; message?: string; error?: string }>>(
        IPC.projectsRecoverOperations
      ),
    leftovers: () => invoke<ProjectLeftover[]>(IPC.projectsLeftovers),
    deleteLeftover: (id: string, confirm: boolean) =>
      invoke<{ removed: boolean; alreadyMissing?: boolean }>(IPC.projectsDeleteLeftover, id, confirm),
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
  injection: {
    status: () => invoke<InjectionStatus>(IPC.injectionStatus),
    repair: () => invoke<InjectionStatus>(IPC.injectionRepair),
    restartOpencode: () => invoke<InjectionStatus>(IPC.injectionRestartOpencode, true),
    removePlugin: (confirm: boolean) => invoke<InjectionStatus>(IPC.injectionRemovePlugin, confirm),
    setDefaults: (ids: string[], expectedDefaultSkillIds?: string[]) =>
      invoke<AppConfig>(IPC.injectionSetDefaults, ids, expectedDefaultSkillIds),
    setEnabled: (enabled: boolean) => invoke<AppConfig>(IPC.injectionSetEnabled, enabled)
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
    exportSkillBackup: (id: string, targetPath: string, options?: { overwrite?: boolean }) =>
      invoke<string>(IPC.skillBackupExport, id, targetPath, options),
    deleteSkillBackup: (id: string) => invoke<void>(IPC.skillBackupDelete, id),
    restoreSkillBackup: (input: SkillBackupRestoreInput) =>
      invoke<SkillBackupRestoreResult>(IPC.skillBackupRestore, input),
    chooseBackupFile: () => invoke<string | null>(IPC.dataChooseBackupFile),
    chooseExportPath: (defaultName?: string) =>
      invoke<string | null>(IPC.dataChooseExportPath, defaultName)
  },
  resources: {
    watch: () => invoke<ResourceWatchState>(IPC.resourcesWatch),
    unwatch: () => invoke<void>(IPC.resourcesUnwatch),
    setPaused: (paused: boolean) => invoke<ResourceWatchState>(IPC.resourcesSetPaused, paused),
    refresh: () => invoke<void>(IPC.resourcesRefresh),
    measureDisk: (projectId: string) =>
      invoke<ProjectDiskUsage>(IPC.resourcesMeasureDisk, projectId),
    cancelDisk: (projectId?: string) => invoke<void>(IPC.resourcesCancelDisk, projectId)
  },
  events: {
    onSkillsChanged: (callback: () => void) => subscribe(IPC.eventSkillsChanged, callback),
    onProjectsChanged: (callback: () => void) => subscribe(IPC.eventProjectsChanged, callback),
    onOpencodeChanged: (callback: () => void) => subscribe(IPC.eventOpencodeChanged, callback),
    onNavigateBack: (callback: () => void) => subscribe(IPC.eventNavigateBack, callback),
    onNavigateForward: (callback: () => void) => subscribe(IPC.eventNavigateForward, callback),
    onUsageChanged: (callback: () => void) => subscribe(IPC.eventUsageChanged, callback),
    onUsageProgress: (callback) => subscribePayload(IPC.eventUsageProgress, callback),
    onResourceState: (callback) => subscribePayload(IPC.eventResourceState, callback)
  }
}

contextBridge.exposeInMainWorld('writ', api)

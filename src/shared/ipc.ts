import type { AppearanceConfig } from './appearance.js'
import type {
  ProjectDiskUsage,
  ResourceWatchState
} from './resources.js'
import type { SkillClassification, SkillClassificationPatch } from './skill-classification.js'
import type {
  ActivationPlan,
  ActivationStatus,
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
  RegistryPluginSummary,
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
  SkillFileContent,
  SkillMaintenanceSummary,
  SkillPreference,
  SkillPreferenceInput,
  SkillReviewData,
  SkillSummary,
  SkillUsageResult,
  SkillSourceInfo,
  UpdateSkillMetaInput,
  UsageDbStatus,
  UsageOverview,
  UsageQuery,
  UsageScanProgress,
  UsageScanState
} from './types.js'

export interface IpcError {
  code: string
  message: string
  details?: unknown
}

export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: IpcError }

export interface ScanSkillsResult {
  skills: SkillSummary[]
  sources: SkillSourceInfo[]
  registryPlugins?: RegistryPluginSummary[]
  opencodeError?: string
}

export interface ProjectConfigPreview {
  targetPath: string
  before: string
  after: string
  plan: ActivationPlan
}

export interface InstallCliResult {
  path: string
  command: string
}

export interface InstallMcpResult {
  configPath: string
  command: string
}

export interface DeleteResult {
  trashPath?: string
  removed?: boolean
}

export interface ProjectRemoveResult {
  removed: boolean
  id?: string
  name?: string
  path?: string
  trashPath?: string
  trashPaths?: string[]
  warnings?: import('../shared/types.js').ProjectOperationIssue[]
}

export interface ProjectSettingsPatch {
  name?: string
  syncIntroTitle?: boolean
  projectType?: Project['projectType']
  includeBuiltins?: boolean
  strictSkills?: boolean
  syncEnabled?: boolean
  injectIntro?: boolean
}

export interface ChooseDirectoryOptions {
  title?: string
  defaultPath?: string
}

export interface AppearanceImageInput {
  bytes: Uint8Array
  width: number
  height: number
}

export interface SettingsUpdateOptions {
  image?: AppearanceImageInput
  clearImage?: boolean
}

export interface ChosenImage {
  name: string
  bytes: Uint8Array
}

export interface WritApi {
  app: {
    bootstrap(): Promise<AppBootstrap>
    initialAppearance: AppearanceConfig | null
    diagnostics(): Promise<DiagnosticsInfo>
    chooseDirectory(options?: ChooseDirectoryOptions): Promise<string | null>
    checkDirectory(input: string): Promise<DirectoryInspection>
    openDataDir(): Promise<void>
    openExternal(url: string): Promise<void>
    showItemInFolder(target: string): Promise<void>
    copyText(text: string): Promise<void>
  }
  skills: {
    scan(projectPath?: string): Promise<ScanSkillsResult>
    get(key: string, projectPath?: string): Promise<SkillDetail>
    updateMeta(key: string, update: UpdateSkillMetaInput, projectPath?: string): Promise<SkillSummary>
    updateBody(key: string, body: string, projectPath?: string): Promise<SkillSummary>
    updateRaw(key: string, raw: string, projectPath?: string): Promise<SkillSummary>
    readFile(key: string, relativePath: string, projectPath?: string): Promise<SkillFileContent>
    writeFile(key: string, relativePath: string, content: string, projectPath?: string): Promise<{ path: string; size: number }>
    createFile(key: string, relativePath: string, content: string | undefined, projectPath?: string): Promise<{ path: string }>
    deleteFile(key: string, relativePath: string, projectPath?: string): Promise<DeleteResult>
    create(input: CreateSkillInput): Promise<CreateSkillResult>
    trash(key: string, projectPath?: string): Promise<DeleteResult>
    setClassification(
      key: string,
      input: SkillClassificationPatch,
      projectPath?: string
    ): Promise<SkillClassification>
    clearClassification(key: string, projectPath?: string): Promise<void>
    maintenance(key: string, projectPath?: string, query?: { days?: number }): Promise<SkillMaintenanceSummary>
    review(key: string, projectPath?: string): Promise<SkillReviewData>
    setPreference(key: string, input: SkillPreferenceInput, projectPath?: string): Promise<SkillPreference>
    clearPreference(key: string, projectPath?: string): Promise<void>
    evaluate(key: string, input: EvaluateSkillInput, projectPath?: string): Promise<SkillEvaluation>
  }
  classifications: {
    chooseExportPath(defaultName?: string): Promise<string | null>
    chooseImportFile(): Promise<string | null>
    export(path: string, options?: { overwrite?: boolean }): Promise<ClassificationExportResult>
    previewImport(path: string, options?: ClassificationImportOptions): Promise<ClassificationImportPreview>
    import(path: string, options?: ClassificationImportOptions): Promise<ClassificationImportPreview>
  }
  autoRules: {
    list(): Promise<AutoInjectionRule[]>
    preview(input: AutoInjectionRuleInput, id?: string): Promise<AutoInjectionPreview>
    save(input: AutoInjectionRuleInput, id?: string): Promise<AutoInjectionRuleSaveResult>
    remove(id: string): Promise<AutoInjectionApplySummary>
    resetExclusions(id: string): Promise<AutoInjectionApplySummary>
    reconcile(): Promise<AutoInjectionApplySummary>
  }
  projects: {
    list(): Promise<ProjectSummary[]>
    summary(idOrPath: string): Promise<ProjectSummary | null>
    get(idOrPath: string): Promise<Project>
    overview(idOrPath: string): Promise<ProjectOverview>
    create(input: CreateProjectInput): Promise<Project>
    import(input: ImportProjectInput): Promise<Project>
    update(idOrPath: string, patch: ProjectSettingsPatch): Promise<Project>
    remove(idOrPath: string, deleteMetadata?: boolean): Promise<ProjectRemoveResult>
    previewMove(input: ProjectMoveInput): Promise<ProjectMovePreview>
    move(input: ProjectMoveInput, options?: { sync?: boolean }): Promise<ProjectMoveResult>
    previewRelocate(input: ProjectRelocateInput): Promise<ProjectRelocatePreview>
    relocate(input: ProjectRelocateInput, options?: { sync?: boolean }): Promise<ProjectRelocateResult>
    previewCleanup(idOrPath: string): Promise<ProjectCleanupPreview>
    clean(idOrPath: string): Promise<ProjectCleanupResult>
    operations(): Promise<ProjectOperationRecord[]>
    recoverOperations(): Promise<Array<{ opId: string; ok: boolean; message?: string; error?: string }>>
    leftovers(): Promise<ProjectLeftover[]>
    deleteLeftover(id: string, confirm: boolean): Promise<{ removed: boolean; alreadyMissing?: boolean }>
    touch(idOrPath: string): Promise<void>
    preset(idOrPath: string): Promise<Project>
    introGet(idOrPath: string): Promise<{ intro: ProjectIntro | null; completeness: number; issues: IntroValidationResult['issues'] }>
    introSet(idOrPath: string, intro: unknown): Promise<ProjectIntro>
    introValidate(intro: unknown): Promise<IntroValidationResult>
    introDetect(idOrPath: string): Promise<ProjectIntro>
    skillsScan(idOrPath: string): Promise<ScanSkillsResult>
    skillsSet(idOrPath: string, input: SetActiveSkillsInput): Promise<Project>
    sync(idOrPath: string): Promise<ActivationStatus>
    preview(idOrPath: string): Promise<ProjectConfigPreview>
    verify(idOrPath: string, options?: { deep?: boolean; model?: string }): Promise<ActivationStatus>
    openFolder(target: string): Promise<void>
    openOpencode(target: string): Promise<void>
  }
  appearance: {
    chooseImage(): Promise<ChosenImage | null>
  }
  settings: {
    get(): Promise<AppConfig>
    update(patch: Partial<AppConfig>, options?: SettingsUpdateOptions): Promise<AppConfig>
    rotateToken(): Promise<AppConfig>
    opencodeStatus(force?: boolean): Promise<OpencodeStatus>
    installCli(): Promise<InstallCliResult>
    installMcp(): Promise<InstallMcpResult>
    diagnostics(): Promise<DiagnosticsInfo>
    cleanupBackups(): Promise<{ removed: number }>
    apiInfo(): Promise<{ port?: number; url?: string }>
  }
  injection: {
    status(): Promise<InjectionStatus>
    repair(): Promise<InjectionStatus>
    restartOpencode(): Promise<InjectionStatus>
    removePlugin(confirm: boolean): Promise<InjectionStatus>
    setDefaults(ids: string[], expectedDefaultSkillIds?: string[]): Promise<AppConfig>
    setEnabled(enabled: boolean): Promise<AppConfig>
  }
  usage: {
    overview(query?: UsageQuery): Promise<UsageOverview>
    skill(skillId: string, query?: UsageQuery): Promise<SkillUsageResult>
    refresh(): Promise<UsageOverview>
    scan(options?: { force?: boolean; rebuild?: boolean; dbPath?: string }): Promise<UsageScanState>
    status(): Promise<UsageDbStatus>
    cancel(): Promise<void>
    openDataDir(): Promise<void>
  }
  data: {
    info(): Promise<DatabaseInfo>
    backupDatabase(): Promise<{ path: string; size: number }>
    check(): Promise<{ ok: boolean; messages: string[] }>
    vacuum(): Promise<{ before: number; after: number }>
    clearUsage(): Promise<void>
    listSkillBackups(): Promise<SkillBackupSummary[]>
    createSkillBackup(input: SkillBackupCreateInput): Promise<SkillBackupSummary>
    getSkillBackup(id: string): Promise<SkillBackupSummary | null>
    importSkillBackup(input: SkillBackupImportInput): Promise<SkillBackupSummary>
    exportSkillBackup(id: string, targetPath: string, options?: { overwrite?: boolean }): Promise<string>
    deleteSkillBackup(id: string): Promise<void>
    restoreSkillBackup(input: SkillBackupRestoreInput): Promise<SkillBackupRestoreResult>
    chooseBackupFile(): Promise<string | null>
    chooseExportPath(defaultName?: string): Promise<string | null>
  }
  events: {
    onSkillsChanged(callback: () => void): () => void
    onProjectsChanged(callback: () => void): () => void
    onOpencodeChanged(callback: () => void): () => void
    onNavigateBack(callback: () => void): () => void
    onNavigateForward(callback: () => void): () => void
    onUsageChanged(callback: () => void): () => void
    onUsageProgress(callback: (progress: UsageScanProgress) => void): () => void
    onResourceState(callback: (state: ResourceWatchState) => void): () => void
  }
  resources: {
    watch(): Promise<ResourceWatchState>
    unwatch(): Promise<void>
    setPaused(paused: boolean): Promise<ResourceWatchState>
    refresh(): Promise<void>
    measureDisk(projectId: string): Promise<ProjectDiskUsage>
    cancelDisk(projectId?: string): Promise<void>
  }
}

export const IPC = {
  appBootstrap: 'app:bootstrap',
  appDiagnostics: 'app:diagnostics',
  appChooseDirectory: 'app:choose-directory',
  appCheckDirectory: 'app:check-directory',
  appOpenDataDir: 'app:open-data-dir',
  appOpenExternal: 'app:open-external',
  appShowItemInFolder: 'app:show-item-in-folder',
  appCopyText: 'app:copy-text',

  appearanceChooseImage: 'appearance:choose-image',

  skillsScan: 'skills:scan',
  skillsGet: 'skills:get',
  skillsUpdateMeta: 'skills:update-meta',
  skillsUpdateBody: 'skills:update-body',
  skillsUpdateRaw: 'skills:update-raw',
  skillsReadFile: 'skills:read-file',
  skillsWriteFile: 'skills:write-file',
  skillsCreateFile: 'skills:create-file',
  skillsDeleteFile: 'skills:delete-file',
  skillsCreate: 'skills:create',
  skillsTrash: 'skills:trash',
  skillsSetClassification: 'skills:set-classification',
  skillsClearClassification: 'skills:clear-classification',
  skillsMaintenance: 'skills:maintenance',
  skillsReview: 'skills:review',
  skillsSetPreference: 'skills:set-preference',
  skillsClearPreference: 'skills:clear-preference',
  skillsEvaluate: 'skills:evaluate',

  classificationsChooseExportPath: 'classifications:choose-export-path',
  classificationsChooseImportFile: 'classifications:choose-import-file',
  classificationsExport: 'classifications:export',
  classificationsPreviewImport: 'classifications:preview-import',
  classificationsImport: 'classifications:import',

  autoRulesList: 'auto-rules:list',
  autoRulesPreview: 'auto-rules:preview',
  autoRulesSave: 'auto-rules:save',
  autoRulesRemove: 'auto-rules:remove',
  autoRulesResetExclusions: 'auto-rules:reset-exclusions',
  autoRulesReconcile: 'auto-rules:reconcile',

  projectsList: 'projects:list',
  projectsSummary: 'projects:summary',
  projectsGet: 'projects:get',
  projectsOverview: 'projects:overview',
  projectsCreate: 'projects:create',
  projectsImport: 'projects:import',
  projectsUpdate: 'projects:update',
  projectsRemove: 'projects:remove',
  projectsPreviewMove: 'projects:preview-move',
  projectsMove: 'projects:move',
  projectsPreviewRelocate: 'projects:preview-relocate',
  projectsRelocate: 'projects:relocate',
  projectsPreviewCleanup: 'projects:preview-cleanup',
  projectsClean: 'projects:clean',
  projectsOperations: 'projects:operations',
  projectsRecoverOperations: 'projects:recover-operations',
  projectsLeftovers: 'projects:leftovers',
  projectsDeleteLeftover: 'projects:delete-leftover',
  projectsTouch: 'projects:touch',
  projectsPreset: 'projects:preset',
  projectsIntroGet: 'projects:intro-get',
  projectsIntroSet: 'projects:intro-set',
  projectsIntroValidate: 'projects:intro-validate',
  projectsIntroDetect: 'projects:intro-detect',
  projectsSkillsScan: 'projects:skills-scan',
  projectsSkillsSet: 'projects:skills-set',
  projectsSync: 'projects:sync',
  projectsPreview: 'projects:preview',
  projectsVerify: 'projects:verify',
  projectsOpenFolder: 'projects:open-folder',
  projectsOpenOpencode: 'projects:open-opencode',

  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  settingsRotateToken: 'settings:rotate-token',
  settingsOpencodeStatus: 'settings:opencode-status',
  settingsInstallCli: 'settings:install-cli',
  settingsInstallMcp: 'settings:install-mcp',
  settingsDiagnostics: 'settings:diagnostics',
  settingsCleanupBackups: 'settings:cleanup-backups',
  settingsApiInfo: 'settings:api-info',

  injectionStatus: 'injection:status',
  injectionRepair: 'injection:repair',
  injectionRestartOpencode: 'injection:restart-opencode',
  injectionRemovePlugin: 'injection:remove-plugin',
  injectionSetDefaults: 'injection:set-defaults',
  injectionSetEnabled: 'injection:set-enabled',

  usageOverview: 'usage:overview',
  usageSkill: 'usage:skill',
  usageRefresh: 'usage:refresh',
  usageScan: 'usage:scan',
  usageStatus: 'usage:status',
  usageCancel: 'usage:cancel',
  usageOpenDataDir: 'usage:open-data-dir',

  dataInfo: 'data:info',
  dataBackup: 'data:backup',
  dataCheck: 'data:check',
  dataVacuum: 'data:vacuum',
  dataClearUsage: 'data:clear-usage',
  dataChooseBackupFile: 'data:choose-backup-file',
  dataChooseExportPath: 'data:choose-export-path',

  skillBackups: 'skill-backups:list',
  skillBackupCreate: 'skill-backups:create',
  skillBackupGet: 'skill-backups:get',
  skillBackupImport: 'skill-backups:import',
  skillBackupExport: 'skill-backups:export',
  skillBackupDelete: 'skill-backups:delete',
  skillBackupRestore: 'skill-backups:restore',

  resourcesWatch: 'resources:watch',
  resourcesUnwatch: 'resources:unwatch',
  resourcesSetPaused: 'resources:set-paused',
  resourcesRefresh: 'resources:refresh',
  resourcesMeasureDisk: 'resources:measure-disk',
  resourcesCancelDisk: 'resources:cancel-disk',

  eventSkillsChanged: 'event:skills-changed',
  eventProjectsChanged: 'event:projects-changed',
  eventOpencodeChanged: 'event:opencode-changed',
  eventNavigateBack: 'event:navigate-back',
  eventNavigateForward: 'event:navigate-forward',
  eventUsageChanged: 'event:usage-changed',
  eventUsageProgress: 'event:usage-progress',
  eventResourceState: 'event:resource-state'
} as const

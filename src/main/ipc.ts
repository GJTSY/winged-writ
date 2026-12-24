import { app, clipboard, dialog, ipcMain, shell, type WebContents } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  AppConfig,
  AutoInjectionRuleInput,
  ClassificationImportOptions,
  CreateProjectInput,
  CreateSkillInput,
  DiagnosticsInfo,
  EvaluateSkillInput,
  ImportProjectInput,
  SetActiveSkillsInput,
  SkillClassificationPatch,
  SkillPreferenceInput,
  UpdateSkillMetaInput,
  UsageQuery
} from '../shared/types.js'
import {
  IPC,
  type ChooseDirectoryOptions,
  type ChosenImage,
  type IpcResult,
  type ProjectSettingsPatch,
  type SettingsUpdateOptions
} from '../shared/ipc.js'
import { loadAppConfig, rotateApiToken, updateAppConfig } from '../core/config.js'
import { inspectDirectory } from '../core/directories.js'
import { AppError } from '../core/errors.js'
import { cleanupBackups } from '../core/fs-utils.js'
import { getOpencodeStatus } from '../core/opencode.js'
import { APP_DATA_DIR, CONFIG_PATH, PROJECTS_PATH, getGlobalSkillSources } from '../core/paths.js'
import {
  getInjectionStatus,
  reconcileInjectionSetup,
  removePluginAndDisable,
  setDefaultSkillIds,
  ensureInjectionMigrated,
  setInjectionEnabled
} from '../core/skill-injection.js'
import { repairInjectionSetup, restartOpencodeForInjection } from '../core/injection-migration.js'
import { MAX_BACKGROUND_SOURCE_BYTES, pruneBackgrounds, saveBackgroundImage } from './appearance-service.js'
import { getSkillDetail } from '../core/scanner.js'
import { getSkillMaintenanceSummaryForSkill } from '../core/skill-maintenance.js'
import { evaluateSkillWithModel, getSkillReviewDataForSkill } from '../core/skill-review.js'
import { clearSkillPreferenceForSkill, setSkillPreferenceForSkill } from '../core/skill-preference.js'
import {
  exportSkillClassifications,
  importSkillClassifications,
  previewClassificationsImport
} from '../core/classification-transfer.js'
import {
  deleteInjectionRuleWithApply,
  listInjectionRules,
  previewInjectionRule,
  reconcileAutoInjectionRules,
  resetInjectionRuleExclusions,
  saveInjectionRuleWithApply
} from '../core/auto-injection.js'
import {
  clearSkillClassification,
  createSkillTextFile,
  deleteSkillTextFile,
  readSkillTextFile,
  setSkillClassification,
  trashSkill,
  updateSkillBody,
  updateSkillMeta,
  updateSkillRaw,
  writeSkillTextFile
} from '../core/skills.js'
import { createSkillWithActivation } from '../core/skill-authoring.js'
import { getProject, removeProject } from '../core/projects.js'
import {
  applyProjectTypePreset,
  backupDatabase,
  checkDatabase,
  clearUsageHistory,
  createProjectAndPreset,
  createSkillBackup,
  deleteSkillBackup,
  deleteProjectLeftover,
  exportSkillBackup,
  getBootstrap,
  listProjectLeftovers,
  listProjectOperations,
  cleanProjectTraces,
  moveProject,
  previewProjectCleanup,
  previewProjectMove,
  previewProjectRelocate,
  recoverPendingProjectOperations,
  relocateProject,
  getDatabaseInfo,
  getProjectIntroData,
  getProjectOverview,
  getProjectSummary,
  getSkillBackup,
  getSkillUsage,
  getUsageDbInfo,
  getUsageOverview,
  getUsageStatus,
  importProjectAndPreset,
  importSkillBackup,
  listProjects,
  listSkillBackups,
  restoreSkillBackup,
  scanAllSkills,
  scanProjectSkills,
  setProjectActiveSkills,
  setProjectIntro,
  setProjectSettings,
  syncProject,
  vacuumDatabase,
  previewProject,
  verifyProject,
  touchProjectById
} from '../core/services.js'
import { cancelUsageScan, getUsageScanState, refreshUsageWorker, startUsageScan } from './usage-service.js'
import { detectProjectIntro, validateIntro } from '../core/intro.js'
import { toApiError } from '../core/errors.js'
import { installCli, installMcp } from './cli-install.js'
import { getRecentErrors, logError, readRecentErrorsFromLog } from './logger.js'
import { DIAGNOSTIC_ERROR_LIMIT } from '../shared/diagnostics.js'
import { assertSafeLocalOpenTarget } from '../core/path-identity.js'
import { getApiServerInfo, restartApiServer } from './api-server.js'
import { openInOpencode } from './opencode-launch.js'
import { requestWatcherRefresh } from './watcher.js'
import {
  cancelProjectDisk,
  measureProjectDisk,
  refreshResources,
  setResourcesPaused,
  unwatchResources,
  watchResources
} from './resource-service.js'

type Handler = (...args: any[]) => Promise<any> | any

let settingsWriteQueue: Promise<unknown> = Promise.resolve()

function enqueueSettingsWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = settingsWriteQueue.then(task, task)
  settingsWriteQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function isTrustedIpcSender(event: { senderFrame?: { parent?: unknown } | null; sender: WebContents }): boolean {
  try {
    const frame = event.senderFrame
    if (!frame) return false
    const mainFrame = event.sender.mainFrame
    return !frame.parent && frame === mainFrame
  } catch {
    return false
  }
}

const UNTRUSTED_IPC_ERROR = {
  code: 'FORBIDDEN',
  message: '不允许来自子框架或未知来源的 IPC 调用'
}

function handle(channel: string, fn: Handler): void {
  ipcMain.handle(channel, async (event, ...args): Promise<IpcResult<unknown>> => {
    if (!isTrustedIpcSender(event)) return { ok: false, error: UNTRUSTED_IPC_ERROR }
    try {
      return { ok: true, data: await fn(...args) }
    } catch (error) {
      logError(`IPC ${channel} 失败`, error)
      return { ok: false, error: toApiError(error) }
    }
  })
}

function handleWithSender(
  channel: string,
  fn: (sender: WebContents, ...args: any[]) => Promise<any> | any
): void {
  ipcMain.handle(channel, async (event, ...args): Promise<IpcResult<unknown>> => {
    if (!isTrustedIpcSender(event)) return { ok: false, error: UNTRUSTED_IPC_ERROR }
    try {
      return { ok: true, data: await fn(event.sender, ...args) }
    } catch (error) {
      logError(`IPC ${channel} 失败`, error)
      return { ok: false, error: toApiError(error) }
    }
  })
}

async function buildDiagnostics(): Promise<DiagnosticsInfo> {
  const [config, opencode, injection, historicalErrors] = await Promise.all([
    loadAppConfig(),
    getOpencodeStatus(true),
    getInjectionStatus().catch(() => undefined),
    readRecentErrorsFromLog({ maxLines: DIAGNOSTIC_ERROR_LIMIT }).catch(() => [])
  ])
  const lastErrors = [...new Set([...historicalErrors, ...getRecentErrors()])].slice(-DIAGNOSTIC_ERROR_LIMIT)
  return {
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    dataDir: APP_DATA_DIR,
    configPath: CONFIG_PATH,
    projectsPath: PROJECTS_PATH,
    globalSources: getGlobalSkillSources().map((item) => item.path),
    opencode,
    lastErrors,
    injection
  }
}

export function registerIpc(): void {
  handle(IPC.appBootstrap, () => getBootstrap())
  handle(IPC.appDiagnostics, () => buildDiagnostics())
  handle(IPC.appChooseDirectory, async (options?: ChooseDirectoryOptions) => {
    let defaultPath: string | undefined
    if (options?.defaultPath?.trim()) {
      const info = await inspectDirectory(options.defaultPath)
      if (info.ok && info.path) defaultPath = info.path
    }
    const result = await dialog.showOpenDialog({
      title: options?.title?.trim() || '选择文件夹',
      defaultPath,
      properties: ['openDirectory', 'createDirectory']
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  handle(IPC.appCheckDirectory, (input: string) => inspectDirectory(input))
  handle(IPC.appOpenDataDir, async () => {
    await shell.openPath(APP_DATA_DIR)
  })
  handle(IPC.appOpenExternal, async (url: string) => {
    if (!/^https?:\/\//i.test(url)) throw new Error('只允许打开 http/https 链接')
    await shell.openExternal(url)
  })
  handle(IPC.appShowItemInFolder, async (target: string) => {
    shell.showItemInFolder(path.resolve(target))
  })
  handle(IPC.appCopyText, async (text: string) => {
    clipboard.writeText(text)
  })

  handle(IPC.skillsScan, async (projectPath?: string) => {
    if (projectPath) {
      const result = await scanProjectSkills(projectPath)
      return {
        skills: result.skills,
        sources: result.sources,
        registryPlugins: result.registryPlugins,
        opencodeError: result.opencodeError
      }
    }
    return scanAllSkills()
  })
  handle(IPC.skillsGet, (key: string, projectPath?: string) =>
    getSkillDetail(key, { projectPath, includeBuiltins: true, queryOpencode: true })
  )
  handle(IPC.skillsUpdateMeta, (key: string, update: UpdateSkillMetaInput, projectPath?: string) =>
    updateSkillMeta(key, update, { projectPath })
  )
  handle(IPC.skillsUpdateBody, (key: string, body: string, projectPath?: string) =>
    updateSkillBody(key, body, { projectPath })
  )
  handle(IPC.skillsUpdateRaw, (key: string, raw: string, projectPath?: string) =>
    updateSkillRaw(key, raw, { projectPath })
  )
  handle(IPC.skillsReadFile, async (key: string, relativePath: string, projectPath?: string) => {
    const file = await readSkillTextFile(key, relativePath, { projectPath })
    return { ...file, encoding: 'utf8' as const }
  })
  handle(IPC.skillsWriteFile, (key: string, relativePath: string, content: string, projectPath?: string) =>
    writeSkillTextFile(key, relativePath, content, { projectPath })
  )
  handle(IPC.skillsCreateFile, (key: string, relativePath: string, content: string | undefined, projectPath?: string) =>
    createSkillTextFile(key, relativePath, content ?? '', { projectPath })
  )
  handle(IPC.skillsDeleteFile, (key: string, relativePath: string, projectPath?: string) =>
    deleteSkillTextFile(key, relativePath, { projectPath })
  )
  handle(IPC.skillsCreate, (input: CreateSkillInput) => createSkillWithActivation(input))
  handle(IPC.skillsTrash, (key: string, projectPath?: string) => trashSkill(key, { projectPath }))
  handle(
    IPC.skillsSetClassification,
    (key: string, input: SkillClassificationPatch, projectPath?: string) =>
      setSkillClassification(key, input, { projectPath })
  )
  handle(IPC.skillsClearClassification, async (key: string, projectPath?: string) => {
    await clearSkillClassification(key, { projectPath })
  })
  handle(
    IPC.skillsMaintenance,
    async (key: string, projectPath?: string, query?: { days?: number }) => {
      const detail = await getSkillDetail(key, {
        projectPath,
        includeBuiltins: true,
        queryOpencode: false
      })
      return getSkillMaintenanceSummaryForSkill(detail, { projectPath, days: query?.days })
    }
  )
  handle(IPC.skillsReview, async (key: string, projectPath?: string) => {
    const detail = await getSkillDetail(key, {
      projectPath,
      includeBuiltins: true,
      queryOpencode: false
    })
    return getSkillReviewDataForSkill(detail, { projectPath })
  })
  handle(
    IPC.skillsSetPreference,
    async (key: string, input: SkillPreferenceInput, projectPath?: string) => {
      const detail = await getSkillDetail(key, {
        projectPath,
        includeBuiltins: true,
        queryOpencode: false
      })
      const preference = await setSkillPreferenceForSkill(detail, input, { projectPath })
      requestWatcherRefresh()
      return preference
    }
  )
  handle(IPC.skillsClearPreference, async (key: string, projectPath?: string) => {
    const detail = await getSkillDetail(key, {
      projectPath,
      includeBuiltins: true,
      queryOpencode: false
    })
    await clearSkillPreferenceForSkill(detail, { projectPath })
    requestWatcherRefresh()
  })
  handle(
    IPC.skillsEvaluate,
    async (key: string, input: EvaluateSkillInput, projectPath?: string) => {
      const detail = await getSkillDetail(key, {
        projectPath,
        includeBuiltins: true,
        queryOpencode: true
      })
      return evaluateSkillWithModel(detail, input, { projectPath })
    }
  )

  handle(IPC.classificationsChooseExportPath, async (defaultName?: string) => {
    const now = new Date()
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
    const result = await dialog.showSaveDialog({
      title: '导出技能分类',
      defaultPath: defaultName || `writ-classifications-${stamp}.json`,
      filters: [{ name: '羽书技能分类', extensions: ['json'] }]
    })
    return result.canceled ? null : result.filePath ?? null
  })
  handle(IPC.classificationsChooseImportFile, async () => {
    const result = await dialog.showOpenDialog({
      title: '选择技能分类文件',
      filters: [{ name: '羽书技能分类', extensions: ['json'] }],
      properties: ['openFile']
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  handle(
    IPC.classificationsExport,
    (filePath: string, options?: { overwrite?: boolean }) =>
      exportSkillClassifications(filePath, options ?? {})
  )
  handle(
    IPC.classificationsPreviewImport,
    (filePath: string, options?: ClassificationImportOptions) =>
      previewClassificationsImport(filePath, options ?? {})
  )
  handle(
    IPC.classificationsImport,
    async (filePath: string, options?: ClassificationImportOptions) => {
      const result = await importSkillClassifications(filePath, options ?? {})
      if (!result.dryRun) requestWatcherRefresh()
      return result
    }
  )

  handle(IPC.autoRulesList, () => listInjectionRules())
  handle(IPC.autoRulesPreview, (input: AutoInjectionRuleInput, id?: string) =>
    previewInjectionRule(input, id)
  )
  handle(IPC.autoRulesSave, async (input: AutoInjectionRuleInput, id?: string) => {
    const result = await saveInjectionRuleWithApply(input, id)
    requestWatcherRefresh()
    return result
  })
  handle(IPC.autoRulesRemove, async (id: string) => {
    const result = await deleteInjectionRuleWithApply(id)
    requestWatcherRefresh()
    return result
  })
  handle(IPC.autoRulesResetExclusions, async (id: string) => {
    const result = await resetInjectionRuleExclusions(id)
    requestWatcherRefresh()
    return result
  })
  handle(IPC.autoRulesReconcile, async () => {
    const results = await reconcileAutoInjectionRules('manual')
    requestWatcherRefresh()
    return { results, warnings: results.flatMap((item) => item.warnings) }
  })

  handle(IPC.projectsList, () => listProjects())
  handle(IPC.projectsSummary, (idOrPath: string) => getProjectSummary(idOrPath))
  handle(IPC.projectsGet, async (idOrPath: string) => {
    const project = await getProject(idOrPath)
    if (!project) throw new Error('项目不存在')
    return project
  })
  handle(IPC.projectsOverview, (idOrPath: string) => getProjectOverview(idOrPath))
  handle(IPC.projectsCreate, async (input: CreateProjectInput) => {
    const project = await createProjectAndPreset(input)
    requestWatcherRefresh()
    return project
  })
  handle(IPC.projectsImport, async (input: ImportProjectInput) => {
    const project = await importProjectAndPreset(input)
    requestWatcherRefresh()
    return project
  })
  handle(IPC.projectsUpdate, (idOrPath: string, patch: ProjectSettingsPatch) => setProjectSettings(idOrPath, patch))
  handle(IPC.projectsRemove, async (idOrPath: string, deleteMetadata?: boolean) => {
    const result = await removeProject(idOrPath, deleteMetadata)
    if (!result.removed) throw new AppError('PROJECT_NOT_FOUND', '项目不存在或已被移除', 404)
    requestWatcherRefresh()
    return result
  })
  handle(IPC.projectsPreviewMove, (input: Parameters<typeof previewProjectMove>[0]) =>
    previewProjectMove(input)
  )
  handle(IPC.projectsMove, async (input: Parameters<typeof moveProject>[0], options?: { sync?: boolean }) => {
    const result = await moveProject(input, options)
    requestWatcherRefresh()
    return result
  })
  handle(IPC.projectsPreviewRelocate, (input: Parameters<typeof previewProjectRelocate>[0]) =>
    previewProjectRelocate(input)
  )
  handle(
    IPC.projectsRelocate,
    async (input: Parameters<typeof relocateProject>[0], options?: { sync?: boolean }) => {
      const result = await relocateProject(input, options)
      requestWatcherRefresh()
      return result
    }
  )
  handle(IPC.projectsPreviewCleanup, (idOrPath: string) => previewProjectCleanup(idOrPath))
  handle(IPC.projectsClean, async (idOrPath: string) => {
    const result = await cleanProjectTraces(idOrPath)
    requestWatcherRefresh()
    return result
  })
  handle(IPC.projectsOperations, () => listProjectOperations())
  handle(IPC.projectsRecoverOperations, async () => {
    const result = await recoverPendingProjectOperations()
    if (result.some((item) => item.ok)) requestWatcherRefresh()
    return result
  })
  handle(IPC.projectsLeftovers, () => listProjectLeftovers())
  handle(IPC.projectsDeleteLeftover, (id: string, confirm: boolean) => deleteProjectLeftover(id, confirm))
  handle(IPC.projectsTouch, (idOrPath: string) => touchProjectById(idOrPath))
  handle(IPC.projectsPreset, (idOrPath: string) => applyProjectTypePreset(idOrPath))
  handle(IPC.projectsIntroGet, (idOrPath: string) => getProjectIntroData(idOrPath))
  handle(IPC.projectsIntroSet, (idOrPath: string, intro: unknown) => setProjectIntro(idOrPath, intro))
  handle(IPC.projectsIntroValidate, (intro: unknown) => validateIntro(intro))
  handle(IPC.projectsIntroDetect, async (idOrPath: string) => {
    const project = await getProject(idOrPath)
    if (!project) throw new Error('项目不存在')
    return detectProjectIntro(project.path, project.name)
  })
  handle(IPC.projectsSkillsScan, async (idOrPath: string) => {
    const result = await scanProjectSkills(idOrPath)
    return {
      skills: result.skills,
      sources: result.sources,
      registryPlugins: result.registryPlugins,
      opencodeError: result.opencodeError
    }
  })
  handle(IPC.projectsSkillsSet, (idOrPath: string, input: SetActiveSkillsInput) => setProjectActiveSkills(idOrPath, input))
  handle(IPC.projectsSync, (idOrPath: string) => syncProject(idOrPath))
  handle(IPC.projectsPreview, (idOrPath: string) => previewProject(idOrPath))
  handle(IPC.projectsVerify, (idOrPath: string, options?: { deep?: boolean; model?: string }) =>
    verifyProject(idOrPath, options)
  )
  handle(IPC.projectsOpenFolder, async (target: string) => {
    const resolved = await assertSafeLocalOpenTarget(target)
    const result = await shell.openPath(resolved)
    if (result) throw new Error(result)
  })
  handle(IPC.projectsOpenOpencode, (target: string) => openInOpencode(path.resolve(target)))

  handle(IPC.settingsGet, () => loadAppConfig())

  handle(IPC.appearanceChooseImage, async (): Promise<ChosenImage | null> => {
    const result = await dialog.showOpenDialog({
      title: '选择背景图片',
      defaultPath: app.getPath('pictures'),
      properties: ['openFile'],
      filters: [
        { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'bmp'] }
      ]
    })
    const file = result.filePaths[0]
    if (result.canceled || !file) return null
    const info = await fs.stat(file)
    if (info.size > MAX_BACKGROUND_SOURCE_BYTES) {
      throw new Error(`图片超过 ${Math.round(MAX_BACKGROUND_SOURCE_BYTES / 1024 / 1024)}MB，请先压缩`)
    }
    const buffer = await fs.readFile(file)
    return { name: path.basename(file), bytes: new Uint8Array(buffer) }
  })

  handle(IPC.settingsUpdate, (patch: Partial<AppConfig>, options?: SettingsUpdateOptions) =>
    enqueueSettingsWrite(async () => {
    let nextPatch = patch
    if (options?.image) {
      if (!patch.ui?.appearance) throw new Error('缺少外观配置，无法保存背景')
      const saved = await saveBackgroundImage(options.image.bytes)
      nextPatch = {
        ...patch,
        ui: {
          ...patch.ui,
          appearance: {
            ...patch.ui.appearance,
            background: {
              ...patch.ui.appearance.background,
              kind: 'image',
              image: saved.image,
              hash: saved.hash
            }
          }
        }
      }
    } else if (options?.clearImage && patch.ui?.appearance) {
      nextPatch = {
        ...patch,
        ui: {
          ...patch.ui,
          appearance: {
            ...patch.ui.appearance,
            background: {
              ...patch.ui.appearance.background,
              image: '',
              hash: ''
            }
          }
        }
      }
    }

    if (nextPatch.injection !== undefined) await ensureInjectionMigrated()
    const before = await loadAppConfig()
    const next = await updateAppConfig(nextPatch)
    await pruneBackgrounds(next.ui.appearance.background.image)
    const apiChanged =
      before.api.enabled !== next.api.enabled ||
      before.api.port !== next.api.port ||
      before.api.token !== next.api.token
    if (apiChanged) await restartApiServer()
    if (JSON.stringify(before.scanner.extraSources) !== JSON.stringify(next.scanner.extraSources)) {
      requestWatcherRefresh()
    }
    if (JSON.stringify(before.injection) !== JSON.stringify(next.injection)) {
      await reconcileInjectionSetup()
    }
    return next
    })
  )
  handle(IPC.injectionStatus, () => getInjectionStatus())
  handle(IPC.injectionRepair, async () => {
    await repairInjectionSetup()
    return getInjectionStatus()
  })
  handle(IPC.injectionRestartOpencode, async (confirm?: boolean) => {
    if (confirm !== true) throw new AppError('VALIDATION_ERROR', '重启 OpenCode 服务需要 confirm=true', 400)
    return restartOpencodeForInjection()
  })
  handle(IPC.injectionRemovePlugin, async (confirm?: boolean) => {
    if (confirm !== true) {
      throw new AppError('CONFIRM_REQUIRED', '停用并移除注入插件需要 confirm=true', 400)
    }
    return removePluginAndDisable()
  })
  handle(IPC.injectionSetDefaults, (ids: string[], expectedDefaultSkillIds?: string[]) =>
    setDefaultSkillIds(ids, expectedDefaultSkillIds ? { expectedDefaultSkillIds } : {})
  )
  handle(IPC.injectionSetEnabled, (enabled: boolean) => setInjectionEnabled(enabled))
  handle(IPC.settingsRotateToken, () =>
    enqueueSettingsWrite(async () => {
      const next = await rotateApiToken()
      await restartApiServer()
      return next
    })
  )
  handle(IPC.settingsOpencodeStatus, (force?: boolean) => getOpencodeStatus(Boolean(force)))
  handle(IPC.settingsInstallCli, () => installCli())
  handle(IPC.settingsInstallMcp, () => installMcp())
  handle(IPC.settingsDiagnostics, () => buildDiagnostics())
  handle(IPC.settingsCleanupBackups, async () => {
    const config = await loadAppConfig()
    const removed = await cleanupBackups(config.backups.retentionDays, config.backups.maxVersionsPerFile)
    return { removed }
  })
  handle(IPC.settingsApiInfo, () => getApiServerInfo())

  handle(IPC.usageOverview, (query?: UsageQuery) => getUsageOverview(query ?? {}))
  handle(IPC.usageSkill, (skillId: string, query?: UsageQuery) => getSkillUsage(skillId, query ?? {}))
  handle(IPC.usageRefresh, () => refreshUsageWorker())
  handle(IPC.usageScan, (options?: { force?: boolean; rebuild?: boolean; dbPath?: string }) =>
    startUsageScan(options ?? {})
  )
  handle(IPC.usageStatus, async () => {
    const persisted = await getUsageStatus()
    const current = getUsageScanState()
    return {
      ...persisted,
      running: current.running,
      progress: current.progress,
      error: persisted.error ?? current.lastError
    }
  })
  handle(IPC.usageCancel, () => cancelUsageScan())
  handle(IPC.usageOpenDataDir, async () => {
    const info = await getUsageDbInfo()
    if (!info.path) throw new Error(`未找到 OpenCode 会话数据库（${info.dataDir}）`)
    const result = await shell.openPath(path.dirname(info.path))
    if (result) throw new Error(result)
  })

  handle(IPC.dataInfo, () => getDatabaseInfo())
  handle(IPC.dataBackup, () => backupDatabase())
  handle(IPC.dataCheck, () => checkDatabase())
  handle(IPC.dataVacuum, () => vacuumDatabase())
  handle(IPC.dataClearUsage, async () => {
    cancelUsageScan()
    return clearUsageHistory()
  })
  handle(IPC.dataChooseBackupFile, async () => {
    const result = await dialog.showOpenDialog({
      title: '选择技能备份',
      filters: [{ name: '羽书技能备份', extensions: ['zip'] }],
      properties: ['openFile']
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  handle(IPC.dataChooseExportPath, async (defaultName?: string) => {
    const result = await dialog.showSaveDialog({
      title: '导出技能备份',
      defaultPath: defaultName,
      filters: [{ name: '羽书技能备份', extensions: ['zip'] }]
    })
    return result.canceled ? null : result.filePath ?? null
  })

  handle(IPC.skillBackups, () => listSkillBackups())
  handle(IPC.skillBackupCreate, (input) => createSkillBackup(input))
  handle(IPC.skillBackupGet, (id: string) => getSkillBackup(id))
  handle(IPC.skillBackupImport, (input) => importSkillBackup(input))
  handle(IPC.skillBackupExport, (id: string, targetPath: string, options?: { overwrite?: boolean }) =>
    exportSkillBackup(id, targetPath, options ?? {})
  )
  handle(IPC.skillBackupDelete, (id: string) => deleteSkillBackup(id))
  handle(IPC.skillBackupRestore, async (input) => {
    const result = await restoreSkillBackup(input)
    if (!result.dryRun) requestWatcherRefresh()
    return result
  })

  handleWithSender(IPC.resourcesWatch, (sender) => watchResources(sender))
  handleWithSender(IPC.resourcesUnwatch, (sender) => unwatchResources(sender))
  handleWithSender(IPC.resourcesSetPaused, (sender, paused: boolean) =>
    setResourcesPaused(sender, Boolean(paused))
  )
  handleWithSender(IPC.resourcesRefresh, (sender) => refreshResources(sender))
  handleWithSender(IPC.resourcesMeasureDisk, (sender, projectId: string) =>
    measureProjectDisk(sender, String(projectId ?? ''))
  )
  handle(IPC.resourcesCancelDisk, (projectId?: string) => cancelProjectDisk(projectId))
}

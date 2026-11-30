import { app, clipboard, dialog, ipcMain, shell } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  AppConfig,
  CreateProjectInput,
  CreateSkillInput,
  DiagnosticsInfo,
  ImportProjectInput,
  SetActiveSkillsInput,
  UpdateSkillMetaInput,
  UsageQuery
} from '../shared/types.js'
import { IPC, type ChosenImage, type IpcResult, type ProjectSettingsPatch, type SettingsUpdateOptions } from '../shared/ipc.js'
import { loadAppConfig, rotateApiToken, updateAppConfig } from '../core/config.js'
import { cleanupBackups } from '../core/fs-utils.js'
import { getOpencodeStatus } from '../core/opencode.js'
import { APP_DATA_DIR, CONFIG_PATH, PROJECTS_PATH, getGlobalSkillSources } from '../core/paths.js'
import { MAX_BACKGROUND_SOURCE_BYTES, pruneBackgrounds, saveBackgroundImage } from './appearance-service.js'
import { getSkillDetail } from '../core/scanner.js'
import {
  createSkillTextFile,
  deleteSkillTextFile,
  readSkillTextFile,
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
  exportSkillBackup,
  getBootstrap,
  getDatabaseInfo,
  getProjectIntroData,
  getProjectOverview,
  getSkillBackup,
  getSkillUsage,
  getUsageDbInfo,
  getUsageOverview,
  getUsageStatus,
  importProjectAndPreset,
  importSkillBackup,
  listProjects,
  listSkillBackups,
  refreshUsage,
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
import { cancelUsageScan, getUsageScanState, startUsageScan } from './usage-service.js'
import { detectProjectIntro, validateIntro } from '../core/intro.js'
import { toApiError } from '../core/errors.js'
import { installCli, installMcp } from './cli-install.js'
import { getRecentErrors, logError } from './logger.js'
import { getApiServerInfo, restartApiServer } from './api-server.js'
import { openInOpencode } from './opencode-launch.js'
import { requestWatcherRefresh } from './watcher.js'

type Handler = (...args: any[]) => Promise<any> | any

function handle(channel: string, fn: Handler): void {
  ipcMain.handle(channel, async (_event, ...args): Promise<IpcResult<unknown>> => {
    try {
      return { ok: true, data: await fn(...args) }
    } catch (error) {
      logError(`IPC ${channel} 失败`, error)
      return { ok: false, error: toApiError(error) }
    }
  })
}

async function buildDiagnostics(): Promise<DiagnosticsInfo> {
  const [config, opencode] = await Promise.all([loadAppConfig(), getOpencodeStatus(true)])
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
    lastErrors: getRecentErrors()
  }
}

export function registerIpc(): void {
  handle(IPC.appBootstrap, () => getBootstrap())
  handle(IPC.appDiagnostics, () => buildDiagnostics())
  handle(IPC.appChooseDirectory, async () => {
    const result = await dialog.showOpenDialog({
      title: '选择文件夹',
      properties: ['openDirectory', 'createDirectory']
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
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
      return { skills: result.skills, sources: result.sources, opencodeError: result.opencodeError }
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

  handle(IPC.projectsList, () => listProjects())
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
    requestWatcherRefresh()
    return result
  })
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
    return { skills: result.skills, sources: result.sources, opencodeError: result.opencodeError }
  })
  handle(IPC.projectsSkillsSet, (idOrPath: string, input: SetActiveSkillsInput) => setProjectActiveSkills(idOrPath, input))
  handle(IPC.projectsSync, (idOrPath: string) => syncProject(idOrPath))
  handle(IPC.projectsPreview, (idOrPath: string) => previewProject(idOrPath))
  handle(IPC.projectsVerify, (idOrPath: string, options?: { deep?: boolean; model?: string }) =>
    verifyProject(idOrPath, options)
  )
  handle(IPC.projectsOpenFolder, async (target: string) => {
    const result = await shell.openPath(path.resolve(target))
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

  handle(IPC.settingsUpdate, async (patch: Partial<AppConfig>, options?: SettingsUpdateOptions) => {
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

    const next = await updateAppConfig({
      api: nextPatch.api,
      activation: nextPatch.activation,
      backups: nextPatch.backups,
      ui: nextPatch.ui,
      opencode: nextPatch.opencode,
      scanner: nextPatch.scanner,
      usage: nextPatch.usage
    })
    await pruneBackgrounds(next.ui.appearance.background.image)
    if (patch.api) await restartApiServer()
    return next
  })
  handle(IPC.settingsRotateToken, async () => {
    const next = await rotateApiToken()
    await restartApiServer()
    return next
  })
  handle(IPC.settingsOpencodeStatus, (force?: boolean) => getOpencodeStatus(Boolean(force)))
  handle(IPC.settingsInstallCli, () => installCli())
  handle(IPC.settingsInstallMcp, () => installMcp())
  handle(IPC.settingsDiagnostics, () => buildDiagnostics())
  handle(IPC.settingsCleanupBackups, async () => {
    const config = await loadAppConfig()
    const removed = await cleanupBackups(config.backups.retentionDays)
    return { removed }
  })
  handle(IPC.settingsApiInfo, () => getApiServerInfo())

  handle(IPC.usageOverview, (query?: UsageQuery) => getUsageOverview(query ?? {}))
  handle(IPC.usageSkill, (skillId: string, query?: UsageQuery) => getSkillUsage(skillId, query ?? {}))
  handle(IPC.usageRefresh, () => refreshUsage())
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
  handle(IPC.dataClearUsage, () => clearUsageHistory())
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
  handle(IPC.skillBackupExport, (id: string, targetPath: string) => exportSkillBackup(id, targetPath))
  handle(IPC.skillBackupDelete, (id: string) => deleteSkillBackup(id))
  handle(IPC.skillBackupRestore, async (input) => {
    const result = await restoreSkillBackup(input)
    if (!result.dryRun) requestWatcherRefresh()
    return result
  })
}

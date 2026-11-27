import { app, clipboard, dialog, ipcMain, shell } from 'electron'
import { spawn } from 'node:child_process'
import path from 'node:path'
import type {
  AppConfig,
  CreateProjectInput,
  CreateSkillInput,
  DiagnosticsInfo,
  ImportProjectInput,
  SetActiveSkillsInput,
  UpdateSkillMetaInput
} from '../shared/types.js'
import { IPC, type IpcResult, type ProjectSettingsPatch } from '../shared/ipc.js'
import { loadAppConfig, rotateApiToken, updateAppConfig } from '../core/config.js'
import { cleanupBackups } from '../core/fs-utils.js'
import { getOpencodeStatus } from '../core/opencode.js'
import { APP_DATA_DIR, CONFIG_PATH, PROJECTS_PATH, getGlobalSkillSources } from '../core/paths.js'
import { getSkillDetail } from '../core/scanner.js'
import {
  createSkill,
  createSkillTextFile,
  deleteSkillTextFile,
  readSkillTextFile,
  trashSkill,
  updateSkillBody,
  updateSkillMeta,
  updateSkillRaw,
  writeSkillTextFile
} from '../core/skills.js'
import { getProject, removeProject } from '../core/projects.js'
import {
  applyProjectTypePreset,
  createProjectAndPreset,
  getBootstrap,
  getProjectIntroData,
  getProjectOverview,
  importProjectAndPreset,
  listProjects,
  scanAllSkills,
  scanProjectSkills,
  setProjectActiveSkills,
  setProjectIntro,
  setProjectSettings,
  syncProject,
  previewProject,
  verifyProject,
  touchProjectById
} from '../core/services.js'
import { detectProjectIntro, validateIntro } from '../core/intro.js'
import { toApiError } from '../core/errors.js'
import { installCli, installMcp } from './cli-install.js'
import { getRecentErrors, logError } from './logger.js'
import { getApiServerInfo, restartApiServer } from './api-server.js'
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

async function openInOpencode(projectPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('wt.exe', ['-d', projectPath, 'opencode'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    })
    child.once('error', () => {
      const fallback = spawn('cmd.exe', ['/c', 'start', '', 'opencode'], {
        cwd: projectPath,
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      })
      fallback.once('error', reject)
      fallback.once('spawn', () => {
        fallback.unref()
        resolve()
      })
    })
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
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
  handle(IPC.skillsCreate, (input: CreateSkillInput) => createSkill(input))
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
  handle(IPC.settingsUpdate, async (patch: Partial<AppConfig>) => {
    const next = await updateAppConfig({
      api: patch.api,
      activation: patch.activation,
      backups: patch.backups,
      ui: patch.ui,
      opencode: patch.opencode,
      scanner: patch.scanner
    })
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
}

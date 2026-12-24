import { app, BrowserWindow, dialog, nativeTheme, session, shell } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { IPC } from '../shared/ipc.js'
import { DEFAULT_APPEARANCE, resolveWindowBackground, type AppearanceConfig } from '../shared/appearance.js'
import { getLastConfigWriteAt, loadAppConfig } from '../core/config.js'
import { registerIpc } from './ipc.js'
import { pruneBackgrounds } from './appearance-service.js'
import { registerMediaProtocol, registerMediaScheme } from './media-protocol.js'
import { startApiServer, stopApiServer } from './api-server.js'
import {
  refreshWatcher,
  resumeWatcher,
  setWatcherWindowHidden,
  startRegistryWatch,
  startWatcher,
  stopWatcher,
  suspendWatcher
} from './watcher.js'
import { recoverPendingProjectOperations, setProjectOperationHooks } from '../core/project-lifecycle.js'
import { scheduleStartupUsageScan, shutdownUsageWorker } from './usage-service.js'
import {
  initResourceService,
  invalidateResourceProjects,
  shutdownResourceService
} from './resource-service.js'
import { closeAppDb } from '../core/db.js'
import { ensureLegacyDataMigrated } from '../core/legacy-migration.js'
import { getOpencodeStatus } from '../core/opencode.js'
import { cleanupOldEvaluationSnapshots } from '../core/skill-review.js'
import { ensureInjectionSetup } from '../core/injection-migration.js'
import {
  getLastInjectionPluginWriteAt,
  getLastInjectionStateWriteAt,
  syncInjectionState
} from '../core/skill-injection.js'
import { APP_DATA_DIR } from '../core/paths.js'
import { logError, logInfo } from './logger.js'

let mainWindow: BrowserWindow | undefined
let currentAppearance: AppearanceConfig = DEFAULT_APPEARANCE

app.setName('羽书')
app.setPath('userData', APP_DATA_DIR)
process.env.WRIT_VERSION = app.getVersion()

registerMediaScheme()

function preloadPath(): string {
  const mjs = fileURLToPath(new URL('../preload/index.mjs', import.meta.url))
  if (existsSync(mjs)) return mjs
  return fileURLToPath(new URL('../preload/index.js', import.meta.url))
}

function iconPath(): string | undefined {
  const packaged = path.join(process.resourcesPath, 'icon.png')
  if (existsSync(packaged)) return packaged
  const dev = path.join(process.cwd(), 'build', 'icon.png')
  return existsSync(dev) ? dev : undefined
}

function broadcast(channel: string): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel)
  }
}

/** 开发模式仅允许与 devUrl 同源导航；生产模式禁止任何页面导航。 */
function isAllowedNavigation(url: string, devUrl: string | undefined): boolean {
  if (!devUrl) return false
  try {
    return new URL(url).origin === new URL(devUrl).origin
  } catch {
    return false
  }
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    backgroundColor: resolveWindowBackground(currentAppearance),
    autoHideMenuBar: true,
    title: '羽书',
    icon: iconPath(),
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      additionalArguments: [
        `--writ-appearance=${encodeURIComponent(JSON.stringify(currentAppearance))}`
      ]
    }
  })

  window.once('ready-to-show', () => window.show())
  window.on('app-command', (_event, command) => {
    if (command === 'browser-backward') window.webContents.send(IPC.eventNavigateBack)
    if (command === 'browser-forward') window.webContents.send(IPC.eventNavigateForward)
  })
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = undefined
  })

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  window.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL
    if (isAllowedNavigation(url, devUrl)) return
    event.preventDefault()
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
  })

  window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    logError('页面加载失败', { errorCode, errorDescription, validatedURL })
  })

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    void window.loadURL(devUrl)
  } else {
    void window.loadFile(fileURLToPath(new URL('../renderer/index.html', import.meta.url)))
  }
  return window
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })

  app.whenReady().then(async () => {
    nativeTheme.themeSource = 'dark'
    app.setAppUserModelId('com.wingedwrit.app')
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))

    try {
      await ensureLegacyDataMigrated()
    } catch (error) {
      logError('旧数据迁移失败', error)
      dialog.showErrorBox(
        '羽书数据迁移失败',
        `未能把旧版数据迁移到：\n${APP_DATA_DIR}\n\n旧数据目录未修改，请关闭其它羽书或旧版进程后重试。\n\n${error instanceof Error ? error.message : String(error)}`
      )
      app.quit()
      return
    }

    registerIpc()
    initResourceService()
    void cleanupOldEvaluationSnapshots().catch(() => undefined)
    let appearanceLoaded = false
    try {
      const config = await loadAppConfig()
      currentAppearance = config.ui.appearance
      appearanceLoaded = true
    } catch (error) {
      logError('读取外观配置失败', error)
    }
    registerMediaProtocol()
    if (appearanceLoaded) {
      // 启动时清理未被当前配置引用的孤儿背景文件（保护当前 image；WRIT_HOME 隔离由路径常量保证）。
      void pruneBackgrounds(currentAppearance.background.image).catch((error) => {
        logError('清理旧背景文件失败', error)
      })
    }

    // 先完成项目操作恢复与 0.6→0.7 注入迁移，再创建窗口，避免 renderer bootstrap
    // 与迁移并行拿到迁移前状态或漏掉首启待重启提示。
    try {
      const recovered = await recoverPendingProjectOperations()
      for (const item of recovered) {
        if (item.ok) logInfo('项目操作恢复', `${item.opId}: ${item.message ?? '完成'}`)
        else logError(`项目操作恢复失败 ${item.opId}`, item.error ?? '未知错误')
      }
    } catch (error) {
      logError('恢复未完成项目操作失败', error)
    }

    try {
      const migration = await ensureInjectionSetup()
      if (migration.migratedProjects || migration.cleanedPolicies) {
        logInfo(
          '注入式技能管理迁移',
          `迁移项目 ${migration.migratedProjects} 个，清理旧策略 ${migration.cleanedPolicies} 个`
        )
      }
      for (const item of migration.errors) {
        logError(`注入迁移/插件安装失败：${item.projectName || item.projectId}`, item.error)
      }
    } catch (error) {
      logError('注入式技能管理初始化失败', error)
    }

    mainWindow = createWindow()

    try {
      const api = await startApiServer()
      logInfo('本地 API 状态', api ?? '未启用')
    } catch (error) {
      logError('本地 API 启动失败', error)
    }

    const handleProjectFilesChange = (): void => {
      void syncInjectionState().catch((error) => {
        logError('同步注入状态失败', error)
      })
      broadcast(IPC.eventSkillsChanged)
      broadcast(IPC.eventProjectsChanged)
    }
    const suppressSelfWriteEvent = (event: { source: 'registry' | 'plugin'; file?: string }): boolean => {
      const now = Date.now()
      if (event.source === 'plugin') return now - getLastInjectionPluginWriteAt() < 800
      if (event.file === 'opencode-injection.json') return now - getLastInjectionStateWriteAt() < 800
      if (event.file === 'config.json') return now - getLastConfigWriteAt() < 800
      return false
    }
    try {
      await startWatcher(handleProjectFilesChange)
      startRegistryWatch((event) => {
        if (suppressSelfWriteEvent(event)) return
        handleProjectFilesChange()
        invalidateResourceProjects()
        if (event.source === 'registry') {
          void refreshWatcher().catch((error) => {
            logError('刷新文件监听失败', error)
          })
        }
      })
    } catch (error) {
      logError('文件监听启动失败', error)
    }
    if (mainWindow) {
      const onHidden = (): void => setWatcherWindowHidden(true)
      const onVisible = (): void => {
        setWatcherWindowHidden(false)
        handleProjectFilesChange()
      }
      mainWindow.on('hide', onHidden)
      mainWindow.on('minimize', onHidden)
      mainWindow.on('show', onVisible)
      mainWindow.on('restore', onVisible)
    }
    setProjectOperationHooks({
      beforeFilesystemChange: suspendWatcher,
      afterFilesystemChange: async () => {
        await resumeWatcher()
        handleProjectFilesChange()
      }
    })

    scheduleStartupUsageScan()

    // 启动后按当前分类/使用情况重算自动规则；不阻塞首屏，不自动重启 OpenCode。
    setTimeout(() => {
      void (async () => {
        try {
          const { reconcileAutoInjectionRules } = await import('../core/auto-injection.js')
          const results = await reconcileAutoInjectionRules('startup')
          if (results.some((item) => item.added.length || item.removed.length)) {
            handleProjectFilesChange()
          }
        } catch (error) {
          logError('自动注入规则启动重算失败', error)
        }
      })()
    }, 1200)

    setTimeout(() => {
      void (async () => {
        try {
          await getOpencodeStatus(true)
          broadcast(IPC.eventOpencodeChanged)
          broadcast(IPC.eventSkillsChanged)
        } catch (error) {
          logError('后台刷新 OpenCode 状态失败', error)
        }
      })()
    }, 1200).unref?.()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow()
    })
  })

  app.on('window-all-closed', () => {
    app.quit()
  })

  app.on('before-quit', () => {
    shutdownUsageWorker()
    shutdownResourceService()
    void stopWatcher()
    void stopApiServer()
    closeAppDb()
  })
}

process.on('uncaughtException', (error) => logError('uncaughtException', error))
process.on('unhandledRejection', (error) => logError('unhandledRejection', error))

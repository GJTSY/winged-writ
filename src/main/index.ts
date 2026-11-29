import { app, BrowserWindow, dialog, nativeTheme, session, shell } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { IPC } from '../shared/ipc.js'
import { DEFAULT_APPEARANCE, resolveWindowBackground, type AppearanceConfig } from '../shared/appearance.js'
import { loadAppConfig } from '../core/config.js'
import { registerIpc } from './ipc.js'
import { registerMediaProtocol, registerMediaScheme } from './media-protocol.js'
import { startApiServer, stopApiServer } from './api-server.js'
import { startWatcher, stopWatcher } from './watcher.js'
import { scheduleStartupUsageScan } from './usage-service.js'
import { closeAppDb } from '../core/db.js'
import { ensureLegacyDataMigrated } from '../core/legacy-migration.js'
import { getOpencodeStatus } from '../core/opencode.js'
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
    if (devUrl && url.startsWith(devUrl)) return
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
    try {
      const config = await loadAppConfig()
      currentAppearance = config.ui.appearance
    } catch (error) {
      logError('读取外观配置失败', error)
    }
    registerMediaProtocol()
    mainWindow = createWindow()

    try {
      const api = await startApiServer()
      logInfo('本地 API 状态', api ?? '未启用')
    } catch (error) {
      logError('本地 API 启动失败', error)
    }

    try {
      await startWatcher(() => {
        broadcast(IPC.eventSkillsChanged)
        broadcast(IPC.eventProjectsChanged)
      })
    } catch (error) {
      logError('文件监听启动失败', error)
    }

    scheduleStartupUsageScan()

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
    void stopWatcher()
    void stopApiServer()
    closeAppDb()
  })
}

process.on('uncaughtException', (error) => logError('uncaughtException', error))
process.on('unhandledRejection', (error) => logError('unhandledRejection', error))

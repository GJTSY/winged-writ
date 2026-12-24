import fs from 'node:fs'
import path from 'node:path'
import { watch, type FSWatcher } from 'chokidar'
import {
  APP_DATA_DIR,
  PROJECTS_PATH,
  getGlobalSkillSources,
  getOpencodeConfigDir,
  resolveUserPath
} from '../core/paths.js'
import {
  INJECTION_PLUGIN_FILENAME,
  INJECTION_RUNTIME_FILENAME,
  INJECTION_STATE_FILENAME
} from '../core/skill-injection-plugin-source.js'
import { listProjects } from '../core/projects.js'
import { loadAppConfig } from '../core/config.js'
import { logError } from './logger.js'

const REGISTRY_WATCH_FILES = new Set(
  ['projects.json', 'config.json', INJECTION_STATE_FILENAME, INJECTION_RUNTIME_FILENAME].map((name) =>
    name.toLowerCase()
  )
)

const PROJECT_WATCH_RELATIVE = ['.writ', '.skilldeck', '.opencode', '.claude', '.agents'] as const
const IGNORED_WATCH_SEGMENTS = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  'dist',
  'out',
  '.venv',
  'venv'
])

let watcher: FSWatcher | undefined
let debounceTimer: NodeJS.Timeout | undefined
let currentOnChange: (() => void) | undefined
let registryCallback: ((event: RegistryWatchEvent) => void) | undefined
let registryWatcher: fs.FSWatcher | undefined
let pluginWatcher: fs.FSWatcher | undefined
let registryDebounce: NodeJS.Timeout | undefined
let pendingRegistryEvent: RegistryWatchEvent | undefined
let suspended = false
let windowPaused = false
let watchedTargetCount = 0
let lastWatcherError: string | undefined
let activeRefresh: Promise<void> | undefined
let refreshAgain = false
let operationTail: Promise<void> = Promise.resolve()

export interface RegistryWatchEvent {
  source: 'registry' | 'plugin'
  file?: string
}

export interface WatcherStatus {
  active: boolean
  suspended: boolean
  targetCount: number
  lastError?: string
}

export function getWatcherStatus(): WatcherStatus {
  return {
    active: Boolean(watcher && !suspended && !windowPaused),
    suspended: suspended || windowPaused,
    targetCount: watchedTargetCount,
    ...(lastWatcherError ? { lastError: lastWatcherError } : {})
  }
}

function debounce(callback: () => void): void {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined
    callback()
  }, 350)
}

function clearDebounce(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = undefined
  }
}

/** 串行化 start/refresh/suspend/resume/stop，避免并发关闭/重建导致句柄泄漏或重复 watcher。 */
function enqueueOperation(task: () => Promise<void>): Promise<void> {
  const run = operationTail.then(task, task)
  operationTail = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function pathKey(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function relativeInside(parentKey: string, childKey: string): string | null {
  const relative = path.relative(parentKey, childKey)
  if (relative === '') return ''
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null
  }
  return relative
}

/**
 * 只按相对受监源根的路径段应用忽略规则：
 * 项目或 XDG 路径本身包含 out/dist/venv 等段时，不能把整棵受监树忽略。
 * 受监根及其祖先路径始终放行；受监根之外的路径忽略。
 */
export function isIgnoredWatchPath(candidate: string, roots: string[]): boolean {
  const candidateKey = pathKey(candidate)
  const rootKeys = roots.map(pathKey)
  for (const rootKey of rootKeys) {
    // 候选路径等于某个受监根，或是受监根的祖先：必须放行，否则无法到达目标路径。
    if (relativeInside(candidateKey, rootKey) !== null) return false
  }
  for (const rootKey of rootKeys) {
    const relative = relativeInside(rootKey, candidateKey)
    if (relative === null) continue
    if (relative === '') return false
    const segments = relative.split(/[\\/]+/).filter(Boolean)
    if (!segments.some((segment) => IGNORED_WATCH_SEGMENTS.has(segment.toLowerCase()))) {
      return false
    }
  }
  return true
}

/**
 * 收集需要关注的所有技能/项目元数据源，包括当前尚不存在的全局源、extraSources 和项目候选目录。
 * chokidar 6 对缺失根会从最近存在的祖先目录按目标路径过滤等待（不会递归监听整个 home）；
 * 配合 isIgnoredWatchPath 只保留受监源根子树。
 */
export async function collectWatchTargets(): Promise<string[]> {
  const targets: string[] = []
  const seen = new Set<string>()
  const add = (value: string): void => {
    const trimmed = value.trim()
    if (!trimmed) return
    const resolved = path.resolve(resolveUserPath(trimmed))
    const key = pathKey(resolved)
    if (seen.has(key)) return
    seen.add(key)
    targets.push(resolved)
  }

  for (const source of getGlobalSkillSources()) add(source.path)

  const config = await loadAppConfig()
  for (const extra of config.scanner.extraSources) add(extra)

  const projects = await listProjects().catch(() => [])
  for (const project of projects) {
    if (!project.exists) continue
    for (const relative of PROJECT_WATCH_RELATIVE) {
      add(path.join(project.path, relative))
    }
  }
  return targets
}

async function closeWatcherHandle(): Promise<void> {
  const current = watcher
  watcher = undefined
  if (current) await current.close().catch(() => undefined)
}

async function buildWatcher(onChange: () => void): Promise<void> {
  const targets = await collectWatchTargets()
  if (suspended || currentOnChange !== onChange) return
  const next = watch(targets, {
    ignoreInitial: true,
    persistent: true,
    depth: 8,
    ignored: (target: string) => isIgnoredWatchPath(target, targets),
    awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 50 }
  })
  next.on('all', () => {
    if (suspended || windowPaused || watcher !== next) return
    debounce(onChange)
  })
  next.on('error', (error) => {
    if (watcher !== next) return
    lastWatcherError = '文件监听异常'
    logError('文件监听失败', error)
  })
  watcher = next
  watchedTargetCount = targets.length
  lastWatcherError = undefined
}

export async function startWatcher(onChange: () => void): Promise<void> {
  currentOnChange = onChange
  suspended = false
  refreshAgain = false
  await enqueueOperation(async () => {
    if (currentOnChange !== onChange) return
    clearDebounce()
    await closeWatcherHandle()
    if (currentOnChange !== onChange || suspended) return
    await buildWatcher(onChange)
  })
}

export async function refreshWatcher(): Promise<void> {
  if (!currentOnChange || suspended || windowPaused) return
  if (activeRefresh) {
    refreshAgain = true
    return activeRefresh
  }
  const run = enqueueOperation(async () => {
    do {
      refreshAgain = false
      const onChange = currentOnChange
      if (!onChange || suspended) break
      clearDebounce()
      await closeWatcherHandle()
      if (!currentOnChange || suspended || currentOnChange !== onChange) break
      await buildWatcher(onChange)
    } while (refreshAgain && !suspended && currentOnChange)
  })
  activeRefresh = run.finally(() => {
    activeRefresh = undefined
  })
  return activeRefresh
}

function scheduleRegistryChange(
  onChange: (event: RegistryWatchEvent) => void,
  event: RegistryWatchEvent
): void {
  if (windowPaused) return
  pendingRegistryEvent = { source: event.source, ...(event.file ? { file: event.file } : {}) }
  if (registryDebounce) clearTimeout(registryDebounce)
  registryDebounce = setTimeout(() => {
    registryDebounce = undefined
    const next = pendingRegistryEvent
    pendingRegistryEvent = undefined
    if (next && !windowPaused) onChange(next)
  }, 300)
}

/**
 * 监听应用数据目录中的配置/注入状态/运行时标记写入（GUI/CLI/MCP/API 都会写这些文件），
 * 让其它进程修改项目路径、默认技能、开关、修复或重启状态后，运行中的 GUI 也能刷新。
 */
function buildRegistryWatch(): void {
  if (!registryCallback || registryWatcher) return
  const onChange = registryCallback
  try {
    registryWatcher = fs.watch(APP_DATA_DIR, (_event, filename) => {
      const name = filename ? String(filename).toLowerCase() : ''
      if (name && !REGISTRY_WATCH_FILES.has(name)) return
      scheduleRegistryChange(onChange, { source: 'registry', ...(name ? { file: name } : {}) })
    })
    registryWatcher.on('error', (error) => logError('项目注册表监听失败', error))
  } catch (error) {
    logError('启动项目注册表监听失败', error)
  }
}

/** 监听 OpenCode 全局注入插件文件的变化（安装/修复/外部编辑/移除）。 */
function buildPluginWatch(): void {
  if (!registryCallback || pluginWatcher) return
  const onChange = registryCallback
  const target = path.join(getOpencodeConfigDir(), 'plugins', INJECTION_PLUGIN_FILENAME)
  const pluginDir = path.dirname(target)
  const targetName = INJECTION_PLUGIN_FILENAME.toLowerCase()
  try {
    const next = fs.watch(pluginDir, (_event, filename) => {
      const name = filename ? String(filename).toLowerCase() : ''
      if (name && name !== targetName) return
      scheduleRegistryChange(onChange, { source: 'plugin', ...(name ? { file: name } : {}) })
    })
    next.on('error', (error) => logError('注入插件监听失败', error))
    pluginWatcher = next
  } catch {
    // 插件目录可能尚未创建；监视其父目录，后续创建/安装时仍可触发刷新。
    const parent = path.dirname(pluginDir)
    try {
      const next = fs.watch(parent, (_event, filename) => {
        const name = filename ? String(filename).toLowerCase() : ''
        if (name && name !== path.basename(pluginDir).toLowerCase()) return
        if (name === path.basename(pluginDir).toLowerCase()) {
          closePluginWatch()
          buildPluginWatch()
        }
        scheduleRegistryChange(onChange, { source: 'plugin', ...(name ? { file: name } : {}) })
      })
      next.on('error', (error) => logError('注入插件目录监听失败', error))
      pluginWatcher = next
    } catch (error) {
      logError('启动注入插件监听失败', error)
    }
  }
}

function closePluginWatch(): void {
  if (pluginWatcher) {
    try {
      pluginWatcher.close()
    } catch {
      // Ignore close failures.
    }
    pluginWatcher = undefined
  }
}

export function startRegistryWatch(onChange: (event: RegistryWatchEvent) => void): void {
  registryCallback = onChange
  stopRegistryWatch()
  if (!suspended && !windowPaused) {
    buildRegistryWatch()
    buildPluginWatch()
  }
}

/** 窗口隐藏/最小化时暂停文件事件触发，恢复时整体刷新监听并补一次刷新由调用方触发。 */
export function setWatcherWindowHidden(hidden: boolean): void {
  if (windowPaused === hidden) return
  windowPaused = hidden
  if (hidden) {
    clearDebounce()
    if (registryDebounce) {
      clearTimeout(registryDebounce)
      registryDebounce = undefined
    }
    pendingRegistryEvent = undefined
    return
  }
  if (!suspended && currentOnChange) {
    void refreshWatcher().catch((error) => {
      lastWatcherError = '文件监听刷新失败'
      logError('刷新文件监听失败', error)
    })
  }
}

export function stopRegistryWatch(): void {
  if (registryDebounce) {
    clearTimeout(registryDebounce)
    registryDebounce = undefined
  }
  pendingRegistryEvent = undefined
  if (registryWatcher) {
    try {
      registryWatcher.close()
    } catch {
      // Ignore close failures.
    }
    registryWatcher = undefined
  }
  closePluginWatch()
}

/**
 * Windows 上 chokidar 对项目内 .writ/.opencode 的句柄会阻塞目录 rename。
 * 迁移/清理前暂停监听，完成后恢复；保留回调以便 resume 重建。
 * 串行队列保证 suspend 等待在途 refresh 结束，且 suspended 期间 refresh 被忽略（resume 会完整重建）。
 */
export async function suspendWatcher(): Promise<void> {
  suspended = true
  refreshAgain = false
  clearDebounce()
  stopRegistryWatch()
  await enqueueOperation(async () => {
    await closeWatcherHandle()
  })
}

export async function resumeWatcher(): Promise<void> {
  if (!suspended) return
  suspended = false
  refreshAgain = false
  await enqueueOperation(async () => {
    clearDebounce()
    stopRegistryWatch()
    if (suspended) return
    const onChange = currentOnChange
    if (onChange) {
      await closeWatcherHandle()
      if (!suspended && currentOnChange === onChange) {
        await buildWatcher(onChange)
      }
    }
    if (registryCallback && !suspended && !windowPaused) {
      buildRegistryWatch()
      buildPluginWatch()
    }
  })
}

export function requestWatcherRefresh(): void {
  if (windowPaused) return
  void refreshWatcher().catch((error) => {
    lastWatcherError = '文件监听刷新失败'
    logError('刷新文件监听失败', error)
  })
}

export async function stopWatcher(): Promise<void> {
  suspended = false
  refreshAgain = false
  currentOnChange = undefined
  clearDebounce()
  stopRegistryWatch()
  await enqueueOperation(async () => {
    await closeWatcherHandle()
    watchedTargetCount = 0
  })
}

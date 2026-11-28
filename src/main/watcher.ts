import path from 'node:path'
import { watch, type FSWatcher } from 'chokidar'
import { getGlobalSkillSources } from '../core/paths.js'
import { listProjects } from '../core/projects.js'
import { loadAppConfig } from '../core/config.js'
import { pathExists } from '../core/fs-utils.js'
import { logError } from './logger.js'

let watcher: FSWatcher | undefined
let debounceTimer: NodeJS.Timeout | undefined
let refreshing: Promise<void> | undefined
let currentOnChange: (() => void) | undefined

function debounce(callback: () => void): void {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined
    callback()
  }, 350)
}

async function collectPaths(): Promise<string[]> {
  const paths = new Set<string>()
  for (const source of getGlobalSkillSources()) {
    if (await pathExists(source.path)) paths.add(source.path)
  }
  const config = await loadAppConfig()
  for (const extra of config.scanner.extraSources) {
    if (await pathExists(extra)) paths.add(extra)
  }
  const projects = await listProjects()
  for (const project of projects) {
    if (!project.exists) continue
    for (const relative of ['.writ', '.skilldeck', '.opencode', '.claude', '.agents']) {
      const target = path.join(project.path, relative)
      if (await pathExists(target)) paths.add(target)
    }
  }
  return [...paths]
}

async function buildWatcher(onChange: () => void): Promise<void> {
  const paths = await collectPaths()
  watcher = watch(paths, {
    ignoreInitial: true,
    persistent: true,
    depth: 8,
    ignored: (target: string) =>
      /(?:^|[\\/])(?:node_modules|\.git|__pycache__|dist|out|\.venv|venv)(?:[\\/]|$)/.test(target),
    awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 50 }
  })
  watcher.on('all', () => debounce(onChange))
  watcher.on('error', (error) => logError('文件监听失败', error))
}

export async function startWatcher(onChange: () => void): Promise<void> {
  currentOnChange = onChange
  if (watcher) await stopWatcher()
  await buildWatcher(onChange)
}

export async function refreshWatcher(): Promise<void> {
  if (!currentOnChange) return
  if (refreshing) return refreshing
  const onChange = currentOnChange
  refreshing = (async () => {
    if (watcher) await watcher.close().catch(() => undefined)
    watcher = undefined
    await buildWatcher(onChange)
  })().finally(() => {
    refreshing = undefined
  })
  return refreshing
}

export function requestWatcherRefresh(): void {
  void refreshWatcher()
}

export async function stopWatcher(): Promise<void> {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = undefined
  }
  if (watcher) {
    await watcher.close().catch(() => undefined)
    watcher = undefined
  }
}

import os from 'node:os'
import path from 'node:path'

export const APP_NAME = '羽书'
export const LEGACY_APP_NAME = 'SkillDeck'
export const APP_DATA_DIR =
  process.env.WRIT_HOME || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), APP_NAME)
export const LEGACY_APP_DATA_DIR = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  LEGACY_APP_NAME
)

export const PROJECT_META_DIR = '.writ'
export const LEGACY_PROJECT_META_DIR = '.skilldeck'

export const CONFIG_PATH = path.join(APP_DATA_DIR, 'config.json')
export const PROJECTS_PATH = path.join(APP_DATA_DIR, 'projects.json')
export const BACKUPS_DIR = path.join(APP_DATA_DIR, 'backups')
export const BACKGROUNDS_DIR = path.join(APP_DATA_DIR, 'backgrounds')
export const TRASH_DIR = path.join(APP_DATA_DIR, 'trash')
export const LOGS_DIR = path.join(APP_DATA_DIR, 'logs')
export const CLI_DIR = path.join(APP_DATA_DIR, 'cli')

export function getOpencodeConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME
  return xdg ? path.join(xdg, 'opencode') : path.join(os.homedir(), '.config', 'opencode')
}

export function getGlobalSkillSources(): Array<{ path: string; scope: 'global' | 'compat' }> {
  return [
    { path: path.join(getOpencodeConfigDir(), 'skills'), scope: 'global' },
    { path: path.join(os.homedir(), '.claude', 'skills'), scope: 'compat' },
    { path: path.join(os.homedir(), '.agents', 'skills'), scope: 'compat' }
  ]
}

export function getProjectSkillSources(projectPath: string): Array<{ path: string; scope: 'project' | 'compat' }> {
  return [
    { path: path.join(projectPath, '.opencode', 'skills'), scope: 'project' },
    { path: path.join(projectPath, '.claude', 'skills'), scope: 'compat' },
    { path: path.join(projectPath, '.agents', 'skills'), scope: 'compat' }
  ]
}

export function toPosix(value: string): string {
  return value.replaceAll('\\', '/')
}

export function fromPosix(value: string): string {
  return value.replaceAll('/', path.sep)
}

export function resolveUserPath(value: string, base = process.cwd()): string {
  let result = value.trim()
  if (result === '~') result = os.homedir()
  else if (result.startsWith('~/') || result.startsWith('~\\')) result = path.join(os.homedir(), result.slice(2))
  return path.isAbsolute(result) ? path.normalize(result) : path.resolve(base, result)
}

export function isSubPath(parent: string, child: string): boolean {
  const parentResolved = path.resolve(parent)
  const childResolved = path.resolve(child)
  const relative = path.relative(parentResolved, childResolved)
  if (relative === '') return true
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false
  return true
}

export function assertWithin(root: string, target: string): string {
  const resolved = path.resolve(target)
  if (!isSubPath(root, resolved)) {
    throw new Error(`Path escapes allowed root: ${target}`)
  }
  return resolved
}

export function safeRelativePath(relative: string): string {
  const normalized = path.normalize(relative)
  if (
    !relative.trim() ||
    normalized === '.' ||
    path.isAbsolute(normalized) ||
    normalized.startsWith('..') ||
    normalized.includes('..' + path.sep)
  ) {
    throw new Error(`Unsafe relative path: ${relative}`)
  }
  return toPosix(normalized)
}

export function fileKeySegment(value: string): string {
  return value
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .slice(0, 120) || 'item'
}

export function appDataRelative(...parts: string[]): string {
  return path.join(APP_DATA_DIR, ...parts)
}

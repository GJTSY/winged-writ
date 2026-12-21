import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { InjectionStatus, Project, RegistryPluginSummary } from '../shared/types.js'
import { APP_DATA_DIR, getOpencodeConfigDir } from './paths.js'
import { loadAppConfig, updateAppConfig } from './config.js'
import { listProjects } from './projects.js'
import {
  atomicWriteText,
  backupFile,
  ensureDir,
  moveToTrash,
  pathExists
} from './fs-utils.js'
import { getAppDb } from './db.js'
import {
  INJECTION_CATALOG_PROBE_DIRNAME,
  INJECTION_PLUGIN_FILENAME,
  INJECTION_PLUGIN_ID,
  INJECTION_PLUGIN_SOURCE,
  INJECTION_PLUGIN_VERSION,
  INJECTION_RUNTIME_FILENAME,
  INJECTION_STATE_FILENAME,
  INJECTION_STATE_SCHEMA_VERSION
} from './skill-injection-plugin-source.js'

export {
  INJECTION_CATALOG_PROBE_DIRNAME,
  INJECTION_PLUGIN_FILENAME,
  INJECTION_PLUGIN_ID,
  INJECTION_PLUGIN_VERSION,
  INJECTION_RUNTIME_FILENAME,
  INJECTION_STATE_FILENAME,
  INJECTION_STATE_SCHEMA_VERSION
}

export const INJECTION_PLUGIN_BACKUP_CATEGORY = 'opencode-plugin'
export const INJECTION_CATALOG_META_KEY = 'injection.catalogUpdatedAt'
export const INJECTION_RUNTIME_META_KEY = 'injection.runtimePlugin'
export const INJECTION_RESTART_META_KEY = 'injection.restartRequired'

export interface InjectionProjectState {
  id: string
  path: string
  canonicalPath: string
  injectionEnabled: boolean
  activeSkillIds: string[]
}

export interface InjectionStateFile {
  schemaVersion: 1
  revision: string
  updatedAt: string
  enabled: boolean
  defaultSkillIds: string[]
  projects: InjectionProjectState[]
}

const InjectionProjectStateSchema = z.object({
  id: z.string(),
  path: z.string().min(1),
  canonicalPath: z.string().min(1),
  injectionEnabled: z.boolean(),
  activeSkillIds: z.array(z.string())
})

export const InjectionStateSchema = z.object({
  schemaVersion: z.literal(1),
  revision: z.string(),
  updatedAt: z.string(),
  enabled: z.boolean(),
  defaultSkillIds: z.array(z.string()),
  projects: z.array(InjectionProjectStateSchema)
})

export function injectionStatePath(): string {
  return path.join(APP_DATA_DIR, INJECTION_STATE_FILENAME)
}

export function injectionPluginPath(): string {
  return path.join(getOpencodeConfigDir(), 'plugins', INJECTION_PLUGIN_FILENAME)
}

export function injectionRuntimePath(): string {
  return path.join(APP_DATA_DIR, INJECTION_RUNTIME_FILENAME)
}

export function injectionCatalogProbePath(): string {
  return path.join(APP_DATA_DIR, INJECTION_CATALOG_PROBE_DIRNAME)
}

export async function ensureInjectionCatalogProbe(): Promise<string> {
  const probe = injectionCatalogProbePath()
  await ensureDir(probe)
  return probe
}

export function parseInjectionStateFile(raw: unknown): InjectionStateFile | null {
  const parsed = InjectionStateSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export async function readInjectionStateFile(): Promise<InjectionStateFile | null> {
  try {
    const text = await fs.readFile(injectionStatePath(), 'utf8')
    return parseInjectionStateFile(JSON.parse(text))
  } catch {
    return null
  }
}

async function canonicalProjectPath(projectPath: string): Promise<string> {
  const resolved = path.resolve(projectPath)
  try {
    return await fs.realpath(resolved)
  } catch {
    return resolved
  }
}

function normalizeSkillIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return []
  return [...new Set(ids.filter((id): id is string => typeof id === 'string').map((id) => id.trim()).filter(Boolean))]
}

export async function buildInjectionState(): Promise<Omit<InjectionStateFile, 'updatedAt'>> {
  const [config, projects] = await Promise.all([loadAppConfig(), listProjects()])
  const stateProjects: InjectionProjectState[] = []
  for (const project of projects) {
    stateProjects.push({
      id: project.id,
      path: path.resolve(project.path),
      canonicalPath: await canonicalProjectPath(project.path),
      injectionEnabled: project.syncEnabled !== false,
      activeSkillIds: normalizeSkillIds(project.activeSkillIds)
    })
  }
  stateProjects.sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id))
  const body = {
    schemaVersion: INJECTION_STATE_SCHEMA_VERSION as 1,
    enabled: config.injection.enabled === true,
    defaultSkillIds: normalizeSkillIds(config.injection.defaultSkillIds),
    projects: stateProjects
  }
  const revision = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 20)
  return { ...body, revision }
}

let stateSyncQueue: Promise<unknown> = Promise.resolve()

export function syncInjectionState(options: { force?: boolean } = {}): Promise<{
  path: string
  revision: string
  changed: boolean
  state: InjectionStateFile
}> {
  const run = async () => {
    const next = await buildInjectionState()
    const target = injectionStatePath()
    let existing: InjectionStateFile | null = null
    try {
      const text = await fs.readFile(target, 'utf8')
      existing = parseInjectionStateFile(JSON.parse(text))
    } catch {
      existing = null
    }
    if (existing && existing.revision === next.revision && !options.force) {
      return { path: target, revision: existing.revision, changed: false, state: existing }
    }
    const file: InjectionStateFile = {
      ...next,
      updatedAt: new Date().toISOString()
    }
    await ensureDir(path.dirname(target))
    await ensureDir(injectionCatalogProbePath())
    await atomicWriteText(target, `${JSON.stringify(file, null, 2)}\n`)
    return { path: target, revision: file.revision, changed: true, state: file }
  }
  const next = stateSyncQueue.then(run, run)
  stateSyncQueue = next.catch(() => undefined)
  return next
}

async function readPluginFile(): Promise<string | null> {
  try {
    return await fs.readFile(injectionPluginPath(), 'utf8')
  } catch {
    return null
  }
}

export async function installInjectionPlugin(): Promise<{
  path: string
  changed: boolean
  version: string
  hash: string
}> {
  const target = injectionPluginPath()
  const existing = await readPluginFile()
  const hash = createHash('sha256').update(INJECTION_PLUGIN_SOURCE).digest('hex')
  if (existing === INJECTION_PLUGIN_SOURCE) {
    return { path: target, changed: false, version: INJECTION_PLUGIN_VERSION, hash }
  }
  try {
    const stat = await fs.lstat(target)
    if (stat.isSymbolicLink()) throw new Error(`注入插件路径不能是符号链接：${target}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (existing !== null) {
    await backupFile(target, 'config', INJECTION_PLUGIN_BACKUP_CATEGORY, INJECTION_PLUGIN_FILENAME)
  }
  await atomicWriteText(target, INJECTION_PLUGIN_SOURCE)
  await writeInjectionMeta(INJECTION_RESTART_META_KEY, new Date().toISOString())
  return { path: target, changed: true, version: INJECTION_PLUGIN_VERSION, hash }
}

export async function clearInjectionRestartRequired(): Promise<void> {
  await writeInjectionMeta(INJECTION_RESTART_META_KEY, null)
}

export async function removeInjectionPlugin(): Promise<{ path: string; removed: boolean; trashPath?: string }> {
  const target = injectionPluginPath()
  if (!(await pathExists(target))) return { path: target, removed: false }
  const trashPath = await moveToTrash(target, INJECTION_PLUGIN_BACKUP_CATEGORY)
  return { path: target, removed: true, trashPath }
}

export async function writeInjectionMeta(key: string, value: string | null): Promise<void> {
  try {
    const db = await getAppDb()
    if (value === null) {
      db.prepare('DELETE FROM meta WHERE key = ?').run(key)
    } else {
      db.prepare(
        `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).run(key, value, Date.now())
    }
  } catch {
    // Status metadata is best effort.
  }
}

export async function readInjectionMetaAsync(key: string): Promise<string | undefined> {
  try {
    const db = await getAppDb()
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value
  } catch {
    return undefined
  }
}

export async function getInjectionStatus(): Promise<InjectionStatus> {
  const [config, pluginText, stateRaw, catalogUpdatedAt, runtimeRaw, restartRaw, runtimeMarkerRaw] = await Promise.all([
    loadAppConfig().catch(() => null),
    readPluginFile(),
    fs
      .readFile(injectionStatePath(), 'utf8')
      .then((text) => {
        try {
          const parsed = JSON.parse(text) as unknown
          return parseInjectionStateFile(parsed)
        } catch {
          return null
        }
      })
      .catch(() => null),
    readInjectionMetaAsync(INJECTION_CATALOG_META_KEY),
    readInjectionMetaAsync(INJECTION_RUNTIME_META_KEY),
    readInjectionMetaAsync(INJECTION_RESTART_META_KEY),
    fs.readFile(injectionRuntimePath(), 'utf8').catch(() => null)
  ])
  let runtimePlugin: InjectionStatus['runtimePlugin']
  if (runtimeRaw) {
    try {
      runtimePlugin = JSON.parse(runtimeRaw) as InjectionStatus['runtimePlugin']
    } catch {
      runtimePlugin = undefined
    }
  }
  let loadedPluginVersion: string | undefined
  let loadedProcessStartedAt: number | undefined
  if (runtimeMarkerRaw) {
    try {
      const marker = JSON.parse(runtimeMarkerRaw) as { pluginVersion?: unknown; processStartedAt?: unknown }
      if (typeof marker.pluginVersion === 'string') loadedPluginVersion = marker.pluginVersion
      if (typeof marker.processStartedAt === 'number' && Number.isFinite(marker.processStartedAt)) {
        loadedProcessStartedAt = marker.processStartedAt
      }
    } catch {
      loadedPluginVersion = undefined
    }
  }
  const pluginInstalled = pluginText !== null
  const pluginCurrent = pluginText === INJECTION_PLUGIN_SOURCE
  const pluginMtimeMs = pluginInstalled
    ? (await fs.stat(injectionPluginPath()).catch(() => null))?.mtimeMs ?? 0
    : 0
  // A plugin loaded by OpenCode's file watcher into an already-running service
  // has processStartedAt earlier than the updated plugin file; it still needs
  // a service restart to get a clean transform registration order.
  const loadedFresh =
    loadedPluginVersion === INJECTION_PLUGIN_VERSION &&
    typeof loadedProcessStartedAt === 'number' &&
    pluginMtimeMs > 0 &&
    loadedProcessStartedAt >= pluginMtimeMs - 2000
  const stateValid = stateRaw !== null
  const errors: string[] = []
  if (!pluginInstalled) errors.push('注入插件尚未安装')
  else if (!pluginCurrent) errors.push('注入插件版本与当前羽书不一致，请修复')
  if (!stateValid) errors.push('注入状态文件缺失或无效，OpenCode 将回退为不过滤')
  const enabled = config?.injection.enabled === true
  return {
    enabled,
    pluginInstalled,
    pluginCurrent,
    pluginPath: injectionPluginPath(),
    pluginVersion: INJECTION_PLUGIN_VERSION,
    statePath: injectionStatePath(),
    stateValid,
    stateUpdatedAt: stateRaw?.updatedAt,
    stateRevision: stateRaw?.revision,
    defaultSkillIds: config?.injection.defaultSkillIds ?? [],
    catalogUpdatedAt,
    runtimePlugin,
    restartRequired:
      enabled && pluginInstalled && pluginCurrent && restartRaw !== undefined && !loadedFresh,
    error: errors.length ? errors.join('；') : undefined
  }
}

export function resolveInjectionProjectForPaths(
  state: Pick<InjectionStateFile, 'projects'>,
  locationPaths: Array<string | undefined | null>
): InjectionProjectState | null {
  const normalize = (value: string): string => {
    try {
      return process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value)
    } catch {
      return ''
    }
  }
  const candidates = [...new Set(locationPaths.filter((p): p is string => Boolean(p)).map(normalize).filter(Boolean))]
  let matched: InjectionProjectState | null = null
  let matchedLength = -1
  for (const project of state.projects) {
    for (const rootRaw of [project.canonicalPath, project.path]) {
      const root = normalize(rootRaw)
      if (!root) continue
      for (const candidate of candidates) {
        const inside =
          candidate === root ||
          candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)
        if (inside && root.length > matchedLength) {
          matched = project
          matchedLength = root.length
        }
      }
    }
  }
  return matched
}

export async function getEffectiveInjectionAllowedIds(project: Project | null): Promise<string[]> {
  const [config, state] = await Promise.all([loadAppConfig(), readInjectionStateFile()])
  if (!config.injection.enabled) return []
  if (project?.syncEnabled && state) {
    const matched = state.projects.find((item) => item.id === project.id)
    if (matched) return matched.activeSkillIds
  }
  return project?.syncEnabled ? project.activeSkillIds : state?.defaultSkillIds ?? config.injection.defaultSkillIds
}

export async function getPluginCacheRows(locationKey: string): Promise<RegistryPluginSummary[]> {
  try {
    const db = await getAppDb()
    const rows = db
      .prepare(
        `SELECT plugin_key, plugin_id, source_type, target, version, local_path, features_json, state, error,
                first_seen_at, last_seen_at
         FROM registry_plugin_cache WHERE location_key = ? ORDER BY plugin_key`
      )
      .all(locationKey) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      key: String(row.plugin_key),
      id: typeof row.plugin_id === 'string' ? row.plugin_id : undefined,
      sourceType: String(row.source_type) as RegistryPluginSummary['sourceType'],
      target: typeof row.target === 'string' ? row.target : undefined,
      version: typeof row.version === 'string' ? row.version : undefined,
      localPath: typeof row.local_path === 'string' ? row.local_path : undefined,
      features: (() => {
        try {
          return Object.entries(JSON.parse(String(row.features_json ?? '{}')) as Record<string, unknown>)
            .filter(([, value]) => value === true)
            .map(([key]) => key)
        } catch {
          return []
        }
      })(),
      state: String(row.state) === 'failed' ? 'failed' : 'active',
      error: typeof row.error === 'string' ? row.error : undefined,
      skillIds: [],
      firstSeenAt: new Date(Number(row.first_seen_at)).toISOString(),
      lastSeenAt: new Date(Number(row.last_seen_at)).toISOString()
    }))
  } catch {
    return []
  }
}

export async function ensureInjectionInstalled(): Promise<void> {
  const config = await loadAppConfig()
  await syncInjectionState()
  if (config.injection.enabled) {
    await installInjectionPlugin()
  }
}

export async function reconcileInjectionSetup(): Promise<{ installed: boolean; stateChanged: boolean }> {
  const config = await loadAppConfig()
  const state = await syncInjectionState()
  let installed = false
  if (config.injection.enabled) {
    const plugin = await installInjectionPlugin()
    installed = plugin.changed
  }
  return { installed, stateChanged: state.changed }
}

export async function setDefaultSkillIds(ids: string[]): Promise<Awaited<ReturnType<typeof loadAppConfig>>> {
  const normalized = [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
  const config = await updateAppConfig({ injection: { defaultSkillIds: normalized } })
  await reconcileInjectionSetup()
  return config
}

export async function setInjectionEnabled(enabled: boolean): Promise<Awaited<ReturnType<typeof loadAppConfig>>> {
  const config = await updateAppConfig({ injection: { enabled } })
  await reconcileInjectionSetup()
  return config
}

export async function removePluginAndDisable(): Promise<InjectionStatus> {
  await updateAppConfig({ injection: { enabled: false } })
  await removeInjectionPlugin()
  await clearInjectionRestartRequired()
  await syncInjectionState()
  return getInjectionStatus()
}

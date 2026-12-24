import { createHash } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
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
import { AppError } from './errors.js'
import { isCanonicalDirectory } from './path-identity.js'
import { getOpencodeServiceProcessInfo, type OpencodeServiceProcessInfo } from './opencode.js'
import {
  isInjectionStateLockHeldByCurrentProcess,
  withInjectionStateLock
} from './project-lock.js'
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
export const INJECTION_MIGRATION_ERRORS_META_KEY = 'injection.migrationErrors'
export const INJECTION_CATALOG_SOURCES_META_KEY = 'injection.catalogSources'
export const INJECTION_CATALOG_MCP_META_KEY = 'injection.catalogMcpServers'
export const INJECTION_STATE_SYNC_ERROR_META_KEY = 'injection.stateSyncError'

let lastInjectionStateWriteAt = 0
let lastInjectionPluginWriteAt = 0

export function getLastInjectionStateWriteAt(): number {
  return lastInjectionStateWriteAt
}

export function getLastInjectionPluginWriteAt(): number {
  return lastInjectionPluginWriteAt
}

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
  const existing = await fs.lstat(probe).catch(() => null)
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory() || !(await isCanonicalDirectory(probe))) {
      throw new AppError(
        'INJECTION_PROBE_UNSAFE',
        '注入目录探测路径不是真实目录或经过符号链接/junction，无法安全读取完整技能目录',
        409
      )
    }
    return probe
  }
  await ensureDir(probe)
  const stat = await fs.lstat(probe).catch(() => null)
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory() || !(await isCanonicalDirectory(probe))) {
    throw new AppError(
      'INJECTION_PROBE_UNSAFE',
      '注入目录探测路径不是真实目录或经过符号链接/junction，无法安全读取完整技能目录',
      409
    )
  }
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

export async function buildInjectionState(
  previousProjects: InjectionProjectState[] = []
): Promise<Omit<InjectionStateFile, 'updatedAt'>> {
  const [config, projects] = await Promise.all([loadAppConfig(), listProjects()])
  const previousById = new Map(previousProjects.map((project) => [project.id, project]))
  const stateProjects: InjectionProjectState[] = []
  for (const project of projects) {
    const resolvedPath = path.resolve(project.path)
    if (project.pathState && project.pathState !== 'ok') {
      // manifest 临时损坏/缺失或路径离线时不能回退成空 activeSkillIds 并写入状态，
      // 否则插件会隐藏该项目全部技能；沿用上次状态，没有记录则跳过（回退默认集合）。
      const previous = previousById.get(project.id)
      if (previous && path.resolve(previous.path).toLowerCase() === resolvedPath.toLowerCase()) {
        stateProjects.push(previous)
      }
      continue
    }
    stateProjects.push({
      id: project.id,
      path: resolvedPath,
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

async function writeInjectionStateLocked(options: { force?: boolean } = {}): Promise<{
  path: string
  revision: string
  changed: boolean
  state: InjectionStateFile
}> {
  const target = injectionStatePath()
  let existing: InjectionStateFile | null = null
  try {
    const text = await fs.readFile(target, 'utf8')
    existing = parseInjectionStateFile(JSON.parse(text))
  } catch {
    existing = null
  }
  const next = await buildInjectionState(existing?.projects ?? [])
  if (existing && existing.revision === next.revision && !options.force) {
    return { path: target, revision: existing.revision, changed: false, state: existing }
  }
  const file: InjectionStateFile = {
    ...next,
    updatedAt: new Date().toISOString()
  }
  await ensureDir(path.dirname(target))
  await ensureInjectionCatalogProbe()
  await atomicWriteText(target, `${JSON.stringify(file, null, 2)}\n`)
  lastInjectionStateWriteAt = Date.now()
  await writeInjectionMeta(INJECTION_STATE_SYNC_ERROR_META_KEY, null)
  return { path: target, revision: file.revision, changed: true, state: file }
}

/** 已持有 injection-state 锁或同一调用链内同步时使用；不再排队等待自己。 */
export function syncInjectionStateLocked(options: { force?: boolean } = {}): Promise<{
  path: string
  revision: string
  changed: boolean
  state: InjectionStateFile
}> {
  return writeInjectionStateLocked(options)
}

export function syncInjectionState(options: { force?: boolean } = {}): Promise<{
  path: string
  revision: string
  changed: boolean
  state: InjectionStateFile
}> {
  if (isInjectionStateLockHeldByCurrentProcess()) {
    return writeInjectionStateLocked(options)
  }
  const run = () => withInjectionStateLock(() => writeInjectionStateLocked(options))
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
  return withInjectionStateLock(async () => {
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
    lastInjectionPluginWriteAt = Date.now()
    await writeInjectionMeta(INJECTION_RESTART_META_KEY, new Date().toISOString())
    return { path: target, changed: true, version: INJECTION_PLUGIN_VERSION, hash }
  })
}

export async function clearInjectionRestartRequired(): Promise<void> {
  await writeInjectionMeta(INJECTION_RESTART_META_KEY, null)
}

export async function removeInjectionPlugin(): Promise<{ path: string; removed: boolean; trashPath?: string }> {
  return withInjectionStateLock(async () => {
    const target = injectionPluginPath()
    if (!(await pathExists(target))) return { path: target, removed: false }
    const trashPath = await moveToTrash(target, INJECTION_PLUGIN_BACKUP_CATEGORY)
    lastInjectionPluginWriteAt = Date.now()
    return { path: target, removed: true, trashPath }
  })
}

export interface CatalogSourceStatus {
  ok: boolean
  error?: string
  checkedAt: string
}

export interface CatalogSourceStatuses {
  skill?: CatalogSourceStatus
  plugin?: CatalogSourceStatus
  mcp?: CatalogSourceStatus
}

export interface CatalogSourceStatusResult {
  value: CatalogSourceStatuses
  error?: string
}

function parseCatalogSourceStatuses(raw: string | undefined): CatalogSourceStatusResult {
  if (!raw) return { value: {} }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { value: {}, error: '目录来源状态格式无效' }
    const value: CatalogSourceStatuses = {}
    for (const key of ['skill', 'plugin', 'mcp'] as const) {
      const item = (parsed as Record<string, unknown>)[key]
      if (!item || typeof item !== 'object') continue
      const entry = item as Record<string, unknown>
      if (typeof entry.ok !== 'boolean' || typeof entry.checkedAt !== 'string') continue
      value[key] = {
        ok: entry.ok,
        ...(typeof entry.error === 'string' && entry.error ? { error: entry.error } : {}),
        checkedAt: entry.checkedAt
      }
    }
    return { value }
  } catch {
    return { value: {}, error: '目录来源状态无法解析' }
  }
}

export async function readCatalogSourceStatuses(): Promise<CatalogSourceStatuses> {
  const raw = await readInjectionMetaAsync(INJECTION_CATALOG_SOURCES_META_KEY)
  return parseCatalogSourceStatuses(raw).value
}

export async function writeCatalogSourceStatuses(statuses: CatalogSourceStatuses): Promise<void> {
  await writeInjectionMeta(INJECTION_CATALOG_SOURCES_META_KEY, JSON.stringify(statuses))
}

export async function writeInjectionMigrationErrors(errors: string[]): Promise<void> {
  await writeInjectionMeta(INJECTION_MIGRATION_ERRORS_META_KEY, errors.length ? JSON.stringify(errors) : null)
}

const injectionMetaErrors = new Map<string, string>()

function recordInjectionMetaError(key: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  injectionMetaErrors.set(key, message)
}

function clearInjectionMetaError(key: string): void {
  injectionMetaErrors.delete(key)
}

export function getInjectionMetaErrorsForTests(): string[] {
  return [...injectionMetaErrors.entries()].map(([key, message]) => `${key}: ${message}`)
}

export function resetInjectionMetaErrorsForTests(): void {
  injectionMetaErrors.clear()
}

export async function recordInjectionStateSyncError(message: string | null): Promise<void> {
  await writeInjectionMeta(INJECTION_STATE_SYNC_ERROR_META_KEY, message)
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
    clearInjectionMetaError(`write:${key}`)
  } catch (error) {
    // 诊断元数据写失败不能静默：记录在内存并随 InjectionStatus.metaErrors 暴露。
    recordInjectionMetaError(`write:${key}`, error)
  }
}

export async function readInjectionMetaAsync(key: string): Promise<string | undefined> {
  try {
    const db = await getAppDb()
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined
    clearInjectionMetaError(`read:${key}`)
    return row?.value
  } catch (error) {
    recordInjectionMetaError(`read:${key}`, error)
    return undefined
  }
}

export async function getInjectionStatus(): Promise<InjectionStatus> {
  const [
    config,
    pluginText,
    stateRaw,
    catalogUpdatedAt,
    runtimeRaw,
    migrationErrorsRaw,
    catalogSourcesRaw,
    runtimeMarkerRaw,
    stateSyncErrorRaw
  ] = await Promise.all([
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
    readInjectionMetaAsync(INJECTION_MIGRATION_ERRORS_META_KEY),
    readInjectionMetaAsync(INJECTION_CATALOG_SOURCES_META_KEY),
    fs.readFile(injectionRuntimePath(), 'utf8').catch(() => null),
    readInjectionMetaAsync(INJECTION_STATE_SYNC_ERROR_META_KEY)
  ])
  const metaErrors = [
    ...(stateSyncErrorRaw ? [`stateSync: ${stateSyncErrorRaw}`] : []),
    ...(injectionMetaErrors.size ? getInjectionMetaErrorsForTests() : [])
  ]
  let migrationErrors: string[] | undefined
  if (migrationErrorsRaw) {
    try {
      const parsed = JSON.parse(migrationErrorsRaw) as unknown
      if (Array.isArray(parsed)) {
        const values = parsed.filter((item): item is string => typeof item === 'string')
        if (values.length) migrationErrors = values
      }
    } catch {
      migrationErrors = undefined
    }
  }
  const parsedCatalogSources = parseCatalogSourceStatuses(catalogSourcesRaw)
  const catalogSources = { ...parsedCatalogSources.value }
  if (parsedCatalogSources.error) {
    catalogSources.skill = {
      ok: false,
      error: parsedCatalogSources.error,
      checkedAt: new Date().toISOString()
    }
  }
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
  let loadedPid: number | undefined
  if (runtimeMarkerRaw) {
    try {
      const marker = JSON.parse(runtimeMarkerRaw) as {
        pluginVersion?: unknown
        processStartedAt?: unknown
        pid?: unknown
      }
      if (typeof marker.pluginVersion === 'string') loadedPluginVersion = marker.pluginVersion
      if (typeof marker.processStartedAt === 'number' && Number.isFinite(marker.processStartedAt)) {
        loadedProcessStartedAt = marker.processStartedAt
      }
      if (typeof marker.pid === 'number' && Number.isInteger(marker.pid) && marker.pid > 0) {
        loadedPid = marker.pid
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
  const stateValid = stateRaw !== null
  const errors: string[] = []
  if (!pluginInstalled) errors.push('注入插件尚未安装')
  else if (!pluginCurrent) errors.push('注入插件版本与当前羽书不一致，请修复')
  if (!stateValid) errors.push('注入状态文件缺失或无效，OpenCode 将回退为不过滤')
  const enabled = config?.injection.enabled === true

  let restartRequired = false
  let restartReason: string | undefined
  if (enabled && pluginInstalled && pluginCurrent) {
    let service: OpencodeServiceProcessInfo
    try {
      service = await injectionServiceProcessResolver()
    } catch {
      service = { kind: 'unknown' }
    }
    if (service.kind === 'running') {
      const reasons: string[] = []
      if (loadedPluginVersion === undefined || loadedProcessStartedAt === undefined || loadedPid === undefined) {
        reasons.push('运行时标记缺失或损坏，无法确认共享服务已加载当前注入插件')
      } else {
        if (loadedPluginVersion !== INJECTION_PLUGIN_VERSION) {
          reasons.push(`共享服务加载的插件版本为 ${loadedPluginVersion}，当前版本为 ${INJECTION_PLUGIN_VERSION}`)
        }
        if (loadedPid !== service.pid) {
          reasons.push(`仅检测到其他 OpenCode 进程（PID ${loadedPid}）加载新插件，活跃共享服务 PID 为 ${service.pid}`)
        }
        if (
          typeof service.startedAt === 'number' &&
          Number.isFinite(service.startedAt) &&
          Math.abs(loadedProcessStartedAt - service.startedAt) > 5000
        ) {
          reasons.push('运行时标记的进程启动时间与活跃共享服务不一致')
        }
        // A plugin loaded by OpenCode's file watcher into an already-running service
        // has processStartedAt earlier than the updated plugin file; it still needs
        // a service restart to get a clean transform registration order.
        if (pluginMtimeMs > 0 && loadedProcessStartedAt < pluginMtimeMs - 2000) {
          reasons.push('注入插件文件已更新，共享服务尚未重启加载新版本')
        }
      }
      if (reasons.length > 0) {
        restartRequired = true
        restartReason = reasons.join('；')
      }
    } else if (service.kind === 'unknown') {
      restartRequired = true
      restartReason = '无法确认当前活跃的 OpenCode 共享服务进程（PID/启动时间），保守要求重启后再确认插件生效'
    }
  }
  return {
    enabled,
    pluginInstalled,
    pluginCurrent,
    pluginPath: injectionPluginPath(),
    pluginVersion: INJECTION_PLUGIN_VERSION,
    loadedPluginVersion,
    statePath: injectionStatePath(),
    stateValid,
    stateUpdatedAt: stateRaw?.updatedAt,
    stateRevision: stateRaw?.revision,
    defaultSkillIds: config?.injection.defaultSkillIds ?? [],
    catalogUpdatedAt,
    runtimePlugin,
    restartRequired,
    restartReason,
    migrationErrors,
    catalogSources: Object.keys(catalogSources).length ? catalogSources : undefined,
    metaErrors: metaErrors.length ? metaErrors : undefined,
    error: errors.length ? errors.join('；') : undefined
  }
}

type InjectionServiceProcessResolver = () => Promise<OpencodeServiceProcessInfo>
let injectionServiceProcessResolver: InjectionServiceProcessResolver = () =>
  getOpencodeServiceProcessInfo()

export function setInjectionServiceProcessResolverForTests(
  resolver: InjectionServiceProcessResolver | null
): void {
  injectionServiceProcessResolver = resolver ?? (() => getOpencodeServiceProcessInfo())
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

export async function getPluginCacheRows(
  locationKey: string,
  options: { forceStale?: boolean } = {}
): Promise<RegistryPluginSummary[]> {
  try {
    const db = await getAppDb()
    const rows = db
      .prepare(
        `SELECT plugin_key, plugin_id, source_type, target, version, local_path, features_json, state, error,
                first_seen_at, last_seen_at
         FROM registry_plugin_cache WHERE location_key = ? ORDER BY plugin_key`
      )
      .all(locationKey) as Array<Record<string, unknown>>
    const sources = options.forceStale ? null : await readCatalogSourceStatuses()
    const stale = Boolean(options.forceStale || sources?.plugin?.ok === false)
    const skillRows = db
      .prepare(
        `SELECT owner_id, skill_id FROM registry_skill_cache
         WHERE location_key = ? AND available = 1 AND owner_id IS NOT NULL
         ORDER BY skill_id`
      )
      .all(locationKey) as Array<{ owner_id?: string; skill_id?: string }>
    const skillIdsByOwner = new Map<string, string[]>()
    for (const row of skillRows) {
      if (typeof row.owner_id !== 'string' || typeof row.skill_id !== 'string') continue
      const list = skillIdsByOwner.get(row.owner_id) ?? []
      if (!list.includes(row.skill_id)) list.push(row.skill_id)
      skillIdsByOwner.set(row.owner_id, list)
    }
    return rows.map((row) => {
      const owner =
        typeof row.plugin_id === 'string' && row.plugin_id ? row.plugin_id : String(row.plugin_key)
      return {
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
        skillIds: [...(skillIdsByOwner.get(owner) ?? [])],
        available: !stale,
        stale,
        firstSeenAt: new Date(Number(row.first_seen_at)).toISOString(),
        lastSeenAt: new Date(Number(row.last_seen_at)).toISOString()
      }
    })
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

const injectionMigrationBypass = new AsyncLocalStorage<boolean>()

export function withInjectionMigrationBypass<T>(fn: () => Promise<T>): Promise<T> {
  return injectionMigrationBypass.run(true, fn)
}

export async function ensureInjectionMigrated() {
  if (injectionMigrationBypass.getStore()) {
    return { migratedProjects: 0, cleanedPolicies: 0, errors: [] }
  }
  const { migrateProjectsForInjection } = await import('./injection-migration.js')
  return migrateProjectsForInjection()
}

export async function reconcileInjectionSetup(): Promise<{ installed: boolean; stateChanged: boolean }> {
  return withInjectionStateLock(async () => {
    const config = await loadAppConfig()
    const state = await syncInjectionStateLocked()
    let installed = false
    if (config.injection.enabled) {
      const plugin = await installInjectionPlugin()
      installed = plugin.changed
    }
    return { installed, stateChanged: state.changed }
  })
}

function normalizeDefaultIds(ids: string[]): string[] {
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
}

function normalizeIdInput(input: string | string[]): string[] {
  return normalizeDefaultIds(Array.isArray(input) ? input : [input])
}

async function updateDefaultIds(
  mutate: (current: string[]) => string[]
): Promise<Awaited<ReturnType<typeof loadAppConfig>>> {
  await ensureInjectionMigrated()
  return withInjectionStateLock(async () => {
    const current = await loadAppConfig()
    const next = normalizeDefaultIds(mutate(normalizeDefaultIds(current.injection.defaultSkillIds)))
    const config = await updateAppConfig({ injection: { defaultSkillIds: next } })
    await reconcileInjectionSetup()
    return config
  })
}

export async function setDefaultSkillIds(
  ids: string[],
  options: { expectedDefaultSkillIds?: string[] } = {}
): Promise<Awaited<ReturnType<typeof loadAppConfig>>> {
  const normalized = normalizeDefaultIds(ids)
  const expected = options.expectedDefaultSkillIds
    ? normalizeDefaultIds(options.expectedDefaultSkillIds)
    : undefined
  await ensureInjectionMigrated()
  return withInjectionStateLock(async () => {
    if (expected) {
      const current = await loadAppConfig()
      if (!sameStringSet(normalizeDefaultIds(current.injection.defaultSkillIds), expected)) {
        throw new AppError(
          'DEFAULT_SKILLS_CONFLICT',
          '默认技能集合已被其他入口修改，请刷新后重试',
          409,
          { currentDefaultSkillIds: normalizeDefaultIds(current.injection.defaultSkillIds), expectedDefaultSkillIds: expected }
        )
      }
    }
    const config = await updateAppConfig({ injection: { defaultSkillIds: normalized } })
    await reconcileInjectionSetup()
    return config
  })
}

function sameStringSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((item) => set.has(item))
}

/** 原子添加默认技能：在跨进程配置/注入状态锁内读取最新集合后合并，不丢并发写入。 */
export async function addDefaultSkillIds(ids: string | string[]): Promise<Awaited<ReturnType<typeof loadAppConfig>>> {
  const additions = normalizeIdInput(ids)
  if (!additions.length) throw new AppError('VALIDATION_ERROR', '技能 ID 不能为空', 400)
  return updateDefaultIds((current) => [...current, ...additions])
}

/** 原子移除默认技能：在跨进程配置/注入状态锁内读取最新集合后删除，不丢并发写入。 */
export async function removeDefaultSkillIds(ids: string | string[]): Promise<Awaited<ReturnType<typeof loadAppConfig>>> {
  const removals = normalizeIdInput(ids)
  if (!removals.length) throw new AppError('VALIDATION_ERROR', '技能 ID 不能为空', 400)
  const removeSet = new Set(removals)
  return updateDefaultIds((current) => current.filter((id) => !removeSet.has(id)))
}

export async function setInjectionEnabled(enabled: boolean): Promise<Awaited<ReturnType<typeof loadAppConfig>>> {
  await ensureInjectionMigrated()
  return withInjectionStateLock(async () => {
    const config = await updateAppConfig({ injection: { enabled } })
    await reconcileInjectionSetup()
    return config
  })
}

export async function removePluginAndDisable(): Promise<InjectionStatus> {
  await ensureInjectionMigrated()
  return withInjectionStateLock(async () => {
    await updateAppConfig({ injection: { enabled: false } })
    await syncInjectionStateLocked({ force: true })
    await removeInjectionPlugin()
    await clearInjectionRestartRequired()
    await syncInjectionStateLocked({ force: true })
    return getInjectionStatus()
  })
}

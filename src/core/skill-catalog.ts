import { createHash } from 'node:crypto'
import path from 'node:path'
import type {
  RegistryPluginSummary,
  SkillProvenanceConfidence,
  SkillSourceKind,
  SkillSummary
} from '../shared/types.js'
import { getAppDb, transaction } from './db.js'
import { builtinSkillTitle, isKnownBuiltinSkillId } from './builtin-skills.js'
import {
  INJECTION_CATALOG_MCP_META_KEY,
  INJECTION_CATALOG_META_KEY,
  INJECTION_PLUGIN_ID,
  INJECTION_RUNTIME_META_KEY,
  ensureInjectionCatalogProbe,
  getPluginCacheRows,
  injectionCatalogProbePath,
  readCatalogSourceStatuses,
  readInjectionMetaAsync,
  writeCatalogSourceStatuses,
  writeInjectionMeta
} from './skill-injection.js'
import {
  listOpencodeMcpServers,
  listOpencodePlugins,
  listRegisteredSkills,
  type OpencodeMcpServerRaw,
  type OpencodePluginRaw,
  type RegisteredSkill
} from './opencode.js'
import { toPosix } from './paths.js'

export const GLOBAL_CATALOG_LOCATION_KEY = 'global'

export function catalogLocationKey(projectPath?: string): string {
  if (!projectPath) return GLOBAL_CATALOG_LOCATION_KEY
  const resolved = path.resolve(projectPath)
  return `project:${process.platform === 'win32' ? resolved.toLowerCase() : resolved}`
}

export function catalogLocationPath(projectPath?: string): string {
  if (projectPath) return path.resolve(projectPath)
  return injectionCatalogProbePath()
}

function slug(value: string): string {
  return createHash('sha1').update(value).digest('hex').slice(0, 10)
}

function pluginKey(raw: OpencodePluginRaw): string {
  if (raw.id) return raw.id
  if (raw.source?.type === 'builtin') return 'builtin'
  if (raw.source?.type === 'local' && raw.source.path) return raw.source.path
  if (raw.source?.target) return raw.source.target
  return 'unknown'
}

function normalizePlugin(raw: OpencodePluginRaw, existing: Map<string, RegistryPluginSummary>): RegistryPluginSummary {
  const key = pluginKey(raw)
  const type = raw.source?.type
  const sourceType: RegistryPluginSummary['sourceType'] =
    type === 'builtin' || type === 'package' || type === 'local' || type === 'sdk' ? type : 'package'
  const previous = existing.get(key)
  const timestamp = new Date().toISOString()
  return {
    key,
    id: raw.id,
    sourceType,
    target: raw.source?.target,
    version: raw.source?.version,
    localPath: raw.source?.path,
    features: Object.entries(raw.features ?? {})
      .filter(([, value]) => value === true)
      .map(([name]) => name),
    state: raw.state?.status === 'failed' ? 'failed' : 'active',
    error: raw.state?.error,
    skillIds: previous?.skillIds ?? [],
    available: true,
    stale: false,
    firstSeenAt: previous?.firstSeenAt ?? timestamp,
    lastSeenAt: timestamp
  }
}

interface ClassifiedSkill {
  kind: SkillSourceKind
  ownerId?: string
  ownerLabel: string
  confidence: SkillProvenanceConfidence
  server?: string
}

function classifyRegisteredSkill(
  item: RegisteredSkill,
  pluginList: RegistryPluginSummary[],
  mcpServers: OpencodeMcpServerRaw[],
  filePathMap: Map<string, SkillSummary>
): ClassifiedSkill {
  const skillPath = item.path || ''
  if (skillPath && !skillPath.startsWith('skill://')) {
    const fileMatch = filePathMap.get(toPosix(skillPath).toLowerCase())
    if (fileMatch) {
      return {
        kind: 'file',
        ownerId: fileMatch.sourceId,
        ownerLabel: fileMatch.sourceLabel,
        confidence: 'exact'
      }
    }
    const normalizedPath = toPosix(skillPath).toLowerCase()
    for (const plugin of pluginList) {
      if (!plugin.localPath) continue
      const local = toPosix(plugin.localPath).toLowerCase().replace(/\/+$/, '')
      if (local && (normalizedPath === local || normalizedPath.startsWith(`${local}/`))) {
        return {
          kind: 'plugin',
          ownerId: plugin.id || plugin.key,
          ownerLabel: plugin.id || plugin.target || plugin.key,
          confidence: 'exact'
        }
      }
    }
    return {
      kind: 'plugin',
      ownerLabel: 'OpenCode 插件（未归属）',
      confidence: 'unknown'
    }
  }
  if (skillPath.startsWith('skill://')) {
    const colon = item.id.indexOf(':')
    if (colon > 0) {
      const rawServer = item.id.slice(0, colon)
      let server = rawServer
      try {
        server = decodeURIComponent(rawServer)
      } catch {
        server = rawServer
      }
      const knownServer = mcpServers.some(
        (candidate) => candidate.name === server || candidate.name === rawServer
      )
      if (knownServer) {
        return {
          kind: 'mcp',
          ownerId: `mcp:${server}`,
          ownerLabel: `MCP 服务器 ${server}`,
          confidence: 'exact',
          server
        }
      }
      // 未出现在 MCP 服务器列表中的带冒号 ID 不再一律归为 MCP（可能是插件命名空间）。
      return {
        kind: 'plugin',
        ownerLabel: 'OpenCode 插件/运行时',
        confidence: 'inferred'
      }
    }
    if (isKnownBuiltinSkillId(item.id)) {
      return {
        kind: 'builtin',
        ownerId: item.id === 'browser' ? 'opencode.browser' : 'opencode.skill',
        ownerLabel: 'OpenCode 内置技能',
        confidence: 'exact'
      }
    }
    return {
      kind: 'plugin',
      ownerLabel: 'OpenCode 插件/运行时',
      confidence: 'inferred'
    }
  }
  return {
    kind: 'plugin',
    ownerLabel: 'OpenCode 插件/运行时',
    confidence: 'unknown'
  }
}

function registrySkillKey(kind: SkillSourceKind, ownerId: string | undefined, id: string, pathValue: string): string {
  return `${kind}::${ownerId || 'runtime'}::${id}::${slug(pathValue || id)}`
}

function registeredToSkillSummary(
  item: RegisteredSkill,
  classification: ClassifiedSkill
): SkillSummary {
  const kind = classification.kind
  const scope = kind === 'builtin' ? 'builtin' : kind === 'mcp' ? 'mcp' : 'plugin'
  const ownerKey = classification.ownerId ?? 'runtime'
  const sourceId =
    kind === 'builtin'
      ? 'builtin'
      : kind === 'mcp'
        ? classification.ownerId ?? 'mcp:unknown'
        : `plugin:${ownerKey}`
  const sourceLabel =
    kind === 'builtin'
      ? 'OpenCode 内置技能'
      : kind === 'mcp'
        ? `MCP 技能 · ${classification.server ?? classification.ownerId?.replace(/^mcp:/, '') ?? '未知服务器'}`
        : classification.ownerLabel
  const timestamp = new Date().toISOString()
  return {
    key: registrySkillKey(kind, classification.ownerId, item.id, item.path || ''),
    id: item.id,
    name: kind === 'builtin' ? builtinSkillTitle(item.id, item.name) : item.name || item.id,
    description: item.description || '',
    scope,
    sourceId,
    sourceLabel,
    sourcePath: kind === 'builtin' ? 'skill://' : item.path || 'skill://',
    skillFilePath: item.path,
    editable: false,
    flat: false,
    autoinvoke: item.autoinvoke !== false,
    registered: true,
    shadowed: false,
    fileCount: 0,
    size: 0,
    mtime: 0,
    warnings: [],
    sourceKind: kind,
    ownerId: classification.ownerId,
    ownerLabel: classification.ownerLabel,
    provenanceConfidence: classification.confidence,
    available: true,
    stale: false,
    lastSeenAt: timestamp
  }
}

export interface RegistryCatalogRefreshErrors {
  skill?: string
  plugin?: string
  mcp?: string
}

export interface RegistryCatalogRefresh {
  skills: SkillSummary[]
  plugins: RegistryPluginSummary[]
  registered: RegisteredSkill[]
  mcpServers: OpencodeMcpServerRaw[]
  errors: RegistryCatalogRefreshErrors
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readCachedMcpServers(): Promise<OpencodeMcpServerRaw[]> {
  const raw = await readInjectionMetaAsync(INJECTION_CATALOG_MCP_META_KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { servers?: unknown }).servers)
        ? (parsed as { servers: unknown[] }).servers
        : []
    return list
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .filter((item) => typeof item.name === 'string')
      .map((item) => ({
        name: String(item.name),
        status: typeof item.status === 'string' ? item.status : 'unknown',
        title: typeof item.title === 'string' ? item.title : undefined,
        error: typeof item.error === 'string' ? item.error : undefined,
        available: false,
        stale: true
      }))
  } catch {
    return []
  }
}

async function writeCachedMcpServers(servers: OpencodeMcpServerRaw[]): Promise<void> {
  await writeInjectionMeta(
    INJECTION_CATALOG_MCP_META_KEY,
    JSON.stringify({
      updatedAt: new Date().toISOString(),
      servers: servers.map((server) => ({
        name: server.name,
        status: server.status,
        ...(server.title ? { title: server.title } : {}),
        ...(server.error ? { error: server.error } : {})
      }))
    })
  )
}

export function summarizeRegisteredSkills(
  registered: RegisteredSkill[],
  plugins: RegistryPluginSummary[],
  mcpServers: OpencodeMcpServerRaw[],
  fileSkills: SkillSummary[] = []
): SkillSummary[] {
  const filePathMap = new Map<string, SkillSummary>()
  for (const skill of fileSkills) {
    if (skill.skillFilePath && !skill.skillFilePath.startsWith('skill://')) {
      filePathMap.set(toPosix(skill.skillFilePath).toLowerCase(), skill)
    }
  }
  const skills: SkillSummary[] = []
  for (const item of registered) {
    const skillPath = item.path || ''
    if (skillPath && !skillPath.startsWith('skill://')) {
      const key = toPosix(skillPath).toLowerCase()
      if (filePathMap.has(key)) continue
    }
    const classification = classifyRegisteredSkill(item, plugins, mcpServers, filePathMap)
    if (classification.kind === 'file') continue
    const summary = registeredToSkillSummary(item, classification)
    if (!skills.some((existing) => existing.id === summary.id)) skills.push(summary)
  }
  return skills
}

export async function refreshRegistryCatalog(options: {
  projectPath?: string
  viewPath?: string
  fileSkills?: SkillSummary[]
} = {}): Promise<RegistryCatalogRefresh> {
  // The injection plugin removes hidden skills from every normal location so
  // the TUI @ menu cannot list them. The probe directory is exempt from that
  // filtering and provides the complete registry for 羽书's unified catalog.
  const location = await ensureInjectionCatalogProbe()
  const locationKey = GLOBAL_CATALOG_LOCATION_KEY
  const checkedAtMs = Date.now()
  const checkedAt = new Date(checkedAtMs).toISOString()
  const existingPlugins = new Map((await getPluginCacheRows(locationKey)).map((plugin) => [plugin.key, plugin]))
  const [skillOutcome, pluginOutcome, mcpOutcome] = await Promise.allSettled([
    listRegisteredSkills(location),
    listOpencodePlugins(location),
    listOpencodeMcpServers(location)
  ])
  const errors: RegistryCatalogRefreshErrors = {}
  const skillOk = skillOutcome.status === 'fulfilled'
  const pluginOk = pluginOutcome.status === 'fulfilled'
  const mcpOk = mcpOutcome.status === 'fulfilled'
  if (!skillOk) errors.skill = `技能目录读取失败：${errorMessageOf(skillOutcome.reason)}`
  if (!pluginOk) errors.plugin = `插件列表读取失败：${errorMessageOf(pluginOutcome.reason)}`
  if (!mcpOk) errors.mcp = `MCP 服务器列表读取失败：${errorMessageOf(mcpOutcome.reason)}`

  let catalogRegistered: RegisteredSkill[] = skillOk ? (skillOutcome.value as RegisteredSkill[]) : []
  let plugins: RegistryPluginSummary[] = pluginOk
    ? (pluginOutcome.value as OpencodePluginRaw[]).map((item) => normalizePlugin(item, existingPlugins))
    : await readRegistryPluginCatalog(locationKey, { forceStale: true })
  for (const plugin of plugins) {
    if (typeof plugin.available !== 'boolean') plugin.available = pluginOk
    if (typeof plugin.stale !== 'boolean') plugin.stale = !pluginOk
  }
  const mcpServers: OpencodeMcpServerRaw[] = mcpOk
    ? (mcpOutcome.value as OpencodeMcpServerRaw[]).map((item) => ({ ...item, available: true, stale: false }))
    : await readCachedMcpServers()

  let skills: SkillSummary[]
  if (skillOk) {
    skills = summarizeRegisteredSkills(catalogRegistered, plugins, mcpServers, options.fileSkills)
    if (pluginOk) {
      for (const plugin of plugins) {
        plugin.skillIds = [
          ...new Set(
            skills
              .filter((skill) => skill.sourceKind === 'plugin' && skill.ownerId === (plugin.id || plugin.key))
              .map((skill) => skill.id)
          )
        ]
      }
    }
  } else {
    skills = (await readRegistrySkillCatalog(locationKey, { forceStale: true })).map((skill) => ({
      ...skill,
      available: false,
      stale: true
    }))
  }

  const viewPath = options.viewPath ?? options.projectPath
  let registered: RegisteredSkill[] = catalogRegistered
  let viewFailed = false
  if (viewPath) {
    if (skillOk) {
      try {
        registered = await listRegisteredSkills(path.resolve(viewPath))
      } catch (error) {
        viewFailed = true
        registered = []
        errors.skill = errors.skill ?? `项目技能目录读取失败：${errorMessageOf(error)}`
      }
    } else {
      registered = []
    }
  }

  try {
    const db = await getAppDb()
    transaction(db, () => {
      if (skillOk) {
        const upsert = db.prepare(
          `INSERT INTO registry_skill_cache
             (location_key, skill_id, name, description, path, source_kind, scope, owner_id, owner_label,
              provenance_confidence, autoinvoke, registered, fingerprint, available, first_seen_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 1, ?, ?)
           ON CONFLICT(location_key, skill_id) DO UPDATE SET
             name = excluded.name,
             description = excluded.description,
             path = excluded.path,
             source_kind = excluded.source_kind,
             scope = excluded.scope,
             owner_id = excluded.owner_id,
             owner_label = excluded.owner_label,
             provenance_confidence = excluded.provenance_confidence,
             autoinvoke = excluded.autoinvoke,
             fingerprint = excluded.fingerprint,
             available = 1,
             last_seen_at = excluded.last_seen_at`
        )
        const ids: string[] = []
        for (const skill of skills) {
          ids.push(skill.id)
          const fingerprint = createHash('sha1')
            .update(JSON.stringify([skill.id, skill.name, skill.description, skill.skillFilePath, skill.ownerId]))
            .digest('hex')
          upsert.run(
            locationKey,
            skill.id,
            skill.name,
            skill.description,
            skill.skillFilePath,
            skill.sourceKind ?? 'plugin',
            skill.scope,
            skill.ownerId ?? null,
            skill.ownerLabel ?? null,
            skill.provenanceConfidence ?? 'inferred',
            skill.autoinvoke ? 1 : 0,
            fingerprint,
            checkedAtMs,
            checkedAtMs
          )
        }
        if (ids.length) {
          const placeholders = ids.map(() => '?').join(', ')
          db.prepare(
            `UPDATE registry_skill_cache SET available = 0, autoinvoke = 0
             WHERE location_key = ? AND skill_id NOT IN (${placeholders})`
          ).run(locationKey, ...ids)
        } else {
          db.prepare('UPDATE registry_skill_cache SET available = 0, autoinvoke = 0 WHERE location_key = ?').run(
            locationKey
          )
        }
      }

      if (pluginOk) {
        const pluginUpsert = db.prepare(
          `INSERT INTO registry_plugin_cache
             (location_key, plugin_key, plugin_id, source_type, target, version, local_path, features_json,
              state, error, fingerprint, first_seen_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(location_key, plugin_key) DO UPDATE SET
             plugin_id = excluded.plugin_id,
             source_type = excluded.source_type,
             target = excluded.target,
             version = excluded.version,
             local_path = excluded.local_path,
             features_json = excluded.features_json,
             state = excluded.state,
             error = excluded.error,
             fingerprint = excluded.fingerprint,
             last_seen_at = excluded.last_seen_at`
        )
        const pluginKeys: string[] = []
        for (const plugin of plugins) {
          pluginKeys.push(plugin.key)
          const firstSeen = plugin.firstSeenAt ? Date.parse(plugin.firstSeenAt) : checkedAtMs
          const fingerprint = createHash('sha1')
            .update(JSON.stringify([plugin.key, plugin.version, plugin.state, plugin.error, plugin.localPath]))
            .digest('hex')
          pluginUpsert.run(
            locationKey,
            plugin.key,
            plugin.id ?? null,
            plugin.sourceType,
            plugin.target ?? null,
            plugin.version ?? null,
            plugin.localPath ?? null,
            JSON.stringify(Object.fromEntries(plugin.features.map((feature) => [feature, true]))),
            plugin.state,
            plugin.error ?? null,
            fingerprint,
            Number.isFinite(firstSeen) ? firstSeen : checkedAtMs,
            checkedAtMs
          )
        }
        if (pluginKeys.length) {
          const placeholders = pluginKeys.map(() => '?').join(', ')
          db.prepare(
            `DELETE FROM registry_plugin_cache WHERE location_key = ? AND plugin_key NOT IN (${placeholders})`
          ).run(locationKey, ...pluginKeys)
        } else {
          db.prepare('DELETE FROM registry_plugin_cache WHERE location_key = ?').run(locationKey)
        }
      }
    })
  } catch {
    // Catalog cache is best effort; the live snapshot still returns.
  }

  try {
    if (mcpOk) await writeCachedMcpServers(mcpServers)
    await writeInjectionMeta(INJECTION_CATALOG_META_KEY, checkedAt)
    const sourceStatuses = await readCatalogSourceStatuses()
    const nextStatuses = { ...sourceStatuses }
    const makeStatus = (ok: boolean, error?: string) =>
      ok ? { ok: true, checkedAt } : { ok: false, ...(error ? { error } : {}), checkedAt }
    nextStatuses.skill = makeStatus(skillOk && !viewFailed, errors.skill)
    nextStatuses.plugin = makeStatus(pluginOk, errors.plugin)
    nextStatuses.mcp = makeStatus(mcpOk, errors.mcp)
    await writeCatalogSourceStatuses(nextStatuses)
    if (pluginOk) {
      const rawPlugins = pluginOutcome.value as OpencodePluginRaw[]
      const ours = rawPlugins.find(
        (item) =>
          item.id === INJECTION_PLUGIN_ID ||
          (item.source?.type === 'local' &&
            typeof item.source.path === 'string' &&
            toPosix(item.source.path).toLowerCase().endsWith('/winged-writ-injection.js'))
      )
      const runtime = !ours
        ? { status: 'missing' as const, checkedAt }
        : ours.state?.status === 'failed'
          ? { status: 'failed' as const, error: ours.state?.error, checkedAt }
          : { status: 'active' as const, checkedAt }
      await writeInjectionMeta(INJECTION_RUNTIME_META_KEY, JSON.stringify(runtime))
    }
  } catch {
    // Source status metadata is best effort; live results still return.
  }

  return { skills, plugins, registered, mcpServers, errors }
}

export async function readRegistrySkillCatalog(
  locationKey: string,
  options: { includeUnavailable?: boolean; forceStale?: boolean } = {}
): Promise<SkillSummary[]> {
  try {
    const sourceStatus = options.forceStale ? undefined : await readCatalogSourceStatuses()
    const forceStale = options.forceStale === true || sourceStatus?.skill?.ok === false
    const db = await getAppDb()
    const rows = db
      .prepare(
        `SELECT * FROM registry_skill_cache
         WHERE location_key = ? ${options.includeUnavailable === false ? 'AND available = 1' : ''}
         ORDER BY source_kind, owner_label COLLATE NOCASE, name COLLATE NOCASE`
      )
      .all(locationKey) as Array<Record<string, unknown>>
    const result: SkillSummary[] = []
    for (const row of rows) {
      const kind = String(row.source_kind) as SkillSourceKind
      const id = String(row.skill_id)
      const ownerId = typeof row.owner_id === 'string' ? row.owner_id : undefined
      const ownerLabel = typeof row.owner_label === 'string' ? row.owner_label : undefined
      const available = !forceStale && Number(row.available) === 1
      const scope = kind === 'builtin' ? 'builtin' : kind === 'mcp' ? 'mcp' : 'plugin'
      const sourceId =
        kind === 'builtin'
          ? 'builtin'
          : kind === 'mcp'
            ? ownerId ?? 'mcp:unknown'
            : `plugin:${ownerId ?? 'runtime'}`
      result.push({
        key: registrySkillKey(kind, ownerId, id, String(row.path ?? '')),
        id,
        name: String(row.name),
        description: String(row.description ?? ''),
        scope,
        sourceId,
        sourceLabel:
          kind === 'builtin'
            ? 'OpenCode 内置技能'
            : kind === 'mcp'
              ? `MCP 技能 · ${(ownerId ?? 'mcp:unknown').replace(/^mcp:/, '')}`
              : ownerLabel ?? 'OpenCode 插件',
        sourcePath: String(row.path),
        skillFilePath: String(row.path),
        editable: false,
        flat: false,
        autoinvoke: Number(row.autoinvoke) === 1,
        registered: Number(row.registered) === 1,
        shadowed: false,
        fileCount: 0,
        size: 0,
        mtime: 0,
        warnings: [],
        sourceKind: kind,
        ownerId,
        ownerLabel,
        provenanceConfidence: String(row.provenance_confidence ?? 'inferred') as SkillProvenanceConfidence,
        available,
        stale: !available,
        lastSeenAt: new Date(Number(row.last_seen_at)).toISOString()
      })
    }
    return result
  } catch {
    return []
  }
}

export async function readRegistryPluginCatalog(
  locationKey: string,
  options: { forceStale?: boolean } = {}
): Promise<RegistryPluginSummary[]> {
  const plugins = await getPluginCacheRows(locationKey, options)
  try {
    const db = await getAppDb()
    for (const plugin of plugins) {
      const rows = db
        .prepare(
          'SELECT skill_id FROM registry_skill_cache WHERE location_key = ? AND owner_id = ? ORDER BY skill_id'
        )
        .all(locationKey, plugin.id || plugin.key) as Array<{ skill_id?: string }>
      plugin.skillIds = rows.map((row) => String(row.skill_id))
    }
  } catch {
    // Ignore attribution failure.
  }
  return plugins
}

export async function readAllRegistryPlugins(): Promise<RegistryPluginSummary[]> {
  return readRegistryPluginCatalog(GLOBAL_CATALOG_LOCATION_KEY)
}

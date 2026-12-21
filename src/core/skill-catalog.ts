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
  INJECTION_CATALOG_META_KEY,
  INJECTION_PLUGIN_ID,
  INJECTION_RUNTIME_META_KEY,
  ensureInjectionCatalogProbe,
  getPluginCacheRows,
  injectionCatalogProbePath,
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
          confidence: 'inferred'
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
      return {
        kind: 'mcp',
        ownerId: `mcp:${server}`,
        ownerLabel: `MCP 服务器 ${server}`,
        confidence: knownServer ? 'inferred' : 'inferred',
        server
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
    key: `${kind}::${ownerKey}::${item.id}::${slug(item.path || item.id)}`,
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

export interface RegistryCatalogRefresh {
  skills: SkillSummary[]
  plugins: RegistryPluginSummary[]
  registered: RegisteredSkill[]
  mcpServers: OpencodeMcpServerRaw[]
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
  const existingPlugins = new Map((await getPluginCacheRows(locationKey)).map((plugin) => [plugin.key, plugin]))
  const catalogRegistered = await listRegisteredSkills(location)
  const pluginsResult = await listOpencodePlugins(location)
    .then((items) => ({ ok: true as const, items }))
    .catch(() => ({ ok: false as const, items: [] as OpencodePluginRaw[] }))
  const mcpResult = await listOpencodeMcpServers(location)
    .then((items) => ({ ok: true as const, items }))
    .catch(() => ({ ok: false as const, items: [] as OpencodeMcpServerRaw[] }))
  const plugins = pluginsResult.items.map((item) => normalizePlugin(item, existingPlugins))

  const skills = summarizeRegisteredSkills(
    catalogRegistered,
    plugins,
    mcpResult.items,
    options.fileSkills
  )

  for (const plugin of plugins) {
    plugin.skillIds = [
      ...new Set(
        skills
          .filter((skill) => skill.sourceKind === 'plugin' && skill.ownerId === (plugin.id || plugin.key))
          .map((skill) => skill.id)
      )
    ]
  }

  try {
    const db = await getAppDb()
    const now = Date.now()
    transaction(db, () => {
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
          now,
          now
        )
      }
      if (ids.length) {
        const placeholders = ids.map(() => '?').join(', ')
        db.prepare(
          `UPDATE registry_skill_cache SET available = 0, autoinvoke = 0
           WHERE location_key = ? AND skill_id NOT IN (${placeholders})`
        ).run(locationKey, ...ids)
      } else {
        db.prepare('UPDATE registry_skill_cache SET available = 0, autoinvoke = 0 WHERE location_key = ?').run(locationKey)
      }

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
        const firstSeen = plugin.firstSeenAt ? Date.parse(plugin.firstSeenAt) : now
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
          JSON.stringify(
            Object.fromEntries(plugin.features.map((feature) => [feature, true]))
          ),
          plugin.state,
          plugin.error ?? null,
          fingerprint,
          Number.isFinite(firstSeen) ? firstSeen : now,
          now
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
    })
    await writeInjectionMeta(INJECTION_CATALOG_META_KEY, new Date().toISOString())
    if (pluginsResult.ok) {
      const ours = pluginsResult.items.find(
        (item) =>
          item.id === INJECTION_PLUGIN_ID ||
          (item.source?.type === 'local' &&
            typeof item.source.path === 'string' &&
            toPosix(item.source.path).toLowerCase().endsWith('/winged-writ-injection.js'))
      )
      const runtime = !ours
        ? { status: 'missing' as const, checkedAt: new Date().toISOString() }
        : ours.state?.status === 'failed'
          ? {
              status: 'failed' as const,
              error: ours.state?.error,
              checkedAt: new Date().toISOString()
            }
          : { status: 'active' as const, checkedAt: new Date().toISOString() }
      await writeInjectionMeta(INJECTION_RUNTIME_META_KEY, JSON.stringify(runtime))
    }
  } catch {
    // Catalog cache is best effort; the live snapshot still returns.
  }

  const viewPath = options.viewPath ?? options.projectPath
  const registered = viewPath
    ? await listRegisteredSkills(path.resolve(viewPath))
    : catalogRegistered
  return { skills, plugins, registered, mcpServers: mcpResult.items }
}

export async function readRegistrySkillCatalog(
  locationKey: string,
  options: { includeUnavailable?: boolean } = {}
): Promise<SkillSummary[]> {
  try {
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
      const available = Number(row.available) === 1
      const scope = kind === 'builtin' ? 'builtin' : kind === 'mcp' ? 'mcp' : 'plugin'
      const sourceId =
        kind === 'builtin'
          ? 'builtin'
          : kind === 'mcp'
            ? ownerId ?? 'mcp:unknown'
            : `plugin:${ownerId ?? 'runtime'}`
      result.push({
        key: `${kind}::${ownerId ?? 'runtime'}::${id}::${String(row.fingerprint ?? '').slice(0, 10)}`,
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

export async function readRegistryPluginCatalog(locationKey: string): Promise<RegistryPluginSummary[]> {
  const plugins = await getPluginCacheRows(locationKey)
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

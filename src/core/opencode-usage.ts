import fs, { type Stats } from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  SkillScope,
  SkillSummary,
  SkillUsageResult,
  SkillUsageStats,
  UsageFileStats,
  UsageFileTool,
  UsageOverview,
  UsageQuery,
  UsageRange,
  UsageSource
} from '../shared/types.js'
import { scanSkills } from './scanner.js'
import { listProjects } from './projects.js'

interface UsageProject {
  id: string
  name: string
  path: string
}

export interface UsageContext {
  enabled?: boolean
  skills?: SkillSummary[]
  projects?: UsageProject[]
}

export interface RawSession {
  id: string
  sourceId?: number
  parentId?: string
  directory?: string
  /** OpenCode 源会话的 project_id（用于查 worktree，不是羽书项目 ID）。 */
  projectId?: string
  /** 羽书扫描时按路径区间解析并持久化的项目归属。 */
  storedProjectId?: string
}

export interface RawActivation {
  key: string
  skillId: string
  skillName?: string
  directory?: string
  sourceId?: number
  source: UsageSource
  timestamp: number
  sessionId: string
  projectId?: string
}

export interface ResolvedFileTouch {
  skillId: string
  filePath: string
  kind: 'file' | 'directory'
  approximate?: boolean
}

export interface RawFileTouch {
  key: string
  sourceId?: number
  timestamp: number
  sessionId: string
  tool: UsageFileTool
  filePath?: string
  workdir?: string
  command?: string
  projectId?: string
  /** 本地索引写入前已在扫描阶段解析好的派生结果，不依赖原始命令行。 */
  resolved?: ResolvedFileTouch[]
}

export interface RawUsageData {
  dbPath: string
  scannedAt: number
  sessions: Map<string, RawSession>
  opencodeProjects: Map<string, string>
  activations: RawActivation[]
  fileTouches: RawFileTouch[]
  warnings: string[]
}

interface SkillRef {
  id: string
  name: string
  key?: string
  scope?: SkillScope
  baseDir?: string
  flatFile?: string
  matched: boolean
}

interface SkillIndex {
  byId: Map<string, SkillRef>
  baseDirs: Array<{ dir: string; ref: SkillRef }>
  flatFiles: Map<string, SkillRef>
}

interface UsageFailure {
  available: false
  reason: 'disabled' | 'not-found' | 'unsupported' | 'error'
  message: string
  dbPath?: string
  warnings: string[]
}

type RawResult = { available: true; data: RawUsageData } | UsageFailure

const CACHE_TTL = 30_000
const FILE_TOOLS = new Set<UsageFileTool>(['read', 'edit', 'write', 'grep', 'glob', 'shell'])
const MAX_SHELL_TOKENS = 40

let rawCache: { expiresAt: number; data: RawUsageData } | null = null
let indexCache: { expiresAt: number; scannedAt: number; index: SkillIndex } | null = null
const directoryCache = new Map<string, boolean>()

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nowMs(): number {
  return Date.now()
}

function pathKey(value: string): string {
  const normalized = path.resolve(value).replaceAll('\\', '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function displayPath(value: string): string {
  return value.replaceAll('\\', '/')
}

function isSubPath(parent: string, child: string): boolean {
  const parentKey = pathKey(parent)
  const childKey = pathKey(child)
  return childKey === parentKey || childKey.startsWith(`${parentKey}/`)
}

function isDirectoryCached(target: string): boolean {
  const key = pathKey(target)
  const cached = directoryCache.get(key)
  if (cached !== undefined) return cached
  let value = false
  try {
    value = fs.statSync(target).isDirectory()
  } catch {
    value = false
  }
  directoryCache.set(key, value)
  return value
}

function dataDirs(): string[] {
  const dirs: string[] = []
  const xdg = process.env.XDG_DATA_HOME
  if (xdg) dirs.push(path.join(xdg, 'opencode'))
  dirs.push(path.join(os.homedir(), '.local', 'share', 'opencode'))
  if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'opencode'))
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'opencode'))
  dirs.push(path.join(os.homedir(), '.opencode'))
  return [...new Set(dirs.map((dir) => path.resolve(dir)))]
}

async function statFile(target: string): Promise<Stats | undefined> {
  try {
    const info = await fsp.stat(target)
    return info.isFile() ? info : undefined
  } catch {
    return undefined
  }
}

async function channelDatabases(dir: string): Promise<string[]> {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((name) => /^opencode(?:-[a-z0-9._-]+)?\.db$/i.test(name))
      .filter((name) => name.toLowerCase() !== 'opencode-next.db')
      .map((name) => path.join(dir, name))
  } catch {
    return []
  }
}

export interface OpencodeDbInfo {
  path?: string
  dataDir: string
  candidates: string[]
  error?: string
}

export async function findOpencodeDb(explicit?: string): Promise<OpencodeDbInfo> {
  const dirs = dataDirs()
  const candidates: string[] = []
  const envDb = process.env.OPENCODE_DB?.trim()
  const defaultDir = dirs[0] ?? path.join(os.homedir(), '.local', 'share', 'opencode')

  if (explicit?.trim()) {
    const target = path.resolve(explicit.trim())
    candidates.push(target)
  }

  if (envDb && envDb !== ':memory:') {
    candidates.push(path.isAbsolute(envDb) ? path.resolve(envDb) : path.resolve(defaultDir, envDb))
  } else if (envDb === ':memory:') {
    return {
      dataDir: defaultDir,
      candidates: [],
      error: 'OpenCode 使用内存数据库，无法读取历史用量'
    }
  }

  for (const dir of dirs) {
    candidates.push(path.join(dir, 'opencode.db'))
    for (const channel of ['prod', 'latest', 'dev', 'beta', 'next']) {
      candidates.push(path.join(dir, `opencode-${channel}.db`))
    }
  }

  const unique = [...new Set(candidates.map((item) => path.resolve(item)))]
  for (const candidate of unique) {
    const info = await statFile(candidate)
    if (info) return { path: candidate, dataDir: path.dirname(candidate), candidates: unique }
  }

  const discovered: Array<{ file: string; mtime: number }> = []
  for (const dir of dirs) {
    for (const file of await channelDatabases(dir)) {
      const info = await statFile(file)
      if (info) discovered.push({ file, mtime: info.mtimeMs })
    }
  }
  discovered.sort((a, b) => b.mtime - a.mtime)
  if (discovered.length) {
    return {
      path: discovered[0].file,
      dataDir: path.dirname(discovered[0].file),
      candidates: [...unique, ...discovered.map((item) => item.file)]
    }
  }

  return { dataDir: defaultDir, candidates: unique }
}

async function openDatabase(dbPath: string): Promise<DatabaseSync> {
  const moduleName = 'node:' + 'sqlite'
  let sqlite: typeof import('node:sqlite')
  try {
    sqlite = (await import(moduleName)) as typeof import('node:sqlite')
  } catch {
    throw new Error('当前 Node.js 不支持内置 SQLite；请升级到 Node.js 22.13+，或使用羽书桌面应用')
  }
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 2000')
  } catch {
    // Read-only pragmas are best effort.
  }
  return db
}

function tableNames(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<Record<string, unknown>>
  return new Set(rows.map((row) => String(row.name)))
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
    return new Set(rows.map((row) => String(row.name)))
  } catch {
    return new Set()
  }
}

/** 检查 OpenCode 会话库是否具备当前版本所需的最小表/列；返回 null 表示兼容。 */
export function validateOpencodeSchema(db: DatabaseSync, tables = tableNames(db)): string | null {
  if (!tables.has('session') && !tables.has('session_v2')) {
    return 'OpenCode 数据库缺少 session 表，当前版本可能不支持用量统计'
  }
  const sessionTable = tables.has('session_v2') ? 'session_v2' : 'session'
  const sessionCols = tableColumns(db, sessionTable)
  if (!sessionCols.has('id') || !sessionCols.has('directory')) {
    return `OpenCode 数据库 ${sessionTable} 表缺少必需列（id/directory），当前版本可能不支持用量统计`
  }
  if (!tables.has('session_part') && !tables.has('part')) {
    return 'OpenCode 数据库缺少会话内容表（session_part/part），当前版本可能不支持用量统计'
  }
  if (tables.has('session_part')) {
    const cols = tableColumns(db, 'session_part')
    if (!cols.has('session_id') || !cols.has('type') || !cols.has('time_created') || !cols.has('data')) {
      return 'OpenCode 数据库 session_part 表缺少必需列，当前版本可能不支持用量统计'
    }
  } else {
    const cols = tableColumns(db, 'part')
    if (!cols.has('session_id') || !cols.has('time_created') || !cols.has('data')) {
      return 'OpenCode 数据库 part 表缺少必需列，当前版本可能不支持用量统计'
    }
  }
  if (tables.has('session_message')) {
    const cols = tableColumns(db, 'session_message')
    if (!cols.has('session_id') || !cols.has('type') || !cols.has('time_created') || !cols.has('data')) {
      return 'OpenCode 数据库 session_message 表缺少必需列，当前版本可能不支持用量统计'
    }
  }
  return null
}

function addActivation(map: Map<string, RawActivation>, item: RawActivation): void {
  const existing = map.get(item.key)
  if (!existing) {
    map.set(item.key, item)
    return
  }
  map.set(item.key, {
    ...existing,
    ...item,
    directory: existing.directory ?? item.directory,
    skillName: existing.skillName ?? item.skillName
  })
}

function addFileTouch(map: Map<string, RawFileTouch>, item: RawFileTouch): void {
  if (!map.has(item.key)) map.set(item.key, item)
}

function normalizeTool(value: unknown): UsageFileTool | undefined {
  if (typeof value !== 'string') return undefined
  if (value === 'bash') return 'shell'
  return FILE_TOOLS.has(value as UsageFileTool) ? (value as UsageFileTool) : undefined
}

function isCompleted(value: unknown): boolean {
  return value !== 'error' && value !== 'failed'
}

function readV2Parts(
  db: DatabaseSync,
  activations: Map<string, RawActivation>,
  fileTouches: Map<string, RawFileTouch>
): void {
  const rows = db
    .prepare(
      `SELECT
         rowid AS rowid,
         session_id AS session_id,
         call_id AS call_id,
         time_created AS time_created,
         json_extract(data, '$.name') AS tool,
         json_extract(data, '$.state.status') AS status,
         json_extract(data, '$.state.input.id') AS input_id,
         json_extract(data, '$.state.input.name') AS input_name,
         json_extract(data, '$.state.metadata.name') AS metadata_name,
         json_extract(data, '$.state.metadata.directory') AS directory,
         json_extract(data, '$.state.input.path') AS input_path,
         json_extract(data, '$.state.input.filePath') AS input_file_path,
         json_extract(data, '$.state.input.workdir') AS workdir,
         json_extract(data, '$.state.input.command') AS command
       FROM session_part
       WHERE type = 'tool'
         AND json_valid(data)`
    )
    .all() as Array<Record<string, unknown>>

  for (const row of rows) {
    const sessionId = str(row.session_id)
    if (!sessionId) continue
    const timestamp = num(row.time_created) ?? nowMs()
    const callId = str(row.call_id) ?? `row:${String(row.rowid)}`
    const tool = str(row.tool)
    if (!tool) continue

    if (tool === 'skill') {
      if (!isCompleted(row.status)) continue
      const skillId = str(row.input_id) ?? str(row.input_name)
      if (!skillId) continue
      addActivation(activations, {
        key: `model:${callId}`,
        skillId,
        skillName: str(row.metadata_name) ?? str(row.input_name),
        directory: str(row.directory),
        source: 'model',
        timestamp,
        sessionId
      })
      continue
    }

    const fileTool = normalizeTool(tool)
    if (!fileTool || !isCompleted(row.status)) continue
    const filePath = str(row.input_path) ?? str(row.input_file_path)
    addFileTouch(fileTouches, {
      key: `file:${callId}:${fileTool}:${filePath ?? str(row.command) ?? ''}`,
      timestamp,
      sessionId,
      tool: fileTool,
      filePath,
      workdir: str(row.workdir),
      command: str(row.command)
    })
  }
}

function readV1Parts(
  db: DatabaseSync,
  activations: Map<string, RawActivation>,
  fileTouches: Map<string, RawFileTouch>
): void {
  const rows = db
    .prepare(
      `SELECT
         rowid AS rowid,
         session_id AS session_id,
         time_created AS time_created,
         json_extract(data, '$.tool') AS tool,
         json_extract(data, '$.callID') AS call_id,
         json_extract(data, '$.state.status') AS status,
         json_extract(data, '$.state.input.id') AS input_id,
         json_extract(data, '$.state.input.name') AS input_name,
         json_extract(data, '$.state.metadata.directory') AS directory,
         json_extract(data, '$.state.input.path') AS input_path,
         json_extract(data, '$.state.input.filePath') AS input_file_path,
         json_extract(data, '$.state.input.workdir') AS workdir,
         json_extract(data, '$.state.input.command') AS command
       FROM part
       WHERE json_extract(data, '$.type') = 'tool'
         AND json_valid(data)`
    )
    .all() as Array<Record<string, unknown>>

  for (const row of rows) {
    const sessionId = str(row.session_id)
    if (!sessionId) continue
    const timestamp = num(row.time_created) ?? nowMs()
    const callId = str(row.call_id) ?? `row:${String(row.rowid)}`
    const tool = str(row.tool)
    if (!tool) continue

    if (tool === 'skill') {
      if (!isCompleted(row.status)) continue
      const skillId = str(row.input_id) ?? str(row.input_name)
      if (!skillId) continue
      addActivation(activations, {
        key: `model:${callId}`,
        skillId,
        skillName: str(row.input_name),
        directory: str(row.directory),
        source: 'model',
        timestamp,
        sessionId
      })
      continue
    }

    const fileTool = normalizeTool(tool)
    if (!fileTool || !isCompleted(row.status)) continue
    const filePath = str(row.input_path) ?? str(row.input_file_path)
    addFileTouch(fileTouches, {
      key: `file:${callId}:${fileTool}:${filePath ?? str(row.command) ?? ''}`,
      timestamp,
      sessionId,
      tool: fileTool,
      filePath,
      workdir: str(row.workdir),
      command: str(row.command)
    })
  }
}

function readV2UserMentions(
  db: DatabaseSync,
  activations: Map<string, RawActivation>,
  warnings: string[]
): void {
  try {
    const rows = db
      .prepare(
        `SELECT
           m.id AS message_id,
           m.session_id AS session_id,
           m.time_created AS time_created,
           json_extract(j.value, '$.id') AS skill_id,
           json_extract(j.value, '$.name') AS skill_name
         FROM session_message m, json_each(m.data, '$.skills') j
         WHERE m.type = 'user'
           AND json_valid(m.data)`
      )
      .all() as Array<Record<string, unknown>>

    for (const row of rows) {
      const skillId = str(row.skill_id)
      if (!skillId) continue
      const timestamp = num(row.time_created) ?? nowMs()
      const sessionId = str(row.session_id) ?? ''
      addActivation(activations, {
        key: `user:${skillId}:${timestamp}`,
        skillId,
        skillName: str(row.skill_name),
        source: 'user',
        timestamp,
        sessionId
      })
    }
  } catch (error) {
    warnings.push(`读取用户 @ 技能记录失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

function readV2SkillMessages(
  db: DatabaseSync,
  activations: Map<string, RawActivation>,
  warnings: string[]
): void {
  try {
    const rows = db
      .prepare(
        `SELECT
           id AS message_id,
           session_id AS session_id,
           time_created AS time_created,
           json_extract(data, '$.skill') AS skill_id,
           json_extract(data, '$.name') AS skill_name
         FROM session_message
         WHERE type = 'skill'
           AND json_valid(data)`
      )
      .all() as Array<Record<string, unknown>>

    for (const row of rows) {
      const skillId = str(row.skill_id)
      if (!skillId) continue
      const timestamp = num(row.time_created) ?? nowMs()
      addActivation(activations, {
        key: `message:${skillId}:${timestamp}`,
        skillId,
        skillName: str(row.skill_name),
        source: 'message',
        timestamp,
        sessionId: str(row.session_id) ?? ''
      })
    }
  } catch (error) {
    warnings.push(`读取技能激活消息失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

function readSessionTable(
  db: DatabaseSync,
  table: 'session' | 'session_v2',
  sessions: Map<string, RawSession>,
  overwrite: boolean
): void {
  const rows = db
    .prepare(`SELECT id, parent_id, directory, project_id FROM ${table}`)
    .all() as Array<Record<string, unknown>>
  for (const row of rows) {
    const id = str(row.id)
    if (!id) continue
    if (!overwrite && sessions.has(id)) continue
    sessions.set(id, {
      id,
      parentId: str(row.parent_id),
      directory: str(row.directory),
      projectId: str(row.project_id)
    })
  }
}

function readSessions(db: DatabaseSync, tables: Set<string>): Map<string, RawSession> {
  const sessions = new Map<string, RawSession>()
  if (tables.has('session_v2')) {
    try {
      readSessionTable(db, 'session_v2', sessions, true)
    } catch {
      // Older builds may not expose session_v2.
    }
  }
  if (tables.has('session')) {
    try {
      readSessionTable(db, 'session', sessions, false)
    } catch {
      // Older builds may lack one of the optional columns.
    }
  }
  return sessions
}

function readOpencodeProjects(db: DatabaseSync): Map<string, string> {
  const projects = new Map<string, string>()
  try {
    const rows = db
      .prepare('SELECT id, worktree FROM project')
      .all() as Array<Record<string, unknown>>
    for (const row of rows) {
      const id = str(row.id)
      const worktree = str(row.worktree)
      if (id && worktree) projects.set(id, worktree)
    }
  } catch {
    // The project table is optional for older databases.
  }
  return projects
}

export function clearUsageCache(): void {
  rawCache = null
  indexCache = null
  directoryCache.clear()
}

async function readRawUsage(query: UsageQuery): Promise<RawResult> {
  const dbInfo = await findOpencodeDb(query.dbPath)
  if (!dbInfo.path) {
    return {
      available: false,
      reason: 'not-found',
      message: '未找到 OpenCode 会话数据库',
      warnings: dbInfo.error ? [dbInfo.error] : []
    }
  }

  const useCache = !query.force && (!query.dbPath || query.dbPath === dbInfo.path)
  if (useCache && rawCache && rawCache.expiresAt > nowMs()) {
    return { available: true, data: rawCache.data }
  }

  let db: DatabaseSync | undefined
  try {
    db = await openDatabase(dbInfo.path)
    const tables = tableNames(db)
    const schemaError = validateOpencodeSchema(db, tables)
    if (schemaError) {
      return {
        available: false,
        reason: 'unsupported',
        message: schemaError,
        dbPath: dbInfo.path,
        warnings: []
      }
    }

    const warnings: string[] = []
    const sessions = readSessions(db, tables)
    const opencodeProjects = readOpencodeProjects(db)
    const activations = new Map<string, RawActivation>()
    const fileTouches = new Map<string, RawFileTouch>()

    if (tables.has('session_part')) {
      try {
        readV2Parts(db, activations, fileTouches)
      } catch (error) {
        warnings.push(`读取 V2 工具记录失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (tables.has('part')) {
      try {
        readV1Parts(db, activations, fileTouches)
      } catch (error) {
        warnings.push(`读取旧版工具记录失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (tables.has('session_message')) {
      readV2UserMentions(db, activations, warnings)
      readV2SkillMessages(db, activations, warnings)
    }

    const data: RawUsageData = {
      dbPath: dbInfo.path,
      scannedAt: nowMs(),
      sessions,
      opencodeProjects,
      activations: [...activations.values()],
      fileTouches: [...fileTouches.values()],
      warnings
    }
    rawCache = { data, expiresAt: nowMs() + CACHE_TTL }
    return { available: true, data }
  } catch (error) {
    return {
      available: false,
      reason: 'error',
      message: `读取 OpenCode 会话数据库失败：${error instanceof Error ? error.message : String(error)}`,
      dbPath: dbInfo.path,
      warnings: []
    }
  } finally {
    db?.close()
  }
}

function addSyntheticRef(byId: Map<string, SkillRef>, id: string, name?: string): SkillRef {
  let ref = byId.get(id)
  if (!ref) {
    ref = { id, name: name || id, matched: false }
    byId.set(id, ref)
  } else if (!ref.name && name) {
    ref.name = name
  }
  return ref
}

function buildSkillIndex(skills: SkillSummary[], raw: RawUsageData): SkillIndex {
  const byId = new Map<string, SkillRef>()
  const baseDirs: Array<{ dir: string; ref: SkillRef }> = []
  const flatFiles = new Map<string, SkillRef>()

  const ordered = [...skills].sort((a, b) => Number(a.shadowed) - Number(b.shadowed))
  for (const skill of ordered) {
    const existing = byId.get(skill.id)
    if (existing?.matched) continue
    const ref: SkillRef = {
      id: skill.id,
      name: skill.name || skill.id,
      key: skill.key,
      scope: skill.scope,
      matched: true
    }
    const skillPath = skill.skillFilePath
    if (skillPath && path.isAbsolute(skillPath)) {
      if (skill.flat) {
        ref.flatFile = path.normalize(skillPath)
      } else {
        ref.baseDir = path.dirname(path.normalize(skillPath))
      }
    }
    byId.set(skill.id, ref)
    if (ref.flatFile) flatFiles.set(pathKey(ref.flatFile), ref)
    if (ref.baseDir) baseDirs.push({ dir: ref.baseDir, ref })
  }

  for (const activation of raw.activations) {
    const ref = addSyntheticRef(byId, activation.skillId, activation.skillName)
    if (!ref.matched && !ref.scope && activation.directory?.startsWith('skill://')) {
      ref.scope = 'builtin'
    }
    if (
      !ref.matched &&
      !ref.baseDir &&
      activation.directory &&
      !activation.directory.startsWith('skill://') &&
      path.isAbsolute(activation.directory)
    ) {
      ref.baseDir = path.normalize(activation.directory)
      baseDirs.push({ dir: ref.baseDir, ref })
    }
  }

  baseDirs.sort((a, b) => pathKey(b.dir).length - pathKey(a.dir).length)
  return { byId, baseDirs, flatFiles }
}

async function getSkillIndex(raw: RawUsageData, context: UsageContext): Promise<SkillIndex> {
  if (
    !context.skills &&
    indexCache &&
    indexCache.scannedAt === raw.scannedAt &&
    indexCache.expiresAt > nowMs()
  ) {
    return indexCache.index
  }
  let skills = context.skills
  if (!skills) {
    try {
      skills = (await scanSkills({ includeBuiltins: true, queryOpencode: false })).skills
    } catch {
      skills = []
    }
  }
  const index = buildSkillIndex(skills ?? [], raw)
  if (!context.skills) indexCache = { index, expiresAt: nowMs() + CACHE_TTL, scannedAt: raw.scannedAt }
  return index
}

function rawSessionKey(sourceId: number | undefined, sessionId: string): string {
  return sourceId === undefined ? sessionId : `${sourceId}\u0000${sessionId}`
}

function getRawSession(
  raw: RawUsageData,
  sourceId: number | undefined,
  sessionId: string | undefined
): RawSession | undefined {
  if (!sessionId) return undefined
  if (sourceId !== undefined) {
    const keyed = raw.sessions.get(rawSessionKey(sourceId, sessionId))
    if (keyed) return keyed
  }
  return raw.sessions.get(sessionId)
}

function sessionProjectId(
  session: RawSession | undefined,
  raw: RawUsageData,
  projects: UsageProject[],
  seen = new Set<string>()
): string | undefined {
  if (!session) return undefined
  const seenKey = rawSessionKey(session.sourceId, session.id)
  if (seen.has(seenKey)) return undefined
  seen.add(seenKey)
  if (session.storedProjectId) return session.storedProjectId

  const match = (directory?: string): string | undefined => {
    if (!directory) return undefined
    const directoryKey = pathKey(directory)
    let best: UsageProject | undefined
    for (const project of projects) {
      const projectKey = pathKey(project.path)
      if (directoryKey === projectKey || directoryKey.startsWith(`${projectKey}/`)) {
        if (!best || pathKey(project.path).length > pathKey(best.path).length) best = project
      }
    }
    return best?.id
  }

  const direct = match(session.directory)
  if (direct) return direct
  const opencodeWorktree = session.projectId ? raw.opencodeProjects.get(session.projectId) : undefined
  const fromOpencode = match(opencodeWorktree)
  if (fromOpencode) return fromOpencode
  if (session.parentId) {
    return sessionProjectId(getRawSession(raw, session.sourceId, session.parentId), raw, projects, seen)
  }
  return undefined
}

function findBaseDir(target: string, index: SkillIndex): { ref: SkillRef; baseDir: string } | undefined {
  for (const item of index.baseDirs) {
    if (isSubPath(item.dir, target)) return { ref: item.ref, baseDir: item.dir }
  }
  return undefined
}

function mapFileToSkill(
  target: string,
  index: SkillIndex,
  approximate: boolean
): ResolvedFileTouch[] {
  const normalized = path.normalize(target)
  const flat = index.flatFiles.get(pathKey(normalized))
  if (flat) {
    return [{ skillId: flat.id, filePath: path.basename(normalized), kind: 'file', approximate }]
  }

  const base = findBaseDir(normalized, index)
  if (!base) return []
  const relative = displayPath(path.relative(base.baseDir, normalized)) || '.'
  const directory = isDirectoryCached(normalized)
  return [
    {
      skillId: base.ref.id,
      filePath: directory && relative !== '.' ? `${relative}/` : relative,
      kind: directory ? 'directory' : 'file',
      approximate
    }
  ]
}

function tokenize(command: string): string[] {
  const tokens: string[] = []
  const pattern = /"([^"]*)"|'([^']*)'|`([^`]*)`|([^\s"'`]+)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(command)) && tokens.length < MAX_SHELL_TOKENS) {
    const token = match[1] ?? match[2] ?? match[3] ?? match[4] ?? ''
    if (token) tokens.push(token)
  }
  return tokens
}

function shellFiles(touch: RawFileTouch, raw: RawUsageData, index: SkillIndex): ResolvedFileTouch[] {
  const command = touch.command?.trim()
  if (!command) return []
  const session = getRawSession(raw, touch.sourceId, touch.sessionId)
  const workdir = touch.workdir && path.isAbsolute(touch.workdir) ? touch.workdir : session?.directory
  if (!workdir) return []

  const results: ResolvedFileTouch[] = []
  const seen = new Set<string>()
  for (const token of tokenize(command)) {
    const cleaned = token
      .replace(/^[("'`]+/, '')
      .replace(/[)"'`,;|&]+$/, '')
      .trim()
    if (!cleaned || cleaned.startsWith('-') || cleaned.startsWith('$') || cleaned.startsWith('%')) continue
    if (/^[a-z]+=/i.test(cleaned) && !cleaned.includes('/') && !cleaned.includes('\\')) continue
    if (!cleaned.includes('/') && !cleaned.includes('\\') && !/\.(?:py|js|mjs|cjs|ts|tsx|ps1|sh|bash|rb|go|rs|java|md)$/i.test(cleaned)) {
      continue
    }
    const resolved = path.isAbsolute(cleaned) ? path.normalize(cleaned) : path.resolve(workdir, cleaned)
    if (isDirectoryCached(resolved)) continue
    const mapped = mapFileToSkill(resolved, index, true)
    for (const item of mapped) {
      const key = `${item.skillId}:${item.filePath}`
      if (!seen.has(key)) {
        seen.add(key)
        results.push(item)
      }
    }
  }
  return results
}

function resolveFileTouch(
  touch: RawFileTouch,
  raw: RawUsageData,
  index: SkillIndex
): ResolvedFileTouch[] {
  if (touch.tool === 'shell') return shellFiles(touch, raw, index)

  const session = getRawSession(raw, touch.sourceId, touch.sessionId)
  const workdir = touch.workdir && path.isAbsolute(touch.workdir) ? touch.workdir : session?.directory
  let target = touch.filePath
  if (!target && (touch.tool === 'grep' || touch.tool === 'glob')) target = workdir
  if (!target) return []
  if (target.startsWith('skill://')) return []
  const resolved = path.isAbsolute(target) ? path.normalize(target) : path.resolve(workdir ?? process.cwd(), target)
  return mapFileToSkill(resolved, index, false)
}

function emptyRange(days: number): UsageRange {
  return { days, to: nowMs(), ...(days > 0 ? { from: nowMs() - days * 86_400_000 } : {}) }
}

function emptyTotals(): UsageOverview['totals'] {
  return {
    calls: 0,
    useEpisodes: 0,
    modelCalls: 0,
    userMentions: 0,
    otherCalls: 0,
    fileTouches: 0,
    maintenanceEpisodes: 0,
    skillsUsed: 0
  }
}

function failureOverview(failure: UsageFailure, days: number): UsageOverview {
  return {
    available: false,
    reason: failure.reason,
    message: failure.message,
    ...(failure.dbPath ? { dbPath: failure.dbPath } : {}),
    scannedAt: nowMs(),
    range: emptyRange(days),
    totals: emptyTotals(),
    skills: [],
    warnings: failure.warnings
  }
}

function incrementTool(files: UsageFileStats, tool: UsageFileTool): void {
  files.tools[tool] = (files.tools[tool] ?? 0) + 1
}

function aggregate(
  raw: RawUsageData,
  index: SkillIndex,
  projects: UsageProject[],
  query: UsageQuery
): UsageOverview {
  const days = Math.max(0, Math.floor(query.days ?? 0))
  const range = emptyRange(days)
  const cutoff = range.from ?? 0
  const projectNames = new Map(projects.map((project) => [project.id, project.name]))
  const projectCache = new Map<string, string | undefined>()

  const stats = new Map<string, SkillUsageStats>()
  const fileStats = new Map<string, Map<string, UsageFileStats>>()
  const ensure = (skillId: string): SkillUsageStats => {
    const existing = stats.get(skillId)
    if (existing) return existing
    const ref = index.byId.get(skillId)
    const next: SkillUsageStats = {
      skillId,
      skillKey: ref?.key,
      name: ref?.name ?? skillId,
      scope: ref?.scope,
      matched: Boolean(ref?.matched),
      calls: 0,
      useEpisodes: 0,
      modelCalls: 0,
      userMentions: 0,
      otherCalls: 0,
      fileTouches: 0,
      maintenanceEpisodes: 0,
      files: [],
      projects: []
    }
    stats.set(skillId, next)
    fileStats.set(skillId, new Map())
    return next
  }

  const projectCounts = new Map<string, Map<string, number>>()
  const projectFor = (
    sessionId: string,
    sourceId: number | undefined,
    storedProjectId?: string
  ): string | undefined => {
    const cacheKey = rawSessionKey(sourceId, sessionId)
    if (projectCache.has(cacheKey)) return projectCache.get(cacheKey)
    // 扫描阶段写入的 project_id 是历史事实，优先保留；绝不用当前项目路径重算覆盖。
    let value = storedProjectId
    if (!value) {
      const session = getRawSession(raw, sourceId, sessionId)
      value = session?.storedProjectId
    }
    if (!value) {
      const session = getRawSession(raw, sourceId, sessionId)
      value = session ? sessionProjectId(session, raw, projects) : undefined
    }
    projectCache.set(cacheKey, value)
    return value
  }

  for (const activation of raw.activations) {
    if (activation.timestamp < cutoff) continue
    const projectId = projectFor(activation.sessionId, activation.sourceId, activation.projectId)
    if (query.projectId && projectId !== query.projectId) continue
    if (query.skillId && activation.skillId !== query.skillId) continue
    const item = ensure(activation.skillId)
    item.calls += 1
    if (activation.source === 'model') item.modelCalls += 1
    else if (activation.source === 'user') item.userMentions += 1
    else item.otherCalls += 1
    if (!item.lastUsedAt || activation.timestamp > item.lastUsedAt) item.lastUsedAt = activation.timestamp
    const key = projectId ?? '__none__'
    const counts = projectCounts.get(activation.skillId) ?? new Map<string, number>()
    counts.set(key, (counts.get(key) ?? 0) + 1)
    projectCounts.set(activation.skillId, counts)
  }

  for (const touch of raw.fileTouches) {
    if (touch.timestamp < cutoff) continue
    const projectId = projectFor(touch.sessionId, touch.sourceId, touch.projectId)
    if (query.projectId && projectId !== query.projectId) continue
    const resolvedTouches = touch.resolved?.length ? touch.resolved : resolveFileTouch(touch, raw, index)
    for (const resolved of resolvedTouches) {
      if (query.skillId && resolved.skillId !== query.skillId) continue
      const item = ensure(resolved.skillId)
      item.fileTouches += 1
      const byPath = fileStats.get(resolved.skillId) ?? new Map<string, UsageFileStats>()
      const key = `${resolved.kind}:${resolved.filePath}`
      const existing = byPath.get(key)
      if (existing) {
        existing.count += 1
        incrementTool(existing, touch.tool)
        if (!existing.lastUsedAt || touch.timestamp > existing.lastUsedAt) existing.lastUsedAt = touch.timestamp
        existing.approximate = Boolean(existing.approximate || resolved.approximate)
      } else {
        const entry: UsageFileStats = {
          path: resolved.filePath,
          kind: resolved.kind,
          count: 1,
          tools: { [touch.tool]: 1 },
          lastUsedAt: touch.timestamp,
          ...(resolved.approximate ? { approximate: true } : {})
        }
        byPath.set(key, entry)
      }
      fileStats.set(resolved.skillId, byPath)
    }
  }

  for (const item of stats.values()) {
    item.files = [...(fileStats.get(item.skillId)?.values() ?? [])].sort(
      (a, b) => b.count - a.count || a.path.localeCompare(b.path)
    )
    if (!item.lastUsedAt) {
      const fileTimes = item.files.map((file) => file.lastUsedAt ?? 0)
      if (fileTimes.length) item.lastUsedAt = Math.max(...fileTimes)
    }
    const counts = projectCounts.get(item.skillId)
    item.projects = counts
      ? [...counts.entries()]
          .map(([id, count]) => ({
            projectId: id === '__none__' ? undefined : id,
            name: id === '__none__' ? '未匹配项目' : (projectNames.get(id) ?? id),
            calls: count
          }))
          .sort((a, b) => b.calls - a.calls)
      : []
  }

  const skills = [...stats.values()].sort(
    (a, b) =>
      Number(b.matched) - Number(a.matched) ||
      b.calls - a.calls ||
      b.fileTouches - a.fileTouches ||
      a.name.localeCompare(b.name, 'zh-CN')
  )

  const totals = emptyTotals()
  for (const item of skills) {
    totals.calls += item.calls
    totals.modelCalls += item.modelCalls
    totals.userMentions += item.userMentions
    totals.otherCalls += item.otherCalls
    totals.fileTouches += item.fileTouches
    if (item.calls > 0) totals.skillsUsed += 1
    if (item.lastUsedAt && (!totals.lastUsedAt || item.lastUsedAt > totals.lastUsedAt)) {
      totals.lastUsedAt = item.lastUsedAt
    }
  }

  return {
    available: true,
    dbPath: raw.dbPath,
    scannedAt: raw.scannedAt,
    range,
    totals,
    skills,
    warnings: raw.warnings
  }
}

async function loadProjects(context: UsageContext): Promise<UsageProject[]> {
  if (context.projects) return context.projects
  try {
    const projects = await listProjects()
    return projects.map((project) => ({ id: project.id, name: project.name, path: project.path }))
  } catch {
    return []
  }
}

export async function getUsageOverview(
  query: UsageQuery = {},
  context: UsageContext = {}
): Promise<UsageOverview> {
  const days = Math.max(0, Math.floor(query.days ?? 0))
  if (context.enabled === false) {
    return failureOverview(
      {
        available: false,
        reason: 'disabled',
        message: '用量统计已在设置中关闭',
        warnings: []
      },
      days
    )
  }

  const raw = await readRawUsage(query)
  if (!raw.available) return failureOverview(raw, days)

  return getUsageOverviewFromRaw(raw.data, query, context)
}

export async function getUsageOverviewFromRaw(
  raw: RawUsageData,
  query: UsageQuery = {},
  context: UsageContext = {}
): Promise<UsageOverview> {
  const days = Math.max(0, Math.floor(query.days ?? 0))
  const [index, projects] = await Promise.all([getSkillIndex(raw, context), loadProjects(context)])
  return aggregate(raw, index, projects, { ...query, days })
}

export async function getSkillUsage(
  skillId: string,
  query: UsageQuery = {},
  context: UsageContext = {}
): Promise<SkillUsageResult> {
  const overview = await getUsageOverview({ ...query, skillId }, context)
  return {
    available: overview.available,
    reason: overview.reason,
    message: overview.message,
    dbPath: overview.dbPath,
    scannedAt: overview.scannedAt,
    range: overview.range,
    skill: overview.skills.find((skill) => skill.skillId === skillId),
    warnings: overview.warnings
  }
}

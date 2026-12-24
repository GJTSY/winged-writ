import { execFile, spawn } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import type { OpencodeStatus } from '../shared/types.js'
import { getAppDb } from './db.js'
import { pathExists } from './fs-utils.js'

const execFileAsync = promisify(execFile)

export interface RegisteredSkill {
  id: string
  name: string
  description?: string
  autoinvoke?: boolean
  path: string
  builtin: boolean
}

interface CacheEntry<T> {
  value: T
  at: number
}

const CACHE_MS = 5000
let binCache: CacheEntry<string | null> | undefined
let statusCache: CacheEntry<OpencodeStatus> | undefined

function quoteWinArg(value: string): string {
  if (!/[\s"^&|<>()%!]/.test(value)) return value
  return `"${value.replace(/"/g, '\\"')}"`
}

async function whereOpencode(): Promise<string | null> {
  const command = process.platform === 'win32' ? 'where.exe' : 'which'
  try {
    const { stdout } = await execFileAsync(command, ['opencode'], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 1024 * 1024
    })
    const first = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
    return first ?? null
  } catch {
    return null
  }
}

async function resolveExeFromCmd(cmdPath: string): Promise<string | null> {
  const dir = path.dirname(cmdPath)
  const candidates = [
    path.join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'),
    path.join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode')
  ]
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate
  }
  return null
}

async function resolveWindowsBin(detected: string): Promise<string | null> {
  const dir = path.dirname(detected)
  const siblingExe = path.join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
  const candidates: string[] = []
  if (await pathExists(siblingExe)) candidates.push(siblingExe)
  if (path.extname(detected)) {
    candidates.push(detected)
  } else {
    candidates.push(`${detected}.exe`, `${detected}.cmd`, `${detected}.bat`, detected)
  }
  for (const candidate of candidates) {
    if (!(await pathExists(candidate))) continue
    if (/\.(cmd|bat)$/i.test(candidate)) return (await resolveExeFromCmd(candidate)) ?? candidate
    if (/\.(exe|com)$/i.test(candidate)) return candidate
  }
  return null
}

export async function resolveOpencodeBin(force = false): Promise<string | null> {
  if (!force && binCache && Date.now() - binCache.at < CACHE_MS) return binCache.value
  let value: string | null = null
  if (process.env.WRIT_OPENCODE_BIN) {
    value = process.env.WRIT_OPENCODE_BIN
  } else {
    const detected = await whereOpencode()
    if (detected) {
      if (process.platform === 'win32') {
        value = (await resolveWindowsBin(detected)) ?? detected
      } else {
        value = detected
      }
    }
  }
  binCache = { value, at: Date.now() }
  return value
}

function runCommand(bin: string, args: string[], timeout: number, cwd?: string): Promise<string> {
  const useShell = /\.(cmd|bat)$/i.test(bin)
  const command = useShell ? process.env.ComSpec || 'cmd.exe' : bin
  const commandArgs = useShell
    ? ['/d', '/s', '/c', [quoteWinArg(bin), ...args.map(quoteWinArg)].join(' ')]
    : args
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`OpenCode command timed out after ${timeout}ms`))
    }, timeout)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      if (stdout.length > 32 * 1024 * 1024) child.kill()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 4 * 1024 * 1024) child.kill()
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) {
        resolve(stdout)
        return
      }
      const error = new Error(`OpenCode exited with code ${code}`) as Error & {
        stdout?: string
        stderr?: string
      }
      error.stdout = stdout
      error.stderr = stderr
      reject(error)
    })
  })
}

export async function runOpencode(
  args: string[],
  timeout = 20000,
  options: { cwd?: string } = {}
): Promise<string> {
  const bin = await resolveOpencodeBin()
  if (!bin) throw new Error('OpenCode executable not found')
  try {
    return await runCommand(bin, args, timeout, options.cwd)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const stderr = (error as { stderr?: string }).stderr?.trim()
    const stdout = (error as { stdout?: string }).stdout?.trim()
    const detail = stderr || stdout
    throw new Error(`OpenCode command failed: ${message}${detail ? `\n${detail}` : ''}`)
  }
}

export async function getOpencodeStatus(force = false): Promise<OpencodeStatus> {
  if (!force && statusCache && Date.now() - statusCache.at < CACHE_MS) return statusCache.value
  const bin = await resolveOpencodeBin(force)
  if (!bin) {
    const status: OpencodeStatus = {
      installed: false,
      serviceRunning: false,
      error: '未找到 opencode 可执行文件'
    }
    statusCache = { value: status, at: Date.now() }
    await cacheOpencodeStatus(status)
    return status
  }

  let version: string | undefined
  try {
    const output = await runCommand(bin, ['--version'], 8000)
    version = output.trim().split(/\r?\n/)[0]
  } catch {
    version = undefined
  }

  let serviceRunning = false
  let serviceUrl: string | undefined
  let serviceError: string | undefined
  try {
    const output = await runCommand(bin, ['service', 'status'], 8000)
    serviceUrl = output.match(/https?:\/\/[^\s]+/)?.[0]
    serviceRunning = Boolean(serviceUrl)
  } catch (error) {
    serviceError = error instanceof Error ? error.message : String(error)
  }

  const status: OpencodeStatus = {
    installed: true,
    version,
    serviceRunning,
    serviceUrl,
    binPath: bin,
    error: serviceRunning ? undefined : serviceError
  }
  statusCache = { value: status, at: Date.now() }
  await cacheOpencodeStatus(status)
  return status
}

async function cacheOpencodeStatus(status: OpencodeStatus): Promise<void> {
  try {
    const db = await getAppDb()
    db.prepare(
      `INSERT INTO meta (key, value, updated_at) VALUES ('opencode.status', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(JSON.stringify(status), Date.now())
  } catch {
    // Status caching is best effort.
  }
}

export interface OpencodeServiceProcessInfo {
  kind: 'running' | 'not-running' | 'unknown'
  pid?: number
  startedAt?: number
  url?: string
}

interface ServiceProcessCache {
  value: OpencodeServiceProcessInfo
  at: number
}

let serviceProcessCache: ServiceProcessCache | undefined
let serviceProcessRefresh: Promise<OpencodeServiceProcessInfo> | undefined
const SERVICE_PROCESS_CACHE_MS = 30_000
const SERVICE_PROCESS_FAILURE_CACHE_MS = 60_000

export function parseWindowsServiceProcessOutput(stdout: string): { pid: number; startedAt: number } | null {
  const line = stdout
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.startsWith('{'))
  if (!line) return null
  try {
    const parsed = JSON.parse(line) as { pid?: unknown; startedAt?: unknown }
    const pid = Number(parsed.pid)
    const startedAt = Number(parsed.startedAt)
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(startedAt) || startedAt <= 0) return null
    return { pid, startedAt }
  } catch {
    return null
  }
}

export function parseOpencodeServiceStatusOutput(output: string): string | undefined {
  return output.match(/https?:\/\/[^\s]+/)?.[0]
}

async function resolveWindowsPowerShell(): Promise<string> {
  const root = process.env.SystemRoot || process.env.windir
  if (root) {
    for (const candidate of [
      path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      path.join(root, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    ]) {
      if (await pathExists(candidate)) return candidate
    }
  }
  return 'powershell.exe'
}

async function queryWindowsServiceProcess(port: number | undefined): Promise<{ pid: number; startedAt: number } | null> {
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$ProgressPreference = 'SilentlyContinue'",
    port ? `$port = ${Math.floor(port)}` : '$port = 0',
    '$proc = $null',
    'if ($port -gt 0) {',
    '  $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1',
    '  if ($conn) { $proc = Get-CimInstance Win32_Process -Filter ("ProcessId = " + [int]$conn.OwningProcess) -ErrorAction SilentlyContinue }',
    '}',
    'if (-not $proc) {',
    '  $proc = Get-CimInstance Win32_Process -Filter "Name = \'opencode.exe\'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match "serve\\s+--service" } | Select-Object -First 1',
    '}',
    'if ($proc) {',
    '  $start = $null',
    '  try { $start = [int64]([DateTimeOffset]$proc.CreationDate).ToUnixTimeMilliseconds() } catch { }',
    '  if ($null -ne $start) { Write-Output (@{ pid = [int]$proc.ProcessId; startedAt = $start } | ConvertTo-Json -Compress) }',
    '}'
  ].join('\n')
  try {
    const exe = await resolveWindowsPowerShell()
    const { stdout } = await execFileAsync(
      exe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 4000, maxBuffer: 1024 * 1024 }
    )
    return parseWindowsServiceProcessOutput(stdout)
  } catch {
    return null
  }
}

/**
 * 查找当前活跃的 OpenCode 共享服务进程（PID/启动时间），用于判断已安装插件是否已加载。
 * 无法确认（找不到 CLI、命令失败/超时、平台不支持）时返回 unknown，由调用方保守处理。
 */
export async function getOpencodeServiceProcessInfo(force = false): Promise<OpencodeServiceProcessInfo> {
  if (!force && serviceProcessCache) {
    const ttl =
      serviceProcessCache.value.kind === 'unknown'
        ? SERVICE_PROCESS_FAILURE_CACHE_MS
        : SERVICE_PROCESS_CACHE_MS
    if (Date.now() - serviceProcessCache.at < ttl) return serviceProcessCache.value
  }
  if (!force && serviceProcessRefresh) return serviceProcessRefresh
  const compute = async (): Promise<OpencodeServiceProcessInfo> => {
    const bin = await resolveOpencodeBin(force)
    if (!bin) return { kind: 'unknown' }
    let output: string
    try {
      output = await runCommand(bin, ['service', 'status'], 5000)
    } catch {
      // 命令超时/非零退出无法证明服务未运行，必须保守归为 unknown。
      return { kind: 'unknown' }
    }
    const serviceUrl = parseOpencodeServiceStatusOutput(output)
    if (!serviceUrl) return { kind: 'not-running' }
    if (process.platform === 'win32') {
      let port: number | undefined
      try {
        const parsed = new URL(serviceUrl)
        if (parsed.port) port = Number(parsed.port)
        else if (parsed.protocol === 'https:') port = 443
        else port = 80
      } catch {
        port = undefined
      }
      const processInfo = await queryWindowsServiceProcess(port)
      return processInfo
        ? { kind: 'running', pid: processInfo.pid, startedAt: processInfo.startedAt, url: serviceUrl }
        : { kind: 'unknown', url: serviceUrl }
    }
    return { kind: 'unknown', url: serviceUrl }
  }
  const promise = compute()
  serviceProcessRefresh = promise
  try {
    const result = await promise
    serviceProcessCache = { value: result, at: Date.now() }
    return result
  } finally {
    if (serviceProcessRefresh === promise) serviceProcessRefresh = undefined
  }
}

export function resetOpencodeServiceProcessCacheForTests(): void {
  serviceProcessCache = undefined
  serviceProcessRefresh = undefined
}

export async function getCachedOpencodeStatus(): Promise<OpencodeStatus | null> {
  try {
    const db = await getAppDb()
    const row = db.prepare("SELECT value FROM meta WHERE key = 'opencode.status'").get() as
      | { value?: string }
      | undefined
    if (!row?.value) return null
    return JSON.parse(row.value) as OpencodeStatus
  } catch {
    return null
  }
}

export interface OpencodePluginRaw {
  id?: string
  source?: {
    type?: string
    target?: string
    version?: string
    path?: string
  }
  features?: Record<string, boolean>
  state?: { status?: string; error?: string; ref?: string }
}

export interface OpencodeMcpServerRaw {
  name: string
  status: string
  title?: string
  error?: string
  available?: boolean
  stale?: boolean
}

export function parseOpencodeApiData<T>(output: string): T[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    throw new Error('OpenCode API 返回无法解析的 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { data?: unknown }).data)) {
    throw new Error('OpenCode API 返回格式不正确：缺少 data 数组')
  }
  return (parsed as { data: T[] }).data
}

export function opencodeLocationApiPath(pathname: string, directory: string): string {
  return `${pathname}?location%5Bdirectory%5D=${encodeURIComponent(directory)}`
}

export async function listRegisteredSkills(projectPath: string): Promise<RegisteredSkill[]> {
  const output = await runOpencode(
    ['api', 'get', opencodeLocationApiPath('/api/skill', projectPath)],
    30000,
    { cwd: projectPath }
  )
  let parsed: { data?: Array<{ id?: string; name?: string; description?: string; autoinvoke?: boolean; path?: string }> }
  try {
    parsed = JSON.parse(output) as typeof parsed
  } catch {
    throw new Error('OpenCode 技能目录返回无法解析的 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.data)) {
    throw new Error('OpenCode 技能目录返回格式不正确：缺少 data 数组')
  }
  return parsed.data
    .filter((item) => typeof item.id === 'string' && item.id)
    .map((item) => ({
      id: item.id!,
      name: item.name || item.id!,
      description: item.description,
      autoinvoke: item.autoinvoke,
      path: item.path || '',
      builtin: (item.path || '').startsWith('skill://')
    }))
}

export async function listOpencodePlugins(projectPath: string): Promise<OpencodePluginRaw[]> {
  const output = await runOpencode(
    ['api', 'get', opencodeLocationApiPath('/api/plugin', projectPath)],
    30000,
    { cwd: projectPath }
  )
  return parseOpencodeApiData<OpencodePluginRaw>(output)
}

export async function listOpencodeMcpServers(projectPath: string): Promise<OpencodeMcpServerRaw[]> {
  const output = await runOpencode(
    ['api', 'get', opencodeLocationApiPath('/api/mcp', projectPath)],
    30000,
    { cwd: projectPath }
  )
  return parseOpencodeApiData<Record<string, unknown>>(output)
    .filter((item) => typeof item?.name === 'string')
    .map((item) => ({
      name: String(item.name),
      status: typeof item.status === 'string' ? item.status : 'unknown',
      title: typeof item.title === 'string' ? item.title : undefined,
      error: typeof item.error === 'string' ? item.error : undefined
    }))
}

export async function reloadOpencode(): Promise<void> {
  await runOpencode(['reload'], 20000)
  statusCache = undefined
}

export function invalidateOpencodeServiceProcessCache(): void {
  serviceProcessCache = undefined
}

export async function restartOpencodeService(): Promise<{ ok: boolean; output?: string; error?: string }> {
  try {
    const output = await runOpencode(['service', 'restart'], 30000)
    statusCache = undefined
    invalidateOpencodeServiceProcessCache()
    return { ok: true, output: output.trim() || undefined }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function parseModelSkillList(output: string): string[] | null {
  const texts: string[] = []
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const event = JSON.parse(trimmed) as { type?: string; part?: { type?: string; text?: string } }
      if (event.type === 'text' && event.part?.type === 'text' && event.part.text) {
        texts.push(event.part.text)
      }
    } catch {
      // Ignore non-JSON log lines.
    }
  }
  const text = texts.join('\n')
  if (!text.trim()) return null
  const arrayMatch = text.match(/\[[\s\S]*?\]/)
  if (arrayMatch) {
    try {
      const value = JSON.parse(arrayMatch[0]) as unknown
      if (Array.isArray(value)) {
        return value.filter((item): item is string => typeof item === 'string')
      }
    } catch {
      // Fall through to quoted IDs.
    }
  }
  const ids = [...text.matchAll(/["']([a-z0-9][a-z0-9-]*)["']/gi)].map((match) => match[1])
  return ids.length ? [...new Set(ids)] : null
}

export async function listVisibleSkillsWithModel(
  projectPath: string,
  model = process.env.WRIT_VERIFY_MODEL || 'opencode-go/hy4-flash-free'
): Promise<{ model: string; skillIds: string[]; raw: string }> {
  const output = await runOpencode(
    [
      'run',
      '--auto',
      '--model',
      model,
      '--format',
      'json',
      'Without calling any tools, output only a JSON array of the exact skill IDs currently visible to you in this session. Do not explain.'
    ],
    180000,
    { cwd: projectPath }
  )
  const skillIds = parseModelSkillList(output)
  if (!skillIds) {
    throw new Error('无法从免费模型返回中解析技能列表，请检查模型是否可用')
  }
  return { model, skillIds, raw: output }
}

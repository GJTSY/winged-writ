import {
  OPENCODE_SHARED_GROUP_ID,
  type AppProcessMetric,
  type ResourceAccess,
  type ResourceAttribution,
  type ResourceProcessCategory,
  type ResourceProcessInfo,
  type ResourceTotals,
  type SharedResourceGroup
} from '../shared/resources.js'

export interface RawCollectorProcess {
  pid: number
  parentPid: number | null
  name: string
  createdAtMs: number | null
  cpuMs: number | null
  workingSetBytes: number | null
  privateBytes: number | null
  commandLine: string | null
}

export interface RawCollectorVolume {
  id: string
  totalBytes: number
  freeBytes: number
}

export interface RawCollectorSample {
  version: number
  /** 采集样本开始时间（脚本时钟域，epoch ms）。 */
  collectedAtMs: number | null
  /** Get-Process 循环前后的中点时间（脚本时钟域，epoch ms），作为 CPU 差值锚点。 */
  cpuAtMs: number | null
  logicalProcessors: number
  memoryTotalBytes: number | null
  memoryFreeBytes: number | null
  memorySampledAtMs: number | null
  volumesSampledAtMs: number | null
  volumes: RawCollectorVolume[]
  processes: RawCollectorProcess[]
}

export interface ProcessCpuEntry {
  cpuMs: number
  atMs: number
}

export interface ProcessCpuResult {
  cpuByKey: Map<string, number | null>
  next: Map<string, ProcessCpuEntry>
  systemCpuPercent: number | null
}

export interface ProjectPathRef {
  id: string
  name?: string
  path: string
  exists?: boolean
}

export interface ProjectMatchResult {
  projectId: string | null
  ambiguous: boolean
}

export interface ResourceProcessLayerInput {
  processes: RawCollectorProcess[]
  cpuByKey: Map<string, number | null>
  electronProcesses: AppProcessMetric[]
  collectorPid: number | null
  projects: ProjectPathRef[]
}

export interface ResourceProcessLayer {
  appProcesses: AppProcessMetric[]
  appTotals: ResourceTotals
  processes: ResourceProcessInfo[]
  projectTotals: Record<string, ResourceTotals>
  sharedGroups: SharedResourceGroup[]
  unattributed: ResourceTotals
  limitedCount: number
  deniedCount: number
  ambiguousCount: number
}

interface TotalsAccumulator {
  processCount: number
  cpu: number
  hasCpu: boolean
  workingSet: number
  hasWorkingSet: boolean
  privateBytes: number
  hasPrivateBytes: boolean
  limitedCount: number
}

const MAX_COLLECTOR_PAYLOAD_CHARS = 8 * 1024 * 1024
const MAX_PROCESS_ROWS = 10000
const MAX_VOLUMES = 64
const MAX_COMMAND_LINE_CHARS = 65536

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function nonNegativeNumber(value: unknown): number | null {
  const number = finiteNumber(value)
  return number !== null && number >= 0 ? number : null
}

function positiveFiniteNumber(value: unknown): number | null {
  const number = finiteNumber(value)
  return number !== null && number > 0 ? number : null
}

function integerPid(value: unknown): number | null {
  const number = finiteNumber(value)
  if (number === null || !Number.isInteger(number) || number < 0) return null
  return number
}

function cleanString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  return value.length > maxLength ? value.slice(0, maxLength) : value
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

export function processKey(pid: number, createdAtMs: number | null): string {
  const bucket =
    createdAtMs !== null && Number.isFinite(createdAtMs) ? Math.round(createdAtMs / 1000) : 0
  return `${pid}:${bucket}`
}

/**
 * 解析采集器单行输出。输入是外部子进程数据，必须逐字段校验；
 * 命令行等原始字段只保留在核心内存中，不会直接进入快照。
 */
export function parseCollectorSample(text: string): RawCollectorSample {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('资源采集器返回了空数据')
  }
  if (text.length > MAX_COLLECTOR_PAYLOAD_CHARS) {
    throw new Error('资源采集器返回数据过大')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new Error('资源采集器返回了无法解析的数据')
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('资源采集器返回了无效数据')
  }
  const root = parsed as Record<string, unknown>
  if (root.v !== 1) {
    throw new Error('资源采集器协议版本不兼容')
  }
  if (!Array.isArray(root.procs)) {
    throw new Error('资源采集器返回了无效的进程列表')
  }

  const system = (root.sys && typeof root.sys === 'object' ? root.sys : {}) as Record<string, unknown>
  const rawVolumes = Array.isArray(system.vols) ? system.vols.slice(0, MAX_VOLUMES) : []
  const volumes: RawCollectorVolume[] = []
  for (const item of rawVolumes) {
    if (!item || typeof item !== 'object') continue
    const volume = item as Record<string, unknown>
    const id = cleanString(volume.id, 16)
    const totalBytes = nonNegativeNumber(volume.t)
    const freeBytes = nonNegativeNumber(volume.f)
    if (!id || totalBytes === null || freeBytes === null) continue
    volumes.push({ id, totalBytes, freeBytes })
  }

  const rawProcesses = root.procs.slice(0, MAX_PROCESS_ROWS)
  const processes: RawCollectorProcess[] = []
  for (const item of rawProcesses) {
    if (!item || typeof item !== 'object') continue
    const value = item as Record<string, unknown>
    const pid = integerPid(value.pid)
    if (pid === null) continue
    const name = cleanString(value.name, 200) ?? `PID ${pid}`
    const parentPid = integerPid(value.ppid)
    const createdAt = finiteNumber(value.created)
    const commandLine = cleanString(value.cmd, MAX_COMMAND_LINE_CHARS)
    processes.push({
      pid,
      parentPid,
      name,
      createdAtMs: createdAt !== null && createdAt > 0 ? createdAt : null,
      cpuMs: nonNegativeNumber(value.cpuMs),
      workingSetBytes: nonNegativeNumber(value.ws),
      privateBytes: nonNegativeNumber(value.priv),
      commandLine
    })
  }

  return {
    version: 1,
    collectedAtMs: positiveFiniteNumber(root.t),
    cpuAtMs: positiveFiniteNumber(root.cpuAtMs),
    logicalProcessors:
      finiteNumber(root.lp) !== null && (root.lp as number) >= 1 ? Math.floor(root.lp as number) : 1,
    memoryTotalBytes: nonNegativeNumber(system.mt),
    memoryFreeBytes: nonNegativeNumber(system.mf),
    memorySampledAtMs: positiveFiniteNumber(system.ms),
    volumesSampledAtMs: positiveFiniteNumber(system.vs),
    volumes,
    processes
  }
}

/**
 * CPU 差值锚点只能使用采集器脚本时间域：优先 cpuAtMs（Get-Process 读取中点），
 * 缺失/非法时回退样本开始时间 collectedAtMs；都无效时返回 null（本轮不计算 CPU）。
 * 绝不回退到主进程 performance.now()，避免与脚本时钟基线混算。
 */
export function resolveCollectorCpuAnchorMs(
  sample: Pick<RawCollectorSample, 'cpuAtMs' | 'collectedAtMs'>
): number | null {
  if (sample.cpuAtMs !== null && Number.isFinite(sample.cpuAtMs) && sample.cpuAtMs > 0) {
    return sample.cpuAtMs
  }
  if (sample.collectedAtMs !== null && Number.isFinite(sample.collectedAtMs) && sample.collectedAtMs > 0) {
    return sample.collectedAtMs
  }
  return null
}

/**
 * 进程 CPU 由相邻两次采样的累计 CPU 时间差计算，百分比以整机全部逻辑核心为 100%。
 * 第一帧没有基线，必须返回 null，不能用 0 冒充。
 */
export function computeProcessCpu(
  processes: RawCollectorProcess[],
  previous: Map<string, ProcessCpuEntry>,
  nowMs: number,
  logicalProcessors: number
): ProcessCpuResult {
  const cpuByKey = new Map<string, number | null>()
  const next = new Map<string, ProcessCpuEntry>()
  const cores = logicalProcessors > 0 ? logicalProcessors : 1
  let anyMeasured = false
  let systemCpu = 0

  for (const proc of processes) {
    const key = processKey(proc.pid, proc.createdAtMs)
    if (proc.cpuMs === null || proc.cpuMs < 0) {
      cpuByKey.set(key, null)
      continue
    }
    next.set(key, { cpuMs: proc.cpuMs, atMs: nowMs })
    const prev = previous.get(key)
    if (!prev) {
      cpuByKey.set(key, null)
      continue
    }
    const elapsed = nowMs - prev.atMs
    if (!Number.isFinite(elapsed) || elapsed <= 0) {
      cpuByKey.set(key, null)
      continue
    }
    const delta = proc.cpuMs - prev.cpuMs
    if (delta < -1) {
      // CPU 计数回退：视为同 key 的新进程实例，本轮不给数值。
      cpuByKey.set(key, null)
      continue
    }
    const percent = Math.min(100, Math.max(0, (Math.max(0, delta) / (elapsed * cores)) * 100))
    const rounded = round2(percent)
    cpuByKey.set(key, rounded)
    systemCpu += percent
    anyMeasured = true
  }

  return {
    cpuByKey,
    next,
    systemCpuPercent: anyMeasured ? round2(Math.min(100, Math.max(0, systemCpu))) : null
  }
}

export function classifyProcessAccess(
  proc: Pick<RawCollectorProcess, 'cpuMs' | 'commandLine' | 'workingSetBytes' | 'privateBytes'>
): ResourceAccess {
  const present = (value: unknown): boolean => value !== null && value !== undefined
  const available = [
    present(proc.cpuMs),
    typeof proc.commandLine === 'string' && proc.commandLine.trim() !== '',
    present(proc.workingSetBytes),
    present(proc.privateBytes)
  ].filter(Boolean).length
  if (available === 4) return 'full'
  if (available === 0) return 'denied'
  return 'limited'
}

function normalizeMatchText(value: string): string {
  return value.replace(/\//g, '\\').toLowerCase()
}

function normalizeProjectPathForMatch(value: string): string {
  let normalized = normalizeMatchText(value.trim())
  while (normalized.length > 3 && normalized.endsWith('\\')) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

function isBeforeBoundary(char: string): boolean {
  // 常见 cmd/PowerShell 分隔符：空白、引号、= ( [ , ; @ : 以及 & | < >
  return char === '' || /[\s"'=([,;@:|&<>]/.test(char)
}

function isAfterBoundary(char: string): boolean {
  // 路径末尾或后接空白/引号/分隔符/反斜杠/右括号/右方括号/& | < >
  return char === '' || char === '\\' || /[\s"',;)\]&|<>]/.test(char)
}

interface PathOccurrence {
  projectId: string
  start: number
  end: number
}

/**
 * 命令行路径匹配：按路径边界匹配，支持引号/正反斜杠/大小写和嵌套项目。
 * 同一条路径命中子项目时，父项目路径会被更长匹配覆盖；
 * 若仍明确命中多个不同项目，则视为歧义，不归给任何项目。
 */
export function matchCommandLineToProjects(
  commandLine: string | null | undefined,
  projects: ProjectPathRef[]
): ProjectMatchResult {
  if (!commandLine) return { projectId: null, ambiguous: false }
  const haystack = normalizeMatchText(commandLine)
  const eligible = projects
    .filter((project) => project.exists !== false)
    .map((project) => ({ id: project.id, needle: normalizeProjectPathForMatch(project.path) }))
    .filter((project) => project.needle.length > 0)

  const occurrences: PathOccurrence[] = []
  for (const project of eligible) {
    let from = 0
    while (from <= haystack.length) {
      const index = haystack.indexOf(project.needle, from)
      if (index < 0) break
      const end = index + project.needle.length
      const before = index > 0 ? haystack[index - 1] : ''
      const after = end < haystack.length ? haystack[end] : ''
      if (isBeforeBoundary(before) && isAfterBoundary(after)) {
        occurrences.push({ projectId: project.id, start: index, end })
      }
      from = index + Math.max(1, project.needle.length)
    }
  }

  const effective = occurrences.filter(
    (item) =>
      !occurrences.some(
        (other) =>
          (other.start < item.start || other.end > item.end) &&
          other.start <= item.start &&
          other.end >= item.end &&
          other.end - other.start > item.end - item.start
      )
  )
  const ids = new Set(effective.map((item) => item.projectId))
  if (ids.size === 1) return { projectId: [...ids][0], ambiguous: false }
  if (ids.size > 1) return { projectId: null, ambiguous: true }
  return { projectId: null, ambiguous: false }
}

const OPENCODE_SERVE_RE =
  /(?:^|[\\/\s"'])opencode(?:\.exe|\.cmd|\.bat|\.js|\.cjs)?["']?\s+(?:serve|service)(?=\s|$)/i
const OPENCODE_NAME_RE = /^opencode(?:\.exe|\.cmd|\.bat)?$/i

/** 识别 OpenCode 共享常驻服务根进程；不依赖固定安装路径、可执行文件路径或端口。 */
export function isOpencodeServiceRoot(
  proc: Pick<RawCollectorProcess, 'name' | 'commandLine'>
): boolean {
  const commandLine = proc.commandLine ?? ''
  if (!commandLine) return false
  if (/\bservice\s+status\b/i.test(commandLine)) return false
  if (OPENCODE_SERVE_RE.test(commandLine)) return true
  const baseName = proc.name.split(/[\\/]/).pop() ?? proc.name
  const mentionsOpencode =
    OPENCODE_NAME_RE.test(baseName) ||
    /(?:^|[\\/\s"'])opencode(?:\.exe|\.cmd|\.bat|\.js|\.cjs)?["']?(?=\s|$)/i.test(commandLine)
  return mentionsOpencode && /(?:^|\s)--service(?=\s|$)/i.test(commandLine)
}

function baseProcessName(name: string): string {
  const parts = name.split(/[\\/]/)
  return parts[parts.length - 1] || name
}

function createAccumulator(): TotalsAccumulator {
  return {
    processCount: 0,
    cpu: 0,
    hasCpu: false,
    workingSet: 0,
    hasWorkingSet: false,
    privateBytes: 0,
    hasPrivateBytes: false,
    limitedCount: 0
  }
}

function accumulate(
  accumulator: TotalsAccumulator,
  metrics: {
    access: ResourceAccess
    cpuPercent: number | null
    workingSetBytes: number | null
    privateBytes: number | null
  }
): void {
  accumulator.processCount += 1
  if (metrics.access !== 'full') accumulator.limitedCount += 1
  if (metrics.cpuPercent !== null) {
    accumulator.cpu += metrics.cpuPercent
    accumulator.hasCpu = true
  }
  if (metrics.workingSetBytes !== null) {
    accumulator.workingSet += metrics.workingSetBytes
    accumulator.hasWorkingSet = true
  }
  if (metrics.privateBytes !== null) {
    accumulator.privateBytes += metrics.privateBytes
    accumulator.hasPrivateBytes = true
  }
}

function finalizeTotals(accumulator: TotalsAccumulator): ResourceTotals {
  return {
    processCount: accumulator.processCount,
    cpuPercent: accumulator.hasCpu ? round2(accumulator.cpu) : null,
    workingSetBytes: accumulator.hasWorkingSet ? accumulator.workingSet : null,
    privateBytes: accumulator.hasPrivateBytes ? accumulator.privateBytes : null,
    limitedCount: accumulator.limitedCount
  }
}

function emptyTotals(): ResourceTotals {
  return {
    processCount: 0,
    cpuPercent: null,
    workingSetBytes: null,
    privateBytes: null,
    limitedCount: 0
  }
}

function makeProcessRow(
  raw: RawCollectorProcess,
  cpuPercent: number | null,
  category: ResourceProcessCategory,
  attribution: ResourceAttribution,
  extra: {
    projectId?: string
    sharedGroupId?: string
    appKind?: AppProcessMetric['kind']
  } = {}
): ResourceProcessInfo {
  return {
    key: processKey(raw.pid, raw.createdAtMs),
    pid: raw.pid,
    parentPid: raw.parentPid,
    name: baseProcessName(raw.name),
    category,
    attribution,
    ...(extra.projectId ? { projectId: extra.projectId } : {}),
    ...(extra.sharedGroupId ? { sharedGroupId: extra.sharedGroupId } : {}),
    ...(extra.appKind ? { appKind: extra.appKind } : {}),
    access: classifyProcessAccess(raw),
    cpuPercent,
    workingSetBytes: raw.workingSetBytes,
    privateBytes: raw.privateBytes
  }
}

/**
 * 合并 Electron 自身进程、资源采集器和系统进程，完成唯一分桶（app/project/shared/unattributed）。
 * 返回的对象已脱敏：不包含命令行、可执行路径等原始字段。
 */
export function buildResourceProcessLayer(input: ResourceProcessLayerInput): ResourceProcessLayer {
  const rawByPid = new Map<number, RawCollectorProcess>()
  for (const proc of input.processes) {
    rawByPid.set(proc.pid, proc)
  }

  const electronPids = new Set<number>()
  const rows: ResourceProcessInfo[] = []
  const appProcesses: AppProcessMetric[] = []
  const appRows: ResourceProcessInfo[] = []

  for (const metric of input.electronProcesses) {
    if (electronPids.has(metric.pid) || metric.pid === input.collectorPid) continue
    electronPids.add(metric.pid)
    const raw = rawByPid.get(metric.pid)
    const row: ResourceProcessInfo = {
      key: raw ? processKey(raw.pid, raw.createdAtMs) : metric.key,
      pid: metric.pid,
      parentPid: raw?.parentPid ?? null,
      name: raw ? baseProcessName(raw.name) : '羽书',
      category: 'app',
      attribution: 'app-electron',
      appKind: metric.kind,
      // Electron 自己提供了完整指标；首帧 CPU 为空是基线问题，不是权限问题。
      access: 'full',
      cpuPercent: metric.cpuPercent,
      workingSetBytes: metric.workingSetBytes,
      privateBytes: metric.privateBytes
    }
    rows.push(row)
    appRows.push(row)
    appProcesses.push({
      key: row.key,
      pid: metric.pid,
      kind: metric.kind,
      label: metric.label,
      cpuPercent: metric.cpuPercent,
      workingSetBytes: metric.workingSetBytes,
      privateBytes: metric.privateBytes
    })
  }

  if (input.collectorPid !== null) {
    const raw = rawByPid.get(input.collectorPid)
    if (raw) {
      const key = processKey(raw.pid, raw.createdAtMs)
      const cpuPercent = input.cpuByKey.get(key) ?? null
      const row = makeProcessRow(raw, cpuPercent, 'app', 'app-collector', { appKind: 'collector' })
      rows.push(row)
      appRows.push(row)
      appProcesses.push({
        key: row.key,
        pid: raw.pid,
        kind: 'collector',
        label: '资源采集器',
        cpuPercent: row.cpuPercent,
        workingSetBytes: row.workingSetBytes,
        privateBytes: row.privateBytes
      })
    } else {
      const key = `collector:${input.collectorPid}`
      const row: ResourceProcessInfo = {
        key,
        pid: input.collectorPid,
        parentPid: null,
        name: '资源采集器',
        category: 'app',
        attribution: 'app-collector',
        appKind: 'collector',
        access: 'limited',
        cpuPercent: null,
        workingSetBytes: null,
        privateBytes: null
      }
      rows.push(row)
      appRows.push(row)
      appProcesses.push({
        key,
        pid: input.collectorPid,
        kind: 'collector',
        label: '资源采集器',
        cpuPercent: null,
        workingSetBytes: null,
        privateBytes: null
      })
    }
  }

  const appTotalsAccumulator = createAccumulator()
  for (const row of appRows) accumulate(appTotalsAccumulator, row)

  const candidateRaw = [...rawByPid.values()].filter(
    (proc) => !electronPids.has(proc.pid) && proc.pid !== input.collectorPid
  )

  const childrenByParent = new Map<number, number[]>()
  for (const proc of rawByPid.values()) {
    if (proc.parentPid === null) continue
    const list = childrenByParent.get(proc.parentPid) ?? []
    list.push(proc.pid)
    childrenByParent.set(proc.parentPid, list)
  }

  const sharedPids = new Set<number>()
  const sharedRootPids = new Set<number>()
  for (const proc of candidateRaw) {
    if (!isOpencodeServiceRoot(proc)) continue
    sharedRootPids.add(proc.pid)
    const queue = [proc.pid]
    while (queue.length) {
      const current = queue.pop() as number
      if (sharedPids.has(current)) continue
      if (electronPids.has(current) || current === input.collectorPid) continue
      const currentRaw = rawByPid.get(current)
      if (!currentRaw) continue
      sharedPids.add(current)
      for (const child of childrenByParent.get(current) ?? []) {
        queue.push(child)
      }
    }
  }

  const projectAccumulators = new Map<string, TotalsAccumulator>()
  for (const project of input.projects) {
    projectAccumulators.set(project.id, createAccumulator())
  }
  const sharedAccumulator = createAccumulator()
  const unattributedAccumulator = createAccumulator()
  const sharedKeys: string[] = []
  let ambiguousCount = 0

  for (const proc of candidateRaw) {
    const key = processKey(proc.pid, proc.createdAtMs)
    const cpuPercent = input.cpuByKey.get(key) ?? null
    const match = matchCommandLineToProjects(proc.commandLine, input.projects)
    // 共享服务根进程，以及未明确命中项目路径且不歧义的后代（PTY/MCP 等）归共享；
    // 后代若命令行明确命中单个项目路径，则归入该项目，避免从 OpenCode 终端启动的项目进程全部被共享组吞掉；
    // 后代若同时命中多个项目（歧义），必须进入未归属并计数，不能吞进共享组；根进程自身仍归共享。
    const keepShared =
      sharedPids.has(proc.pid) &&
      (sharedRootPids.has(proc.pid) || (!match.projectId && !match.ambiguous))
    if (keepShared) {
      const row = makeProcessRow(proc, cpuPercent, 'shared', 'shared-opencode', {
        sharedGroupId: OPENCODE_SHARED_GROUP_ID
      })
      rows.push(row)
      accumulate(sharedAccumulator, row)
      sharedKeys.push(row.key)
      continue
    }
    if (match.projectId) {
      const row = makeProcessRow(proc, cpuPercent, 'project', 'project-path', {
        projectId: match.projectId
      })
      rows.push(row)
      const accumulator = projectAccumulators.get(match.projectId) ?? createAccumulator()
      projectAccumulators.set(match.projectId, accumulator)
      accumulate(accumulator, row)
      continue
    }
    if (match.ambiguous) ambiguousCount += 1
    const row = makeProcessRow(proc, cpuPercent, 'unattributed', match.ambiguous ? 'ambiguous' : 'none')
    rows.push(row)
    accumulate(unattributedAccumulator, row)
  }

  rows.sort((a, b) => a.pid - b.pid || a.key.localeCompare(b.key))

  const projectTotals: Record<string, ResourceTotals> = {}
  for (const project of input.projects) {
    projectTotals[project.id] = finalizeTotals(
      projectAccumulators.get(project.id) ?? createAccumulator()
    )
  }

  const sharedGroups: SharedResourceGroup[] = [
    {
      id: OPENCODE_SHARED_GROUP_ID,
      label: 'OpenCode 共享服务',
      description:
        '跨项目共享的常驻服务及其未明确归属项目的 PTY/MCP 子进程，影响所有项目，不计入任何项目合计。',
      totals: finalizeTotals(sharedAccumulator),
      processKeys: sharedKeys
    }
  ]

  const limitedCount = rows.filter((row) => row.access !== 'full').length
  const deniedCount = rows.filter((row) => row.access === 'denied').length

  return {
    appProcesses,
    appTotals: finalizeTotals(appTotalsAccumulator),
    processes: rows,
    projectTotals,
    sharedGroups,
    unattributed: finalizeTotals(unattributedAccumulator),
    limitedCount,
    deniedCount,
    ambiguousCount
  }
}

export function emptyResourceTotals(): ResourceTotals {
  return emptyTotals()
}

export function emptyProjectTotals(projectIds: string[]): Record<string, ResourceTotals> {
  const result: Record<string, ResourceTotals> = {}
  for (const id of projectIds) result[id] = emptyTotals()
  return result
}

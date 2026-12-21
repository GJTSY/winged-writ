import { app, BrowserWindow, type WebContents } from 'electron'
import os from 'node:os'
import { performance } from 'node:perf_hooks'
import { loadAppConfig } from '../core/config.js'
import { AppError } from '../core/errors.js'
import { listProjects } from '../core/projects.js'
import { measureDirectoryUsage } from '../core/resource-disk.js'
import {
  buildResourceProcessLayer,
  computeProcessCpu,
  emptyResourceTotals,
  resolveCollectorCpuAnchorMs,
  type ProcessCpuEntry,
  type ProjectPathRef,
  type RawCollectorSample
} from '../core/resource-processes.js'
import type { ProjectSummary } from '../shared/types.js'
import {
  RESOURCE_BASELINE_DELAY_MS,
  RESOURCE_COLLECTOR_TIMEOUT_MS,
  RESOURCE_SAMPLE_INTERVAL_MS,
  type AppProcessKind,
  type AppProcessMetric,
  type ProjectDiskUsage,
  type ResourceApiStatus,
  type ResourceBackgroundInfo,
  type ResourcePauseReason,
  type ResourceSamplerStatus,
  type ResourceSnapshot,
  type ResourceUsageScanStatus,
  type ResourceWarning,
  type ResourceWarningCode,
  type ResourceWatcherStatus,
  type ResourceWatchState
} from '../shared/resources.js'
import { IPC } from '../shared/ipc.js'
import { ResourceCollector, ResourceCollectorError } from './resource-collector.js'
import { getApiServerInfo } from './api-server.js'
import { getUsageScanState } from './usage-service.js'
import { getWatcherStatus } from './watcher.js'
import { logWarn } from './logger.js'

const INTERVAL_MS = RESOURCE_SAMPLE_INTERVAL_MS

interface Subscription {
  sender: WebContents
  manualPaused: boolean
  cleanup: () => void
}

interface ElectronCpuEntry {
  cpuSeconds: number
  atMs: number
}

interface CollectorFailureState {
  warningCode: ResourceWarningCode
  message: string
  technicalCode: string
}

interface SamplingRun {
  id: number
  cancelled: boolean
  collector: ResourceCollector | undefined
  collectorFailures: number
  collectorRetryAfter: number
  lastFailure: CollectorFailureState | undefined
  previousProcessCpu: Map<string, ProcessCpuEntry>
  previousElectronCpu: Map<string, ElectronCpuEntry>
  appBaselineReady: boolean
  tickInFlight: boolean
  refreshRequested: boolean
  timer: NodeJS.Timeout | undefined
  tickCount: number
  lastSampleDurationMs: number | undefined
  hasStartedCollector: boolean
}

interface DiskJob {
  projectId: string
  path: string
  abort: AbortController
  generation: number
  promise: Promise<ProjectDiskUsage>
  resolve: (result: ProjectDiskUsage) => void
  started: boolean
}

const EMPTY_STATE: ResourceWatchState = {
  status: 'idle',
  intervalMs: INTERVAL_MS,
  snapshot: null,
  disk: {}
}

let initialized = false
let shuttingDown = false
let currentRun: SamplingRun | undefined
let nextRunId = 1
let sequence = 0
let state: ResourceWatchState = { ...EMPTY_STATE, disk: {} }
const subscriptions = new Map<number, Subscription>()
const attachedWindows = new WeakSet<BrowserWindow>()

let projectCache:
  | { at: number; summaries: ProjectSummary[]; pathById: Map<string, string> }
  | undefined
let projectsInvalidated = true
let apiEnabled = true
let configLoadedAt = 0
let totalRestartCount = 0

const diskJobs = new Map<string, DiskJob>()
const diskQueue: string[] = []
let activeDiskJob: DiskJob | undefined
let diskGeneration = 0

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function broadcastState(): void {
  for (const subscription of subscriptions.values()) {
    if (!subscription.sender.isDestroyed()) {
      subscription.sender.send(IPC.eventResourceState, state)
    }
  }
}

function activeSubscriptionList(): Subscription[] {
  return [...subscriptions.values()].filter((item) => !item.sender.isDestroyed())
}

function updateDiskState(projectId: string, next: ProjectDiskUsage): void {
  state = { ...state, disk: { ...state.disk, [projectId]: next } }
  broadcastState()
}

function isSenderWindowActive(sender: WebContents): boolean {
  const window = BrowserWindow.fromWebContents(sender)
  return Boolean(
    window && !window.isDestroyed() && window.isVisible() && !window.isMinimized()
  )
}

function electronKind(type: string): AppProcessKind {
  if (type === 'Browser') return 'main'
  if (type === 'Tab') return 'renderer'
  if (type === 'GPU') return 'gpu'
  if (type === 'Utility') return 'utility'
  return 'other'
}

function electronLabel(type: string, name?: string): string {
  if (type === 'Browser') return '主进程'
  if (type === 'Tab') return '渲染进程'
  if (type === 'GPU') return 'GPU 进程'
  if (type === 'Utility') return name ? `实用进程 · ${name}` : '实用进程'
  return name ? `其他进程 · ${name}` : '其他进程'
}

function captureElectronProcesses(
  rc: SamplingRun,
  nowPerf: number,
  logicalCores: number
): { metrics: AppProcessMetric[]; nextCpu: Map<string, ElectronCpuEntry>; ok: boolean } {
  let raw: ReturnType<typeof app.getAppMetrics>
  try {
    raw = app.getAppMetrics()
  } catch {
    return { metrics: [], nextCpu: rc.previousElectronCpu, ok: false }
  }
  const nextCpu = new Map<string, ElectronCpuEntry>()
  const metrics: AppProcessMetric[] = []
  const seenPids = new Set<number>()
  const cores = logicalCores > 0 ? logicalCores : 1

  for (const item of raw) {
    if (!item || typeof item.pid !== 'number' || seenPids.has(item.pid)) continue
    seenPids.add(item.pid)
    const key = `electron:${item.pid}:${item.creationTime ?? 0}`
    const cumulative = item.cpu?.cumulativeCPUUsage
    let cpuPercent: number | null = null
    if (typeof cumulative === 'number' && Number.isFinite(cumulative)) {
      const prev = rc.previousElectronCpu.get(key)
      nextCpu.set(key, { cpuSeconds: cumulative, atMs: nowPerf })
      if (prev && nowPerf > prev.atMs) {
        const delta = cumulative - prev.cpuSeconds
        if (delta >= -0.02) {
          cpuPercent = round2(
            Math.min(
              100,
              Math.max(
                0,
                (Math.max(0, delta) / (((nowPerf - prev.atMs) / 1000) * cores)) * 100
              )
            )
          )
        }
      }
    } else if (
      rc.appBaselineReady &&
      typeof item.cpu?.percentCPUUsage === 'number' &&
      Number.isFinite(item.cpu.percentCPUUsage)
    ) {
      // 旧版 Electron 没有 cumulativeCPUUsage 时退回官方百分比口径。
      cpuPercent = round2(Math.min(100, Math.max(0, item.cpu.percentCPUUsage)))
    }

    const workingSetSize = item.memory?.workingSetSize
    const privateBytes = item.memory?.privateBytes
    metrics.push({
      key,
      pid: item.pid,
      kind: electronKind(item.type),
      label: electronLabel(item.type, item.name),
      cpuPercent,
      workingSetBytes:
        typeof workingSetSize === 'number' && Number.isFinite(workingSetSize)
          ? workingSetSize * 1024
          : null,
      privateBytes:
        typeof privateBytes === 'number' && Number.isFinite(privateBytes)
          ? privateBytes * 1024
          : null
    })
  }
  return { metrics, nextCpu, ok: true }
}

function liveWatcherStatus(): ResourceWatcherStatus {
  const watcher = getWatcherStatus()
  return {
    active: watcher.active,
    suspended: watcher.suspended,
    targetCount: watcher.targetCount,
    ...(watcher.lastError ? { lastError: watcher.lastError } : {})
  }
}

function liveApiStatus(): ResourceApiStatus {
  const apiInfo = getApiServerInfo()
  return {
    enabled: apiEnabled,
    running: Boolean(apiInfo.url),
    ...(apiInfo.port ? { port: apiInfo.port } : {})
  }
}

function liveUsageScanStatus(): ResourceUsageScanStatus {
  const usage = getUsageScanState()
  return {
    running: usage.running,
    ...(usage.mode ? { mode: usage.mode } : {}),
    ...(usage.progress ? { progressPercent: usage.progress.percent } : {}),
    ...(usage.startedAt ? { startedAt: new Date(usage.startedAt).toISOString() } : {}),
    ...(usage.lastFinishedAt
      ? { lastFinishedAt: new Date(usage.lastFinishedAt).toISOString() }
      : {}),
    ...(usage.lastError ? { lastError: usage.lastError } : {})
  }
}

function buildBackgroundInfo(
  rc: SamplingRun,
  failure: CollectorFailureState | undefined
): ResourceBackgroundInfo {
  const sampler: ResourceSamplerStatus = {
    active: !rc.cancelled,
    paused: false,
    intervalMs: INTERVAL_MS,
    collectorRunning: Boolean(rc.collector?.running),
    restartCount: totalRestartCount,
    ...(rc.lastSampleDurationMs !== undefined
      ? { lastSampleDurationMs: rc.lastSampleDurationMs }
      : {}),
    ...(failure ? { lastCollectorError: failure.message } : {})
  }
  return {
    watcher: liveWatcherStatus(),
    api: liveApiStatus(),
    usageScan: liveUsageScanStatus(),
    sampler
  }
}

function buildPausedBackgroundInfo(previous: ResourceBackgroundInfo | undefined): ResourceBackgroundInfo {
  const previousSampler = previous?.sampler
  return {
    watcher: liveWatcherStatus(),
    api: liveApiStatus(),
    usageScan: liveUsageScanStatus(),
    sampler: {
      active: false,
      paused: true,
      intervalMs: previousSampler?.intervalMs ?? INTERVAL_MS,
      collectorRunning: false,
      restartCount: totalRestartCount,
      ...(previousSampler?.lastSampleDurationMs !== undefined
        ? { lastSampleDurationMs: previousSampler.lastSampleDurationMs }
        : {}),
      ...(previousSampler?.lastCollectorError
        ? { lastCollectorError: previousSampler.lastCollectorError }
        : {})
    }
  }
}

async function refreshApiConfigCache(): Promise<void> {
  if (Date.now() - configLoadedAt < 15000) return
  configLoadedAt = Date.now()
  try {
    const config = await loadAppConfig()
    apiEnabled = config.api.enabled
  } catch {
    // 保留上一次状态。
  }
}

let pausedBackgroundTimer: NodeJS.Timeout | undefined

function stopPausedBackgroundRefresh(): void {
  if (pausedBackgroundTimer) {
    clearTimeout(pausedBackgroundTimer)
    pausedBackgroundTimer = undefined
  }
}

/**
 * 采样暂停时保留旧快照用于查看，但背景状态（watcher/api/usageScan/sampler）实时重算：
 * sampler 标为 paused，snapshot.stale=true，避免顶部“已暂停”与概览“运行中”矛盾。
 */
function applyPausedBackground(): boolean {
  if (shuttingDown || state.status !== 'paused') return false
  const snapshot = state.snapshot
  if (!snapshot) return false
  const background = buildPausedBackgroundInfo(snapshot.app.background)
  const changed =
    snapshot.stale !== true ||
    JSON.stringify(background) !== JSON.stringify(snapshot.app.background)
  if (!changed) return false
  state = {
    ...state,
    snapshot: {
      ...snapshot,
      stale: true,
      app: {
        ...snapshot.app,
        background
      }
    }
  }
  return true
}

function schedulePausedBackgroundRefresh(): void {
  stopPausedBackgroundRefresh()
  if (shuttingDown || state.status !== 'paused' || subscriptions.size === 0 || !state.snapshot) return
  pausedBackgroundTimer = setTimeout(() => {
    pausedBackgroundTimer = undefined
    if (shuttingDown || state.status !== 'paused' || subscriptions.size === 0) return
    void refreshApiConfigCache().finally(() => {
      if (shuttingDown || state.status !== 'paused') return
      if (applyPausedBackground()) broadcastState()
      schedulePausedBackgroundRefresh()
    })
  }, 1000)
  pausedBackgroundTimer.unref?.()
}

function removeDiskStateForProject(projectId: string): boolean {
  let changed = false
  if (state.disk[projectId]) {
    const nextDisk = { ...state.disk }
    delete nextDisk[projectId]
    state = { ...state, disk: nextDisk }
    changed = true
  }
  const job = diskJobs.get(projectId)
  if (job) {
    const index = diskQueue.indexOf(projectId)
    if (index >= 0) diskQueue.splice(index, 1)
    diskJobs.delete(projectId)
    job.abort.abort()
    if (!job.started) job.resolve({ state: 'cancelled' })
  }
  return changed
}

async function getProjectSummaries(force = false): Promise<ProjectSummary[]> {
  const now = Date.now()
  if (
    !force &&
    projectCache &&
    !projectsInvalidated &&
    now - projectCache.at < 10000
  ) {
    void refreshApiConfigCache()
    return projectCache.summaries
  }
  try {
    const summaries = await listProjects()
    const pathById = new Map<string, string>()
    for (const item of summaries) pathById.set(item.id, item.path)
    const previous = projectCache
    projectCache = { at: Date.now(), summaries, pathById }
    projectsInvalidated = false
    if (previous) {
      let diskChanged = false
      for (const old of previous.summaries) {
        const newPath = pathById.get(old.id)
        if (!newPath || newPath !== old.path) {
          if (removeDiskStateForProject(old.id)) diskChanged = true
        }
      }
      if (diskChanged) broadcastState()
    }
    void refreshApiConfigCache()
    return summaries
  } catch {
    return projectCache?.summaries ?? []
  }
}

function collectorFailureFromError(error: unknown): CollectorFailureState {
  const code = error instanceof ResourceCollectorError ? error.code : 'UNKNOWN'
  if (code === 'COLLECTOR_TIMEOUT') {
    return {
      warningCode: 'collector-timeout',
      message: '系统资源采集超时，当前仅显示羽书自身数据。',
      technicalCode: code
    }
  }
  if (code === 'COLLECTOR_PARSE' || code === 'COLLECTOR_OVERSIZE') {
    return {
      warningCode: 'collector-unavailable',
      message: '系统资源采集返回异常数据，当前仅显示羽书自身数据。',
      technicalCode: code
    }
  }
  return {
    warningCode: 'collector-unavailable',
    message: '系统资源采集暂不可用，当前仅显示羽书自身数据。',
    technicalCode: code
  }
}

function recordCollectorFailure(rc: SamplingRun, error: unknown): CollectorFailureState {
  rc.collectorFailures += 1
  const failure = collectorFailureFromError(error)
  rc.lastFailure = failure
  if (rc.collectorFailures >= 3) {
    const backoff = Math.min(30000, 5000 * Math.pow(2, rc.collectorFailures - 3))
    rc.collectorRetryAfter = Date.now() + backoff
  } else {
    rc.collectorRetryAfter = 0
  }
  if (rc.collectorFailures === 1) {
    logWarn('资源采集器不可用', { code: failure.technicalCode })
  }
  return failure
}

function scheduleTick(rc: SamplingRun, delayMs: number): void {
  if (rc.cancelled || currentRun !== rc) return
  if (rc.timer) clearTimeout(rc.timer)
  rc.timer = setTimeout(() => {
    rc.timer = undefined
    void runTick(rc)
  }, Math.max(0, delayMs))
}

async function runTick(rc: SamplingRun): Promise<void> {
  if (rc.cancelled || rc.tickInFlight || currentRun !== rc) return
  rc.tickInFlight = true
  const startedPerf = performance.now()
  let rawSample: RawCollectorSample | null = null
  let failure: CollectorFailureState | undefined = rc.lastFailure

  try {
    const nowWall = Date.now()
    if (!rc.collector || !rc.collector.running) {
      if (rc.collector) {
        rc.collector.killNow()
        rc.collector = undefined
      }
      if (nowWall >= rc.collectorRetryAfter) {
        if (rc.hasStartedCollector) totalRestartCount += 1
        rc.hasStartedCollector = true
        const collector = new ResourceCollector()
        try {
          collector.start()
          rc.collector = collector
        } catch (error) {
          rc.collector = undefined
          failure = recordCollectorFailure(rc, error)
        }
      }
    }

    if (rc.collector?.running && nowWall >= rc.collectorRetryAfter) {
      try {
        const sample = await rc.collector.requestSample(RESOURCE_COLLECTOR_TIMEOUT_MS)
        if (rc.cancelled || currentRun !== rc) return
        rawSample = sample
        rc.collectorFailures = 0
        rc.collectorRetryAfter = 0
        rc.lastFailure = undefined
        failure = undefined
      } catch (error) {
        if (rc.cancelled || currentRun !== rc) return
        failure = recordCollectorFailure(rc, error)
        rc.collector?.killNow()
        rc.collector = undefined
      }
    } else if (!failure) {
      failure = rc.lastFailure
    }

    if (rc.cancelled || currentRun !== rc) return
    rc.tickCount += 1

    const nowPerf = performance.now()
    const logicalCores =
      rawSample?.logicalProcessors ?? os.availableParallelism?.() ?? os.cpus().length ?? 1
    const summaries = await getProjectSummaries()
    if (rc.cancelled || currentRun !== rc) return

    let systemCpuPercent: number | null = null
    let cpuByKey = new Map<string, number | null>()
    if (rawSample) {
      // CPU 差值两端统一使用采集器脚本时钟域：优先 Get-Process 读取中点 cpuAtMs，
      // 缺失/非法时回退脚本样本开始时间 collectedAtMs；都无效则重置基线、本轮不计算 CPU。
      // 不能把主进程 performance.now() 与已有脚本时钟基线混算。
      const cpuAnchorMs = resolveCollectorCpuAnchorMs(rawSample)
      if (cpuAnchorMs !== null) {
        const cpuResult = computeProcessCpu(
          rawSample.processes,
          rc.previousProcessCpu,
          cpuAnchorMs,
          logicalCores
        )
        rc.previousProcessCpu = cpuResult.next
        cpuByKey = cpuResult.cpuByKey
        systemCpuPercent = cpuResult.systemCpuPercent
      } else {
        rc.previousProcessCpu = new Map()
      }
    } else {
      rc.previousProcessCpu = new Map()
    }

    const electronCapture = captureElectronProcesses(rc, nowPerf, logicalCores)
    if (electronCapture.ok) {
      rc.appBaselineReady = true
      rc.previousElectronCpu = electronCapture.nextCpu
    }

    const projectRefs: ProjectPathRef[] = summaries.map((item) => ({
      id: item.id,
      name: item.name,
      path: item.path,
      exists: item.exists
    }))
    const collectorPid =
      rawSample && rc.collector?.running ? (rc.collector.pid ?? null) : null
    const layer = buildResourceProcessLayer({
      processes: rawSample?.processes ?? [],
      cpuByKey,
      electronProcesses: electronCapture.metrics,
      collectorPid,
      projects: projectRefs
    })

    const warnings: ResourceWarning[] = []
    if (!rawSample) {
      const activeFailure =
        failure ??
        ({
          warningCode: 'collector-unavailable',
          message: '系统资源采集暂不可用，当前仅显示羽书自身数据。',
          technicalCode: 'UNAVAILABLE'
        } satisfies CollectorFailureState)
      warnings.push({ code: activeFailure.warningCode, message: activeFailure.message })
    } else {
      if (layer.ambiguousCount > 0) {
        warnings.push({
          code: 'ambiguous-matches',
          message: `${layer.ambiguousCount} 个进程同时命中多个项目路径，未归入任何项目。`
        })
      }
      if (layer.limitedCount > 0) {
        warnings.push({
          code: 'limited-access',
          message: `${layer.limitedCount} 个进程的完整指标或命令行不可读，已标记为“受限/无权限”，不计为 0。`
        })
      }
    }

    const snapshot: ResourceSnapshot = {
      sequence: ++sequence,
      collectedAt: new Date().toISOString(),
      intervalMs: INTERVAL_MS,
      durationMs: 0,
      degraded: !rawSample,
      warnings,
      system: {
        cpuPercent: systemCpuPercent,
        memoryTotalBytes: rawSample?.memoryTotalBytes ?? null,
        memoryUsedBytes:
          rawSample &&
          rawSample.memoryTotalBytes !== null &&
          rawSample.memoryFreeBytes !== null
            ? Math.max(0, rawSample.memoryTotalBytes - rawSample.memoryFreeBytes)
            : null,
        volumes: (rawSample?.volumes ?? []).map((volume) => ({
          id: volume.id,
          totalBytes: volume.totalBytes,
          freeBytes: volume.freeBytes
        })),
        ...(rawSample?.memorySampledAtMs
          ? { memorySampledAt: new Date(rawSample.memorySampledAtMs).toISOString() }
          : {}),
        ...(rawSample?.volumesSampledAtMs
          ? { volumesSampledAt: new Date(rawSample.volumesSampledAtMs).toISOString() }
          : {})
      },
      app: {
        processes: layer.appProcesses,
        totals: layer.appTotals,
        background: buildBackgroundInfo(rc, failure)
      },
      projects: summaries.map((item) => ({
        projectId: item.id,
        name: item.name,
        exists: item.exists,
        totals: layer.projectTotals[item.id] ?? emptyResourceTotals()
      })),
      shared: layer.sharedGroups,
      unattributed: layer.unattributed,
      processes: layer.processes
    }

    const durationMs = Math.max(0, Math.round(performance.now() - startedPerf))
    snapshot.durationMs = durationMs
    rc.lastSampleDurationMs = durationMs
    snapshot.app.background.sampler.lastSampleDurationMs = durationMs

    state = {
      ...state,
      status: 'running',
      reason: undefined,
      snapshot,
      error: undefined
    }
    broadcastState()
  } catch {
    if (rc.cancelled || currentRun !== rc) return
    const message = '资源采样出现异常，将自动重试。'
    state = {
      ...state,
      status: state.snapshot ? 'running' : 'error',
      error: message
    }
    broadcastState()
  } finally {
    rc.tickInFlight = false
    if (!rc.cancelled && currentRun === rc && !shuttingDown) {
      let delay: number
      if (rc.refreshRequested) {
        rc.refreshRequested = false
        delay = 0
      } else if (rc.tickCount <= 1) {
        delay = RESOURCE_BASELINE_DELAY_MS
      } else {
        const elapsed = performance.now() - startedPerf
        delay = Math.max(250, INTERVAL_MS - elapsed)
      }
      scheduleTick(rc, delay)
    }
  }
}

function startSampling(): void {
  stopPausedBackgroundRefresh()
  stopCurrentRun()
  const rc: SamplingRun = {
    id: nextRunId++,
    cancelled: false,
    collector: undefined,
    collectorFailures: 0,
    collectorRetryAfter: 0,
    lastFailure: undefined,
    previousProcessCpu: new Map(),
    previousElectronCpu: new Map(),
    appBaselineReady: false,
    tickInFlight: false,
    refreshRequested: false,
    timer: undefined,
    tickCount: 0,
    lastSampleDurationMs: undefined,
    hasStartedCollector: false
  }
  currentRun = rc
  projectsInvalidated = true
  state = {
    ...state,
    status: 'starting',
    reason: undefined,
    error: undefined
  }
  broadcastState()
  scheduleTick(rc, 0)
}

function stopCurrentRun(): void {
  stopPausedBackgroundRefresh()
  const rc = currentRun
  if (!rc) return
  currentRun = undefined
  rc.cancelled = true
  rc.refreshRequested = false
  if (rc.timer) {
    clearTimeout(rc.timer)
    rc.timer = undefined
  }
  rc.collector?.killNow()
  rc.collector = undefined
}

function reconcile(): void {
  if (!initialized || shuttingDown) return
  const activeSubs = activeSubscriptionList()
  if (activeSubs.length === 0) {
    const hadWork = Boolean(currentRun) || state.status !== 'idle' || state.snapshot !== null
    stopPausedBackgroundRefresh()
    stopCurrentRun()
    abortAllDiskJobs(false, true)
    if (hadWork || Object.keys(state.disk).length > 0) {
      state = { ...EMPTY_STATE, disk: {} }
      broadcastState()
    }
    return
  }

  const visible = activeSubs.some((item) => isSenderWindowActive(item.sender))
  const allManuallyPaused = activeSubs.every((item) => item.manualPaused)
  if (visible && !allManuallyPaused) {
    if (!currentRun) startSampling()
    return
  }

  const wasRunning = Boolean(currentRun)
  stopCurrentRun()
  if (wasRunning) abortAllDiskJobs(true, false)
  const reason: ResourcePauseReason = allManuallyPaused ? 'manual' : 'window-hidden'
  const statusChanged = state.status !== 'paused' || state.reason !== reason
  if (statusChanged) {
    state = { ...state, status: 'paused', reason }
  }
  const backgroundChanged = applyPausedBackground()
  if (statusChanged || backgroundChanged) broadcastState()
  schedulePausedBackgroundRefresh()
  void refreshApiConfigCache().then(() => {
    if (state.status !== 'paused') return
    if (applyPausedBackground()) broadcastState()
  })
}

function registerSubscription(sender: WebContents): Subscription {
  let subscription = subscriptions.get(sender.id)
  if (subscription && subscription.sender === sender) return subscription
  if (subscription) subscription.cleanup()
  const onDestroyed = (): void => {
    unwatchSender(sender)
  }
  const onNavigate = (...args: unknown[]): void => {
    const isInPlace = args[2]
    const isMainFrame = args[3]
    if (isMainFrame === true && isInPlace !== true) unwatchSender(sender)
  }
  sender.once('destroyed', onDestroyed)
  sender.on('did-start-navigation', onNavigate as (...args: any[]) => void)
  subscription = {
    sender,
    manualPaused: false,
    cleanup: () => {
      sender.removeListener('destroyed', onDestroyed)
      sender.removeListener('did-start-navigation', onNavigate as (...args: any[]) => void)
    }
  }
  subscriptions.set(sender.id, subscription)
  return subscription
}

function unwatchSender(sender: WebContents): void {
  const subscription = subscriptions.get(sender.id)
  if (!subscription || subscription.sender !== sender) return
  subscription.cleanup()
  subscriptions.delete(sender.id)
  reconcile()
}

export function watchResources(sender: WebContents): ResourceWatchState {
  registerSubscription(sender)
  reconcile()
  return state
}

export function unwatchResources(sender: WebContents): void {
  unwatchSender(sender)
}

export function setResourcesPaused(sender: WebContents, paused: boolean): ResourceWatchState {
  const subscription = subscriptions.get(sender.id)
  if (!subscription || subscription.sender !== sender) {
    return state
  }
  subscription.manualPaused = Boolean(paused)
  reconcile()
  return state
}

export function refreshResources(sender: WebContents): void {
  if (!subscriptions.has(sender.id)) return
  const rc = currentRun
  if (!rc || rc.cancelled) return
  if (rc.tickInFlight) {
    rc.refreshRequested = true
    return
  }
  if (rc.timer) {
    clearTimeout(rc.timer)
    rc.timer = undefined
  }
  scheduleTick(rc, 0)
}

function pumpDiskQueue(): void {
  if (activeDiskJob || shuttingDown) return
  while (diskQueue.length) {
    const projectId = diskQueue.shift() as string
    const job = diskJobs.get(projectId)
    if (!job) continue
    if (job.abort.signal.aborted) {
      diskJobs.delete(projectId)
      job.resolve({ state: 'cancelled' })
      continue
    }
    activeDiskJob = job
    job.started = true
    void runDiskJob(job)
    return
  }
}

async function runDiskJob(job: DiskJob): Promise<void> {
  const startedAt = Date.now()
  let result: ProjectDiskUsage
  try {
    const measured = await measureDirectoryUsage(job.path, {
      signal: job.abort.signal,
      onProgress: (progress) => {
        if (job.generation !== diskGeneration) return
        if (diskJobs.get(job.projectId) !== job) return
        updateDiskState(job.projectId, {
          state: 'measuring',
          progressBytes: progress.bytes,
          progressFiles: progress.files
        })
      }
    })
    if (measured.cancelled || job.abort.signal.aborted) {
      result = { state: 'cancelled' }
    } else {
      result = {
        state: 'done',
        bytes: measured.bytes,
        files: measured.files,
        directories: measured.directories,
        skipped: measured.skipped,
        measuredAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt
      }
    }
  } catch (error) {
    result = {
      state: 'error',
      error: error instanceof Error ? error.message : '统计目录占用失败',
      durationMs: Date.now() - startedAt
    }
  }
  if (job.generation === diskGeneration && diskJobs.get(job.projectId) === job) {
    updateDiskState(job.projectId, result)
  }
  if (diskJobs.get(job.projectId) === job) diskJobs.delete(job.projectId)
  job.resolve(result)
  if (activeDiskJob === job) activeDiskJob = undefined
  pumpDiskQueue()
}

function abortAllDiskJobs(markCancelled: boolean, clearResults: boolean): void {
  const jobs = [...diskJobs.values()]
  if (jobs.length === 0 && !clearResults) return
  diskGeneration += 1
  diskQueue.length = 0
  diskJobs.clear()
  for (const job of jobs) {
    job.abort.abort()
    if (!job.started) job.resolve({ state: 'cancelled' })
  }
  if (clearResults) {
    const hadDisk = Object.keys(state.disk).length > 0
    state = { ...state, disk: {} }
    if (hadDisk) broadcastState()
    return
  }
  if (!markCancelled) return
  const nextDisk = { ...state.disk }
  let changed = false
  for (const job of jobs) {
    if (nextDisk[job.projectId]?.state === 'measuring') {
      nextDisk[job.projectId] = { state: 'cancelled' }
      changed = true
    }
  }
  if (changed) {
    state = { ...state, disk: nextDisk }
    broadcastState()
  }
}

export async function measureProjectDisk(
  sender: WebContents,
  projectId: string
): Promise<ProjectDiskUsage> {
  const subscription = subscriptions.get(sender.id)
  if (!subscription || subscription.sender !== sender) {
    throw new AppError('RESOURCE_PAGE_INACTIVE', '资源页未打开，无法统计磁盘占用', 400)
  }
  if (!currentRun || state.status === 'paused' || state.status === 'idle') {
    throw new AppError('RESOURCE_SAMPLING_PAUSED', '采样已暂停，请继续采样后再统计磁盘占用', 400)
  }
  const existing = diskJobs.get(projectId)
  if (existing) return existing.promise

  const summaries = await getProjectSummaries(true)
  const project = summaries.find((item) => item.id === projectId)
  if (!project) throw new AppError('PROJECT_NOT_FOUND', '项目不存在', 404)
  if (!project.exists) {
    throw new AppError('PROJECT_PATH_UNAVAILABLE', '项目目录不存在，无法统计磁盘占用', 400)
  }
  if (!subscriptions.has(sender.id) || !currentRun) {
    throw new AppError('RESOURCE_PAGE_INACTIVE', '资源页已关闭，已取消统计磁盘占用', 400)
  }
  const pending = diskJobs.get(projectId)
  if (pending) return pending.promise

  const abort = new AbortController()
  let resolvePromise!: (result: ProjectDiskUsage) => void
  const promise = new Promise<ProjectDiskUsage>((resolve) => {
    resolvePromise = resolve
  })
  const job: DiskJob = {
    projectId,
    path: project.path,
    abort,
    generation: diskGeneration,
    promise,
    resolve: resolvePromise,
    started: false
  }
  diskJobs.set(projectId, job)
  diskQueue.push(projectId)
  updateDiskState(projectId, { state: 'measuring', progressBytes: 0, progressFiles: 0 })
  pumpDiskQueue()
  return promise
}

export function cancelProjectDisk(projectId?: string): void {
  if (!projectId) {
    abortAllDiskJobs(true, false)
    return
  }
  const job = diskJobs.get(projectId)
  if (!job) return
  job.abort.abort()
  if (!job.started) {
    const index = diskQueue.indexOf(projectId)
    if (index >= 0) diskQueue.splice(index, 1)
    diskJobs.delete(projectId)
    if (job.generation === diskGeneration) updateDiskState(projectId, { state: 'cancelled' })
    job.resolve({ state: 'cancelled' })
  }
}

export function invalidateResourceProjects(): void {
  projectsInvalidated = true
}

function attachWindow(window: BrowserWindow): void {
  if (attachedWindows.has(window)) return
  attachedWindows.add(window)
  window.on('minimize', () => reconcile())
  window.on('restore', () => reconcile())
  window.on('hide', () => reconcile())
  window.on('show', () => reconcile())
  window.on('closed', () => reconcile())
}

export function initResourceService(): void {
  if (initialized) return
  initialized = true
  shuttingDown = false
  app.on('browser-window-created', (_event, window) => attachWindow(window))
  for (const window of BrowserWindow.getAllWindows()) attachWindow(window)
  void refreshApiConfigCache()
}

export function shutdownResourceService(): void {
  shuttingDown = true
  stopPausedBackgroundRefresh()
  stopCurrentRun()
  abortAllDiskJobs(false, true)
  for (const subscription of subscriptions.values()) {
    subscription.cleanup()
  }
  subscriptions.clear()
  state = { ...EMPTY_STATE, disk: {} }
}

export function getResourceWatchState(): ResourceWatchState {
  return state
}

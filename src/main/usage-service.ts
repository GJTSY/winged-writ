import { Worker } from 'node:worker_threads'
import { BrowserWindow } from 'electron'
import type { UsageOverview, UsageScanMode, UsageScanProgress, UsageScanState } from '../shared/types.js'
import { IPC } from '../shared/ipc.js'
import { getUsageOverview, getUsageStatus } from '../core/services.js'
import { loadAppConfig } from '../core/config.js'
import type { UsageSyncOptions, UsageSyncResult } from '../core/usage-db.js'

let state: UsageScanState = { running: false }
let activeWorker: Worker | null = null
let startingTask: Promise<UsageScanState> | null = null
let shuttingDown = false
let pendingCompletion: Promise<void> | null = null
let resolveCompletion: (() => void) | null = null

function beginCompletion(): void {
  pendingCompletion = new Promise<void>((resolve) => {
    resolveCompletion = resolve
  })
}

function endCompletion(): void {
  const resolve = resolveCompletion
  resolveCompletion = null
  pendingCompletion = null
  resolve?.()
}

interface WorkerMessage {
  type?: string
  progress?: UsageScanProgress
  result?: UsageSyncResult
  message?: string
}

function broadcast(channel: string, payload?: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, payload)
  }
}

function modeOf(options: UsageSyncOptions): UsageScanMode {
  if (options.rebuild) return 'rebuild'
  return options.force ? 'incremental' : 'incremental'
}

export function getUsageScanState(): UsageScanState {
  return state
}

function completeScan(result: UsageSyncResult, startedAt: number, mode: UsageScanMode): void {
  const finished = Date.now()
  const percent = result.skipped ? 100 : result.ok ? 100 : (state.progress?.percent ?? 0)
  const disabled = Boolean(result.reason && result.reason.includes('关闭'))
  const skippedNoChange = result.skipped && result.ok
  state = {
    running: false,
    mode: result.skipped ? 'incremental' : mode,
    startedAt,
    lastFinishedAt: finished,
    lastError: !result.ok && !disabled ? result.reason : undefined,
    progress: {
      mode,
      phase: 'done',
      processedRows: result.processedRows,
      totalRows: result.processedRows,
      percent,
      startedAt,
      etaMs: 0,
      message: disabled
        ? '用量统计已在设置中关闭'
        : skippedNoChange
          ? '源数据库没有变化'
          : result.ok
            ? '用量索引已更新'
            : (result.reason ?? '用量扫描失败')
    }
  }
  broadcast(IPC.eventUsageChanged)
  endCompletion()
}

export async function startUsageScan(options: UsageSyncOptions = {}): Promise<UsageScanState> {
  if (state.running) return state
  if (startingTask) return startingTask
  const task = startUsageScanInternal(options)
  startingTask = task
  void task.finally(() => {
    if (startingTask === task) startingTask = null
  }).catch(() => undefined)
  return task
}

async function startUsageScanInternal(options: UsageSyncOptions = {}): Promise<UsageScanState> {
  const config = await loadAppConfig()
  if (shuttingDown) return state
  if (!config.usage.enabled) {
    const now = Date.now()
    state = {
      running: false,
      mode: options.rebuild ? 'rebuild' : 'incremental',
      lastFinishedAt: now,
      progress: {
        mode: options.rebuild ? 'rebuild' : 'incremental',
        phase: 'done',
        processedRows: 0,
        totalRows: 0,
        percent: 100,
        startedAt: now,
        etaMs: 0,
        message: '用量统计已在设置中关闭'
      }
    }
    broadcast(IPC.eventUsageProgress, state.progress)
    broadcast(IPC.eventUsageChanged)
    return state
  }
  if (state.running) return state

  shuttingDown = false
  const mode = modeOf(options)
  const startedAt = Date.now()
  state = {
    running: true,
    mode,
    startedAt,
    progress: {
      mode,
      phase: 'sessions',
      processedRows: 0,
      totalRows: 0,
      percent: 0,
      startedAt,
      message: '准备扫描'
    }
  }
  broadcast(IPC.eventUsageProgress, state.progress)
  beginCompletion()

  const workerOptions: Pick<UsageSyncOptions, 'force' | 'dbPath'> & { rebuild?: boolean } = {}
  if (options.force !== undefined) workerOptions.force = options.force
  if (options.dbPath !== undefined) workerOptions.dbPath = options.dbPath
  if (options.rebuild !== undefined) workerOptions.rebuild = options.rebuild

  let worker: Worker
  try {
    worker = new Worker(new URL('./usage-worker.js', import.meta.url), {
      workerData: { options: workerOptions }
    })
  } catch (error) {
    state = {
      running: false,
      mode,
      startedAt,
      lastFinishedAt: Date.now(),
      lastError: error instanceof Error ? error.message : String(error)
    }
    broadcast(IPC.eventUsageChanged)
    endCompletion()
    return state
  }
  activeWorker = worker
  let settled = false
  let lastProgressBroadcast = 0
  const fail = (message: string): void => {
    if (settled) return
    settled = true
    if (activeWorker === worker) activeWorker = null
    if (shuttingDown) {
      endCompletion()
      return
    }
    state = {
      running: false,
      mode,
      startedAt,
      lastFinishedAt: Date.now(),
      lastError: message
    }
    broadcast(IPC.eventUsageChanged)
    endCompletion()
  }

  worker.on('message', (message: WorkerMessage) => {
    if (settled || shuttingDown) return
    if (message?.type === 'progress' && message.progress) {
      const progress = message.progress
      state = { ...state, running: true, mode: progress.mode, progress }
      const now = Date.now()
      if (progress.phase === 'done' || now - lastProgressBroadcast >= 100) {
        lastProgressBroadcast = now
        broadcast(IPC.eventUsageProgress, progress)
      }
      return
    }
    if (message?.type === 'done' && message.result) {
      settled = true
      if (activeWorker === worker) activeWorker = null
      completeScan(message.result, startedAt, mode)
      return
    }
    if (message?.type === 'error') {
      fail(message.message ?? '用量扫描失败')
    }
  })
  worker.on('error', (error) => {
    fail(error instanceof Error ? error.message : String(error))
  })
  worker.on('exit', (code) => {
    if (settled || shuttingDown) return
    fail(code === 0 ? '用量扫描进程意外退出' : `用量扫描进程退出（${code}）`)
  })
  return state
}

export function cancelUsageScan(): void {
  if (state.running) {
    state = {
      ...state,
      progress: state.progress ? { ...state.progress, message: '正在取消…' } : state.progress
    }
  }
  try {
    activeWorker?.postMessage({ type: 'cancel' })
  } catch {
    // Worker may have already exited.
  }
}

export function shutdownUsageWorker(): void {
  shuttingDown = true
  const worker = activeWorker
  activeWorker = null
  if (worker) {
    try {
      worker.postMessage({ type: 'cancel' })
    } catch {
      // Ignore postMessage failures during shutdown.
    }
    void worker.terminate().catch(() => undefined)
  }
  if (state.running) {
    state = { ...state, running: false }
  }
  endCompletion()
}

/** API/旧 IPC 的刷新入口：同样交给 Worker，避免主进程同步扫描。 */
export async function refreshUsageWorker(): Promise<UsageOverview> {
  await startUsageScan({ force: true })
  if (pendingCompletion) await pendingCompletion
  return getUsageOverview({ force: true })
}

export async function getUsageState(): Promise<UsageScanState> {
  const persisted = await getUsageStatus()
  if (state.running) return state
  return {
    ...state,
    running: false,
    lastFinishedAt: persisted.lastScanAt ?? state.lastFinishedAt,
    lastError: state.lastError ?? persisted.error
  }
}

export function scheduleStartupUsageScan(delayMs = 3500): void {
  const timer = setTimeout(() => {
    void startUsageScan({ force: false }).catch(() => {
      // A missing OpenCode database is a normal state.
    })
  }, delayMs)
  timer.unref?.()
}

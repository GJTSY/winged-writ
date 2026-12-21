import { BrowserWindow } from 'electron'
import type { UsageScanMode, UsageScanProgress, UsageScanState } from '../shared/types.js'
import { IPC } from '../shared/ipc.js'
import { getUsageStatus, rebuildUsage, scanUsage } from '../core/services.js'
import { loadAppConfig } from '../core/config.js'
import type { UsageSyncOptions } from '../core/usage-db.js'

let state: UsageScanState = { running: false }
let cancelRequested = false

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

export async function startUsageScan(options: UsageSyncOptions = {}): Promise<UsageScanState> {
  if (state.running) return state
  const config = await loadAppConfig()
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
  cancelRequested = false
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

  void (async () => {
    try {
      const runner = options.rebuild ? rebuildUsage : scanUsage
      const result = await runner({
        ...options,
        shouldCancel: () => cancelRequested,
        onProgress: (progress: UsageScanProgress) => {
          state = { ...state, running: true, mode: progress.mode, progress }
          broadcast(IPC.eventUsageProgress, progress)
        }
      })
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
    } catch (error) {
      state = {
        running: false,
        mode,
        startedAt,
        lastFinishedAt: Date.now(),
        lastError: error instanceof Error ? error.message : String(error)
      }
      broadcast(IPC.eventUsageChanged)
    }
  })()

  return state
}

export function cancelUsageScan(): void {
  cancelRequested = true
  if (state.running) {
    state = {
      ...state,
      progress: state.progress ? { ...state.progress, message: '正在取消…' } : state.progress
    }
  }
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

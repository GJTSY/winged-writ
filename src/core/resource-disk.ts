import fs from 'node:fs/promises'
import path from 'node:path'

export interface DirectoryUsageProgress {
  bytes: number
  files: number
  directories: number
  skipped: number
}

export interface DirectoryUsageResult extends DirectoryUsageProgress {
  cancelled: boolean
}

export interface MeasureDirectoryOptions {
  signal?: AbortSignal
  onProgress?: (progress: DirectoryUsageProgress) => void
  /** 每处理多少个条目让出一次事件循环，默认 200。 */
  yieldEvery?: number
  /** 进度回调最小间隔，默认 200ms。 */
  progressIntervalMs?: number
}

/**
 * 按需统计目录占用：不跟随符号链接或 junction，子目录无权限时计入 skipped 并继续。
 * 不做任何持久化，可随时通过 AbortSignal 取消。
 */
export async function measureDirectoryUsage(
  root: string,
  options: MeasureDirectoryOptions = {}
): Promise<DirectoryUsageResult> {
  const progress: DirectoryUsageProgress = { bytes: 0, files: 0, directories: 0, skipped: 0 }
  const signal = options.signal
  if (signal?.aborted) {
    // 入口即检查取消：空目录也要返回 cancelled:true，而不是等循环体检查。
    options.onProgress?.({ ...progress })
    return { ...progress, cancelled: true }
  }

  const resolved = path.resolve(root)
  let rootStat
  try {
    rootStat = await fs.lstat(resolved)
  } catch {
    throw new Error('项目目录不存在或无法访问')
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('项目路径不是可统计的真实目录')
  }

  const yieldEvery = Math.max(1, options.yieldEvery ?? 200)
  const progressIntervalMs = Math.max(0, options.progressIntervalMs ?? 200)
  let processed = 0
  let lastProgressAt = 0
  let cancelled = false

  const emitProgress = (force = false): void => {
    if (!options.onProgress) return
    const now = Date.now()
    if (!force && now - lastProgressAt < progressIntervalMs) return
    lastProgressAt = now
    options.onProgress({ ...progress })
  }

  async function walk(dir: string, isRoot: boolean): Promise<void> {
    if (signal?.aborted) {
      cancelled = true
      return
    }
    let handle
    try {
      handle = await fs.opendir(dir)
    } catch {
      // 根打开/不可访问失败时抛出固定文案，不透传含绝对路径的底层错误。
      if (isRoot) throw new Error('项目目录不存在或无法访问')
      progress.skipped += 1
      return
    }
    try {
      try {
        for await (const entry of handle) {
          if (signal?.aborted) {
            cancelled = true
            break
          }
          const full = path.join(dir, entry.name)
          let stat
          try {
            stat = await fs.lstat(full)
          } catch {
            progress.skipped += 1
            processed += 1
            continue
          }
          if (stat.isSymbolicLink()) {
            progress.skipped += 1
          } else if (stat.isDirectory()) {
            progress.directories += 1
            await walk(full, false)
            if (cancelled) break
          } else if (stat.isFile()) {
            progress.files += 1
            progress.bytes += stat.size
          } else {
            progress.skipped += 1
          }
          processed += 1
          if (processed % yieldEvery === 0) {
            emitProgress()
            await new Promise<void>((resolve) => setImmediate(resolve))
            if (signal?.aborted) {
              cancelled = true
              break
            }
          }
        }
      } catch {
        if (isRoot) throw new Error('项目目录不存在或无法访问')
        progress.skipped += 1
      }
    } finally {
      // for-await 正常会关闭 dir；提前 break 时显式关闭，忽略重复关闭错误。
      await handle.close().catch(() => undefined)
    }
  }

  await walk(resolved, true)
  emitProgress(true)
  return { ...progress, cancelled }
}

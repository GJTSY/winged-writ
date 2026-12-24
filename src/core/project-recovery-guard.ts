import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs/promises'
import path from 'node:path'
import { AppError } from './errors.js'
import { listDamagedOperationJournals, listOperationJournals } from './project-journal.js'
import { isRegistryLockHeldByCurrentProcess } from './project-lock.js'

const bypassContext = new AsyncLocalStorage<boolean>()

/** 生命周期操作/恢复流程内部写原语时跳过“等待旧日志恢复”的守卫，避免自阻塞或递归恢复。 */
export function withRecoveryGuardBypass<T>(fn: () => Promise<T>): Promise<T> {
  return bypassContext.run(true, fn)
}

export function isRecoveryGuardBypassed(): boolean {
  return bypassContext.getStore() === true
}

async function projectIdFromPath(projectPath: string): Promise<string | null> {
  for (const metaDir of ['.writ', '.skilldeck']) {
    try {
      const text = await fs.readFile(path.join(projectPath, metaDir, 'project.json'), 'utf8')
      const parsed = JSON.parse(text) as { id?: unknown }
      if (typeof parsed.id === 'string' && parsed.id) return parsed.id
    } catch {
      // Try legacy path or skip when unreadable.
    }
  }
  return null
}

async function findAncestorProjectId(targetPath: string): Promise<string | null> {
  let current = path.resolve(targetPath)
  for (let depth = 0; depth < 12; depth += 1) {
    const id = await projectIdFromPath(current)
    if (id) return id
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function unattributedRecoveryError(detail?: string): AppError {
  return new AppError(
    'PROJECT_RECOVERY_REQUIRED',
    `存在未完成或损坏的旧项目操作${detail ? `：${detail}` : ''}，请先恢复后再继续`,
    409
  )
}

/**
 * Q11：旧日志恢复失败/损坏时硬阻塞同项目的新写操作。调用方应已持有项目锁。
 * 存在未完成日志时先尝试幂等恢复；恢复失败或存在损坏日志时抛 PROJECT_RECOVERY_REQUIRED(409)。
 */
export async function assertProjectWritable(projectId: string): Promise<void> {
  if (!projectId || isRecoveryGuardBypassed()) return
  const [journals, damaged] = await Promise.all([
    listOperationJournals(),
    listDamagedOperationJournals()
  ])
  const relevant = journals.filter((item) => item.projectId === projectId)
  // 无法从损坏日志解析 projectId 时保守阻塞所有项目写，直到人工处理或恢复。
  const broken = damaged.filter((item) => !item.projectId || item.projectId === projectId)
  if (!relevant.length && !broken.length) return

  if (isRegistryLockHeldByCurrentProcess()) {
    // 注册表锁内不得反向等待项目锁（ABBA）；直接返回可重试的恢复阻塞。
    throw unattributedRecoveryError(
      [...relevant.map((item) => item.opId), ...broken.map((item) => item.opId)].join('；')
    )
  }

  const { recoverPendingProjectOperations } = await import('./project-lifecycle.js')
  const results = await recoverPendingProjectOperations({ projectId })
  const unresolved = results.filter((item) => !item.ok)
  if (unresolved.length > 0) {
    const detail = unresolved
      .map((item) => `${item.opId}${item.error ? `：${item.error}` : ''}`)
      .join('；')
    throw new AppError(
      'PROJECT_RECOVERY_REQUIRED',
      `存在未完成或损坏的旧项目操作，请先恢复后再继续：${detail}`,
      409,
      { projectId, results: unresolved }
    )
  }
}

export async function assertProjectPathWritable(projectPath: string): Promise<void> {
  if (isRecoveryGuardBypassed()) return
  const id = await projectIdFromPath(projectPath)
  if (id) {
    await assertProjectWritable(id)
    return
  }
  const [journals, damaged] = await Promise.all([
    listOperationJournals(),
    listDamagedOperationJournals()
  ])
  if (journals.length || damaged.length) {
    throw unattributedRecoveryError(
      [...journals.map((item) => item.opId), ...damaged.map((item) => item.opId)].join('；')
    )
  }
}

/** 项目内技能/附属文件写前守卫：沿路径向上找到所属项目并应用同一恢复阻塞。 */
export async function assertContainedPathWritable(targetPath: string): Promise<void> {
  if (isRecoveryGuardBypassed()) return
  const id = await findAncestorProjectId(targetPath)
  if (id) {
    await assertProjectWritable(id)
    return
  }
  await assertProjectPathWritable(targetPath)
}

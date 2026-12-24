import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { APP_DATA_DIR } from './paths.js'
import { AppError } from './errors.js'

export const LOCKS_DIR = path.join(APP_DATA_DIR, 'locks')
const STALE_HEARTBEAT_MS = 60_000
const HEARTBEAT_INTERVAL_MS = 5_000

interface LockFileContent {
  pid: number
  nonce: string
  label: string
  createdAt: number
}

/** 当前异步调用链已持有的锁；仅用于同一调用链内的嵌套重入，不跨并发任务。 */
const lockContext = new AsyncLocalStorage<Set<string>>()
/** 进程内互斥队列：保证同一进程内并发调用也串行化。 */
const queues = new Map<string, Promise<void>>()

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function readLockFile(lockPath: string): Promise<LockFileContent | null> {
  try {
    const text = await fs.readFile(lockPath, 'utf8')
    const data = JSON.parse(text) as Partial<LockFileContent>
    if (typeof data.pid !== 'number' || typeof data.nonce !== 'string') return null
    return {
      pid: data.pid,
      nonce: data.nonce,
      label: typeof data.label === 'string' ? data.label : '',
      createdAt: typeof data.createdAt === 'number' ? data.createdAt : 0
    }
  } catch {
    return null
  }
}

async function isStaleLock(lockPath: string, stat?: { mtimeMs: number }): Promise<boolean> {
  try {
    const fileStat = stat ?? (await fs.stat(lockPath))
    const age = Date.now() - fileStat.mtimeMs
    const content = await readLockFile(lockPath)
    if (!content) return age > 5_000
    // 存活进程（即使心跳延迟）不能仅凭 mtime 判过期，否则长事件循环阻塞会误删活锁。
    if (!isProcessAlive(content.pid)) return age > 1_000
    return false
  } catch {
    return false
  }
}

async function removeOwnLock(lockPath: string, nonce: string): Promise<void> {
  try {
    const current = await readLockFile(lockPath)
    if (!current || current.nonce !== nonce) return
    await fs.rm(lockPath, { force: true })
  } catch {
    // Ignore cleanup failures.
  }
}

async function refreshOwnLock(lockPath: string, nonce: string): Promise<boolean> {
  try {
    const current = await readLockFile(lockPath)
    if (!current || current.nonce !== nonce) return false
    await fs.utimes(lockPath, new Date(), new Date())
    return true
  } catch {
    return false
  }
}

async function tryReclaimStaleLock(lockPath: string): Promise<boolean> {
  const reclaimPath = `${lockPath}.reclaim`
  let handle
  try {
    handle = await fs.open(reclaimPath, 'wx')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const stat = await fs.stat(reclaimPath).catch(() => null)
      if (stat && Date.now() - stat.mtimeMs > 15_000) {
        await fs.rm(reclaimPath, { force: true }).catch(() => undefined)
      }
    }
    return false
  }
  try {
    const stat = await fs.stat(lockPath).catch(() => null)
    if (!stat) return true
    if (!(await isStaleLock(lockPath, stat))) return false
    await fs.rm(lockPath, { force: true })
    return true
  } finally {
    await handle.close().catch(() => undefined)
    await fs.rm(reclaimPath, { force: true }).catch(() => undefined)
  }
}

async function acquireFileLock(
  lockPath: string,
  name: string,
  label: string,
  timeoutMs: number,
  busy: { code: string; message: string }
): Promise<{ nonce: string; release: () => Promise<void> }> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true })
  const nonce = randomUUID()
  const started = Date.now()
  for (;;) {
    try {
      const handle = await fs.open(lockPath, 'wx')
      try {
        const content: LockFileContent = { pid: process.pid, nonce, label, createdAt: Date.now() }
        await handle.writeFile(JSON.stringify(content), 'utf8')
      } finally {
        await handle.close()
      }
      return {
        nonce,
        release: async () => {
          await removeOwnLock(lockPath, nonce)
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (await isStaleLock(lockPath)) {
        const reclaimed = await tryReclaimStaleLock(lockPath)
        if (reclaimed) continue
      }
      if (Date.now() - started >= timeoutMs) {
        throw new AppError(busy.code, busy.message, 409, { lock: name })
      }
      await sleep(80 + Math.floor(Math.random() * 60))
    }
  }
}

async function withNamedLock<T>(
  name: string,
  label: string,
  fn: () => Promise<T>,
  timeoutMs: number,
  busy: { code: string; message: string } = {
    code: 'PROJECT_BUSY',
    message: '另一个项目操作正在进行，请稍后重试（如另一个羽书窗口、CLI 或 MCP 正在修改项目）'
  }
): Promise<T> {
  await fs.mkdir(LOCKS_DIR, { recursive: true })
  const lockPath = path.join(LOCKS_DIR, `${name}.lock`)
  const held = lockContext.getStore()
  // 仅同一异步调用链内允许重入（例如 move 内部调用 updateProject/sync）。
  if (held?.has(lockPath)) return fn()

  const previousTail = queues.get(lockPath) ?? Promise.resolve()
  let releaseQueue!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseQueue = resolve
  })
  const nextTail = previousTail.then(() => gate)
  queues.set(lockPath, nextTail)
  await previousTail.catch(() => undefined)
  try {
    const lock = await acquireFileLock(lockPath, name, label, timeoutMs, busy)
    const timer = setInterval(() => {
      void refreshOwnLock(lockPath, lock.nonce).then((owned) => {
        if (!owned) clearInterval(timer)
      })
    }, HEARTBEAT_INTERVAL_MS)
    timer.unref?.()
    const nextHeld = new Set(held ?? [])
    nextHeld.add(lockPath)
    try {
      return await lockContext.run(nextHeld, fn)
    } finally {
      clearInterval(timer)
      await lock.release()
    }
  } finally {
    releaseQueue()
    if (queues.get(lockPath) === nextTail) queues.delete(lockPath)
  }
}

export interface WithLockOptions {
  timeoutMs?: number
}

/** 项目级互斥锁：同一调用链内可重入；进程内并发排队，跨进程通过锁文件互斥。 */
export async function withProjectLock<T>(
  projectId: string,
  fn: () => Promise<T>,
  options: WithLockOptions = {}
): Promise<T> {
  const sanitized = projectId.replace(/[^a-zA-Z0-9._-]/g, '_')
  return withNamedLock(`project-${sanitized}`, `project:${projectId}`, fn, options.timeoutMs ?? 15_000)
}

/** 注册表/配置索引的短锁；不得在持有期间等待项目锁。 */
export async function withRegistryLock<T>(
  fn: () => Promise<T>,
  options: WithLockOptions = {}
): Promise<T> {
  return withNamedLock('registry', 'registry', fn, options.timeoutMs ?? 10_000)
}

/**
 * 跨进程注入状态锁（固定顺序：project lock → injection-state lock → config lock）。
 * 修改 config.injection / 项目 activeSkillIds 与重建状态文件必须在锁内读最新源并写。
 */
export async function withInjectionStateLock<T>(
  fn: () => Promise<T>,
  options: WithLockOptions = {}
): Promise<T> {
  return withNamedLock('injection-state', 'injection-state', fn, options.timeoutMs ?? 10_000)
}

/** 跨进程配置锁：保护 config.json / app_settings 的读-改-写；不得反向等待 injection-state 锁。 */
export async function withConfigLock<T>(
  fn: () => Promise<T>,
  options: WithLockOptions = {}
): Promise<T> {
  return withNamedLock('config', 'config', fn, options.timeoutMs ?? 10_000)
}

/** 跨进程自动注入规则重算锁：最外层串行化，不得在持有项目/注入状态/用量锁时反向获取。 */
export async function withAutoInjectionLock<T>(fn: () => Promise<T>, options: WithLockOptions = {}): Promise<T> {
  return withNamedLock('auto-injection', 'auto-injection', fn, options.timeoutMs ?? 20_000, {
    code: 'AUTO_RULES_BUSY',
    message: '自动注入规则正在重算，请稍后重试（另一个窗口、CLI 或后台任务可能正在应用规则）'
  })
}

/** 跨进程用量索引锁：扫描/重建/清空不得同时写本地用量表。 */
export async function withUsageLock<T>(
  fn: () => Promise<T>,
  options: WithLockOptions = {}
): Promise<T> {
  return withNamedLock('usage', 'usage', fn, options.timeoutMs ?? 10_000, {
    code: 'USAGE_BUSY',
    message: '用量扫描或历史清空正在进行，请稍后重试（另一个羽书窗口、CLI 或后台扫描可能正在使用本地索引）'
  })
}

function lockPathForName(name: string): string {
  return path.join(LOCKS_DIR, `${name}.lock`)
}

/** 测试/诊断：当前调用链是否持有某个项目锁。 */
export function isProjectLockHeldByCurrentProcess(projectId: string): boolean {
  const sanitized = projectId.replace(/[^a-zA-Z0-9._-]/g, '_')
  return Boolean(lockContext.getStore()?.has(lockPathForName(`project-${sanitized}`)))
}

/** 当前调用链是否持有注册表锁；持锁期间不得等待项目锁（避免 ABBA）。 */
export function isRegistryLockHeldByCurrentProcess(): boolean {
  return Boolean(lockContext.getStore()?.has(lockPathForName('registry')))
}

/** 当前调用链是否持有注入状态锁。 */
export function isInjectionStateLockHeldByCurrentProcess(): boolean {
  return Boolean(lockContext.getStore()?.has(lockPathForName('injection-state')))
}

/** 当前调用链是否持有配置锁。 */
export function isConfigLockHeldByCurrentProcess(): boolean {
  return Boolean(lockContext.getStore()?.has(lockPathForName('config')))
}

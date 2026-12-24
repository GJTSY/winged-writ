import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { LOGS_DIR } from '../core/paths.js'
import { ensureDir } from '../core/fs-utils.js'
import { DIAGNOSTIC_ERROR_LIMIT } from '../shared/diagnostics.js'

const LOG_FILE = path.join(LOGS_DIR, 'app.log')
const MAX_RECENT_ERRORS = DIAGNOSTIC_ERROR_LIMIT
const MAX_MESSAGE_CHARS = 1000
const MAX_STRING_CHARS = 2000
const MAX_STACK_CHARS = 4000
const MAX_DETAILS_CHARS = 4000
const MAX_DEPTH = 6
const MAX_ARRAY_ITEMS = 100
const MAX_OBJECT_KEYS = 200
const MAX_DISK_TAIL_BYTES = 256 * 1024
const LOG_FILE_MAX_BYTES = 2 * 1024 * 1024
const LOG_FILE_ROTATIONS = 5
const recentErrors: string[] = []

const SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|pwd|authorization|cookie|api[-_]?key)/i
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const NEXT_PATH_BOUNDARY = String.raw`(?![A-Za-z]:[\\/]|\/(?:Users|home|root|opt|mnt|var|tmp|private|Volumes|srv|etc|usr|bin|sbin|dev)\/)`
const WINDOWS_ABSOLUTE_PATH_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_])[A-Za-z]:[\\/](?:${NEXT_PATH_BOUNDARY}[^\r\n"\x27\`<>|?*\u3000-\u303f\uff01-\uff5e])+`,
  'g'
)
const UNC_ABSOLUTE_PATH_RE = new RegExp(
  String.raw`(?<![\\A-Za-z0-9_])\\\\[^\\/\r\n"\x27\`<>|?*\u3000-\u303f\uff01-\uff5e]+[\\/](?:${NEXT_PATH_BOUNDARY}[^\r\n"\x27\`<>|?*\u3000-\u303f\uff01-\uff5e])*`,
  'g'
)
const POSIX_USER_PATH_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_:/])\/(?:Users|home|root|opt|mnt|var|tmp|private|Volumes|srv|etc|usr|bin|sbin|dev)\/(?:(?![A-Za-z]:[\\/])[^\r\n"\x27\`<>|?*\u3000-\u303f\uff01-\uff5e])*`,
  'g'
)
const KEY_VALUE_RE =
  /\b(authorization|proxy-authorization|access[_-]?token|refresh[_-]?token|id[_-]?token|token|client[_-]?secret|secret|password|passwd|pwd|cookie|set-cookie|api[_-]?key)\b(["']?\s*[:=]\s*)((?:(?:Bearer|Basic)\s+\S+)|"[^"]*"|'[^']*'|[^\s,;&"']+)/gi

function currentUsername(): string | null {
  try {
    return os.userInfo().username || null
  } catch {
    return null
  }
}

/**
 * 脱敏自由文本（日志消息、Error message/stack 等）：过滤 Bearer token 与
 * token/secret/password/cookie/authorization 之类的 key=value 片段，并替换路径/用户名。
 */
export function redactLogText(value: string, usernameOverride?: string | null): string {
  let next = value
    .replace(BEARER_RE, 'Bearer ***')
    .replace(KEY_VALUE_RE, '$1$2***')
    .replace(WINDOWS_ABSOLUTE_PATH_RE, '<path>')
    .replace(UNC_ABSOLUTE_PATH_RE, '<path>')
    .replace(POSIX_USER_PATH_RE, '<path>')
  const username = usernameOverride === undefined ? currentUsername() : usernameOverride
  if (username && username.length >= 2) {
    try {
      const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      next = next.replace(new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi'), '<user>')
    } catch {
      // Invalid/unsupported username characters are ignored safely.
    }
  }
  return next
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value
}

interface ErrorLike {
  name?: unknown
  message?: unknown
  stack?: unknown
  code?: unknown
  status?: unknown
  details?: unknown
  cause?: unknown
}

function sanitizeError(value: Error, depth: number, seen: WeakSet<object>): unknown {
  if (seen.has(value)) return '[Circular]'
  if (depth > MAX_DEPTH) return '[Error]'
  seen.add(value)
  try {
    const extra = value as unknown as ErrorLike
    const result: Record<string, unknown> = {
      name: typeof value.name === 'string' && value.name ? redactLogText(value.name) : 'Error',
      message: redactLogText(truncate(String(value.message ?? String(value)), MAX_STRING_CHARS))
    }
    if (typeof value.stack === 'string' && value.stack) {
      result.stack = redactLogText(truncate(value.stack, MAX_STACK_CHARS))
    }
    if (extra.code !== undefined) result.code = sanitizeLogValue(extra.code, depth + 1, seen)
    if (extra.status !== undefined) result.status = sanitizeLogValue(extra.status, depth + 1, seen)
    if (extra.details !== undefined) {
      result.details = sanitizeLogValue(extra.details, depth + 1, seen)
    }
    if ('cause' in value && extra.cause !== undefined) {
      result.cause = sanitizeLogValue(extra.cause, depth + 1, seen)
    }
    return result
  } finally {
    seen.delete(value)
  }
}

export function sanitizeLogValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
      return redactLogText(truncate(value, MAX_STRING_CHARS))
    case 'number':
      return Number.isFinite(value) ? value : String(value)
    case 'boolean':
    case 'undefined':
      return value
    case 'bigint':
      return value.toString()
    case 'symbol':
    case 'function':
      return String(value)
    default:
      break
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
  }
  if (value instanceof Error) {
    return sanitizeError(value, depth, seen)
  }
  if (value instanceof Uint8Array) {
    return `[Uint8Array ${value.byteLength} bytes]`
  }
  if (Array.isArray(value)) {
    if (depth > MAX_DEPTH) return '[Array]'
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    try {
      const items = value
        .slice(0, MAX_ARRAY_ITEMS)
        .map((item) => sanitizeLogValue(item, depth + 1, seen))
      if (value.length > MAX_ARRAY_ITEMS) {
        items.push(`... (${value.length - MAX_ARRAY_ITEMS} more)`)
      }
      return items
    } finally {
      seen.delete(value)
    }
  }
  if (typeof value === 'object') {
    if (depth > MAX_DEPTH) return '[Object]'
    if (seen.has(value as object)) return '[Circular]'
    seen.add(value as object)
    try {
      const result: Record<string, unknown> = {}
      let count = 0
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (count >= MAX_OBJECT_KEYS) {
          result['...'] = 'truncated'
          break
        }
        count += 1
        if (SENSITIVE_KEY_RE.test(key)) {
          result[key] = '***'
          continue
        }
        result[key] = sanitizeLogValue(item, depth + 1, seen)
      }
      return result
    } finally {
      seen.delete(value as object)
    }
  }
  return String(value)
}

/** 序列化日志详情：先规范化 Error（保留 name/message/stack/code），再递归脱敏并限制长度。 */
export function safeJson(value: unknown): string {
  try {
    const sanitized = sanitizeLogValue(value)
    const text = JSON.stringify(sanitized)
    if (typeof text !== 'string') return JSON.stringify(String(sanitized))
    return truncate(text, MAX_DETAILS_CHARS)
  } catch {
    try {
      return truncate(redactLogText(String(value)), MAX_DETAILS_CHARS)
    } catch {
      return '"[unserializable]"'
    }
  }
}

function formatLine(level: string, message: string, details?: unknown): string {
  let safeMessage: string
  try {
    safeMessage = truncate(redactLogText(String(message ?? '')), MAX_MESSAGE_CHARS)
  } catch {
    safeMessage = '[message]'
  }
  let suffix = ''
  if (details !== undefined) {
    suffix = ` ${safeJson(details)}`
  }
  return `${new Date().toISOString()} [${level}] ${safeMessage}${suffix}`.slice(
    0,
    MAX_MESSAGE_CHARS + MAX_DETAILS_CHARS + 96
  )
}

let writeChain: Promise<void> = Promise.resolve()

async function rotateLogIfNeeded(incomingBytes: number): Promise<void> {
  const stat = await fs.stat(LOG_FILE).catch(() => null)
  if (!stat?.isFile() || stat.size + incomingBytes <= LOG_FILE_MAX_BYTES) return
  for (let index = LOG_FILE_ROTATIONS - 1; index >= 1; index -= 1) {
    try {
      await fs.rename(`${LOG_FILE}.${index}`, `${LOG_FILE}.${index + 1}`)
    } catch {
      // Older rotation slot may not exist.
    }
  }
  try {
    await fs.rename(LOG_FILE, `${LOG_FILE}.1`)
  } catch {
    // If rotation fails, fall back to appending so diagnostics are not lost.
  }
  try {
    await fs.rm(`${LOG_FILE}.${LOG_FILE_ROTATIONS + 1}`, { force: true })
  } catch {
    // Best effort cleanup.
  }
}

function enqueueLineWrite(line: string): void {
  writeChain = writeChain.then(
    async () => {
      try {
        await ensureDir(LOGS_DIR)
        await rotateLogIfNeeded(Buffer.byteLength(line, 'utf8') + 1)
        await fs.appendFile(LOG_FILE, `${line}\n`, 'utf8')
      } catch {
        // Logging failures (disk full, permission, locked file) must never take the app down.
      }
    },
    () => undefined
  )
}

async function append(level: string, message: string, details?: unknown): Promise<void> {
  let line: string
  try {
    line = formatLine(level, message, details)
  } catch {
    line = `${new Date().toISOString()} [${level}] [log format error]`
  }
  if (level === 'ERROR') {
    recentErrors.push(line)
    if (recentErrors.length > MAX_RECENT_ERRORS) {
      recentErrors.splice(0, recentErrors.length - MAX_RECENT_ERRORS)
    }
  }
  enqueueLineWrite(line)
  try {
    if (level === 'ERROR') console.error(line)
    else console.log(line)
  } catch {
    // Ignore console failures.
  }
  await writeChain
}

export function logInfo(message: string, details?: unknown): void {
  void append('INFO', message, details)
}

export function logWarn(message: string, details?: unknown): void {
  void append('WARN', message, details)
}

export function logError(message: string, details?: unknown): void {
  void append('ERROR', message, details)
}

/** 内存中最近 80 条错误（已格式化、已脱敏），供诊断 IPC 快速读取。 */
export function getRecentErrors(): string[] {
  return [...recentErrors]
}

/** 等待已排队的日志写入完成（诊断导出或测试清理临时目录前使用）；永不 reject。 */
export function flushLogs(): Promise<void> {
  return writeChain
}

export interface ReadRecentErrorsOptions {
  maxLines?: number
  logFile?: string
}

/**
 * 从持久化 app.log 读取最近的 ERROR 行（供 CLI doctor 等独立进程使用）。
 * logger 本身不依赖 Electron；读取失败返回空数组。
 */
export async function readRecentErrorsFromLog(
  options: ReadRecentErrorsOptions = {}
): Promise<string[]> {
  const maxLines = Math.max(1, Math.floor(options.maxLines ?? MAX_RECENT_ERRORS))
  const file = options.logFile ?? LOG_FILE
  const files = [file, ...Array.from({ length: LOG_FILE_ROTATIONS }, (_, index) => `${file}.${index + 1}`)]
  const lines: string[] = []
  for (const candidate of files) {
    try {
      const stat = await fs.stat(candidate)
      if (!stat.isFile() || stat.size === 0) continue
      const start = Math.max(0, stat.size - MAX_DISK_TAIL_BYTES)
      const length = stat.size - start
      const handle = await fs.open(candidate, 'r')
      try {
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await handle.read(buffer, 0, length, start)
        let text = buffer.subarray(0, bytesRead).toString('utf8')
        if (start > 0) {
          const firstNewline = text.indexOf('\n')
          text = firstNewline >= 0 ? text.slice(firstNewline + 1) : ''
        }
        const errorLines = text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.includes('[ERROR]'))
          .map((line) => redactLogText(line))
        lines.unshift(...errorLines)
      } finally {
        await handle.close()
      }
    } catch {
      // Try older rotated files or return what is available.
    }
    if (lines.length >= maxLines) break
  }
  return lines.slice(-maxLines)
}

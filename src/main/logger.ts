import fs from 'node:fs/promises'
import path from 'node:path'
import { LOGS_DIR } from '../core/paths.js'
import { ensureDir } from '../core/fs-utils.js'

const LOG_FILE = path.join(LOGS_DIR, 'app.log')
const recentErrors: string[] = []

async function append(level: string, message: string, details?: unknown): Promise<void> {
  const line = `${new Date().toISOString()} [${level}] ${message}${details ? ` ${safeJson(details)}` : ''}\n`
  if (level === 'ERROR') {
    recentErrors.push(line.trim())
    if (recentErrors.length > 80) recentErrors.shift()
  }
  try {
    await ensureDir(LOGS_DIR)
    await fs.appendFile(LOG_FILE, line, 'utf8')
  } catch {
    // Logging must never take the app down.
  }
  if (level === 'ERROR') console.error(line.trim())
  else console.log(line.trim())
}

function safeJson(value: unknown): string {
  try {
    const text = JSON.stringify(value)
    return text.length > 4000 ? `${text.slice(0, 4000)}…` : text
  } catch {
    return String(value)
  }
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

export function getRecentErrors(): string[] {
  return [...recentErrors]
}

import { execFile, spawn } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { AppError } from '../core/errors.js'
import { pathExists } from '../core/fs-utils.js'
import { resolveOpencodeBin } from '../core/opencode.js'

const execFileAsync = promisify(execFile)

/**
 * Windows Terminal (wt.exe) 会把任意参数中的 `;` 当作子命令分隔符（即使带引号），
 * 引号、控制字符等也会破坏其自定义命令行解析。遇到这些字符直接跳过 wt，
 * 回退到独立 PowerShell 窗口，避免参数拆分或启动失败。
 */
const WT_UNSAFE_CHARS = /[;"'\u0000-\u001f\u007f]/

async function findOnPath(command: string): Promise<string | null> {
  const finder = process.platform === 'win32' ? 'where.exe' : 'which'
  try {
    const { stdout } = await execFileAsync(finder, [command], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 1024 * 1024
    })
    return (
      stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line && !/^INFO:/i.test(line)) ?? null
    )
  } catch {
    return null
  }
}

export function quotePowerShellLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

export function buildPowerShellCommand(bin: string): string {
  return `& ${quotePowerShellLiteral(bin)}`
}

export function buildWindowsTerminalArgs(powerShell: string, bin: string, projectPath: string): string[] {
  return [
    '-w',
    '-1',
    'new-tab',
    '-d',
    projectPath,
    powerShell,
    '-NoLogo',
    '-NoExit',
    '-Command',
    buildPowerShellCommand(bin)
  ]
}

export function buildPowerShellStartArgs(powerShell: string, bin: string): string[] {
  return ['/d', '/s', '/c', 'start', '', powerShell, '-NoLogo', '-NoExit', '-Command', buildPowerShellCommand(bin)]
}

/** 路径/命令含 WT 元字符时不能安全交给 wt.exe，需要直接回退独立 PowerShell。 */
export function canUseWindowsTerminal(powerShell: string, bin: string, projectPath: string): boolean {
  if (!powerShell || !bin || !projectPath) return false
  return ![powerShell, bin, projectPath].some((value) => WT_UNSAFE_CHARS.test(value))
}

async function resolvePowerShell(): Promise<string | null> {
  const override = process.env.WRIT_POWERSHELL
  if (override && (await pathExists(override))) return override

  const found = (await findOnPath('pwsh.exe')) ?? (await findOnPath('powershell.exe'))
  if (found) return found

  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  const fallback = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return (await pathExists(fallback)) ? fallback : null
}

async function resolveWindowsTerminal(): Promise<string | null> {
  const override = process.env.WRIT_WINDOWS_TERMINAL
  if (override && (await pathExists(override))) return override

  const found = await findOnPath('wt.exe')
  if (found) return found

  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData) return null
  const alias = path.join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe')
  return (await pathExists(alias)) ? alias : null
}

export interface DetachedChildLike {
  once(event: string, listener: (...args: any[]) => void): unknown
  removeListener?(event: string, listener: (...args: any[]) => void): unknown
  unref(): void
}

export interface DetachedSpawnOptions {
  cwd: string
  detached: true
  stdio: 'ignore'
  windowsHide: boolean
}

export type DetachedSpawnFn = (
  command: string,
  args: string[],
  options: DetachedSpawnOptions
) => DetachedChildLike

export interface SpawnDetachedOptions {
  spawnFn?: DetachedSpawnFn
  /** 启动后观察早期非零退出/异常关闭的窗口，默认 300ms。 */
  earlyExitWindowMs?: number
}

const DEFAULT_EARLY_EXIT_WINDOW_MS = 300

function commandLabel(command: string): string {
  return path.basename(command) || command
}

function launchErrorMessage(command: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return `启动 ${commandLabel(command)} 失败：${message}`
}

/**
 * 启动分离进程并观察短暂启动窗口：
 * - spawn error / 早期非零退出 / 信号终止 → reject，供调用方回退下一方案；
 * - 早期退出码 0（wt.exe 正常交接可能立即返回 0）或窗口内仍在运行 → resolve；
 * - 窗口结束后再退出不再视为启动失败。
 */
export function spawnDetached(
  command: string,
  args: string[],
  cwd: string,
  options: SpawnDetachedOptions = {}
): Promise<void> {
  return new Promise((resolve, reject) => {
    const spawnFn: DetachedSpawnFn =
      options.spawnFn ??
      ((cmd, cmdArgs, spawnOptions) => spawn(cmd, cmdArgs, spawnOptions) as unknown as DetachedChildLike)
    const windowMs = Math.max(0, options.earlyExitWindowMs ?? DEFAULT_EARLY_EXIT_WINDOW_MS)
    let child: DetachedChildLike
    try {
      child = spawnFn(command, args, {
        cwd,
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      })
    } catch (error) {
      reject(new Error(launchErrorMessage(command, error)))
      return
    }

    let settled = false
    let timer: NodeJS.Timeout | undefined

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      child.removeListener?.('error', onError)
      child.removeListener?.('spawn', onSpawn)
      child.removeListener?.('exit', onExit)
    }

    const succeed = (): void => {
      if (settled) return
      settled = true
      cleanup()
      try {
        child.unref()
      } catch {
        // Ignore unref failures.
      }
      resolve()
    }

    const fail = (message: string): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(message))
    }

    const onError = (error: unknown): void => {
      fail(launchErrorMessage(command, error))
    }

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return
      if (signal) {
        fail(`启动 ${commandLabel(command)} 失败：进程异常关闭（${signal}）`)
        return
      }
      if (code === 0) {
        // wt.exe 正常交接可能立即返回 0；只有非零退出才视为失败并回退。
        succeed()
        return
      }
      fail(`启动 ${commandLabel(command)} 失败：进程提前退出（退出码 ${code ?? '未知'}）`)
    }

    const onSpawn = (): void => {
      try {
        child.unref()
      } catch {
        // Ignore unref failures.
      }
      if (windowMs <= 0) {
        succeed()
        return
      }
      timer = setTimeout(() => {
        timer = undefined
        succeed()
      }, windowMs)
    }

    child.once('error', onError)
    child.once('spawn', onSpawn)
    child.once('exit', onExit)
  })
}

export interface OpenInOpencodeOptions extends SpawnDetachedOptions {
  resolveBin?: () => Promise<string | null>
  resolvePowerShell?: () => Promise<string | null>
  resolveWindowsTerminal?: () => Promise<string | null>
  pathExists?: (target: string) => Promise<boolean>
  comspec?: string
}

export async function openInOpencode(
  projectPath: string,
  options: OpenInOpencodeOptions = {}
): Promise<void> {
  const target = path.resolve(projectPath)
  const exists = options.pathExists ?? pathExists
  if (!(await exists(target))) {
    throw new AppError('PROJECT_NOT_FOUND', `项目路径不存在：${target}`, 404)
  }

  const resolveBin =
    options.resolveBin ??
    (async () => (await resolveOpencodeBin()) ?? (await resolveOpencodeBin(true)))
  const bin = await resolveBin()
  if (!bin) {
    throw new AppError(
      'OPENCODE_NOT_FOUND',
      '未找到 opencode 可执行文件，请先安装 OpenCode 或检查 PATH。',
      400
    )
  }

  const comspec = options.comspec ?? process.env.ComSpec ?? 'cmd.exe'
  const spawnOptions: SpawnDetachedOptions = {
    spawnFn: options.spawnFn,
    earlyExitWindowMs: options.earlyExitWindowMs
  }
  const powerShell = await (options.resolvePowerShell ?? resolvePowerShell)()
  if (!powerShell) {
    // 最差情况：确保至少能在新控制台里启动 opencode。
    try {
      await spawnDetached(comspec, ['/d', '/s', '/c', 'start', '', bin], target, spawnOptions)
      return
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new AppError('OPENCODE_LAUNCH_FAILED', `无法启动 OpenCode：${message}`, 500)
    }
  }

  const terminal = await (options.resolveWindowsTerminal ?? resolveWindowsTerminal)()
  const failures: string[] = []
  if (terminal && canUseWindowsTerminal(powerShell, bin, target)) {
    try {
      await spawnDetached(
        terminal,
        buildWindowsTerminalArgs(powerShell, bin, target),
        target,
        spawnOptions
      )
      return
    } catch (error) {
      // Windows Terminal 不可用/早期非零退出时继续回退到独立 PowerShell 窗口。
      failures.push(error instanceof Error ? error.message : String(error))
    }
  }

  try {
    await spawnDetached(comspec, buildPowerShellStartArgs(powerShell, bin), target, spawnOptions)
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error))
    throw new AppError(
      'OPENCODE_LAUNCH_FAILED',
      `无法启动 OpenCode 终端：${failures.join('；')}`,
      500
    )
  }
}

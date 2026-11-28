import { execFile, spawn } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { AppError } from '../core/errors.js'
import { pathExists } from '../core/fs-utils.js'
import { resolveOpencodeBin } from '../core/opencode.js'

const execFileAsync = promisify(execFile)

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

async function resolvePowerShell(): Promise<string | null> {
  const override = process.env.SKILLDECK_POWERSHELL
  if (override && (await pathExists(override))) return override

  const found = (await findOnPath('pwsh.exe')) ?? (await findOnPath('powershell.exe'))
  if (found) return found

  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  const fallback = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return (await pathExists(fallback)) ? fallback : null
}

async function resolveWindowsTerminal(): Promise<string | null> {
  const override = process.env.SKILLDECK_WINDOWS_TERMINAL
  if (override && (await pathExists(override))) return override

  const found = await findOnPath('wt.exe')
  if (found) return found

  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData) return null
  const alias = path.join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe')
  return (await pathExists(alias)) ? alias : null
}

function spawnDetached(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

export async function openInOpencode(projectPath: string): Promise<void> {
  const target = path.resolve(projectPath)
  if (!(await pathExists(target))) {
    throw new AppError('PROJECT_NOT_FOUND', `项目路径不存在：${target}`, 404)
  }

  let bin = await resolveOpencodeBin()
  if (!bin) bin = await resolveOpencodeBin(true)
  if (!bin) {
    throw new AppError(
      'OPENCODE_NOT_FOUND',
      '未找到 opencode 可执行文件，请先安装 OpenCode 或检查 PATH。',
      400
    )
  }

  const powerShell = await resolvePowerShell()
  if (!powerShell) {
    // 最差情况：确保至少能在新控制台里启动 opencode。
    await spawnDetached(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'start', '', bin], target)
    return
  }

  const terminal = await resolveWindowsTerminal()
  if (terminal) {
    try {
      await spawnDetached(terminal, buildWindowsTerminalArgs(powerShell, bin, target), target)
      return
    } catch {
      // Windows Terminal 不可用时继续回退到独立 PowerShell 窗口。
    }
  }

  await spawnDetached(process.env.ComSpec || 'cmd.exe', buildPowerShellStartArgs(powerShell, bin), target)
}

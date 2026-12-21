import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { InstallCliResult, InstallMcpResult } from '../shared/ipc.js'
import { updateAppConfig } from '../core/config.js'
import { ensureDir, pathExists } from '../core/fs-utils.js'
import { installMcpServer } from '../core/opencode-config.js'
import { CLI_DIR } from '../core/paths.js'

const execFileAsync = promisify(execFile)

export const MIN_NODE_VERSION = '22.13.0'
const MIN_NODE_PARTS: readonly [number, number, number] = [22, 13, 0]

export function parseNodeVersion(output: string): [number, number, number] | null {
  const match = output.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/)
  if (!match) return null
  const parts: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])]
  if (parts.some((part) => !Number.isInteger(part) || part < 0)) return null
  return parts
}

export function isNodeVersionSupported(version: string): boolean {
  const parsed = parseNodeVersion(version)
  if (!parsed) return false
  for (let index = 0; index < 3; index += 1) {
    if (parsed[index] > MIN_NODE_PARTS[index]) return true
    if (parsed[index] < MIN_NODE_PARTS[index]) return false
  }
  return true
}

async function readSystemNodeVersion(): Promise<string> {
  try {
    const { stdout } = await execFileAsync('node', ['--version'], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 64 * 1024
    })
    return stdout.trim()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      throw new Error(`未找到系统 Node.js，请先安装 Node.js ${MIN_NODE_VERSION} 或更高版本。`)
    }
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`无法检测系统 Node.js：${message}`)
  }
}

/** 安装前检查系统 node 可用且版本 >= 22.13.0；失败抛出可读错误且不写任何文件。 */
export async function checkSystemNode(
  readVersion: () => Promise<string> = readSystemNodeVersion
): Promise<string> {
  const raw = await readVersion()
  const parsed = parseNodeVersion(raw)
  if (!parsed) {
    const display = raw.trim() || '空'
    throw new Error(`无法识别系统 Node.js 版本（输出：${display}），需要 ${MIN_NODE_VERSION} 或更高版本。`)
  }
  const current = parsed.join('.')
  if (!isNodeVersionSupported(current)) {
    throw new Error(`系统 Node.js 版本过低（当前 v${current}），需要 ${MIN_NODE_VERSION} 或更高版本。`)
  }
  return `v${current}`
}

/** 延迟导入 Electron，避免纯 Node 单元测试直接加载 electron 入口。 */
export async function getCliSourcePath(): Promise<string> {
  let packaged = false
  try {
    const electron = (await import('electron')) as unknown as { app?: { isPackaged?: boolean } }
    packaged = Boolean(electron.app?.isPackaged)
  } catch {
    packaged = false
  }
  if (packaged) {
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    if (resourcesPath) return path.join(resourcesPath, 'cli', 'writ.cjs')
  }
  return path.join(process.cwd(), 'dist', 'cli', 'writ.cjs')
}

export interface InstallCliOptions {
  sourcePath?: string
  cliDir?: string
  checkNode?: () => Promise<unknown> | unknown
  updateConfig?: (patch: unknown) => Promise<unknown> | unknown
}

async function cleanFiles(files: Array<string | null | undefined>): Promise<void> {
  await Promise.all(
    files.map((file) => (file ? fs.unlink(file).catch(() => undefined) : Promise.resolve()))
  )
}

async function replaceFile(tmp: string, target: string): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fs.rename(tmp, target)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException).code
      if (code && ['EPERM', 'EACCES', 'EBUSY'].includes(code)) {
        await new Promise((resolve) => setTimeout(resolve, 80 * (attempt + 1)))
        continue
      }
      break
    }
  }
  await fs.unlink(tmp).catch(() => undefined)
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

async function restoreFile(target: string, backup: string | null): Promise<void> {
  if (backup) {
    try {
      await fs.rename(backup, target)
      return
    } catch {
      await fs.copyFile(backup, target)
      return
    }
  }
  await fs.unlink(target).catch(() => undefined)
}

export async function installCli(options: InstallCliOptions = {}): Promise<InstallCliResult> {
  const source = options.sourcePath ?? (await getCliSourcePath())
  const cliDir = options.cliDir ?? CLI_DIR
  const checkNode = options.checkNode ?? checkSystemNode
  const updateConfig = options.updateConfig ?? updateAppConfig

  await checkNode()
  if (!(await pathExists(source))) {
    throw new Error(`CLI 构建产物不存在：${source}。请先运行 npm run build:cli`)
  }
  await ensureDir(cliDir)

  const target = path.join(cliDir, 'writ.cjs')
  const cmdPath = path.join(cliDir, 'writ.cmd')
  const token = `${process.pid}.${randomUUID().slice(0, 8)}`
  const tmpCjs = path.join(cliDir, `.writ.cjs.${token}.tmp`)
  const tmpCmd = path.join(cliDir, `.writ.cmd.${token}.tmp`)
  let backupCjs: string | null = null
  let backupCmd: string | null = null
  let replacedCjs = false
  let replacedCmd = false
  let keepBackups = false

  try {
    // 1) 先准备临时文件，任何一步失败都不触碰现有目标。
    await fs.copyFile(source, tmpCjs)
    await fs.writeFile(tmpCmd, '@echo off\r\nnode "%~dp0writ.cjs" %*\r\n', 'utf8')

    // 2) 备份现有文件，供替换失败时回滚。
    if (await pathExists(target)) {
      backupCjs = path.join(cliDir, `.writ.cjs.${token}.bak`)
      await fs.copyFile(target, backupCjs)
    }
    if (await pathExists(cmdPath)) {
      backupCmd = path.join(cliDir, `.writ.cmd.${token}.bak`)
      await fs.copyFile(cmdPath, backupCmd)
    }

    // 3) 原子替换两个文件；第二步失败则恢复第一步的旧版本。
    await replaceFile(tmpCjs, target)
    replacedCjs = true
    await replaceFile(tmpCmd, cmdPath)
    replacedCmd = true

    await cleanFiles([backupCjs, backupCmd])
    backupCjs = null
    backupCmd = null
  } catch (error) {
    const restoreFailures: string[] = []
    if (replacedCmd) {
      try {
        await restoreFile(cmdPath, backupCmd)
      } catch {
        restoreFailures.push('writ.cmd')
      }
    }
    if (replacedCjs) {
      try {
        await restoreFile(target, backupCjs)
      } catch {
        restoreFailures.push('writ.cjs')
      }
    }
    if (restoreFailures.length === 0) {
      await cleanFiles([backupCjs, backupCmd])
    } else {
      // 恢复失败时保留 .bak 文件，避免丢失旧版本。
      keepBackups = true
    }
    throw new Error(`安装 CLI 失败：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    await cleanFiles([tmpCjs, tmpCmd])
    if (!keepBackups) {
      // 成功或已回滚后清理可能残留的备份（正常路径已置 null，这里仅兜底）。
      await cleanFiles([replacedCjs && replacedCmd ? backupCjs : null, replacedCjs && replacedCmd ? backupCmd : null])
    }
  }

  // 4) 文件都成功落盘后才更新配置标志。
  await updateConfig({ opencode: { cliInstalled: true } })
  return { path: cmdPath, command: `"${cmdPath}"` }
}

export async function installMcp(options: InstallCliOptions = {}): Promise<InstallMcpResult> {
  const cli = await installCli(options)
  const configPath = await installMcpServer([cli.path, 'mcp'])
  const updateConfig = options.updateConfig ?? updateAppConfig
  await updateConfig({ opencode: { mcpInstalled: true } })
  return { configPath, command: `${cli.command} mcp` }
}

import { app } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { InstallCliResult, InstallMcpResult } from '../shared/ipc.js'
import { updateAppConfig } from '../core/config.js'
import { atomicWriteText, ensureDir, pathExists } from '../core/fs-utils.js'
import { installMcpServer } from '../core/opencode-config.js'
import { CLI_DIR } from '../core/paths.js'

export function getCliSourcePath(): string {
  if (app.isPackaged) return path.join(process.resourcesPath, 'cli', 'skilldeck.cjs')
  return path.join(process.cwd(), 'dist', 'cli', 'skilldeck.cjs')
}

export async function installCli(): Promise<InstallCliResult> {
  const source = getCliSourcePath()
  if (!(await pathExists(source))) {
    throw new Error(`CLI 构建产物不存在：${source}。请先运行 npm run build:cli`)
  }
  await ensureDir(CLI_DIR)
  const target = path.join(CLI_DIR, 'skilldeck.cjs')
  await fs.copyFile(source, target)
  const cmdPath = path.join(CLI_DIR, 'skilldeck.cmd')
  await atomicWriteText(cmdPath, `@echo off\r\nnode "%~dp0skilldeck.cjs" %*\r\n`)
  await updateAppConfig({ opencode: { cliInstalled: true } })
  return { path: cmdPath, command: `"${cmdPath}"` }
}

export async function installMcp(): Promise<InstallMcpResult> {
  const cli = await installCli()
  const configPath = await installMcpServer([cli.path, 'mcp'])
  await updateAppConfig({ opencode: { mcpInstalled: true } })
  return { configPath, command: `${cli.command} mcp` }
}

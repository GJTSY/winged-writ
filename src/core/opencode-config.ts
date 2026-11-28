import path from 'node:path'
import { applyEdits, modify, parse } from 'jsonc-parser'
import { atomicWriteText, backupFile, ensureDir, pathExists, readTextFile } from './fs-utils.js'
import { getOpencodeConfigDir } from './paths.js'

export async function findGlobalOpencodeConfig(): Promise<string> {
  const dir = getOpencodeConfigDir()
  const candidates = [path.join(dir, 'opencode.jsonc'), path.join(dir, 'opencode.json')]
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate
  }
  return candidates[0]
}

export async function installMcpServer(command: string[]): Promise<string> {
  const target = await findGlobalOpencodeConfig()
  await ensureDir(path.dirname(target))
  let text = ''
  if (await pathExists(target)) {
    const info = await readTextFile(target)
    text = info.text
  }
  if (!text.trim()) {
    text = `${JSON.stringify({ $schema: 'https://opencode.ai/config.json' }, null, 2)}\n`
  }
  const errors: unknown[] = []
  const value = parse(text, errors as never, { allowTrailingComma: true, disallowComments: false }) as
    | Record<string, unknown>
    | undefined
  if (errors.length) throw new Error('全局 OpenCode 配置解析失败，请先手动检查 opencode.jsonc')
  const config = value && typeof value === 'object' ? value : {}
  const mcp =
    config.mcp && typeof config.mcp === 'object' && !Array.isArray(config.mcp)
      ? ({ ...(config.mcp as Record<string, unknown>) } as Record<string, unknown>)
      : {}
  const servers =
    mcp.servers && typeof mcp.servers === 'object' && !Array.isArray(mcp.servers)
      ? ({ ...(mcp.servers as Record<string, unknown>) } as Record<string, unknown>)
      : {}
  // Clean up the MCP entry written by the old version.
  if (Object.prototype.hasOwnProperty.call(servers, 'skilldeck')) delete servers.skilldeck
  servers.writ = {
    type: 'local',
    command,
    codemode: false
  }
  mcp.servers = servers
  config.mcp = mcp
  if (!config.$schema) config.$schema = 'https://opencode.ai/config.json'
  const edits = modify(text, ['mcp'], config.mcp, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' }
  })
  const next = applyEdits(text, edits)
  if (await pathExists(target)) {
    await backupFile(target, 'config', 'opencode-global', path.basename(target))
  }
  await atomicWriteText(target, next)
  return target
}

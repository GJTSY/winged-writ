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
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: '\n' }
  let next = text
  const applyModify = (path: Array<string | number>, value: unknown): void => {
    next = applyEdits(next, modify(next, path, value, { formattingOptions }))
  }
  if (!config.$schema) {
    applyModify(['$schema'], 'https://opencode.ai/config.json')
  }
  const mcp = config.mcp && typeof config.mcp === 'object' && !Array.isArray(config.mcp)
    ? (config.mcp as Record<string, unknown>)
    : null
  const servers =
    mcp?.servers && typeof mcp.servers === 'object' && !Array.isArray(mcp.servers)
      ? (mcp.servers as Record<string, unknown>)
      : null
  if (servers && Object.prototype.hasOwnProperty.call(servers, 'skilldeck')) {
    applyModify(['mcp', 'servers', 'skilldeck'], undefined)
  }
  applyModify(
    ['mcp', 'servers', 'writ'],
    {
      type: 'local',
      command,
      codemode: false
    }
  )
  if (await pathExists(target)) {
    await backupFile(target, 'config', 'opencode-global', path.basename(target))
  }
  await atomicWriteText(target, next)
  return target
}

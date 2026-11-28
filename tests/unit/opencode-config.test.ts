import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parse } from 'jsonc-parser'

const root = path.join(os.tmpdir(), `writ-opencode-config-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')

const configPath = path.join(root, 'xdg', 'opencode', 'opencode.jsonc')
const { installMcpServer } = await import('../../src/core/opencode-config')

beforeAll(async () => {
  await fs.mkdir(path.dirname(configPath), { recursive: true })
  await fs.writeFile(
    configPath,
    `{
  // keep my comment
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-local-ollama"],
  "permissions": [
    { "action": "shell", "resource": "rm -rf *", "effect": "deny" }
  ],
  "mcp": {
    "servers": {
      "other": { "type": "local", "command": ["other-mcp"] },
      "skilldeck": { "type": "local", "command": ["old-cli", "mcp"] }
    }
  }
}
`,
    'utf8'
  )
})

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

describe('global OpenCode MCP installation', () => {
  it('preserves comments, unrelated keys and existing servers', async () => {
    const target = await installMcpServer(['C:\\Tools\\writ.cmd', 'mcp'])
    expect(target).toBe(configPath)
    const raw = await fs.readFile(configPath, 'utf8')
    expect(raw).toContain('// keep my comment')
    expect(raw).toContain('opencode-local-ollama')
    expect(raw).toContain('rm -rf *')
    const errors: unknown[] = []
    const value = parse(raw, errors as never, { allowTrailingComma: true }) as {
      mcp?: { servers?: Record<string, { command?: string[]; type?: string }> }
    }
    expect(errors).toEqual([])
    expect(value.mcp?.servers?.other?.command).toEqual(['other-mcp'])
    expect(value.mcp?.servers?.skilldeck).toBeUndefined()
    expect(value.mcp?.servers?.writ?.type).toBe('local')
    expect(value.mcp?.servers?.writ?.command).toEqual(['C:\\Tools\\writ.cmd', 'mcp'])
  })
})

import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = path.join(os.tmpdir(), `writ-classify-api-${randomUUID()}`)
const appHome = path.join(root, 'appdata')
const xdgConfig = path.join(root, 'xdg')
const homeDir = path.join(root, 'home')
const emptyBin = path.join(root, 'empty-bin')
process.env.WRIT_HOME = appHome
process.env.WRIT_DB = path.join(appHome, 'data', 'writ.db')
process.env.XDG_CONFIG_HOME = xdgConfig
process.env.WRIT_SKIP_MIGRATION = '1'
process.env.USERPROFILE = homeDir
process.env.HOME = homeDir
process.env.PATH = emptyBin

await fs.mkdir(emptyBin, { recursive: true })
await fs.mkdir(homeDir, { recursive: true })
const apiSkillDir = path.join(xdgConfig, 'opencode', 'skills', 'api-classify-demo')
await fs.mkdir(apiSkillDir, { recursive: true })
await fs.writeFile(
  path.join(apiSkillDir, 'SKILL.md'),
  ['---', 'name: API Classify Demo', 'description: 用于验证分类 REST 写入；返回测试结果。', '---', '', '# Demo', '', '## 步骤', '', '1. 测试。'].join('\n')
)

const apiServer = await import('../../src/main/api-server.js')
const configModule = await import('../../src/core/config.js')
const db = await import('../../src/core/db.js')
const scanner = await import('../../src/core/scanner.js')

const tsxCli = path.resolve('node_modules', 'tsx', 'dist', 'cli.mjs')
const cliEntry = path.resolve('src', 'cli', 'index.ts')

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsxCli, cliEntry, ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ...env, NODE_NO_WARNINGS: '1' },
      windowsHide: true
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

let app: Awaited<ReturnType<typeof apiServer.createApp>>
let token = ''
let apiKey = ''

beforeAll(async () => {
  app = await apiServer.createApp()
  token = (await configModule.loadAppConfig()).api.token
  const scan = await scanner.scanSkills({ includeBuiltins: false, queryOpencode: false })
  apiKey = scan.skills.find((skill) => skill.id === 'api-classify-demo')?.key ?? ''
  expect(apiKey).toBeTruthy()
})

afterAll(async () => {
  await apiServer.stopApiServer()
  db.closeAppDb()
  const logger = await import('../../src/main/logger.js')
  await logger.flushLogs()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined)
})

describe('classification REST and CLI', () => {
  it('PUT/DELETE /skills/:key/classification validates, persists and OpenAPI documents it', async () => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    const put = await app.request(`/api/v1/skills/${encodeURIComponent(apiKey)}/classification`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ tier: '器术', domains: ['Android'], scenarios: ['设备/生活折腾'] })
    })
    expect(put.status, await put.clone().text()).toBe(200)
    const classification = (await put.json()) as Record<string, unknown>
    expect(classification).toMatchObject({
      tier: '器术',
      domains: ['移动端'],
      scenarios: ['设备/生活折腾'],
      origin: 'manual',
      ruleVersion: 2
    })

    const detail = await app.request(`/api/v1/skills/${encodeURIComponent(apiKey)}`, { headers })
    expect(detail.status).toBe(200)
    expect(((await detail.json()) as { classification?: { tier?: string } }).classification?.tier).toBe('器术')

    const invalidEmpty = await app.request(`/api/v1/skills/${encodeURIComponent(apiKey)}/classification`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({})
    })
    expect(invalidEmpty.status).toBe(400)
    const invalidTier = await app.request(`/api/v1/skills/${encodeURIComponent(apiKey)}/classification`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ tier: '仙' })
    })
    expect(invalidTier.status).toBe(400)
    const invalidExtra = await app.request(`/api/v1/skills/${encodeURIComponent(apiKey)}/classification`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ tier: '器', extra: true })
    })
    expect(invalidExtra.status).toBe(400)
    const unauthorized = await app.request(`/api/v1/skills/${encodeURIComponent(apiKey)}/classification`, {
      method: 'PUT',
      body: JSON.stringify({ tier: '器' })
    })
    expect(unauthorized.status).toBe(401)

    const cleared = await app.request(`/api/v1/skills/${encodeURIComponent(apiKey)}/classification`, {
      method: 'DELETE',
      headers
    })
    expect(cleared.status).toBe(200)
    expect(await cleared.json()).toEqual({ cleared: true })
    const clearedDetail = await app.request(`/api/v1/skills/${encodeURIComponent(apiKey)}`, { headers })
    expect(((await clearedDetail.json()) as { classification?: unknown }).classification).toBeUndefined()

    const openapi = await app.request('/openapi.json')
    const document = (await openapi.json()) as { paths: Record<string, unknown> }
    expect(document.paths['/api/v1/skills/{key}/classification']).toBeTruthy()
  })

  it('CLI classify/export/import commands work and fail non-zero on conflicts', async () => {
    const cliRoot = path.join(root, 'cli-app')
    const cliXdg = path.join(root, 'cli-xdg')
    const cliHome = path.join(root, 'cli-home')
    await fs.mkdir(cliHome, { recursive: true })
    await fs.mkdir(path.join(cliXdg, 'opencode', 'skills', 'cli-classify-demo'), { recursive: true })
    await fs.writeFile(
      path.join(cliXdg, 'opencode', 'skills', 'cli-classify-demo', 'SKILL.md'),
      ['---', 'name: CLI Classify Demo', 'description: 用于验证分类 CLI；返回测试结果。', '---', '', '# CLI Demo'].join('\n')
    )
    const env = {
      WRIT_HOME: cliRoot,
      XDG_CONFIG_HOME: cliXdg,
      APPDATA: cliRoot,
      USERPROFILE: cliHome,
      HOME: cliHome,
      PATH: emptyBin
    }
    const listed = await runCli(['skills', 'list', '--json'], env)
    expect(listed.code, listed.stderr).toBe(0)
    const listedData = JSON.parse(listed.stdout) as { skills: Array<{ key: string; id: string }> }
    const key = listedData.skills.find((skill) => skill.id === 'cli-classify-demo')?.key
    expect(key).toBeTruthy()

    const classified = await runCli(
      ['skills', 'classify', key!, '--tier', '器术', '--domains', 'Android,数据库', '--scenarios', '学习/作业', '--json'],
      env
    )
    expect(classified.code, classified.stderr).toBe(0)
    const parsed = JSON.parse(classified.stdout) as { classification: Record<string, unknown> }
    expect(parsed.classification).toMatchObject({
      tier: '器术',
      domains: ['移动端', '数据库'],
      scenarios: ['学习/作业'],
      origin: 'manual',
      ruleVersion: 2
    })

    const exportFile = path.join(root, 'cli-classifications.json')
    const exported = await runCli(['skills', 'classification', 'export', exportFile, '--json'], env)
    expect(exported.code, exported.stderr).toBe(0)
    expect(JSON.parse(exported.stdout)).toMatchObject({ count: 1, path: exportFile })
    const conflict = await runCli(['skills', 'classification', 'export', exportFile, '--json'], env)
    expect(conflict.code).not.toBe(0)
    const overwritten = await runCli(
      ['skills', 'classification', 'export', exportFile, '--overwrite', '--json'],
      env
    )
    expect(overwritten.code, overwritten.stderr).toBe(0)

    const cleared = await runCli(['skills', 'classify', key!, '--clear', '--json'], env)
    expect(cleared.code, cleared.stderr).toBe(0)
    expect(JSON.parse(cleared.stdout)).toEqual({ cleared: true })
    const clearedDry = await runCli(['skills', 'classification', 'import', exportFile, '--json'], env)
    expect(clearedDry.code, clearedDry.stderr).toBe(0)
    expect(JSON.parse(clearedDry.stdout)).toMatchObject({ added: 1, overwritten: 0 })
    const clearedAgain = await runCli(['skills', 'classify', key!, '--clear', '--json'], env)
    expect(clearedAgain.code).toBe(0)
    const dry = await runCli(
      ['skills', 'classification', 'import', exportFile, '--dry-run', '--json'],
      env
    )
    expect(dry.code, dry.stderr).toBe(0)
    expect(JSON.parse(dry.stdout)).toMatchObject({ dryRun: true, added: 1 })
    const imported = await runCli(
      ['skills', 'classification', 'import', exportFile, '--mode', 'prefer-incoming', '--json'],
      env
    )
    expect(imported.code, imported.stderr).toBe(0)
    expect(JSON.parse(imported.stdout)).toMatchObject({ added: 1 })
    const badMode = await runCli(['skills', 'classification', 'import', exportFile, '--mode', 'bad'], env)
    expect(badMode.code).not.toBe(0)
  }, 60000)
})

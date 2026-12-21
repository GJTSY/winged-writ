import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MIN_NODE_VERSION,
  checkSystemNode,
  installCli,
  isNodeVersionSupported,
  parseNodeVersion
} from '../../src/main/cli-install'

const roots: string[] = []

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'writ-cli-install-'))
  roots.push(root)
  return root
}

async function makeSource(): Promise<string> {
  const root = await makeRoot()
  const source = path.join(root, 'writ.cjs')
  await fs.writeFile(source, '#!/usr/bin/env node\r\nconsole.log("new-cli")\r\n', 'utf8')
  return source
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('node version check', () => {
  it('parses and compares against the 22.13.0 minimum', () => {
    expect(MIN_NODE_VERSION).toBe('22.13.0')
    expect(parseNodeVersion('v22.13.0')).toEqual([22, 13, 0])
    expect(parseNodeVersion('24.14.0\r\n')).toEqual([24, 14, 0])
    expect(parseNodeVersion('not-a-version')).toBeNull()
    expect(isNodeVersionSupported('v22.13.0')).toBe(true)
    expect(isNodeVersionSupported('v22.13.1')).toBe(true)
    expect(isNodeVersionSupported('v24.0.0')).toBe(true)
    expect(isNodeVersionSupported('v22.12.9')).toBe(false)
    expect(isNodeVersionSupported('v22.9.99')).toBe(false)
    expect(isNodeVersionSupported('v20.20.0')).toBe(false)
  })

  it('fails with readable errors when node is missing or too old', async () => {
    await expect(checkSystemNode(async () => 'v22.12.9')).rejects.toThrow(/版本过低.*22\.13\.0/)
    await expect(checkSystemNode(async () => '')).rejects.toThrow(/无法识别/)
    await expect(checkSystemNode(async () => 'v22.13.0')).resolves.toBe('v22.13.0')
    await expect(
      checkSystemNode(async () => {
        throw new Error('未找到系统 Node.js')
      })
    ).rejects.toThrow(/未找到系统 Node\.js/)
  })
})

describe('installCli', () => {
  it('checks node before writing anything and does not create half-installed state', async () => {
    const source = await makeSource()
    const cliDir = path.join(await makeRoot(), 'cli')
    const updateConfig = vi.fn()
    await expect(
      installCli({
        sourcePath: source,
        cliDir,
        checkNode: async () => {
          throw new Error('node 版本过低')
        },
        updateConfig
      })
    ).rejects.toThrow(/node 版本过低/)
    expect(updateConfig).not.toHaveBeenCalled()
    await expect(fs.access(cliDir)).rejects.toThrow()
  })

  it('installs writ.cjs and writ.cmd atomically and updates the config flag last', async () => {
    const source = await makeSource()
    const cliDir = path.join(await makeRoot(), 'cli')
    const updates: unknown[] = []
    const result = await installCli({
      sourcePath: source,
      cliDir,
      checkNode: async () => undefined,
      updateConfig: async (patch) => {
        // 配置更新发生在两个文件都安装成功之后。
        const cjs = await fs.readFile(path.join(cliDir, 'writ.cjs'), 'utf8')
        const cmd = await fs.readFile(path.join(cliDir, 'writ.cmd'), 'utf8')
        expect(cjs).toContain('new-cli')
        expect(cmd).toContain('node "%~dp0writ.cjs" %*')
        expect((await fs.readdir(cliDir)).filter((name) => name.endsWith('.tmp') || name.endsWith('.bak'))).toEqual([])
        updates.push(patch)
      }
    })
    expect(result.path).toBe(path.join(cliDir, 'writ.cmd'))
    expect(result.command).toBe(`"${path.join(cliDir, 'writ.cmd')}"`)
    expect(updates).toEqual([{ opencode: { cliInstalled: true } }])
    const entries = await fs.readdir(cliDir)
    expect(entries.sort()).toEqual(['writ.cjs', 'writ.cmd'])
  })

  it('rolls back to the old version when the second replacement fails', async () => {
    const source = await makeSource()
    const cliDir = path.join(await makeRoot(), 'cli')
    await fs.mkdir(cliDir, { recursive: true })
    const oldCjs = '#!/usr/bin/env node\r\nconsole.log("old-cli")\r\n'
    const oldCmd = '@echo off\r\nnode "%~dp0writ.cjs" %*\r\necho old\r\n'
    await fs.writeFile(path.join(cliDir, 'writ.cjs'), oldCjs, 'utf8')
    await fs.writeFile(path.join(cliDir, 'writ.cmd'), oldCmd, 'utf8')

    const updateConfig = vi.fn()
    const originalRename = fs.rename.bind(fs)
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      // 替换 writ.cmd 的临时文件始终失败；恢复旧 writ.cjs 的 rename 不受影响。
      if (String(from).includes('.writ.cmd.') && String(from).endsWith('.tmp')) {
        const error = new Error('simulated lock failure') as NodeJS.ErrnoException
        error.code = 'EACCES'
        throw error
      }
      return originalRename(from, to)
    })

    await expect(
      installCli({
        sourcePath: source,
        cliDir,
        checkNode: async () => undefined,
        updateConfig
      })
    ).rejects.toThrow(/安装 CLI 失败/)
    spy.mockRestore()
    expect(updateConfig).not.toHaveBeenCalled()
    expect(await fs.readFile(path.join(cliDir, 'writ.cjs'), 'utf8')).toBe(oldCjs)
    expect(await fs.readFile(path.join(cliDir, 'writ.cmd'), 'utf8')).toBe(oldCmd)
    const entries = await fs.readdir(cliDir)
    expect(entries.sort()).toEqual(['writ.cjs', 'writ.cmd'])
  })

  it('keeps the old version when the CLI source artifact is missing', async () => {
    const cliDir = path.join(await makeRoot(), 'cli')
    const updateConfig = vi.fn()
    await expect(
      installCli({
        sourcePath: path.join(cliDir, 'missing.cjs'),
        cliDir,
        checkNode: async () => undefined,
        updateConfig
      })
    ).rejects.toThrow(/构建产物不存在/)
    expect(updateConfig).not.toHaveBeenCalled()
  })
})

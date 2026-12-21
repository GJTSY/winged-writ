import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const root = path.join(os.tmpdir(), `writ-directories-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.WRIT_SKIP_MIGRATION = '1'
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')
process.env.APPDATA = path.join(root, 'appdata-roaming')

const directories = await import('../../src/core/directories')

const workspace = path.join(root, 'workspace')

beforeAll(async () => {
  await fs.mkdir(workspace, { recursive: true })
})

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

describe('project directories and names', () => {
  it('inspects directories without creating anything', async () => {
    expect(await directories.inspectDirectory('')).toMatchObject({ ok: false, code: 'EMPTY' })
    expect(await directories.inspectDirectory('relative/path')).toMatchObject({
      ok: false,
      code: 'NOT_ABSOLUTE'
    })
    const missing = path.join(root, 'missing-dir')
    expect(await directories.inspectDirectory(missing)).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    await expect(fs.stat(missing)).rejects.toMatchObject({ code: 'ENOENT' })

    const file = path.join(root, 'file.txt')
    await fs.writeFile(file, 'x', 'utf8')
    expect(await directories.inspectDirectory(file)).toMatchObject({
      ok: false,
      exists: true,
      isDirectory: false,
      code: 'NOT_DIRECTORY'
    })

    const valid = await directories.inspectDirectory(workspace)
    expect(valid).toMatchObject({ ok: true, exists: true, isDirectory: true, writable: true })
    expect(valid.path).toBe(path.resolve(workspace))
  })

  it('validates display names and folder names separately', () => {
    expect(directories.validateProjectDisplayName('  羽书：演示  ')).toBe('羽书：演示')
    expect(() => directories.validateProjectDisplayName('   ')).toThrowError(/不能为空/)
    expect(() => directories.validateProjectDisplayName('a\nb')).toThrowError(/控制字符/)
    expect(() => directories.validateProjectDisplayName('x'.repeat(101))).toThrowError(/100/)

    expect(directories.validateProjectFolderName('  正常 项目-1  ')).toBe('正常 项目-1')
    for (const bad of ['', 'CON', 'nul.txt', 'bad/name', 'trail.', 'x'.repeat(81)]) {
      expect(() => directories.validateProjectFolderName(bad)).toThrowError(/项目/)
    }
  })

  it('normalizes default project root and rejects restricted locations', async () => {
    expect(await directories.normalizeDefaultProjectRoot('   ')).toBe('')
    expect(await directories.normalizeDefaultProjectRoot(workspace)).toBe(path.resolve(workspace))
    await expect(
      directories.normalizeDefaultProjectRoot(path.join(root, 'missing-root'))
    ).rejects.toMatchObject({ code: 'INVALID_DEFAULT_PROJECT_ROOT' })
    await expect(
      directories.normalizeDefaultProjectRoot(path.parse(path.resolve(root)).root)
    ).rejects.toMatchObject({ code: 'INVALID_DEFAULT_PROJECT_ROOT' })
    await expect(
      directories.normalizeDefaultProjectRoot(path.join(root, 'appdata'))
    ).rejects.toMatchObject({ code: 'INVALID_DEFAULT_PROJECT_ROOT' })
  })
})

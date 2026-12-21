import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { measureDirectoryUsage } from '../../src/core/resource-disk.js'

const roots: string[] = []

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'writ-resource-disk-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('measureDirectoryUsage', () => {
  it('counts files and directories, skips symlinks/junctions and reports progress', async () => {
    const root = await makeRoot()
    const project = path.join(root, 'project')
    const outside = path.join(root, 'outside')
    await fs.mkdir(path.join(project, 'src', 'nested'), { recursive: true })
    await fs.mkdir(outside, { recursive: true })
    await fs.writeFile(path.join(project, 'README.md'), '12345', 'utf8')
    await fs.writeFile(path.join(project, 'src', 'a.ts'), '1234567', 'utf8')
    await fs.writeFile(path.join(project, 'src', 'nested', 'b.ts'), '123', 'utf8')
    await fs.writeFile(path.join(outside, 'huge.bin'), Buffer.alloc(4096, 1))
    let linked = false
    try {
      await fs.symlink(outside, path.join(project, 'link-out'), process.platform === 'win32' ? 'junction' : 'dir')
      linked = true
    } catch {
      // 某些环境不允许创建 symlink/junction，不阻塞其余断言。
    }

    const progress: Array<{ files: number; bytes: number }> = []
    const result = await measureDirectoryUsage(project, {
      yieldEvery: 2,
      progressIntervalMs: 0,
      onProgress: (item) => progress.push({ files: item.files, bytes: item.bytes })
    })
    expect(result.cancelled).toBe(false)
    expect(result.files).toBe(3)
    expect(result.directories).toBe(2)
    expect(result.bytes).toBe(5 + 7 + 3)
    expect(result.skipped).toBe(linked ? 1 : 0)
    expect(progress.length).toBeGreaterThan(0)
    expect(progress[progress.length - 1].files).toBe(3)
  })

  it('supports cancellation and rejects missing roots', async () => {
    const root = await makeRoot()
    await fs.writeFile(path.join(root, 'a.txt'), 'hello', 'utf8')
    const controller = new AbortController()
    controller.abort()
    const cancelled = await measureDirectoryUsage(root, { signal: controller.signal })
    expect(cancelled.cancelled).toBe(true)
    expect(cancelled.files).toBe(0)

    await expect(
      measureDirectoryUsage(path.join(root, 'does-not-exist'))
    ).rejects.toThrow(/不存在|无法访问/)
  })

  it('returns cancelled:true when an empty directory is already aborted', async () => {
    const root = await makeRoot()
    const empty = path.join(root, 'empty')
    await fs.mkdir(empty)
    const controller = new AbortController()
    controller.abort()
    const result = await measureDirectoryUsage(empty, { signal: controller.signal })
    expect(result).toEqual({ bytes: 0, files: 0, directories: 0, skipped: 0, cancelled: true })
  })

  it('rejects a symlinked root instead of following it', async () => {
    const root = await makeRoot()
    const target = path.join(root, 'target')
    const link = path.join(root, 'link')
    await fs.mkdir(target)
    let linked = false
    try {
      await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
      linked = true
    } catch {
      // 无权限创建链接时跳过。
    }
    if (!linked) return
    await expect(measureDirectoryUsage(link)).rejects.toThrow(/真实目录/)
  })

  it('throws a static message without leaking the root path when root opendir fails', async () => {
    const root = await makeRoot()
    const absoluteHint = path.join(root, 'private-user-folder')
    await fs.mkdir(absoluteHint)
    const spy = vi.spyOn(fs, 'opendir').mockRejectedValueOnce(
      Object.assign(new Error(`EACCES: permission denied, opendir '${absoluteHint}'`), {
        code: 'EACCES'
      })
    )
    let caught: unknown
    try {
      await measureDirectoryUsage(absoluteHint)
    } catch (error) {
      caught = error
    }
    expect(spy).toHaveBeenCalled()
    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toBe('项目目录不存在或无法访问')
    expect(message).not.toContain(absoluteHint)
    expect(message).not.toContain(root)
  })
})

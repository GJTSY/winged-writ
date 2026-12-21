import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'

export interface TreeStatEntry {
  relative: string
  type: 'dir' | 'file' | 'link'
  size: number
  mtimeMs: number
  link?: string
}

export interface TreeDigestResult {
  digest: string
  files: number
  directories: number
  links: number
  totalBytes: number
}

function normalizeLinkTarget(link: string): string {
  return link.replaceAll('\\', '/')
}

async function walkStats(root: string): Promise<TreeStatEntry[]> {
  const entries: TreeStatEntry[] = []
  async function walk(dir: string, prefix: string): Promise<void> {
    const items = await fs.readdir(dir, { withFileTypes: true })
    items.sort((a, b) => a.name.localeCompare(b.name))
    for (const item of items) {
      const full = path.join(dir, item.name)
      const relative = prefix ? `${prefix}/${item.name}` : item.name
      const lstat = await fs.lstat(full)
      if (lstat.isSymbolicLink()) {
        let link = ''
        try {
          link = normalizeLinkTarget(await fs.readlink(full))
        } catch {
          link = ''
        }
        entries.push({ relative, type: 'link', size: 0, mtimeMs: lstat.mtimeMs, link })
        continue
      }
      if (lstat.isDirectory()) {
        entries.push({ relative, type: 'dir', size: 0, mtimeMs: lstat.mtimeMs })
        await walk(full, relative)
        continue
      }
      if (lstat.isFile()) {
        entries.push({ relative, type: 'file', size: lstat.size, mtimeMs: lstat.mtimeMs })
      }
    }
  }
  await walk(root, '')
  return entries
}

export async function statTree(root: string): Promise<TreeStatEntry[]> {
  return walkStats(root)
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256')
  const handle = await fs.open(file, 'r')
  try {
    const buffer = Buffer.alloc(1024 * 1024)
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (!bytesRead) break
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}

export async function digestTree(root: string): Promise<TreeDigestResult> {
  const entries = await statTree(root)
  const hash = createHash('sha256')
  const result: TreeDigestResult = { digest: '', files: 0, directories: 0, links: 0, totalBytes: 0 }
  for (const entry of entries) {
    if (entry.type === 'dir') {
      result.directories += 1
      hash.update(`D\0${entry.relative}\0`)
      continue
    }
    if (entry.type === 'link') {
      result.links += 1
      hash.update(`L\0${entry.relative}\0${entry.link ?? ''}\0`)
      continue
    }
    result.files += 1
    result.totalBytes += entry.size
    const fileHash = await hashFile(path.join(root, entry.relative))
    hash.update(`F\0${entry.relative}\0${entry.size}\0${fileHash}\0`)
  }
  result.digest = hash.digest('hex')
  return result
}

async function copyTreeRaw(source: string, dest: string): Promise<void> {
  const items = await fs.readdir(source, { withFileTypes: true })
  items.sort((a, b) => a.name.localeCompare(b.name))
  for (const item of items) {
    const src = path.join(source, item.name)
    const dst = path.join(dest, item.name)
    const lstat = await fs.lstat(src)
    if (lstat.isSymbolicLink()) {
      const link = await fs.readlink(src)
      let targetIsDir = false
      try {
        targetIsDir = (await fs.stat(src)).isDirectory()
      } catch {
        targetIsDir = false
      }
      if (process.platform === 'win32' && targetIsDir) {
        await fs.symlink(link, dst, 'junction')
      } else {
        await fs.symlink(link, dst)
      }
      continue
    }
    if (lstat.isDirectory()) {
      await fs.mkdir(dst)
      await copyTreeRaw(src, dst)
      await fs.utimes(dst, lstat.atime, lstat.mtime).catch(() => undefined)
      continue
    }
    if (lstat.isFile()) {
      await fs.copyFile(src, dst)
      await fs.utimes(dst, lstat.atime, lstat.mtime).catch(() => undefined)
    }
  }
}

export interface CopyVerifyResult {
  digest: string
  files: number
  directories: number
  links: number
  totalBytes: number
}

/**
 * 复制目录到尚不存在的目标，并做完整校验：
 * 1) 复制前后源目录清单（大小/mtime/链接）不得变化；
 * 2) 源与目标的目录树 SHA-256 摘要必须一致。
 */
export async function copyAndVerifyTree(source: string, dest: string): Promise<CopyVerifyResult> {
  const before = await statTree(source)
  await fs.mkdir(dest, { recursive: false })
  await copyTreeRaw(source, dest)
  const sourceDigest = await digestTree(source)
  const destDigest = await digestTree(dest)
  const after = await statTree(source)
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    const error = new Error('源目录在复制期间发生了变化，已中止迁移') as NodeJS.ErrnoException
    error.code = 'SOURCE_CHANGED'
    throw error
  }
  if (
    sourceDigest.digest !== destDigest.digest ||
    sourceDigest.files !== destDigest.files ||
    sourceDigest.totalBytes !== destDigest.totalBytes ||
    sourceDigest.links !== destDigest.links
  ) {
    const error = new Error('复制后的目录校验失败，目标内容与源不一致') as NodeJS.ErrnoException
    error.code = 'VERIFY_FAILED'
    throw error
  }
  return destDigest
}

export async function moveDirectoryVerified(source: string, dest: string): Promise<void> {
  await fs.mkdir(path.dirname(dest), { recursive: true })
  try {
    await fs.stat(dest)
    throw Object.assign(new Error(`目标已存在：${dest}`), { code: 'EEXIST' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  try {
    await fs.rename(source, dest)
    return
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EXDEV') throw error
  }
  await copyAndVerifyTree(source, dest)
  await fs.rm(source, { recursive: true, force: false })
}

export async function removeDirectorySafe(target: string): Promise<void> {
  try {
    await fs.stat(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  await fs.rm(target, { recursive: true, force: false, maxRetries: 3, retryDelay: 150 })
}

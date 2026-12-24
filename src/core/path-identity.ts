import fs from 'node:fs/promises'
import path from 'node:path'
import { isSubPath } from './paths.js'
import { AppError } from './errors.js'

/** 统一用于比较与数据库区间匹配的路径 key（posix + Windows 小写）。 */
export function pathKey(value: string): string {
  const normalized = path.resolve(value).replaceAll('\\', '/').replace(/\/+$/, '')
  if (!normalized) return normalized
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isSamePath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b)
}

/** 严格子路径：相同路径返回 false。 */
export function isStrictSubPath(parent: string, child: string): boolean {
  return isSubPath(parent, child) && normalizeForCompare(parent) !== normalizeForCompare(child)
}

export function isSameOrInside(parent: string, child: string): boolean {
  return isSubPath(parent, child)
}

export async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await fs.realpath(target)
  } catch {
    return null
  }
}

/** 目录存在且 realpath 与登记路径一致（拒绝通过 junction/symlink 指向其他位置的路径）。 */
export async function isCanonicalDirectory(target: string): Promise<boolean> {
  const resolved = path.resolve(target)
  const real = await realpathOrNull(resolved)
  if (!real) return false
  return isSamePath(real, resolved)
}

export const UNSAFE_OPEN_FILE_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.ps1', '.vbs', '.vbe', '.js', '.jse',
  '.wsf', '.wsh', '.scr', '.lnk', '.reg', '.dll', '.cpl', '.hta', '.pif',
  '.py', '.pyw', '.sh', '.bash', '.zsh', '.jar', '.msc', '.psm1', '.psd1'
])

export function isUnsafeOpenFileExtension(filePath: string): boolean {
  return UNSAFE_OPEN_FILE_EXTENSIONS.has(path.extname(filePath).toLowerCase())
}

/** 安全解析本地打开目标：拒绝不存在、符号链接/junction 父链与可执行/脚本文件。 */
export async function assertSafeLocalOpenTarget(target: string): Promise<string> {
  const resolved = path.resolve(String(target ?? ''))
  const stat = await fs.lstat(resolved).catch(() => null)
  if (!stat) throw new AppError('FILE_NOT_FOUND', '目标不存在', 404)
  if (stat.isSymbolicLink()) throw new AppError('PATH_UNSAFE', '不允许直接打开符号链接路径', 400)
  if (!(await isPathComponentChainCanonical(resolved))) {
    throw new AppError('PATH_UNSAFE', '目标路径经过符号链接或 junction，无法安全打开', 400)
  }
  if (stat.isFile() && isUnsafeOpenFileExtension(resolved)) {
    throw new AppError('PATH_UNSAFE', '出于安全考虑，不能直接打开可执行或脚本文件', 400)
  }
  return resolved
}

/**
 * 校验 root 到 target（文件或尚不存在的路径）之间没有任何符号链接/junction，
 * 且 root 本身是真实路径、target 严格位于 root 内。用于配置写入与删除保护。
 */
export async function isPathWithinCanonicalRoot(root: string, target: string): Promise<boolean> {
  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(target)
  if (normalizeForCompare(resolvedRoot) === normalizeForCompare(resolvedTarget)) return false
  if (!isSubPath(resolvedRoot, resolvedTarget)) return false
  if (!(await isCanonicalDirectory(resolvedRoot))) return false
  const relative = path.relative(resolvedRoot, resolvedTarget)
  const parts = relative.split(path.sep).filter(Boolean)
  let cursor = resolvedRoot
  for (const part of parts) {
    cursor = path.join(cursor, part)
    try {
      const stat = await fs.lstat(cursor)
      if (stat.isSymbolicLink()) return false
      const real = await fs.realpath(cursor)
      if (!isSamePath(real, cursor)) return false
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      return false
    }
  }
  return true
}

/**
 * 校验 target 的完整路径组件链（从卷根/共享根开始）没有符号链接/junction：
 * 已存在的每一段 realpath 必须等于自身；不存在的后续段视为尚未创建。
 */
export async function isPathComponentChainCanonical(target: string): Promise<boolean> {
  const resolved = path.resolve(target)
  const root = path.parse(resolved).root
  if (!root) return false
  if (!(await isCanonicalDirectory(root))) return false
  const relative = path.relative(root, resolved)
  const parts = relative.split(path.sep).filter(Boolean)
  let cursor = root
  for (const part of parts) {
    cursor = path.join(cursor, part)
    try {
      const stat = await fs.lstat(cursor)
      if (stat.isSymbolicLink()) return false
      const real = await fs.realpath(cursor)
      if (!isSamePath(real, cursor)) return false
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      return false
    }
  }
  return true
}

/** 严格位于目录内且路径段不含链接；root 必须存在。 */
export async function isExistingFileWithinCanonicalRoot(root: string, file: string): Promise<boolean> {
  if (!(await isPathWithinCanonicalRoot(root, file))) return false
  try {
    const stat = await fs.lstat(file)
    return stat.isFile() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

/** 尽量以文件系统 device 判断跨卷；不可得时回退盘符/根路径比较。 */
export async function isSameVolume(a: string, b: string): Promise<boolean> {
  try {
    const [sa, sb] = await Promise.all([fs.stat(a), fs.stat(b)])
    if (typeof sa.dev === 'number' && typeof sb.dev === 'number' && sa.dev !== 0 && sb.dev !== 0) {
      return sa.dev === sb.dev
    }
  } catch {
    // Fall back to root comparison.
  }
  const rootA = path.parse(path.resolve(a)).root.toLowerCase()
  const rootB = path.parse(path.resolve(b)).root.toLowerCase()
  return rootA === rootB
}

export async function getFreeSpace(target: string): Promise<number | null> {
  try {
    const stats = await fs.statfs(target)
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return null
  }
}

export interface TreeInventory {
  files: number
  directories: number
  links: number
  totalBytes: number
}

export async function measureTree(root: string): Promise<TreeInventory> {
  const inventory: TreeInventory = { files: 0, directories: 0, links: 0, totalBytes: 0 }
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        inventory.links += 1
        continue
      }
      if (entry.isDirectory()) {
        inventory.directories += 1
        await walk(full)
        continue
      }
      if (entry.isFile()) {
        const stat = await fs.stat(full)
        inventory.files += 1
        inventory.totalBytes += stat.size
      }
    }
  }
  await walk(path.resolve(root))
  return inventory
}

/** 将路径变成可作为同级目录名的安全片段。 */
export function safePathSegment(value: string): string {
  return (
    value
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
      .replace(/[. ]+$/g, '')
      .slice(0, 60) || 'project'
  )
}

export function volumeRoot(target: string): string {
  return path.parse(path.resolve(target)).root
}

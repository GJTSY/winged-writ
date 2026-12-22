import { createHash, randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { BackupInfo, SkillFileInfo, SkillFileKind } from '../shared/types.js'
import { BACKUPS_DIR, TRASH_DIR, fileKeySegment, isSubPath, toPosix } from './paths.js'

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache'
])

const TEXT_EXTENSIONS = new Set([
  '.md',
  '.mdx',
  '.txt',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.less',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.ps1',
  '.psm1',
  '.sh',
  '.bash',
  '.zsh',
  '.bat',
  '.cmd',
  '.java',
  '.kt',
  '.kts',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.cs',
  '.go',
  '.rs',
  '.sql',
  '.graphql',
  '.gql',
  '.vue',
  '.svelte',
  '.env',
  '.gitignore',
  '.dockerfile',
  '.dockerignore',
  '.lock'
])

const CODE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.ps1',
  '.psm1',
  '.sh',
  '.bash',
  '.zsh',
  '.bat',
  '.cmd',
  '.java',
  '.kt',
  '.kts',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.cs',
  '.go',
  '.rs',
  '.sql',
  '.graphql',
  '.vue',
  '.svelte'
])

const ASSET_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.ico',
  '.bmp',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.rar',
  '.mp3',
  '.wav',
  '.mp4',
  '.mov',
  '.webm',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
  '.xlsx',
  '.xls',
  '.docx',
  '.doc',
  '.pptx',
  '.ppt',
  '.pt',
  '.pth',
  '.onnx',
  '.bin'
])

export interface TextFileInfo {
  text: string
  bom: boolean
  newline: 'lf' | 'crlf'
  size: number
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

export async function ensureDir(target: string): Promise<void> {
  await fs.mkdir(target, { recursive: true })
}

export async function readTextFile(file: string): Promise<TextFileInfo> {
  const buffer = await fs.readFile(file)
  const bom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
  const body = bom ? buffer.subarray(3) : buffer
  const text = body.toString('utf8')
  return {
    text,
    bom,
    newline: text.includes('\r\n') ? 'crlf' : 'lf',
    size: buffer.length
  }
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

async function commitTemporaryFile(tmp: string, file: string): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fs.rename(tmp, file)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException).code
      if (code && RENAME_RETRY_CODES.has(code)) {
        await new Promise((resolve) => setTimeout(resolve, 80 * (attempt + 1)))
        continue
      }
      break
    }
  }

  const code = (lastError as NodeJS.ErrnoException | undefined)?.code
  // 仅对已知 Windows 占用类错误做回退，且用“原件改名保留”替代原地 copyFile，
  // 避免覆盖过程中崩溃/断电留下半截原文件。
  if (!code || !RENAME_RETRY_CODES.has(code)) {
    await fs.unlink(tmp).catch(() => undefined)
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  const aside = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.bak`)
  try {
    await fs.rename(file, aside)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        await fs.rename(tmp, file)
        return
      } catch (renameError) {
        await fs.unlink(tmp).catch(() => undefined)
        throw renameError
      }
    }
    await fs.unlink(tmp).catch(() => undefined)
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }
  try {
    await fs.rename(tmp, file)
    await fs.unlink(aside).catch(() => undefined)
  } catch (error) {
    let restored = true
    try {
      await fs.rename(aside, file)
    } catch {
      restored = false
    }
    await fs.unlink(tmp).catch(() => undefined)
    if (!restored) {
      throw new Error(
        `原子写入失败且无法回滚原文件，原文件副本保留在 ${aside}：${error instanceof Error ? error.message : String(error)}`
      )
    }
    throw error
  }
}

export async function atomicWriteText(
  file: string,
  content: string,
  options: { bom?: boolean } = {}
): Promise<void> {
  await ensureDir(path.dirname(file))
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  const payload = options.bom ? `\ufeff${content}` : content
  const handle = await fs.open(tmp, 'w')
  try {
    await handle.writeFile(payload, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await commitTemporaryFile(tmp, file)
}

export async function atomicWriteBytes(file: string, payload: Uint8Array): Promise<void> {
  await ensureDir(path.dirname(file))
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  const handle = await fs.open(tmp, 'w')
  try {
    await handle.writeFile(payload)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await commitTemporaryFile(tmp, file)
}

export async function readJsonFile<T>(file: string, fallback: T): Promise<T> {
  try {
    const info = await readTextFile(file)
    if (!info.text.trim()) return fallback
    return JSON.parse(info.text) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw error
  }
}

export async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await atomicWriteText(file, `${JSON.stringify(value, null, 2)}\n`)
}

export function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function timestampSegment(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

export const DEFAULT_MAX_BACKUP_VERSIONS = 30
let defaultMaxBackupVersions = DEFAULT_MAX_BACKUP_VERSIONS

export function setDefaultMaxBackupVersions(value: number): void {
  if (Number.isFinite(value)) {
    defaultMaxBackupVersions = Math.max(1, Math.floor(value))
  }
}

function safeBackupRelative(relative: string): string {
  return relative
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((part) => fileKeySegment(part))
    .join(path.sep)
}

export async function backupFile(
  sourceFile: string,
  category: string,
  key: string,
  relative: string,
  options: { maxVersions?: number } = {}
): Promise<BackupInfo> {
  const stat = await fs.stat(sourceFile)
  if (!stat.isFile()) throw new Error(`备份目标不是文件：${sourceFile}`)
  const safeKey = fileKeySegment(key)
  const safeRelative = safeBackupRelative(relative)
  const dir = path.join(
    BACKUPS_DIR,
    category,
    safeKey,
    `${timestampSegment()}-${randomUUID().slice(0, 8)}`
  )
  const target = path.join(dir, safeRelative || path.basename(sourceFile))
  await ensureDir(path.dirname(target))
  await fs.copyFile(sourceFile, target)
  const limit = Math.max(1, Math.floor(options.maxVersions ?? defaultMaxBackupVersions))
  await pruneVersionsForFile(category, safeKey, safeRelative, limit)
  return { path: target, createdAt: new Date().toISOString(), size: stat.size }
}

export async function moveToTrash(sourcePath: string, category: string): Promise<string> {
  const target = path.join(
    TRASH_DIR,
    category,
    `${timestampSegment()}-${randomUUID().slice(0, 8)}-${fileKeySegment(path.basename(sourcePath))}`
  )
  await ensureDir(path.dirname(target))
  try {
    await fs.rename(sourcePath, target)
    return target
  } catch (error) {
    const renameError = error as NodeJS.ErrnoException
    if (renameError.code && !['EXDEV', 'EPERM', 'EACCES', 'EBUSY'].includes(renameError.code)) {
      throw renameError
    }
    // 跨卷或占用时回退为复制到临时路径，完整复制后再改名并删除源，不覆盖已有回收物。
    const tempTarget = `${target}.tmp-${randomUUID().slice(0, 8)}`
    try {
      await fs.cp(sourcePath, tempTarget, { recursive: true, force: false })
      await fs.rename(tempTarget, target)
    } catch (copyError) {
      await fs.rm(tempTarget, { recursive: true, force: true }).catch(() => undefined)
      throw copyError
    }
    await fs.rm(sourcePath, { recursive: true, force: true })
    return target
  }
}

export function isTextExtension(ext: string): boolean {
  return TEXT_EXTENSIONS.has(ext.toLowerCase())
}

export function isCodeExtension(ext: string): boolean {
  return CODE_EXTENSIONS.has(ext.toLowerCase())
}

export function isAssetExtension(ext: string): boolean {
  return ASSET_EXTENSIONS.has(ext.toLowerCase())
}

export async function isProbablyTextFile(file: string, ext: string): Promise<boolean> {
  if (isTextExtension(ext)) return true
  if (isAssetExtension(ext)) return false
  try {
    const handle = await fs.open(file, 'r')
    try {
      const buffer = Buffer.alloc(1024)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      for (let i = 0; i < bytesRead; i += 1) {
        if (buffer[i] === 0) return false
      }
      return true
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

export function classifyFile(relativePath: string, ext: string): SkillFileKind {
  const normalized = toPosix(relativePath).toLowerCase()
  const base = path.posix.basename(normalized)
  if (base === 'skill.md') return 'prompt'
  if (/(^|\/)(scripts|tools|bin)\//.test(normalized) || isCodeExtension(ext)) return 'code'
  if (/(^|\/)(references|docs|examples)\//.test(normalized)) {
    return isAssetExtension(ext) ? 'asset' : 'reference'
  }
  if (/(^|\/)(assets|images|media)\//.test(normalized) || isAssetExtension(ext)) return 'asset'
  if (isTextExtension(ext)) return 'reference'
  return 'other'
}

export async function walkSkillFiles(
  root: string,
  options: { maxFiles?: number; maxDepth?: number } = {}
): Promise<SkillFileInfo[]> {
  const maxFiles = options.maxFiles ?? 4000
  const maxDepth = options.maxDepth ?? 12
  const files: SkillFileInfo[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    if (files.length >= maxFiles || depth > maxDepth) return
    let entries: Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) return
      if (entry.name === '.DS_Store' || entry.name === 'Thumbs.db') continue
      const absolute = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        if (entry.name.startsWith('.') && entry.name !== '.writ' && entry.name !== '.skilldeck') continue
        await walk(absolute, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      let stat
      try {
        stat = await fs.stat(absolute)
      } catch {
        continue
      }
      const relative = toPosix(path.relative(root, absolute))
      const ext = path.extname(entry.name).toLowerCase()
      const kind = classifyFile(relative, ext)
      const isText = kind === 'asset' && !isTextExtension(ext) ? false : await isProbablyTextFile(absolute, ext)
      files.push({
        path: relative,
        name: entry.name,
        ext,
        size: stat.size,
        mtime: stat.mtimeMs,
        kind,
        isText
      })
    }
  }

  await walk(root, 0)
  files.sort((a, b) => {
    const order: Record<SkillFileKind, number> = { prompt: 0, code: 1, reference: 2, asset: 3, other: 4 }
    return order[a.kind] - order[b.kind] || a.path.localeCompare(b.path, 'en')
  })
  return files
}

export async function removeEmptyDirs(root: string): Promise<void> {
  let entries
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  if (entries.length === 0) {
    await fs.rmdir(root).catch(() => undefined)
    return
  }
}

async function readVersionDirs(keyDir: string): Promise<Array<{ name: string; path: string; mtime: number }>> {
  let entries: Dirent[]
  try {
    entries = await fs.readdir(keyDir, { withFileTypes: true })
  } catch {
    return []
  }
  const dirs: Array<{ name: string; path: string; mtime: number }> = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const absolute = path.join(keyDir, entry.name)
    const stat = await fs.stat(absolute).catch(() => null)
    dirs.push({ name: entry.name, path: absolute, mtime: stat?.mtimeMs ?? 0 })
  }
  dirs.sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name))
  return dirs
}

async function removeEmptyParents(startDir: string, stopDir: string): Promise<void> {
  let cursor = startDir
  const stop = path.resolve(stopDir)
  while (path.resolve(cursor) !== stop && isSubPath(stop, cursor)) {
    try {
      const entries = await fs.readdir(cursor)
      if (entries.length) break
      await fs.rmdir(cursor)
    } catch {
      break
    }
    cursor = path.dirname(cursor)
  }
}

async function pruneVersionsForFile(
  category: string,
  safeKey: string,
  safeRelative: string,
  maxVersions: number
): Promise<number> {
  const keyDir = path.join(BACKUPS_DIR, category, safeKey)
  const versionDirs = await readVersionDirs(keyDir)
  const matching: string[] = []
  for (const dir of versionDirs) {
    const target = path.join(dir.path, safeRelative)
    const stat = await fs.stat(target).catch(() => null)
    if (stat?.isFile()) matching.push(target)
  }
  let removed = 0
  for (const target of matching.slice(Math.max(0, maxVersions))) {
    await fs.rm(target, { force: true }).catch(() => undefined)
    await removeEmptyParents(path.dirname(target), keyDir)
    removed += 1
  }
  return removed
}

export async function cleanupBackups(
  retentionDays: number,
  maxVersionsPerFile = DEFAULT_MAX_BACKUP_VERSIONS
): Promise<number> {
  const cutoff = Date.now() - Math.max(0, retentionDays) * 24 * 60 * 60 * 1000
  const maxVersions = Math.max(1, Math.floor(maxVersionsPerFile) || DEFAULT_MAX_BACKUP_VERSIONS)
  let removed = 0
  async function walkRetention(dir: string, depth: number): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const absolute = path.join(dir, entry.name)
      // 结构为 backups/<category>/<key>/<version>/...：
      // depth 0/1（分类目录、key 目录）只遍历、永不按自身 mtime 整目录删除；
      // 仅 depth 2 的版本目录按保留天数裁剪，版本目录内部不再逐层按时间删除。
      if (depth < 2) {
        await walkRetention(absolute, depth + 1)
        continue
      }
      if (depth > 2) continue
      const stat = await fs.stat(absolute).catch(() => null)
      if (stat && stat.mtimeMs < cutoff) {
        await fs.rm(absolute, { recursive: true, force: true }).catch(() => undefined)
        removed += 1
      }
    }
  }
  await walkRetention(BACKUPS_DIR, 0)

  // 按 (category, key, relative file) 保留最新 maxVersions 个版本。
  let categories: Dirent[] = []
  try {
    categories = await fs.readdir(BACKUPS_DIR, { withFileTypes: true })
  } catch {
    return removed
  }
  for (const category of categories) {
    if (!category.isDirectory()) continue
    const categoryDir = path.join(BACKUPS_DIR, category.name)
    let keys: Dirent[] = []
    try {
      keys = await fs.readdir(categoryDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const key of keys) {
      if (!key.isDirectory()) continue
      const keyDir = path.join(categoryDir, key.name)
      const versionDirs = await readVersionDirs(keyDir)
      if (versionDirs.length <= 1) continue
      const filesByRelative = new Map<string, string[]>()
      for (const dir of versionDirs) {
        const files = await listFilesRelative(dir.path)
        for (const file of files) {
          const list = filesByRelative.get(file) ?? []
          list.push(path.join(dir.path, file))
          filesByRelative.set(file, list)
        }
      }
      for (const targets of filesByRelative.values()) {
        for (const target of targets.slice(maxVersions)) {
          const stat = await fs.stat(target).catch(() => null)
          if (!stat?.isFile()) continue
          await fs.rm(target, { force: true }).catch(() => undefined)
          await removeEmptyParents(path.dirname(target), keyDir)
          removed += 1
        }
        // 空版本目录清理
        for (const dir of versionDirs) {
          const entries = await fs.readdir(dir.path).catch(() => [])
          if (!entries.length) await fs.rmdir(dir.path).catch(() => undefined)
        }
      }
    }
  }
  return removed
}

async function listFilesRelative(root: string, prefix = ''): Promise<string[]> {
  let entries: Dirent[]
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const files: string[] = []
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      files.push(...(await listFilesRelative(path.join(root, entry.name), relative)))
    } else if (entry.isFile()) {
      files.push(relative)
    }
  }
  return files
}

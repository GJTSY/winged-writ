import { createHash, randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { BackupInfo, SkillFileInfo, SkillFileKind } from '../shared/types.js'
import { BACKUPS_DIR, TRASH_DIR, fileKeySegment, toPosix } from './paths.js'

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
  let lastError: unknown
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fs.rename(tmp, file)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
        await new Promise((resolve) => setTimeout(resolve, 80 * (attempt + 1)))
        continue
      }
      break
    }
  }
  // Some Windows setups refuse rename-over-existing. Copy then remove as a fallback.
  try {
    await fs.copyFile(tmp, file)
    await fs.unlink(tmp).catch(() => undefined)
    return
  } catch {
    await fs.unlink(tmp).catch(() => undefined)
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }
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
  let lastError: unknown
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fs.rename(tmp, file)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
        await new Promise((resolve) => setTimeout(resolve, 80 * (attempt + 1)))
        continue
      }
      break
    }
  }
  try {
    await fs.copyFile(tmp, file)
    await fs.unlink(tmp).catch(() => undefined)
    return
  } catch {
    await fs.unlink(tmp).catch(() => undefined)
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }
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

export async function backupFile(
  sourceFile: string,
  category: string,
  key: string,
  relative: string
): Promise<BackupInfo | null> {
  try {
    const stat = await fs.stat(sourceFile)
    if (!stat.isFile()) return null
    const safeKey = fileKeySegment(key)
    const safeRelative = relative
      .split(/[\\/]+/)
      .filter(Boolean)
      .map((part) => fileKeySegment(part))
      .join(path.sep)
    const dir = path.join(BACKUPS_DIR, category, safeKey, timestampSegment())
    const target = path.join(dir, safeRelative || path.basename(sourceFile))
    await ensureDir(path.dirname(target))
    await fs.copyFile(sourceFile, target)
    return { path: target, createdAt: new Date().toISOString(), size: stat.size }
  } catch {
    return null
  }
}

export async function moveToTrash(sourcePath: string, category: string): Promise<string> {
  const target = path.join(TRASH_DIR, category, `${timestampSegment()}-${fileKeySegment(path.basename(sourcePath))}`)
  await ensureDir(path.dirname(target))
  try {
    await fs.rename(sourcePath, target)
  } catch {
    await fs.cp(sourcePath, target, { recursive: true, force: true })
    await fs.rm(sourcePath, { recursive: true, force: true })
  }
  return target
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

export async function cleanupBackups(retentionDays: number): Promise<number> {
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000
  let removed = 0
  async function walk(dir: string): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        const stat = await fs.stat(absolute).catch(() => null)
        if (stat && stat.mtimeMs < cutoff) {
          await fs.rm(absolute, { recursive: true, force: true })
          removed += 1
        } else {
          await walk(absolute)
        }
      }
    }
  }
  await walk(BACKUPS_DIR)
  return removed
}

import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type {
  SkillBackupCreateInput,
  SkillBackupImportInput,
  SkillBackupManifest,
  SkillBackupManifestSkill,
  SkillBackupRestoreInput,
  SkillBackupRestoreItem,
  SkillBackupRestoreResult,
  SkillBackupScope,
  SkillBackupSummary,
  SkillSummary
} from '../shared/types.js'
import { APP_VERSION } from '../shared/version.js'
import { getAppDb, transaction } from './db.js'
import { ensureDir, moveToTrash, walkSkillFiles } from './fs-utils.js'
import {
  APP_DATA_DIR,
  fileKeySegment,
  getGlobalSkillSources,
  getProjectSkillSources,
  isSubPath,
  toPosix
} from './paths.js'
import { findProjectRegistration, getProject } from './projects.js'
import {
  isCanonicalDirectory,
  isPathComponentChainCanonical,
  isPathWithinCanonicalRoot
} from './path-identity.js'
import { scanSkills } from './scanner.js'
import { recordSkillMaintenanceEvent } from './skill-maintenance.js'

export const SKILL_BACKUPS_DIR = path.join(APP_DATA_DIR, 'backups', 'skills')
export const DB_BACKUPS_DIR = path.join(APP_DATA_DIR, 'backups', 'db')

const MAX_BACKUP_BYTES = 512 * 1024 * 1024
const MAX_BACKUP_FILES = 20_000
const MAX_RESTORE_BYTES = 1024 * 1024 * 1024
const MAX_RESTORE_FILES = 40_000

interface BackupRow {
  id: string
  created_at: number
  kind: SkillBackupSummary['kind']
  scope: SkillBackupScope
  project_id: string | null
  note: string | null
  archive_path: string
  archive_size: number
  archive_sha256: string
  skill_count: number
  file_count: number
  total_bytes: number
  manifest_json: string
  status: SkillBackupSummary['status']
  deleted_at: number | null
}

interface ArchiveFile {
  relative: string
  buffer: Buffer
  sha256: string
}

interface PreparedSkill {
  skill: SkillSummary
  id: string
  sourceKey: string
  archivePath: string
  files: ArchiveFile[]
  totalBytes: number
  flat: boolean
}

function newBackupId(): string {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
  return `bk_${stamp}_${randomBytes(3).toString('hex')}`
}

function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function safeSourceKey(value: string): string {
  return fileKeySegment(value).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'source'
}

function backupDir(): string {
  return SKILL_BACKUPS_DIR
}

const WINDOWS_RESERVED_ENTRY = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

function normaliseArchivePath(value: string): string {
  const raw = String(value ?? '')
  const normalized = toPosix(raw)
  if (
    !normalized ||
    path.isAbsolute(raw) ||
    normalized.startsWith('/') ||
    /^[a-z]:/i.test(normalized) ||
    normalized.includes(':') ||
    /[\u0000-\u001f<>"|?*]/.test(normalized) ||
    normalized.endsWith('/') ||
    normalized.split('/').some((part) => {
      if (!part || part === '.' || part === '..') return true
      if (/[. ]$/.test(part)) return true
      return WINDOWS_RESERVED_ENTRY.test(part)
    })
  ) {
    throw new Error(`备份清单包含非法路径：${raw}`)
  }
  return normalized
}

async function atomicWriteBuffer(file: string, data: Uint8Array): Promise<void> {
  await ensureDir(path.dirname(file))
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  )
  await fs.writeFile(temporary, data)
  await fs.rename(temporary, file)
}

function summaryFromRow(row: BackupRow, includeManifest = false): SkillBackupSummary {
  const summary: SkillBackupSummary = {
    id: row.id,
    createdAt: row.created_at,
    kind: row.kind,
    scope: row.scope,
    projectId: row.project_id ?? undefined,
    note: row.note ?? undefined,
    archivePath: row.archive_path,
    archiveSize: row.archive_size,
    skillCount: row.skill_count,
    fileCount: row.file_count,
    totalBytes: row.total_bytes,
    status: row.status
  }
  if (includeManifest) {
    try {
      summary.manifest = JSON.parse(row.manifest_json) as SkillBackupManifest
    } catch {
      summary.status = 'corrupt'
    }
  }
  return summary
}

function rowById(row: Record<string, unknown>): BackupRow {
  return row as unknown as BackupRow
}

function selectSkills(
  skills: SkillSummary[],
  scope: SkillBackupScope,
  includeCompat: boolean,
  projectPath?: string,
  skillKeys?: string[]
): SkillSummary[] {
  const keySet = skillKeys?.length ? new Set(skillKeys.map((key) => key.toLowerCase())) : null
  const selected = skills.filter((skill) => {
    if (!skill.editable || !skill.skillFilePath) return false
    if (!path.isAbsolute(skill.skillFilePath)) return false
    if (keySet) {
      // 显式传入 key 时允许删除被覆盖（shadowed）技能；仍保持可写与绝对路径限制。
      return keySet.has(skill.key.toLowerCase())
    }
    if (skill.shadowed) return false
    if (scope === 'global') {
      return skill.scope === 'global' || (includeCompat && skill.scope === 'compat')
    }
    if (skill.scope === 'project') return true
    if (includeCompat && skill.scope === 'compat') {
      return Boolean(projectPath && skill.sourcePath && isSubPath(projectPath, skill.sourcePath))
    }
    return false
  })
  const seen = new Set<string>()
  return selected.filter((skill) => {
    const key = toPosix(path.resolve(skill.skillFilePath)).toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

async function prepareSkill(skill: SkillSummary): Promise<PreparedSkill> {
  const sourceKey = safeSourceKey(skill.sourceId)
  const safeId = fileKeySegment(skill.id)
  const skillDir = path.dirname(skill.skillFilePath)
  const files: ArchiveFile[] = []
  const archiveBase = skill.flat ? `files/${sourceKey}/${safeId}` : `files/${sourceKey}/${safeId}`

  const fileEntries = skill.flat
    ? [
        {
          path: path.basename(skill.skillFilePath)
        }
      ]
    : await walkSkillFiles(skillDir)

  let totalBytes = 0
  for (const entry of fileEntries) {
    const absolute = skill.flat ? skill.skillFilePath : path.join(skillDir, entry.path)
    if (!isSubPath(skillDir, absolute)) continue
    const buffer = await fs.readFile(absolute)
    totalBytes += buffer.length
    const relative = normaliseArchivePath(entry.path)
    files.push({
      relative,
      buffer,
      sha256: sha256(buffer)
    })
  }

  if (!files.length) {
    throw new Error(`技能没有可备份的文件：${skill.id}`)
  }

  return {
    skill,
    id: safeId,
    sourceKey,
    archivePath: skill.flat ? `${archiveBase}/${files[0]!.relative}` : archiveBase,
    files,
    totalBytes,
    flat: Boolean(skill.flat)
  }
}

function manifestFor(
  prepared: PreparedSkill[],
  input: SkillBackupCreateInput,
  projectName?: string
): SkillBackupManifest {
  return {
    schemaVersion: 1,
    appVersion: APP_VERSION,
    createdAt: new Date().toISOString(),
    scope: input.scope,
    ...(projectName ? { projectName } : {}),
    skills: prepared.map<SkillBackupManifestSkill>((item) => ({
      id: item.skill.id,
      name: item.skill.name || item.skill.id,
      scope: item.skill.scope,
      source: item.skill.sourceId,
      flat: item.flat,
      archivePath: item.archivePath,
      fileCount: item.files.length,
      totalBytes: item.totalBytes,
      files: item.files.map((file) => ({
        path: file.relative,
        size: file.buffer.length,
        sha256: file.sha256
      }))
    }))
  }
}

function buildZip(manifest: SkillBackupManifest, prepared: PreparedSkill[]): Uint8Array {
  const entries: Record<string, Uint8Array> = {
    'manifest.json': strToU8(`${JSON.stringify(manifest, null, 2)}\n`)
  }
  for (const item of prepared) {
    for (const file of item.files) {
      const key = item.flat ? item.archivePath : `${item.archivePath}/${file.relative}`
      entries[normaliseArchivePath(key)] = new Uint8Array(file.buffer)
    }
  }
  return zipSync(entries, { level: 6 })
}

async function insertBackup(
  row: Omit<BackupRow, 'deleted_at'>,
  prepared: PreparedSkill[]
): Promise<void> {
  const db = await getAppDb()
  transaction(db, () => {
    db.prepare(
      `INSERT INTO skill_backups
         (id, created_at, kind, scope, project_id, note, archive_path, archive_size, archive_sha256,
          skill_count, file_count, total_bytes, manifest_json, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      row.id,
      row.created_at,
      row.kind,
      row.scope,
      row.project_id,
      row.note,
      row.archive_path,
      row.archive_size,
      row.archive_sha256,
      row.skill_count,
      row.file_count,
      row.total_bytes,
      row.manifest_json,
      row.status
    )
    const insertItem = db.prepare(
      `INSERT INTO skill_backup_items
         (backup_id, skill_id, skill_name, scope, source_path, relative_path, file_count, total_bytes, sha256)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    for (const item of prepared) {
      insertItem.run(
        row.id,
        item.skill.id,
        item.skill.name || item.skill.id,
        item.skill.scope,
        item.skill.skillFilePath,
        item.archivePath,
        item.files.length,
        item.totalBytes,
        sha256(item.files.map((file) => file.sha256).join(':'))
      )
    }
  })
}

export async function createSkillBackup(input: SkillBackupCreateInput): Promise<SkillBackupSummary> {
  if (input.scope === 'project' && !input.projectId) throw new Error('项目备份需要 projectId')
  const project = input.scope === 'project' ? await getProject(input.projectId!) : null
  if (input.scope === 'project' && !project) throw new Error('项目不存在')

  const scan = await scanSkills({
    projectPath: project?.path,
    includeBuiltins: true,
    queryOpencode: false
  })
  const skills = selectSkills(
    scan.skills,
    input.scope,
    Boolean(input.includeCompat),
    project?.path,
    input.skillKeys
  )
  if (!skills.length) throw new Error('没有可备份的技能')

  const prepared: PreparedSkill[] = []
  let totalBytes = 0
  let totalFiles = 0
  for (const skill of skills) {
    const item = await prepareSkill(skill)
    totalBytes += item.totalBytes
    totalFiles += item.files.length
    if (totalBytes > MAX_BACKUP_BYTES) throw new Error('备份内容超过 512 MB，请缩小备份范围')
    if (totalFiles > MAX_BACKUP_FILES) throw new Error('备份文件数超过 20,000，请缩小备份范围')
    prepared.push(item)
  }

  const manifest = manifestFor(prepared, input, project?.name)
  const zipped = buildZip(manifest, prepared)
  const id = newBackupId()
  const dir = backupDir()
  await ensureDir(dir)
  const archivePath = path.join(dir, `${id}.zip`)
  const temporary = `${archivePath}.${randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(temporary, zipped)
  await fs.rename(temporary, archivePath)

  const createdAt = Date.now()
  const row: Omit<BackupRow, 'deleted_at'> = {
    id,
    created_at: createdAt,
    kind: input.kind ?? 'manual',
    scope: input.scope,
    project_id: project?.id ?? input.projectId ?? null,
    note: input.note?.trim() || null,
    archive_path: archivePath,
    archive_size: zipped.length,
    archive_sha256: sha256(zipped),
    skill_count: prepared.length,
    file_count: totalFiles,
    total_bytes: totalBytes,
    manifest_json: JSON.stringify(manifest),
    status: 'ready'
  }
  await insertBackup(row, prepared)
  return summaryFromRow(row as BackupRow)
}

export async function listSkillBackups(): Promise<SkillBackupSummary[]> {
  const db = await getAppDb()
  const rows = db
    .prepare('SELECT * FROM skill_backups WHERE deleted_at IS NULL ORDER BY created_at DESC')
    .all() as Record<string, unknown>[]
  return rows.map((row) => summaryFromRow(rowById(row)))
}

export async function getSkillBackup(id: string): Promise<SkillBackupSummary | null> {
  const db = await getAppDb()
  const row = db.prepare('SELECT * FROM skill_backups WHERE id = ? AND deleted_at IS NULL').get(id) as
    | Record<string, unknown>
    | undefined
  if (!row) return null
  const summary = summaryFromRow(rowById(row), true)
  if (summary.status !== 'corrupt') {
    try {
      const stat = await fs.stat(summary.archivePath)
      const record = rowById(row)
      const data = await fs.readFile(summary.archivePath)
      if (sha256(data) !== record.archive_sha256) {
        summary.status = 'corrupt'
      } else {
        summary.status = stat.isFile() ? 'ready' : 'corrupt'
      }
    } catch {
      summary.status = 'missing'
    }
  }
  return summary
}

export async function exportSkillBackup(
  id: string,
  targetPath: string,
  options: { overwrite?: boolean } = {}
): Promise<string> {
  const backup = await getSkillBackup(id)
  if (!backup) throw new Error('备份不存在')
  if (backup.status !== 'ready') throw new Error('备份归档不可用')
  const resolved = path.resolve(targetPath)
  const target = path.extname(resolved).toLowerCase() === '.zip' ? resolved : path.join(resolved, `${id}.zip`)
  await ensureDir(path.dirname(target))
  if (!options.overwrite) {
    try {
      await fs.copyFile(backup.archivePath, target, fsConstants.COPYFILE_EXCL)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`导出目标已存在：${target}。如需覆盖请显式允许覆盖`)
      }
      throw error
    }
    return target
  }
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  )
  try {
    await fs.copyFile(backup.archivePath, temporary)
    await fs.rename(temporary, target)
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
  return target
}

export async function deleteSkillBackup(id: string): Promise<void> {
  const db = await getAppDb()
  const row = db.prepare('SELECT * FROM skill_backups WHERE id = ? AND deleted_at IS NULL').get(id) as
    | Record<string, unknown>
    | undefined
  if (!row) throw new Error('备份不存在')
  const backup = rowById(row)
  try {
    await moveToTrash(backup.archive_path, 'skill-backups')
  } catch {
    // The archive may already be missing; still remove it from the list.
  }
  db.prepare('UPDATE skill_backups SET deleted_at = ?, status = ? WHERE id = ?').run(Date.now(), 'missing', id)
}

function validateManifest(value: unknown): SkillBackupManifest {
  if (!value || typeof value !== 'object') throw new Error('备份清单格式不正确')
  const manifest = value as Partial<SkillBackupManifest>
  if (manifest.schemaVersion !== 1) throw new Error('备份清单版本不兼容')
  if (manifest.scope !== 'global' && manifest.scope !== 'project') throw new Error('备份范围不正确')
  if (typeof manifest.appVersion !== 'string' || !manifest.appVersion) throw new Error('备份清单缺少版本')
  if (!Array.isArray(manifest.skills) || !manifest.skills.length) throw new Error('备份里没有技能')
  let totalFiles = 0
  let totalBytes = 0
  const archivePaths = new Set<string>()
  for (const skill of manifest.skills) {
    if (!skill || typeof skill.id !== 'string' || !skill.id.trim()) throw new Error('备份技能 ID 不正确')
    if (typeof skill.flat !== 'boolean') throw new Error('备份技能格式不正确')
    if (!Array.isArray(skill.files) || !skill.files.length) throw new Error(`备份技能缺少文件：${skill.id}`)
    const archivePath = normaliseArchivePath(skill.archivePath)
    if (archivePaths.has(archivePath)) throw new Error(`备份技能路径重复：${archivePath}`)
    archivePaths.add(archivePath)
    let skillBytes = 0
    for (const file of skill.files) {
      if (!file || typeof file !== 'object') throw new Error('备份文件条目不正确')
      const filePath = normaliseArchivePath(file.path)
      if (typeof file.size !== 'number' || !Number.isInteger(file.size) || file.size < 0) {
        throw new Error(`备份文件大小不正确：${filePath}`)
      }
      if (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(file.sha256)) {
        throw new Error(`备份文件哈希不正确：${filePath}`)
      }
      skillBytes += file.size
      totalFiles += 1
      totalBytes += file.size
      if (totalFiles > MAX_RESTORE_FILES) throw new Error('备份文件数超过限制')
      if (totalBytes > MAX_RESTORE_BYTES) throw new Error('备份解压后超过 1 GB')
    }
    if (skill.totalBytes !== undefined && Number(skill.totalBytes) !== skillBytes) {
      throw new Error(`备份技能 totals 与文件不一致：${skill.id}`)
    }
    if (skill.fileCount !== undefined && Number(skill.fileCount) !== skill.files.length) {
      throw new Error(`备份技能 fileCount 与文件不一致：${skill.id}`)
    }
  }
  return manifest as SkillBackupManifest
}

interface CentralEntry {
  name: string
  compressedSize: number
  originalSize: number
  compression: number
  flags: number
}

function readCentralDirectory(data: Uint8Array): CentralEntry[] {
  if (data.length > MAX_BACKUP_BYTES) throw new Error('备份归档超过 512 MB')
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  let eocd = -1
  const min = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('备份归档格式不正确（缺少中央目录）')
  const diskNo = buf.readUInt16LE(eocd + 4)
  const cdDisk = buf.readUInt16LE(eocd + 6)
  const entriesOnDisk = buf.readUInt16LE(eocd + 8)
  const totalEntries = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (diskNo !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error('备份归档格式不正确（不支持分卷 ZIP）')
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('备份归档过大（不支持 ZIP64）')
  }
  if (totalEntries > MAX_RESTORE_FILES + 1) throw new Error('备份条目数超过限制')
  if (cdOffset + cdSize > buf.length) throw new Error('备份归档中央目录越界')

  const entries: CentralEntry[] = []
  const names = new Set<string>()
  let offset = cdOffset
  let declaredTotal = 0
  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('备份归档中央目录损坏')
    }
    const flags = buf.readUInt16LE(offset + 8)
    const compression = buf.readUInt16LE(offset + 10)
    const compressedSize = buf.readUInt32LE(offset + 20)
    const originalSize = buf.readUInt32LE(offset + 24)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    if (offset + 46 + nameLen + extraLen + commentLen > buf.length) {
      throw new Error('备份归档中央目录条目越界')
    }
    const nameBytes = buf.subarray(offset + 46, offset + 46 + nameLen)
    const name = normaliseArchivePath(new TextDecoder('utf-8', { fatal: false }).decode(nameBytes))
    if (names.has(name)) throw new Error(`备份归档包含重复条目：${name}`)
    names.add(name)
    if (flags & 0x1) throw new Error('备份归档不支持加密条目')
    if (compressedSize === 0xffffffff || originalSize === 0xffffffff) {
      throw new Error('备份归档条目过大（不支持 ZIP64）')
    }
    if (originalSize > MAX_RESTORE_BYTES) throw new Error('备份解压后超过 1 GB')
    if (originalSize > 1024 * 1024) {
      if (compressedSize === 0 || originalSize / compressedSize > 200) {
        throw new Error('备份归档压缩比异常，疑似 Zip Bomb')
      }
    }
    declaredTotal += originalSize
    if (declaredTotal > MAX_RESTORE_BYTES) throw new Error('备份解压后超过 1 GB')
    entries.push({ name, compressedSize, originalSize, compression, flags })
    offset += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

async function readArchive(
  archivePath: string,
  options: { expectedSha256?: string } = {}
): Promise<{ entries: Record<string, Uint8Array>; manifest: SkillBackupManifest; archiveSha256: string }> {
  const stat = await fs.stat(archivePath)
  if (stat.size > MAX_BACKUP_BYTES) throw new Error('备份归档超过 512 MB')
  const data = await fs.readFile(archivePath)
  if (data.length > MAX_BACKUP_BYTES) throw new Error('备份归档超过 512 MB')
  const archiveSha256 = sha256(data)
  if (options.expectedSha256 && archiveSha256 !== options.expectedSha256.toLowerCase()) {
    throw new Error('备份归档校验失败（sha256 不匹配）')
  }
  const central = readCentralDirectory(data)
  const centralNames = new Set(central.map((entry) => entry.name))
  if (!centralNames.has('manifest.json')) throw new Error('备份缺少 manifest.json')

  const manifestOnly = unzipSync(new Uint8Array(data), { filter: (file) => file.name === 'manifest.json' })
  const manifestData = manifestOnly['manifest.json']
  if (!manifestData) throw new Error('备份缺少 manifest.json')
  let parsedManifest: unknown
  try {
    parsedManifest = JSON.parse(strFromU8(manifestData))
  } catch {
    throw new Error('备份 manifest.json 无法解析')
  }
  const manifest = validateManifest(parsedManifest)
  const expectedEntries = new Map<string, { size: number; sha256: string }>()
  for (const skill of manifest.skills) {
    for (const file of skill.files) {
      expectedEntries.set(archiveEntryFor(skill, file.path), { size: file.size, sha256: file.sha256.toLowerCase() })
    }
  }
  for (const entry of central) {
    if (entry.name === 'manifest.json') continue
    if (!expectedEntries.has(entry.name)) {
      throw new Error(`备份归档包含未声明条目：${entry.name}`)
    }
  }
  for (const name of expectedEntries.keys()) {
    if (!centralNames.has(name)) throw new Error(`备份归档缺少文件：${name}`)
  }
  const entries = unzipSync(new Uint8Array(data), { filter: (file) => expectedEntries.has(file.name) })
  let totalBytes = manifestOnly['manifest.json']?.length ?? 0
  for (const [name, expected] of expectedEntries) {
    const dataEntry = entries[name]
    if (!dataEntry) throw new Error(`备份缺少文件：${name}`)
    if (dataEntry.length !== expected.size) throw new Error(`备份文件大小不一致：${name}`)
    if (sha256(dataEntry) !== expected.sha256) throw new Error(`备份文件哈希不一致：${name}`)
    totalBytes += dataEntry.length
    if (totalBytes > MAX_RESTORE_BYTES) throw new Error('备份解压后超过 1 GB')
  }
  return { entries, manifest, archiveSha256 }
}

export async function importSkillBackup(input: SkillBackupImportInput): Promise<SkillBackupSummary> {
  const source = path.resolve(input.archivePath)
  const { manifest, archiveSha256 } = await readArchive(source)
  const id = newBackupId()
  const dir = backupDir()
  await ensureDir(dir)
  const archivePath = path.join(dir, `${id}.zip`)
  const temporaryArchive = `${archivePath}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await fs.copyFile(source, temporaryArchive)
    const copied = await fs.readFile(temporaryArchive)
    if (sha256(copied) !== archiveSha256) throw new Error('导入过程中备份归档发生变化，请重试')
    await fs.rename(temporaryArchive, archivePath)
  } catch (error) {
    await fs.unlink(temporaryArchive).catch(() => undefined)
    throw error
  }
  const archive = await fs.readFile(archivePath)
  if (archive.length > MAX_BACKUP_BYTES) {
    await fs.unlink(archivePath).catch(() => undefined)
    throw new Error('备份归档超过 512 MB')
  }
  const row: Omit<BackupRow, 'deleted_at'> = {
    id,
    created_at: Date.now(),
    kind: 'manual',
    scope: manifest.scope,
    project_id: null,
    note: input.note?.trim() || null,
    archive_path: archivePath,
    archive_size: archive.length,
    archive_sha256: sha256(archive),
    skill_count: manifest.skills.length,
    file_count: manifest.skills.reduce((sum, skill) => sum + skill.files.length, 0),
    total_bytes: manifest.skills.reduce((sum, skill) => sum + skill.files.reduce((total, file) => total + file.size, 0), 0),
    manifest_json: JSON.stringify(manifest),
    status: 'ready'
  }
  const db = await getAppDb()
  transaction(db, () => {
    db.prepare(
      `INSERT INTO skill_backups
         (id, created_at, kind, scope, project_id, note, archive_path, archive_size, archive_sha256,
          skill_count, file_count, total_bytes, manifest_json, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      row.id,
      row.created_at,
      row.kind,
      row.scope,
      row.project_id,
      row.note,
      row.archive_path,
      row.archive_size,
      row.archive_sha256,
      row.skill_count,
      row.file_count,
      row.total_bytes,
      row.manifest_json,
      row.status
    )
    const insertItem = db.prepare(
      `INSERT OR IGNORE INTO skill_backup_items
         (backup_id, skill_id, skill_name, scope, source_path, relative_path, file_count, total_bytes, sha256)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    for (const skill of manifest.skills) {
      insertItem.run(
        row.id,
        skill.id,
        skill.name,
        skill.scope,
        skill.source,
        skill.archivePath,
        skill.files.length,
        skill.totalBytes,
        null
      )
    }
  })
  return summaryFromRow(row as BackupRow)
}

async function resolveRestoreRoot(
  backup: SkillBackupSummary,
  manifest: SkillBackupManifest,
  input: SkillBackupRestoreInput
): Promise<{ root: string; projectId?: string }> {
  const target = input.target ?? 'original'
  if (target === 'global' || (target === 'original' && manifest.scope === 'global')) {
    const root = getGlobalSkillSources()[0]?.path
    if (!root) throw new Error('找不到全局技能目录')
    return { root }
  }

  let project = null
  const targetRef = input.projectId ?? backup.projectId ?? undefined
  if (targetRef) {
    // 兼容旧备份把路径写入 project_id 的情况：优先按注册表解析（ID 或登记路径），再尝试 manifest。
    const registration = await findProjectRegistration(targetRef)
    project = registration ? await getProject(registration.id) : await getProject(targetRef)
  }
  if (!project) throw new Error('找不到恢复目标项目，请指定 projectId（不再按项目名称自动匹配）')
  const root = getProjectSkillSources(project.path)[0]?.path
  if (!root) throw new Error('找不到项目技能目录')
  return { root, projectId: project.id }
}

function targetForSkill(root: string, skill: SkillBackupManifestSkill, renameId?: string): string {
  const id = renameId ?? fileKeySegment(skill.id)
  if (skill.flat) {
    const filename = path.basename(skill.files[0]?.path || `${id}.md`)
    return path.join(root, `${id}${path.extname(filename) || '.md'}`)
  }
  return path.join(root, id)
}

async function pathExistsSafe(target: string): Promise<boolean> {
  try {
    await fs.lstat(target)
    return true
  } catch {
    return false
  }
}

function isStrictSubPath(root: string, target: string): boolean {
  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(target)
  if (resolvedRoot.toLowerCase() === resolvedTarget.toLowerCase()) return false
  return isSubPath(resolvedRoot, resolvedTarget)
}

function archiveEntryFor(skill: SkillBackupManifestSkill, relative: string): string {
  return skill.flat ? normaliseArchivePath(skill.archivePath) : normaliseArchivePath(`${skill.archivePath}/${relative}`)
}

export async function restoreSkillBackup(input: SkillBackupRestoreInput): Promise<SkillBackupRestoreResult> {
  if (input.dryRun !== true && input.confirm !== true) throw new Error('恢复备份需要 confirm=true')
  const backup = await getSkillBackup(input.backupId)
  if (!backup) throw new Error('备份不存在')
  if (!backup.manifest) throw new Error('备份清单缺失')
  const db = await getAppDb()
  const archiveRow = db
    .prepare('SELECT archive_sha256 FROM skill_backups WHERE id = ? AND deleted_at IS NULL')
    .get(input.backupId) as { archive_sha256?: string } | undefined
  const { entries, manifest } = await readArchive(backup.archivePath, {
    expectedSha256: archiveRow?.archive_sha256
  })
  const { root, projectId } = await resolveRestoreRoot(backup, manifest, input)
  if (!(await isPathComponentChainCanonical(root))) {
    throw new Error('恢复目标经过符号链接或 junction，或不在真实项目目录内')
  }
  const assertSafeRestoreTarget = async (candidate: string, requireRoot = true): Promise<void> => {
    if (!isStrictSubPath(root, candidate)) throw new Error(`恢复路径越界：${candidate}`)
    if (
      !(await isPathComponentChainCanonical(candidate)) ||
      (requireRoot &&
        (!(await isCanonicalDirectory(root)) || !(await isPathWithinCanonicalRoot(root, candidate))))
    ) {
      throw new Error(`恢复目标经过符号链接或 junction：${candidate}`)
    }
  }
  const conflict = input.conflict ?? 'skip'
  const items: SkillBackupRestoreItem[] = []
  const errors: string[] = []
  let added = 0
  let overwritten = 0
  let skipped = 0

  const targetExists = async (target: string): Promise<boolean> =>
    fs
      .stat(target)
      .then(() => true)
      .catch(() => false)

  const uniqueTarget = async (skill: SkillBackupManifestSkill): Promise<string> => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const suffix = `${Date.now()}-${attempt}-${randomBytes(2).toString('hex')}`
      const candidate = targetForSkill(root, skill, `${fileKeySegment(skill.id)}-imported-${suffix}`)
      if (!(await pathExistsSafe(candidate))) return candidate
    }
    throw new Error('无法为冲突技能生成唯一恢复目录')
  }

  const conflictPlan: Array<{ skill: SkillBackupManifestSkill; target: string; exists: boolean }> = []
  for (const skill of manifest.skills) {
    const target = targetForSkill(root, skill)
    await assertSafeRestoreTarget(target, false)
    conflictPlan.push({ skill, target, exists: await targetExists(target) })
  }

  if (!input.dryRun && conflict === 'overwrite' && conflictPlan.some((item) => item.exists)) {
    // 关键安全前置条件：按解析后的恢复目标范围备份；备份失败直接中止恢复。
    await createSkillBackup({
      scope: projectId ? 'project' : 'global',
      projectId,
      includeCompat: true,
      kind: 'pre-restore',
      note: `恢复 ${backup.id} 前自动备份`
    })
  }

  await ensureDir(root)
  if (!(await isCanonicalDirectory(root)) || !(await isPathComponentChainCanonical(root))) {
    throw new Error('恢复目标不是真实目录或经过符号链接/junction')
  }
  for (const planned of conflictPlan) {
    const { skill } = planned
    let target = planned.target
    let action: SkillBackupRestoreItem['action'] = 'create'
    if (planned.exists) {
      if (conflict === 'skip') action = 'skip'
      else if (conflict === 'overwrite') action = 'overwrite'
      else {
        action = 'rename'
        target = await uniqueTarget(skill)
      }
    }
    if (action === 'rename') await assertSafeRestoreTarget(target)
    else await assertSafeRestoreTarget(planned.target)
    items.push({ skillId: skill.id, name: skill.name, targetPath: target, action })
    if (input.dryRun) continue
    if (action === 'skip') {
      skipped += 1
      continue
    }
    const stagingRoot = path.join(root, `.writ-restore-${randomBytes(8).toString('hex')}`)
    try {
      await ensureDir(stagingRoot)
      let stagedItem: string
      if (skill.flat) {
        const file = skill.files[0]
        const key = archiveEntryFor(skill, file.path)
        const data = entries[key]
        if (!data) throw new Error(`备份缺少文件：${key}`)
        const stagedFile = path.join(stagingRoot, path.basename(target))
        await atomicWriteBuffer(stagedFile, data)
        stagedItem = stagedFile
      } else {
        for (const file of skill.files) {
          const rel = normaliseArchivePath(file.path)
          const key = archiveEntryFor(skill, rel)
          const data = entries[key]
          if (!data) throw new Error(`备份缺少文件：${key}`)
          const stagedFile = path.join(stagingRoot, ...rel.split('/'))
          if (!isStrictSubPath(stagingRoot, stagedFile)) throw new Error(`恢复路径越界：${rel}`)
          await atomicWriteBuffer(stagedFile, data)
        }
        stagedItem = stagingRoot
      }

      let trashed: string | undefined
      if (action === 'overwrite' && planned.exists) {
        trashed = await moveToTrash(target, 'skills')
      }
      try {
        await fs.rename(stagedItem, target)
      } catch (swapError) {
        if (trashed) {
          let restored = false
          try {
            await fs.rename(trashed, target)
            restored = true
          } catch {
            try {
              await fs.cp(trashed, target, { recursive: true, force: true })
              restored = true
            } catch {
              restored = false
            }
          }
          if (!restored) {
            throw new Error(
              `恢复写入失败且无法回滚原目标，原副本保留在 ${trashed}：${swapError instanceof Error ? swapError.message : String(swapError)}`
            )
          }
        }
        throw swapError
      }
      if (action === 'overwrite') overwritten += 1
      else added += 1
    } catch (error) {
      errors.push(`${skill.id}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      await fs.rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  if (!input.dryRun && (added > 0 || overwritten > 0)) {
    try {
      const restoredIds = new Set(
        items.filter((item) => item.action !== 'skip').map((item) => item.skillId)
      )
      const projectPath = projectId ? (await getProject(projectId))?.path : undefined
      const scan = await scanSkills({ projectPath, queryOpencode: false, includeBuiltins: false })
      const restored = scan.skills.filter(
        (skill) =>
          restoredIds.has(skill.id) &&
          (!projectId ? skill.scope !== 'project' : skill.scope === 'project')
      )
      for (const skill of restored) {
        const manifestSkill = manifest.skills.find((item) => item.id === skill.id)
        const files = manifestSkill?.files?.map((file) => file.path) ?? ['SKILL.md']
        await recordSkillMaintenanceEvent(skill, 'restore', files, { projectPath })
      }
    } catch {
      // 维护记录 best-effort，不影响已完成的恢复。
    }
  }

  const result: SkillBackupRestoreResult = {
    dryRun: Boolean(input.dryRun),
    backupId: backup.id,
    targetPath: root,
    items,
    added,
    overwritten,
    skipped,
    errors
  }
  db.prepare(
    `INSERT INTO skill_restore_runs
       (backup_id, started_at, finished_at, target_scope, target_path, mode, conflict,
        added, overwritten, skipped, errors, status, detail_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    backup.id,
    Date.now(),
    Date.now(),
    input.target ?? 'original',
    root,
    input.dryRun ? 'dry-run' : 'restore',
    conflict,
    added,
    overwritten,
    skipped,
    errors.length,
    errors.length ? 'error' : 'done',
    JSON.stringify(result)
  )
  return result
}

export async function latestSkillBackupAt(): Promise<number | undefined> {
  const db = await getAppDb()
  const row = db
    .prepare('SELECT MAX(created_at) AS value FROM skill_backups WHERE deleted_at IS NULL')
    .get() as { value?: number } | undefined
  return row?.value ?? undefined
}

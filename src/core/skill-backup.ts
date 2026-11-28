import { createHash, randomBytes } from 'node:crypto'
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
import { getProject, listProjects } from './projects.js'
import { scanSkills } from './scanner.js'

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

function normaliseArchivePath(value: string): string {
  const normalized = toPosix(value).replace(/^\/+/, '')
  if (path.isAbsolute(value) || normalized.includes('..') || /^[a-z]:/i.test(normalized)) {
    throw new Error(`备份清单包含非法路径：${value}`)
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
  projectPath?: string
): SkillSummary[] {
  const selected = skills.filter((skill) => {
    if (!skill.editable || skill.shadowed || !skill.skillFilePath) return false
    if (!path.isAbsolute(skill.skillFilePath)) return false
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
  const skills = selectSkills(scan.skills, input.scope, Boolean(input.includeCompat), project?.path)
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
    project_id: input.projectId ?? null,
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
      await fs.access(summary.archivePath)
      summary.status = 'ready'
    } catch {
      summary.status = 'missing'
    }
  }
  return summary
}

export async function exportSkillBackup(id: string, targetPath: string): Promise<string> {
  const backup = await getSkillBackup(id)
  if (!backup) throw new Error('备份不存在')
  if (backup.status !== 'ready') throw new Error('备份归档不可用')
  const resolved = path.resolve(targetPath)
  const target = path.extname(resolved).toLowerCase() === '.zip' ? resolved : path.join(resolved, `${id}.zip`)
  await ensureDir(path.dirname(target))
  await fs.copyFile(backup.archivePath, target)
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
  if (!Array.isArray(manifest.skills) || !manifest.skills.length) throw new Error('备份里没有技能')
  let totalFiles = 0
  let totalBytes = 0
  for (const skill of manifest.skills) {
    if (!skill || typeof skill.id !== 'string' || !skill.id.trim()) throw new Error('备份技能 ID 不正确')
    if (!Array.isArray(skill.files) || !skill.files.length) throw new Error(`备份技能缺少文件：${skill.id}`)
    normaliseArchivePath(skill.archivePath)
    for (const file of skill.files) {
      normaliseArchivePath(file.path)
      totalFiles += 1
      totalBytes += Number(file.size) || 0
    }
  }
  if (totalFiles > MAX_RESTORE_FILES) throw new Error('备份文件数超过限制')
  if (totalBytes > MAX_RESTORE_BYTES) throw new Error('备份解压后超过 1 GB')
  return manifest as SkillBackupManifest
}

async function readArchive(archivePath: string): Promise<{ entries: Record<string, Uint8Array>; manifest: SkillBackupManifest }> {
  const data = await fs.readFile(archivePath)
  if (data.length > MAX_BACKUP_BYTES) throw new Error('备份归档超过 512 MB')
  const entries = unzipSync(new Uint8Array(data))
  const manifestData = entries['manifest.json']
  if (!manifestData) throw new Error('备份缺少 manifest.json')
  const manifest = validateManifest(JSON.parse(strFromU8(manifestData)))
  let totalBytes = 0
  for (const entry of Object.values(entries)) totalBytes += entry.length
  if (totalBytes > MAX_RESTORE_BYTES) throw new Error('备份解压后超过 1 GB')
  return { entries, manifest }
}

export async function importSkillBackup(input: SkillBackupImportInput): Promise<SkillBackupSummary> {
  const source = path.resolve(input.archivePath)
  const { manifest } = await readArchive(source)
  const id = newBackupId()
  const dir = backupDir()
  await ensureDir(dir)
  const archivePath = path.join(dir, `${id}.zip`)
  await fs.copyFile(source, archivePath)
  const archive = await fs.readFile(archivePath)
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
  if (input.projectId) project = await getProject(input.projectId)
  else if (backup.projectId) project = await getProject(backup.projectId)
  else if (manifest.projectName) {
    const projects = await listProjects()
    project = projects.find((item) => item.name === manifest.projectName) ?? null
  }
  if (!project) throw new Error('找不到恢复目标项目，请指定 projectId')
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

function archiveEntryFor(skill: SkillBackupManifestSkill, relative: string): string {
  return skill.flat ? normaliseArchivePath(skill.archivePath) : normaliseArchivePath(`${skill.archivePath}/${relative}`)
}

export async function restoreSkillBackup(input: SkillBackupRestoreInput): Promise<SkillBackupRestoreResult> {
  if (input.dryRun !== true && input.confirm !== true) throw new Error('恢复备份需要 confirm=true')
  const backup = await getSkillBackup(input.backupId)
  if (!backup) throw new Error('备份不存在')
  if (!backup.manifest) throw new Error('备份清单缺失')
  const { entries, manifest } = await readArchive(backup.archivePath)
  const { root, projectId } = await resolveRestoreRoot(backup, manifest, input)
  const conflict = input.conflict ?? 'skip'
  const items: SkillBackupRestoreItem[] = []
  const errors: string[] = []
  let added = 0
  let overwritten = 0
  let skipped = 0

  const conflictPlan: Array<{ skill: SkillBackupManifestSkill; target: string; exists: boolean }> = []
  for (const skill of manifest.skills) {
    const target = targetForSkill(root, skill)
    const exists = await fs
      .stat(target)
      .then(() => true)
      .catch(() => false)
    conflictPlan.push({ skill, target, exists })
  }

  if (!input.dryRun && conflict === 'overwrite' && conflictPlan.some((item) => item.exists)) {
    try {
      await createSkillBackup({
        scope: manifest.scope,
        projectId,
        includeCompat: true,
        kind: 'pre-restore',
        note: `恢复 ${backup.id} 前自动备份`
      })
    } catch {
      // The target may be empty; do not block restore.
    }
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
        target = targetForSkill(root, skill, `${fileKeySegment(skill.id)}-imported-${Date.now()}`)
      }
    }
    items.push({ skillId: skill.id, name: skill.name, targetPath: target, action })
    if (input.dryRun) continue
    if (action === 'skip') {
      skipped += 1
      continue
    }
    try {
      if (action === 'overwrite' && planned.exists) {
        await moveToTrash(target, 'skills')
      }
      for (const file of skill.files) {
        const key = archiveEntryFor(skill, file.path)
        const data = entries[key]
        if (!data) throw new Error(`备份缺少文件：${key}`)
        const targetFile = skill.flat ? target : path.join(target, file.path)
        if (!isSubPath(root, targetFile)) throw new Error(`恢复路径越界：${targetFile}`)
        await atomicWriteBuffer(targetFile, data)
      }
      if (action === 'overwrite') overwritten += 1
      else added += 1
    } catch (error) {
      errors.push(`${skill.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const db = await getAppDb()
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

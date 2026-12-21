import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { APP_DATA_DIR } from './paths.js'
import { atomicWriteText } from './fs-utils.js'
import type { ProjectOperationIssue } from '../shared/types.js'

export const PROJECT_OPS_DIR = path.join(APP_DATA_DIR, 'project-ops')
export const PROJECT_OP_BACKUPS_DIR = path.join(APP_DATA_DIR, 'backups', 'project-ops')

export type ProjectOperationType = 'move' | 'relocate' | 'clean'
export type ProjectMoveVolumeMode = 'same' | 'cross'

export interface MetadataMove {
  from: string
  to: string
}

export interface SourceRetainedState {
  path: string
  status: 'retained' | 'pending'
  sizeBytes?: number
}

export interface ProjectOperationData {
  targetParent?: string
  folderName?: string
  sourceSizeBytes?: number
  stagingPath?: string
  quarantinePath?: string
  configTarget?: string
  configBackup?: string
  configExisted?: boolean
  configClearedHash?: string
  sync?: boolean
  registryBackup?: string
  manifestBackup?: string
  metadataMoves?: MetadataMove[]
  sourceRetained?: SourceRetainedState
  warnings?: ProjectOperationIssue[]
}

export interface ProjectOperationJournal {
  schemaVersion: 1
  opId: string
  type: ProjectOperationType
  projectId: string
  projectName: string
  oldPath: string
  newPath?: string
  volumeMode?: ProjectMoveVolumeMode
  phase: string
  createdAt: string
  updatedAt: string
  error?: string
  data: ProjectOperationData
}

export function newOperationId(): string {
  const timestamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  return `op_${timestamp}_${randomBytes(4).toString('hex')}`
}

export function operationJournalPath(opId: string): string {
  return path.join(PROJECT_OPS_DIR, `${opId}.json`)
}

export function operationBackupDir(opId: string): string {
  return path.join(PROJECT_OP_BACKUPS_DIR, opId)
}

export async function writeOperationJournal(journal: ProjectOperationJournal): Promise<void> {
  await fs.mkdir(PROJECT_OPS_DIR, { recursive: true })
  await atomicWriteText(operationJournalPath(journal.opId), `${JSON.stringify(journal, null, 2)}\n`)
}

const OperationJournalSchema = z
  .object({
    schemaVersion: z.literal(1),
    opId: z.string().min(1),
    type: z.enum(['move', 'relocate', 'clean']),
    projectId: z.string().min(1),
    projectName: z.string(),
    oldPath: z.string().min(1),
    newPath: z.string().optional(),
    volumeMode: z.enum(['same', 'cross']).optional(),
    phase: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
    error: z.string().optional(),
    data: z.object({}).passthrough()
  })
  .passthrough()

function parseOperationJournal(text: string): ProjectOperationJournal {
  const raw = JSON.parse(text) as unknown
  return OperationJournalSchema.parse(raw) as unknown as ProjectOperationJournal
}

export interface DamagedOperationJournal {
  opId: string
  file: string
  projectId?: string
  error: string
}

export async function readOperationJournal(opId: string): Promise<ProjectOperationJournal | null> {
  try {
    const text = await fs.readFile(operationJournalPath(opId), 'utf8')
    return parseOperationJournal(text)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function deleteOperationJournal(opId: string): Promise<void> {
  await fs.rm(operationJournalPath(opId), { force: true })
}

async function scanJournalFiles(): Promise<{ journals: ProjectOperationJournal[]; damaged: DamagedOperationJournal[] }> {
  let names: string[]
  try {
    names = await fs.readdir(PROJECT_OPS_DIR)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { journals: [], damaged: [] }
    throw error
  }
  const journals: ProjectOperationJournal[] = []
  const damaged: DamagedOperationJournal[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const opId = name.slice(0, -5)
    try {
      const text = await fs.readFile(path.join(PROJECT_OPS_DIR, name), 'utf8')
      const parsed = parseOperationJournal(text)
      journals.push(parsed)
    } catch (error) {
      let projectId: string | undefined
      try {
        const text = await fs.readFile(path.join(PROJECT_OPS_DIR, name), 'utf8')
        projectId = /"projectId"\s*:\s*"([^"]+)"/.exec(text)?.[1]
      } catch {
        // Ignore unreadable file details.
      }
      damaged.push({
        opId,
        file: path.join(PROJECT_OPS_DIR, name),
        ...(projectId ? { projectId } : {}),
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }
  journals.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  return { journals, damaged }
}

export async function listOperationJournals(): Promise<ProjectOperationJournal[]> {
  return (await scanJournalFiles()).journals
}

export async function listDamagedOperationJournals(): Promise<DamagedOperationJournal[]> {
  return (await scanJournalFiles()).damaged
}

export async function updateOperationJournal(
  journal: ProjectOperationJournal,
  patch: Partial<Omit<ProjectOperationJournal, 'schemaVersion' | 'opId' | 'createdAt' | 'data'>> & {
    data?: Partial<ProjectOperationData>
  }
): Promise<ProjectOperationJournal> {
  const next: ProjectOperationJournal = {
    ...journal,
    ...patch,
    data: { ...journal.data, ...(patch.data ?? {}) },
    updatedAt: new Date().toISOString()
  }
  await writeOperationJournal(next)
  return next
}

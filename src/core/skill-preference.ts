import type { SkillPreference, SkillPreferenceInput, SkillSummary } from '../shared/types.js'
import { getAppDb } from './db.js'
import { AppError } from './errors.js'
import {
  createSkillOwnerResolver,
  type SkillClassificationContext,
  type SkillClassificationIdentity
} from './skill-classification.js'

export const SKILL_PREFERENCE_NOTE_MAX = 500

interface PreferenceRow {
  rating?: number
  note?: string
  updated_at?: number
  owner_kind?: string
  owner_id?: string
  skill_id?: string
}

function parseRow(row: PreferenceRow | undefined): SkillPreference | undefined {
  if (!row || typeof row.rating !== 'number') return undefined
  return { rating: row.rating, note: String(row.note ?? ''), updatedAt: Number(row.updated_at ?? 0) }
}

function validatePreferenceInput(input: SkillPreferenceInput): { rating: number; note: string } {
  if (!input || typeof input !== 'object') throw new AppError('VALIDATION_ERROR', '口碑参数非法', 400)
  const rating = Number(input.rating)
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new AppError('VALIDATION_ERROR', '口碑评分须为 1–5 的整数', 400)
  }
  const note = typeof input.note === 'string' ? input.note.trim() : ''
  if (note.length > SKILL_PREFERENCE_NOTE_MAX) {
    throw new AppError('VALIDATION_ERROR', `口碑短评最多 ${SKILL_PREFERENCE_NOTE_MAX} 个字符`, 400)
  }
  return { rating, note }
}

export async function getSkillPreferenceRecord(identity: SkillClassificationIdentity): Promise<SkillPreference | undefined> {
  const db = await getAppDb()
  const row = db
    .prepare('SELECT rating, note, updated_at FROM skill_reputation WHERE owner_kind = ? AND owner_id = ? AND skill_id = ?')
    .get(identity.ownerKind, identity.ownerId, identity.skillId) as PreferenceRow | undefined
  return parseRow(row)
}

export async function setSkillPreferenceRecord(
  identity: SkillClassificationIdentity,
  input: SkillPreferenceInput
): Promise<SkillPreference> {
  const { rating, note } = validatePreferenceInput(input)
  const db = await getAppDb()
  const now = Date.now()
  db.prepare(
    `INSERT INTO skill_reputation (owner_kind, owner_id, skill_id, rating, note, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(owner_kind, owner_id, skill_id) DO UPDATE SET
       rating = excluded.rating, note = excluded.note, updated_at = excluded.updated_at`
  ).run(identity.ownerKind, identity.ownerId, identity.skillId, rating, note, now)
  return { rating, note, updatedAt: now }
}

export async function clearSkillPreferenceRecord(identity: SkillClassificationIdentity): Promise<void> {
  const db = await getAppDb()
  db.prepare('DELETE FROM skill_reputation WHERE owner_kind = ? AND owner_id = ? AND skill_id = ?').run(
    identity.ownerKind,
    identity.ownerId,
    identity.skillId
  )
}

export async function setSkillPreferenceForSkill(
  skill: SkillSummary,
  input: SkillPreferenceInput,
  options: SkillClassificationContext = {}
): Promise<SkillPreference> {
  const identity = await createSkillOwnerResolver(options)(skill)
  if (!identity) throw new AppError('VALIDATION_ERROR', '无法确定技能归属，不能保存口碑', 400)
  return setSkillPreferenceRecord(identity, input)
}

export async function clearSkillPreferenceForSkill(
  skill: SkillSummary,
  options: SkillClassificationContext = {}
): Promise<void> {
  const identity = await createSkillOwnerResolver(options)(skill)
  if (!identity) throw new AppError('VALIDATION_ERROR', '无法确定技能归属，不能清除口碑', 400)
  await clearSkillPreferenceRecord(identity)
}

/** 把人工口碑挂到技能摘要上；读取失败时降级为无口碑，不影响扫描。 */
export async function attachSkillPreferences(
  skills: SkillSummary[],
  options: SkillClassificationContext = {}
): Promise<SkillSummary[]> {
  let rows: PreferenceRow[] = []
  try {
    const db = await getAppDb()
    rows = db
      .prepare('SELECT owner_kind, owner_id, skill_id, rating, note, updated_at FROM skill_reputation')
      .all() as PreferenceRow[]
  } catch {
    rows = []
  }
  if (!rows.length) return skills.map((skill) => (skill.preference ? { ...skill, preference: undefined } : skill))
  const byKey = new Map<string, SkillPreference>()
  for (const row of rows) {
    const key = JSON.stringify([row.owner_kind ?? '', row.owner_id ?? '', row.skill_id ?? ''])
    const preference = parseRow(row)
    if (preference) byKey.set(key, preference)
  }
  const resolveOwner = createSkillOwnerResolver(options)
  const result: SkillSummary[] = []
  for (const skill of skills) {
    try {
      const identity = await resolveOwner(skill)
      const key = identity ? JSON.stringify([identity.ownerKind, identity.ownerId, identity.skillId]) : ''
      const preference = key ? byKey.get(key) : undefined
      if (preference) result.push({ ...skill, preference })
      else {
        const next = { ...skill }
        delete next.preference
        result.push(next)
      }
    } catch {
      const next = { ...skill }
      delete next.preference
      result.push(next)
    }
  }
  return result
}

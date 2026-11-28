import type { SkillSummary } from '../shared/types.js'
import { getAppDb, transaction } from './db.js'
import { toPosix } from './paths.js'

function skillFileKey(skill: SkillSummary): string {
  return toPosix(skill.skillFilePath).toLowerCase()
}

export async function saveSkillCache(skills: SkillSummary[], projectPath?: string): Promise<void> {
  const cacheable = skills.filter(
    (skill) => skill.skillFilePath && skill.skillFilePath !== 'skill://' && skill.scope !== 'builtin'
  )
  if (!cacheable.length) return
  try {
    const db = await getAppDb()
    const now = Date.now()
    transaction(db, () => {
      const statement = db.prepare(
        `INSERT INTO skill_cache
           (skill_file_key, skill_key, id, name, description, scope, source_id, source_path,
            skill_file, mtime, size, files_mtime, file_count, summary_json, warnings_json, project_path, scanned_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(skill_file_key) DO UPDATE SET
           skill_key = excluded.skill_key,
           id = excluded.id,
           name = excluded.name,
           description = excluded.description,
           scope = excluded.scope,
           source_id = excluded.source_id,
           source_path = excluded.source_path,
           skill_file = excluded.skill_file,
           mtime = excluded.mtime,
           size = excluded.size,
           files_mtime = excluded.files_mtime,
           file_count = excluded.file_count,
           summary_json = excluded.summary_json,
           warnings_json = excluded.warnings_json,
           project_path = excluded.project_path,
           scanned_at = excluded.scanned_at`
      )
      for (const skill of cacheable) {
        statement.run(
          skillFileKey(skill),
          skill.key,
          skill.id,
          skill.name,
          skill.description,
          skill.scope,
          skill.sourceId,
          skill.sourcePath,
          skill.skillFilePath,
          Math.round(skill.mtime),
          skill.size,
          Math.round(skill.mtime),
          skill.fileCount,
          JSON.stringify(skill),
          JSON.stringify(skill.warnings),
          projectPath ?? null,
          now
        )
      }
    })
  } catch {
    // The skill cache is an optimization; scanning still works without it.
  }
}

export async function readSkillCache(maxAgeMs = 10 * 60_000): Promise<SkillSummary[]> {
  try {
    const db = await getAppDb()
    const cutoff = Date.now() - maxAgeMs
    const rows = db
      .prepare(
        `SELECT summary_json FROM skill_cache
         WHERE scanned_at >= ? AND project_path IS NULL AND scope IN ('global', 'compat', 'custom')
         ORDER BY name COLLATE NOCASE`
      )
      .all(cutoff) as Array<{ summary_json?: string }>
    const skills: SkillSummary[] = []
    for (const row of rows) {
      if (!row.summary_json) continue
      try {
        skills.push(JSON.parse(row.summary_json) as SkillSummary)
      } catch {
        // Ignore a single corrupt row.
      }
    }
    return skills
  } catch {
    return []
  }
}

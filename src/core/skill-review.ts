import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  EvaluateSkillInput,
  SkillDetail,
  SkillEvaluation,
  SkillEvaluationVerdict,
  SkillReviewData,
  SkillSummary
} from '../shared/types.js'
import { APP_DATA_DIR } from './paths.js'
import { getAppDb } from './db.js'
import { AppError } from './errors.js'
import { runOpencode } from './opencode.js'
import { getSkillPreferenceRecord, SKILL_PREFERENCE_NOTE_MAX } from './skill-preference.js'
import {
  readSkillFileContentHash,
  resolveSkillClassificationIdentity,
  type SkillClassificationContext,
  type SkillClassificationIdentity
} from './skill-classification.js'

export const EVALUATION_DEFAULT_MODEL = 'opencode-go/hy4-flash-free'
export const EVALUATION_NOTE_MAX = SKILL_PREFERENCE_NOTE_MAX
export const EVALUATION_SNAPSHOT_MAX_CHARS = 60_000
export const EVALUATION_TIMEOUT_MS = 180_000

const EVALUATION_PROMPT = [
  '请评鉴附件中的羽书技能。不要调用任何工具，只基于附件内容判断。',
  '只输出一个 JSON 对象，不要 Markdown 代码块或额外解释，字段如下：',
  '{"verdict":"recommend|conditional|not-recommended","score":1到5的整数,"summary":"一句话结论","strengths":["最多5条"],"risks":["最多5条"],"suggestions":["最多5条"]}',
  '评鉴关注：描述与正文是否一致、步骤是否可执行、参考/脚本说明是否清楚、适用边界与风险。',
  '不要吹捧，不要编造附件里没有的事实；不确定的放在 risks 或 suggestions。'
].join('\n')

export type EvaluationRunner = (
  args: string[],
  timeout: number,
  options: { cwd?: string }
) => Promise<string>

interface EvaluationRow {
  id?: number
  model?: string
  verdict?: string
  score?: number | null
  summary?: string
  strengths_json?: string
  risks_json?: string
  suggestions_json?: string
  content_hash?: string | null
  evaluated_at?: number
}

function parseStringArray(value: unknown): string[] {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      return []
    }
  }
  if (!Array.isArray(parsed)) return []
  return parsed
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 8)
}

function normalizeVerdict(value: unknown): SkillEvaluationVerdict {
  if (value === 'recommend' || value === 'conditional' || value === 'not-recommended') return value
  throw new AppError('VALIDATION_ERROR', '模型评鉴返回的 verdict 非法', 502)
}

function normalizeScore(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const score = Number(value)
  if (!Number.isFinite(score) || Math.floor(score) !== score || score < 1 || score > 5) {
    throw new AppError('VALIDATION_ERROR', '模型评鉴返回的 score 须为 1–5 的整数', 502)
  }
  return score
}

function normalizeEvaluationText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError('VALIDATION_ERROR', `模型评鉴缺少 ${field}`, 502)
  }
  const trimmed = value.trim()
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
}

/** 从 `opencode run --format json` 的 NDJSON 输出里提取文本事件内容。 */
export function extractOpencodeText(output: string): string {
  const texts: string[] = []
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue
    try {
      const event = JSON.parse(trimmed) as {
        type?: string
        part?: { type?: string; text?: string }
        text?: string
      }
      if (event.type === 'text' && event.part?.type === 'text' && typeof event.part.text === 'string') {
        texts.push(event.part.text)
      } else if (typeof event.text === 'string') {
        texts.push(event.text)
      }
    } catch {
      // Ignore non-JSON log lines.
    }
  }
  return texts.join('\n').trim()
}

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidates = [fenced?.[1], trimmed].filter((item): item is string => Boolean(item && item.trim()))
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate)
    } catch {
      const start = candidate.indexOf('{')
      const end = candidate.lastIndexOf('}')
      if (start >= 0 && end > start) {
        try {
          return JSON.parse(candidate.slice(start, end + 1))
        } catch {
          // Try next candidate.
        }
      }
    }
  }
  throw new AppError('VALIDATION_ERROR', '无法从模型返回中解析评鉴 JSON', 502)
}

export interface ParsedEvaluation {
  verdict: SkillEvaluationVerdict
  score?: number
  summary: string
  strengths: string[]
  risks: string[]
  suggestions: string[]
}

export function parseSkillEvaluationOutput(output: string): ParsedEvaluation {
  const text = extractOpencodeText(output) || output
  const parsed = extractJsonObject(text) as Record<string, unknown> | null
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError('VALIDATION_ERROR', '模型评鉴返回不是 JSON 对象', 502)
  }
  const verdict = normalizeVerdict(parsed.verdict)
  const score = normalizeScore(parsed.score)
  const summary = normalizeEvaluationText(parsed.summary, 'summary', 4000)
  const strengths = parseStringArray(parsed.strengths_json ?? parsed.strengths)
  const risks = parseStringArray(parsed.risks_json ?? parsed.risks)
  const suggestions = parseStringArray(parsed.suggestions_json ?? parsed.suggestions)
  return {
    verdict,
    ...(score !== undefined ? { score } : {}),
    summary,
    strengths,
    risks,
    suggestions
  }
}

function rowToEvaluation(row: EvaluationRow): SkillEvaluation | null {
  const verdict = row.verdict
  if (verdict !== 'recommend' && verdict !== 'conditional' && verdict !== 'not-recommended') return null
  const evaluatedAt = Number(row.evaluated_at ?? 0)
  if (!Number.isFinite(evaluatedAt) || evaluatedAt <= 0) return null
  return {
    model: String(row.model ?? ''),
    verdict,
    ...(typeof row.score === 'number' ? { score: row.score } : {}),
    summary: String(row.summary ?? ''),
    strengths: parseStringArray(row.strengths_json),
    risks: parseStringArray(row.risks_json),
    suggestions: parseStringArray(row.suggestions_json),
    ...(row.content_hash ? { contentHash: row.content_hash } : {}),
    evaluatedAt
  }
}

function readEvaluationRows(db: DatabaseSync, identity: SkillClassificationIdentity, limit = 5): SkillEvaluation[] {
  const rows = db
    .prepare(
      `SELECT id, model, verdict, score, summary, strengths_json, risks_json, suggestions_json,
              content_hash, evaluated_at
       FROM skill_evaluations
       WHERE owner_kind = ? AND owner_id = ? AND skill_id = ?
       ORDER BY evaluated_at DESC, id DESC LIMIT ?`
    )
    .all(identity.ownerKind, identity.ownerId, identity.skillId, limit) as EvaluationRow[]
  return rows.map(rowToEvaluation).filter((item): item is SkillEvaluation => Boolean(item))
}

export async function getSkillReviewDataRecord(
  identity: SkillClassificationIdentity,
  currentContentHash?: string | null
): Promise<SkillReviewData> {
  const db = await getAppDb()
  const preference = await getSkillPreferenceRecord(identity)
  const history = readEvaluationRows(db, identity, 5)
  const evaluation = history[0]
  const stale = Boolean(
    evaluation?.contentHash && currentContentHash && evaluation.contentHash !== currentContentHash
  )
  return {
    ...(preference ? { preference } : {}),
    ...(evaluation ? { evaluation } : {}),
    ...(stale ? { evaluationStale: true } : {}),
    ...(history.length ? { evaluationHistory: history } : {})
  }
}

export async function getSkillReviewDataForSkill(
  skill: SkillSummary,
  options: SkillClassificationContext = {}
): Promise<SkillReviewData> {
  const identity = await resolveSkillClassificationIdentity(skill, options)
  if (!identity) return {}
  let currentHash: string | null = null
  try {
    currentHash = await readSkillFileContentHash(skill.skillFilePath)
  } catch {
    currentHash = null
  }
  return getSkillReviewDataRecord(identity, currentHash)
}

export async function saveSkillEvaluationRecord(
  identity: SkillClassificationIdentity,
  evaluation: SkillEvaluation,
  dbOverride?: DatabaseSync
): Promise<SkillEvaluation> {
  const db = dbOverride ?? (await getAppDb())
  const saved: SkillEvaluation = { ...evaluation, evaluatedAt: evaluation.evaluatedAt || Date.now() }
  db.prepare(
    `INSERT INTO skill_evaluations
       (owner_kind, owner_id, skill_id, content_hash, model, verdict, score, summary,
        strengths_json, risks_json, suggestions_json, evaluated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    identity.ownerKind,
    identity.ownerId,
    identity.skillId,
    saved.contentHash ?? null,
    saved.model,
    saved.verdict,
    saved.score ?? null,
    saved.summary,
    JSON.stringify(saved.strengths),
    JSON.stringify(saved.risks),
    JSON.stringify(saved.suggestions),
    saved.evaluatedAt
  )
  // 仅保留每个技能最近 20 条记录。
  db.prepare(
    `DELETE FROM skill_evaluations
     WHERE owner_kind = ? AND owner_id = ? AND skill_id = ?
       AND id NOT IN (
         SELECT id FROM skill_evaluations
         WHERE owner_kind = ? AND owner_id = ? AND skill_id = ?
         ORDER BY evaluated_at DESC, id DESC LIMIT 20
       )`
  ).run(
    identity.ownerKind,
    identity.ownerId,
    identity.skillId,
    identity.ownerKind,
    identity.ownerId,
    identity.skillId
  )
  return saved
}

/** 构造给模型评鉴的临时快照文本；不包含绝对路径。 */
export function buildEvaluationSnapshot(detail: SkillDetail): string {
  const files = detail.files
    .map((file) => `- ${file.path}（${file.kind}，${file.size} 字节${file.isText ? '' : '，二进制'}）`)
    .join('\n')
  const raw = detail.raw ?? ''
  const truncated = raw.length > EVALUATION_SNAPSHOT_MAX_CHARS
  const body = truncated ? `${raw.slice(0, EVALUATION_SNAPSHOT_MAX_CHARS)}\n\n[SKILL.md 内容已截断]` : raw
  return [
    '# 技能快照',
    `名称：${detail.name}`,
    `ID：${detail.id}`,
    `描述：${detail.description}`,
    '',
    '## 文件清单',
    files || '（无附属文件）',
    '',
    '## SKILL.md',
    body
  ].join('\n')
}

export async function cleanupOldEvaluationSnapshots(maxAgeMs = 24 * 60 * 60 * 1000): Promise<void> {
  try {
    const dir = path.join(APP_DATA_DIR, 'temp')
    const entries = await fs.readdir(dir).catch(() => [])
    const cutoff = Date.now() - Math.max(0, maxAgeMs)
    for (const name of entries) {
      if (!name.startsWith('skill-eval-') || !name.endsWith('.md')) continue
      const target = path.join(dir, name)
      const stat = await fs.stat(target).catch(() => null)
      if (stat && stat.mtimeMs < cutoff) await fs.rm(target, { force: true }).catch(() => undefined)
    }
  } catch {
    // Best effort cleanup.
  }
}

export async function evaluateSkillWithModel(
  detail: SkillDetail,
  input: EvaluateSkillInput,
  options: {
    projectPath?: string
    runner?: EvaluationRunner
    timeoutMs?: number
    model?: string
    envModel?: string
  } = {}
): Promise<SkillEvaluation> {
  if (input?.confirm !== true) {
    throw new AppError('VALIDATION_ERROR', '模型评鉴需要显式确认（confirm=true）', 400)
  }
  const identity = await resolveSkillClassificationIdentity(detail, { projectPath: options.projectPath })
  if (!identity) throw new AppError('VALIDATION_ERROR', '无法确定技能归属，不能保存评鉴', 400)
  const model =
    (input.model ?? '').trim() || options.model || options.envModel || process.env.WRIT_VERIFY_MODEL || EVALUATION_DEFAULT_MODEL
  if (model.length > 200) throw new AppError('VALIDATION_ERROR', '模型名称过长', 400)
  const runner = options.runner ?? runOpencode
  const timeout = options.timeoutMs ?? EVALUATION_TIMEOUT_MS
  const tempDir = path.join(APP_DATA_DIR, 'temp')
  await fs.mkdir(tempDir, { recursive: true })
  const snapshotPath = path.join(tempDir, `skill-eval-${randomUUID()}.md`)
  await fs.writeFile(snapshotPath, buildEvaluationSnapshot(detail), 'utf8')
  try {
    const baseArgs = ['run', '--model', model, '--format', 'json']
    const prompt = EVALUATION_PROMPT
    const attempt = async (args: string[]): Promise<string> => runner(args, timeout, { cwd: options.projectPath })
    let output: string
    try {
      output = await attempt([...baseArgs, '--file', snapshotPath, '--archived', prompt])
    } catch (firstError) {
      const firstMessage = firstError instanceof Error ? firstError.message : String(firstError)
      if (!/unknown option|archived/i.test(firstMessage)) throw firstError
      try {
        output = await attempt([...baseArgs, '--file', snapshotPath, prompt])
      } catch (secondError) {
        const secondMessage = secondError instanceof Error ? secondError.message : String(secondError)
        if (!/unknown option|--file|file/i.test(secondMessage)) throw secondError
        const inline = `${prompt}\n\n以下是技能快照（可能截断）：\n${buildEvaluationSnapshot(detail).slice(0, 8000)}`
        output = await attempt([...baseArgs, inline])
      }
    }
    const parsed = parseSkillEvaluationOutput(output)
    let contentHash: string | null = null
    try {
      contentHash = await readSkillFileContentHash(detail.skillFilePath)
    } catch {
      contentHash = null
    }
    await cleanupOldEvaluationSnapshots()
    return saveSkillEvaluationRecord(identity, {
      model,
      verdict: parsed.verdict,
      ...(parsed.score !== undefined ? { score: parsed.score } : {}),
      summary: parsed.summary,
      strengths: parsed.strengths,
      risks: parsed.risks,
      suggestions: parsed.suggestions,
      ...(contentHash ? { contentHash } : {}),
      evaluatedAt: Date.now()
    })
  } finally {
    await fs.rm(snapshotPath, { force: true }).catch(() => undefined)
  }
}

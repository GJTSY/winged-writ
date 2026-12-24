import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

const rootBase = await fs.mkdtemp(path.join(os.tmpdir(), 'writ-review-'))
process.env.WRIT_HOME = path.join(rootBase, 'appdata')
process.env.WRIT_DB = path.join(rootBase, 'appdata', 'writ.db')
process.env.WRIT_SKIP_MIGRATION = '1'

const { closeAppDb } = await import('../../src/core/db.js')
const authoring = await import('../../src/core/skill-authoring.js')
const skills = await import('../../src/core/skills.js')
const scanner = await import('../../src/core/scanner.js')
const review = await import('../../src/core/skill-review.js')
const preference = await import('../../src/core/skill-preference.js')

let root: string
let xdg: string

describe('skill reputation and model evaluation', () => {
  beforeEach(async () => {
    root = path.join(rootBase, randomUUID())
    xdg = path.join(root, 'xdg')
    await fs.mkdir(xdg, { recursive: true })
    process.env.XDG_CONFIG_HOME = xdg
    process.env.WRIT_DB = path.join(root, 'writ.db')
    closeAppDb()
  })

  afterEach(async () => {
    closeAppDb()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined)
  })

  afterAll(async () => {
    closeAppDb()
    await fs.rm(rootBase, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }).catch(() => undefined)
  })

  it('saves and clears 1-5 preference with note limits and attaches to scan summaries', async () => {
    const created = await authoring.createSkillWithActivation({
      scope: 'global',
      id: 'review-demo',
      name: 'Review Demo',
      description: '用于验证人工口碑与模型评鉴；返回测试结果。',
      body: '# Review Demo\n\n## 步骤\n\n1. 测试。',
      activate: false
    })
    const detail = await scanner.getSkillDetail(created.key, { queryOpencode: false })
    await expect(
      preference.setSkillPreferenceForSkill(detail, { rating: 0 })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(
      preference.setSkillPreferenceForSkill(detail, { rating: 6 })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(
      preference.setSkillPreferenceForSkill(detail, { rating: 4, note: 'x'.repeat(501) })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })

    const saved = await preference.setSkillPreferenceForSkill(detail, { rating: 4, note: '  流程清楚  ' })
    expect(saved).toMatchObject({ rating: 4, note: '流程清楚' })
    expect(saved.updatedAt).toBeGreaterThan(0)

    const reviewData = await review.getSkillReviewDataForSkill(detail)
    expect(reviewData.preference).toMatchObject({ rating: 4, note: '流程清楚' })
    expect(reviewData.evaluation).toBeUndefined()

    const scan = await scanner.scanSkills({ includeBuiltins: false, queryOpencode: false })
    expect(scan.skills.find((skill) => skill.key === created.key)?.preference).toMatchObject({ rating: 4 })

    await preference.clearSkillPreferenceForSkill(detail)
    const afterClear = await review.getSkillReviewDataForSkill(detail)
    expect(afterClear.preference).toBeUndefined()
  })

  it('requires confirmation, evaluates via snapshot file, flags stale content and handles fallback/errors', async () => {
    const created = await authoring.createSkillWithActivation({
      scope: 'global',
      id: 'eval-demo',
      name: 'Eval Demo',
      description: '用于验证模型评鉴；返回测试结果。',
      body: '# Eval Demo\n\n## 步骤\n\n1. 测试。',
      activate: false
    })
    const detail = await scanner.getSkillDetail(created.key, { queryOpencode: false })
    const calls: string[][] = []
    let snapshotSeen = ''
    let snapshotPathSeen = ''
    let failArchivedOnce = false
    const runner = async (args: string[]): Promise<string> => {
      calls.push(args)
      if (failArchivedOnce && args.includes('--archived')) {
        failArchivedOnce = false
        throw new Error("error: unknown option '--archived'")
      }
      const fileIndex = args.indexOf('--file')
      if (fileIndex >= 0) {
        snapshotPathSeen = args[fileIndex + 1] ?? ''
        expect(await fs.readFile(snapshotPathSeen, 'utf8')).toContain('# Eval Demo')
        snapshotSeen = await fs.readFile(snapshotPathSeen, 'utf8')
      }
      return [
        JSON.stringify({
          type: 'text',
          part: {
            type: 'text',
            text: JSON.stringify({
              verdict: 'conditional',
              score: 4,
              summary: '步骤清楚，但需要补充测试说明。',
              strengths: ['结构清晰', '范围明确', ''],
              risks: ['缺少失败回退'],
              suggestions: ['补充回退步骤']
            })
          }
        })
      ].join('\n')
    }

    await expect(
      review.evaluateSkillWithModel(detail, { confirm: false as never }, { runner })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(calls).toHaveLength(0)

    const evaluation = await review.evaluateSkillWithModel(
      detail,
      { confirm: true, model: 'test/model' },
      { runner }
    )
    expect(evaluation).toMatchObject({
      model: 'test/model',
      verdict: 'conditional',
      score: 4,
      summary: '步骤清楚，但需要补充测试说明。',
      strengths: ['结构清晰', '范围明确'],
      risks: ['缺少失败回退'],
      suggestions: ['补充回退步骤']
    })
    expect(evaluation.contentHash).toMatch(/^[a-f0-9]{64}$/)
    expect(calls[0]).toEqual(expect.arrayContaining(['run', '--model', 'test/model', '--format', 'json', '--archived', '--file']))
    expect(snapshotSeen).toContain('文件清单')
    expect(snapshotPathSeen).not.toContain(xdg)
    // 快照用后即删。
    await expect(fs.access(snapshotPathSeen)).rejects.toThrow()

    const reviewData = await review.getSkillReviewDataForSkill(detail)
    expect(reviewData.evaluation).toMatchObject({ verdict: 'conditional', score: 4 })
    expect(reviewData.evaluationStale).toBeUndefined()
    expect(reviewData.evaluationHistory).toHaveLength(1)

    // 技能正文变化后提示评鉴可能过期，但不清除旧评鉴。
    await skills.updateSkillBody(created.key, '# Eval Demo\n\n## 步骤\n\n1. 测试。\n2. 补充。')
    const changedDetail = await scanner.getSkillDetail(created.key, { queryOpencode: false })
    const changedReview = await review.getSkillReviewDataForSkill(changedDetail)
    expect(changedReview.evaluationStale).toBe(true)
    expect(changedReview.evaluation).toMatchObject({ verdict: 'conditional' })

    // 不支持 --archived 时回退到不带该参数的调用。
    failArchivedOnce = true
    const fallbackEval = await review.evaluateSkillWithModel(
      changedDetail,
      { confirm: true, model: 'fallback/model' },
      { runner }
    )
    expect(fallbackEval.model).toBe('fallback/model')
    expect(calls[calls.length - 2]).toContain('--archived')
    expect(calls[calls.length - 1]).not.toContain('--archived')
    expect(calls[calls.length - 1]).toContain('--file')

    // 模型返回非法结构：报错且不覆盖已有评鉴。
    const badRunner = async (): Promise<string> =>
      JSON.stringify({ type: 'text', part: { type: 'text', text: '{"verdict":"great"}' } })
    await expect(
      review.evaluateSkillWithModel(
        changedDetail,
        { confirm: true },
        { runner: badRunner }
      )
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    const afterError = await review.getSkillReviewDataForSkill(changedDetail)
    expect(afterError.evaluation?.model).toBe('fallback/model')

    // 快照截断与不包含绝对路径。
    const snapshot = review.buildEvaluationSnapshot({
      ...changedDetail,
      raw: 'x'.repeat(70_000)
    })
    expect(snapshot).toContain('SKILL.md 内容已截断')
    expect(snapshot).not.toContain(root)
  })
})

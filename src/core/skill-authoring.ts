import fs from 'node:fs/promises'
import path from 'node:path'
import {
  normalizeSkillClassificationPatch,
  type NormalizedSkillClassificationPatch
} from '../shared/skill-classification.js'
import type {
  CreateSkillInput,
  CreateSkillResult,
  SkillValidationResult,
  SkillWarning
} from '../shared/types.js'
import { syncProjectConfig } from './activation.js'
import { AppError } from './errors.js'
import { getProject, readProjectSidecar, updateProject, writeProjectSidecar } from './projects.js'
import {
  readSkillFileContentHash,
  setSkillClassificationRecord,
  type SkillClassificationIdentity
} from './skill-classification.js'
import { isPathWithinCanonicalRoot } from './path-identity.js'
import { withProjectLock } from './project-lock.js'
import { assertProjectWritable } from './project-recovery-guard.js'
import { getSkillDetail } from './scanner.js'
import { lintSkillContent, lintSkillDraftFile } from './skill-lint.js'
import { createSkill } from './skills.js'
import { ensureInjectionMigrated, withInjectionMigrationBypass } from './skill-injection.js'

function warningForProject(error: unknown): SkillWarning {
  return {
    code: 'PROJECT_ACTIVATION_FAILED',
    severity: 'warning',
    message: `技能已创建，但激活失败：${error instanceof Error ? error.message : String(error)}`
  }
}

function normalizeCreateClassification(input: CreateSkillInput): NormalizedSkillClassificationPatch | null {
  if (input.tier === undefined && input.domains === undefined && input.scenarios === undefined) return null
  const normalized = normalizeSkillClassificationPatch(
    { tier: input.tier, domains: input.domains, scenarios: input.scenarios },
    { requireTier: true }
  )
  if (!normalized.ok) throw new AppError('VALIDATION_ERROR', normalized.message, 400)
  return normalized.value
}

async function applyCreatedClassification(
  created: CreateSkillResult,
  classification: NormalizedSkillClassificationPatch | null,
  projectId?: string
): Promise<CreateSkillResult> {
  if (!classification) return created
  const identity: SkillClassificationIdentity | null =
    created.scope === 'global'
      ? { ownerKind: 'global', ownerId: '', skillId: created.id }
      : projectId
        ? { ownerKind: 'project', ownerId: projectId, skillId: created.id }
        : null
  if (!identity) {
    return {
      ...created,
      warnings: [
        ...created.warnings,
        {
          code: 'CLASSIFICATION_SAVE_FAILED',
          severity: 'warning',
          message: '技能已创建，但项目尚未登记，无法保存分级；导入项目后可手动设置'
        }
      ]
    }
  }
  try {
    const contentHash = await readSkillFileContentHash(path.join(created.path, 'SKILL.md'))
    const saved = await setSkillClassificationRecord(identity, classification, {
      origin: 'creator',
      contentHash
    })
    return { ...created, classification: saved.classification }
  } catch (error) {
    return {
      ...created,
      warnings: [
        ...created.warnings,
        {
          code: 'CLASSIFICATION_SAVE_FAILED',
          severity: 'warning',
          message: `技能已创建，但分类保存失败：${error instanceof Error ? error.message : String(error)}`
        }
      ]
    }
  }
}

/**
 * Creates a skill and, for project skills, adds it to the project active list
 * by default. Activation is deliberately explicit opt-out: a skill that is
 * created but denied by policies is usually not what the caller intended.
 */
async function createSkillWithActivationInner(input: CreateSkillInput): Promise<CreateSkillResult> {
  const classification = normalizeCreateClassification(input)
  await ensureInjectionMigrated()
  if (input.scope !== 'project') {
    const created = await applyCreatedClassification(
      await withInjectionMigrationBypass(() => createSkill(input)),
      classification
    )
    return { ...created, active: false, activation: 'not-applicable' }
  }
  if (!input.projectPath) {
    throw new Error('项目技能需要项目路径')
  }
  const initial = await getProject(input.projectPath)
  if (!initial) {
    const created = await applyCreatedClassification(
      await withInjectionMigrationBypass(() => createSkill(input)),
      classification
    )
    const message = '项目未导入羽书，无法同步技能策略'
    return {
      ...created,
      active: false,
      activation: 'error',
      activationError: message,
      warnings: [...created.warnings, warningForProject(message)]
    }
  }

  const shouldActivate = input.activate !== false
  return withProjectLock(initial.id, async () => {
    await assertProjectWritable(initial.id)
    return withInjectionMigrationBypass(async () => {
      const created = await applyCreatedClassification(await createSkill(input), classification, initial.id)
      try {
        const project = (await getProject(initial.id)) ?? initial
        const next = shouldActivate
          ? await updateProject(project.id, {
              activeSkillIds: [...new Set([...project.activeSkillIds, created.id])]
            })
          : project
        if (!next.syncEnabled) {
          return {
            ...created,
            active: shouldActivate,
            activation: shouldActivate ? 'sync-disabled' : 'inactive'
          }
        }
        try {
          await syncProjectConfig(next)
          return {
            ...created,
            active: shouldActivate,
            activation: shouldActivate ? 'active' : 'inactive'
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const sidecar = await readProjectSidecar(next.path).catch(() => ({}))
          await writeProjectSidecar(next.path, {
            ...sidecar,
            state: 'error',
            message: `技能已创建，但同步 OpenCode 配置失败：${message}`
          }).catch(() => undefined)
          return {
            ...created,
            active: shouldActivate,
            activation: 'error',
            activationError: message,
            warnings: [...created.warnings, warningForProject(error)]
          }
        }
      } catch (error) {
        return {
          ...created,
          active: false,
          activation: 'error',
          activationError: error instanceof Error ? error.message : String(error),
          warnings: [...created.warnings, warningForProject(error)]
        }
      }
    })
  })
}

export async function createSkillWithActivation(input: CreateSkillInput): Promise<CreateSkillResult> {
  const result = await createSkillWithActivationInner(input)
  try {
    const { reconcileAutoInjectionRules } = await import('./auto-injection.js')
    await reconcileAutoInjectionRules('skill-created')
  } catch {
    // 技能已创建；规则重算失败在下一次触发时重试。
  }
  return result
}

export async function validateSkill(
  key: string,
  options: { projectPath?: string } = {}
): Promise<SkillValidationResult> {
  const skill = await getSkillDetail(key, {
    projectPath: options.projectPath,
    queryOpencode: false,
    includeBuiltins: false
  })
  const project = options.projectPath ? await getProject(options.projectPath) : null
  const lintIssues = lintSkillContent({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    body: skill.body,
    files: skill.files.map((file) => file.path),
    autoinvoke: skill.autoinvoke
  })
  const attachmentIssues: SkillWarning[] = []
  if (!skill.flat) {
    const root = path.dirname(skill.skillFilePath)
    let totalBytes = 0
    let checkedFiles = 0
    for (const file of skill.files) {
      if (file.kind === 'prompt' || !file.isText) continue
      if (checkedFiles >= 60 || totalBytes >= 2 * 1024 * 1024) break
      if (file.size > 512 * 1024) continue
      const target = path.resolve(root, ...file.path.split('/'))
      try {
        if (!(await isPathWithinCanonicalRoot(root, target))) continue
        const stat = await fs.lstat(target)
        if (!stat.isFile() || stat.isSymbolicLink()) continue
        const content = await fs.readFile(target, 'utf8')
        totalBytes += content.length
        checkedFiles += 1
        attachmentIssues.push(...lintSkillDraftFile(file.path, content))
      } catch {
        // 附件读取失败由详情/编辑路径单独提示，不阻止 validate 输出其他结果。
      }
    }
  }
  const issues: SkillWarning[] = [
    ...new Map(
      [...skill.warnings, ...lintIssues, ...attachmentIssues].map((warning) => [
        `${warning.code}|${warning.path ?? ''}|${warning.message}`,
        {
          ...warning,
          severity:
            warning.severity ??
            (warning.code === 'FRONTMATTER_ERROR' || warning.code === 'READ_ERROR' ? 'error' : 'warning')
        }
      ])
    ).values()
  ]

  if (!project) {
    return { ok: !issues.some((issue) => issue.severity === 'error'), skill, issues, activation: 'not-selected' }
  }

  const active = project.activeSkillIds.includes(skill.id)
  return {
    ok: !issues.some((issue) => issue.severity === 'error'),
    skill,
    issues,
    active,
    activation: active ? 'active' : 'inactive'
  }
}

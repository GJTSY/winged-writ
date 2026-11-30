import type {
  CreateSkillInput,
  CreateSkillResult,
  SkillValidationResult,
  SkillWarning
} from '../shared/types.js'
import { syncProjectConfig } from './activation.js'
import { getProject, updateProject } from './projects.js'
import { getSkillDetail } from './scanner.js'
import { lintSkillContent } from './skill-lint.js'
import { createSkill } from './skills.js'

function warningForProject(error: unknown): SkillWarning {
  return {
    code: 'PROJECT_ACTIVATION_FAILED',
    severity: 'warning',
    message: `技能已创建，但激活失败：${error instanceof Error ? error.message : String(error)}`
  }
}

/**
 * Creates a skill and, for project skills, adds it to the project active list
 * by default. Activation is deliberately explicit opt-out: a skill that is
 * created but denied by policies is usually not what the caller intended.
 */
export async function createSkillWithActivation(input: CreateSkillInput): Promise<CreateSkillResult> {
  const created = await createSkill(input)
  if (input.scope !== 'project' || input.activate === false) {
    return {
      ...created,
      active: false,
      activation: input.scope === 'project' ? 'inactive' : 'not-applicable'
    }
  }

  if (!input.projectPath) {
    return {
      ...created,
      active: false,
      activation: 'error',
      activationError: '缺少项目路径',
      warnings: [...created.warnings, warningForProject('缺少项目路径')]
    }
  }

  try {
    const project = await getProject(input.projectPath)
    if (!project) {
      const message = '项目未导入羽书，无法自动激活'
      return {
        ...created,
        active: false,
        activation: 'error',
        activationError: message,
        warnings: [...created.warnings, warningForProject(message)]
      }
    }

    const activeSkillIds = [...new Set([...project.activeSkillIds, created.id])]
    const next = await updateProject(project.id, { activeSkillIds })
    if (!next.syncEnabled) {
      return { ...created, active: true, activation: 'sync-disabled' }
    }

    try {
      await syncProjectConfig(next)
      return { ...created, active: true, activation: 'active' }
    } catch (error) {
      return {
        ...created,
        active: true,
        activation: 'error',
        activationError: error instanceof Error ? error.message : String(error),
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
  const issues: SkillWarning[] = [
    ...new Map(
      [...skill.warnings, ...lintIssues].map((warning) => [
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

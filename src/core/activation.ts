import fs from 'node:fs/promises'
import path from 'node:path'
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser'
import type {
  ActivationPlan,
  ActivationPolicyStatement,
  ActivationStatus,
  Project,
  SkillSummary,
  SyncState
} from '../shared/types.js'
import {
  atomicWriteText,
  backupFile,
  hashText,
  pathExists,
  readTextFile
} from './fs-utils.js'
import { scanSkills } from './scanner.js'
import { listVisibleSkillsWithModel } from './opencode.js'
import { findGlobalOpencodeConfig } from './opencode-config.js'
import { readProjectIntro, writeProjectMarkdown } from './intro.js'
import {
  configSyncSidecarPath,
  readProjectSidecar,
  writeProjectSidecar
} from './projects.js'

export interface ConfigSyncSidecar {
  target?: string
  managedPolicies?: ActivationPolicyStatement[]
  managedInstructions?: string[]
  baseHash?: string
  lastSyncedAt?: string
  lastVerifiedAt?: string
  state?: SyncState
  message?: string
  staticIssues?: string[]
  modelVisibleSkillIds?: string[]
  deepVerified?: boolean
  deepModel?: string
}

const DEFAULT_SCHEMA = 'https://opencode.ai/config.json'
const PROJECT_INSTRUCTION_PATH = '.writ/PROJECT.md'
const LEGACY_PROJECT_INSTRUCTION_PATH = '.skilldeck/PROJECT.md'

function policyKey(policy: ActivationPolicyStatement): string {
  return `${policy.action}\u0000${policy.resource}\u0000${policy.effect}`
}

function isPolicyStatement(value: unknown): value is ActivationPolicyStatement {
  if (!value || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  return typeof item.action === 'string' && typeof item.resource === 'string' && (item.effect === 'allow' || item.effect === 'deny')
}

async function findConfigTarget(project: Project, previousTarget?: string): Promise<string> {
  if (previousTarget && (await pathExists(previousTarget))) return previousTarget
  const candidates = [
    path.join(project.path, '.opencode', 'opencode.jsonc'),
    path.join(project.path, '.opencode', 'opencode.json'),
    path.join(project.path, 'opencode.jsonc'),
    path.join(project.path, 'opencode.json')
  ]
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate
  }
  return path.join(project.path, '.opencode', 'opencode.json')
}

async function readConfigText(target: string): Promise<string> {
  if (!(await pathExists(target))) return ''
  return (await readTextFile(target)).text
}

function parseConfig(text: string): { value: Record<string, unknown>; errors: ParseError[] } {
  if (!text.trim()) return { value: {}, errors: [] }
  const errors: ParseError[] = []
  const value = parse(text, errors, { allowTrailingComma: true, disallowComments: false }) as unknown
  if (errors.length) return { value: {}, errors }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { value: {}, errors: [] }
  return { value: value as Record<string, unknown>, errors: [] }
}

export function mergeConfigText(
  currentText: string,
  managedPolicies: ActivationPolicyStatement[],
  managedInstructions: string[],
  nextPolicies: ActivationPolicyStatement[],
  nextInstructions: string[],
  targetExists: boolean
): { text: string; policies: unknown[]; instructions: string[] } {
  let text = currentText
  if (!text.trim()) {
    text = `${JSON.stringify({ $schema: DEFAULT_SCHEMA }, null, 2)}\n`
  }
  const parsed = parseConfig(text)
  if (parsed.errors.length) {
    throw new Error(`OpenCode 配置解析失败：${targetExists ? '文件存在但格式有误' : '新文件创建失败'}（偏移 ${parsed.errors[0]?.offset ?? '?' }）`)
  }
  const current = parsed.value
  const currentPolicies = Array.isArray(current.policies) ? current.policies.filter(isPolicyStatement) : []
  const currentInstructions = Array.isArray(current.instructions)
    ? current.instructions.filter((item): item is string => typeof item === 'string')
    : []

  const managedPolicyKeys = new Set(managedPolicies.map(policyKey))
  const managedInstructionSet = new Set([
    ...managedInstructions,
    PROJECT_INSTRUCTION_PATH,
    LEGACY_PROJECT_INSTRUCTION_PATH
  ])
  const keptPolicies = currentPolicies.filter((policy) => !managedPolicyKeys.has(policyKey(policy)))
  const keptInstructions = currentInstructions.filter((instruction) => !managedInstructionSet.has(instruction))

  const policies = [...keptPolicies]
  for (const policy of nextPolicies) {
    if (!policies.some((existing) => policyKey(existing) === policyKey(policy))) {
      policies.push(policy)
    }
  }
  const instructions = [...keptInstructions]
  for (const instruction of nextInstructions) {
    if (!instructions.includes(instruction)) instructions.push(instruction)
  }

  const formatting = { insertSpaces: true, tabSize: 2, eol: '\n' }
  if (policies.length) {
    const edits = modify(text, ['policies'], policies, { formattingOptions: formatting })
    text = applyEdits(text, edits)
  } else if (Object.prototype.hasOwnProperty.call(current, 'policies')) {
    const edits = modify(text, ['policies'], undefined, { formattingOptions: formatting })
    text = applyEdits(text, edits)
  }
  if (instructions.length) {
    const edits = modify(text, ['instructions'], instructions, { formattingOptions: formatting })
    text = applyEdits(text, edits)
  } else if (Object.prototype.hasOwnProperty.call(current, 'instructions')) {
    const edits = modify(text, ['instructions'], undefined, { formattingOptions: formatting })
    text = applyEdits(text, edits)
  }
  return { text, policies, instructions }
}

export function computeActivationPlan(project: Project, skills: SkillSummary[], targetPath: string): ActivationPlan {
  const active = new Set(project.activeSkillIds)
  const builtins = skills.filter((skill) => skill.scope === 'builtin')
  const fileSkills = skills.filter((skill) => skill.scope !== 'builtin' && skill.editable)
  const inactiveSkills = fileSkills.filter((skill) => !active.has(skill.id))
  if (!project.includeBuiltins) {
    inactiveSkills.push(...builtins.filter((skill) => !active.has(skill.id)))
  }
  const inactiveIds = [...new Set(inactiveSkills.map((skill) => skill.id))]
  const builtinIds = [...new Set(builtins.map((skill) => skill.id))]

  let policies: ActivationPolicyStatement[]
  if (project.strictSkills) {
    policies = [{ action: 'skill.use', resource: '*', effect: 'deny' }]
    const allowIds = new Set(project.activeSkillIds)
    if (project.includeBuiltins) for (const id of builtinIds) allowIds.add(id)
    for (const id of allowIds) {
      policies.push({ action: 'skill.use', resource: id, effect: 'allow' })
    }
    const keys = new Set<string>()
    policies = policies.filter((policy) => {
      const key = policyKey(policy)
      if (keys.has(key)) return false
      keys.add(key)
      return true
    })
  } else {
    policies = inactiveIds.map((id) => ({ action: 'skill.use', resource: id, effect: 'deny' as const }))
  }

  return {
    mode: project.strictSkills ? 'strict' : 'explicit',
    activeSkillIds: [...new Set(project.activeSkillIds)],
    inactiveSkillIds: inactiveIds,
    builtinSkillIds: builtinIds,
    policies,
    targetPath
  }
}

function statusFromSidecar(project: Project, sidecar: ConfigSyncSidecar): ActivationStatus {
  if (!project.syncEnabled) {
    return {
      enabled: false,
      targetPath: sidecar.target,
      lastSyncedAt: sidecar.lastSyncedAt,
      lastVerifiedAt: sidecar.lastVerifiedAt,
      state: 'disabled',
      message: '项目未启用 OpenCode 配置同步'
    }
  }
  const state: SyncState = sidecar.state ?? (sidecar.target && sidecar.lastSyncedAt ? 'synced' : 'pending')
  return {
    enabled: true,
    targetPath: sidecar.target,
    lastSyncedAt: sidecar.lastSyncedAt,
    lastVerifiedAt: sidecar.lastVerifiedAt,
    state,
    message: sidecar.message,
    staticIssues: sidecar.staticIssues,
    modelVisibleSkillIds: sidecar.modelVisibleSkillIds,
    deepVerified: sidecar.deepVerified,
    deepModel: sidecar.deepModel
  }
}

interface ParsedPolicy {
  action: string
  resource: string
  effect: 'allow' | 'deny'
}

function wildcardMatch(pattern: string, value: string): boolean {
  const expression = `^${pattern
    .split('')
    .map((char) => {
      if (char === '*') return '.*'
      if (char === '?') return '.'
      return char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    })
    .join('')}$`
  return new RegExp(expression, 'i').test(value)
}

async function readPolicies(file: string): Promise<ParsedPolicy[]> {
  try {
    const text = (await readTextFile(file)).text
    if (!text.trim()) return []
    const errors: ParseError[] = []
    const value = parse(text, errors, { allowTrailingComma: true, disallowComments: false }) as
      | { policies?: unknown }
      | undefined
    if (errors.length || !value || !Array.isArray(value.policies)) return []
    return value.policies.filter((item): item is ParsedPolicy => {
      if (!item || typeof item !== 'object') return false
      const policy = item as Record<string, unknown>
      return (
        typeof policy.action === 'string' &&
        typeof policy.resource === 'string' &&
        (policy.effect === 'allow' || policy.effect === 'deny')
      )
    })
  } catch {
    return []
  }
}

function lastMatchingPolicy(policies: ParsedPolicy[], skillId: string): ParsedPolicy | undefined {
  let match: ParsedPolicy | undefined
  for (const policy of policies) {
    if (policy.action !== 'skill.use') continue
    if (wildcardMatch(policy.resource, skillId)) match = policy
  }
  return match
}

async function staticPolicyCheck(
  project: Project,
  inactiveIds: string[],
  targetPath: string
): Promise<string[]> {
  const issues: string[] = []
  const targetPolicies = await readPolicies(targetPath)
  for (const id of inactiveIds) {
    const last = lastMatchingPolicy(targetPolicies, id)
    if (!last || last.effect !== 'deny') {
      issues.push(`项目配置没有最终 deny 技能 ${id}`)
    }
  }

  const otherConfigs = new Set<string>()
  try {
    otherConfigs.add(await findGlobalOpencodeConfig())
  } catch {
    // No global config.
  }
  for (const file of [
    path.join(project.path, 'opencode.jsonc'),
    path.join(project.path, 'opencode.json')
  ]) {
    if (path.resolve(file) !== path.resolve(targetPath)) otherConfigs.add(file)
  }
  for (const file of otherConfigs) {
    if (!(await pathExists(file))) continue
    const policies = await readPolicies(file)
    for (const id of inactiveIds) {
      const last = lastMatchingPolicy(policies, id)
      if (last?.effect === 'allow') {
        issues.push(`${path.basename(file)} 中较宽的 allow 可能重新放行 ${id}`)
      }
    }
  }
  return [...new Set(issues)]
}

export async function getActivationStatus(project: Project): Promise<ActivationStatus> {
  const sidecar = await readProjectSidecar(project.path)
  return statusFromSidecar(project, sidecar as ConfigSyncSidecar)
}

export async function previewProjectConfig(project: Project): Promise<{
  targetPath: string
  before: string
  after: string
  plan: ActivationPlan
}> {
  const sidecar = (await readProjectSidecar(project.path)) as ConfigSyncSidecar
  const targetPath = await findConfigTarget(project, sidecar.target)
  const before = await readConfigText(targetPath)
  const scan = await scanSkills({ projectPath: project.path, includeBuiltins: true, queryOpencode: true })
  const plan = computeActivationPlan(project, scan.skills, targetPath)
  const intro = await readProjectIntro(project.path)
  const instructions = project.injectIntro && intro.intro ? [PROJECT_INSTRUCTION_PATH] : []
  const { text } = mergeConfigText(
    before,
    sidecar.managedPolicies ?? [],
    sidecar.managedInstructions ?? [],
    plan.policies,
    instructions,
    Boolean(before)
  )
  return { targetPath, before, after: text, plan }
}

export async function syncProjectConfig(project: Project): Promise<ActivationStatus> {
  const sidecar = (await readProjectSidecar(project.path)) as ConfigSyncSidecar
  if (!project.syncEnabled) {
    return clearProjectConfig(project)
  }

  const targetPath = await findConfigTarget(project, sidecar.target)
  const before = await readConfigText(targetPath)
  const scan = await scanSkills({ projectPath: project.path, includeBuiltins: true, queryOpencode: true })
  const plan = computeActivationPlan(project, scan.skills, targetPath)

  const intro = await readProjectIntro(project.path)
  if (project.injectIntro && intro.intro) {
    await writeProjectMarkdown(project.path, intro.intro, project.projectType)
  }
  const instructions = project.injectIntro && intro.intro ? [PROJECT_INSTRUCTION_PATH] : []

  const { text } = mergeConfigText(
    before,
    sidecar.managedPolicies ?? [],
    sidecar.managedInstructions ?? [],
    plan.policies,
    instructions,
    Boolean(before)
  )

  if (before) {
    await backupFile(targetPath, 'config', project.id, path.basename(targetPath))
  }
  await atomicWriteText(targetPath, text)

  const nextSidecar: ConfigSyncSidecar = {
    target: targetPath,
    managedPolicies: plan.policies,
    managedInstructions: instructions,
    baseHash: hashText(text),
    lastSyncedAt: new Date().toISOString(),
    lastVerifiedAt: undefined,
    state: 'synced',
    message: `已写入 ${plan.policies.length} 条 skill 策略；建议重新做策略检查/深度验证`
  }
  await writeProjectSidecar(project.path, nextSidecar)
  return statusFromSidecar(project, nextSidecar)
}

export async function clearProjectConfig(project: Project): Promise<ActivationStatus> {
  const sidecar = (await readProjectSidecar(project.path)) as ConfigSyncSidecar
  if (sidecar.target && (await pathExists(sidecar.target))) {
    const before = await readConfigText(sidecar.target)
    if (before) {
      await backupFile(sidecar.target, 'config', project.id, path.basename(sidecar.target))
      const { text } = mergeConfigText(
        before,
        sidecar.managedPolicies ?? [],
        sidecar.managedInstructions ?? [],
        [],
        [],
        true
      )
      await atomicWriteText(sidecar.target, text)
    }
  }
  const nextSidecar: ConfigSyncSidecar = {
    ...sidecar,
    managedPolicies: [],
    managedInstructions: [],
    baseHash: undefined,
    state: 'disabled',
    message: '已移除羽书管理的策略'
  }
  await writeProjectSidecar(project.path, nextSidecar)
  return {
    enabled: false,
    targetPath: sidecar.target,
    lastSyncedAt: sidecar.lastSyncedAt,
    lastVerifiedAt: sidecar.lastVerifiedAt,
    state: 'disabled',
    message: nextSidecar.message
  }
}

export interface VerifyProjectOptions {
  deep?: boolean
  model?: string
}

export async function verifyProjectConfig(
  project: Project,
  options: VerifyProjectOptions = {}
): Promise<ActivationStatus> {
  const sidecar = (await readProjectSidecar(project.path)) as ConfigSyncSidecar
  const status = statusFromSidecar(project, sidecar)
  if (!status.enabled) return status

  try {
    const targetPath = sidecar.target ?? (await findConfigTarget(project))
    const scan = await scanSkills({ projectPath: project.path, includeBuiltins: true, queryOpencode: true })
    const available = scan.skills
    const active = new Set(project.activeSkillIds)
    const availableIds = new Set(available.map((skill) => skill.id))
    const inactiveIds = [
      ...new Set(
        available
          .filter((skill) => skill.scope !== 'builtin' || !project.includeBuiltins)
          .filter((skill) => !active.has(skill.id))
          .map((skill) => skill.id)
      )
    ]
    const activeFileIds = project.activeSkillIds.filter((id) => availableIds.has(id))
    const staticIssues = await staticPolicyCheck(project, inactiveIds, targetPath)

    let missingActive: string[] = []
    let stillVisible: string[] = []
    let visibleIds: string[] | undefined
    let deepModel: string | undefined
    let deepVerified = false

    if (options.deep) {
      const result = await listVisibleSkillsWithModel(project.path, options.model)
      visibleIds = result.skillIds
      deepModel = result.model
      deepVerified = true
      stillVisible = inactiveIds.filter((id) => visibleIds!.includes(id))
      missingActive = activeFileIds.filter((id) => !visibleIds!.includes(id))
    }

    const deepOk = deepVerified ? stillVisible.length === 0 : staticIssues.length === 0
    const state: SyncState = deepOk ? 'synced' : 'conflict'
    let message: string
    if (deepVerified) {
      message = deepOk
        ? `深度验证通过（${deepModel}）：模型可见 ${visibleIds?.length ?? 0} 个技能，未激活技能均不可见`
        : `深度验证未通过：${stillVisible.join(', ') || '未知技能'} 仍然可见`
      if (missingActive.length) {
        message += `；有 ${missingActive.length} 个已激活技能没有被模型列出：${missingActive.join(', ')}`
      }
    } else if (staticIssues.length) {
      message = `策略检查未通过：${staticIssues.slice(0, 3).join('；')}`
    } else {
      message = `策略检查通过：${inactiveIds.length} 个未激活技能已写入 deny。点击“深度验证”让免费模型确认真实可见列表。`
    }

    const nextSidecar: ConfigSyncSidecar = {
      ...sidecar,
      target: targetPath,
      lastVerifiedAt: new Date().toISOString(),
      state,
      message,
      staticIssues,
      modelVisibleSkillIds: visibleIds,
      deepVerified,
      deepModel
    }
    await writeProjectSidecar(project.path, nextSidecar)
    return {
      ...statusFromSidecar(project, nextSidecar),
      missingActiveSkillIds: missingActive,
      stillVisibleInactiveSkillIds: stillVisible,
      staticIssues,
      modelVisibleSkillIds: visibleIds,
      deepVerified,
      deepModel
    }
  } catch (error) {
    const nextSidecar: ConfigSyncSidecar = {
      ...sidecar,
      lastVerifiedAt: new Date().toISOString(),
      state: 'error',
      message: error instanceof Error ? error.message : String(error)
    }
    await writeProjectSidecar(project.path, nextSidecar)
    return { ...statusFromSidecar(project, nextSidecar), state: 'error' }
  }
}

export async function readSidecarFile(projectPath: string): Promise<ConfigSyncSidecar> {
  try {
    return JSON.parse(await fs.readFile(configSyncSidecarPath(projectPath), 'utf8')) as ConfigSyncSidecar
  } catch {
    return {}
  }
}

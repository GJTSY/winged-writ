import fs from 'node:fs/promises'
import path from 'node:path'
import {
  applyEdits,
  findNodeAtLocation,
  getNodeValue,
  modify,
  parse,
  parseTree,
  type ParseError
} from 'jsonc-parser'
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
import { isPathWithinCanonicalRoot } from './path-identity.js'
import { scanSkills } from './scanner.js'
import { listVisibleSkillsWithModel } from './opencode.js'
import { findGlobalOpencodeConfig } from './opencode-config.js'
import { readProjectIntro, writeProjectMarkdown } from './intro.js'
import { getInjectionStatus, readInjectionStateFile } from './skill-injection.js'
import { loadAppConfig } from './config.js'
import {
  configSyncSidecarPath,
  readProjectSidecar,
  writeProjectSidecar
} from './projects.js'

export interface ConfigSyncSidecar {
  target?: string
  /** 相对项目根目录的配置目标；移动/重定位项目后优先使用它 */
  targetRelative?: string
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
  injectedSkillIds?: string[]
  unexpectedVisibleSkillIds?: string[]
  stillVisibleInactiveSkillIds?: string[]
  missingActiveSkillIds?: string[]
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

function isRelativeSafe(relative: string): boolean {
  const normalized = path.normalize(relative)
  return Boolean(relative.trim()) && !path.isAbsolute(normalized) && !normalized.startsWith('..') && normalized !== '.'
}

export function relativeConfigTarget(projectPath: string, targetPath: string): string | null {
  const relative = path.relative(path.resolve(projectPath), path.resolve(targetPath))
  if (!relative || !isRelativeSafe(relative)) return null
  return relative.replaceAll('\\', '/')
}

/**
 * 解析项目 OpenCode 配置目标，保证目标位于项目根目录内。
 * 返回 error 表示侧车记录指向项目外部或包含非法相对路径，调用方应拒绝移动/清理。
 */
export function resolveSidecarConfigTarget(
  projectPath: string,
  sidecar: ConfigSyncSidecar
): { targetPath: string; relative: string; error?: string } {
  const root = path.resolve(projectPath)
  if (typeof sidecar.targetRelative === 'string' && sidecar.targetRelative.trim()) {
    if (!isRelativeSafe(sidecar.targetRelative)) {
      return { targetPath: path.join(root, '.opencode', 'opencode.json'), relative: '', error: '配置目标的相对路径不合法' }
    }
    const targetPath = path.resolve(root, sidecar.targetRelative)
    const relative = relativeConfigTarget(root, targetPath)
    if (!relative) {
      return { targetPath, relative: '', error: '配置目标不在项目目录内' }
    }
    return { targetPath, relative }
  }
  if (typeof sidecar.target === 'string' && sidecar.target.trim()) {
    const targetPath = path.resolve(sidecar.target)
    const relative = relativeConfigTarget(root, targetPath)
    if (!relative) {
      return { targetPath, relative: '', error: `配置目标不在项目目录内：${targetPath}` }
    }
    return { targetPath, relative }
  }
  return { targetPath: path.join(root, '.opencode', 'opencode.json'), relative: '.opencode/opencode.json' }
}

async function findConfigTarget(project: Project, sidecar: ConfigSyncSidecar = {}): Promise<string> {
  const resolved = resolveSidecarConfigTarget(project.path, sidecar)
  if (resolved.error) throw new Error(resolved.error)
  const explicitTarget = Boolean(
    (typeof sidecar.targetRelative === 'string' && sidecar.targetRelative.trim()) ||
      (typeof sidecar.target === 'string' && sidecar.target.trim())
  )
  const previousTarget = resolved.targetPath
  if (explicitTarget && (await pathExists(previousTarget))) return previousTarget
  // 无显式 sidecar 记录时严格按优先级探测，不能被默认 `.opencode/opencode.json` 抢先命中。
  const candidates = [
    path.join(project.path, '.opencode', 'opencode.jsonc'),
    path.join(project.path, '.opencode', 'opencode.json'),
    path.join(project.path, 'opencode.jsonc'),
    path.join(project.path, 'opencode.json')
  ]
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate
  }
  return explicitTarget ? previousTarget : path.join(project.path, '.opencode', 'opencode.json')
}

async function assertSafeConfigTarget(projectPath: string, targetPath: string): Promise<void> {
  if (!(await isPathWithinCanonicalRoot(projectPath, targetPath))) {
    throw new Error('配置目标经过符号链接或 junction，或不在真实项目目录内')
  }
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

function findCommaInRange(text: string, start: number, limit: number): number {
  let cursor = start
  while (cursor < limit) {
    const char = text[cursor]
    if (char === '/') {
      if (text[cursor + 1] === '/') {
        const lineEnd = text.indexOf('\n', cursor + 2)
        cursor = lineEnd < 0 ? limit : lineEnd + 1
        continue
      }
      if (text[cursor + 1] === '*') {
        const blockEnd = text.indexOf('*/', cursor + 2)
        cursor = blockEnd < 0 ? limit : blockEnd + 2
        continue
      }
    }
    if (char === ',') return cursor
    cursor += 1
  }
  return -1
}

function removeArrayElementPreservingComments(text: string, key: string, index: number): string {
  const errors: ParseError[] = []
  const tree = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (!tree || errors.length) return text
  const arrayNode = findNodeAtLocation(tree, [key])
  if (!arrayNode || arrayNode.type !== 'array' || !arrayNode.children) return text
  const child = arrayNode.children[index]
  if (!child) return text
  const children = arrayNode.children
  const nodeEnd = child.offset + child.length
  if (children.length === 1) {
    const arrayEnd = arrayNode.offset + arrayNode.length
    const comma = findCommaInRange(text, nodeEnd, arrayEnd)
    if (comma >= 0) {
      // 单元素且带尾逗号：同时移除尾逗号，避免留下 `[,]` 形成无效 JSONC。
      return text.slice(0, child.offset) + text.slice(nodeEnd, comma) + text.slice(comma + 1)
    }
    return text.slice(0, child.offset) + text.slice(nodeEnd)
  }
  if (index < children.length - 1) {
    const next = children[index + 1]
    const comma = findCommaInRange(text, nodeEnd, next.offset)
    const end = comma >= 0 ? comma + 1 : nodeEnd
    return text.slice(0, child.offset) + text.slice(end)
  }
  const previous = children[index - 1]
  const comma = findCommaInRange(text, previous.offset + previous.length, child.offset)
  const start = comma >= 0 ? comma : child.offset
  return text.slice(0, start) + text.slice(nodeEnd)
}

function removeMatchingArrayElements(
  text: string,
  key: string,
  matcher: (value: unknown) => boolean
): string {
  const errors: ParseError[] = []
  const tree = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (!tree || errors.length) return text
  const arrayNode = findNodeAtLocation(tree, [key])
  if (!arrayNode || arrayNode.type !== 'array' || !arrayNode.children) return text
  const indices: number[] = []
  for (let index = 0; index < arrayNode.children.length; index += 1) {
    if (matcher(getNodeValue(arrayNode.children[index]))) indices.push(index)
  }
  let next = text
  for (const index of indices.reverse()) {
    next = removeArrayElementPreservingComments(next, key, index)
  }
  return next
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
  // 只清理 sidecar 明确记录为羽书托管的 instructions；用户手写的 .writ/PROJECT.md 必须保留。
  const managedInstructionSet = new Set(managedInstructions)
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
  // 只删除/追加由羽书管理的数组元素，保留用户数组内部注释、顺序与文本格式。
  text = removeMatchingArrayElements(
    text,
    'policies',
    (value) => isPolicyStatement(value) && managedPolicyKeys.has(policyKey(value))
  )
  text = removeMatchingArrayElements(
    text,
    'instructions',
    (value) => typeof value === 'string' && managedInstructionSet.has(value)
  )

  const existingTree = parseTree(text, [], {
    allowTrailingComma: true,
    disallowComments: false
  })
  const existingPoliciesNode = existingTree ? findNodeAtLocation(existingTree, ['policies']) : undefined
  if (policies.length && !existingPoliciesNode) {
    const edits = modify(text, ['policies'], keptPolicies, { formattingOptions: formatting })
    text = applyEdits(text, edits)
  }
  for (const policy of policies) {
    if (keptPolicies.some((existing) => policyKey(existing) === policyKey(policy))) continue
    const edits = modify(text, ['policies', -1], policy, { formattingOptions: formatting })
    text = applyEdits(text, edits)
  }
  const existingInstructionsNode = existingTree
    ? findNodeAtLocation(existingTree, ['instructions'])
    : undefined
  if (instructions.length && !existingInstructionsNode) {
    const edits = modify(text, ['instructions'], keptInstructions, { formattingOptions: formatting })
    text = applyEdits(text, edits)
  }
  for (const instruction of instructions) {
    if (keptInstructions.includes(instruction)) continue
    const edits = modify(text, ['instructions', -1], instruction, { formattingOptions: formatting })
    text = applyEdits(text, edits)
  }
  return { text, policies, instructions }
}

export function computeActivationPlan(project: Project, skills: SkillSummary[], targetPath: string): ActivationPlan {
  const active = new Set(project.activeSkillIds)
  const builtinIds = [...new Set(skills.filter((skill) => skill.scope === 'builtin').map((skill) => skill.id))]
  const inactiveIds = [
    ...new Set(skills.filter((skill) => !active.has(skill.id)).map((skill) => skill.id))
  ]
  return {
    mode: 'injection',
    activeSkillIds: [...new Set(project.activeSkillIds)],
    inactiveSkillIds: inactiveIds,
    builtinSkillIds: builtinIds,
    policies: [],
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
    deepModel: sidecar.deepModel,
    injectedSkillIds: sidecar.injectedSkillIds,
    unexpectedVisibleSkillIds: sidecar.unexpectedVisibleSkillIds,
    stillVisibleInactiveSkillIds:
      sidecar.stillVisibleInactiveSkillIds ?? sidecar.unexpectedVisibleSkillIds,
    missingActiveSkillIds: sidecar.missingActiveSkillIds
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
  const targetPath = await findConfigTarget(project, sidecar)
  await assertSafeConfigTarget(project.path, targetPath)
  const before = await readConfigText(targetPath)
  const scan = await scanSkills({ projectPath: project.path, includeBuiltins: true, queryOpencode: true })
  const plan = computeActivationPlan(project, scan.skills, targetPath)
  const intro = await readProjectIntro(project.path)
  const instructions = project.injectIntro && intro.intro ? [PROJECT_INSTRUCTION_PATH] : []
  const { text } = mergeConfigText(
    before,
    sidecar.managedPolicies ?? [],
    sidecar.managedInstructions ?? [],
    [],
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

  const targetPath = await findConfigTarget(project, sidecar)
  await assertSafeConfigTarget(project.path, targetPath)
  const before = await readConfigText(targetPath)

  const intro = await readProjectIntro(project.path)
  if (project.injectIntro && intro.intro) {
    await writeProjectMarkdown(project.path, intro.intro, project.projectType)
  }
  const instructions = project.injectIntro && intro.intro ? [PROJECT_INSTRUCTION_PATH] : []

  const { text } = mergeConfigText(
    before,
    sidecar.managedPolicies ?? [],
    sidecar.managedInstructions ?? [],
    [],
    instructions,
    Boolean(before)
  )

  if (before) {
    await backupFile(targetPath, 'config', project.id, path.basename(targetPath))
  }
  await atomicWriteText(targetPath, text)

  const nextSidecar: ConfigSyncSidecar = {
    target: targetPath,
    targetRelative: relativeConfigTarget(project.path, targetPath) ?? undefined,
    managedPolicies: [],
    managedInstructions: instructions,
    baseHash: hashText(text),
    lastSyncedAt: new Date().toISOString(),
    lastVerifiedAt: undefined,
    state: 'synced',
    message: '注入管理已同步；旧 deny 策略已清理，技能可见性由 OpenCode 注入插件控制。'
  }
  await writeProjectSidecar(project.path, nextSidecar)
  return statusFromSidecar(project, nextSidecar)
}

export async function clearProjectConfig(project: Project): Promise<ActivationStatus> {
  const sidecar = (await readProjectSidecar(project.path)) as ConfigSyncSidecar
  const resolvedTarget = resolveSidecarConfigTarget(project.path, sidecar)
  if (!resolvedTarget.error) {
    const targetPath = (await pathExists(resolvedTarget.targetPath))
      ? resolvedTarget.targetPath
      : await findConfigTarget(project, {}).catch(() => '')
    if (targetPath && (await pathExists(targetPath))) {
      await assertSafeConfigTarget(project.path, targetPath)
      const before = await readConfigText(targetPath)
      if (before) {
        await backupFile(targetPath, 'config', project.id, path.basename(targetPath))
        const { text } = mergeConfigText(
          before,
          sidecar.managedPolicies ?? [],
          sidecar.managedInstructions ?? [],
          [],
          [],
          true
        )
        await atomicWriteText(targetPath, text)
      }
    }
  }
  const nextSidecar: ConfigSyncSidecar = {
    ...sidecar,
    targetRelative: relativeConfigTarget(project.path, sidecar.target ?? '') ?? sidecar.targetRelative,
    managedPolicies: [],
    managedInstructions: [],
    injectedSkillIds: [],
    baseHash: undefined,
    state: 'disabled',
    message: '已移除羽书管理的配置项'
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

async function staticInjectionCheck(
  project: Project,
  scan: Awaited<ReturnType<typeof scanSkills>>,
  sidecar: ConfigSyncSidecar
): Promise<{ issues: string[]; expectedVisibleIds: string[] }> {
  const issues: string[] = []
  const injectionStatus = await getInjectionStatus()
  const config = await loadAppConfig().catch(() => null)
  if (!config || !config.injection.enabled) issues.push('全局注入管理已关闭')
  if (!injectionStatus.pluginInstalled) issues.push('OpenCode 注入插件尚未安装，请修复注入插件')
  else if (!injectionStatus.pluginCurrent) issues.push('OpenCode 注入插件版本不一致，请修复注入插件')
  if (!injectionStatus.stateValid) {
    issues.push('注入状态文件缺失或无效')
  } else {
    const state = await readInjectionStateFile()
    const entry = state?.projects.find((item) => item.id === project.id)
    if (!entry) {
      issues.push('注入状态文件尚未包含当前项目，请同步项目')
    } else {
      if (!entry.injectionEnabled) issues.push('注入状态文件中当前项目未启用注入')
      const expected = [...new Set(project.activeSkillIds.map((id) => id.trim()).filter(Boolean))].sort()
      const actual = [...entry.activeSkillIds].sort()
      if (JSON.stringify(expected) !== JSON.stringify(actual)) {
        issues.push('注入状态文件与当前激活技能不一致，请重新同步项目')
      }
    }
  }
  if ((sidecar.managedPolicies?.length ?? 0) > 0) {
    issues.push('项目配置仍残留羽书托管的旧策略，请重新同步清理')
  }

  const allowed = new Set(project.activeSkillIds)
  const expectedVisibleIds = [
    ...new Set(
      scan.skills
        .filter((skill) => !skill.shadowed && allowed.has(skill.id) && Boolean(skill.description?.trim()))
        .map((skill) => skill.id)
    )
  ]

  if (scan.opencodeError) {
    issues.push(`无法读取 OpenCode 技能注册表：${scan.opencodeError}`)
    return { issues, expectedVisibleIds }
  }

  const rawById = new Map(scan.registered.map((item) => [item.id, item]))
  const missingInRegistry = expectedVisibleIds.filter((id) => !rawById.has(id))
  if (missingInRegistry.length) {
    issues.push(`已激活技能未在 OpenCode 注册：${missingInRegistry.slice(0, 8).join(', ')}`)
  }
  const hiddenExpected = expectedVisibleIds.filter((id) => rawById.get(id)?.autoinvoke === false)
  if (hiddenExpected.length) {
    issues.push(`已注入技能在 OpenCode 中未启用自动展示：${hiddenExpected.slice(0, 8).join(', ')}`)
  }
  const unexpected: string[] = []
  for (const item of scan.registered) {
    if (!allowed.has(item.id)) unexpected.push(item.id)
  }
  if (unexpected.length) {
    issues.push(`未注入技能仍出现在 OpenCode 注册表中（注入插件可能未生效或版本过旧）：${unexpected.slice(0, 8).join(', ')}`)
  }
  return { issues, expectedVisibleIds }
}

export async function verifyProjectConfig(
  project: Project,
  options: VerifyProjectOptions = {}
): Promise<ActivationStatus> {
  const sidecar = (await readProjectSidecar(project.path)) as ConfigSyncSidecar
  const status = statusFromSidecar(project, sidecar)
  if (!status.enabled) return status

  try {
    const targetPath = await findConfigTarget(project, sidecar)
    await assertSafeConfigTarget(project.path, targetPath)
    const scan = await scanSkills({ projectPath: project.path, includeBuiltins: true, queryOpencode: true })
    const injectedSkillIds = [...new Set(project.activeSkillIds)]
    const staticResult = await staticInjectionCheck(project, scan, sidecar)
    const staticIssues = staticResult.issues
    const expectedVisibleIds = staticResult.expectedVisibleIds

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
      const expectedSet = new Set(expectedVisibleIds)
      stillVisible = [...new Set(visibleIds.filter((id) => !expectedSet.has(id)))]
      missingActive = expectedVisibleIds.filter((id) => !visibleIds!.includes(id))
    }

    const deepOk = deepVerified
      ? stillVisible.length === 0 && missingActive.length === 0 && staticIssues.length === 0
      : staticIssues.length === 0
    const state: SyncState = deepOk ? 'synced' : 'conflict'
    let message: string
    if (deepVerified) {
      if (deepOk) {
        message = `深度验证通过（${deepModel}）：模型可见 ${visibleIds?.length ?? 0} 个技能，仅注入技能可见`
      } else {
        const reasons: string[] = []
        if (stillVisible.length) reasons.push(`存在未注入但仍可见的技能：${stillVisible.join(', ')}`)
        if (missingActive.length) {
          reasons.push(`有 ${missingActive.length} 个已注入技能没有被模型列出：${missingActive.join(', ')}`)
        }
        if (staticIssues.length) reasons.push(`静态注入问题：${staticIssues.slice(0, 3).join('；')}`)
        message = `深度验证未通过：${reasons.join('；') || '存在未通过的验证项'}`
      }
    } else if (staticIssues.length) {
      message = `注入检查未通过：${staticIssues.slice(0, 3).join('；')}`
    } else {
      message = `注入检查通过：当前项目注入 ${injectedSkillIds.length} 个技能。点击“深度验证”让免费模型确认真实可见列表。`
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
      deepModel,
      injectedSkillIds,
      unexpectedVisibleSkillIds: stillVisible,
      stillVisibleInactiveSkillIds: stillVisible,
      missingActiveSkillIds: missingActive
    }
    await writeProjectSidecar(project.path, nextSidecar)
    return {
      ...statusFromSidecar(project, nextSidecar),
      missingActiveSkillIds: missingActive,
      stillVisibleInactiveSkillIds: stillVisible,
      unexpectedVisibleSkillIds: stillVisible,
      injectedSkillIds,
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
      message: error instanceof Error ? error.message : String(error),
      staticIssues: [],
      deepVerified: false,
      deepModel: undefined,
      modelVisibleSkillIds: undefined,
      unexpectedVisibleSkillIds: [],
      stillVisibleInactiveSkillIds: [],
      missingActiveSkillIds: [],
      injectedSkillIds: [...new Set(project.activeSkillIds)]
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

import path from 'node:path'
import type { SkillWarning } from '../shared/types.js'
import { toPosix } from './paths.js'

export interface SkillLintInput {
  id: string
  name: string
  description: string
  body: string
  files: string[]
  autoinvoke?: boolean
}

const PLACEHOLDER = /\b(?:TODO|TBD|FIXME|XXX)\b|待补充|待填写|待完善/
const ABSOLUTE_PATH =
  /(?:^|[\s`"'(（])(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/]|\/(?:home|Users|root|mnt|opt|var)\/)/m
const SECRET_PATTERNS: Array<{ pattern: RegExp; label: string; severity: 'warning' | 'error' }> = [
  {
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
    label: '私钥',
    severity: 'error'
  },
  { pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/, label: 'API key（sk-）', severity: 'warning' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, label: 'GitHub token', severity: 'warning' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/, label: 'AWS access key', severity: 'warning' },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/, label: 'Google API key', severity: 'warning' }
]
const CODE_EXT =
  /\.(?:py|js|mjs|cjs|ts|tsx|jsx|sh|bash|ps1|bat|cmd|rb|go|rs|java|kt|lua|php|pl|r|sql)$/i
const SCRIPT_DIR = /^(?:scripts|tools|bin)\//i
const REFERENCE_PATTERN =
  /(?:^|[\s`"'(（])((?:\.\/)?(?:references|examples|assets)\/[^\s`"'()（）]+)/gm
const MARKDOWN_LINK = /\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g
const REFERENCE_DIR = /^(?:references|examples|assets)\//i

function normalizeReference(value: string): string {
  return toPosix(value.trim())
    .replace(/^\.\//, '')
    .replace(/[.,;:。，；、]+$/, '')
    .replace(/#.*$/, '')
}

function isFileReference(value: string): boolean {
  if (!value || /[<>*]/.test(value)) return false
  if (/^(?:https?|mailto|data|javascript):/i.test(value)) return false
  if (value.startsWith('#') || value.startsWith('@')) return false
  if (value.endsWith('/')) return false
  return value.includes('/') || /\.[a-z0-9]{1,8}$/i.test(value)
}

function collectReferences(body: string): string[] {
  const references = new Set<string>()
  for (const match of body.matchAll(REFERENCE_PATTERN)) {
    references.add(match[1])
  }
  for (const match of body.matchAll(MARKDOWN_LINK)) {
    if (isFileReference(match[1])) references.add(match[1])
  }
  return [...references]
    .map(normalizeReference)
    .filter((reference) => isFileReference(reference) && REFERENCE_DIR.test(reference))
}

function mentionsFile(body: string, file: string): boolean {
  const normalized = normalizeReference(file)
  if (body.includes(normalized)) return true
  return body.includes(path.posix.basename(normalized))
}

function scanSensitive(filePath: string, content: string): SkillWarning[] {
  const warnings: SkillWarning[] = []
  if (ABSOLUTE_PATH.test(content)) {
    warnings.push({
      code: 'ABSOLUTE_PATH',
      severity: 'info',
      path: filePath,
      message: `${filePath} 含本机绝对路径，技能换机器后可能失效`
    })
  }
  for (const item of SECRET_PATTERNS) {
    if (item.pattern.test(content)) {
      warnings.push({
        code: item.severity === 'error' ? 'PRIVATE_KEY' : 'SECRET_LIKE',
        severity: item.severity,
        path: filePath,
        message: `${filePath} 疑似包含${item.label}，请改用环境变量或占位符`
      })
    }
  }
  return warnings
}

/**
 * Static checks for a skill document and its file tree. These checks never
 * execute scripts; they only catch common authoring mistakes before the skill
 * is exposed to a model.
 */
export function lintSkillContent(input: SkillLintInput): SkillWarning[] {
  const warnings: SkillWarning[] = []
  const description = input.description.trim()
  const body = input.body.trim()
  const files = new Set(input.files.map(normalizeReference))

  if (!description) {
    warnings.push({
      code: 'MISSING_DESCRIPTION',
      severity: 'warning',
      message: '缺少 description，模型不会自动看到这个技能'
    })
  } else if (description.length < 24) {
    warnings.push({
      code: 'SHORT_DESCRIPTION',
      severity: 'info',
      message: 'description 偏短；写清楚“做什么 + 什么时候用”更容易被模型发现'
    })
  }

  if (input.autoinvoke === false) {
    warnings.push({
      code: 'AUTOINVOKE_OFF',
      severity: 'warning',
      message: '已关闭自动展示，模型不会主动发现它'
    })
  }

  if (!body) {
    warnings.push({
      code: 'EMPTY_BODY',
      severity: 'error',
      message: 'SKILL.md 正文为空，模型加载后没有可执行的指示'
    })
  } else {
    if (PLACEHOLDER.test(body)) {
      warnings.push({
        code: 'PLACEHOLDER',
        severity: 'warning',
        message: '正文仍包含 TODO/待补充等占位内容'
      })
    }
    if (body.length > 12000) {
      warnings.push({
        code: 'SKILL_TOO_LONG',
        severity: 'info',
        message: `正文 ${body.length} 字符，建议把细节移到 references/ 以控制上下文占用`
      })
    }
  }

  warnings.push(...scanSensitive('SKILL.md', body))

  for (const reference of collectReferences(body)) {
    if (!files.has(reference)) {
      warnings.push({
        code: 'BROKEN_REFERENCE',
        severity: 'warning',
        path: reference,
        message: `正文引用了不存在的文件：${reference}`
      })
    }
  }

  for (const file of input.files) {
    const normalized = normalizeReference(file)
    const parts = normalized.split('/')
    if (
      parts.length === 2 &&
      SCRIPT_DIR.test(normalized) &&
      CODE_EXT.test(normalized) &&
      !mentionsFile(body, normalized)
    ) {
      warnings.push({
        code: 'SCRIPT_UNREFERENCED',
        severity: 'warning',
        path: normalized,
        message: `脚本 ${normalized} 没有在 SKILL.md 里说明如何调用`
      })
    }
  }

  return warnings
}

export function lintSkillDraftFile(filePath: string, content: string): SkillWarning[] {
  const warnings: SkillWarning[] = []
  const normalized = normalizeReference(filePath)
  if (content.includes('\u0000')) {
    warnings.push({
      code: 'BINARY_CONTENT',
      severity: 'error',
      path: normalized,
      message: `${normalized} 含二进制内容，文本工具只能写入 UTF-8 文本`
    })
  }
  if (!content.trim() && CODE_EXT.test(normalized)) {
    warnings.push({
      code: 'EMPTY_SCRIPT',
      severity: 'warning',
      path: normalized,
      message: `脚本 ${normalized} 是空文件`
    })
  }
  warnings.push(...scanSensitive(normalized, content))
  return warnings
}

export function hasBlockingIssues(issues: SkillWarning[]): boolean {
  return issues.some((issue) => issue.severity === 'error')
}

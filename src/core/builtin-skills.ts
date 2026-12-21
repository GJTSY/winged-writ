export const KNOWN_BUILTIN_SKILL_IDS = ['opencode', 'report', 'browser'] as const

export const BUILTIN_SKILL_TITLES: Record<string, string> = {
  browser: '应用内浏览器',
  opencode: 'OpenCode 使用指南',
  report: '问题报告'
}

export function builtinSkillTitle(id: string, fallback: string): string {
  return BUILTIN_SKILL_TITLES[id.trim().toLowerCase()] ?? fallback
}

export const DEFAULT_DEFAULT_SKILL_IDS: string[] = [...KNOWN_BUILTIN_SKILL_IDS]

export function isKnownBuiltinSkillId(id: string): boolean {
  return (KNOWN_BUILTIN_SKILL_IDS as readonly string[]).includes(id)
}

/** built-in skills used by legacy includeBuiltins migration. */
export const LEGACY_BUILTIN_SKILL_IDS: string[] = [...KNOWN_BUILTIN_SKILL_IDS]

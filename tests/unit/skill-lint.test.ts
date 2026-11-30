import { describe, expect, it } from 'vitest'
import { hasBlockingIssues, lintSkillContent, lintSkillDraftFile } from '../../src/core/skill-lint'

const goodDescription = '当需要检查 JSON 数据并生成问题时使用；输入文件，输出问题列表。'

describe('skill lint', () => {
  it('accepts a skill whose scripts and references are described', () => {
    const warnings = lintSkillContent({
      id: 'json-check',
      name: 'JSON Check',
      description: goodDescription,
      body: [
        '# JSON Check',
        '',
        '## 何时使用',
        '',
        '- 需要检查 JSON 时',
        '',
        '## 工具',
        '',
        '运行 `python scripts/check.py --input examples/input.json`。',
        '字段说明见 `references/schema.md`。'
      ].join('\n'),
      files: ['SKILL.md', 'scripts/check.py', 'references/schema.md', 'examples/input.json']
    })
    expect(warnings).toEqual([])
  })

  it('reports empty body and placeholders', () => {
    const empty = lintSkillContent({
      id: 'empty',
      name: 'Empty',
      description: goodDescription,
      body: '   ',
      files: ['SKILL.md']
    })
    expect(empty.some((issue) => issue.code === 'EMPTY_BODY' && issue.severity === 'error')).toBe(true)
    expect(hasBlockingIssues(empty)).toBe(true)

    const placeholder = lintSkillContent({
      id: 'todo',
      name: 'Todo',
      description: goodDescription,
      body: '# Todo\n\nTODO: write this',
      files: ['SKILL.md']
    })
    expect(placeholder.some((issue) => issue.code === 'PLACEHOLDER')).toBe(true)
  })

  it('detects missing references and unreferenced scripts', () => {
    const warnings = lintSkillContent({
      id: 'broken',
      name: 'Broken',
      description: goodDescription,
      body: '# Broken\n\nRead `references/missing.md`.',
      files: ['SKILL.md', 'scripts/orphan.py']
    })
    expect(warnings.some((issue) => issue.code === 'BROKEN_REFERENCE')).toBe(true)
    expect(warnings.some((issue) => issue.code === 'SCRIPT_UNREFERENCED')).toBe(true)
  })

  it('warns about absolute paths and secrets', () => {
    const warnings = lintSkillContent({
      id: 'unsafe',
      name: 'Unsafe',
      description: goodDescription,
      body: '# Unsafe\n\nOpen `C:\\Users\\me\\secret.txt`.\n\nkey: sk-abcdefghijklmnopqrstuvwxyz123456',
      files: ['SKILL.md']
    })
    expect(warnings.some((issue) => issue.code === 'ABSOLUTE_PATH')).toBe(true)
    expect(warnings.some((issue) => issue.code === 'SECRET_LIKE')).toBe(true)
  })

  it('blocks private keys and binary draft files', () => {
    const key = lintSkillContent({
      id: 'key',
      name: 'Key',
      description: goodDescription,
      body: '# Key\n\n-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
      files: ['SKILL.md']
    })
    expect(key.some((issue) => issue.severity === 'error' && issue.code === 'PRIVATE_KEY')).toBe(true)
    expect(hasBlockingIssues(key)).toBe(true)

    const binary = lintSkillDraftFile('scripts/check.py', 'abc\u0000def')
    expect(binary.some((issue) => issue.code === 'BINARY_CONTENT' && issue.severity === 'error')).toBe(true)

    const empty = lintSkillDraftFile('scripts/check.py', '  ')
    expect(empty.some((issue) => issue.code === 'EMPTY_SCRIPT')).toBe(true)
  })
})

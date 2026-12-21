import { describe, expect, it } from 'vitest'
import {
  getSkillMeta,
  parseSkillDocument,
  replaceSkillBody,
  splitFrontmatter,
  updateSkillFrontmatter
} from '../../src/core/frontmatter'

describe('frontmatter', () => {
  it('splits BOM and CRLF documents without losing the body', () => {
    const raw = '\ufeff---\r\nname: Test Skill\r\ndescription: 中文描述\r\n---\r\n\r\n# Body\r\n'
    const split = splitFrontmatter(raw)
    expect(split.bom).toBe(true)
    expect(split.newline).toBe('crlf')
    expect(split.hasFrontmatter).toBe(true)
    expect(split.frontmatterText).toContain('name: Test Skill')
    expect(split.body).toContain('# Body')
  })

  it('handles documents without frontmatter', () => {
    const parsed = parseSkillDocument('# Just markdown\n')
    expect(parsed.hasFrontmatter).toBe(false)
    expect(parsed.body).toBe('# Just markdown\n')
  })

  it('reads opencode autoinvoke metadata and disable-model-invocation', () => {
    const a = parseSkillDocument('---\nname: A\ndescription: desc\nmetadata:\n  opencode/autoinvoke: false\n---\nBody')
    expect(getSkillMeta(a, 'a').autoinvoke).toBe(false)
    const b = parseSkillDocument('---\nname: B\ndescription: desc\ndisable-model-invocation: true\n---\nBody')
    expect(getSkillMeta(b, 'b').autoinvoke).toBe(false)
    const c = parseSkillDocument('---\nname: C\ndescription: desc\n---\nBody')
    expect(getSkillMeta(c, 'c').autoinvoke).toBe(true)
  })

  it('updates frontmatter while keeping unknown keys and the body', () => {
    const raw = '---\nname: Old\ndescription: old desc\ncustom: keep\n---\n\n# Body\n'
    const next = updateSkillFrontmatter(raw, {
      name: 'New',
      description: 'new desc',
      autoinvoke: false
    })
    expect(next).toContain('name: New')
    expect(next).toContain('custom: keep')
    expect(next).toContain('opencode/autoinvoke: false')
    expect(next).toContain('# Body')
    expect(next).toMatch(/\r?\n---\r?\n/)
  })

  it('replaces the body without reformatting frontmatter', () => {
    const raw = '---\nname: Keep\ndescription: desc\n---\n\nOld body\n'
    const next = replaceSkillBody(raw, 'New body\n')
    expect(next).toContain('name: Keep')
    expect(next).toContain('New body')
    expect(next).not.toContain('Old body')
  })

  it('recognizes empty frontmatter without turning it into body text', () => {
    const raw = '---\n---\nBody\n'
    const split = splitFrontmatter(raw)
    expect(split.hasFrontmatter).toBe(true)
    expect(split.frontmatterText).toBe('')
    expect(split.body).toBe('Body\n')
    const parsed = parseSkillDocument(raw)
    expect(parsed.frontmatter).toEqual({})
    const replaced = replaceSkillBody(raw, 'New body\n')
    expect(replaced).toContain('New body')
    expect(replaced.match(/^---$/gm)?.length).toBe(2)
    const updated = updateSkillFrontmatter(raw, { name: 'Empty', description: 'desc' })
    expect(updated).toContain('name: Empty')
    expect(updated).toContain('Body')
  })
})

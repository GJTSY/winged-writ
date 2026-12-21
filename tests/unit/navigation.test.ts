import { describe, expect, it } from 'vitest'
import {
  pushHistory,
  resolveProjectRelativeLink,
  stepHistory,
  viewKey
} from '../../src/shared/navigation'

describe('view history', () => {
  const skills = { name: 'skills' as const }
  const projects = { name: 'projects' as const }
  const settings = { name: 'settings' as const }

  it('pushes distinct views and ignores the current view', () => {
    const first = pushHistory([skills], 0, projects)
    expect(first.history).toEqual([skills, projects])
    expect(first.historyIndex).toBe(1)

    const duplicate = pushHistory(first.history, first.historyIndex, projects)
    expect(duplicate.history).toBe(first.history)
    expect(duplicate.historyIndex).toBe(1)
  })

  it('drops forward entries when navigating after going back', () => {
    const projectA = { name: 'project' as const, id: 'a' }
    const second = pushHistory([skills, projects, settings, projectA], 1, settings)
    expect(second.history).toEqual([skills, projects, settings])
    expect(second.historyIndex).toBe(2)
  })

  it('steps within bounds only', () => {
    expect(stepHistory([skills, projects], 1, -1)).toEqual({ view: skills, historyIndex: 0 })
    expect(stepHistory([skills, projects], 0, -1)).toBeNull()
    expect(stepHistory([skills, projects], 1, 1)).toBeNull()
  })

  it('trims old history while keeping the newest entry current', () => {
    const state = pushHistory([skills, projects], 1, settings, 2)
    expect(state.history).toEqual([projects, settings])
    expect(state.historyIndex).toBe(1)
  })

  it('distinguishes project and skill identities', () => {
    expect(viewKey({ name: 'project', id: 'a' })).not.toBe(viewKey({ name: 'project', id: 'b' }))
    expect(viewKey({ name: 'skill', key: 'a' })).not.toBe(viewKey({ name: 'skill', key: 'b' }))
    expect(viewKey({ name: 'skill', key: 'a', tab: 'usage' })).toBe(viewKey({ name: 'skill', key: 'a' }))
    expect(viewKey({ name: 'usage' })).toBe('usage')
    expect(viewKey({ name: 'resources' })).toBe('resources')
  })
})

describe('project relative links', () => {
  it('resolves relative files inside Windows and POSIX project roots', () => {
    expect(resolveProjectRelativeLink('D:\\proj', 'README.md')).toBe('D:\\proj\\README.md')
    expect(resolveProjectRelativeLink('D:\\proj\\', 'docs/../README.md#intro')).toBe(
      'D:\\proj\\README.md'
    )
    expect(resolveProjectRelativeLink('D:\\proj', 'docs/U%53ER.md?raw=1')).toBe(
      'D:\\proj\\docs\\USER.md'
    )
    expect(resolveProjectRelativeLink('/home/user/proj', 'docs/a.md')).toBe(
      '/home/user/proj/docs/a.md'
    )
  })

  it('rejects escapes, absolute paths and URL schemes', () => {
    expect(resolveProjectRelativeLink('D:\\proj', '../outside.md')).toBeNull()
    expect(resolveProjectRelativeLink('D:\\proj', 'docs/../../outside.md')).toBeNull()
    expect(resolveProjectRelativeLink('D:\\proj', '/abs.md')).toBeNull()
    expect(resolveProjectRelativeLink('D:\\proj', 'C:\\abs.md')).toBeNull()
    expect(resolveProjectRelativeLink('D:\\proj', 'https://example.com')).toBeNull()
    expect(resolveProjectRelativeLink('D:\\proj', '//example.com/a')).toBeNull()
    expect(resolveProjectRelativeLink('D:\\proj', 'mailto:a@example.com')).toBeNull()
    expect(resolveProjectRelativeLink('D:\\proj', '#section')).toBeNull()
    expect(resolveProjectRelativeLink('D:\\proj', '.')).toBeNull()
  })
})

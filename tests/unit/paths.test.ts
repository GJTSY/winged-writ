import { describe, expect, it } from 'vitest'
import path from 'node:path'
import { assertWithin, isSubPath, resolveUserPath, safeRelativePath, toPosix } from '../../src/core/paths'

describe('path safety', () => {
  const root = path.resolve('D:/tmp/skilldeck-root')

  it('accepts descendants and rejects escapes', () => {
    expect(isSubPath(root, path.join(root, 'a', 'b'))).toBe(true)
    expect(isSubPath(root, path.join(root, '..', 'other'))).toBe(false)
    expect(isSubPath(root, root)).toBe(true)
  })

  it('assertWithin throws for an escape', () => {
    expect(() => assertWithin(root, path.join(root, 'ok'))).not.toThrow()
    expect(() => assertWithin(root, path.join(root, '..', 'bad'))).toThrow()
  })

  it('rejects absolute and parent-relative paths', () => {
    expect(() => safeRelativePath('../secret.txt')).toThrow()
    expect(() => safeRelativePath('a/../../secret.txt')).toThrow()
    expect(safeRelativePath('scripts/run.py')).toBe('scripts/run.py')
  })

  it('normalizes windows separators', () => {
    expect(toPosix('C:\\Users\\me\\a')).toBe('C:/Users/me/a')
  })

  it('expands home paths', () => {
    const value = resolveUserPath('~/projects/foo')
    expect(value.endsWith(path.join('projects', 'foo'))).toBe(true)
  })
})

export type View =
  | { name: 'skills' }
  | { name: 'skill'; key: string; tab?: 'usage' | 'review' }
  | { name: 'pavilions' }
  | { name: 'defaults' }
  | { name: 'projects' }
  | { name: 'project'; id: string }
  | { name: 'usage' }
  | { name: 'data' }
  | { name: 'resources' }
  | { name: 'settings' }

export interface HistoryState {
  history: View[]
  historyIndex: number
}

export function viewKey(view: View): string {
  if (view.name === 'skill') return `skill:${view.key}`
  if (view.name === 'project') return `project:${view.id}`
  return view.name
}

export function pushHistory(
  history: View[],
  historyIndex: number,
  view: View,
  max = 60
): HistoryState {
  const current = history[historyIndex]
  if (current && viewKey(current) === viewKey(view)) {
    return { history, historyIndex }
  }
  const next = [...history.slice(0, historyIndex + 1), view]
  const trimmed = next.length > max ? next.slice(next.length - max) : next
  return { history: trimmed, historyIndex: trimmed.length - 1 }
}

export function stepHistory(
  history: View[],
  historyIndex: number,
  delta: -1 | 1
): { view: View; historyIndex: number } | null {
  const next = historyIndex + delta
  if (next < 0 || next >= history.length) return null
  return { view: history[next], historyIndex: next }
}

/**
 * Resolves a relative link (for example `README.md` or `docs/guide.md`)
 * against a project root without allowing escapes, absolute paths or URLs.
 * Query strings and hash fragments are stripped from the file path.
 */
export function resolveProjectRelativeLink(basePath: string, href: string): string | null {
  const raw = href.trim()
  if (!raw || raw.startsWith('#')) return null
  if (/^https?:\/\//i.test(raw) || raw.startsWith('//')) return null
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return null
  const pathPart = raw.replace(/[?#].*$/, '')
  if (!pathPart) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(pathPart)
  } catch {
    return null
  }
  if (!decoded || decoded.includes('\0')) return null
  if (/^[\\/]/.test(decoded) || /^[a-zA-Z]:/.test(decoded)) return null
  const base = basePath.replace(/[\\/]+$/, '')
  if (!base) return null
  const windows = /^[a-zA-Z]:([\\/]|$)/.test(base) || base.includes('\\')
  const separator = windows ? '\\' : '/'
  const baseParts = base.split(/[\\/]+/).filter((part, index) => part !== '' || index === 0)
  const relativeParts: string[] = []
  for (const part of decoded.split(/[\\/]+/)) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!relativeParts.length) return null
      relativeParts.pop()
      continue
    }
    if (part.includes(':')) return null
    relativeParts.push(part)
  }
  if (!relativeParts.length) return null
  return [...baseParts, ...relativeParts].join(separator)
}

export type View =
  | { name: 'skills' }
  | { name: 'skill'; key: string; tab?: 'usage' }
  | { name: 'projects' }
  | { name: 'project'; id: string }
  | { name: 'usage' }
  | { name: 'data' }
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

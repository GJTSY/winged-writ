export type CardDirection = 'left' | 'right' | 'up' | 'down'

export function nextCardIndex(
  index: number,
  length: number,
  columns: number,
  direction: CardDirection
): number | null {
  if (index < 0 || index >= length) return null
  const delta =
    direction === 'left' ? -1 : direction === 'right' ? 1 : direction === 'up' ? -columns : columns
  const next = index + delta
  return next < 0 || next >= length ? null : next
}

export function cardColumns(): number {
  const grid = document.querySelector('.skill-grid')
  if (!grid) return 1
  const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length
  return Math.max(1, columns)
}

export function focusCardAt(index: number): void {
  const cards = document.querySelectorAll<HTMLElement>('.skill-card')
  cards[index]?.focus()
}

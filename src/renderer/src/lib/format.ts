export function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ')
}

export function formatBytes(value: number): string {
  if (!value) return '0 B'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

export function formatDate(value?: string | number): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).format(date)
}

export function relativeTime(value?: string | number): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const diff = Date.now() - date.getTime()
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  return formatDate(value)
}

export function shortPath(value: string): string {
  const home = value.match(/^[A-Za-z]:\\Users\\[^\\]+/)?.[0]
  if (home) return value.replace(home, '~')
  return value
}

export function truncate(value: string, length: number): string {
  if (value.length <= length) return value
  return `${value.slice(0, length)}…`
}

export function scopeLabel(scope: string): string {
  return (
    {
      builtin: '内置',
      global: '全局',
      project: '项目',
      compat: '兼容',
      custom: '自定义',
      mcp: 'MCP',
      plugin: '插件'
    }[scope] ?? scope
  )
}

export function scopeTone(scope: string): 'violet' | 'cyan' | 'green' | 'amber' | 'slate' {
  return (
    {
      builtin: 'violet',
      global: 'cyan',
      project: 'green',
      compat: 'amber',
      custom: 'slate',
      mcp: 'cyan',
      plugin: 'violet'
    }[scope] as 'violet' | 'cyan' | 'green' | 'amber' | 'slate'
  ) ?? 'slate'
}

export function projectTypeLabel(type: string): string {
  return (
    {
      real: '实际项目',
      coursework: '课程作业',
      experiment: '实验项目',
      other: '其他'
    }[type] ?? type
  )
}

export function introStatusLabel(status: string): string {
  return (
    {
      planning: '规划中',
      active: '进行中',
      paused: '暂停',
      done: '已完成',
      archived: '已归档'
    }[status] ?? status
  )
}

export function featureStatusLabel(status: string): string {
  return (
    {
      planned: '计划中',
      'in-progress': '进行中',
      done: '已完成'
    }[status] ?? status
  )
}

export function syncStateLabel(state: string): string {
  return (
    {
      synced: '已同步',
      pending: '待同步',
      conflict: '有冲突',
      disabled: '已停用',
      unknown: '未知',
      error: '验证失败'
    }[state] ?? state
  )
}

export function syncStateTone(state: string): 'green' | 'amber' | 'red' | 'slate' | 'cyan' {
  if (state === 'synced') return 'green'
  if (state === 'pending') return 'amber'
  if (state === 'conflict' || state === 'error') return 'red'
  if (state === 'disabled') return 'slate'
  return 'cyan'
}

export function uid(prefix = 'id'): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`
}

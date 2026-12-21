export const RESOURCE_SAMPLE_INTERVAL_MS = 2000
export const RESOURCE_BASELINE_DELAY_MS = 600
export const RESOURCE_COLLECTOR_TIMEOUT_MS = 8000
export const OPENCODE_SHARED_GROUP_ID = 'opencode-service'

export type ResourceSamplingStatus = 'idle' | 'starting' | 'running' | 'paused' | 'error'

export type ResourcePauseReason =
  | 'page-inactive'
  | 'window-hidden'
  | 'manual'
  | 'shutdown'

export type ResourceAccess = 'full' | 'limited' | 'denied'

export type ResourceProcessCategory = 'app' | 'project' | 'shared' | 'unattributed'

export type ResourceAttribution =
  | 'app-electron'
  | 'app-collector'
  | 'shared-opencode'
  | 'project-path'
  | 'none'
  | 'ambiguous'

export type AppProcessKind = 'main' | 'renderer' | 'gpu' | 'utility' | 'other' | 'collector'

export type ResourceWarningCode =
  | 'collector-starting'
  | 'collector-unavailable'
  | 'collector-timeout'
  | 'collector-restarted'
  | 'partial-metrics'
  | 'limited-access'
  | 'ambiguous-matches'

export interface ResourceWarning {
  code: ResourceWarningCode
  message: string
}

export interface ResourceTotals {
  processCount: number
  cpuPercent: number | null
  workingSetBytes: number | null
  privateBytes: number | null
  limitedCount: number
}

export interface ResourceVolumeInfo {
  id: string
  totalBytes: number
  freeBytes: number
}

export interface ResourceSystemInfo {
  cpuPercent: number | null
  memoryTotalBytes: number | null
  memoryUsedBytes: number | null
  volumes: ResourceVolumeInfo[]
  /** 系统内存字段（Win32_OperatingSystem）的真实读取时间；每约 10 秒刷新一次。 */
  memorySampledAt?: string
  /** 固定磁盘卷字段（Win32_LogicalDisk）的真实读取时间；每约 10 秒刷新一次。 */
  volumesSampledAt?: string
}

export interface AppProcessMetric {
  key: string
  pid: number
  kind: AppProcessKind
  label: string
  cpuPercent: number | null
  workingSetBytes: number | null
  privateBytes: number | null
}

export interface ResourceWatcherStatus {
  active: boolean
  suspended: boolean
  targetCount: number
  lastError?: string
}

export interface ResourceApiStatus {
  enabled: boolean
  running: boolean
  port?: number
}

export interface ResourceUsageScanStatus {
  running: boolean
  mode?: string
  progressPercent?: number
  startedAt?: string
  lastFinishedAt?: string
  lastError?: string
}

export interface ResourceSamplerStatus {
  active: boolean
  /** 采样是否因暂停（手动/窗口不可见/离开资源页）而停止；暂停时背景信息为实时重算，但快照数据为旧样本。 */
  paused?: boolean
  intervalMs: number
  collectorRunning: boolean
  restartCount: number
  lastSampleDurationMs?: number
  lastCollectorError?: string
}

export interface ResourceBackgroundInfo {
  watcher: ResourceWatcherStatus
  api: ResourceApiStatus
  usageScan: ResourceUsageScanStatus
  sampler: ResourceSamplerStatus
}

export interface ResourceAppInfo {
  processes: AppProcessMetric[]
  totals: ResourceTotals
  background: ResourceBackgroundInfo
}

export interface ResourceProcessInfo {
  key: string
  pid: number
  parentPid: number | null
  name: string
  category: ResourceProcessCategory
  attribution: ResourceAttribution
  projectId?: string
  sharedGroupId?: string
  appKind?: AppProcessKind
  access: ResourceAccess
  cpuPercent: number | null
  workingSetBytes: number | null
  privateBytes: number | null
}

export interface ResourceProjectInfo {
  projectId: string
  name: string
  exists: boolean
  totals: ResourceTotals
}

export interface SharedResourceGroup {
  id: string
  label: string
  description: string
  totals: ResourceTotals
  processKeys: string[]
}

export type ProjectDiskUsageState = 'idle' | 'measuring' | 'done' | 'error' | 'cancelled'

export interface ProjectDiskUsage {
  state: ProjectDiskUsageState
  bytes?: number
  files?: number
  directories?: number
  skipped?: number
  progressBytes?: number
  progressFiles?: number
  measuredAt?: string
  durationMs?: number
  error?: string
}

export interface ResourceSnapshot {
  sequence: number
  collectedAt: string
  intervalMs: number
  durationMs: number
  degraded: boolean
  /** 暂停后保留的旧快照；system/processes/projects 等采样数据不是实时值，仅背景状态会实时刷新。 */
  stale?: boolean
  warnings: ResourceWarning[]
  system: ResourceSystemInfo
  app: ResourceAppInfo
  projects: ResourceProjectInfo[]
  shared: SharedResourceGroup[]
  unattributed: ResourceTotals
  processes: ResourceProcessInfo[]
}

export interface ResourceWatchState {
  status: ResourceSamplingStatus
  reason?: ResourcePauseReason
  intervalMs: number
  snapshot: ResourceSnapshot | null
  disk: Record<string, ProjectDiskUsage>
  error?: string
}

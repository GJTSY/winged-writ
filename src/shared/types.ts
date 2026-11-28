export type SkillScope = 'builtin' | 'global' | 'project' | 'compat' | 'custom'
export type SkillFileKind = 'prompt' | 'code' | 'reference' | 'asset' | 'other'
export type ProjectType = 'real' | 'coursework' | 'experiment' | 'other'
export type IntroStatus = 'planning' | 'active' | 'paused' | 'done' | 'archived'
export type FeatureStatus = 'planned' | 'in-progress' | 'done'

export interface SkillWarning {
  code: string
  message: string
}

export interface SkillSourceInfo {
  id: string
  label: string
  path: string
  scope: SkillScope
  writable: boolean
  kind: 'directory' | 'file' | 'builtin' | 'http'
  priority: number
  note?: string
}

export interface SkillFileInfo {
  path: string
  name: string
  ext: string
  size: number
  mtime: number
  kind: SkillFileKind
  isText: boolean
}

export interface SkillSummary {
  key: string
  id: string
  name: string
  description: string
  scope: SkillScope
  sourceId: string
  sourceLabel: string
  sourcePath: string
  skillFilePath: string
  editable: boolean
  flat: boolean
  autoinvoke: boolean
  registered: boolean
  shadowed: boolean
  fileCount: number
  size: number
  mtime: number
  warnings: SkillWarning[]
  activeInProjectIds?: string[]
}

export interface SkillDetail extends SkillSummary {
  frontmatter: Record<string, unknown>
  body: string
  raw: string
  files: SkillFileInfo[]
}

export interface SkillFileContent {
  path: string
  content: string
  encoding: 'utf8'
  newline: 'lf' | 'crlf'
  bom: boolean
  readOnly: boolean
  size: number
}

export type UsageSource = 'model' | 'user' | 'message'
export type UsageFileTool = 'read' | 'edit' | 'write' | 'grep' | 'glob' | 'shell'
export type UsageUnavailableReason = 'disabled' | 'not-found' | 'unsupported' | 'error'

export interface UsageQuery {
  days?: number
  projectId?: string
  skillId?: string
  dbPath?: string
  force?: boolean
}

export interface UsageFileStats {
  path: string
  kind: 'file' | 'directory'
  count: number
  tools: Partial<Record<UsageFileTool, number>>
  lastUsedAt?: number
  approximate?: boolean
}

export interface UsageProjectStats {
  projectId?: string
  name: string
  calls: number
}

export interface SkillUsageStats {
  skillId: string
  skillKey?: string
  name: string
  scope?: SkillScope
  matched: boolean
  calls: number
  modelCalls: number
  userMentions: number
  otherCalls: number
  fileTouches: number
  lastUsedAt?: number
  files: UsageFileStats[]
  projects: UsageProjectStats[]
}

export interface UsageTotals {
  calls: number
  modelCalls: number
  userMentions: number
  otherCalls: number
  fileTouches: number
  skillsUsed: number
  lastUsedAt?: number
}

export interface UsageRange {
  days: number
  from?: number
  to: number
}

export interface UsageOverview {
  available: boolean
  reason?: UsageUnavailableReason
  message?: string
  dbPath?: string
  scannedAt: number
  range: UsageRange
  totals: UsageTotals
  skills: SkillUsageStats[]
  warnings: string[]
}

export interface SkillUsageResult {
  available: boolean
  reason?: UsageUnavailableReason
  message?: string
  dbPath?: string
  scannedAt: number
  range: UsageRange
  skill?: SkillUsageStats
  warnings: string[]
}

export interface BackupInfo {
  path: string
  createdAt: string
  size: number
}

export interface Project {
  schemaVersion: 1
  id: string
  name: string
  path: string
  projectType: ProjectType
  activeSkillIds: string[]
  includeBuiltins: boolean
  strictSkills: boolean
  syncEnabled: boolean
  injectIntro: boolean
  createdAt: string
  updatedAt: string
  introUpdatedAt?: string
}

export type SyncState = 'synced' | 'pending' | 'conflict' | 'disabled' | 'unknown' | 'error'

export interface ProjectSummary extends Project {
  exists: boolean
  hasIntro: boolean
  introCompleteness: number
  activeSkillCount: number
  configTarget?: string
  syncState: SyncState
  syncMessage?: string
}

export interface TechItem {
  name: string
  category?: string
  version?: string
  note?: string
}

export interface FeatureItem {
  title: string
  description?: string
  status: FeatureStatus
}

export interface DirectoryItem {
  path: string
  purpose: string
}

export interface GettingStartedItem {
  step: string
  command?: string
  note?: string
}

export interface LinkItem {
  label: string
  url: string
}

export interface ProjectIntro {
  schemaVersion: 1
  name: string
  tagline?: string
  summary: string
  status: IntroStatus
  techStack: TechItem[]
  features: FeatureItem[]
  architecture?: string
  directoryGuide: DirectoryItem[]
  gettingStarted: GettingStartedItem[]
  conventions: string[]
  roadmap: string[]
  links: LinkItem[]
  updatedAt?: string
}

export interface IntroValidationIssue {
  path: string
  message: string
}

export interface IntroValidationResult {
  ok: boolean
  data?: ProjectIntro
  issues: IntroValidationIssue[]
}

export interface ActivationPolicyStatement {
  action: 'skill.use'
  resource: string
  effect: 'allow' | 'deny'
}

export interface ActivationPlan {
  mode: 'explicit' | 'strict'
  activeSkillIds: string[]
  inactiveSkillIds: string[]
  builtinSkillIds: string[]
  policies: ActivationPolicyStatement[]
  targetPath: string
}

export interface ActivationStatus {
  enabled: boolean
  targetPath?: string
  lastSyncedAt?: string
  lastVerifiedAt?: string
  state: SyncState
  message?: string
  registeredSkillIds?: string[]
  missingActiveSkillIds?: string[]
  stillVisibleInactiveSkillIds?: string[]
  staticIssues?: string[]
  modelVisibleSkillIds?: string[]
  deepVerified?: boolean
  deepModel?: string
}

export interface ProjectOverview {
  project: ProjectSummary
  intro: ProjectIntro | null
  introIssues: IntroValidationIssue[]
  availableSkills: SkillSummary[]
  activeSkillIds: string[]
  activation: ActivationStatus
}

export interface AppConfig {
  schemaVersion: 1
  api: { enabled: boolean; port: number; token: string }
  activation: { syncEnabled: boolean; includeBuiltins: boolean; strict: boolean; injectIntro: boolean }
  backups: { retentionDays: number; maxVersionsPerFile: number }
  ui: { theme: 'dark' | 'light' }
  opencode: { bin: string; mcpInstalled: boolean; cliInstalled: boolean }
  scanner: { extraSources: string[] }
  usage: { enabled: boolean }
}

export interface OpencodeStatus {
  installed: boolean
  version?: string
  serviceRunning: boolean
  serviceUrl?: string
  binPath?: string
  error?: string
}

export interface AppBootstrap {
  appVersion: string
  config: AppConfig
  projects: ProjectSummary[]
  skills: SkillSummary[]
  sources: SkillSourceInfo[]
  opencode: OpencodeStatus
  dataDir: string
}

export interface ApiError {
  code: string
  message: string
  details?: unknown
}

export type Result<T> = { ok: true; data: T } | { ok: false; error: ApiError }

export interface CreateProjectInput {
  parentDir: string
  name: string
  projectType?: ProjectType
  createReadme?: boolean
}

export interface ImportProjectInput {
  path: string
  projectType?: ProjectType
  name?: string
}

export interface CreateSkillInput {
  scope: 'global' | 'project'
  projectPath?: string
  id: string
  name: string
  description: string
  body?: string
  template?: 'blank' | 'code-review' | 'docs' | 'data'
}

export interface UpdateSkillMetaInput {
  name?: string
  description?: string
  autoinvoke?: boolean
  license?: string | null
  compatibility?: string | null
  frontmatter?: Record<string, unknown>
}

export interface SetActiveSkillsInput {
  activeSkillIds: string[]
  sync?: boolean
}

export interface DiagnosticsInfo {
  appVersion: string
  platform: string
  arch: string
  node: string
  dataDir: string
  configPath: string
  projectsPath: string
  globalSources: string[]
  opencode: OpencodeStatus
  lastErrors: string[]
}

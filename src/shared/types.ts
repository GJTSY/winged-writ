import type { AppearanceConfig } from './appearance.js'
import type { SkillClassification, SkillScenario, SkillTierChar } from './skill-classification.js'

export type {
  SkillClassification,
  SkillClassificationOrigin,
  SkillClassificationPatch,
  SkillScenario,
  SkillTierChar
} from './skill-classification.js'

export type SkillScope = 'builtin' | 'global' | 'project' | 'compat' | 'custom' | 'mcp' | 'plugin'
export type SkillSourceKind = 'file' | 'builtin' | 'mcp' | 'plugin'
export type SkillProvenanceConfidence = 'exact' | 'inferred' | 'unknown'
export type SkillFileKind = 'prompt' | 'code' | 'reference' | 'asset' | 'other'
export type ProjectType = 'real' | 'coursework' | 'experiment' | 'other'
export type IntroStatus = 'planning' | 'active' | 'paused' | 'done' | 'archived'
export type FeatureStatus = 'planned' | 'in-progress' | 'done'

export interface SkillWarning {
  code: string
  message: string
  severity?: 'error' | 'warning' | 'info'
  path?: string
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

export type SkillForm = 'prompt' | 'references' | 'tools' | 'external'
export type SkillActivityState = 'active' | 'low' | 'dormant' | 'inactive'

export interface SkillPreference {
  rating: number
  note: string
  updatedAt: number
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
  sourceKind?: SkillSourceKind
  ownerId?: string
  ownerLabel?: string
  provenanceConfidence?: SkillProvenanceConfidence
  available?: boolean
  stale?: boolean
  lastSeenAt?: string
  classification?: SkillClassification
  form?: SkillForm
  preference?: SkillPreference
}

export interface SkillDetail extends SkillSummary {
  frontmatter: Record<string, unknown>
  body: string
  raw: string
  files: SkillFileInfo[]
}

export interface SkillFileDraft {
  path: string
  content: string
}

export interface CreateSkillResult {
  id: string
  path: string
  key: string
  scope: 'global' | 'project'
  files: string[]
  warnings: SkillWarning[]
  active: boolean
  activation: 'active' | 'inactive' | 'not-applicable' | 'sync-disabled' | 'error'
  activationError?: string
  classification?: SkillClassification
}

export interface SkillValidationResult {
  ok: boolean
  skill: SkillDetail
  issues: SkillWarning[]
  active?: boolean
  activation?: 'active' | 'inactive' | 'not-selected'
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

export type UsageScanMode = 'initial' | 'incremental' | 'rebuild'
export type UsageScanPhase = 'sessions' | 'parts' | 'messages' | 'aggregating' | 'done'

export interface UsageScanProgress {
  sourcePath?: string
  mode: UsageScanMode
  phase: UsageScanPhase
  processedRows: number
  totalRows: number
  percent: number
  etaMs?: number
  startedAt: number
  message?: string
}

export interface UsageScanState {
  running: boolean
  mode?: UsageScanMode
  progress?: UsageScanProgress
  startedAt?: number
  lastFinishedAt?: number
  lastError?: string
}

export interface UsageDbStatus {
  available: boolean
  reason?: UsageUnavailableReason
  message?: string
  sourcePath?: string
  appDbPath: string
  lastScanAt?: number
  events: number
  fileTouches: number
  skills: number
  pendingRows: number
  sources: number
  running: boolean
  progress?: UsageScanProgress
  error?: string
}

export type SkillBackupKind = 'manual' | 'auto' | 'pre-restore' | 'pre-delete'
export type SkillBackupScope = 'global' | 'project'
export type SkillBackupStatus = 'creating' | 'ready' | 'missing' | 'corrupt'

export interface SkillBackupFileEntry {
  path: string
  size: number
  sha256: string
}

export interface SkillBackupManifestSkill {
  id: string
  name: string
  scope: SkillScope
  source: string
  flat: boolean
  archivePath: string
  fileCount: number
  totalBytes: number
  files: SkillBackupFileEntry[]
}

export interface SkillBackupManifest {
  schemaVersion: 1
  appVersion: string
  createdAt: string
  scope: SkillBackupScope
  projectName?: string
  skills: SkillBackupManifestSkill[]
}

export interface SkillBackupSummary {
  id: string
  createdAt: number
  kind: SkillBackupKind
  scope: SkillBackupScope
  projectId?: string
  note?: string
  archivePath: string
  archiveSize: number
  skillCount: number
  fileCount: number
  totalBytes: number
  status: SkillBackupStatus
  manifest?: SkillBackupManifest
}

export interface SkillBackupCreateInput {
  scope: SkillBackupScope
  projectId?: string
  includeCompat?: boolean
  note?: string
  kind?: SkillBackupKind
  /** 仅由内部删除前备份使用：按技能 key 精确选择。 */
  skillKeys?: string[]
}

export interface SkillBackupRestoreInput {
  backupId: string
  target?: 'original' | 'global' | 'project'
  projectId?: string
  conflict?: 'skip' | 'overwrite' | 'rename'
  dryRun?: boolean
  confirm?: boolean
}

export interface SkillBackupRestoreItem {
  skillId: string
  name: string
  targetPath: string
  action: 'create' | 'overwrite' | 'skip' | 'rename'
}

export interface SkillBackupRestoreResult {
  dryRun: boolean
  backupId: string
  targetPath: string
  items: SkillBackupRestoreItem[]
  added: number
  overwritten: number
  skipped: number
  errors: string[]
}

export interface SkillBackupImportInput {
  archivePath: string
  note?: string
}

export interface DatabaseInfo {
  path: string
  size: number
  walSize: number
  pageCount: number
  pageSize: number
  freelistCount: number
  schemaVersion: number
  appVersion: string
  lastScanAt?: number
  lastBackupAt?: number
  backups: Array<{ name: string; size: number; createdAt: number }>
  tables: Array<{ name: string; rows: number }>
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

export type SkillMaintenanceAction =
  | 'edit'
  | 'write'
  | 'create'
  | 'update'
  | 'write_file'
  | 'create_file'
  | 'delete_file'
  | 'restore'

export interface SkillMaintenanceRecord {
  source: 'opencode' | 'writ'
  action: SkillMaintenanceAction
  files: string[]
  at: number
}

export interface SkillMaintenanceSummary {
  /** 合并 OpenCode 维护回合与羽书内更新后的打磨回合数 */
  episodes: number
  opencodeEpisodes: number
  writEpisodes: number
  records: SkillMaintenanceRecord[]
  lastAt?: number
  createdAt?: number
}

export interface SkillUsageStats {
  skillId: string
  skillKey?: string
  name: string
  scope?: SkillScope
  matched: boolean
  calls: number
  /** 使用回合数：等级唯一口径（显式调用 + 读用型触达按 15 分钟归并） */
  useEpisodes: number
  modelCalls: number
  userMentions: number
  otherCalls: number
  fileTouches: number
  maintenanceEpisodes: number
  lastUsedAt?: number
  lastMaintainedAt?: number
  files: UsageFileStats[]
  projects: UsageProjectStats[]
}

export interface UsageTotals {
  calls: number
  useEpisodes: number
  modelCalls: number
  userMentions: number
  otherCalls: number
  fileTouches: number
  maintenanceEpisodes: number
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
  maintenance?: SkillMaintenanceSummary
  warnings: string[]
}

export interface SkillPreferenceInput {
  rating: number
  note?: string
}

export type SkillEvaluationVerdict = 'recommend' | 'conditional' | 'not-recommended'

export interface SkillEvaluation {
  model: string
  verdict: SkillEvaluationVerdict
  score?: number
  summary: string
  strengths: string[]
  risks: string[]
  suggestions: string[]
  contentHash?: string
  evaluatedAt: number
}

export interface SkillReviewData {
  preference?: SkillPreference
  evaluation?: SkillEvaluation
  evaluationStale?: boolean
  evaluationHistory?: SkillEvaluation[]
}

export interface EvaluateSkillInput {
  model?: string
  confirm: true
}

export type AutoInjectionTargetKind = 'default' | 'project'

export interface AutoInjectionRuleConditions {
  primary?: SkillTierChar[]
  inner?: SkillTierChar[]
  domains?: string[]
  scenarios?: SkillScenario[]
  minRealm?: string
}

export interface AutoInjectionRuleInput {
  name: string
  targetKind: AutoInjectionTargetKind
  targetId?: string
  enabled?: boolean
  conditions: AutoInjectionRuleConditions
}

export interface AutoInjectionRule extends AutoInjectionRuleInput {
  id: string
  enabled: boolean
  createdAt: number
  updatedAt: number
  appliedSkillIds: string[]
  excludedSkillIds: string[]
}

export interface AutoInjectionPreview {
  rule: AutoInjectionRule
  matchedSkills: Array<{ id: string; name: string; tier?: string }>
  currentSkillIds: string[]
  nextSkillIds: string[]
  addSkillIds: string[]
  removeSkillIds: string[]
  suppressedSkillIds: string[]
  warnings: string[]
}

export interface AutoInjectionApplyResult {
  ruleId: string
  targetKind: AutoInjectionTargetKind
  targetId: string
  targetSkillIds: string[]
  added: string[]
  removed: string[]
  warnings: string[]
}

export interface AutoInjectionRuleSaveResult {
  rule: AutoInjectionRule
  results: AutoInjectionApplyResult[]
  warnings: string[]
}

export interface AutoInjectionApplySummary {
  results: AutoInjectionApplyResult[]
  warnings: string[]
}

export interface ClassificationTransferRecord {
  ownerKind: string
  ownerId: string
  skillId: string
  tier: string
  domains: string[]
  scenarios: SkillScenario[]
  origin: 'creator' | 'backfill' | 'manual'
  ruleVersion: number
  contentHash?: string
  classifiedAt: number
  updatedAt: number
}

export interface ClassificationTransferFile {
  format: 'writ-skill-classifications'
  schemaVersion: 1
  appVersion: string
  exportedAt: number
  records: ClassificationTransferRecord[]
}

export interface ClassificationExportResult {
  path: string
  count: number
  size: number
}

export interface ClassificationImportOptions {
  mode?: 'keep-local' | 'prefer-incoming'
  projectMap?: Record<string, string>
  dryRun?: boolean
}

export interface ClassificationImportPreview {
  dryRun: boolean
  mode: 'keep-local' | 'prefer-incoming'
  total: number
  added: number
  overwritten: number
  skipped: number
  staleContentHash: number
  unmatched: Array<{ ownerKind: string; ownerId: string; skillId: string }>
  invalid: Array<{ index: number; message: string }>
  changes: Array<{
    ownerKind: string
    ownerId: string
    skillId: string
    action: 'add' | 'overwrite' | 'skip'
    staleContentHash?: boolean
  }>
  resultPath?: string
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
  /** 项目类型预设自动纳入/管理的技能 ID（用于显式“应用预设”时只替换预设部分）。 */
  presetSkillIds?: string[]
  includeBuiltins: boolean
  strictSkills: boolean
  syncEnabled: boolean
  injectIntro: boolean
  createdAt: string
  updatedAt: string
  introUpdatedAt?: string
  injectionSchemaVersion?: number
}

export type SyncState = 'synced' | 'pending' | 'conflict' | 'disabled' | 'unknown' | 'error'

export type ProjectPathState =
  | 'ok'
  | 'missing'
  | 'manifest-missing'
  | 'manifest-invalid'
  | 'path-mismatch'
  | 'not-canonical'

export interface ProjectSummary extends Project {
  exists: boolean
  hasIntro: boolean
  introCompleteness: number
  activeSkillCount: number
  configTarget?: string
  syncState: SyncState
  syncMessage?: string
  /** 注册表中的最近打开时间，用于侧边栏与项目列表排序 */
  lastOpenedAt?: string
  /** `.writ/intro.json` 的介绍标题；没有介绍时省略 */
  introName?: string
  /** 路径与元数据健康状态；缺失时为 missing，存在但元数据异常时给出具体原因 */
  pathState?: ProjectPathState
}

export type ProjectOperationType = 'move' | 'relocate' | 'clean'

export type ProjectOperationIssueSeverity = 'error' | 'warning'

export interface ProjectOperationIssue {
  code: string
  severity: ProjectOperationIssueSeverity
  message: string
  details?: unknown
}

export interface ProjectBlockingProject {
  id: string
  name: string
  path: string
  relation: 'source-inside-other' | 'source-contains-other' | 'target-inside-other' | 'target-contains-other' | 'target-same'
}

export interface ProjectMoveInput {
  projectId: string
  targetParent: string
  folderName: string
}

export interface ProjectMovePreview {
  ok: boolean
  projectId: string
  projectName: string
  sourcePath: string
  targetParent: string
  folderName: string
  targetPath: string
  mode: 'rename' | 'move' | 'case-rename'
  volumeMode: 'same' | 'cross'
  issues: ProjectOperationIssue[]
  blockingProjects: ProjectBlockingProject[]
  sourceSizeBytes?: number
  targetFreeBytes?: number | null
  sourceFileCount?: number
  configTargetPath?: string
  requiresCloseApps: boolean
}

export interface ProjectMoveResult {
  project: Project
  previousPath: string
  newPath: string
  volumeMode: 'same' | 'cross'
  warnings: ProjectOperationIssue[]
  sourceRetained?: {
    path: string
    status: 'retained' | 'pending'
    sizeBytes?: number
  }
}

export interface ProjectRelocateInput {
  projectId: string
  path: string
}

export interface ProjectRelocatePreview {
  ok: boolean
  projectId: string
  projectName: string
  previousPath: string
  newPath: string
  issues: ProjectOperationIssue[]
  configTargetPath?: string
}

export interface ProjectRelocateResult {
  project: Project
  previousPath: string
  newPath: string
  warnings: ProjectOperationIssue[]
}

export interface ProjectCleanupPreview {
  ok: boolean
  projectId: string
  projectName: string
  path: string
  configTargetPath?: string
  managedPolicyCount: number
  managedInstructionCount: number
  metadataPaths: string[]
  issues: ProjectOperationIssue[]
  warnings: ProjectOperationIssue[]
}

export interface ProjectCleanupResult {
  removed: boolean
  id: string
  name: string
  path: string
  trashPath?: string
  trashPaths?: string[]
  configCleared?: string
  warnings: ProjectOperationIssue[]
}

export interface ProjectOperationRecord {
  opId: string
  type: ProjectOperationType | 'corrupt'
  projectId: string
  projectName: string
  oldPath: string
  newPath?: string
  phase: string
  status: 'pending' | 'completed' | 'completed-with-warnings' | 'recovery-required'
  createdAt: string
  updatedAt: string
  error?: string
  warnings: ProjectOperationIssue[]
  corrupted?: boolean
}

export interface ProjectLeftover {
  id: string
  projectId: string
  projectName: string
  kind: 'source-quarantine'
  path: string
  sizeBytes?: number
  createdAt: string
  exists: boolean
}

export interface DirectoryInspection {
  input: string
  path?: string
  exists: boolean
  isDirectory: boolean
  writable: boolean
  ok: boolean
  code?:
    | 'EMPTY'
    | 'NOT_ABSOLUTE'
    | 'NOT_FOUND'
    | 'NOT_DIRECTORY'
    | 'NOT_WRITABLE'
    | 'NOT_CANONICAL'
    | 'ERROR'
  message?: string
}

export interface ProjectSettingsConfig {
  /**
   * null：尚未初始化，由 core 首次推断；
   * ''：未设置或用户已清空；
   * 非空：规范化后的绝对目录。
   */
  defaultRoot: string | null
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
  mode: 'explicit' | 'strict' | 'injection'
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
  unexpectedVisibleSkillIds?: string[]
  injectedSkillIds?: string[]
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

export interface InjectionSettings {
  enabled: boolean
  defaultSkillIds: string[]
}

export interface InjectionStatus {
  enabled: boolean
  pluginInstalled: boolean
  pluginCurrent: boolean
  pluginPath: string
  pluginVersion: string
  loadedPluginVersion?: string
  statePath: string
  stateValid: boolean
  stateUpdatedAt?: string
  stateRevision?: string
  defaultSkillIds: string[]
  catalogUpdatedAt?: string
  runtimePlugin?: { status: 'active' | 'failed' | 'missing' | 'unknown'; error?: string; checkedAt?: string }
  restartRequired: boolean
  restartReason?: string
  migrationErrors?: string[]
  catalogSources?: CatalogSourceStatuses
  metaErrors?: string[]
  error?: string
}

export interface CatalogSourceStatus {
  ok: boolean
  error?: string
  checkedAt: string
}

export interface CatalogSourceStatuses {
  skill?: CatalogSourceStatus
  plugin?: CatalogSourceStatus
  mcp?: CatalogSourceStatus
}

export interface RegistryPluginSummary {
  key: string
  id?: string
  sourceType: 'builtin' | 'package' | 'local' | 'sdk'
  target?: string
  version?: string
  localPath?: string
  features: string[]
  state: 'active' | 'failed'
  error?: string
  skillIds: string[]
  available?: boolean
  stale?: boolean
  firstSeenAt?: string
  lastSeenAt?: string
}

export interface AppConfig {
  schemaVersion: 1
  api: { enabled: boolean; port: number; token: string }
  activation: { syncEnabled: boolean; includeBuiltins: boolean; strict: boolean; injectIntro: boolean }
  injection: InjectionSettings
  backups: { retentionDays: number; maxVersionsPerFile: number }
  ui: { theme: 'dark' | 'light'; appearance: AppearanceConfig }
  opencode: { bin: string; mcpInstalled: boolean; cliInstalled: boolean }
  scanner: { extraSources: string[] }
  projects: ProjectSettingsConfig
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
  registryPlugins?: RegistryPluginSummary[]
  injection?: InjectionStatus
  opencode: OpencodeStatus
  opencodeError?: string
  dataDir: string
}

export interface ApiError {
  code: string
  message: string
  details?: unknown
}

export type Result<T> = { ok: true; data: T } | { ok: false; error: ApiError }

export interface CreateProjectInput {
  /** 省略或空白时使用设置中的默认项目根目录 */
  parentDir?: string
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
  files?: SkillFileDraft[]
  activate?: boolean
  template?: 'blank' | 'code-review' | 'docs' | 'data'
  tier?: string
  domains?: string[]
  scenarios?: SkillClassification['scenarios']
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
  injection?: InjectionStatus
}

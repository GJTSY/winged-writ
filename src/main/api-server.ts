import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { Server } from 'node:http'
import { z } from 'zod'
import { loadAppConfig, updateAppConfig } from '../core/config.js'
import { SKILL_SCENARIOS } from '../shared/skill-classification.js'
import { AppError, errorMessage, resolveApiError } from '../core/errors.js'
import { emptyIntro, validateIntro } from '../core/intro.js'
import {
  applyProjectTypePreset,
  backupDatabase,
  checkDatabase,
  clearUsageHistory,
  createProjectAndPreset,
  createSkillBackup,
  deleteSkillBackup,
  exportSkillBackup,
  getDatabaseInfo,
  getProjectIntroData,
  getProjectOverview,
  getSkillBackup,
  getSkillUsage,
  getUsageOverview,
  getUsageStatus,
  importProjectAndPreset,
  importSkillBackup,
  listProjects,
  listSkillBackups,
  cleanProjectTraces,
  deleteProjectLeftover,
  listProjectLeftovers,
  listProjectOperations,
  moveProject,
  previewProject,
  previewProjectCleanup,
  previewProjectMove,
  previewProjectRelocate,
  recoverPendingProjectOperations,
  relocateProject,
  restoreSkillBackup,
  scanAllSkills,
  scanProjectSkills,
  setProjectActiveSkills,
  setProjectIntro,
  setProjectSettings,
  syncProject,
  vacuumDatabase,
  verifyProject
} from '../core/services.js'
import { getUsageScanState, refreshUsageWorker, startUsageScan } from './usage-service.js'
import { findProjectRegistration, getProject, removeProject } from '../core/projects.js'
import {
  clearSkillClassification,
  createSkillTextFile,
  deleteSkillTextFile,
  readSkillTextFile,
  setSkillClassification,
  trashSkill,
  updateSkillBody,
  updateSkillMeta,
  updateSkillRaw,
  writeSkillTextFile
} from '../core/skills.js'
import { createSkillWithActivation, validateSkill } from '../core/skill-authoring.js'
import { getSkillDetail } from '../core/scanner.js'
import { getOpencodeStatus } from '../core/opencode.js'
import {
  getInjectionStatus,
  reconcileInjectionSetup,
  removePluginAndDisable,
  ensureInjectionMigrated,
  setDefaultSkillIds
} from '../core/skill-injection.js'
import { repairInjectionSetup, restartOpencodeForInjection } from '../core/injection-migration.js'
import type { AppConfig } from '../shared/types.js'
import { APP_VERSION } from '../shared/version.js'
import { logError } from './logger.js'
import { requestWatcherRefresh } from './watcher.js'

let server: Server | undefined
let currentPort: number | undefined
let lifecycleQueue: Promise<unknown> = Promise.resolve()

function jsonError(code: string, message: string, status = 400, details?: unknown): Response {
  return Response.json({ error: { code, message, details } }, { status })
}

// ---------------------------------------------------------------------------
// 请求体与参数校验
// ---------------------------------------------------------------------------

const NonBlankString = z.string().refine((value) => value.trim().length > 0, { message: '不能为空或空白' })
const SkillIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, '技能 ID 必须是小写 kebab-case（例如 my-skill）')
const ProjectTypeSchema = z.enum(['real', 'coursework', 'experiment', 'other'])
const ConfirmFields = {
  confirm: z.boolean().optional(),
  yes: z.boolean().optional()
}

const BackgroundPatchSchema = z
  .object({
    kind: z.enum(['none', 'solid', 'gradient', 'image']),
    color: z.string(),
    color2: z.string(),
    image: z.string(),
    hash: z.string(),
    fit: z.enum(['cover', 'contain', 'tile']),
    blur: z.number().min(0).max(40),
    dim: z.number().min(0).max(90),
    brightness: z.number().min(40).max(140),
    saturation: z.number().min(0).max(180)
  })
  .partial()
  .strict()

// 与 core SettingsPatchSchema 对齐，但明确不包含 api.*：REST 不得修改 API 设置/token。
const ApiSettingsPatchSchema = z
  .object({
    schemaVersion: z.literal(1),
    activation: z
      .object({
        syncEnabled: z.boolean(),
        includeBuiltins: z.boolean(),
        strict: z.boolean(),
        injectIntro: z.boolean()
      })
      .partial()
      .strict(),
    injection: z
      .object({
        enabled: z.boolean(),
        defaultSkillIds: z.array(z.string().trim().min(1))
      })
      .partial()
      .strict(),
    backups: z
      .object({
        retentionDays: z.number().int().min(1).max(365),
        maxVersionsPerFile: z.number().int().min(1).max(200)
      })
      .partial()
      .strict(),
    ui: z
      .object({
        theme: z.enum(['dark', 'light']),
        appearance: z
          .object({
            background: BackgroundPatchSchema,
            palette: z
              .object({
                mode: z.enum(['auto', 'classic', 'manual']),
                seed: z.string()
              })
              .partial()
              .strict()
          })
          .partial()
          .strict()
      })
      .partial()
      .strict(),
    opencode: z
      .object({
        bin: z.string(),
        mcpInstalled: z.boolean(),
        cliInstalled: z.boolean()
      })
      .partial()
      .strict(),
    scanner: z
      .object({
        extraSources: z.array(z.string())
      })
      .partial()
      .strict(),
    projects: z
      .object({
        defaultRoot: z.string()
      })
      .partial()
      .strict(),
    usage: z
      .object({
        enabled: z.boolean()
      })
      .partial()
      .strict()
  })
  .partial()
  .strict()

const UpdateSkillMetaSchema = z
  .object({
    name: z.string().optional(),
    description: z.string().optional(),
    autoinvoke: z.boolean().optional(),
    license: z.string().nullable().optional(),
    compatibility: z.string().nullable().optional(),
    frontmatter: z.record(z.string(), z.unknown()).optional()
  })
  .strict()

const SkillPatchBodySchema = z
  .object({
    meta: UpdateSkillMetaSchema.optional(),
    body: z.string().optional(),
    raw: z.string().optional()
  })
  .strict()
  .refine((value) => value.raw !== undefined || value.meta !== undefined || value.body !== undefined, {
    message: '需要 meta、body 或 raw 之一'
  })

const SkillFileDraftSchema = z
  .object({
    path: NonBlankString,
    content: z.string()
  })
  .strict()

const CreateSkillBodySchema = z
  .object({
    scope: z.enum(['global', 'project']),
    projectPath: NonBlankString.optional(),
    id: SkillIdSchema,
    name: NonBlankString,
    description: NonBlankString,
    body: z.string().optional(),
    files: z.array(SkillFileDraftSchema).max(40).optional(),
    activate: z.boolean().optional(),
    template: z.enum(['blank', 'code-review', 'docs', 'data']).optional(),
    tier: z.string().optional(),
    domains: z.array(z.string()).max(3).optional(),
    scenarios: z.array(z.enum(SKILL_SCENARIOS)).optional()
  })
  .strict()

const WriteSkillFileBodySchema = z
  .object({
    path: NonBlankString,
    content: z.string()
  })
  .strict()

const ClassificationPatchBodySchema = z
  .object({
    tier: z.string().optional(),
    domains: z.array(z.string()).max(3).optional(),
    scenarios: z.array(z.enum(SKILL_SCENARIOS)).optional()
  })
  .strict()
  .refine((value) => value.tier !== undefined || value.domains !== undefined || value.scenarios !== undefined, {
    message: '需要 tier、domains、scenarios 之一'
  })

const CreateSkillFileBodySchema = z
  .object({
    path: NonBlankString,
    content: z.string().optional()
  })
  .strict()

const DefaultSkillsPutBodySchema = z
  .object({
    defaultSkillIds: z.array(z.string().trim().min(1)).max(2000)
  })
  .strict()

const CreateProjectBodySchema = z
  .object({
    parentDir: z.string().optional(),
    name: NonBlankString,
    projectType: ProjectTypeSchema.optional(),
    createReadme: z.boolean().optional()
  })
  .strict()

const ImportProjectBodySchema = z
  .object({
    path: NonBlankString,
    projectType: ProjectTypeSchema.optional(),
    name: z.string().optional()
  })
  .strict()

const MovePreviewBodySchema = z
  .object({
    targetParent: NonBlankString,
    folderName: NonBlankString
  })
  .strict()

const MoveBodySchema = z
  .object({
    targetParent: NonBlankString,
    folderName: NonBlankString,
    sync: z.boolean().optional(),
    ...ConfirmFields
  })
  .strict()

const RelocatePreviewBodySchema = z
  .object({
    path: NonBlankString
  })
  .strict()

const RelocateBodySchema = z
  .object({
    path: NonBlankString,
    sync: z.boolean().optional(),
    ...ConfirmFields
  })
  .strict()

const CleanBodySchema = z
  .object({
    ...ConfirmFields
  })
  .strict()

const RecoverBodySchema = z
  .object({
    projectId: NonBlankString.optional()
  })
  .strict()

const SetProjectSkillsBodySchema = z
  .object({
    activeSkillIds: z.array(NonBlankString),
    sync: z.boolean().optional()
  })
  .strict()

const VerifyBodySchema = z
  .object({
    deep: z.boolean().optional(),
    model: z
      .string()
      .trim()
      .min(1)
      .optional()
  })
  .strict()

const UsageScanBodySchema = z
  .object({
    force: z.boolean().optional(),
    rebuild: z.boolean().optional(),
    dbPath: z.string().optional()
  })
  .strict()

const SkillBackupCreateBodySchema = z
  .object({
    scope: z.enum(['global', 'project']),
    projectId: NonBlankString.optional(),
    includeCompat: z.boolean().optional(),
    note: z.string().optional(),
    kind: z.enum(['manual', 'auto', 'pre-restore', 'pre-delete']).optional(),
    skillKeys: z.array(NonBlankString).optional()
  })
  .strict()

const SkillBackupImportBodySchema = z
  .object({
    archivePath: NonBlankString,
    note: z.string().optional()
  })
  .strict()

const SkillBackupExportBodySchema = z
  .object({
    targetPath: NonBlankString,
    overwrite: z.boolean().optional()
  })
  .strict()

const SkillBackupRestoreBodySchema = z
  .object({
    target: z.enum(['original', 'global', 'project']).optional(),
    projectId: NonBlankString.optional(),
    conflict: z.enum(['skip', 'overwrite', 'rename']).optional(),
    dryRun: z.boolean().optional(),
    confirm: z.boolean().optional()
  })
  .strict()

function formatZodError(error: z.ZodError): string {
  const parts = error.issues.map((issue) => {
    const where = issue.path.length ? issue.path.join('.') : 'body'
    return `${where}: ${issue.message}`
  })
  return `请求参数不正确：${parts.join('; ')}`
}

async function readJsonObject(
  request: Request,
  options: { allowEmpty?: boolean } = {}
): Promise<Record<string, unknown>> {
  const text = await request.text()
  if (!text.trim()) {
    if (options.allowEmpty) return {}
    throw new AppError('VALIDATION_ERROR', '请求体不能为空，需要 JSON 对象', 400)
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new AppError('VALIDATION_ERROR', '请求体必须是合法 JSON', 400)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AppError('VALIDATION_ERROR', '请求体必须是 JSON 对象', 400)
  }
  return raw as Record<string, unknown>
}

async function readBody<T>(
  request: Request,
  schema: z.ZodType<T>,
  options: { allowEmpty?: boolean } = {}
): Promise<T> {
  const raw = await readJsonObject(request, options)
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new AppError('VALIDATION_ERROR', formatZodError(parsed.error), 400, parsed.error.issues)
  }
  return parsed.data
}

function hasConfirmedBody(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record.confirm === true || record.yes === true
}

function queryConfirmed(url: URL): boolean {
  return url.searchParams.get('confirm') === 'true' || url.searchParams.get('yes') === 'true'
}

async function requireConfirm(request: Request, url: URL, message: string): Promise<void> {
  if (queryConfirmed(url)) return
  const text = await request.text()
  if (text.trim()) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new AppError('VALIDATION_ERROR', '请求体必须是合法 JSON', 400)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AppError('VALIDATION_ERROR', '请求体必须是 JSON 对象', 400)
    }
    if (hasConfirmedBody(parsed)) return
  }
  throw new AppError('CONFIRM_REQUIRED', message, 400)
}

function requireBodyConfirm(
  body: { confirm?: boolean; yes?: boolean },
  url: URL,
  message: string
): void {
  if (queryConfirmed(url) || body.confirm === true || body.yes === true) return
  throw new AppError('CONFIRM_REQUIRED', message, 400)
}

function requireQuery(url: URL, name: string): string {
  const value = url.searchParams.get(name)
  if (!value || !value.trim()) {
    throw new AppError('VALIDATION_ERROR', `需要 ${name} 查询参数`, 400)
  }
  return value
}

async function readVerifyOptions(
  request: Request,
  url: URL
): Promise<{ deep: boolean; model?: string }> {
  let deepQuery: boolean | undefined
  if (url.searchParams.has('deep')) {
    const raw = url.searchParams.get('deep')
    if (raw !== 'true' && raw !== 'false') {
      throw new AppError('VALIDATION_ERROR', 'deep 查询参数只能是 true 或 false', 400)
    }
    deepQuery = raw === 'true'
  }
  let modelQuery: string | undefined
  if (url.searchParams.has('model')) {
    const raw = (url.searchParams.get('model') ?? '').trim()
    if (!raw) throw new AppError('VALIDATION_ERROR', 'model 查询参数不能为空', 400)
    modelQuery = raw
  }
  const body = await readBody(request, VerifyBodySchema, { allowEmpty: true })
  const deep = body.deep ?? deepQuery ?? false
  const model = body.model ?? modelQuery
  return model ? { deep, model } : { deep }
}

// ---------------------------------------------------------------------------
// 认证
// ---------------------------------------------------------------------------

function maskConfig(config: AppConfig): AppConfig {
  return { ...config, api: { ...config.api, token: '***' } }
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = createHash('sha256').update(left).digest()
  const b = createHash('sha256').update(right).digest()
  return timingSafeEqual(a, b)
}

async function isAuthorized(authorization: string | undefined): Promise<boolean> {
  // 每次请求读取当前配置：GUI/CLI 轮换 token 后旧 token 立即失效，不依赖 createApp 时闭包。
  const config = await loadAppConfig()
  const token = config.api.token
  if (!token) return false
  if (!authorization || !authorization.startsWith('Bearer ')) return false
  return constantTimeEqual(authorization.slice('Bearer '.length), token)
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export async function createApp(): Promise<Hono> {
  const app = new Hono()

  app.get('/health', (c) =>
    c.json({ ok: true, name: '羽书', version: process.env.WRIT_VERSION || APP_VERSION })
  )
  app.get('/openapi.json', (c) => c.json(buildOpenApiDocument()))

  app.use('/api/v1/*', async (c, next) => {
    if (c.req.header('origin')) return jsonError('ORIGIN_FORBIDDEN', '不允许浏览器跨域访问本地 API', 403)
    if (!(await isAuthorized(c.req.header('authorization')))) {
      return jsonError('UNAUTHORIZED', '需要有效的 Bearer token', 401)
    }
    await next()
  })

  app.onError((error, c) => {
    logError('API 请求失败', error)
    const resolved = resolveApiError(error)
    return c.json({ error: resolved.error }, resolved.status as 400)
  })

  app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: '接口不存在' } }, 404))

  app.get('/api/v1/openapi.json', (c) => c.json(buildOpenApiDocument()))

  app.get('/api/v1/skills', async (c) => {
    const url = new URL(c.req.url)
    const projectPath = url.searchParams.get('projectPath') || undefined
    if (projectPath) {
      const result = await scanProjectSkills(projectPath)
      return c.json({
        skills: result.skills,
        sources: result.sources,
        registryPlugins: result.registryPlugins ?? [],
        opencodeError: result.opencodeError
      })
    }
    return c.json(await scanAllSkills())
  })

  app.get('/api/v1/skills/:key', async (c) => {
    const projectPath = c.req.query('projectPath') || undefined
    return c.json(await getSkillDetail(c.req.param('key'), { projectPath, includeBuiltins: true, queryOpencode: true }))
  })

  app.patch('/api/v1/skills/:key', async (c) => {
    const key = c.req.param('key')
    const projectPath = c.req.query('projectPath') || undefined
    const body = await readBody(c.req.raw, SkillPatchBodySchema)
    if (body.raw !== undefined) return c.json(await updateSkillRaw(key, body.raw, { projectPath }))
    if (body.meta) return c.json(await updateSkillMeta(key, body.meta, { projectPath }))
    if (body.body !== undefined) return c.json(await updateSkillBody(key, body.body, { projectPath }))
    throw new AppError('VALIDATION_ERROR', '需要 meta、body 或 raw 之一', 400)
  })

  app.put('/api/v1/skills/:key/classification', async (c) => {
    const body = await readBody(c.req.raw, ClassificationPatchBodySchema)
    const projectPath = c.req.query('projectPath') || undefined
    return c.json(await setSkillClassification(c.req.param('key'), body, { projectPath }))
  })

  app.delete('/api/v1/skills/:key/classification', async (c) => {
    const projectPath = c.req.query('projectPath') || undefined
    const cleared = await clearSkillClassification(c.req.param('key'), { projectPath })
    return c.json({ cleared })
  })

  app.get('/api/v1/skills/:key/files', async (c) => {
    const url = new URL(c.req.url)
    const relative = requireQuery(url, 'path')
    return c.json(
      await readSkillTextFile(c.req.param('key'), relative, { projectPath: url.searchParams.get('projectPath') || undefined })
    )
  })

  app.put('/api/v1/skills/:key/files', async (c) => {
    const body = await readBody(c.req.raw, WriteSkillFileBodySchema)
    return c.json(
      await writeSkillTextFile(c.req.param('key'), body.path, body.content, {
        projectPath: c.req.query('projectPath') || undefined
      })
    )
  })

  app.post('/api/v1/skills', async (c) => {
    const body = await readBody(c.req.raw, CreateSkillBodySchema)
    return c.json(await createSkillWithActivation(body))
  })

  app.get('/api/v1/skills/:key/validate', async (c) => {
    const projectPath = c.req.query('projectPath') || undefined
    return c.json(await validateSkill(c.req.param('key'), { projectPath }))
  })

  app.post('/api/v1/skills/:key/files', async (c) => {
    const body = await readBody(c.req.raw, CreateSkillFileBodySchema)
    return c.json(
      await createSkillTextFile(c.req.param('key'), body.path, body.content ?? '', {
        projectPath: c.req.query('projectPath') || undefined
      })
    )
  })

  app.delete('/api/v1/skills/:key/files', async (c) => {
    const url = new URL(c.req.url)
    await requireConfirm(c.req.raw, url, '删除技能文件需要 confirm=true')
    const relative = requireQuery(url, 'path')
    return c.json(
      await deleteSkillTextFile(c.req.param('key'), relative, {
        projectPath: url.searchParams.get('projectPath') || undefined
      })
    )
  })

  app.delete('/api/v1/skills/:key', async (c) => {
    const url = new URL(c.req.url)
    await requireConfirm(c.req.raw, url, '删除技能需要 confirm=true')
    return c.json(
      await trashSkill(c.req.param('key'), { projectPath: url.searchParams.get('projectPath') || undefined })
    )
  })

  app.get('/api/v1/projects', async (c) => c.json(await listProjects()))

  app.post('/api/v1/projects', async (c) => {
    const body = await readBody(c.req.raw, CreateProjectBodySchema)
    const project = await createProjectAndPreset(body)
    requestWatcherRefresh()
    return c.json(project)
  })

  app.post('/api/v1/projects/import', async (c) => {
    const body = await readBody(c.req.raw, ImportProjectBodySchema)
    const project = await importProjectAndPreset(body)
    requestWatcherRefresh()
    return c.json(project)
  })

  app.get('/api/v1/projects/operations', async (c) => c.json(await listProjectOperations()))

  app.post('/api/v1/projects/operations/recover', async (c) => {
    const body = await readBody(c.req.raw, RecoverBodySchema, { allowEmpty: true })
    let projectId: string | undefined
    if (body.projectId) {
      const entry = await findProjectRegistration(body.projectId)
      if (!entry) return jsonError('PROJECT_NOT_FOUND', '项目不存在', 404)
      projectId = entry.id
    }
    const result = await recoverPendingProjectOperations(projectId ? { projectId } : {})
    if (result.some((item) => item.ok)) requestWatcherRefresh()
    return c.json(result)
  })

  app.get('/api/v1/projects/leftovers', async (c) => c.json(await listProjectLeftovers()))

  app.delete('/api/v1/projects/leftovers/:id', async (c) => {
    const url = new URL(c.req.url)
    await requireConfirm(c.req.raw, url, '删除保留副本需要 confirm=true')
    return c.json(await deleteProjectLeftover(c.req.param('id'), true))
  })

  app.post('/api/v1/projects/:id/move/preview', async (c) => {
    const body = await readBody(c.req.raw, MovePreviewBodySchema)
    return c.json(
      await previewProjectMove({
        projectId: c.req.param('id'),
        targetParent: body.targetParent,
        folderName: body.folderName
      })
    )
  })

  app.post('/api/v1/projects/:id/move', async (c) => {
    const url = new URL(c.req.url)
    const body = await readBody(c.req.raw, MoveBodySchema)
    requireBodyConfirm(body, url, '移动项目需要 confirm=true')
    const result = await moveProject(
      {
        projectId: c.req.param('id'),
        targetParent: body.targetParent,
        folderName: body.folderName
      },
      { sync: body.sync !== false }
    )
    requestWatcherRefresh()
    return c.json(result)
  })

  app.post('/api/v1/projects/:id/relocate/preview', async (c) => {
    const body = await readBody(c.req.raw, RelocatePreviewBodySchema)
    return c.json(
      await previewProjectRelocate({
        projectId: c.req.param('id'),
        path: body.path
      })
    )
  })

  app.post('/api/v1/projects/:id/relocate', async (c) => {
    const url = new URL(c.req.url)
    const body = await readBody(c.req.raw, RelocateBodySchema)
    requireBodyConfirm(body, url, '重新定位项目需要 confirm=true')
    const result = await relocateProject(
      { projectId: c.req.param('id'), path: body.path },
      { sync: body.sync !== false }
    )
    requestWatcherRefresh()
    return c.json(result)
  })

  app.post('/api/v1/projects/:id/clean/preview', async (c) =>
    c.json(await previewProjectCleanup(c.req.param('id')))
  )

  app.post('/api/v1/projects/:id/clean', async (c) => {
    const url = new URL(c.req.url)
    const body = await readBody(c.req.raw, CleanBodySchema, { allowEmpty: true })
    requireBodyConfirm(body, url, '清理羽书痕迹需要 confirm=true')
    const result = await cleanProjectTraces(c.req.param('id'))
    requestWatcherRefresh()
    return c.json(result)
  })

  app.get('/api/v1/projects/:id', async (c) => {
    const project = await getProject(c.req.param('id'))
    if (!project) return jsonError('PROJECT_NOT_FOUND', '项目不存在', 404)
    return c.json(project)
  })

  app.get('/api/v1/projects/:id/overview', async (c) => c.json(await getProjectOverview(c.req.param('id'))))

  app.patch('/api/v1/projects/:id', async (c) => {
    const body = await readJsonObject(c.req.raw)
    return c.json(await setProjectSettings(c.req.param('id'), body))
  })

  app.delete('/api/v1/projects/:id', async (c) => {
    const url = new URL(c.req.url)
    await requireConfirm(c.req.raw, url, '移除项目需要 confirm=true')
    const result = await removeProject(c.req.param('id'), url.searchParams.get('deleteMetadata') === 'true')
    if (!result.removed) return jsonError('PROJECT_NOT_FOUND', '项目不存在或已被移除', 404)
    requestWatcherRefresh()
    return c.json(result)
  })

  app.get('/api/v1/projects/:id/intro', async (c) => c.json(await getProjectIntroData(c.req.param('id'))))

  app.put('/api/v1/projects/:id/intro', async (c) => {
    const body = await readJsonObject(c.req.raw)
    return c.json(await setProjectIntro(c.req.param('id'), body))
  })

  app.post('/api/v1/projects/:id/intro/validate', async (c) => {
    const body = await readJsonObject(c.req.raw)
    return c.json(validateIntro(body))
  })

  app.get('/api/v1/intro/template', (c) => c.json(emptyIntro('项目名')))

  app.get('/api/v1/projects/:id/skills', async (c) => {
    const result = await scanProjectSkills(c.req.param('id'))
    return c.json({
      project: result.project,
      skills: result.skills,
      sources: result.sources,
      registryPlugins: result.registryPlugins,
      opencodeError: result.opencodeError
    })
  })

  app.put('/api/v1/projects/:id/skills', async (c) => {
    const body = await readBody(c.req.raw, SetProjectSkillsBodySchema)
    return c.json(await setProjectActiveSkills(c.req.param('id'), body))
  })

  app.post('/api/v1/projects/:id/skills/preset', async (c) => {
    const project = await getProject(c.req.param('id'))
    if (!project) return jsonError('PROJECT_NOT_FOUND', '项目不存在', 404)
    return c.json(await applyProjectTypePreset(project.id))
  })

  app.post('/api/v1/projects/:id/skills/sync', async (c) => c.json(await syncProject(c.req.param('id'))))
  app.get('/api/v1/projects/:id/skills/preview', async (c) => c.json(await previewProject(c.req.param('id'))))

  app.post('/api/v1/projects/:id/skills/verify', async (c) => {
    const url = new URL(c.req.url)
    const options = await readVerifyOptions(c.req.raw, url)
    return c.json(await verifyProject(c.req.param('id'), options))
  })

  app.get('/api/v1/usage', async (c) => {
    const url = new URL(c.req.url)
    const daysRaw = url.searchParams.get('days')
    const days = daysRaw === null ? 0 : Number(daysRaw)
    return c.json(
      await getUsageOverview({
        days: Number.isFinite(days) ? Math.max(0, Math.floor(days)) : 0,
        projectId: url.searchParams.get('projectId') ?? undefined,
        skillId: url.searchParams.get('skillId') ?? undefined,
        force: url.searchParams.get('force') === 'true'
      })
    )
  })

  app.get('/api/v1/usage/skills/:id', async (c) => {
    const url = new URL(c.req.url)
    const daysRaw = url.searchParams.get('days')
    const days = daysRaw === null ? 0 : Number(daysRaw)
    return c.json(
      await getSkillUsage(c.req.param('id'), {
        days: Number.isFinite(days) ? Math.max(0, Math.floor(days)) : 0,
        projectId: url.searchParams.get('projectId') ?? undefined,
        force: url.searchParams.get('force') === 'true'
      })
    )
  })

  app.post('/api/v1/usage/refresh', async (c) => c.json(await refreshUsageWorker()))

  app.get('/api/v1/usage/status', async (c) => {
    const persisted = await getUsageStatus()
    const current = getUsageScanState()
    return c.json({ ...persisted, running: current.running, progress: current.progress, error: persisted.error ?? current.lastError })
  })

  app.post('/api/v1/usage/scan', async (c) => {
    const body = await readBody(c.req.raw, UsageScanBodySchema, { allowEmpty: true })
    return c.json(await startUsageScan(body))
  })

  app.delete('/api/v1/usage/history', async (c) => {
    const url = new URL(c.req.url)
    await requireConfirm(c.req.raw, url, '清除用量历史需要 confirm=true')
    await clearUsageHistory()
    return c.json({ removed: true })
  })

  app.get('/api/v1/db/info', async (c) => c.json(await getDatabaseInfo()))
  app.post('/api/v1/db/backup', async (c) => c.json(await backupDatabase()))
  app.post('/api/v1/db/check', async (c) => c.json(await checkDatabase()))
  app.post('/api/v1/db/vacuum', async (c) => c.json(await vacuumDatabase()))

  app.get('/api/v1/skill-backups', async (c) => c.json(await listSkillBackups()))

  app.post('/api/v1/skill-backups', async (c) => {
    const body = await readBody(c.req.raw, SkillBackupCreateBodySchema)
    return c.json(await createSkillBackup(body))
  })

  app.get('/api/v1/skill-backups/:id', async (c) => {
    const backup = await getSkillBackup(c.req.param('id'))
    if (!backup) return jsonError('BACKUP_NOT_FOUND', '备份不存在', 404)
    return c.json(backup)
  })

  app.post('/api/v1/skill-backups/import', async (c) => {
    const body = await readBody(c.req.raw, SkillBackupImportBodySchema)
    return c.json(await importSkillBackup(body))
  })

  app.post('/api/v1/skill-backups/:id/export', async (c) => {
    const body = await readBody(c.req.raw, SkillBackupExportBodySchema)
    const target = await exportSkillBackup(c.req.param('id'), body.targetPath, {
      overwrite: body.overwrite === true
    })
    return c.json({ path: target })
  })

  app.post('/api/v1/skill-backups/:id/restore', async (c) => {
    const body = await readBody(c.req.raw, SkillBackupRestoreBodySchema)
    return c.json(await restoreSkillBackup({ ...body, backupId: c.req.param('id') }))
  })

  app.delete('/api/v1/skill-backups/:id', async (c) => {
    const url = new URL(c.req.url)
    await requireConfirm(c.req.raw, url, '删除备份需要 confirm=true')
    await deleteSkillBackup(c.req.param('id'))
    return c.json({ removed: true })
  })

  app.get('/api/v1/settings', async (c) => c.json(maskConfig(await loadAppConfig())))

  app.patch('/api/v1/settings', async (c) => {
    const body = await readJsonObject(c.req.raw)
    if (Object.prototype.hasOwnProperty.call(body, 'api')) {
      throw new AppError(
        'VALIDATION_ERROR',
        'REST API 不支持修改 api 设置（包括 token、端口与启用状态），请使用桌面应用设置页',
        400
      )
    }
    const parsed = ApiSettingsPatchSchema.safeParse(body)
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', formatZodError(parsed.error), 400, parsed.error.issues)
    }
    if (parsed.data.injection !== undefined) await ensureInjectionMigrated()
    const before = await loadAppConfig()
    const next = await updateAppConfig(parsed.data)
    if (JSON.stringify(before.scanner.extraSources) !== JSON.stringify(next.scanner.extraSources)) {
      requestWatcherRefresh()
    }
    if (JSON.stringify(before.injection) !== JSON.stringify(next.injection)) {
      await reconcileInjectionSetup()
    }
    return c.json(maskConfig(next))
  })

  app.get('/api/v1/injection/status', async (c) => c.json(await getInjectionStatus()))

  app.post('/api/v1/injection/repair', async (c) => {
    const result = await repairInjectionSetup()
    requestWatcherRefresh()
    return c.json({ ...(await getInjectionStatus()), migration: result.migration })
  })

  app.post('/api/v1/injection/sync', async (c) => {
    const result = await repairInjectionSetup()
    return c.json({ ...(await getInjectionStatus()), migration: result.migration })
  })

  app.post('/api/v1/injection/restart-opencode', async (c) => {
    const url = new URL(c.req.url)
    await requireConfirm(c.req.raw, url, '重启 OpenCode 服务会中断所有共享会话和运行中任务，需要 confirm=true')
    return c.json(await restartOpencodeForInjection())
  })

  app.post('/api/v1/injection/remove-plugin', async (c) => {
    const url = new URL(c.req.url)
    await requireConfirm(c.req.raw, url, '停用并移除注入插件需要 confirm=true')
    return c.json(await removePluginAndDisable())
  })

  app.get('/api/v1/default-skills', async (c) => {
    const config = await loadAppConfig()
    return c.json({ enabled: config.injection.enabled, defaultSkillIds: config.injection.defaultSkillIds })
  })

  app.put('/api/v1/default-skills', async (c) => {
    const body = await readBody(c.req.raw, DefaultSkillsPutBodySchema)
    const config = await setDefaultSkillIds(body.defaultSkillIds)
    return c.json({ enabled: config.injection.enabled, defaultSkillIds: config.injection.defaultSkillIds })
  })

  app.get('/api/v1/opencode/status', async (c) => c.json(await getOpencodeStatus()))

  return app
}

// ---------------------------------------------------------------------------
// 生命周期（启动/停止/重启串行化）
// ---------------------------------------------------------------------------

function enqueueLifecycle<T>(task: () => Promise<T>): Promise<T> {
  const run = lifecycleQueue.then(task, task)
  lifecycleQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function closeServer(active: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!active.listening) {
      resolve()
      return
    }
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    active.close(() => done())
    const withConnections = active as unknown as { closeIdleConnections?: () => void }
    withConnections.closeIdleConnections?.()
  })
}

function listenOnPort(app: Hono, port: number): Promise<Server> {
  return new Promise<Server>((resolve, reject) => {
    let settled = false
    const httpServer = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => {
      if (settled) return
      settled = true
      resolve(httpServer as unknown as Server)
    })
    httpServer.on('error', (error: Error) => {
      if (!settled) {
        settled = true
        reject(error)
        return
      }
      logError('本地 API 服务器错误', error)
    })
  })
}

async function startInternal(): Promise<{ port: number; url: string } | null> {
  const config = await loadAppConfig()
  if (!config.api.enabled) return null
  if (server && currentPort) return { port: currentPort, url: `http://127.0.0.1:${currentPort}` }
  const app = await createApp()
  const preferred = config.api.port
  for (let offset = 0; offset < 12; offset += 1) {
    const port = preferred + offset
    let httpServer: Server
    try {
      httpServer = await listenOnPort(app, port)
    } catch {
      // 端口被占用：仅在绑定失败时尝试下一个端口
      continue
    }
    if (port !== preferred) {
      try {
        await updateAppConfig({ api: { port } })
      } catch (error) {
        await closeServer(httpServer)
        const message = `本地 API 回退端口 ${port} 写入配置失败：${errorMessage(error)}`
        logError(message, error)
        throw new AppError('API_START_FAILED', message, 500)
      }
    }
    server = httpServer
    currentPort = port
    return { port, url: `http://127.0.0.1:${port}` }
  }
  const message = `本地 API 启动失败：端口 ${preferred}-${preferred + 11} 均被占用`
  logError(message)
  throw new AppError('API_START_FAILED', message, 500)
}

async function stopInternal(): Promise<void> {
  const active = server
  server = undefined
  currentPort = undefined
  if (active) await closeServer(active)
}

export function getApiServerInfo(): { port?: number; url?: string } {
  return currentPort ? { port: currentPort, url: `http://127.0.0.1:${currentPort}` } : {}
}

export function startApiServer(): Promise<{ port: number; url: string } | null> {
  return enqueueLifecycle(() => startInternal())
}

export function stopApiServer(): Promise<void> {
  return enqueueLifecycle(() => stopInternal())
}

export function restartApiServer(): Promise<{ port: number; url: string } | null> {
  return enqueueLifecycle(async () => {
    await stopInternal()
    return startInternal()
  })
}

// ---------------------------------------------------------------------------
// OpenAPI
// ---------------------------------------------------------------------------

export function buildOpenApiDocument(port?: number): Record<string, unknown> {
  const serverPort = port ?? currentPort
  const errorResponse = {
    description: '错误响应',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }
  }
  const ok = (description: string, schema?: Record<string, unknown>): Record<string, unknown> => ({
    description,
    ...(schema ? { content: { 'application/json': { schema } } } : {})
  })
  const ref = (name: string): Record<string, unknown> => ({ $ref: `#/components/schemas/${name}` })
  const param = (name: string): Record<string, unknown> => ({ $ref: `#/components/parameters/${name}` })
  const responseRef = (name: string): Record<string, unknown> => ({ $ref: `#/components/responses/${name}` })
  const jsonBody = (schema: Record<string, unknown>, required = true): Record<string, unknown> => ({
    required,
    content: { 'application/json': { schema } }
  })
  const obj = (
    properties: Record<string, unknown>,
    required: string[] = [],
    extra: Record<string, unknown> = {}
  ): Record<string, unknown> => ({
    type: 'object',
    ...(required.length ? { required } : {}),
    properties,
    ...extra
  })
  const arr = (items: Record<string, unknown>): Record<string, unknown> => ({ type: 'array', items })
  const str: Record<string, unknown> = { type: 'string' }
  const bool: Record<string, unknown> = { type: 'boolean' }

  const protectedOperation = (spec: {
    summary: string
    description?: string
    parameters?: Record<string, unknown>[]
    requestBody?: Record<string, unknown>
    responses?: Record<string, unknown>
  }): Record<string, unknown> => ({
    summary: spec.summary,
    ...(spec.description ? { description: spec.description } : {}),
    security: [{ bearerAuth: [] }],
    ...(spec.parameters?.length ? { parameters: spec.parameters } : {}),
    ...(spec.requestBody ? { requestBody: spec.requestBody } : {}),
    responses: {
      '200': ok('成功'),
      '400': responseRef('BadRequest'),
      '401': responseRef('Unauthorized'),
      '403': responseRef('OriginForbidden'),
      ...(spec.responses ?? {}),
      '500': responseRef('InternalError')
    }
  })

  const publicOperation = (spec: {
    summary: string
    description?: string
    responses?: Record<string, unknown>
  }): Record<string, unknown> => ({
    summary: spec.summary,
    ...(spec.description ? { description: spec.description } : {}),
    security: [],
    responses: {
      '200': ok('成功'),
      ...(spec.responses ?? {})
    }
  })

  const confirmParams = [param('ConfirmQuery'), param('YesQuery')]
  const confirmBody = jsonBody(ref('ConfirmBody'), false)
  const pathId = [param('ProjectIdPath')]
  const skillKey = [param('SkillKeyPath')]

  const paths: Record<string, unknown> = {
    '/health': {
      get: publicOperation({
        summary: '健康检查',
        description: '公开端点，无需 Bearer token。',
        responses: { '200': ok('服务正常', ref('Health')) }
      })
    },
    '/openapi.json': {
      get: publicOperation({
        summary: 'OpenAPI 文档（公开）',
        description: '公开端点，无需 Bearer token。',
        responses: { '200': ok('OpenAPI 3.1 文档', { type: 'object' }) }
      })
    },
    '/api/v1/openapi.json': {
      get: protectedOperation({
        summary: 'OpenAPI 文档（需要 Bearer token）',
        description: '/api/v1/* 受认证保护，因此该端点同样需要 Bearer token；公开文档请使用 /openapi.json。',
        responses: { '200': ok('OpenAPI 3.1 文档', { type: 'object' }) }
      })
    },
    '/api/v1/skills': {
      get: protectedOperation({
        summary: '扫描技能',
        description: '传入 projectPath 时扫描该项目技能，否则扫描全局/内置技能。',
        parameters: [param('ProjectPathQuery')],
        responses: {
          '200': ok(
            '技能扫描结果',
            obj(
              {
                skills: arr(ref('SkillSummary')),
                sources: arr(obj({})),
                registryPlugins: arr(ref('RegistryPluginSummary')),
                opencodeError: str
              },
              ['skills', 'sources']
            )
          )
        }
      }),
      post: protectedOperation({
        summary: '创建技能',
        description: '创建 SKILL.md 与附属文本文件；项目技能默认加入激活列表并同步注入配置。',
        requestBody: jsonBody(ref('CreateSkillRequest')),
        responses: { '200': ok('创建结果', ref('CreateSkillResult')) }
      })
    },
    '/api/v1/skills/{key}': {
      get: protectedOperation({
        summary: '读取技能详情',
        parameters: [...skillKey, param('ProjectPathQuery')],
        responses: { '200': ok('技能详情', ref('SkillDetail')) }
      }),
      patch: protectedOperation({
        summary: '更新技能',
        description: '可更新 meta、body 或 raw 之一；修改前备份。',
        parameters: [...skillKey, param('ProjectPathQuery')],
        requestBody: jsonBody(ref('UpdateSkillRequest')),
        responses: { '200': ok('更新后的技能摘要', ref('SkillSummary')) }
      }),
      delete: protectedOperation({
        summary: '把技能移入回收站',
        description: '需要 confirm=true 或 yes=true（query 或 JSON body）；删除前自动备份。',
        parameters: [...skillKey, param('ProjectPathQuery'), ...confirmParams],
        requestBody: confirmBody,
        responses: { '200': ok('移入回收站结果', obj({ trashPath: str })) }
      })
    },
    '/api/v1/skills/{key}/classification': {
      put: protectedOperation({
        summary: '写入技能分级与标签',
        description: '局部更新 tier/domains/scenarios，来源标记为人工修改；不写 SKILL.md',
        parameters: [...skillKey, param('ProjectPathQuery')],
        requestBody: jsonBody(ref('SkillClassificationRequest')),
        responses: { '200': ok('更新后的分类', ref('SkillClassification')) }
      }),
      delete: protectedOperation({
        summary: '清除技能分级与标签',
        description: '清除本地分类记录，不改技能文件',
        parameters: [...skillKey, param('ProjectPathQuery')],
        responses: { '200': ok('清除结果', obj({ cleared: bool }, ['cleared'])) }
      })
    },
    '/api/v1/skills/{key}/validate': {
      get: protectedOperation({
        summary: '静态检查技能',
        description: '只做静态检查，不执行脚本。',
        parameters: [...skillKey, param('ProjectPathQuery')],
        responses: { '200': ok('检查结果', ref('SkillValidationResult')) }
      })
    },
    '/api/v1/skills/{key}/files': {
      get: protectedOperation({
        summary: '读取技能附属文本文件',
        parameters: [...skillKey, param('FilePathQuery'), param('ProjectPathQuery')],
        responses: { '200': ok('文件内容', ref('SkillFileContent')) }
      }),
      put: protectedOperation({
        summary: '写入技能附属文本文件',
        description: '覆盖前备份；不修改 SKILL.md 正文（请用 PATCH /skills/{key}）。',
        parameters: [...skillKey, param('ProjectPathQuery')],
        requestBody: jsonBody(ref('WriteSkillFileRequest')),
        responses: { '200': ok('写入结果', obj({ path: str, size: { type: 'integer' } })) }
      }),
      post: protectedOperation({
        summary: '新建技能附属文本文件',
        parameters: [...skillKey, param('ProjectPathQuery')],
        requestBody: jsonBody(ref('CreateSkillFileRequest')),
        responses: { '200': ok('创建结果', obj({ path: str })) }
      }),
      delete: protectedOperation({
        summary: '删除技能附属文本文件',
        description: '需要 confirm=true 或 yes=true（query 或 JSON body）。',
        parameters: [...skillKey, param('FilePathQuery'), param('ProjectPathQuery'), ...confirmParams],
        requestBody: confirmBody,
        responses: { '200': ok('删除结果', obj({ trashPath: str, removed: bool })) }
      })
    },
    '/api/v1/projects': {
      get: protectedOperation({
        summary: '项目列表',
        responses: { '200': ok('项目摘要列表', arr(ref('ProjectSummary'))) }
      }),
      post: protectedOperation({
        summary: '创建项目（parentDir 可省略以使用默认根目录）',
        requestBody: jsonBody(ref('CreateProjectRequest')),
        responses: { '200': ok('创建的项目', ref('Project')) }
      })
    },
    '/api/v1/projects/import': {
      post: protectedOperation({
        summary: '导入现有文件夹为项目',
        requestBody: jsonBody(ref('ImportProjectRequest')),
        responses: { '200': ok('导入的项目', ref('Project')) }
      })
    },
    '/api/v1/projects/operations': {
      get: protectedOperation({
        summary: '未完成/待恢复项目操作',
        responses: { '200': ok('待恢复操作列表', arr(ref('ProjectOperationRecord'))) }
      })
    },
    '/api/v1/projects/operations/recover': {
      post: protectedOperation({
        summary: '恢复未完成项目操作',
        description: '可传 projectId 仅恢复指定项目；省略请求体或 projectId 时恢复所有待恢复操作。',
        requestBody: jsonBody(ref('ProjectRecoverRequest'), false),
        responses: { '200': ok('恢复结果列表', arr(ref('RecoveryResult'))) }
      })
    },
    '/api/v1/projects/leftovers': {
      get: protectedOperation({
        summary: '跨盘迁移保留副本列表',
        responses: { '200': ok('保留副本列表', arr(ref('ProjectLeftover'))) }
      })
    },
    '/api/v1/projects/leftovers/{id}': {
      delete: protectedOperation({
        summary: '永久删除跨盘迁移保留副本',
        description: '需要 confirm=true 或 yes=true（query 或 JSON body）；永久删除，不进回收站。',
        parameters: [param('IdPath'), ...confirmParams],
        requestBody: confirmBody,
        responses: { '200': ok('删除结果', obj({ removed: bool, alreadyMissing: bool })) }
      })
    },
    '/api/v1/projects/{id}/move/preview': {
      post: protectedOperation({
        summary: '预检移动/重命名项目目录',
        description: '只读预检，不修改文件。',
        parameters: pathId,
        requestBody: jsonBody(ref('ProjectMovePreviewRequest')),
        responses: { '200': ok('预检结果', ref('ProjectMovePreview')) }
      })
    },
    '/api/v1/projects/{id}/move': {
      post: protectedOperation({
        summary: '移动/重命名项目目录',
        description: '支持同卷与跨盘；需要 confirm=true 或 yes=true（JSON body 或 query）。',
        parameters: [...pathId, ...confirmParams],
        requestBody: jsonBody(ref('ProjectMoveRequest')),
        responses: {
          '200': ok('移动结果', ref('ProjectMoveResult')),
          '404': responseRef('NotFound'),
          '409': responseRef('Conflict')
        }
      })
    },
    '/api/v1/projects/{id}/relocate/preview': {
      post: protectedOperation({
        summary: '预检重新定位项目',
        description: '只读预检，不移动文件。',
        parameters: pathId,
        requestBody: jsonBody(ref('ProjectRelocatePreviewRequest')),
        responses: { '200': ok('预检结果', ref('ProjectRelocatePreview')) }
      })
    },
    '/api/v1/projects/{id}/relocate': {
      post: protectedOperation({
        summary: '重新定位路径丢失项目',
        description: '不移动文件；需要 confirm=true 或 yes=true（JSON body 或 query）。',
        parameters: [...pathId, ...confirmParams],
        requestBody: jsonBody(ref('ProjectRelocateRequest')),
        responses: {
          '200': ok('重新定位结果', ref('ProjectRelocateResult')),
          '404': responseRef('NotFound'),
          '409': responseRef('Conflict')
        }
      })
    },
    '/api/v1/projects/{id}/clean/preview': {
      post: protectedOperation({
        summary: '预览移除并清理羽书痕迹',
        description: '只读预览，不修改文件。',
        parameters: pathId,
        responses: { '200': ok('清理预览', ref('ProjectCleanupPreview')) }
      })
    },
    '/api/v1/projects/{id}/clean': {
      post: protectedOperation({
        summary: '清理托管 OpenCode 配置与元数据并移除项目',
        description: '需要 confirm=true 或 yes=true（JSON body 或 query）；保留源码、.opencode/skills、用量历史与技能备份。',
        parameters: [...pathId, ...confirmParams],
        requestBody: jsonBody(ref('ProjectCleanupRequest'), false),
        responses: {
          '200': ok('清理结果', ref('ProjectCleanupResult')),
          '404': responseRef('NotFound'),
          '409': responseRef('Conflict')
        }
      })
    },
    '/api/v1/projects/{id}': {
      get: protectedOperation({
        summary: '读取项目',
        parameters: pathId,
        responses: { '200': ok('项目', ref('Project')), '404': responseRef('NotFound') }
      }),
      patch: protectedOperation({
        summary: '更新项目设置（白名单字段；支持 name + syncIntroTitle）',
        description: '只接受白名单字段：name、syncIntroTitle、projectType、includeBuiltins、strictSkills、syncEnabled、injectIntro。',
        parameters: pathId,
        requestBody: jsonBody(ref('ProjectSettingsPatch')),
        responses: { '200': ok('更新后的项目', ref('Project')), '404': responseRef('NotFound') }
      }),
      delete: protectedOperation({
        summary: '从羽书移除项目',
        description: '需要 confirm=true 或 yes=true（query 或 JSON body）；legacy deleteMetadata=true 走清理流程。默认只移除注册信息。',
        parameters: [...pathId, param('DeleteMetadataQuery'), ...confirmParams],
        requestBody: confirmBody,
        responses: { '200': ok('移除结果', ref('ProjectRemoveResult')), '404': responseRef('NotFound') }
      })
    },
    '/api/v1/projects/{id}/overview': {
      get: protectedOperation({
        summary: '项目首页数据',
        parameters: pathId,
        responses: { '200': ok('项目概览', ref('ProjectOverview')), '404': responseRef('NotFound') }
      })
    },
    '/api/v1/projects/{id}/intro': {
      get: protectedOperation({
        summary: '读取项目介绍',
        parameters: pathId,
        responses: { '200': ok('项目介绍数据', ref('ProjectIntroData')), '404': responseRef('NotFound') }
      }),
      put: protectedOperation({
        summary: '写入项目介绍并生成 PROJECT.md',
        parameters: pathId,
        requestBody: jsonBody(ref('ProjectIntro')),
        responses: { '200': ok('写入后的项目介绍', ref('ProjectIntro')), '404': responseRef('NotFound') }
      })
    },
    '/api/v1/projects/{id}/intro/validate': {
      post: protectedOperation({
        summary: '只校验项目介绍 JSON，不写入',
        parameters: pathId,
        requestBody: jsonBody(ref('ProjectIntro')),
        responses: { '200': ok('校验结果', ref('IntroValidationResult')) }
      })
    },
    '/api/v1/intro/template': {
      get: protectedOperation({
        summary: '项目介绍空模板',
        responses: { '200': ok('空白模板', ref('ProjectIntro')) }
      })
    },
    '/api/v1/projects/{id}/skills': {
      get: protectedOperation({
        summary: '项目可用技能',
        description: '返回项目技能、来源与 OpenCode 查询失败原因。',
        parameters: pathId,
        responses: {
          '200': ok(
            '项目技能扫描结果',
            obj(
              {
                project: ref('Project'),
                skills: arr(ref('SkillSummary')),
                sources: arr(obj({})),
                registryPlugins: arr(ref('RegistryPluginSummary')),
                opencodeError: str
              },
              ['project', 'skills', 'sources']
            )
          ),
          '404': responseRef('NotFound')
        }
      }),
      put: protectedOperation({
        summary: '设置项目激活技能',
        description: 'activeSkillIds 必须是字符串数组（可为空数组，但元素不能为空字符串）；sync 可选 boolean。',
        parameters: pathId,
        requestBody: jsonBody(ref('SetProjectSkillsRequest')),
        responses: { '200': ok('更新后的项目', ref('Project')), '404': responseRef('NotFound') }
      })
    },
    '/api/v1/projects/{id}/skills/preset': {
      post: protectedOperation({
        summary: '按项目类型应用预设激活技能',
        parameters: pathId,
        responses: { '200': ok('更新后的项目', ref('Project')), '404': responseRef('NotFound') }
      })
    },
    '/api/v1/projects/{id}/skills/sync': {
      post: protectedOperation({
        summary: '同步到 OpenCode',
        parameters: pathId,
        responses: { '200': ok('同步状态', ref('ActivationStatus')), '404': responseRef('NotFound') }
      })
    },
    '/api/v1/projects/{id}/skills/preview': {
      get: protectedOperation({
        summary: '预览 OpenCode 配置 diff',
        parameters: pathId,
        responses: { '200': ok('配置预览', ref('ProjectConfigPreview')), '404': responseRef('NotFound') }
      })
    },
    '/api/v1/projects/{id}/skills/verify': {
      post: protectedOperation({
        summary: '验证 OpenCode 策略',
        description:
          '默认仅做静态策略检查，不调用模型。仅当显式传 deep=true（body 或 query）时才调用免费模型列出真实可见技能（会创建 OpenCode 会话）；model 可选，省略时使用 WRIT_VERIFY_MODEL 或内置默认。',
        parameters: [...pathId, param('VerifyDeepQuery'), param('VerifyModelQuery')],
        requestBody: jsonBody(ref('VerifyProjectRequest'), false),
        responses: { '200': ok('验证状态', ref('ActivationStatus')), '404': responseRef('NotFound') }
      })
    },
    '/api/v1/usage': {
      get: protectedOperation({
        summary: '技能用量概览',
        parameters: [param('DaysQuery'), param('ProjectIdQuery'), param('SkillIdQuery'), param('ForceQuery')],
        responses: { '200': ok('用量概览', ref('UsageOverview')) }
      })
    },
    '/api/v1/usage/skills/{id}': {
      get: protectedOperation({
        summary: '单个技能的调用与文件用量',
        parameters: [param('IdPath'), param('DaysQuery'), param('ProjectIdQuery'), param('ForceQuery')],
        responses: { '200': ok('技能用量', ref('SkillUsageResult')) }
      })
    },
    '/api/v1/usage/refresh': {
      post: protectedOperation({
        summary: '同步刷新用量索引',
        responses: { '200': ok('用量概览', ref('UsageOverview')) }
      })
    },
    '/api/v1/usage/status': {
      get: protectedOperation({
        summary: '用量索引状态',
        responses: { '200': ok('用量索引状态', ref('UsageDbStatus')) }
      })
    },
    '/api/v1/usage/scan': {
      post: protectedOperation({
        summary: '后台增量或重建扫描用量索引',
        description: '请求体可省略；格式错误的 JSON/数组/非法字段返回 400 VALIDATION_ERROR，不会静默当作空对象。',
        requestBody: jsonBody(ref('UsageScanRequest'), false),
        responses: { '200': ok('扫描状态', ref('UsageScanState')) }
      })
    },
    '/api/v1/usage/history': {
      delete: protectedOperation({
        summary: '清除本地用量历史',
        description: '需要 confirm=true 或 yes=true（query 或 JSON body）；不影响 OpenCode 会话库。',
        parameters: confirmParams,
        requestBody: confirmBody,
        responses: { '200': ok('清除结果', obj({ removed: bool })) }
      })
    },
    '/api/v1/db/info': {
      get: protectedOperation({
        summary: '数据库信息',
        responses: { '200': ok('数据库信息', ref('DatabaseInfo')) }
      })
    },
    '/api/v1/db/backup': {
      post: protectedOperation({
        summary: '备份本地数据库',
        responses: { '200': ok('备份结果', obj({ path: str, size: { type: 'integer' } })) }
      })
    },
    '/api/v1/db/check': {
      post: protectedOperation({
        summary: '快速检查数据库',
        responses: { '200': ok('检查结果', obj({ ok: bool, messages: arr(str) }, ['ok', 'messages'])) }
      })
    },
    '/api/v1/db/vacuum': {
      post: protectedOperation({
        summary: '压缩数据库',
        responses: { '200': ok('压缩结果', obj({ before: { type: 'integer' }, after: { type: 'integer' } })) }
      })
    },
    '/api/v1/skill-backups': {
      get: protectedOperation({
        summary: '技能备份列表',
        responses: { '200': ok('技能备份列表', arr(ref('SkillBackupSummary'))) }
      }),
      post: protectedOperation({
        summary: '创建技能备份',
        requestBody: jsonBody(ref('SkillBackupCreateRequest')),
        responses: { '200': ok('备份摘要', ref('SkillBackupSummary')) }
      })
    },
    '/api/v1/skill-backups/import': {
      post: protectedOperation({
        summary: '导入技能备份归档',
        requestBody: jsonBody(ref('SkillBackupImportRequest')),
        responses: { '200': ok('备份摘要', ref('SkillBackupSummary')) }
      })
    },
    '/api/v1/skill-backups/{id}': {
      get: protectedOperation({
        summary: '技能备份详情',
        parameters: [param('BackupIdPath')],
        responses: { '200': ok('备份摘要', ref('SkillBackupSummary')), '404': responseRef('NotFound') }
      }),
      delete: protectedOperation({
        summary: '删除技能备份（移入回收站）',
        description: '需要 confirm=true 或 yes=true（query 或 JSON body）。',
        parameters: [param('BackupIdPath'), ...confirmParams],
        requestBody: confirmBody,
        responses: { '200': ok('删除结果', obj({ removed: bool })), '404': responseRef('NotFound') }
      })
    },
    '/api/v1/skill-backups/{id}/restore': {
      post: protectedOperation({
        summary: '恢复技能备份',
        description: 'dryRun=true 时只预览不写入；实际恢复需要 confirm=true。覆盖前自动按目标范围备份。',
        parameters: [param('BackupIdPath')],
        requestBody: jsonBody(ref('SkillBackupRestoreRequest')),
        responses: { '200': ok('恢复结果', ref('SkillBackupRestoreResult')), '404': responseRef('NotFound') }
      })
    },
    '/api/v1/skill-backups/{id}/export': {
      post: protectedOperation({
        summary: '导出技能备份为 zip',
        description: '默认拒绝覆盖已有目标；仅在 overwrite=true 时允许覆盖。',
        parameters: [param('BackupIdPath')],
        requestBody: jsonBody(ref('SkillBackupExportRequest')),
        responses: {
          '200': ok('导出结果', obj({ path: str }, ['path'])),
          '404': responseRef('NotFound'),
          '409': responseRef('Conflict')
        }
      })
    },
    '/api/v1/settings': {
      get: protectedOperation({
        summary: '读取设置（API token 打码为 ***）',
        responses: { '200': ok('设置', ref('Settings')) }
      }),
      patch: protectedOperation({
        summary: '更新设置（不含 api.*；含 projects.defaultRoot）',
        description:
          '只允许更新非 api 设置。请求体包含 api 字段（含 token/port/enabled）时返回 400 VALIDATION_ERROR；REST 不支持修改或轮换 API 设置，请在桌面应用中操作。API token 不会以 *** 写回配置。',
        requestBody: jsonBody(ref('SettingsPatch')),
        responses: { '200': ok('更新后的设置（token 打码）', ref('Settings')) }
      })
    },
    '/api/v1/injection/status': {
      get: protectedOperation({
        summary: '读取注入式技能管理状态',
        responses: { '200': ok('注入状态', ref('InjectionStatus')) }
      })
    },
    '/api/v1/injection/repair': {
      post: protectedOperation({
        summary: '完整修复注入管理：幂等迁移项目、强制重建状态文件并安装/更新插件',
        responses: { '200': ok('注入状态与迁移结果', ref('InjectionSyncResult')) }
      })
    },
    '/api/v1/injection/sync': {
      post: protectedOperation({
        summary: '同步并修复注入管理（与 repair 同义：幂等迁移、强制重建状态并安装/更新插件，可能置 restartRequired）',
        responses: { '200': ok('注入状态（含 migrationErrors/restartRequired）与 migration 明细', ref('InjectionSyncResult')) }
      })
    },
    '/api/v1/injection/restart-opencode': {
      post: protectedOperation({
        summary: '重启 OpenCode 共享服务以加载更新后的注入插件',
        description: '需要 confirm=true 或 yes=true（query 或 JSON body）。会中断共享该服务的所有 OpenCode 会话与运行中任务。',
        parameters: confirmParams,
        requestBody: confirmBody,
        responses: { '200': ok('注入状态', ref('InjectionStatus')) }
      })
    },
    '/api/v1/injection/remove-plugin': {
      post: protectedOperation({
        summary: '停用注入管理并移除羽书安装的 OpenCode 插件',
        description: '需要 confirm=true 或 yes=true（query 或 JSON body）。只移除羽书安装的插件文件，不删除其他配置。',
        parameters: confirmParams,
        requestBody: confirmBody,
        responses: { '200': ok('注入状态', ref('InjectionStatus')) }
      })
    },
    '/api/v1/default-skills': {
      get: protectedOperation({
        summary: '读取未托管项目默认注入技能集合',
        responses: { '200': ok('默认技能设置', ref('DefaultSkills')) }
      }),
      put: protectedOperation({
        summary: '设置未托管项目默认注入技能集合',
        requestBody: jsonBody(ref('DefaultSkillsPutRequest')),
        responses: { '200': ok('默认技能设置', ref('DefaultSkills')) }
      })
    },
    '/api/v1/opencode/status': {
      get: protectedOperation({
        summary: 'OpenCode 状态',
        responses: { '200': ok('OpenCode 状态', ref('OpencodeStatus')) }
      })
    }
  }

  return {
    openapi: '3.1.0',
    info: {
      title: '羽书 API',
      version: APP_VERSION,
      description:
        '羽书本机技能与项目管理接口。仅监听 127.0.0.1；/health 与 /openapi.json 公开，其余 /api/v1/*（包括 /api/v1/openapi.json）需要 Bearer token；带 Origin 头的跨域请求返回 403。错误统一为 { error: { code, message, details? } }。'
    },
    servers: [{ url: `http://127.0.0.1:${serverPort ?? 47831}` }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', description: 'Authorization: Bearer <api.token>（token 可在桌面应用设置中查看/轮换）' }
      },
      parameters: {
        ProjectIdPath: { name: 'id', in: 'path', required: true, description: '项目 ID 或登记路径', schema: str },
        SkillKeyPath: { name: 'key', in: 'path', required: true, description: '技能 key', schema: str },
        BackupIdPath: { name: 'id', in: 'path', required: true, description: '技能备份 ID', schema: str },
        IdPath: { name: 'id', in: 'path', required: true, description: '资源 ID（技能 ID 或保留副本 ID）', schema: str },
        ProjectPathQuery: { name: 'projectPath', in: 'query', required: false, description: '项目根目录路径', schema: str },
        FilePathQuery: { name: 'path', in: 'query', required: true, description: '相对技能目录的文件路径', schema: str },
        ConfirmQuery: { name: 'confirm', in: 'query', required: false, description: 'confirm=true 确认执行破坏性操作（也可在 JSON body 传 confirm:true）', schema: { type: 'string', enum: ['true'] } },
        YesQuery: { name: 'yes', in: 'query', required: false, description: 'yes=true 等价于 confirm=true', schema: { type: 'string', enum: ['true'] } },
        DeleteMetadataQuery: { name: 'deleteMetadata', in: 'query', required: false, description: 'legacy：true 时走清理羽书痕迹流程', schema: { type: 'string', enum: ['true', 'false'] } },
        DaysQuery: { name: 'days', in: 'query', required: false, description: '统计最近 N 天，0 表示全部', schema: { type: 'integer', minimum: 0, default: 0 } },
        ProjectIdQuery: { name: 'projectId', in: 'query', required: false, description: '项目 ID 或路径', schema: str },
        SkillIdQuery: { name: 'skillId', in: 'query', required: false, description: '技能 ID', schema: str },
        ForceQuery: { name: 'force', in: 'query', required: false, description: '强制刷新（true/false）', schema: { type: 'string', enum: ['true', 'false'] } },
        VerifyDeepQuery: { name: 'deep', in: 'query', required: false, description: '仅 true 时调用模型进行深度验证；默认 false 静态检查', schema: { type: 'string', enum: ['true', 'false'], default: 'false' } },
        VerifyModelQuery: { name: 'model', in: 'query', required: false, description: '深度验证模型；省略时由 core 使用 WRIT_VERIFY_MODEL 或默认模型', schema: { type: 'string', minLength: 1 } }
      },
      responses: {
        BadRequest: {
          description: '请求校验失败（VALIDATION_ERROR）、缺少确认（CONFIRM_REQUIRED）或业务参数错误',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }
        },
        Unauthorized: {
          description: '缺少或无效的 Bearer token（UNAUTHORIZED）',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }
        },
        OriginForbidden: {
          description: '请求带 Origin 头，浏览器跨域访问被拒绝（ORIGIN_FORBIDDEN）',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }
        },
        NotFound: {
          description: '资源不存在（例如 PROJECT_NOT_FOUND / SKILL_NOT_FOUND / BACKUP_NOT_FOUND）',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }
        },
        Conflict: {
          description: '状态冲突（409）',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }
        },
        InternalError: {
          description: '服务器内部错误（INTERNAL_ERROR）',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } }
        }
      },
      schemas: {
        ApiError: obj({ code: str, message: str, details: {} }, ['code', 'message']),
        ErrorResponse: obj({ error: ref('ApiError') }, ['error']),
        Health: obj({ ok: bool, name: str, version: str }, ['ok', 'name', 'version']),
        ConfirmBody: obj({ confirm: bool, yes: bool }, [], {
          additionalProperties: false,
          description: '确认执行破坏性操作；confirm:true 或 yes:true 等价。也可使用 query 参数 confirm=true / yes=true。'
        }),
        CreateProjectRequest: obj(
          {
            parentDir: str,
            name: { type: 'string', minLength: 1 },
            projectType: { type: 'string', enum: ['real', 'coursework', 'experiment', 'other'], default: 'real' },
            createReadme: bool
          },
          ['name'],
          { additionalProperties: false }
        ),
        ImportProjectRequest: obj(
          {
            path: { type: 'string', minLength: 1 },
            projectType: { type: 'string', enum: ['real', 'coursework', 'experiment', 'other'], default: 'real' },
            name: str
          },
          ['path'],
          { additionalProperties: false }
        ),
        ProjectSettingsPatch: obj(
          {
            name: str,
            syncIntroTitle: bool,
            projectType: { type: 'string', enum: ['real', 'coursework', 'experiment', 'other'] },
            includeBuiltins: bool,
            strictSkills: bool,
            syncEnabled: bool,
            injectIntro: bool
          },
          [],
          { additionalProperties: false, description: '白名单字段；syncIntroTitle 只能与 name 一起使用' }
        ),
        CreateSkillRequest: obj(
          {
            scope: { type: 'string', enum: ['global', 'project'] },
            projectPath: { type: 'string', minLength: 1 },
            id: { type: 'string', minLength: 1, pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' },
            name: { type: 'string', minLength: 1 },
            description: { type: 'string', minLength: 1 },
            body: str,
            files: { type: 'array', maxItems: 40, items: obj({ path: { type: 'string', minLength: 1 }, content: str }, ['path', 'content'], { additionalProperties: false }) },
            activate: bool,
            template: { type: 'string', enum: ['blank', 'code-review', 'docs', 'data'] },
            tier: { type: 'string', description: '1–2 字技能分级（可选）' },
            domains: { type: 'array', maxItems: 3, items: { type: 'string' } },
            scenarios: { type: 'array', items: { type: 'string', enum: [...SKILL_SCENARIOS] } }
          },
          ['scope', 'id', 'name', 'description'],
          { additionalProperties: false }
        ),
        UpdateSkillRequest: obj(
          {
            meta: obj(
              {
                name: str,
                description: str,
                autoinvoke: bool,
                license: { type: ['string', 'null'] },
                compatibility: { type: ['string', 'null'] },
                frontmatter: { type: 'object', additionalProperties: true }
              },
              [],
              { additionalProperties: false }
            ),
            body: str,
            raw: str
          },
          [],
          { additionalProperties: false, description: '至少提供 meta、body 或 raw 之一' }
        ),
        SkillClassification: obj(
          {
            tier: str,
            domains: arr(str),
            scenarios: arr({ type: 'string', enum: [...SKILL_SCENARIOS] }),
            origin: { type: 'string', enum: ['creator', 'backfill', 'manual'] },
            ruleVersion: { type: 'integer' },
            updatedAt: { type: 'integer' },
            stale: bool
          },
          ['tier', 'domains', 'scenarios', 'origin', 'ruleVersion', 'updatedAt'],
          { additionalProperties: true }
        ),
        SkillClassificationRequest: obj(
          {
            tier: { type: 'string', description: '1–2 字分级（道/法/术/器/专）' },
            domains: { type: 'array', maxItems: 3, items: { type: 'string' } },
            scenarios: { type: 'array', items: { type: 'string', enum: [...SKILL_SCENARIOS] } }
          },
          [],
          { additionalProperties: false, description: '至少提供 tier、domains、scenarios 之一' }
        ),
        WriteSkillFileRequest: obj({ path: { type: 'string', minLength: 1 }, content: str }, ['path', 'content'], { additionalProperties: false }),
        CreateSkillFileRequest: obj({ path: { type: 'string', minLength: 1 }, content: str }, ['path'], { additionalProperties: false }),
        SetProjectSkillsRequest: obj(
          {
            activeSkillIds: { type: 'array', items: { type: 'string', minLength: 1 }, description: '允许空数组，但元素不能为空字符串/空白' },
            sync: bool
          },
          ['activeSkillIds'],
          { additionalProperties: false }
        ),
        ProjectMovePreviewRequest: obj(
          { targetParent: { type: 'string', minLength: 1 }, folderName: { type: 'string', minLength: 1 } },
          ['targetParent', 'folderName'],
          { additionalProperties: false }
        ),
        ProjectMoveRequest: obj(
          {
            targetParent: { type: 'string', minLength: 1 },
            folderName: { type: 'string', minLength: 1 },
            sync: { type: 'boolean', default: true },
            confirm: bool,
            yes: bool
          },
          ['targetParent', 'folderName'],
          { additionalProperties: false }
        ),
        ProjectRelocatePreviewRequest: obj({ path: { type: 'string', minLength: 1 } }, ['path'], { additionalProperties: false }),
        ProjectRelocateRequest: obj(
          { path: { type: 'string', minLength: 1 }, sync: { type: 'boolean', default: true }, confirm: bool, yes: bool },
          ['path'],
          { additionalProperties: false }
        ),
        ProjectCleanupRequest: obj({ confirm: bool, yes: bool }, [], { additionalProperties: false }),
        ProjectRecoverRequest: obj({ projectId: { type: 'string', minLength: 1 } }, [], { additionalProperties: false }),
        VerifyProjectRequest: obj(
          {
            deep: { type: 'boolean', default: false, description: '仅 true 时调用模型' },
            model: { type: 'string', minLength: 1, description: '深度验证模型；省略时使用 WRIT_VERIFY_MODEL 或默认' }
          },
          [],
          { additionalProperties: false }
        ),
        UsageScanRequest: obj({ force: bool, rebuild: bool, dbPath: str }, [], { additionalProperties: false }),
        SkillBackupCreateRequest: obj(
          {
            scope: { type: 'string', enum: ['global', 'project'] },
            projectId: { type: 'string', minLength: 1 },
            includeCompat: bool,
            note: str,
            kind: { type: 'string', enum: ['manual', 'auto', 'pre-restore', 'pre-delete'] },
            skillKeys: { type: 'array', items: { type: 'string', minLength: 1 } }
          },
          ['scope'],
          { additionalProperties: false }
        ),
        SkillBackupImportRequest: obj({ archivePath: { type: 'string', minLength: 1 }, note: str }, ['archivePath'], { additionalProperties: false }),
        SkillBackupExportRequest: obj(
          { targetPath: { type: 'string', minLength: 1 }, overwrite: { type: 'boolean', default: false } },
          ['targetPath'],
          { additionalProperties: false }
        ),
        SkillBackupRestoreRequest: obj(
          {
            target: { type: 'string', enum: ['original', 'global', 'project'], default: 'original' },
            projectId: { type: 'string', minLength: 1 },
            conflict: { type: 'string', enum: ['skip', 'overwrite', 'rename'], default: 'skip' },
            dryRun: { type: 'boolean', default: false },
            confirm: { type: 'boolean', default: false }
          },
          [],
          { additionalProperties: false, description: 'dryRun=true 时无需 confirm；实际恢复需要 confirm=true' }
        ),
        SettingsPatch: obj(
          {
            schemaVersion: { const: 1 },
            activation: obj({ syncEnabled: bool, includeBuiltins: bool, strict: bool, injectIntro: bool }, [], { additionalProperties: false }),
            injection: obj(
              { enabled: bool, defaultSkillIds: arr({ type: 'string', minLength: 1 }) },
              [],
              { additionalProperties: false, description: '注入式技能管理设置；旧 activation 字段保留兼容' }
            ),
            backups: obj({ retentionDays: { type: 'integer', minimum: 1, maximum: 365 }, maxVersionsPerFile: { type: 'integer', minimum: 1, maximum: 200 } }, [], { additionalProperties: false }),
            ui: obj(
              {
                theme: { type: 'string', enum: ['dark', 'light'] },
                appearance: obj({}, [], { additionalProperties: true })
              },
              [],
              { additionalProperties: false }
            ),
            opencode: obj({ bin: str, mcpInstalled: bool, cliInstalled: bool }, [], { additionalProperties: false }),
            scanner: obj({ extraSources: arr(str) }, [], { additionalProperties: false }),
            projects: obj({ defaultRoot: str }, [], { additionalProperties: false }),
            usage: obj({ enabled: bool }, [], { additionalProperties: false })
          },
          [],
          {
            additionalProperties: false,
            description: '不包含 api 字段；出现 api（含 token/port/enabled）时返回 400 VALIDATION_ERROR。'
          }
        ),
        Settings: obj(
          {
            schemaVersion: { type: 'integer' },
            api: obj({ enabled: bool, port: { type: 'integer' }, token: str }, ['enabled', 'port', 'token'], { description: 'token 永远是 ***（打码），不会被写回' }),
            activation: { type: 'object', additionalProperties: true },
            injection: { type: 'object', additionalProperties: true },
            backups: { type: 'object', additionalProperties: true },
            ui: { type: 'object', additionalProperties: true },
            opencode: { type: 'object', additionalProperties: true },
            scanner: { type: 'object', additionalProperties: true },
            projects: { type: 'object', additionalProperties: true },
            usage: { type: 'object', additionalProperties: true }
          },
          ['schemaVersion', 'api']
        ),
        Project: obj(
          {
            schemaVersion: { const: 1 },
            id: str,
            name: str,
            path: str,
            projectType: { type: 'string', enum: ['real', 'coursework', 'experiment', 'other'] },
            activeSkillIds: arr(str),
            presetSkillIds: arr(str),
            includeBuiltins: bool,
            strictSkills: bool,
            syncEnabled: bool,
            injectIntro: bool,
            createdAt: str,
            updatedAt: str,
            introUpdatedAt: str
          },
          ['id', 'name', 'path', 'projectType', 'activeSkillIds'],
          { additionalProperties: true }
        ),
        ProjectSummary: {
          allOf: [
            { $ref: '#/components/schemas/Project' },
            { type: 'object', properties: { exists: bool, hasIntro: bool, introCompleteness: { type: 'number' }, syncState: { type: 'string', enum: ['synced', 'pending', 'conflict', 'disabled', 'unknown', 'error'] }, pathState: str }, additionalProperties: true }
          ]
        },
        ProjectRemoveResult: obj({ removed: bool, id: str, name: str, path: str, trashPath: str, trashPaths: arr(str) }, ['removed'], { additionalProperties: true }),
        ProjectOperationRecord: obj({ opId: str, type: { type: 'string', enum: ['move', 'relocate', 'clean'] }, projectId: str, projectName: str, phase: str, status: str, error: str }, ['opId'], { additionalProperties: true }),
        RecoveryResult: obj({ opId: str, type: str, projectId: str, ok: bool, message: str, error: str }, ['opId', 'type', 'projectId', 'ok'], { additionalProperties: true }),
        ProjectLeftover: obj({ id: str, projectId: str, projectName: str, path: str, exists: bool }, ['id', 'path'], { additionalProperties: true }),
        ProjectMovePreview: obj({ ok: bool, projectId: str, sourcePath: str, targetPath: str, volumeMode: { type: 'string', enum: ['same', 'cross'] }, issues: { type: 'array', items: { type: 'object', additionalProperties: true } } }, ['ok'], { additionalProperties: true }),
        ProjectMoveResult: obj({ project: ref('Project'), previousPath: str, newPath: str, volumeMode: str }, ['project', 'previousPath', 'newPath'], { additionalProperties: true }),
        ProjectRelocatePreview: obj({ ok: bool, projectId: str, previousPath: str, newPath: str, issues: arr(obj({})) }, ['ok'], { additionalProperties: true }),
        ProjectRelocateResult: obj({ project: ref('Project'), previousPath: str, newPath: str }, ['project', 'previousPath', 'newPath'], { additionalProperties: true }),
        ProjectCleanupPreview: obj({ ok: bool, projectId: str, projectName: str, path: str, managedPolicyCount: { type: 'integer' }, managedInstructionCount: { type: 'integer' }, metadataPaths: arr(str), issues: arr(obj({})) }, ['ok'], { additionalProperties: true }),
        ProjectCleanupResult: obj({ removed: bool, id: str, name: str, path: str, trashPath: str, trashPaths: arr(str) }, ['removed', 'id'], { additionalProperties: true }),
        ProjectOverview: obj({ project: ref('ProjectSummary'), intro: {}, availableSkills: arr(ref('SkillSummary')), activeSkillIds: arr(str), activation: ref('ActivationStatus') }, ['project', 'activeSkillIds', 'activation'], { additionalProperties: true }),
        ProjectIntro: obj({ schemaVersion: { const: 1 }, name: str, tagline: str, summary: str, updatedAt: str }, ['name'], { additionalProperties: true }),
        ProjectIntroData: obj({ intro: { oneOf: [ref('ProjectIntro'), { type: 'null' }] }, completeness: { type: 'number' }, issues: arr(obj({})) }, ['intro', 'completeness', 'issues'], { additionalProperties: true }),
        IntroValidationResult: obj({ ok: bool, issues: arr(obj({})) }, [], { additionalProperties: true }),
        SkillSummary: obj(
          {
            key: str,
            id: str,
            name: str,
            description: str,
            scope: str,
            sourceKind: { type: 'string', enum: ['file', 'builtin', 'mcp', 'plugin'] },
            ownerId: str,
            ownerLabel: str,
            provenanceConfidence: { type: 'string', enum: ['exact', 'inferred', 'unknown'] },
            available: bool,
            stale: bool,
            autoinvoke: bool,
            registered: bool,
            classification: {
              type: ['object', 'null'],
              properties: {
                tier: str,
                domains: arr(str),
                scenarios: arr(str),
                origin: { type: 'string', enum: ['creator', 'backfill', 'manual'] },
                ruleVersion: { type: 'integer' },
                updatedAt: { type: 'integer' },
                stale: bool
              },
              additionalProperties: true
            }
          },
          ['key', 'id', 'name'],
          { additionalProperties: true }
        ),
        RegistryPluginSummary: obj(
          {
            key: str,
            id: str,
            sourceType: { type: 'string', enum: ['builtin', 'package', 'local', 'sdk'] },
            target: str,
            version: str,
            localPath: str,
            features: arr(str),
            state: { type: 'string', enum: ['active', 'failed'] },
            error: str,
            skillIds: arr(str),
            available: bool,
            stale: bool
          },
          ['key', 'sourceType', 'state'],
          { additionalProperties: true }
        ),
        InjectionStatus: obj(
          {
            enabled: bool,
            pluginInstalled: bool,
            pluginCurrent: bool,
            pluginPath: str,
            pluginVersion: str,
            loadedPluginVersion: str,
            statePath: str,
            stateValid: bool,
            stateUpdatedAt: str,
            stateRevision: str,
            defaultSkillIds: arr(str),
            catalogUpdatedAt: str,
            runtimePlugin: obj(
              {
                status: { type: 'string', enum: ['active', 'failed', 'missing', 'unknown'] },
                error: str,
                checkedAt: str
              },
              ['status'],
              { additionalProperties: false }
            ),
            restartRequired: bool,
            restartReason: str,
            migrationErrors: arr(str),
            catalogSources: { type: 'object', additionalProperties: true },
            metaErrors: arr(str),
            error: str
          },
          ['enabled', 'pluginInstalled', 'pluginCurrent', 'pluginPath', 'pluginVersion', 'statePath', 'stateValid', 'defaultSkillIds', 'restartRequired'],
          { additionalProperties: true }
        ),
        InjectionMigration: obj(
          {
            migratedProjects: { type: 'number', minimum: 0 },
            cleanedPolicies: { type: 'number', minimum: 0 },
            errors: arr(
              obj(
                {
                  projectId: str,
                  projectName: str,
                  error: str
                },
                ['projectId', 'projectName', 'error'],
                { additionalProperties: false }
              )
            )
          },
          ['migratedProjects', 'cleanedPolicies', 'errors'],
          { additionalProperties: false }
        ),
        InjectionSyncResult: {
          allOf: [
            ref('InjectionStatus'),
            obj(
              {
                migration: ref('InjectionMigration')
              },
              ['migration'],
              { additionalProperties: true }
            )
          ]
        },
        DefaultSkills: obj(
          { enabled: bool, defaultSkillIds: arr(str) },
          ['enabled', 'defaultSkillIds'],
          { additionalProperties: false }
        ),
        DefaultSkillsPutRequest: obj(
          { defaultSkillIds: arr({ type: 'string', minLength: 1 }) },
          ['defaultSkillIds'],
          { additionalProperties: false }
        ),
        SkillDetail: {
          allOf: [
            { $ref: '#/components/schemas/SkillSummary' },
            { type: 'object', properties: { frontmatter: { type: 'object', additionalProperties: true }, body: str, raw: str, files: arr(obj({})) }, additionalProperties: true }
          ]
        },
        SkillValidationResult: obj({ ok: bool, skill: ref('SkillDetail'), issues: arr(obj({})), active: bool }, ['ok', 'skill', 'issues'], { additionalProperties: true }),
        SkillFileContent: obj({ path: str, content: str, encoding: { const: 'utf8' }, newline: { type: 'string', enum: ['lf', 'crlf'] }, bom: bool, readOnly: bool, size: { type: 'integer' } }, ['path', 'content'], { additionalProperties: true }),
        ActivationStatus: obj(
          {
            enabled: bool,
            targetPath: str,
            lastSyncedAt: str,
            lastVerifiedAt: str,
            state: { type: 'string', enum: ['synced', 'pending', 'conflict', 'disabled', 'unknown', 'error'] },
            message: str,
            staticIssues: arr(str),
            missingActiveSkillIds: arr(str),
            stillVisibleInactiveSkillIds: arr(str),
            unexpectedVisibleSkillIds: arr(str),
            injectedSkillIds: arr(str),
            modelVisibleSkillIds: arr(str),
            deepVerified: bool,
            deepModel: str
          },
          ['enabled', 'state'],
          { additionalProperties: true }
        ),
        ProjectConfigPreview: obj({ targetPath: str, before: str, after: str, plan: { type: 'object', additionalProperties: true } }, ['targetPath', 'before', 'after'], { additionalProperties: true }),
        CreateSkillResult: obj(
          {
            id: str,
            path: str,
            key: str,
            scope: str,
            files: arr(str),
            activation: str,
            active: bool,
            classification: { type: ['object', 'null'], additionalProperties: true }
          },
          ['id', 'path', 'activation'],
          { additionalProperties: true }
        ),
        UsageOverview: obj({ available: bool, dbPath: str, totals: { type: 'object', additionalProperties: true }, skills: arr(obj({})) }, ['available'], { additionalProperties: true }),
        SkillUsageResult: obj({ available: bool, dbPath: str, skill: {} }, ['available'], { additionalProperties: true }),
        UsageDbStatus: obj({ available: bool, appDbPath: str, events: { type: 'integer' }, fileTouches: { type: 'integer' }, skills: { type: 'integer' }, running: bool }, ['available', 'running'], { additionalProperties: true }),
        UsageScanState: obj({ running: bool, mode: str, progress: { type: 'object', additionalProperties: true }, lastError: str }, ['running'], { additionalProperties: true }),
        DatabaseInfo: obj({ path: str, size: { type: 'integer' }, schemaVersion: { type: 'integer' }, tables: arr(obj({})) }, ['path', 'size'], { additionalProperties: true }),
        SkillBackupSummary: obj({ id: str, createdAt: { type: 'integer' }, kind: str, scope: str, archivePath: str, archiveSize: { type: 'integer' }, skillCount: { type: 'integer' }, status: str }, ['id', 'scope'], { additionalProperties: true }),
        SkillBackupRestoreResult: obj({ dryRun: bool, backupId: str, targetPath: str, items: arr(obj({})), added: { type: 'integer' }, overwritten: { type: 'integer' }, skipped: { type: 'integer' }, errors: arr(str) }, ['dryRun', 'backupId', 'targetPath', 'items', 'errors'], { additionalProperties: true }),
        OpencodeStatus: obj({ installed: bool, version: str, serviceRunning: bool, serviceUrl: str, binPath: str, error: str }, ['installed', 'serviceRunning'], { additionalProperties: true })
      }
    },
    security: [{ bearerAuth: [] }],
    paths
  }
}

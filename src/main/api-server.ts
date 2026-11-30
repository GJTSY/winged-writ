import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import type { Server } from 'node:http'
import { loadAppConfig, updateAppConfig } from '../core/config.js'
import { toApiError } from '../core/errors.js'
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
  previewProject,
  refreshUsage,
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
import { getUsageScanState, startUsageScan } from './usage-service.js'
import { getProject, removeProject } from '../core/projects.js'
import {
  createSkillTextFile,
  deleteSkillTextFile,
  readSkillTextFile,
  trashSkill,
  updateSkillBody,
  updateSkillMeta,
  updateSkillRaw,
  writeSkillTextFile
} from '../core/skills.js'
import { createSkillWithActivation, validateSkill } from '../core/skill-authoring.js'
import { getSkillDetail } from '../core/scanner.js'
import { getOpencodeStatus } from '../core/opencode.js'
import type {
  AppConfig,
  CreateProjectInput,
  CreateSkillInput,
  ImportProjectInput,
  SkillBackupCreateInput,
  SkillBackupRestoreInput,
  UpdateSkillMetaInput
} from '../shared/types.js'
import { APP_VERSION } from '../shared/version.js'
import { logError } from './logger.js'
import { requestWatcherRefresh } from './watcher.js'

let server: Server | undefined
let currentPort: number | undefined

function jsonError(code: string, message: string, status = 400, details?: unknown): Response {
  return Response.json({ error: { code, message, details } }, { status })
}

async function parseBody<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T
  } catch {
    throw new Error('请求体必须是合法 JSON')
  }
}

function requireConfirm(url: URL): void {
  if (url.searchParams.get('confirm') !== 'true') {
    throw new Error('该操作需要 confirm=true')
  }
}

export function getApiServerInfo(): { port?: number; url?: string } {
  return currentPort ? { port: currentPort, url: `http://127.0.0.1:${currentPort}` } : {}
}

async function createApp(): Promise<Hono> {
  const config = await loadAppConfig()
  const app = new Hono()

  app.get('/health', (c) =>
    c.json({ ok: true, name: '羽书', version: process.env.WRIT_VERSION || APP_VERSION })
  )
  app.get('/openapi.json', (c) => c.json(openApiDocument()))

  app.use('/api/v1/*', async (c, next) => {
    if (c.req.header('origin')) return jsonError('ORIGIN_FORBIDDEN', '不允许浏览器跨域访问本地 API', 403)
    const header = c.req.header('authorization') ?? ''
    if (header !== `Bearer ${config.api.token}`) {
      return jsonError('UNAUTHORIZED', '需要有效的 Bearer token', 401)
    }
    await next()
  })

  app.onError((error, c) => {
    logError('API 请求失败', error)
    const apiError = toApiError(error)
    const status = (error as { status?: number }).status ?? 400
    return c.json({ error: apiError }, status as 400)
  })

  app.get('/api/v1/openapi.json', (c) => c.json(openApiDocument()))

  app.get('/api/v1/skills', async (c) => {
    const projectPath = c.req.query('projectPath')
    if (projectPath) {
      const result = await scanProjectSkills(projectPath)
      return c.json({ skills: result.skills, sources: result.sources, opencodeError: result.opencodeError })
    }
    return c.json(await scanAllSkills())
  })

  app.get('/api/v1/skills/:key', async (c) => {
    const projectPath = c.req.query('projectPath')
    return c.json(await getSkillDetail(c.req.param('key'), { projectPath, includeBuiltins: true, queryOpencode: true }))
  })

  app.patch('/api/v1/skills/:key', async (c) => {
    const key = c.req.param('key')
    const projectPath = c.req.query('projectPath')
    const body = await parseBody<{ meta?: UpdateSkillMetaInput; body?: string; raw?: string }>(c.req.raw)
    if (body.raw !== undefined) return c.json(await updateSkillRaw(key, body.raw, { projectPath }))
    if (body.meta) return c.json(await updateSkillMeta(key, body.meta, { projectPath }))
    if (body.body !== undefined) return c.json(await updateSkillBody(key, body.body, { projectPath }))
    throw new Error('需要 meta、body 或 raw 之一')
  })

  app.get('/api/v1/skills/:key/files', async (c) => {
    const relative = c.req.query('path')
    if (!relative) throw new Error('需要 path 查询参数')
    return c.json(
      await readSkillTextFile(c.req.param('key'), relative, { projectPath: c.req.query('projectPath') })
    )
  })

  app.put('/api/v1/skills/:key/files', async (c) => {
    const body = await parseBody<{ path: string; content: string }>(c.req.raw)
    return c.json(
      await writeSkillTextFile(c.req.param('key'), body.path, body.content, {
        projectPath: c.req.query('projectPath')
      })
    )
  })

  app.post('/api/v1/skills', async (c) => {
    const body = await parseBody<CreateSkillInput>(c.req.raw)
    return c.json(await createSkillWithActivation(body))
  })

  app.get('/api/v1/skills/:key/validate', async (c) => {
    const projectPath = c.req.query('projectPath')
    return c.json(await validateSkill(c.req.param('key'), { projectPath }))
  })

  app.post('/api/v1/skills/:key/files', async (c) => {
    const body = await parseBody<{ path: string; content?: string }>(c.req.raw)
    return c.json(
      await createSkillTextFile(c.req.param('key'), body.path, body.content ?? '', {
        projectPath: c.req.query('projectPath')
      })
    )
  })

  app.delete('/api/v1/skills/:key/files', async (c) => {
    const url = new URL(c.req.url)
    requireConfirm(url)
    const relative = url.searchParams.get('path')
    if (!relative) throw new Error('需要 path 查询参数')
    return c.json(
      await deleteSkillTextFile(c.req.param('key'), relative, { projectPath: url.searchParams.get('projectPath') ?? undefined })
    )
  })

  app.delete('/api/v1/skills/:key', async (c) => {
    const url = new URL(c.req.url)
    requireConfirm(url)
    return c.json(await trashSkill(c.req.param('key'), { projectPath: url.searchParams.get('projectPath') ?? undefined }))
  })

  app.get('/api/v1/projects', async (c) => c.json(await listProjects()))

  app.post('/api/v1/projects', async (c) => {
    const body = await parseBody<CreateProjectInput>(c.req.raw)
    const project = await createProjectAndPreset(body)
    requestWatcherRefresh()
    return c.json(project)
  })

  app.post('/api/v1/projects/import', async (c) => {
    const body = await parseBody<ImportProjectInput>(c.req.raw)
    const project = await importProjectAndPreset(body)
    requestWatcherRefresh()
    return c.json(project)
  })

  app.get('/api/v1/projects/:id', async (c) => {
    const project = await getProject(c.req.param('id'))
    if (!project) return jsonError('PROJECT_NOT_FOUND', '项目不存在', 404)
    return c.json(project)
  })

  app.get('/api/v1/projects/:id/overview', async (c) => c.json(await getProjectOverview(c.req.param('id'))))

  app.patch('/api/v1/projects/:id', async (c) => {
    const body = await parseBody<Record<string, unknown>>(c.req.raw)
    return c.json(await setProjectSettings(c.req.param('id'), body))
  })

  app.delete('/api/v1/projects/:id', async (c) => {
    const url = new URL(c.req.url)
    requireConfirm(url)
    const result = await removeProject(c.req.param('id'), url.searchParams.get('deleteMetadata') === 'true')
    requestWatcherRefresh()
    return c.json(result)
  })

  app.get('/api/v1/projects/:id/intro', async (c) => c.json(await getProjectIntroData(c.req.param('id'))))

  app.put('/api/v1/projects/:id/intro', async (c) => {
    const body = await parseBody<unknown>(c.req.raw)
    return c.json(await setProjectIntro(c.req.param('id'), body))
  })

  app.post('/api/v1/projects/:id/intro/validate', async (c) => {
    return c.json(validateIntro(await parseBody<unknown>(c.req.raw)))
  })

  app.get('/api/v1/intro/template', (c) => c.json(emptyIntro('项目名')))

  app.get('/api/v1/projects/:id/skills', async (c) => {
    const result = await scanProjectSkills(c.req.param('id'))
    return c.json({
      project: result.project,
      skills: result.skills,
      sources: result.sources,
      opencodeError: result.opencodeError
    })
  })

  app.put('/api/v1/projects/:id/skills', async (c) => {
    const body = await parseBody<{ activeSkillIds: string[]; sync?: boolean }>(c.req.raw)
    return c.json(await setProjectActiveSkills(c.req.param('id'), body))
  })

  app.post('/api/v1/projects/:id/skills/preset', async (c) => {
    const project = await getProject(c.req.param('id'))
    if (!project) return jsonError('PROJECT_NOT_FOUND', '项目不存在', 404)
    return c.json(await applyProjectTypePreset(project.id))
  })

  app.post('/api/v1/projects/:id/skills/sync', async (c) => c.json(await syncProject(c.req.param('id'))))
  app.get('/api/v1/projects/:id/skills/preview', async (c) => c.json(await previewProject(c.req.param('id'))))
  app.post('/api/v1/projects/:id/skills/verify', async (c) => c.json(await verifyProject(c.req.param('id'))))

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

  app.post('/api/v1/usage/refresh', async (c) => c.json(await refreshUsage()))

  app.get('/api/v1/usage/status', async (c) => {
    const persisted = await getUsageStatus()
    const current = getUsageScanState()
    return c.json({ ...persisted, running: current.running, progress: current.progress, error: persisted.error ?? current.lastError })
  })

  app.post('/api/v1/usage/scan', async (c) => {
    const body = await parseBody<{ force?: boolean; rebuild?: boolean; dbPath?: string }>(c.req.raw).catch(() => ({}))
    return c.json(await startUsageScan(body))
  })

  app.delete('/api/v1/usage/history', async (c) => {
    requireConfirm(new URL(c.req.url))
    await clearUsageHistory()
    return c.json({ removed: true })
  })

  app.get('/api/v1/db/info', async (c) => c.json(await getDatabaseInfo()))
  app.post('/api/v1/db/backup', async (c) => c.json(await backupDatabase()))
  app.post('/api/v1/db/check', async (c) => c.json(await checkDatabase()))
  app.post('/api/v1/db/vacuum', async (c) => c.json(await vacuumDatabase()))

  app.get('/api/v1/skill-backups', async (c) => c.json(await listSkillBackups()))

  app.post('/api/v1/skill-backups', async (c) => {
    const body = await parseBody<SkillBackupCreateInput>(c.req.raw)
    return c.json(await createSkillBackup(body))
  })

  app.get('/api/v1/skill-backups/:id', async (c) => {
    const backup = await getSkillBackup(c.req.param('id'))
    if (!backup) return jsonError('BACKUP_NOT_FOUND', '备份不存在', 404)
    return c.json(backup)
  })

  app.post('/api/v1/skill-backups/import', async (c) => {
    const body = await parseBody<{ archivePath: string; note?: string }>(c.req.raw)
    return c.json(await importSkillBackup(body))
  })

  app.post('/api/v1/skill-backups/:id/export', async (c) => {
    const body = await parseBody<{ targetPath: string }>(c.req.raw)
    const target = await exportSkillBackup(c.req.param('id'), body.targetPath)
    return c.json({ path: target })
  })

  app.post('/api/v1/skill-backups/:id/restore', async (c) => {
    const body = await parseBody<Omit<SkillBackupRestoreInput, 'backupId'>>(c.req.raw)
    return c.json(await restoreSkillBackup({ ...body, backupId: c.req.param('id') }))
  })

  app.delete('/api/v1/skill-backups/:id', async (c) => {
    requireConfirm(new URL(c.req.url))
    await deleteSkillBackup(c.req.param('id'))
    return c.json({ removed: true })
  })

  app.get('/api/v1/settings', async (c) => {
    const current = await loadAppConfig()
    return c.json({ ...current, api: { ...current.api, token: '***' } })
  })

  app.patch('/api/v1/settings', async (c) => {
    const patch = await parseBody<Partial<AppConfig>>(c.req.raw)
    const next = await updateAppConfig({
      api: patch.api,
      activation: patch.activation,
      backups: patch.backups,
      ui: patch.ui,
      opencode: patch.opencode,
      scanner: patch.scanner,
      usage: patch.usage
    })
    return c.json({ ...next, api: { ...next.api, token: '***' } })
  })

  app.get('/api/v1/opencode/status', async (c) => c.json(await getOpencodeStatus()))

  return app
}

export async function startApiServer(): Promise<{ port: number; url: string } | null> {
  const config = await loadAppConfig()
  if (!config.api.enabled) return null
  const app = await createApp()
  const preferred = config.api.port
  for (let offset = 0; offset < 12; offset += 1) {
    const port = preferred + offset
    try {
      await new Promise<void>((resolve, reject) => {
        const httpServer = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => resolve())
        httpServer.once('error', reject)
        server = httpServer as unknown as Server
      })
      currentPort = port
      if (port !== preferred) {
        await updateAppConfig({ api: { port } })
      }
      return { port, url: `http://127.0.0.1:${port}` }
    } catch {
      // Try the next port.
    }
  }
  logError('本地 API 启动失败：端口均被占用')
  return null
}

export async function stopApiServer(): Promise<void> {
  if (!server) return
  const active = server
  server = undefined
  currentPort = undefined
  await new Promise<void>((resolve) => {
    active.close(() => resolve())
  })
}

export async function restartApiServer(): Promise<{ port: number; url: string } | null> {
  await stopApiServer()
  return startApiServer()
}

function openApiDocument(): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: '羽书 API',
      version: APP_VERSION,
      description: '羽书本机技能与项目管理接口。除 /health 外均需要 Bearer token。'
    },
    servers: [{ url: currentPort ? `http://127.0.0.1:${currentPort}` : 'http://127.0.0.1:47831' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer' }
      }
    },
    security: [{ bearerAuth: [] }],
    paths: {
      '/health': { get: { summary: '健康检查', security: [] } },
      '/api/v1/skills': { get: { summary: '扫描技能' }, post: { summary: '创建技能' } },
      '/api/v1/skills/{key}': {
        get: { summary: '读取技能详情' },
        patch: { summary: '更新技能' },
        delete: { summary: '移入回收站，需要 confirm=true' }
      },
      '/api/v1/skills/{key}/validate': { get: { summary: '静态检查技能' } },
      '/api/v1/projects': { get: { summary: '项目列表' }, post: { summary: '创建项目' } },
      '/api/v1/projects/import': { post: { summary: '导入项目' } },
      '/api/v1/projects/{id}/overview': { get: { summary: '项目首页数据' } },
      '/api/v1/projects/{id}/intro': { get: { summary: '读取项目介绍' }, put: { summary: '写入项目介绍' } },
      '/api/v1/projects/{id}/skills': { get: { summary: '项目可用技能' }, put: { summary: '设置激活技能' } },
      '/api/v1/projects/{id}/skills/preview': { get: { summary: '预览 OpenCode 配置' } },
      '/api/v1/projects/{id}/skills/sync': { post: { summary: '同步到 OpenCode' } },
      '/api/v1/projects/{id}/skills/verify': { post: { summary: '验证 OpenCode 注册结果' } },
      '/api/v1/usage': { get: { summary: '技能用量概览' } },
      '/api/v1/usage/skills/{id}': { get: { summary: '单个技能的调用与文件用量' } },
      '/api/v1/usage/refresh': { post: { summary: '同步刷新用量索引' } },
      '/api/v1/usage/scan': { post: { summary: '后台增量扫描用量索引' } },
      '/api/v1/usage/status': { get: { summary: '用量索引状态' } },
      '/api/v1/usage/history': { delete: { summary: '清除本地用量历史，需要 confirm=true' } },
      '/api/v1/db/info': { get: { summary: '数据库信息' } },
      '/api/v1/db/backup': { post: { summary: '备份本地数据库' } },
      '/api/v1/db/check': { post: { summary: '快速检查数据库' } },
      '/api/v1/db/vacuum': { post: { summary: '压缩数据库' } },
      '/api/v1/skill-backups': {
        get: { summary: '技能备份列表' },
        post: { summary: '创建技能备份' }
      },
      '/api/v1/skill-backups/import': { post: { summary: '导入技能备份归档' } },
      '/api/v1/skill-backups/{id}': {
        get: { summary: '技能备份详情' },
        delete: { summary: '删除技能备份，需要 confirm=true' }
      },
      '/api/v1/skill-backups/{id}/restore': { post: { summary: '恢复技能备份' } },
      '/api/v1/skill-backups/{id}/export': { post: { summary: '导出技能备份' } },
      '/api/v1/intro/template': { get: { summary: '项目介绍空模板' } },
      '/api/v1/opencode/status': { get: { summary: 'OpenCode 状态' } }
    }
  }
}

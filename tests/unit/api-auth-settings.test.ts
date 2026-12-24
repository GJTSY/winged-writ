import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/usage-service.js', () => ({
  getUsageScanState: () => ({ running: false }),
  startUsageScan: async (options: Record<string, unknown>) => ({ running: true, ...options }),
  refreshUsageWorker: async () => ({ available: true })
}))

const root = path.join(os.tmpdir(), `writ-api-auth-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')

const apiServer = await import('../../src/main/api-server.js')
const configModule = await import('../../src/core/config.js')
const db = await import('../../src/core/db.js')

let app: Awaited<ReturnType<typeof apiServer.createApp>>
let token = ''

function authHeaders(value: string): Record<string, string> {
  return { authorization: `Bearer ${value}`, 'content-type': 'application/json' }
}

async function readJson(response: Response): Promise<any> {
  return (await response.json()) as any
}

beforeAll(async () => {
  await fs.mkdir(root, { recursive: true })
  app = await apiServer.createApp()
  token = (await configModule.loadAppConfig()).api.token
})

afterAll(async () => {
  await apiServer.stopApiServer()
  db.closeAppDb()
  const logger = await import('../../src/main/logger.js')
  await logger.flushLogs()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('REST API 认证与设置边界', () => {
  it('公开端点与受保护端点的认证/Origin 行为正确', async () => {
    const health = await app.request('/health')
    expect(health.status).toBe(200)
    expect((await readJson(health)).ok).toBe(true)

    const publicOpenApi = await app.request('/openapi.json')
    expect(publicOpenApi.status).toBe(200)
    expect((await readJson(publicOpenApi)).openapi).toBe('3.1.0')

    const noAuth = await app.request('/api/v1/projects')
    expect(noAuth.status).toBe(401)
    expect((await readJson(noAuth)).error.code).toBe('UNAUTHORIZED')

    const apiOpenApiNoAuth = await app.request('/api/v1/openapi.json')
    expect(apiOpenApiNoAuth.status).toBe(401)

    const apiOpenApiAuth = await app.request('/api/v1/openapi.json', { headers: authHeaders(token) })
    expect(apiOpenApiAuth.status).toBe(200)

    const originBlocked = await app.request('/api/v1/projects', {
      headers: { ...authHeaders(token), origin: 'https://evil.example' }
    })
    expect(originBlocked.status).toBe(403)
    expect((await readJson(originBlocked)).error.code).toBe('ORIGIN_FORBIDDEN')
  })

  it('token 轮换后旧 token 立即失效，不依赖 createApp 时闭包', async () => {
    const original = (await configModule.loadAppConfig()).api.token
    const rotated = `rotated-${randomUUID()}`

    await configModule.updateAppConfig({ api: { token: rotated } })

    const oldTokenRes = await app.request('/api/v1/projects', { headers: authHeaders(original) })
    expect(oldTokenRes.status).toBe(401)

    const newTokenRes = await app.request('/api/v1/projects', { headers: authHeaders(rotated) })
    expect(newTokenRes.status).toBe(200)
    token = rotated
  })

  it('GET /settings 对 token 打码且不泄露真实值', async () => {
    const response = await app.request('/api/v1/settings', { headers: authHeaders(token) })
    expect(response.status).toBe(200)
    const body = await readJson(response)
    expect(body.api.token).toBe('***')
    expect(body.api.token).not.toBe(token)
    expect(body.api.port).toBeTypeOf('number')
    expect(body.ui).toBeTruthy()
  })

  it('PATCH /settings 拒绝任何 api.* 修改且不会把打码值写回配置', async () => {
    const before = await configModule.loadAppConfig()
    for (const patch of [
      { api: { token: '***' } },
      { api: { token: 'hacked-token' } },
      { api: { port: 51234 } },
      { api: { enabled: false } }
    ]) {
      const response = await app.request('/api/v1/settings', {
        method: 'PATCH',
        headers: authHeaders(token),
        body: JSON.stringify(patch)
      })
      expect(response.status).toBe(400)
      const body = await readJson(response)
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(body.error.message).toContain('api')
    }
    const after = await configModule.loadAppConfig()
    expect(after.api).toEqual(before.api)
    expect(after.api.token).not.toBe('***')
  })

  it('PATCH /settings 校验未知字段、坏 JSON 与非对象 body', async () => {
    const unknown = await app.request('/api/v1/settings', {
      method: 'PATCH',
      headers: authHeaders(token),
      body: JSON.stringify({ unknownSetting: true })
    })
    expect(unknown.status).toBe(400)
    expect((await readJson(unknown)).error.code).toBe('VALIDATION_ERROR')

    const badJson = await app.request('/api/v1/settings', {
      method: 'PATCH',
      headers: authHeaders(token),
      body: '{bad'
    })
    expect(badJson.status).toBe(400)
    expect((await readJson(badJson)).error.code).toBe('VALIDATION_ERROR')

    const arrayBody = await app.request('/api/v1/settings', {
      method: 'PATCH',
      headers: authHeaders(token),
      body: '[]'
    })
    expect(arrayBody.status).toBe(400)
    expect((await readJson(arrayBody)).error.code).toBe('VALIDATION_ERROR')

    const emptyBody = await app.request('/api/v1/settings', {
      method: 'PATCH',
      headers: authHeaders(token)
    })
    expect(emptyBody.status).toBe(400)
    expect((await readJson(emptyBody)).error.code).toBe('VALIDATION_ERROR')
  })

  it('PATCH /settings 允许合法非 api 设置并保持 token 不变', async () => {
    const before = await configModule.loadAppConfig()
    const response = await app.request('/api/v1/settings', {
      method: 'PATCH',
      headers: authHeaders(token),
      body: JSON.stringify({ ui: { theme: 'light' } })
    })
    expect(response.status).toBe(200)
    const body = await readJson(response)
    expect(body.ui.theme).toBe('light')
    expect(body.api.token).toBe('***')
    const after = await configModule.loadAppConfig()
    expect(after.ui.theme).toBe('light')
    expect(after.api.token).toBe(before.api.token)
    expect(after.api.token).not.toBe('***')

    const stillAuthed = await app.request('/api/v1/projects', { headers: authHeaders(token) })
    expect(stillAuthed.status).toBe(200)
  })

  it('PATCH /settings 保留 core 的默认根目录校验错误码', async () => {
    const response = await app.request('/api/v1/settings', {
      method: 'PATCH',
      headers: authHeaders(token),
      body: JSON.stringify({ projects: { defaultRoot: 'relative/path' } })
    })
    expect(response.status).toBe(400)
    expect((await readJson(response)).error.code).toBe('INVALID_DEFAULT_PROJECT_ROOT')
  })

  it('PATCH /projects/:id 继续由 core 白名单校验并返回 AppError', async () => {
    const response = await app.request('/api/v1/projects/any-project', {
      method: 'PATCH',
      headers: authHeaders(token),
      body: JSON.stringify({ path: 'evil' })
    })
    expect(response.status).toBe(400)
    expect((await readJson(response)).error.code).toBe('INVALID_PROJECT_PATCH')
  })
})

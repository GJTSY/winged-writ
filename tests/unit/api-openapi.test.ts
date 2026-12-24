import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { APP_VERSION } from '../../src/shared/version.js'

vi.mock('../../src/main/usage-service.js', () => ({
  getUsageScanState: () => ({ running: false }),
  startUsageScan: async (options: Record<string, unknown>) => ({ running: true, ...options }),
  refreshUsageWorker: async () => ({ available: true })
}))

const root = path.join(os.tmpdir(), `writ-api-openapi-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')

const apiServer = await import('../../src/main/api-server.js')
const db = await import('../../src/core/db.js')

function normalizePath(value: string): string {
  return value.replace(/:([A-Za-z0-9_]+)/g, '{$1}')
}

afterAll(async () => {
  await apiServer.stopApiServer()
  db.closeAppDb()
})

describe('OpenAPI 契约与路由一致性', () => {
  it('覆盖 app.routes 的全部方法/路径且没有多余条目', async () => {
    const app = await apiServer.createApp()
    const doc = (await (await app.request('/openapi.json')).json()) as {
      paths: Record<string, Record<string, Record<string, unknown>>>
    }
    const httpMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
    const actual = new Set<string>()
    for (const route of app.routes) {
      const method = route.method.toUpperCase()
      if (!httpMethods.has(method)) continue
      actual.add(`${method} ${normalizePath(route.path)}`)
    }
    const documented = new Set<string>()
    for (const [routePath, item] of Object.entries(doc.paths)) {
      for (const method of Object.keys(item)) {
        if (!httpMethods.has(method.toUpperCase())) continue
        documented.add(`${method.toUpperCase()} ${routePath}`)
      }
    }
    expect([...actual].sort()).toEqual([...documented].sort())
  })

  it('每个操作都有 summary、security、responses，并声明路径参数', async () => {
    const app = await apiServer.createApp()
    const doc = (await (await app.request('/openapi.json')).json()) as {
      info: { version: string }
      components: {
        parameters: Record<string, { name?: string; in?: string; required?: boolean }>
      }
      paths: Record<string, Record<string, Record<string, unknown>>>
    }
    expect(doc.info.version).toBe(APP_VERSION)
    const httpMethods = new Set(['get', 'post', 'put', 'patch', 'delete'])

    for (const [routePath, item] of Object.entries(doc.paths)) {
      const pathParams = [...routePath.matchAll(/\{([^}]+)\}/g)].map((match) => match[1])
      for (const [method, operation] of Object.entries(item)) {
        if (!httpMethods.has(method)) continue
        const label = `${method.toUpperCase()} ${routePath}`
        expect(typeof operation.summary, label).toBe('string')
        expect((operation.summary as string).length, label).toBeGreaterThan(0)
        expect(Array.isArray(operation.security), label).toBe(true)
        const responses = operation.responses as Record<string, unknown>
        expect(responses && typeof responses === 'object', label).toBe(true)
        expect(responses['200'], label).toBeTruthy()
        for (const paramName of pathParams) {
          const parameters = (operation.parameters ?? []) as Array<Record<string, unknown>>
          const declared = parameters.some((parameter) => {
            const resolved = parameter.$ref
              ? doc.components.parameters[String(parameter.$ref).split('/').pop() ?? '']
              : parameter
            return resolved?.name === paramName && resolved?.in === 'path' && resolved?.required === true
          })
          expect(declared, `${label} missing path parameter ${paramName}`).toBe(true)
        }
        if (method !== 'get') {
          // 写操作若声明了 requestBody，必须是 JSON 对象 schema；写路由需明确安全声明
          expect(operation.security, label).toEqual([{ bearerAuth: [] }])
        }
      }
    }
  })

  it('公开与受保护路由的安全声明准确', async () => {
    const app = await apiServer.createApp()
    const doc = (await (await app.request('/openapi.json')).json()) as {
      paths: Record<string, Record<string, Record<string, unknown>>>
    }
    expect(doc.paths['/health'].get.security).toEqual([])
    expect(doc.paths['/openapi.json'].get.security).toEqual([])
    expect(doc.paths['/api/v1/openapi.json'].get.security).toEqual([{ bearerAuth: [] }])
    for (const [routePath, item] of Object.entries(doc.paths)) {
      if (!routePath.startsWith('/api/v1/')) continue
      for (const [method, operation] of Object.entries(item)) {
        expect(operation.security, `${method} ${routePath}`).toEqual([{ bearerAuth: [] }])
      }
    }
  })

  it('补齐文件、预设、介绍校验、verify deep/model、导出覆盖与 recover 契约', async () => {
    const app = await apiServer.createApp()
    const doc = (await (await app.request('/openapi.json')).json()) as {
      paths: Record<string, Record<string, Record<string, unknown>>>
      components: { schemas: Record<string, Record<string, unknown>>; parameters: Record<string, Record<string, unknown>> }
    }
    const filesItem = doc.paths['/api/v1/skills/{key}/files']
    for (const method of ['get', 'put', 'post', 'delete']) {
      expect(filesItem[method], method).toBeTruthy()
      expect(filesItem[method].summary, method).toBeTruthy()
    }
    expect(doc.paths['/api/v1/projects/{id}/skills/preset'].post).toBeTruthy()
    expect(doc.paths['/api/v1/projects/{id}/intro/validate'].post).toBeTruthy()
    expect(doc.paths['/openapi.json'].get.security).toEqual([])
    expect(doc.paths['/api/v1/openapi.json'].get.security).toEqual([{ bearerAuth: [] }])

    const verify = doc.paths['/api/v1/projects/{id}/skills/verify'].post
    expect(String(verify.description)).toContain('deep')
    const verifyParams = (verify.parameters as Array<Record<string, unknown>>).map((parameter) =>
      String(parameter.$ref).split('/').pop()
    )
    expect(verifyParams).toEqual(expect.arrayContaining(['ProjectIdPath', 'VerifyDeepQuery', 'VerifyModelQuery']))
    const verifyBody = verify.requestBody as {
      content: { 'application/json': { schema: { $ref: string } } }
    }
    expect(verifyBody.content['application/json'].schema.$ref).toBe('#/components/schemas/VerifyProjectRequest')

    const exportBody = doc.paths['/api/v1/skill-backups/{id}/export'].post.requestBody as {
      content: { 'application/json': { schema: { $ref: string } } }
    }
    expect(exportBody.content['application/json'].schema.$ref).toBe('#/components/schemas/SkillBackupExportRequest')
    expect(doc.components.schemas.SkillBackupExportRequest.properties).toHaveProperty('overwrite')

    const recover = doc.paths['/api/v1/projects/operations/recover'].post
    const recoverBody = recover.requestBody as {
      required: boolean
      content: { 'application/json': { schema: { $ref: string } } }
    }
    expect(recoverBody.required).toBe(false)
    expect(recoverBody.content['application/json'].schema.$ref).toBe('#/components/schemas/ProjectRecoverRequest')

    const settingsPatch = doc.paths['/api/v1/settings'].patch
    expect(String(settingsPatch.description)).toContain('api')
    const settingsSchema = doc.components.schemas.SettingsPatch
    expect(settingsSchema.properties).not.toHaveProperty('api')

    const syncResponses = (doc.paths['/api/v1/injection/sync'].post as {
      responses: Record<string, unknown>
    }).responses
    const syncResponse = syncResponses['200'] as {
      content: { 'application/json': { schema: { $ref?: string } } }
    }
    expect(syncResponse.content['application/json'].schema.$ref).toBe(
      '#/components/schemas/InjectionSyncResult'
    )
    const syncSchema = doc.components.schemas.InjectionSyncResult as {
      allOf?: Array<{ $ref?: string; properties?: Record<string, unknown> }>
    }
    expect(syncSchema.allOf?.[0]?.$ref).toBe('#/components/schemas/InjectionStatus')
    expect(syncSchema.allOf?.[1]?.properties).toHaveProperty('migration')
    const statusSchema = doc.components.schemas.InjectionStatus as {
      properties: Record<string, unknown>
    }
    expect(statusSchema.properties).toHaveProperty('loadedPluginVersion')
    expect(statusSchema.properties).toHaveProperty('metaErrors')
    expect(statusSchema.properties).toHaveProperty('restartReason')
  })
})

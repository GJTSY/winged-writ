import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  setProjectActiveSkills: vi.fn(
    async (_id: string, input: { activeSkillIds: string[]; sync?: boolean }) => ({
      id: 'p1',
      activeSkillIds: input.activeSkillIds
    })
  ),
  verifyProject: vi.fn(async (_id: string, _options: { deep?: boolean; model?: string }) => ({
    enabled: true,
    state: 'synced'
  })),
  startUsageScan: vi.fn(async (options: Record<string, unknown>) => ({ running: true, ...options }))
}))

vi.mock('../../src/main/usage-service.js', () => ({
  getUsageScanState: () => ({ running: false }),
  startUsageScan: mocks.startUsageScan,
  refreshUsageWorker: async () => ({ available: true })
}))

vi.mock('../../src/core/services.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/services.js')>()
  return {
    ...actual,
    setProjectActiveSkills: mocks.setProjectActiveSkills,
    verifyProject: mocks.verifyProject
  }
})

const root = path.join(os.tmpdir(), `writ-api-validation-${randomUUID()}`)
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

async function postJson(pathname: string, body: unknown): Promise<Response> {
  return await app.request(pathname, {
    method: 'POST',
    headers: authHeaders(token),
    body: typeof body === 'string' ? body : JSON.stringify(body)
  })
}

async function putJson(pathname: string, body: unknown): Promise<Response> {
  return await app.request(pathname, {
    method: 'PUT',
    headers: authHeaders(token),
    body: typeof body === 'string' ? body : JSON.stringify(body)
  })
}

beforeAll(async () => {
  await fs.mkdir(root, { recursive: true })
  app = await apiServer.createApp()
  token = (await configModule.loadAppConfig()).api.token
})

beforeEach(() => {
  mocks.setProjectActiveSkills.mockClear()
  mocks.verifyProject.mockClear()
  mocks.startUsageScan.mockClear()
})

afterAll(async () => {
  await apiServer.stopApiServer()
  db.closeAppDb()
  const logger = await import('../../src/main/logger.js')
  await logger.flushLogs()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('REST API 请求校验与错误语义', () => {
  it('PUT /projects/:id/skills 严格校验 activeSkillIds 与 sync', async () => {
    const invalidBodies: unknown[] = [
      {},
      { activeSkillIds: null },
      { activeSkillIds: '' },
      { activeSkillIds: 'demo' },
      { activeSkillIds: ['ok', 1] },
      { activeSkillIds: [''] },
      { activeSkillIds: ['   '] },
      { activeSkillIds: ['ok'], sync: 'yes' }
    ]
    for (const body of invalidBodies) {
      const response = await putJson('/api/v1/projects/p1/skills', body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect((await readJson(response)).error.code).toBe('VALIDATION_ERROR')
    }
    expect(mocks.setProjectActiveSkills).not.toHaveBeenCalled()

    const empty = await putJson('/api/v1/projects/p1/skills', { activeSkillIds: [] })
    expect(empty.status).toBe(200)
    expect(mocks.setProjectActiveSkills).toHaveBeenCalledWith('p1', { activeSkillIds: [] })

    mocks.setProjectActiveSkills.mockClear()
    const valid = await putJson('/api/v1/projects/p1/skills', { activeSkillIds: ['skill-a'], sync: false })
    expect(valid.status).toBe(200)
    expect(mocks.setProjectActiveSkills).toHaveBeenCalledWith('p1', { activeSkillIds: ['skill-a'], sync: false })

    const malformed = await putJson('/api/v1/projects/p1/skills', '{bad')
    expect(malformed.status).toBe(400)
    expect((await readJson(malformed)).error.code).toBe('VALIDATION_ERROR')

    const arrayBody = await putJson('/api/v1/projects/p1/skills', [])
    expect(arrayBody.status).toBe(400)
    expect((await readJson(arrayBody)).error.code).toBe('VALIDATION_ERROR')

    const emptyBody = await app.request('/api/v1/projects/p1/skills', {
      method: 'PUT',
      headers: authHeaders(token)
    })
    expect(emptyBody.status).toBe(400)
    expect((await readJson(emptyBody)).error.code).toBe('VALIDATION_ERROR')
  })

  it('POST /skills 校验 id/name/description 等字段而不触发写入', async () => {
    const invalidBodies: unknown[] = [
      {},
      { scope: 'global', id: 'ok-id', name: 'Name' },
      { scope: 'global', id: 'Bad_ID', name: 'Name', description: 'desc' },
      { scope: 'global', id: 'ok-id', name: '   ', description: 'desc' },
      { scope: 'global', id: 'ok-id', name: 'Name', description: '' },
      { scope: 'other', id: 'ok-id', name: 'Name', description: 'desc' },
      { scope: 'global', id: 'ok-id', name: 'Name', description: 'desc', template: 'nope' },
      { scope: 'global', id: 'ok-id', name: 'Name', description: 'desc', tier: 1 },
      { scope: 'global', id: 'ok-id', name: 'Name', description: 'desc', domains: 'Android' },
      { scope: 'global', id: 'ok-id', name: 'Name', description: 'desc', domains: ['a', 'b', 'c', 'd'] },
      { scope: 'global', id: 'ok-id', name: 'Name', description: 'desc', scenarios: ['未知场景'] },
      { scope: 'global', id: 'ok-id', name: 'Name', description: 'desc', extra: true }
    ]
    for (const body of invalidBodies) {
      const response = await postJson('/api/v1/skills', body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect((await readJson(response)).error.code).toBe('VALIDATION_ERROR')
    }

    const created = await postJson('/api/v1/skills', {
      scope: 'global',
      id: 'api-demo-skill',
      name: 'API Demo',
      description: '当需要测试 REST API 创建全局技能时使用，覆盖基本校验与写入',
      body: '# API Demo\n\nUse this skill for API smoke checks.',
      template: 'blank',
      tier: '器术',
      domains: ['Android'],
      scenarios: ['设备/生活折腾']
    })
    expect(created.status, await created.clone().text()).toBe(200)
    const createdBody = await readJson(created)
    expect(createdBody.id).toBe('api-demo-skill')
    expect(createdBody.scope).toBe('global')
    expect(createdBody.classification).toMatchObject({
      tier: '器术',
      domains: ['Android'],
      scenarios: ['设备/生活折腾'],
      origin: 'creator'
    })
    const skillFile = path.join(root, 'xdg', 'opencode', 'skills', 'api-demo-skill', 'SKILL.md')
    expect((await fs.stat(skillFile)).isFile()).toBe(true)
    expect(await fs.readFile(skillFile, 'utf8')).not.toContain('器术')
  })

  it('POST /usage/scan 不再吞掉坏 JSON，并校验字段类型', async () => {
    const badJson = await postJson('/api/v1/usage/scan', '{bad')
    expect(badJson.status).toBe(400)
    expect((await readJson(badJson)).error.code).toBe('VALIDATION_ERROR')
    expect(mocks.startUsageScan).not.toHaveBeenCalled()

    const arrayBody = await postJson('/api/v1/usage/scan', '[]')
    expect(arrayBody.status).toBe(400)
    expect((await readJson(arrayBody)).error.code).toBe('VALIDATION_ERROR')

    const badType = await postJson('/api/v1/usage/scan', { force: 'yes' })
    expect(badType.status).toBe(400)
    expect((await readJson(badType)).error.code).toBe('VALIDATION_ERROR')

    const empty = await app.request('/api/v1/usage/scan', {
      method: 'POST',
      headers: authHeaders(token)
    })
    expect(empty.status).toBe(200)
    expect(mocks.startUsageScan).toHaveBeenCalledWith({})

    mocks.startUsageScan.mockClear()
    const valid = await postJson('/api/v1/usage/scan', { force: true, rebuild: false })
    expect(valid.status).toBe(200)
    expect(mocks.startUsageScan).toHaveBeenCalledWith({ force: true, rebuild: false })
  })

  it('DELETE/confirm 统一返回 CONFIRM_REQUIRED 400，支持 query/body 的 confirm/yes', async () => {
    const missing = await app.request('/api/v1/skills/unknown-skill', {
      method: 'DELETE',
      headers: authHeaders(token)
    })
    expect(missing.status).toBe(400)
    expect((await readJson(missing)).error.code).toBe('CONFIRM_REQUIRED')

    const missingProject = await app.request('/api/v1/projects/nope', {
      method: 'DELETE',
      headers: authHeaders(token)
    })
    expect(missingProject.status).toBe(400)
    expect((await readJson(missingProject)).error.code).toBe('CONFIRM_REQUIRED')

    const withQueryYes = await app.request('/api/v1/skills/unknown-skill?yes=true', {
      method: 'DELETE',
      headers: authHeaders(token)
    })
    expect(withQueryYes.status).toBe(404)
    expect((await readJson(withQueryYes)).error.code).toBe('SKILL_NOT_FOUND')

    const withBodyConfirm = await app.request('/api/v1/skills/unknown-skill', {
      method: 'DELETE',
      headers: authHeaders(token),
      body: JSON.stringify({ confirm: true })
    })
    expect(withBodyConfirm.status).toBe(404)
    expect((await readJson(withBodyConfirm)).error.code).toBe('SKILL_NOT_FOUND')

    const badBody = await app.request('/api/v1/skills/unknown-skill', {
      method: 'DELETE',
      headers: authHeaders(token),
      body: '{bad'
    })
    expect(badBody.status).toBe(400)
    expect((await readJson(badBody)).error.code).toBe('VALIDATION_ERROR')

    const missingMove = await postJson('/api/v1/projects/p1/move', {
      targetParent: path.join(root, 'dest'),
      folderName: 'moved'
    })
    expect(missingMove.status).toBe(400)
    expect((await readJson(missingMove)).error.code).toBe('CONFIRM_REQUIRED')

    const invalidMove = await postJson('/api/v1/projects/p1/move', { confirm: true })
    expect(invalidMove.status).toBe(400)
    expect((await readJson(invalidMove)).error.code).toBe('VALIDATION_ERROR')

    const missingClean = await postJson('/api/v1/projects/p1/clean', {})
    expect(missingClean.status).toBe(400)
    expect((await readJson(missingClean)).error.code).toBe('CONFIRM_REQUIRED')

    const emptyClean = await app.request('/api/v1/projects/p1/clean', {
      method: 'POST',
      headers: authHeaders(token)
    })
    expect(emptyClean.status).toBe(400)
    expect((await readJson(emptyClean)).error.code).toBe('CONFIRM_REQUIRED')

    const missingHistory = await app.request('/api/v1/usage/history', {
      method: 'DELETE',
      headers: authHeaders(token)
    })
    expect(missingHistory.status).toBe(400)
    expect((await readJson(missingHistory)).error.code).toBe('CONFIRM_REQUIRED')

    const clearedHistory = await app.request('/api/v1/usage/history?confirm=true', {
      method: 'DELETE',
      headers: authHeaders(token)
    })
    expect(clearedHistory.status).toBe(200)
    expect((await readJson(clearedHistory)).removed).toBe(true)
  })

  it('已知业务错误映射 404，AppError 保留 code，未知异常默认 500', async () => {
    const overview = await app.request('/api/v1/projects/missing-project/overview', {
      headers: authHeaders(token)
    })
    expect(overview.status).toBe(404)
    expect((await readJson(overview)).error.code).toBe('PROJECT_NOT_FOUND')

    const intro = await app.request('/api/v1/projects/missing-project/intro', {
      headers: authHeaders(token)
    })
    expect(intro.status).toBe(404)
    expect((await readJson(intro)).error.code).toBe('PROJECT_NOT_FOUND')

    const skills = await app.request('/api/v1/projects/missing-project/skills', {
      headers: authHeaders(token)
    })
    expect(skills.status).toBe(404)
    expect((await readJson(skills)).error.code).toBe('PROJECT_NOT_FOUND')

    mocks.setProjectActiveSkills.mockRejectedValueOnce(new Error('意外内部故障'))
    const internal = await putJson('/api/v1/projects/p1/skills', { activeSkillIds: [] })
    expect(internal.status).toBe(500)
    expect((await readJson(internal)).error.code).toBe('INTERNAL_ERROR')

    const missingRoute = await app.request('/api/v1/not-a-route', { headers: authHeaders(token) })
    expect(missingRoute.status).toBe(404)
    expect((await readJson(missingRoute)).error.code).toBe('NOT_FOUND')
  })

  it('POST /skills/:id/skills/verify 默认静态，仅显式 deep=true 调用模型', async () => {
    const defaults = await postJson('/api/v1/projects/p1/skills/verify', {})
    expect(defaults.status).toBe(200)
    expect(mocks.verifyProject).toHaveBeenCalledWith('p1', { deep: false })

    mocks.verifyProject.mockClear()
    const empty = await app.request('/api/v1/projects/p1/skills/verify', {
      method: 'POST',
      headers: authHeaders(token)
    })
    expect(empty.status).toBe(200)
    expect(mocks.verifyProject).toHaveBeenCalledWith('p1', { deep: false })

    mocks.verifyProject.mockClear()
    const query = await app.request('/api/v1/projects/p1/skills/verify?deep=true&model=free%2Fmodel', {
      method: 'POST',
      headers: authHeaders(token)
    })
    expect(query.status).toBe(200)
    expect(mocks.verifyProject).toHaveBeenCalledWith('p1', { deep: true, model: 'free/model' })

    mocks.verifyProject.mockClear()
    const body = await postJson('/api/v1/projects/p1/skills/verify', { deep: true, model: 'body/model' })
    expect(body.status).toBe(200)
    expect(mocks.verifyProject).toHaveBeenCalledWith('p1', { deep: true, model: 'body/model' })

    mocks.verifyProject.mockClear()
    const badQuery = await app.request('/api/v1/projects/p1/skills/verify?deep=yes', {
      method: 'POST',
      headers: authHeaders(token)
    })
    expect(badQuery.status).toBe(400)
    expect((await readJson(badQuery)).error.code).toBe('VALIDATION_ERROR')
    expect(mocks.verifyProject).not.toHaveBeenCalled()

    const badBody = await postJson('/api/v1/projects/p1/skills/verify', { deep: 'true' })
    expect(badBody.status).toBe(400)
    expect((await readJson(badBody)).error.code).toBe('VALIDATION_ERROR')
    expect(mocks.verifyProject).not.toHaveBeenCalled()
  })

  it('导出/恢复等写路由校验字段类型', async () => {
    const exportBad = await postJson('/api/v1/skill-backups/b1/export', { targetPath: 123 })
    expect(exportBad.status).toBe(400)
    expect((await readJson(exportBad)).error.code).toBe('VALIDATION_ERROR')

    const exportArray = await postJson('/api/v1/skill-backups/b1/export', [])
    expect(exportArray.status).toBe(400)
    expect((await readJson(exportArray)).error.code).toBe('VALIDATION_ERROR')

    const restoreBad = await postJson('/api/v1/skill-backups/b1/restore', { conflict: 'merge' })
    expect(restoreBad.status).toBe(400)
    expect((await readJson(restoreBad)).error.code).toBe('VALIDATION_ERROR')

    const recoverBad = await postJson('/api/v1/projects/operations/recover', { projectId: '' })
    expect(recoverBad.status).toBe(400)
    expect((await readJson(recoverBad)).error.code).toBe('VALIDATION_ERROR')

    const recoverMissing = await postJson('/api/v1/projects/operations/recover', { projectId: 'no-such-project' })
    expect(recoverMissing.status).toBe(404)
    expect((await readJson(recoverMissing)).error.code).toBe('PROJECT_NOT_FOUND')

    const recoverAll = await app.request('/api/v1/projects/operations/recover', {
      method: 'POST',
      headers: authHeaders(token)
    })
    expect(recoverAll.status).toBe(200)
    expect(await readJson(recoverAll)).toEqual([])
  })
})

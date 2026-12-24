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

const root = path.join(os.tmpdir(), `writ-api-injection-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')

const apiServer = await import('../../src/main/api-server.js')
const configModule = await import('../../src/core/config.js')
const injection = await import('../../src/core/skill-injection.js')
const db = await import('../../src/core/db.js')

let app: Awaited<ReturnType<typeof apiServer.createApp>>
let token = ''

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
  await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

function headers(): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
}

async function json(response: Response): Promise<any> {
  return (await response.json()) as any
}

describe('REST injection management routes', () => {
  it('exposes injection status and default skills, and persists default changes', async () => {
    const status = await app.request('/api/v1/injection/status', { headers: headers() })
    expect(status.status).toBe(200)
    const statusBody = await json(status)
    expect(statusBody.enabled).toBe(true)
    expect(typeof statusBody.restartRequired).toBe('boolean')
    expect(statusBody.defaultSkillIds).toEqual(expect.arrayContaining(['opencode', 'report']))

    const updated = await app.request('/api/v1/default-skills', {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ defaultSkillIds: ['opencode', 'mcp:demo'] })
    })
    expect(updated.status).toBe(200)
    const updatedBody = await json(updated)
    expect(updatedBody.defaultSkillIds).toEqual(['opencode', 'mcp:demo'])
    expect((await configModule.loadAppConfig()).injection.defaultSkillIds).toEqual(['opencode', 'mcp:demo'])

    const state = await injection.readInjectionStateFile()
    expect(state?.defaultSkillIds).toEqual(['opencode', 'mcp:demo'])

    const statusAfter = await json(await app.request('/api/v1/injection/status', { headers: headers() }))
    expect(statusAfter.pluginInstalled).toBe(true)
    expect(statusAfter.pluginCurrent).toBe(true)
    expect(statusAfter.stateValid).toBe(true)

    const bad = await app.request('/api/v1/default-skills', {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ defaultSkillIds: [''] })
    })
    expect(bad.status).toBe(400)
  })

  it('repairs/syncs the plugin with migration details and requires confirmation to remove it', async () => {
    const repaired = await app.request('/api/v1/injection/repair', { method: 'POST', headers: headers() })
    expect(repaired.status).toBe(200)
    const repairedBody = await json(repaired)
    expect(repairedBody.pluginInstalled).toBe(true)
    expect(repairedBody.migration).toMatchObject({
      migratedProjects: expect.any(Number),
      cleanedPolicies: expect.any(Number),
      errors: expect.any(Array)
    })

    const synced = await app.request('/api/v1/injection/sync', { method: 'POST', headers: headers() })
    expect(synced.status).toBe(200)
    const syncedBody = await json(synced)
    expect(syncedBody.pluginInstalled).toBe(true)
    expect(syncedBody.migration).toMatchObject({
      migratedProjects: expect.any(Number),
      cleanedPolicies: expect.any(Number),
      errors: expect.any(Array)
    })

    const restartNoConfirm = await app.request('/api/v1/injection/restart-opencode', {
      method: 'POST',
      headers: headers()
    })
    expect(restartNoConfirm.status).toBe(400)
    expect((await json(restartNoConfirm)).error.code).toBe('CONFIRM_REQUIRED')

    const noConfirm = await app.request('/api/v1/injection/remove-plugin', {
      method: 'POST',
      headers: headers()
    })
    expect(noConfirm.status).toBe(400)
    expect((await json(noConfirm)).error.code).toBe('CONFIRM_REQUIRED')

    const removed = await app.request('/api/v1/injection/remove-plugin?confirm=true', {
      method: 'POST',
      headers: headers()
    })
    expect(removed.status).toBe(200)
    const body = await json(removed)
    expect(body.enabled).toBe(false)
    expect(body.pluginInstalled).toBe(false)
    expect((await configModule.loadAppConfig()).injection.enabled).toBe(false)
  })

  it('PATCH settings can toggle injection.enabled and sync state', async () => {
    const response = await app.request('/api/v1/settings', {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({ injection: { enabled: true } })
    })
    expect(response.status).toBe(200)
    const body = await json(response)
    expect(body.injection.enabled).toBe(true)
    const state = await injection.readInjectionStateFile()
    expect(state?.enabled).toBe(true)
    expect((await injection.getInjectionStatus()).pluginInstalled).toBe(true)
  })
})

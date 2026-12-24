import net from 'node:net'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const configMock = vi.hoisted(() => ({ failUpdate: false }))

vi.mock('../../src/core/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/config.js')>()
  return {
    ...actual,
    updateAppConfig: async (patch: unknown) => {
      if (configMock.failUpdate) throw new Error('模拟配置写入失败')
      return actual.updateAppConfig(patch)
    }
  }
})

vi.mock('../../src/main/usage-service.js', () => ({
  getUsageScanState: () => ({ running: false }),
  startUsageScan: async (options: Record<string, unknown>) => ({ running: true, ...options }),
  refreshUsageWorker: async () => ({ available: true })
}))

const root = path.join(os.tmpdir(), `writ-api-lifecycle-${randomUUID()}`)
process.env.WRIT_HOME = path.join(root, 'appdata')
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg')
process.env.USERPROFILE = path.join(root, 'home')
process.env.HOME = path.join(root, 'home')

const apiServer = await import('../../src/main/api-server.js')
const configModule = await import('../../src/core/config.js')
const db = await import('../../src/core/db.js')

function listen(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

function close(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function findConsecutiveFreePort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = await findFreePort()
    try {
      const first = await listen(port)
      try {
        const second = await listen(port + 1)
        await close(second)
        await close(first)
        return port
      } catch {
        await close(first)
      }
    } catch {
      // retry
    }
  }
  throw new Error('无法找到连续空闲端口')
}

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true))
    })
  })
}

beforeAll(async () => {
  await fs.mkdir(root, { recursive: true })
  const config = await configModule.loadAppConfig()
  expect(config.api.token.length).toBeGreaterThan(0)
})

afterAll(async () => {
  await apiServer.stopApiServer()
  db.closeAppDb()
  const logger = await import('../../src/main/logger.js')
  await logger.flushLogs()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('REST API 启动/停止/重启生命周期', () => {
  it('端口占用时回退并持久化新端口，停止后释放端口', async () => {
    const preferred = await findFreePort()
    const blocker = await listen(preferred)
    try {
      await configModule.updateAppConfig({ api: { port: preferred, enabled: true } })
      const started = await apiServer.startApiServer()
      expect(started).toBeTruthy()
      expect(started!.port).not.toBe(preferred)
      expect(started!.url).toBe(`http://127.0.0.1:${started!.port}`)
      const persisted = await configModule.loadAppConfig()
      expect(persisted.api.port).toBe(started!.port)
      expect(apiServer.getApiServerInfo()).toEqual(started)

      const health = await fetch(`${started!.url}/health`)
      expect(health.status).toBe(200)
    } finally {
      await apiServer.stopApiServer()
      await close(blocker)
    }
    expect(apiServer.getApiServerInfo()).toEqual({})
  })

  it('并发 restart/start 串行化，不产生孤儿监听或端口漂移', async () => {
    const port = await findFreePort()
    await configModule.updateAppConfig({ api: { port, enabled: true } })
    const results = await Promise.all([
      apiServer.restartApiServer(),
      apiServer.restartApiServer(),
      apiServer.startApiServer(),
      apiServer.restartApiServer()
    ])
    for (const result of results) {
      expect(result).toBeTruthy()
      expect(result!.port).toBe(port)
    }
    expect(apiServer.getApiServerInfo()).toEqual({ port, url: `http://127.0.0.1:${port}` })
    const health = await fetch(`http://127.0.0.1:${port}/health`)
    expect(health.status).toBe(200)

    await apiServer.stopApiServer()
    await apiServer.stopApiServer()
    expect(apiServer.getApiServerInfo()).toEqual({})
    expect(await isPortFree(port)).toBe(true)
  })

  it('回退端口写入配置失败时立即关闭已监听 server、不继续尝试下一端口', async () => {
    const preferred = await findConsecutiveFreePort()
    const blocker = await listen(preferred)
    try {
      await configModule.updateAppConfig({ api: { port: preferred, enabled: true } })
      configMock.failUpdate = true
      await expect(apiServer.startApiServer()).rejects.toMatchObject({ code: 'API_START_FAILED' })
      expect(apiServer.getApiServerInfo()).toEqual({})
      expect(await isPortFree(preferred + 1)).toBe(true)
      const persisted = await configModule.loadAppConfig()
      expect(persisted.api.port).toBe(preferred)

      configMock.failUpdate = false
      await close(blocker)
      const started = await apiServer.startApiServer()
      expect(started?.port).toBe(preferred)
      await apiServer.stopApiServer()
    } finally {
      configMock.failUpdate = false
      await apiServer.stopApiServer()
      await close(blocker).catch(() => undefined)
    }
  })

  it('api.enabled=false 时启动返回 null', async () => {
    await apiServer.stopApiServer()
    await configModule.updateAppConfig({ api: { enabled: false } })
    expect(await apiServer.startApiServer()).toBeNull()
    expect(await apiServer.restartApiServer()).toBeNull()
    expect(apiServer.getApiServerInfo()).toEqual({})
    await configModule.updateAppConfig({ api: { enabled: true } })
  })
})
